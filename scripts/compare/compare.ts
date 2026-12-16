/**
 * Checks this version of the app against the Python one.
 *
 *   npm run compare -- NAME [RUN]
 *
 * Both versions scan the same recorded downloads with the clock stopped at the same moment. python_side.py makes the
 * recording and writes down what the Python version finds, shows, prints, saves and grades. This runs the same scans
 * through the steps the page uses, every request and answer passing through JSON as it would over the network, and
 * compares everything.
 *
 * Text, prices, fees and order must match exactly. Probabilities must agree within 0.01 percentage points.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import calibration from "../../sportscan/models/calibration.json";
import { betKey } from "../../lib/contracts";
import { openFile, TABLES, type Store, type Table } from "../../lib/db";
import { gameTitle, whereToFind, type FeedStatus } from "../../lib/feeds/base";
import { choose, feeds, newScan, runScan, type Scan } from "../../lib/flow";
import { pastGames, windows } from "../../lib/log";
import { resolveLines } from "../../lib/matchups";
import { Calibration, type CalibrationRecord } from "../../lib/models/common";
import type { View } from "../../lib/value";
import { bestPrice, parlayLimit, parlayScope, parlayTitle, shown, type Facts, type GameResult, type ParlayData, type PickData } from "../../lib/results";
import { Models, scanGame, type GameScan } from "../../lib/scan";
import { makeSettings, type Settings } from "../../lib/settings";
import { runStep, type Call } from "../../lib/steps";
import { clock, iso, longDay, type Time } from "../../lib/time";
import { gradeForecasts, readRecord } from "../../lib/track";
import { report } from "../report";
import { comparePages, frontParts, scanParts, trackParts, unmatched, type Parts } from "./page";
import { RECORDINGS, Tape, type Run } from "./tape";

/** How far apart two probabilities may be, and two amounts of money or contracts. */
const CHANCE = 1e-4, EXACT = 1e-9;

// What Python wrote down. Its shape is set by python_side.py.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

// -- comparing ----------------------------------------------------------------------------------
let checks = 0, widest = 0, widestAt = "";
const differences = new Map<string, string[]>();
const short = (x: unknown) => (JSON.stringify(x) ?? "nothing").slice(0, 400);

/** Compare two values piece by piece. `where` may name the bet in [brackets], which keeps the summary short. */
function same(where: string, python: Json, here: Json, within = CHANCE): void {
  checks++;
  const differ = (at: string, a: unknown, b: unknown) => {
    const kind = at.replace(/\[[^\]]*\]/g, "[]");
    differences.set(kind, [...(differences.get(kind) ?? []), `${at}\n      Python: ${short(a)}\n      here:   ${short(b)}`]);
  };
  if (typeof python === "number" && typeof here === "number") {
    const gap = Math.abs(python - here);
    if (gap > widest) [widest, widestAt] = [gap, where];
    if (!(gap <= within)) differ(where, python, here);
  } else if (Array.isArray(python) && Array.isArray(here)) {
    if (python.length !== here.length) differ(`${where}.length`, python.length, here.length);
    else python.forEach((x, i) => same(`${where}[${i}]`, x, here[i], within));
  } else if (python && here && typeof python === "object" && typeof here === "object") {
    for (const key of new Set([...Object.keys(python), ...Object.keys(here)])) same(`${where}.${key}`, python[key] ?? null, here[key] ?? null, within);
  } else if ((python ?? null) !== (here ?? null)) differ(where, python, here);
}

/** Report every line of text that only one version has. */
function sameText(where: string, lines: number, left: [string | null, string | null][]): void {
  checks += lines;
  for (const [python, here] of left) same(where, python, here);
}

const snake = (x: object | null) => x && Object.fromEntries(Object.entries(x).map(([k, v]) => [k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()), v]));
const at = (t: Time | null | undefined) => iso(t ?? null);

// -- this version's answers, under Python's names -------------------------------------------------
const statusRow = (s: FeedStatus) => ({ name: s.name, ok: s.ok, detail: s.detail, url: s.url, fetched: at(s.fetched_at), updated: at(s.source_updated_at), stale: s.stale, used_for: s.used_for });
const viewRow = (w: Omit<View, "bet">) =>
  ({ p: w.p, low: w.low, high: w.high, model_low: w.modelLow, half: w.half, play: w.play, benchmark: w.benchmark, benchmark_text: w.benchmarkText, independent: w.independent });
const logRows = (log: Facts["log"]) => log.slice(-10).map((r) => ({ day: longDay(r.ts), opp: r.opp, home: r.home, value: r.value, won: r.won, role: r.role }));
const quoteRow = (q: { asks: [string, string][]; bid: string | null; depthKnown: boolean; fetchedAt: Time; venueTime: Time | null } | null) =>
  q && { asks: q.asks.map(([p, n]) => [Number(p), Number(n)]), bid: q.bid === null ? null : Number(q.bid), full: q.depthKnown, at: at(q.fetchedAt), venue_time: at(q.venueTime) };

function pickRow(game: GameResult, p: PickData): Json {
  const b = bestPrice(p).listing, f = p.facts;
  return {
    game: game.game.game_id, key: betKey(p.bet), text: p.text, backing: p.backing, flags: p.flags, support: p.support, risk: p.risk, also: p.also, scenarios: p.scenarios, best: [b.venue, b.market_id, b.side],
    facts: { mean: f.mean, low: f.low, high: f.high, windows: f.windows, log: logRows(f.log), role: f.role, whose: f.whose, meetings: f.meetings.map((m) => [longDay(m.ts), m.value, m.won]) },
  };
}

/** Money and contracts, which must match to the last digit, then what depends on a probability. */
const MONEY = ["label", "reason", "qty", "avg_price", "worst_price", "top_price", "available", "fee", "all_in", "max_buy", "max_buy_size", "flags"];
function sameEvaluation(where: string, python: Json, here: object | null): void {
  const mine = snake(here) as Json;
  if (!python || !mine) return same(where, python, mine);
  const part = (x: Json, money: boolean) => Object.fromEntries(Object.entries(x).filter(([k]) => MONEY.includes(k) === money));
  same(where, part(python, true), part(mine, true), EXACT);
  same(where, part(python, false), part(mine, false));
}

function sameParlay(where: string, python: Json, p: ParlayData, strict: boolean): void {
  const { evaluation, quote, worth, worth_prices, limit, ...rest } = python;
  sameEvaluation(`${where}.evaluation`, evaluation, p.evaluation);
  same(`${where}.quote`, quote, p.listing && quoteRow(p.listing.quote), EXACT);
  same(`${where}.worth`, [worth, worth_prices, limit], [p.worth, p.worthPrices, parlayLimit(p, strict)], EXACT);
  const { tables: _, ...joint } = p.joint ?? { tables: [] };
  same(where, rest, {
    title: parlayTitle(p), scope: parlayScope(p), label: p.label, reason: p.reason, legs: p.legs.map((x) => ({ key: betKey(x.bet), p: x.p })), market: p.listing?.market_id ?? null, joint: p.joint && snake(joint),
  });
}

/** Everything behind one game, including order books and settlement rules the page only shows for picks. */
function sameGame(where: string, python: Json, g: GameScan, page: GameResult, settings: Settings): void {
  same(where, { start: python.start, title: python.title, place: python.place, verified_by: python.verified_by, notes: python.notes, error: python.error },
    { start: at(page.game.start), title: page.game.title, place: page.game.place, verified_by: page.game.verified_by, notes: page.game.notes, error: page.error });
  same(`${where}.status`, python.status, page.status.map(statusRow));
  same(where, { listed: python.listed, links: python.links, unsupported: python.unsupported, names: python.names }, { listed: page.listed, links: page.links, unsupported: page.unsupported, names: page.names });
  same(`${where}.weather`, python.weather && { ...python.weather, rain: null }, page.weather);      // Python also totals the rain, which nothing uses
  const f = g.found;
  if (!f || !python.views) return same(`${where}.forecast`, Boolean(python.views), Boolean(f));
  same(where, { uncertain: python.uncertain, unlisted: python.unlisted.map((u: Json) => ({ note: "", ...u })), report_hours: python.report_hours, notes: python.bench_notes },
    { uncertain: page.uncertain, unlisted: page.unlisted, report_hours: f.reportHours, notes: page.bookNotes });
  same(`${where}.benchmarks`, python.benchmarks, f.benchmarks.map((b) => ({ line: b.line, prob: b.prob, source: b.source, books: b.books, at: at(b.as_of) })));
  same(`${where}.head`, python.head, page.head && {
    summary: page.head.summary, same: page.head.same,
    rows: page.head.rows.map((r) => ({ day: longDay(r.ts), home: r.home, away: r.away, hs: r.hs, away_score: r.as, quarterbacks: r.quarterbacks, coaches: r.coaches, overlap: r.overlap })),
  });

  same(`${where}.bets`, python.views.map((v: Json) => v.key), f.views.map((v) => betKey(v.view.bet)));
  const rows = new Map(page.markets.map((m) => [betKey(m.bet), m])), views = new Map(f.views.map((v) => [betKey(v.view.bet), v]));
  for (const { key, text, prices, verdict, ...view } of python.views) {
    const mine = views.get(key), row = rows.get(key), name = `${where}.bet[${key}]`;
    if (!mine || !row) { same(name, "listed", "missing"); continue; }
    same(name, { text, ...view }, { text: mine.text, ...viewRow(mine.view) });
    same(`${name}.prices`, prices.map(({ evaluation: _, ...x }: Json) => x), mine.prices.map(({ listing: x, live }) => ({
      venue: x.venue, market: x.market_id, side: x.side, url: x.url, rules: x.rules, where: whereToFind(x), live,
      quote: x.quote && quoteRow({ ...x.quote, asks: x.quote.asks.map((a) => [a.price.toString(), a.qty.toString()]), bid: x.quote.bid?.toString() ?? null }),
    })), EXACT);
    prices.forEach((x: Json, i: number) => sameEvaluation(`${name}.evaluation`, x.evaluation, mine.prices[i]?.evaluation ?? null));
    same(`${name}.row`, { text, verdict, p: view.p, low: view.low, high: view.high, prices: prices.map((x: Json) => [x.market, x.side, x.url, x.evaluation.avg_price, x.evaluation.all_in]) },
      { text: row.text, verdict: row.verdict, p: row.p, low: row.low, high: row.high, prices: row.prices.map((x) => [x.market_id, x.side, page.pages[x.page], x.average, x.allIn]) });
  }

  const o = page.outlook!;
  same(`${where}.outlook`, python.outlook, { home: o.home, away: o.away, total: o.total, win: [o.win.p, o.win.low, o.win.high], drivers: o.drivers, form: o.form.map((r) => Object.values(r)), version: o.version });
  same(`${where}.seed`, settings.seed, o.seed);
  same(`${where}.players`, python.players.map((p: Json) => p.id), page.players.map((p) => p.id));
  for (const { stats, ...p } of python.players) {
    const mine = page.players.find((x) => x.id === p.id), name = `${where}.player[${p.id}]`;
    if (!mine) continue;
    same(name, p, { id: mine.id, name: mine.name, team: mine.team, status: mine.status, play: mine.play, opportunity: mine.opportunity });
    same(`${name}.stats`, stats.map((s: Json) => [s.stat, s.mean, s.low, s.high]), mine.stats.map((s) => [s.stat, s.mean, s.low, s.high]));
    for (const { stat, lines } of stats) {
      const s = mine.stats.find((x) => x.stat === stat);
      for (const line of s ? lines : []) {
        const [p, low, high] = s!.chances[Math.min(line.k, s!.chances.length) - 1], log = pastGames(mine.games, s!, line.k);
        same(`${name}.line[${stat} ${line.k}]`, line, { k: line.k, p, low, high, windows: windows(log, o.season, s!.role), log: logRows(log) });
      }
    }
  }
}

// -- what is shown, printed and saved --------------------------------------------------------------
function samePage(where: string, said: [string, string][], here: Parts): void {
  for (const { part, lines, left } of comparePages(said, here)) sameText(`${where}[${part}]`, lines, left);
}

/** What names a row of each table, so rows saved in another order still line up. */
const NAMED: Record<Table, string[]> = {
  scans: ["input"], scan_matchups: ["line"], games: ["game_key"], feed_log: ["feed", "detail"], forecasts: ["game_key", "kind", "subject", "stat", "threshold"],
  quotes: ["game_key", "venue", "market_id", "side"], picks: ["type", "bet", "venue"],
};
/** Columns that name the scan, the row or the version, not what was found. */
const OWN = new Set(["scan_id", "pick_id", "quote_id", "app_version", "inputs_hash"]);
/** Columns that hold JSON, which each version spaces its own way. Order books hold numbers as text: '0.7100' and '0.71'. */
const AS_JSON: Record<string, (x: Json) => Json> = { settings: (x) => x, legs: (x) => x, book: (x: string[][]) => x.map((row) => row.map(Number)) };

async function sameTables(where: string, python: Record<Table, Json[]>, store: Store): Promise<void> {
  for (const table of TABLES) {
    const name = (r: Json) => NAMED[table].map((c) => r[c]).join("|");
    // Feeds are saved with the game they were read for here, and with the scan there.
    const row = (r: Json) => Object.fromEntries(Object.entries(r).flatMap(([k, v]) => (OWN.has(k) || (table === "feed_log" && k === "game_key") ? [] : [[k, k in AS_JSON && v ? AS_JSON[k](JSON.parse(v as string)) : v]])));
    const saved = await store.query(`SELECT * FROM ${table}`), mine = Map.groupBy(saved, name), theirs = new Set(python[table].map(name));
    // Two games can get the same note from a feed ("105 markets read"). Python saves the first, this version saves both.
    if (table !== "feed_log") same(`${where}.${table} rows`, python[table].length, saved.length);
    for (const r of python[table]) {
      const want = row(r), rows = (mine.get(name(r)) ?? []).map(row);
      same(`${where}.${table}[${name(r)}]`, want, rows.find((x) => isDeepStrictEqual(x, want)) ?? rows[0] ?? null);
    }
    for (const [key, rows] of mine) if (!theirs.has(key)) same(`${where}.${table}[${key}]`, null, row(rows[0]));
  }
}

/** The track record as both read it from one database, and past forecasts as both grade them. */
async function sameRecord(tape: Tape, python: Json, calib: Calibration): Promise<void> {
  const scratch = (file: string) => { const to = path.join(TEMP, file); fs.copyFileSync(path.join(tape.folder, file), to); return openFile(to); };
  const record = await scratch("record.sqlite3"), mine = await readRecord(record), { picks, open, settled, returns, by_chance, forecasts, forecast_count } = python.record;
  const returned = (rows: Json[], name: string) => rows.map(({ [name]: value, ...r }) => ({ name: value, ...r }));
  same("record", { settled, open, graded: forecast_count }, { settled: mine.settled, open: mine.open, graded: mine.graded });
  same("record.picks", picks.map((p: Json) => Object.fromEntries(Object.keys(mine.picks[0]).map((k) => [k, p[k]]))), mine.picks);
  same("record.byType", returned(returns, "type"), mine.byType);
  same("record.byChance", returned(by_chance, "chance"), mine.byChance);
  same("record.forecasts", forecasts.map(({ count, ...r }: Json) => ({ ...r, lines: count })), mine.forecasts);
  samePage("track page", python.track_page, trackParts(mine, calibration as CalibrationRecord));

  const past = await scratch("past.sqlite3"), got = await gradeForecasts(past, tape, new Models(calib), () => false);
  same("graded", { count: python.graded.count, left: 0 }, { count: got.graded, left: got.left });
  same("graded.rows", python.graded.rows, await past.query("SELECT game_key, kind, subject, stat, threshold, outcome FROM forecasts ORDER BY rowid"));
  console.log(`track record: ${mine.picks.length} picks, ${mine.graded.toLocaleString("en-US")} forecasts; ${got.graded.toLocaleString("en-US")} past forecasts graded`);
}

// -- one press of the Scan button -----------------------------------------------------------------
interface Asked { name: string; ms: number; sent: number; got: number }
const asked: Asked[] = [];
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "sports-compare-"));

/**
 * Where Kalshi refused part of its combo list, Python dropped the pages already read and blamed the search limit. Here
 * those pages count and the gap is named. With that checked, the rest is compared as if both had read the same ones.
 */
async function sameGap(where: string, python: Json, scan: Scan, store: Store): Promise<Scan> {
  const { search } = scan, name = "Kalshi combos", missing = ". Part of the list did not load", said = scan.after.find((s) => s.name === name)?.detail ?? "";
  if (!search?.failed || search.error) return scan;
  const { searched, in_games, with_offer, complete } = python.combos, { detail } = python.status.find((s: Json) => s.name === name);
  same(`${where} when part did not load`, [true, false, true], [search.searched >= searched && search.inGames >= in_games && search.withOffer >= with_offer, complete, said.endsWith(missing)]);
  console.log(`   combos: ${search.searched.toLocaleString("en-US")} read, ${searched.toLocaleString("en-US")} in Python, which dropped the pages read before Kalshi stopped answering`);
  await store.change([{ sql: "UPDATE feed_log SET detail = ? WHERE feed = ?", args: [detail, name] }]);
  return { ...scan, search: { ...search, searched, inGames: in_games, failed: false }, after: scan.after.map((s) => (s.name === name ? { ...s, detail } : s)) };
}

async function compare(tape: Tape, run: Run, python: Json, calib: Calibration): Promise<void> {
  const settings = makeSettings(run.settings), models = new Models(calib), store = await openFile(path.join(TEMP, `${run.name}.sqlite3`)), base = { client: tape, calib, models, store: async () => store, late: () => false };
  const call = (async (name, body) => {
    const sent = JSON.stringify(body), began = performance.now(), got = JSON.stringify(await runStep(base, name, JSON.parse(sent)));
    asked.push({ name, ms: performance.now() - began, sent: sent.length, got: got.length });
    return JSON.parse(got);
  }) as Call;

  const text = run.lines.join("\n"), { lines, status } = await call("resolve", { text, settings });
  same(`${run.name}.lines`, python.lines, lines.map((r) => ({ line: r.line, status: r.status, reason: r.reason, games: r.games.map((g) => ({ id: g.game_id, title: g.title, start: at(g.start), place: g.place, notes: g.notes })) })));
  // Where a choice was offered both take the first game.
  const scan = await sameGap(`${run.name}.combos`, python, await runScan(call, newScan(choose(lines, {}), status, settings, run.overrides as Record<string, "out" | "active">)), store), games = python.games as Json[];
  console.log(`${run.name}: ${scan.games.length} games`);
  same(`${run.name}.games`, games.map((g) => g.id), scan.games.map((g) => g.game.game_id));
  same(`${run.name}.failed`, {}, scan.failed);
  same(`${run.name}.status`, python.status, feeds(scan).map(statusRow));

  const { singles, leads, far, near } = shown(scan.games), strict = settings.require_support;
  for (const [group, rows] of Object.entries({ singles, leads, far, near })) {
    const want = python[group] as Json[], mine = rows.map((x) => pickRow(x.game, x.pick));
    console.log(`   ${group}: ${mine.length}`);
    same(`${run.name}.${group} in order`, want.map((p) => p.text), mine.map((p) => p.text));
    want.forEach((p, i) => { if (mine[i]?.key === p.key) same(`${run.name}.${group}[${p.text}]`, p, mine[i]); });
  }
  for (const [group, rows] of [["quoted", scan.quoted], ["ideas", scan.ideas]] as const) {
    const want = python[group] as Json[];
    console.log(`   ${group}: ${rows.length}`);
    same(`${run.name}.${group} in order`, want.map((p) => p.title), rows.map(parlayTitle));
    want.forEach((p, i) => { if (rows[i]) sameParlay(`${run.name}.${group}[${p.title}]`, p, rows[i], strict); });
  }
  const { two_three: _, in_games, with_offer, ...search } = python.combos;
  same(`${run.name}.combos`, { ...search, inGames: in_games, withOffer: with_offer, failed: false }, scan.search);
  same(`${run.name}.dropped`, python.dropped, scan.dropped);

  const fresh = (await resolveLines(tape, text, settings)).resolved.flatMap((r) => r.games);
  for (const g of games) {
    const game = fresh.find((x) => x.game_id === g.id)!, page = scan.games.find((x) => x.game.game_id === g.id);
    if (!page) continue;
    sameGame(`${run.name}.${gameTitle(game).replace(/ /g, "")}`, g, await scanGame({ client: tape, settings, calib, models }, structuredClone(game), run.overrides), page, settings);
  }

  samePage(`${run.name}.front`, python.front, frontParts(settings, lines, calibration as CalibrationRecord));
  samePage(`${run.name}.page`, python.page, scanParts(scan, calibration as CalibrationRecord));
  const printed = python.printed.trimEnd().split("\n");
  sameText(`${run.name}.printed`, printed.length, unmatched(printed, report(scan).split("\n")));
  await sameTables(`${run.name}.saved`, python.saved, store);
}

async function main(): Promise<void> {
  const [name = "main", only] = process.argv.slice(2), file = path.join(RECORDINGS, name, "python.json.gz");
  if (!fs.existsSync(file)) throw new Error(`${file} is missing. Make it with:\n  .venv/bin/python scripts/compare/python_side.py export ${name}`);
  const tape = new Tape(path.join(RECORDINGS, name)), python = JSON.parse(gunzipSync(fs.readFileSync(file)).toString()) as Json, calib = new Calibration(calibration as CalibrationRecord);
  clock.now = () => tape.clock;
  for (const run of tape.runs.filter((r) => !only || r.name === only)) await compare(tape, run, python.runs.find((x: Json) => x.name === run.name), calib);
  if (!only) await sameRecord(tape, python, calib);

  console.log("\nRequests, with the largest of each kind:");
  for (const step of new Set(asked.map((x) => x.name))) {
    const mine = asked.filter((x) => x.name === step), most = (key: "ms" | "sent" | "got") => Math.max(...mine.map((x) => x[key]));
    console.log(`   ${step.padEnd(8)} ${String(mine.length).padStart(3)} requests, up to ${(most("ms") / 1000).toFixed(1)} s, ${(most("sent") / 1e6).toFixed(2)} MB sent, ${(most("got") / 1e6).toFixed(2)} MB back`);
  }
  console.log(`\n${checks.toLocaleString("en-US")} checks. Widest gap between two numbers: ${widest.toPrecision(2)} at ${widestAt}`);
  if (!differences.size) console.log("No differences");
  for (const [kind, found] of differences) console.log(`\nDIFFERENT ${kind}, ${found.length} times\n   ${found.slice(0, 3).join("\n   ")}`);
  process.exitCode = differences.size ? 1 : 0;
}

await main();

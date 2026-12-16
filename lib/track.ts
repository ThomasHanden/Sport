/**
 * Save forecasts and quotes before games start, then grade them.
 *
 * Only rows saved before the start time count. Paper returns use the recorded price, size and fee, and the venue's own
 * settlement. A pick without a recorded price gets no return.
 */
import { mapLimit } from "./async";
import { propKey, type League } from "./contracts";
import type { Store } from "./db";
import { gameKey, gameTitle, type FeedStatus, type Game, type Listing, type Venue } from "./feeds/base";
import * as kalshi from "./feeds/kalshi";
import * as polymarketIntl from "./feeds/polymarketIntl";
import * as polymarketUs from "./feeds/polymarketUs";
import { FetchError, type Source } from "./http";
import { isNfl } from "./explain";
import { NBA_STATS, nflActuals } from "./models/backtest";
import { family } from "./models/common";
import { groupBy, mean, sum } from "./numeric";
import type { Parlay } from "./parlays";
import { bestAsk, totalSize, type Evaluation } from "./pricing";
import { parlayLimit, parlayTitle, type Group, type ResolvedLine } from "./results";
import type { GameScan, Models } from "./scan";
import type { Settings } from "./settings";
import { HOUR, iso, now, type Time } from "./time";
import { best } from "./value";

/** Written beside each scan, to tell which version made it. */
const APP_VERSION = "1.0.0 (Next.js)";
/** Hours after the start before a game is worth checking for a result. */
const PICKS_AFTER = 3, FORECASTS_AFTER = 4;
/** Offers kept from each side of a saved order book. */
const BOOK_LEVELS = 40;

// -- saving -------------------------------------------------------------------------------------
const feedRow = (scan_id: string, game_key: string | null, s: FeedStatus) =>
  ({ scan_id, game_key, feed: s.name, ok: s.ok, detail: s.detail, url: s.url, fetched_at: iso(s.fetched_at), source_updated_at: iso(s.source_updated_at), stale: s.stale });

export async function saveFeeds(store: Store, scan: string, status: readonly FeedStatus[], game: Game | null = null): Promise<void> {
  await store.insert("feed_log", status.map((s) => feedRow(scan, game && gameKey(game), s)));
}

/** What was asked for, and what each line turned into. */
export type AskedLine = Pick<ResolvedLine, "line" | "status" | "reason"> & { game_key: string | null };
export async function saveStart(store: Store, scan_id: string, settings: Settings, lines: readonly AskedLine[], status: readonly FeedStatus[]): Promise<void> {
  await store.insert("scans", [{ scan_id, created_at: iso(now()), input: lines.map((r) => r.line).join("\n"), settings, app_version: APP_VERSION }]);
  await store.insert("scan_matchups", lines.map((r) => ({ scan_id, ...r })));
  await saveFeeds(store, scan_id, status);
}

/** Picks are filed under these names. 'near' misses are not saved. */
const TYPE: Partial<Record<Group, string>> = { single: "single", lead: "lead", far: "far lead" };

/** Write one scanned game. A game that has already started is never written as a forecast. */
export async function saveGame(store: Store, scan_id: string, settings: Settings, g: GameScan): Promise<{ forecasts: number; quotes: number; picks: number }> {
  const { game, found } = g, at = now(), key = gameKey(game), saved = { forecasts: 0, quotes: 0, picks: 0 };
  await saveFeeds(store, scan_id, g.status, game);
  if (game.start <= at) return saved;
  await store.insert("games", [{ game_key: key, league: game.league, home: game.home.code, away: game.away.code, start_utc: iso(game.start), title: gameTitle(game), sources: game.verified_by.join(", ") }]);
  if (!found) return saved;
  const props = new Map(found.views.map((v) => [propKey(v.view.bet.prop), v.view])), { forecaster, model, inputs } = found;
  saved.forecasts = await store.insert("forecasts", [...props.values()].map(({ bet: { prop: p }, play }) => {
    const { forecast: f } = forecaster.forecast(p);
    return {
      scan_id, game_key: key, made_at: iso(at), kind: p.kind, subject: p.subject, stat: p.stat, threshold: p.threshold, p_yes: f.p, p_low: f.low, p_high: f.high, play_prob: play, half: f.half,
      model: model.version, seed: settings.seed, inputs_hash: inputs, label: g.names[p.subject] ?? "", outcome: null,
    };
  }));
  saved.quotes = await store.insert("quotes", found.views.flatMap((v) => v.prices.flatMap(({ listing: x }) => {
    const q = x.quote;
    return q ? [{
      scan_id, game_key: key, venue: x.venue, market_id: x.market_id, side: x.side, fetched_at: iso(q.fetchedAt), best_ask: bestAsk(q)?.toNumber() ?? null, bid: q.bid?.toNumber() ?? null,
      depth: q.depthKnown ? totalSize(q).toNumber() : null, full_book: q.depthKnown, book: q.depthKnown ? q.asks.slice(0, BOOK_LEVELS).map((a) => [a.price.toString(), a.qty.toString()]) : null,
    }] : [];
  })));
  saved.picks = await store.insert("picks", found.cases.flatMap(({ group, view: v }) => {
    const type = TYPE[group], { p, low, high, bet } = v.view, { listing, evaluation } = best(v)!;
    return type ? [pickRow(scan_id, key, at, game.start, type, v.text, { p, low, high }, listing, evaluation, family(bet.prop.league, bet.prop))] : [];
  }));
  return saved;
}

/** Write the parlays worth tracking: buys, model leads and unpriced ideas. */
export async function saveParlays(store: Store, scan_id: string, settings: Settings, quoted: readonly Parlay[], ideas: readonly Parlay[]): Promise<number> {
  const at = now(), rows = [...quoted.filter((p) => p.label === "Buy").map((p) => ["parlay", p] as const), ...quoted.filter((p) => p.label === "Model lead").map((p) => ["parlay lead", p] as const), ...ideas.map((p) => ["idea", p] as const)];
  return store.insert("picks", rows.flatMap(([type, p]) => {
    const { legs, joint } = p, start = Math.min(...legs.map((x) => x.game.start));
    if (!joint || start <= at || legs.some((x) => !x.listing)) return [];
    const row = pickRow(scan_id, gameKey(legs[0].game), at, start, type, parlayTitle(p), joint, p.listing, p.evaluation, type);
    return [{ ...row, max_buy: parlayLimit(p, settings.require_support), legs: legs.map((x) => ({ text: x.text, venue: x.listing!.venue, market_id: x.listing!.market_id, side: x.listing!.side })) }];
  }));
}

function pickRow(scan_id: string, key: string, at: Time, start: Time, type: string, bet: string, { p, low, high }: { p: number; low: number; high: number }, x: Listing | null, ev: Evaluation | null, fam: string) {
  const priced = ev !== null && ev.avgPrice !== null;
  return {
    scan_id, game_key: key, made_at: iso(at), start_utc: iso(start), type, label: type.endsWith("lead") ? "Model lead" : ev ? ev.label : "Unpriced idea", bet, venue: x?.venue ?? null,
    market_id: x?.market_id ?? null, side: x?.side ?? null, url: x?.url ?? null, qty: ev?.qty ?? null, filled: priced ? ev.qty : null, avg_price: priced ? ev.avgPrice : null, fee: priced ? ev.fee : null,
    p, p_low: low, p_high: high, net: ev?.net ?? null, net_low: ev?.netLow ?? null, max_buy: ev?.maxBuy ?? null, quote_time: iso(x?.quote?.fetchedAt), legs: null as object | null, family: fam,
  };
}

// -- grading ------------------------------------------------------------------------------------
/** What one contract on this side paid, or null while it is open. */
async function settledValue(client: Source, venue: Venue, market: string, side: string): Promise<number | null> {
  if (venue === "polymarket_intl") return polymarketIntl.settlement(client, market, side);
  const paid = await (venue === "kalshi" ? kalshi : polymarketUs).settlement(client, market);
  return paid === null ? null : side === "yes" || side === "long" ? paid : 1 - paid;
}

interface SavedPick {
  pick_id: number;
  type: string;
  venue: Venue;
  market_id: string;
  side: string;
  legs: string | null;
  avg_price: number | null;
  filled: number | null;
  fee: number | null;
}
export interface Settled {
  settled: number;
  open: number;
  failed: number;
  /** Carry on after this pick. Null when every pick has been checked. */
  next: number | null;
}

/** Settle finished picks from the venues' own results, a limited number at a time. */
export async function settlePicks(store: Store, client: Source, after = 0, limit = 200): Promise<Settled> {
  const at = now(), out: Settled = { settled: 0, open: 0, failed: 0, next: null }, cache = new Map<string, Promise<number | null>>();
  const todo = await store.query<SavedPick>("SELECT * FROM picks WHERE settled_at IS NULL AND start_utc < ? AND pick_id > ? ORDER BY pick_id LIMIT ?", [iso(at - PICKS_AFTER * HOUR), after, limit]);
  const value = ({ venue, market_id, side }: Pick<SavedPick, "venue" | "market_id" | "side">) => {
    const key = [venue, market_id, side].join("|"), have = cache.get(key) ?? settledValue(client, venue, market_id, side);
    cache.set(key, have);
    return have;
  };
  const changes = await mapLimit(todo, 6, async (r) => {
    let paid: number | null;
    try {
      if (r.type !== "idea") paid = await value(r);
      else {
        const parts = await Promise.all((JSON.parse(r.legs!) as SavedPick[]).map(value));
        paid = parts.some((p) => p === 0) ? 0 : parts.some((p) => p === null) ? null : parts.reduce<number>((a, b) => a * b!, 1);
      }
    } catch (err) {
      if (!(err instanceof FetchError)) throw err;
      out.failed++;
      return null;
    }
    if (paid === null) { out.open++; return null; }
    out.settled++;
    const pnl = r.avg_price !== null && r.filled ? r.filled * (paid - r.avg_price) - (r.fee ?? 0) : null, result = paid >= 0.999 ? "won" : paid <= 0.001 ? "lost" : "refunded or split";
    return { sql: "UPDATE picks SET settled_at=?, payout=?, pnl=?, result=? WHERE pick_id=?", args: [iso(at), paid, pnl, result, r.pick_id] };
  });
  await store.change(changes.filter((x) => x !== null));
  if (todo.length === limit) out.next = todo.at(-1)!.pick_id;
  return out;
}

interface SavedGame { game_key: string; home: string; away: string }
interface SavedLine { kind: string; subject: string; stat: string; threshold: number }

/**
 * Fill in what happened for every saved forecast, from box scores. -1 marks a player who did not play.
 *
 * `late` says when to stop. `left` counts the games not reached.
 */
export async function gradeForecasts(store: Store, client: Source, models: Models, late: () => boolean): Promise<{ graded: number; left: number }> {
  const games = await store.query<SavedGame>(`SELECT DISTINCT f.game_key, g.home, g.away FROM forecasts f JOIN games g USING (game_key)
                                              WHERE f.outcome IS NULL AND g.start_utc < ?`, [iso(now() - FORECASTS_AFTER * HOUR)]);
  let graded = 0, left = 0;
  for (const [league, mine] of groupBy(games, (g) => g.game_key.slice(0, g.game_key.indexOf(":")) as League)) {
    const model = late() ? null : await models.get(client, league), actual = model && isNfl(model) ? nflActuals(model) : null;
    for (const g of mine) {
      if (!model || late()) { left++; continue; }
      const id = g.game_key.slice(league.length + 1);
      let hs: number | null | undefined, as: number | null | undefined, box: Map<string, Record<string, number>> | undefined;
      if (isNfl(model)) {
        const row = model.data.games.find((x) => x.game_id === id);
        [hs, as, box] = [row?.home_score, row?.away_score, actual!.get(id)];
      } else {
        const row = model.g.find((x) => x.game_id === id);
        [hs, as] = [row?.hs, row?.as];
        box = new Map(model.pg.filter((r) => r.game_id === id).map((r) => [r.player_id, Object.fromEntries(NBA_STATS.map((s) => [s, r[s]]))]));
      }
      if (hs == null || as == null || !box?.size) continue;                  // not played, or the box score isn't out yet
      const lines = await store.query<SavedLine>("SELECT DISTINCT kind, subject, stat, threshold FROM forecasts WHERE game_key=? AND outcome IS NULL", [g.game_key]);
      await store.change(lines.map((f) => {
        const real = f.kind === "winner" || f.kind === "margin" ? hs - as : f.kind === "total" ? hs + as : f.kind === "team_total" ? (f.subject === g.home ? hs : as) : box.get(f.subject)?.[f.stat];
        const outcome = real === undefined ? -1 : real >= f.threshold ? 1 : 0;
        return { sql: "UPDATE forecasts SET outcome=? WHERE game_key=? AND kind=? AND subject=? AND stat=? AND threshold=?", args: [outcome, g.game_key, f.kind, f.subject, f.stat, f.threshold] };
      }));
      graded += lines.length;
    }
  }
  return { graded, left };
}

// -- reading the record -------------------------------------------------------------------------
/** One saved pick, as the track-record table shows it. */
export interface RecordedPick {
  made_at: string;
  start_utc: string;
  type: string;
  bet: string;
  venue: string | null;
  avg_price: number | null;
  p: number;
  result: string | null;
  pnl: number | null;
  settled_at: string | null;
}
/** What the model said, what the price needed and what happened, with the paper return after fees. */
export interface Returns {
  name: string;
  bets: number;
  model: number;
  needed: number;
  won: number;
  cost: number;
  profit: number;
  return: number;
}
export interface TrackRecord {
  settled: number;
  open: number;
  /** Each bet once, at the first price recorded before the game started. Oldest first. */
  picks: RecordedPick[];
  byType: Returns[];
  byChance: Returns[];
  forecasts: { bucket: string; forecast: number; actual: number; lines: number }[];
  graded: number;
}

const EDGES = [0, 0.2, 0.4, 0.5, 0.6, 0.7, 0.8, 1.01];
const bandOf = (p: number): number => EDGES.findIndex((top, i) => i > 0 && p < top) - 1;
const bandName = (i: number): string => `${Math.round(100 * EDGES[i])}-${Math.round(100 * Math.min(EDGES[i + 1], 1))}%`;
export const bucket = (p: number): string => bandName(bandOf(p));

/** Everything the track-record page shows. */
export async function readRecord(store: Store): Promise<TrackRecord> {
  type Full = RecordedPick & Pick<SavedPick, "market_id" | "side" | "legs" | "filled" | "fee"> & { payout: number | null };
  const all = await store.query<Full>("SELECT made_at, start_utc, type, bet, venue, market_id, side, legs, avg_price, filled, fee, p, result, pnl, payout, settled_at FROM picks ORDER BY made_at");
  const first = new Map<string, Full>();
  for (const r of all) {
    // The Python version spaces its JSON differently, so the legs are read and written again before they are compared.
    const key = [r.type, r.type === "idea" ? JSON.stringify(JSON.parse(r.legs!)) : [r.venue, r.market_id, r.side].join("|")].join("|");
    if (r.made_at < r.start_utc && !first.has(key)) first.set(key, r);
  }
  const picks = [...first.values()], done = picks.filter((r) => r.settled_at !== null);
  const priced = done.filter((r) => r.pnl !== null).map((r) => ({ ...r, cost: r.filled! * r.avg_price! + r.fee! }));
  const returns = (by: (r: (typeof priced)[number]) => string): Returns[] => [...groupBy(priced, by)].map(([name, f]) => {
    const cost = sum(f.map((r) => r.cost)), profit = sum(f.map((r) => r.pnl!));
    return { name, bets: f.length, model: mean(f.map((r) => r.p)), needed: mean(f.map((r) => r.cost / r.filled!)), won: mean(f.map((r) => r.payout!)), cost, profit, return: profit / cost };
  }).sort((a, b) => a.model - b.model);
  // Each line counts once, at the last forecast before its game.
  const bands = await store.query<{ band: number; forecast: number; actual: number; lines: number }>(`
    WITH last AS (
      SELECT f.p_yes AS p, f.outcome AS y, ROW_NUMBER() OVER (PARTITION BY f.game_key, f.kind, f.subject, f.stat, f.threshold ORDER BY f.made_at DESC, f.rowid DESC) AS n
      FROM forecasts f JOIN games g USING (game_key) WHERE f.outcome >= 0 AND f.made_at < g.start_utc)
    SELECT CASE ${EDGES.slice(1).map((top, i) => `WHEN p < ${top} THEN ${i}`).join(" ")} END AS band, AVG(p) AS forecast, AVG(y) AS actual, COUNT(*) AS lines FROM last WHERE n = 1 GROUP BY band ORDER BY forecast`);
  return {
    settled: done.length, open: picks.length - done.length, byType: returns((r) => r.type), byChance: returns((r) => bucket(r.p)),
    picks: picks.map(({ made_at, start_utc, type, bet, venue, avg_price, p, result, pnl, settled_at }) => ({ made_at, start_utc, type, bet, venue, avg_price, p, result, pnl, settled_at })),
    forecasts: bands.map(({ band, ...b }) => ({ bucket: bandName(band), ...b })), graded: bands.reduce((n, b) => n + b.lines, 0),
  };
}

/**
 * Past Kalshi prices beside what the model said before the same games.
 *
 * Kalshi publishes hourly bids and asks for settled markets, but not how many contracts were on offer. That is enough to
 * check whether picks at those prices won as often as they needed to. It is not enough for a return, so none is claimed.
 */
import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { mapLimit } from "../async";
import { prop as makeProp, terms, type Kind, type League } from "../contracts";
import { gameTitle, type Game, type Listing, type PlayerResolver } from "../feeds/base";
import { readParquet } from "../feeds/files";
import * as kalshi from "../feeds/kalshi";
import { fromSchedule, type Benchmark } from "../feeds/odds";
import { commas, round } from "../format";
import { FetchError, jsonBody, type Source } from "../http";
import { groupBy, mean, sortOrder, sum } from "../numeric";
import type { Settings } from "../settings";
import { byCode } from "../teams";
import { DAY, dayOf, HOUR, now, parseIso, shortDay, type Time } from "../time";
import { Forecaster } from "../value";
import { nbaGameRow, nflGameRow, reliability } from "./backtest";
import { Calibration, type FamilyRecord, type PriceRecord, type PriceTest, type Sim } from "./common";
import { simulateNba, type NbaModel } from "./nba";
import { simulateNfl, type NflModel } from "./nfl";

type Model = NflModel | NbaModel;
export type Say = (text: string) => void;
/** Hours before the game at which prices are read. */
export const HOURS = [6, 3, 1] as const;
/** Older settled markets leave Kalshi's live endpoints. */
export const WINDOW = 60 * DAY;
const COLS = ["game_id", "start", "ticker", "kind", "stat", "subject", "threshold", "yes", "absent", "player", "paid", ...HOURS.flatMap((h) => [`bid${h}`, `ask${h}`])];

type Side = `${"bid" | "ask"}${(typeof HOURS)[number]}`;
/** One settled market: what it was about, what YES paid, and the prices before the game. */
export type PastPrice = {
  game_id: string; start: Time; ticker: string; kind: Kind; stat: string; subject: string; threshold: number; yes: boolean; absent: string; player: string; paid: number;
} & Record<Side, number | null>;

const folder = (): string => process.env.SPORTSCAN_DATA || path.join(process.cwd(), "data");
export const priceFile = (league: League): string => path.join(folder(), `past_prices_${league.toLowerCase()}.json.gz`);

/** Prices read on earlier runs. Starts from the Python version's file if this version has none, because Kalshi drops old markets. */
export async function saved(league: League): Promise<PastPrice[]> {
  const file = priceFile(league), old = file.replace(".json.gz", ".parquet");
  if (fs.existsSync(file)) return (JSON.parse(gunzipSync(fs.readFileSync(file)).toString()) as unknown[][]).map((row) => Object.fromEntries(COLS.map((c, i) => [c, row[i]])) as unknown as PastPrice);
  if (!fs.existsSync(old)) return [];
  return (await readParquet(new Uint8Array(fs.readFileSync(old)), COLS)).map((r) => ({ ...r, start: parseIso(r.start)! }) as unknown as PastPrice);
}

/** This season's finished games: home|away|Eastern date -> game id and start. */
export function finished(model: Model): Map<string, { id: string; start: Time }> {
  const rows = "byTeamPlayers" in model
    ? model.data.games.filter((g) => g.home_score !== null && g.kickoff !== null).map((g) => ({ season: g.season, home: g.home_team, away: g.away_team, start: g.kickoff!, id: g.game_id }))
    : model.g.map((g) => ({ season: g.season, home: g.home, away: g.away, start: g.ts, id: g.game_id }));
  const newest = Math.max(...rows.map((r) => r.season));
  return new Map(rows.filter((r) => r.season === newest).map((r) => [`${r.home}|${r.away}|${dayOf(r.start)}`, { id: r.id, start: r.start }]));
}

/** Every settled market this app supports for one finished game. */
async function oneGame(client: Source, game: Game, row: kalshi.VenueGame["row"], resolve: PlayerResolver, settings: Settings): Promise<PastPrice[]> {
  const d = row.details, ids = new Map<string, string>([[d.home_team_id, game.home.code], [d.away_team_id, game.away.code]]);
  const tickers: string[] = [...new Set<string>([...(row.related_event_tickers ?? []), ...(row.primary_event_tickers ?? [])])].sort(), listings = new Map<string, Listing>(), paid = new Map<string, number | null>();
  for (const ticker of tickers) {
    if (!kalshi.splitSeries(ticker.split("-")[0]).known) continue;
    let body;
    try { body = jsonBody(await client.getJson(`${kalshi.BASE}/events/${ticker}`, { params: { with_nested_markets: "true" } })); } catch (err) {
      if (err instanceof FetchError) continue;
      throw err;
    }
    const event = { ...body.event, markets: body.event?.markets?.length ? body.event.markets : body.markets ?? [] };
    for (const m of event.markets) paid.set(m.ticker, kalshi.yesPaid(m));
    for (const x of kalshi.parseEvent(event, game, ids, resolve, settings, now(), kalshi.SETTLED).listings) if (x.side === "yes") listings.set(x.market_id, x);
  }
  const quotes = await kalshi.hourlyQuotes(client, listings.keys(), game.start, HOURS);
  return [...listings].flatMap(([ticker, x]): PastPrice[] => {
    const q = quotes.get(ticker), worth = paid.get(ticker) ?? null, p = x.bet.prop;
    if (!q || worth === null) return [];
    const prices = Object.fromEntries(HOURS.flatMap((h) => [[`bid${h}`, q.get(h)?.[0] ?? null], [`ask${h}`, q.get(h)?.[1] ?? null]])) as Record<Side, number | null>;
    return [{
      game_id: game.game_id, start: game.start, ticker, kind: p.kind, stat: p.stat, subject: p.subject, threshold: p.threshold, yes: x.bet.yes, absent: x.bet.terms.absent, player: x.player, paid: worth, ...prices,
    }];
  });
}

/** Read past prices for finished games and keep them on disk, so later runs only fetch new games. */
export async function collect(client: Source, league: League, games: ReturnType<typeof finished>, resolverFor: (game: Game) => PlayerResolver, since: Time, settings: Settings, say: Say): Promise<PastPrice[]> {
  const rows = await saved(league), done = new Set(rows.map((r) => r.game_id)), jobs: { game: Game; row: kalshi.VenueGame["row"] }[] = [];
  for (const { home, away, start, row } of await kalshi.listGames(client, league, since, now())) {
    const hit = [-5, -29, 19].map((x) => games.get(`${home.code}|${away.code}|${new Date(start + x * HOUR).toISOString().slice(0, 10)}`)).find(Boolean);
    if (hit && !done.has(hit.id)) jobs.push({ game: { league, game_id: hit.id, home, away, start: hit.start, neutral: false, place: "", verified_by: [], notes: [], extra: {} }, row });
  }
  say(`${league}: ${jobs.length} finished games to read, ${done.size} already on file`);
  const save = () => {
    fs.mkdirSync(folder(), { recursive: true });
    fs.writeFileSync(priceFile(league), gzipSync(JSON.stringify(rows.map((r) => COLS.map((c) => r[c as keyof PastPrice])))));
  };
  let read = 0;
  await mapLimit(jobs, 8, async ({ game, row }) => {
    try { rows.push(...(await oneGame(client, game, row, resolverFor(game), settings))); } catch (err) {
      if (!(err instanceof FetchError)) throw err;
      say(`${gameTitle(game)} ${dayOf(game.start)}: ${err.reason}`);
    }
    if (++read % 25 === 0) {
      say(`${league}: ${read} of ${jobs.length} games, ${commas(rows.length)} markets on file`);
      save();
    }
  });
  save();
  return rows;
}

// -- the model beside those prices --------------------------------------------------------------
/** The forecast corrections in force from one moment of the season on. */
export type Stage = [start: number, families: Record<string, FamilyRecord>];

/** One side that could have been bought: the model's chance and range, the ask, and what it paid. */
export interface Replayed {
  game_id: string;
  start: Time;
  kind: Kind;
  stat: string;
  subject: string;
  buyYes: boolean;
  over: boolean;
  p: number;
  low: number;
  lowChecked: number;
  paid: number;
  ask: Record<number, number | null>;
  mid: Record<number, number | null>;
}

/** Each wanted game as the model would have seen it beforehand. */
function* pastGames(model: Model, wanted: ReadonlySet<string>, draws: number, sims: number): Generator<{ id: string; sim: Sim; marks: Benchmark[] }> {
  if ("byTeamPlayers" in model) {
    for (const [i, r] of model.data.games.filter((g) => wanted.has(g.game_id)).entries()) {
      const ctx = model.context(nflGameRow(r), {}, r.wind === null ? null : { wind: r.wind });
      const game: Game = { league: "NFL", game_id: r.game_id, home: byCode("NFL", r.home_team)!, away: byCode("NFL", r.away_team)!, start: r.kickoff!, neutral: false, place: "", verified_by: [], notes: [], extra: { ...r } };
      yield { id: r.game_id, sim: simulateNfl(ctx, draws, sims, 9000 + i, {}, model.marginWeights, model.p), marks: fromSchedule(game, null).marks };
    }
    return;
  }
  for (const [i, g] of model.g.filter((x) => wanted.has(x.game_id)).entries()) {
    let ctx;
    try { ctx = model.context(nbaGameRow(g), {}, undefined, false); } catch (err) {
      if (err instanceof RangeError) continue;
      throw err;
    }
    yield { id: g.game_id, sim: simulateNba(ctx, draws, sims, 9000 + i, {}, model.p), marks: [] };
  }
}

/**
 * Forecast each past game from what was known before it, then put both sides of every market beside its price.
 *
 * `stages` holds the forecast corrections in force at each point of the season, so no game helps price itself.
 */
export function replay(model: Model, league: League, rows: readonly PastPrice[], stages: readonly Stage[], clock: ReadonlyMap<string, number>, settings: Settings, say: Say, draws = 100, sims = 150): Replayed[] {
  const byGame = groupBy(rows, (r) => r.game_id), out: Replayed[] = [];
  let n = 0;
  for (const { id, sim, marks } of pastGames(model, new Set(byGame.keys()), draws, sims)) {
    const calib = new Calibration({ families: stages.filter(([start]) => start <= clock.get(id)!).at(-1)![1] });
    const plain = new Forecaster(sim, calib, settings), checked = marks.length ? new Forecaster(sim, calib, settings, marks) : null;
    for (const r of byGame.get(id)!) {
      const prop = makeProp(league, id, r.kind, r.threshold, r.subject, r.stat);
      if (sim.supports(prop) || mean(sim.mask(prop)) < 0.05) continue;
      for (const buyYes of [true, false]) {
        const bet = { prop, yes: buyYes === r.yes, terms: terms() }, v = plain.view(bet), ask: Replayed["ask"] = {}, mid: Replayed["mid"] = {};
        for (const h of HOURS) {
          const bid = r[`bid${h}`], offer = r[`ask${h}`];
          ask[h] = mid[h] = null;
          if (bid === null || offer === null) continue;
          const price = buyYes ? offer : 1 - bid, middle = (bid + offer) / 2;
          if (price > 0 && price < 1) ask[h] = price;
          if (bid > 0 && bid < offer && offer < 1) mid[h] = buyYes ? middle : 1 - middle;
        }
        out.push({
          game_id: id, start: r.start, kind: r.kind, stat: r.stat, subject: r.subject, buyYes, over: bet.yes, p: v.p, low: v.low, lowChecked: checked ? checked.view(bet).low : v.low,
          paid: buyYes ? r.paid : 1 - r.paid, ask, mid,
        });
      }
    }
    if (++n % 25 === 0) say(`${league}: ${n} games replayed`);
  }
  return out;
}

// -- what the comparison shows ------------------------------------------------------------------
/** Hours before the game, a typical time to scan. */
const READ_AT = 3;

interface Bought { game_id: string; p: number; low: number; need: number; paid: number }

/** Win rate against the rate the price needed. `se` counts each game once, since its bets move together. */
export function recordOf(f: readonly Bought[]): PriceRecord {
  const n = f.length, gain = mean(f.map((r) => r.paid - r.need)), games = [...groupBy(f, (r) => r.game_id).values()];
  const se = n ? Math.sqrt(sum(games.map((g) => (sum(g.map((r) => r.paid - r.need)) - g.length * gain) ** 2))) / n : 0, of = (k: keyof Omit<Bought, "game_id">) => round(mean(f.map((r) => r[k])), 4);
  return { picks: n, games: games.length, model: of("p"), low: of("low"), needed: of("need"), won: of("paid"), se: round(se, 4) };
}

/**
 * Pull each market's result toward the average of all of them, by how little evidence it has.
 *
 * With a dozen markets one will look good by luck. A market counts as proven only if its result still beats the price
 * after this, with 90% confidence.
 */
export function steady(groups: Record<string, PriceRecord>): Record<string, PriceRecord> {
  const all = Object.values(groups), x = all.map((g) => g.won - g.needed), v = all.map((g) => Math.max(g.se, 0.35 / Math.sqrt(Math.max(g.games, 1))) ** 2);
  const w = v.map((s) => 1 / s), total = sum(w), middle = sum(w.map((a, i) => a * x[i])) / total, q = sum(w.map((a, i) => a * (x[i] - middle) ** 2));
  const between = all.length > 1 ? Math.max(0, (q - (all.length - 1)) / Math.max(total - sum(w.map((a) => a * a)) / total, 1e-9)) : 0;
  const wr = v.map((s) => 1 / (s + between)), average = sum(wr.map((a, i) => a * x[i])) / sum(wr), doubt = 1 / sum(wr);
  return Object.fromEntries(Object.entries(groups).map(([name, g], i) => {
    const pull = between / (between + v[i]), edge = average + pull * (x[i] - average), sd = Math.sqrt(pull * v[i] + (1 - pull) ** 2 * doubt), edge_low = round(edge - 1.2816 * sd, 4);
    return [name, { ...g, edge: round(edge, 4), edge_low, proven: edge_low > 0 && g.picks >= 50 && g.games >= 30 }];
  }));
}

/** How accurate the exchange was, how accurate the model was, and how the app's own rule would have done. */
export function summarizeTest(rows: readonly Replayed[], settings: Settings, hours = READ_AT): PriceTest {
  const tight = rows.flatMap((r) => {
    const ask = r.ask[hours], mid = r.mid[hours];
    return r.buyYes && (r.paid === 0 || r.paid === 1) && mid !== null && ask !== null && mid >= 0.03 && mid <= 0.97 && ask - mid <= 0.05 ? [{ p: mid, y: r.paid, model: r.p }] : [];
  });
  const offers = rows.flatMap((r) => {
    const ask = r.ask[hours];
    if (ask === null) return [];
    const need = ask + 0.07 * ask * (1 - ask), low = settings.benchmark_guard ? r.lowChecked : r.low;
    // Neighboring lines are one idea, as in the app.
    return [{ game_id: r.game_id, p: r.p, low, need, paid: r.paid, edge: low - need, family: r.kind === "player" ? r.stat : r.kind, idea: [r.game_id, r.kind === "winner" ? "margin" : r.kind, r.subject, r.stat, r.over].join("|") }];
  });
  // The best line of each idea. Kalshi often lists one bet twice at the same price, so ties are common; they fall as they do in pandas.
  const clears = offers.filter((r) => r.edge >= settings.min_edge && r.p >= 0.02 && r.p <= 0.98).reverse(), best = new Map<string, (typeof offers)[number]>();
  for (const i of sortOrder(clears.map((r) => r.edge)).reverse()) if (!best.has(clears[i].idea)) best.set(clears[i].idea, clears[i]);
  const picks = [...best.values()], starts = rows.map((r) => r.start), day = (t: Time) => shortDay(dayOf(t));
  const gaps = [[0, 0.12], [0.12, 0.2], [0.2, 1]].flatMap(([above, upto]) => {
    const g = picks.filter((r) => r.p - r.need > above && r.p - r.need <= upto);
    return g.length >= 30 ? [{ above, upto, ...recordOf(g) }] : [];
  });
  const families = Object.fromEntries([...groupBy(picks, (r) => r.family)].filter(([, g]) => g.length >= 10).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, g]) => [k, recordOf(g)]));
  const tenth = (price: number) => Math.trunc(price * 10);      // multiplied, because 0.3 / 0.1 falls just short of 3 and would put 30 cents with the twenties
  return {
    hours, period: `${day(starts.reduce((a, b) => Math.min(a, b)))} to ${day(starts.reduce((a, b) => Math.max(a, b)))}`, games: new Set(rows.map((r) => r.game_id)).size, contracts: tight.length,
    market_brier: round(mean(tight.map((r) => (r.p - r.y) ** 2)), 4), model_brier: round(mean(tight.map((r) => (r.model - r.y) ** 2)), 4),
    market: reliability(tight, tenth).map((b) => ({ ...b, forecast: round(b.forecast, 4), actual: round(b.actual, 4) })), picks: recordOf(picks), gaps, families: steady(families),
  };
}

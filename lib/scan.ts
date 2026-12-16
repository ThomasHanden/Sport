/** Scan one game: read both venues, forecast, price every market, and rank what clears the edge. */
import { createHash } from "node:crypto";
import { betKey, describe, propKey, type Bet, type League } from "./contracts";
import * as explain from "./explain";
import { feedStatus, gameTitle, VENUES, type FeedStatus, type Game, type Venue, type VenueMarkets } from "./feeds/base";
import * as kalshi from "./feeds/kalshi";
import * as nflverse from "./feeds/nflverse";
import * as odds from "./feeds/odds";
import * as polymarketIntl from "./feeds/polymarketIntl";
import * as polymarketUs from "./feeds/polymarketUs";
import * as sdvNba from "./feeds/sdvNba";
import { kickoffWeather, type Weather } from "./feeds/weather";
import { commas, round } from "./format";
import { FetchError, type Source } from "./http";
import { windows } from "./log";
import { verifyStart } from "./matchups";
import { family, type Calibration } from "./models/common";
import { NbaModel } from "./models/nba";
import { NflModel } from "./models/nfl";
import { mean, quantile } from "./numeric";
import { resolver } from "./players";
import { midPrice } from "./pricing";
import type { Doubt, Facts, Group, HeadToHead } from "./results";
import type { Settings } from "./settings";
import { HOUR, MINUTE, now, startOfDay, type Time } from "./time";
import { backing, best, edge, Forecaster, priceListing, simulate, type BetView, type Price } from "./value";

/** How long a loaded model is reused before its files are checked again. */
const MODEL_AGE = 20 * MINUTE;
const FEEDS = { kalshi, polymarket_us: polymarketUs, polymarket_intl: polymarketIntl };
/** Books are requested one market at a time on Polymarket, so only the most promising are read. */
const MAX_BOOKS = 90;

/** Loaded statistics, kept between scans while the same server stays up. */
export class Models {
  private readonly kept = new Map<League, { at: number; made: Promise<explain.Model> }>();

  constructor(private readonly calib: Calibration) {}

  get(client: Source, league: League): Promise<explain.Model> {
    const have = this.kept.get(league);
    if (have && performance.now() - have.at < MODEL_AGE) return have.made;
    const made = league === "NFL" ? this.nfl(client) : this.nba(client);
    this.kept.set(league, { at: performance.now(), made });
    made.catch(() => { if (this.kept.get(league)?.made === made) this.kept.delete(league); });
    return made;
  }

  private async nfl(client: Source): Promise<NflModel> {
    const year = nflverse.currentSeason(), fitted = this.calib.raw.nfl ?? {};
    return new NflModel(await nflverse.load(client, [year - 3, year - 2, year - 1, year]), {}, fitted.play_rate, fitted.margin_weights);
  }

  private async nba(client: Source): Promise<NbaModel> {
    const year = sdvNba.currentSeason();
    return new NbaModel(await sdvNba.load(client, [year - 3, year - 2, year - 1, year]));
  }
}

/** What one scan of one game works with. */
export interface Tools {
  client: Source;
  settings: Settings;
  calib: Calibration;
  models: Models;
}

/** The research behind a bet on show. */
export interface Case {
  group: Group;
  view: BetView;
  backing: string;
  also: string[];
  flags: string[];
  support: string;
  risk: string;
  facts: Facts;
}

/** Everything found out about one game. */
export interface GameScan {
  game: Game;
  status: FeedStatus[];
  /** Why there is no forecast. */
  error: string;
  asOf: Time;
  listed: Partial<Record<Venue, number>>;
  links: Partial<Record<Venue, string>>;
  unsupported: Partial<Record<Venue, Record<string, number>>>;
  weather: Weather | null;
  names: Record<string, string>;
  found: Forecasted | null;
}
export interface Forecasted {
  model: explain.Model;
  ctx: explain.Context;
  forecaster: Forecaster;
  views: BetView[];
  benchmarks: odds.Benchmark[];
  benchNotes: string[];
  uncertain: Doubt[];
  /** Regulars with no open props anywhere. */
  unlisted: Doubt[];
  reportHours: number | null;
  inputs: string;
  head: HeadToHead;
  cases: Case[];
  /** What supports the model on every line that clears its price, whether or not it got a place of its own. */
  backed: ReadonlyMap<BetView, string>;
  dropped: string[];
}

/** Only games before this moment may inform the forecast. */
export const before = (g: Pick<GameScan, "asOf" | "game">): Time => Math.min(g.asOf, g.game.start);

// -- the steps ----------------------------------------------------------------------------------
export async function scanGame(tools: Tools, game: Game, overrides: Record<string, string> = {}): Promise<GameScan> {
  const { client, settings, calib } = tools;
  const g: GameScan = {
    game, status: [], error: "", asOf: now(), listed: {}, links: {}, unsupported: {}, weather: null, names: { [game.home.code]: game.home.nickname, [game.away.code]: game.away.nickname }, found: null,
  };
  let model: explain.Model | null = null, ctx: explain.Context | null = null;
  try {
    if (game.extra.no_stats) throw new RangeError(`The ${game.league} statistics schedule is down, so the model has no inputs for this game`);
    model = await tools.models.get(client, game.league);
    g.status.push(...model.data.status);
    g.asOf = now();
    ctx = await context(g, model, client, overrides);
  } catch (err) {
    if (!(err instanceof FetchError || err instanceof RangeError)) throw err;
    g.error = err instanceof FetchError ? err.reason : err.message;
    g.status.push(feedStatus(`${game.league} forecast`, false, g.error, { used_for: "Win chances" }));
  }
  const { resolve, known } = resolver(model, game), venues = await readVenues(g, tools, resolve);
  if (!model || !ctx) return g;

  const benchmarks: odds.Benchmark[] = [], benchNotes: string[] = [];
  if (game.league === "NFL") {
    const lines = odds.fromSchedule(game, g.status.find((s) => s.name.startsWith("NFL schedule"))?.source_updated_at ?? null);
    benchmarks.push(...lines.marks);
    benchNotes.push(...lines.notes);
  }
  const api = await odds.fromOddsApi(client, game, resolve), have = new Set(api.marks.map((b) => propKey(b.prop)));
  g.status.push(api.status);
  const marks = [...api.marks, ...benchmarks.filter((b) => !have.has(propKey(b.prop)))];
  const sim = simulate(ctx, settings, calib), forecaster = new Forecaster(sim, calib, settings, marks);
  for (const [id, info] of sim.info) g.names[id] = info.name;
  for (const [id, name] of known) g.names[id] ??= name;
  const views = priceAll(g, forecaster, venues);
  const found: Forecasted = {
    model, ctx, forecaster, views, benchmarks: marks, benchNotes, uncertain: uncertain(ctx), unlisted: [], reportHours: reportAge(game, ctx), inputs: fingerprint(model, ctx, tools),
    head: explain.headToHead(model, game, ctx, before(g)), cases: [], backed: new Map(), dropped: [],
  };
  g.found = found;
  await refresh(g.status, client, settings, worthChecking(views));
  const missing = new Map(unlisted(found, venues).map((u) => [u.id, u]));
  for (const u of found.uncertain) { u.props = missing.get(u.id)?.props ?? ""; missing.delete(u.id); }
  found.unlisted = [...missing.values()];
  await rank(g, found, tools);
  return g;
}

/** Project the game from what is known now. */
async function context(g: GameScan, model: explain.Model, client: Source, overrides: Record<string, string>): Promise<explain.Context> {
  const { game } = g, e = game.extra;
  if (explain.isNfl(model)) {
    const got = await kickoffWeather(client, game);
    g.weather = got.weather;
    if (got.status) g.status.push(got.status);
    const text = (k: string) => (typeof e[k] === "string" ? (e[k] as string) : null), num = (k: string) => (typeof e[k] === "number" ? (e[k] as number) : null);
    return model.context({
      season: num("season")!, week: num("week")!, home_team: game.home.code, away_team: game.away.code, kickoff: game.start, neutral: game.neutral, home_qb_id: text("home_qb_id"),
      home_qb_name: text("home_qb_name"), away_qb_id: text("away_qb_id"), away_qb_name: text("away_qb_name"), home_rest: num("home_rest"), away_rest: num("away_rest"), roof: text("roof"),
    }, overrides, g.weather);
  }
  return model.context({ season: Number(e.season), home_team: game.home.code, away_team: game.away.code, tip: game.start, neutral: game.neutral }, overrides);
}

/** Hours between the injury report and tip-off. Each file is captured about 11 PM Eastern the evening before its date. */
function reportAge(game: Game, ctx: explain.Context): number | null {
  if (ctx.league !== "NBA" || !ctx.notes.report_date) return null;
  return (game.start - (startOfDay(ctx.notes.report_date) - HOUR)) / HOUR;
}

/** A player's share of the game: snaps in the NFL, minutes out of 48 in the NBA. */
const people = (ctx: explain.Context) => (ctx.league === "NFL"
  ? [ctx.home, ctx.away].flatMap((s) => s.players.map((r) => ({ id: r.id, name: r.name, team: s.code, play: r.play, status: r.status, role: r.snap, note: "" })))
  : [ctx.home, ctx.away].flatMap((s) => s.players.map((r) => ({ id: r.id, name: r.name, team: s.code, play: r.play, status: r.status, role: r.minutes / 48, note: r.note }))));

/** Players with a real role whose status is open, biggest roles first. */
const uncertain = (ctx: explain.Context): Doubt[] => people(ctx).filter((r) => r.play >= 0.1 && r.play <= 0.95 && r.role >= (ctx.league === "NFL" ? 0.35 : 0.36) && r.status)
  .map((r) => ({ ...r, props: "" })).sort((a, b) => b.role - a.role);

/**
 * Regulars with no open player market anywhere, biggest roles first. Most still play, but it can be the first sign of
 * news, and it can be read without using any price.
 */
function unlisted({ ctx, forecaster: { sim } }: Forecasted, venues: readonly VenueMarkets[]): Doubt[] {
  const seen = new Set(venues.flatMap((v) => v.listings.flatMap((x) => (x.bet.prop.kind === "player" ? [x.bet.prop.subject] : [])))), paused = new Set(venues.flatMap((v) => [...v.paused]));
  return [ctx.home.code, ctx.away.code].flatMap((team) => {
    const mine = people(ctx).filter((r) => r.team === team && sim.info.has(r.id));
    if (mine.filter((r) => seen.has(r.id)).length < 4) return [];               // props for this team are not up yet
    return mine.filter((r) => {
      const f = sim.info.get(r.id)!.features;
      return !seen.has(r.id) && (ctx.league === "NBA" ? f.minutes >= 24 : Math.max(f.target_share, f.carry_share * 0.5) >= 0.14);
    }).map((r) => ({ ...r, status: "No injury note", note: "", props: paused.has(r.id) ? "paused on Kalshi" : "not listed" }));
  }).sort((a, b) => b.role - a.role);
}

/** Read every venue the settings allow. A venue that fails is reported and never sinks the scan. */
async function readVenues(g: GameScan, { client, settings }: Tools, resolve: Parameters<typeof kalshi.fetchGame>[2]): Promise<VenueMarkets[]> {
  const names: Venue[] = [];
  if (settings.use_kalshi) names.push("kalshi");
  if (settings.polymarket_venue === "us") names.push("polymarket_us");
  else if (settings.polymarket_venue === "international") names.push("polymarket_intl");
  const got = await Promise.all(names.map((name) => FEEDS[name].fetchGame(client, g.game, resolve, settings).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))));
  return names.flatMap((name, i) => {
    const label = VENUES[name] + " markets", used_for = "Prices, order books and settlement rules", it = got[i];
    const missing = (why: string, url = "") => { g.status.push(feedStatus(label, false, why, { url, used_for })); return []; };
    if (it instanceof FetchError) return missing(it.reason, it.url);
    if (it instanceof Error) return missing(`Unexpected response (${it.name}: ${it.message})`);       // a changed response must not sink the scan
    if (!it) return missing("This game is not listed");
    verifyStart(g.game, VENUES[name], it.start);
    g.links[name] = it.event_url;
    const count = (g.listed[name] = new Set(it.listings.map((x) => x.market_id)).size);
    g.unsupported[name] = { ...it.unsupported };
    g.status.push(feedStatus(label, true, `${commas(count)} markets read`, { url: it.event_url, fetched_at: now(), used_for }));
    return [it];
  });
}

/** Fingerprint of everything the simulation reads. It changes only when an input does. */
function fingerprint(model: explain.Model, ctx: explain.Context, { settings: s, calib }: Tools): string {
  const plain = (x: unknown): unknown => {
    if (typeof x === "number") return round(x, 6);
    if (Array.isArray(x)) return x.map(plain);
    return x && typeof x === "object" ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, plain(v)])) : x;
  };
  return createHash("sha256").update(JSON.stringify(plain([model.version, model.p, s.seed, s.draws, s.sims_per_draw, ctx, calib.raw.built_at]))).digest("hex").slice(0, 16);
}

// -- pricing ------------------------------------------------------------------------------------
/** The bet in the app's own words. */
export function words(g: Pick<GameScan, "game" | "names">, bet: Bet): string {
  const who = g.names[bet.prop.subject] ?? "", text = describe(bet, { home: g.game.home.nickname, away: g.game.away.nickname, player: who, team: who });
  return text + (bet.terms.absent === "protected" ? " (Protected)" : "");
}

/** Put every listing that settles the same way on one line, with the forecast for it. */
function priceAll(g: GameScan, forecaster: Forecaster, venues: readonly VenueMarkets[]): BetView[] {
  const { sim, settings } = forecaster, views = new Map<string, BetView>();
  for (const v of venues) {
    const skipped = (g.unsupported[v.venue] ??= {});
    for (const x of v.listings) {
      let why = sim.supports(x.bet.prop);
      if (!why && mean(sim.mask(x.bet.prop)) < 0.05) why = "Player is expected to sit out";
      if (why) {
        if (x.side === "yes" || x.side === "long" || x.bet.yes) skipped[why] = (skipped[why] ?? 0) + 1;
        continue;
      }
      const key = betKey(x.bet);
      let view = views.get(key);
      if (!view) views.set(key, (view = { view: forecaster.view(x.bet), text: words(g, x.bet), prices: [] }));
      view.prices.push(priceListing(view.view, x, settings, false));
    }
  }
  return [...views.values()];
}

type Priced = { view: BetView; price: Price };
const priced = (views: readonly BetView[]): Priced[] => views.flatMap((view) => view.prices.map((price) => ({ view, price })));

/** Listings whose full order book is worth a request: possible picks, near misses and main lines. */
function worthChecking(views: readonly BetView[]): Priced[] {
  const rows = priced(views), markets = new Set<string>();
  const rest = rows.filter((r) => r.price.listing.venue !== "kalshi").map((r) => {
    const { prop } = r.view.view.bet, main = prop.kind !== "player" && Math.abs(r.view.view.p - 0.5) < 0.12;
    return { r, score: (r.price.evaluation.netLow ?? -1) + (main ? 0.05 : 0) };
  }).sort((a, b) => b.score - a.score);
  const chosen = rest.filter(({ r, score }) => {
    const id = r.price.listing.market_id;
    if (!markets.has(id) && (markets.size >= MAX_BOOKS || score < -0.12)) return false;
    markets.add(id);
    return true;
  });
  return [...rows.filter((r) => r.price.listing.venue === "kalshi"), ...chosen.map((x) => x.r)];            // Kalshi's books come 100 to a request
}

/** Fetch live order books and price again. A venue that fails keeps its earlier quotes and is reported. */
export async function refresh(status: FeedStatus[], client: Source, settings: Settings, rows: readonly Priced[]): Promise<void> {
  const venues = [...new Set(rows.map((r) => r.price.listing.venue))], began = now();
  const failed = await Promise.all(venues.map(async (venue) => {
    const mine = rows.filter((r) => r.price.listing.venue === venue);
    try { await FEEDS[venue].refresh(client, mine.map((r) => r.price.listing)); } catch (err) {
      if (err instanceof FetchError) return feedStatus(VENUES[venue] + " order books", false, err.reason, { url: err.url, used_for: "Depth and fills" });
      throw err;
    }
    for (const { view, price } of mine) {
      const q = price.listing.quote;
      Object.assign(price, priceListing(view.view, price.listing, settings, q !== null && q.depthKnown && q.fetchedAt >= began));
    }
    return null;
  }));
  status.push(...failed.filter((x) => x !== null));
}

// -- ranking ------------------------------------------------------------------------------------
/** Neighboring lines on one player and stat are the same bet, and so are a spread and a moneyline. */
export function slot({ prop: p, yes }: Bet): string {
  return [p.game_id, p.kind === "winner" ? "margin" : p.kind, p.subject, p.stat, yes].join("|");
}

/** List the best of each idea and mention the rest. `views` come best first. */
export function onePerIdea<T extends { text: string }>(views: readonly T[], bet: (v: T) => Bet): { view: T; also: string[] }[] {
  const out = new Map<string, { view: T; also: string[] }>();
  for (const view of views) {
    const key = slot(bet(view)), have = out.get(key);
    if (!have) out.set(key, { view, also: [] });
    else if (view.text !== have.view.text && !have.also.includes(view.text)) have.also.push(view.text);
  }
  return [...out.values()];
}

export const tooFar = (p: number, breakEven: number | null, settings: Settings): boolean => breakEven !== null && p - breakEven > settings.max_lead_gap;

/** Separate bets that something besides the model supports from those resting on the model alone. `buys` come best first. */
export function split<T extends { text: string }>(buys: readonly T[], read: (v: T) => { bet: Bet; p: number; breakEven: number | null; backing: string }, settings: Settings): { group: Group; view: T; also: string[] }[] {
  const backed = (v: T) => !settings.require_support || read(v).backing !== "", bet = (v: T) => read(v).bet;
  const singles = onePerIdea(buys.filter(backed), bet), taken = new Set(singles.map((x) => slot(bet(x.view))));
  const alone = onePerIdea(buys.filter((v) => !backed(v) && !taken.has(slot(bet(v)))), bet);
  return [...singles.map((x) => ({ group: "single" as const, ...x })), ...alone.map((x) => ({ group: tooFar(read(x.view).p, read(x.view).breakEven, settings) ? "far" as const : "lead" as const, ...x }))];
}

/** A buy at a price read from the full order book. */
export const isGood = (v: BetView): boolean => { const b = best(v); return b !== null && b.evaluation.label === "Buy" && b.live; };
export const byEdge = (a: BetView, b: BetView): number => edge(b) - edge(a);

/** Read the books behind every candidate once more, then sort by the edge at the low end of the range. */
async function rank(g: GameScan, f: Forecasted, { client, settings, calib }: Tools): Promise<void> {
  const hot = priced(f.views).filter(({ price }) => price.evaluation.label === "Buy" || price.evaluation.label === "Too thin"), earlier = f.views.filter(isGood);
  if (hot.length) await refresh(g.status, client, settings, hot);
  f.dropped = earlier.filter((v) => !isGood(v)).map((v) => `${v.text} (${gameTitle(g.game)}): the price moved while the scan ran`);
  const buys = f.views.filter(isGood).sort(byEdge), why = new Map(buys.map((v) => [v, backing(v.view, best(v)!.evaluation, calib, settings)]));
  const picks = split(buys, (v) => ({ bet: v.view.bet, p: v.view.p, breakEven: best(v)!.evaluation.breakEven, backing: why.get(v)! }), settings);
  f.backed = why;
  const taken = new Set(picks.map((x) => slot(x.view.view.bet)));
  const near = f.views.filter((v) => { const b = best(v); return b && b.evaluation.label !== "Buy" && b.evaluation.netLow !== null && b.live && v.view.p > 0.05 && v.view.p < 0.95; }).sort(byEdge);
  const close = onePerIdea(near, (v) => v.view.bet).filter((x) => !taken.has(slot(x.view.view.bet))).slice(0, 12);
  f.cases = [...picks, ...close.map((x) => ({ group: "near" as const, ...x }))].map((x) => ({ ...x, backing: why.get(x.view) ?? "", ...evidence(g, f, x.view, settings) }));
}

/** The research behind one bet. */
function evidence(g: GameScan, f: Forecasted, v: BetView, settings: Settings): Pick<Case, "flags" | "support" | "risk" | "facts"> {
  const { prop } = v.view.bet, { sim, calib } = f.forecaster, b = best(v), role = explain.roleColumns(prop);
  const { log, whose } = explain.propLog(f.model, prop, g.game.home.code, g.game.away.code, v.view.bet.yes, before(g)), wins = windows(log, f.ctx.season, role);
  const x = explain.values(sim, prop), info = prop.kind === "player" ? sim.info.get(prop.subject)! : null;
  const support = explain.support(v.view, wins, x, g.names, whose, b?.evaluation.breakEven ?? null);
  const doubts = [...f.uncertain, ...f.unlisted].sort((p, q) => q.role - p.role);
  const risk = explain.risk(v.view, b, sim, f.ctx, calib.error(family(prop.league, prop)), settings.market_gap_flag, g.weather, f.reportHours, doubts, wins);
  const rival = info ? (info.team === f.ctx.home.code ? f.ctx.home.opp : f.ctx.away.opp) : "", mid = b?.listing.quote ? midPrice(b.listing.quote) : null, flags: string[] = [];
  if (mid && v.view.p - mid.toNumber() >= settings.market_gap_flag) flags.push("Far from the market");
  if (info && info.play > 0 && info.play < 0.9) flags.push("May not play");
  const [low, high] = quantile(x, [0.1, 0.9]);
  return {
    flags, support, risk,
    facts: { mean: mean(x), low, high, windows: wins, log: log.slice(-10), role, whose, meetings: info ? log.filter((r) => r.opp === rival).map((r) => ({ ts: r.ts, value: r.value, won: r.won })) : [] },
  };
}

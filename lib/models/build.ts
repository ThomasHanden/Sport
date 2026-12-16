/** Build calibration.json: tune on past seasons, freeze, then score the held-out season. Run with `npm run calibrate`. */
import type { League } from "../contracts";
import type { Game } from "../feeds/base";
import * as nflverse from "../feeds/nflverse";
import * as sdvNba from "../feeds/sdvNba";
import { round } from "../format";
import { FetchError, type Source } from "../http";
import { evenly, groupBy, mean, quantile } from "../numeric";
import { resolver } from "../players";
import { devig } from "../pricing";
import { DEFAULTS } from "../settings";
import { DAY, dayOf, iso, now, shortDay } from "../time";
import { corrected, fitCorrection, nflMarginWeights, nflPlayRates, reliability, runNba, runNfl, score, type Graded, type Simulated } from "./backtest";
import { Calibration, type Bucket, type CalibrationRecord, type ClosingLine, type Disagreement, type FamilyRecord, type PriceTest } from "./common";
import { NbaModel, VERSION as NBA_VERSION } from "./nba";
import { NflModel, VERSION as NFL_VERSION } from "./nfl";
import { collect, finished, replay, summarizeTest, WINDOW, type Say, type Stage } from "./pastPrices";

const NFL_TUNE = [2023, 2024, 2025], NFL_TEST = 2026, NBA_TUNE = 2026, NBA_TEST = 2027;
/** Never claim a market family is better calibrated than this. */
const FLOOR = 0.015;
/** Families with too few past games to measure. */
const DEFAULT_ERROR = 0.05, MIN_LINES = 400, MIN_GAMES = 60;
/** Seasons until a past game counts half as much toward the correction. */
const HALF_LIFE = 1;

type Families = Record<string, FamilyRecord>;
/** Puts every game on one time line measured in seasons, such as 2026.4. */
type Clock = ReadonlyMap<string, number>;
const span = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** Slope and shift for each market family, from games before `at` only. Recent games count more. */
export function fit(rows: readonly Graded[], clock: Clock, at: number): Families {
  const past = rows.filter((r) => clock.get(r.game_id)! < at && r.p > 0.02 && r.p < 0.98);
  return Object.fromEntries([...groupBy(past, (r) => r.family)].filter(([, mine]) => mine.length >= 100).map(([fam, mine]) => {
    const { slope, shift } = fitCorrection(mine, mine.map((r) => 0.5 ** ((at - clock.get(r.game_id)!) / HALF_LIFE)));
    return [fam, { slope: round(slope, 4), shift: round(shift, 4) }];
  }));
}

/** Add each family's past error. Both sets of rows must already be corrected. */
export function attachErrors(families: Families, tune: readonly Graded[], test: readonly Graded[]): Families {
  const before = score(tune), after = score(test), out: Families = {};
  for (const fam of [...new Set(tune.map((r) => r.family))].sort()) {
    const t = after.get(fam), b = before.get(fam), enough = t !== undefined && (t.lines >= MIN_LINES || fam.endsWith(":winner")) && t.games >= MIN_GAMES;
    const seen = [enough ? t : undefined, b].flatMap((x) => (x ? [x.error] : []));
    // The larger of the two periods' gaps, so one lucky season cannot narrow the range.
    out[fam] = { ...(families[fam] ?? { slope: 1, shift: 0 }), error: round(Math.max(enough ? FLOOR : DEFAULT_ERROR, ...seen), 4) };
    if (t) {
      Object.assign(out[fam], {
        test_lines: t.lines, test_games: t.games, test_forecast: round(t.mean_p, 4), test_actual: round(t.hit_rate, 4), test_brier: round(t.brier, 4), test_baseline: round(t.brier_line_average, 4),
        test_error: round(t.error, 4),
      });
    }
  }
  return out;
}

/**
 * Score the test season in order. Each block of games is corrected using only games played before it.
 *
 * Gives the corrected test rows, the correction in force at each stage, and the one to use from now on.
 */
export function walkForward(tune: readonly Graded[], test: readonly Graded[], clock: Clock, blocks: number): { scored: Graded[]; stages: Stage[]; final: Families } {
  const both = [...tune, ...test], at = test.map((r) => clock.get(r.game_id)!), cuts = [...new Set(quantile(at, evenly(blocks).slice(0, -1)))];
  const stages: Stage[] = [], done: Graded[] = [];
  cuts.forEach((start, i) => {
    const families = fit(both, clock, start), end = cuts[i + 1] ?? Infinity;
    stages.push([start, attachErrors(families, corrected(tune, families), done)]);
    for (const r of corrected(test.filter((_, j) => at[j] >= start && at[j] < end), families)) done.push(r);
  });
  const final = fit(both, clock, at.reduce((a, b) => Math.max(a, b)) + 1e-6);
  return { scored: done, stages, final: attachErrors(final, corrected(tune, final), done) };
}

// -- against sportsbooks ------------------------------------------------------------------------
interface Compared { game: string; season: number; market: string; p: number; book: number; y: number; margin: number; total: number; mMargin: number; mTotal: number; bMargin: number; bTotal: number }

/** The model beside sportsbook closing lines on the same past games. `scores` holds simulated margins and totals. */
export function closingLines(model: NflModel, scores: ReadonlyMap<string, Simulated>, calib: Calibration): Compared[] {
  return model.data.games.flatMap((r) => {
    const sim = scores.get(r.game_id);
    if (!sim || r.home_moneyline === null) return [];
    const margin = r.home_score! - r.away_score!, total = r.home_score! + r.away_score!, share = (x: Int32Array, hit: (v: number) => boolean) => x.reduce((n, v) => n + (hit(v) ? 1 : 0), 0) / x.length;
    const base = { game: r.game_id, season: r.season, margin, total, mMargin: mean(sim.margin), mTotal: mean(sim.total), bMargin: r.spread_line ?? NaN, bTotal: r.total_line ?? NaN }, out: Compared[] = [];
    const win = calib.adjust("NFL:winner", share(sim.margin, (v) => v > 0) / Math.max(1 - share(sim.margin, (v) => v === 0), 1e-9));
    if (margin !== 0) out.push({ ...base, market: "winner", p: win, book: devig(r.home_moneyline, r.away_moneyline!), y: margin > 0 ? 1 : 0 });
    for (const [market, x, line, over, under, real] of [["margin", sim.margin, r.spread_line, r.home_spread_odds, r.away_spread_odds, margin], ["total", sim.total, r.total_line, r.over_odds, r.under_odds, total]] as const) {
      if (line === null || Number.isInteger(line) || over === null || under === null) continue;
      out.push({ ...base, market, p: calib.adjust("NFL:" + market, share(x, (v) => v > line)), book: devig(over, under), y: real > line ? 1 : 0 });
    }
    return out;
  });
}

/** Accuracy on the held-out season. The closing line is the harder test. */
export function versusClosingLine(all: readonly Compared[], season: number): ClosingLine {
  const f = all.filter((r) => r.season === season), w = f.filter((r) => r.market === "winner"), games = [...new Map([...f].reverse().map((r) => [r.game, r])).values()];
  const brier = (k: "p" | "book") => round(mean(w.map((r) => (r[k] - r.y) ** 2)), 4), rmse = (a: "margin" | "total", b: "mMargin" | "bMargin" | "mTotal" | "bTotal") => round(Math.sqrt(mean(games.map((r) => (r[a] - r[b]) ** 2))), 2);
  return {
    games: w.length, model_brier: brier("p"), book_brier: brier("book"), model_margin_rmse: rmse("margin", "mMargin"), book_margin_rmse: rmse("margin", "bMargin"), model_total_rmse: rmse("total", "mTotal"),
    book_total_rmse: rmse("total", "bTotal"),
  };
}

/** When the model gave a side at least `gap` more than the closing line did, how often did that side win? */
export function disagreements(f: readonly Compared[], gap: number): Disagreement {
  const m = f.map((r) => (r.p >= r.book ? r : { p: 1 - r.p, book: 1 - r.book, y: 1 - r.y })).filter((r) => r.p - r.book >= gap), of = (k: "p" | "book" | "y") => round(mean(m.map((r) => r[k])), 4);
  return m.length >= 30 ? { gap, bets: m.length, model: of("p"), book: of("book"), actual: of("y") } : { gap, bets: m.length };
}

// -- one league at a time -----------------------------------------------------------------------
/** The calibration file while it is being made. */
type Built = CalibrationRecord & Required<Pick<CalibrationRecord, "models" | "families" | "reliability" | "periods" | "price_test">>;
interface Fitted { model: NflModel | NbaModel; stages: Stage[]; clock: Clock }
const neat = (rows: Bucket[]): Bucket[] => rows.map((b) => ({ ...b, forecast: round(b.forecast, 4), actual: round(b.actual, 4) }));
const games = (rows: readonly Graded[]): number => new Set(rows.map((r) => r.game_id)).size;

async function buildNfl(client: Source, out: Built, say: Say): Promise<Fitted> {
  say("Loading NFL seasons");
  const data = await nflverse.load(client, span(2021, NFL_TEST)), plain = new NflModel(data), rates = nflPlayRates(plain, span(2021, NFL_TEST - 1));
  const weights = nflMarginWeights(plain, NFL_TUNE, span(2015, NFL_TEST - 1)), model = new NflModel(data, {}, rates, weights), scores = new Map<string, Simulated>();
  say(`Tuning NFL on ${NFL_TUNE[0]}-${NFL_TUNE.at(-1)}`);
  const tune = runNfl(model, NFL_TUNE, scores);
  say(`Scoring the held-out ${NFL_TEST} NFL season in order`);
  const test = runNfl(model, [NFL_TEST], scores), clock = new Map(data.games.map((g) => [g.game_id, g.season + g.week / 23]));
  const { scored, stages, final } = walkForward(tune, test, clock, 7);
  Object.assign(out.families, final);
  out.nfl = { play_rate: rates, margin_weights: weights };
  out.reliability.NFL = neat(reliability(scored));
  say("Comparing with sportsbook closing lines");
  const lines = closingLines(model, scores, new Calibration({ families: stages[0][1] }));
  out.closing_line = { NFL: versusClosingLine(lines, NFL_TEST) };
  out.disagreement = { NFL: [0.05, 0.1, 0.15].map((gap) => disagreements(lines, gap)), seasons: `2023 to ${NFL_TEST}` };
  const last = Math.max(...data.games.filter((g) => g.season === NFL_TEST && g.home_score !== null).map((g) => g.week));
  out.periods.NFL = { tuned_on: "2023 to 2025 regular seasons", tested_on: `2026 regular season, weeks 1 to ${last}`, test_games: games(test), test_lines: test.length };
  return { model, stages, clock };
}

async function buildNba(client: Source, out: Built, say: Say): Promise<Fitted> {
  say("Loading NBA seasons");
  const model = new NbaModel(await sdvNba.load(client, span(2023, 2027)));
  say("Tuning NBA on 2025-26");
  const tune = runNba(model, NBA_TUNE, true);
  say("Scoring the held-out 2026-27 NBA season in order");
  const test = runNba(model, NBA_TEST, false), start = new Map<number, number>();
  for (const g of model.g) start.set(g.season, Math.min(start.get(g.season) ?? Infinity, g.ts));
  const clock = new Map(model.g.map((g) => [g.game_id, g.season + (g.ts - start.get(g.season)!) / (230 * DAY)])), { scored, stages, final } = walkForward(tune, test, clock, 7);
  Object.assign(out.families, final);
  out.reliability.NBA = neat(reliability(scored));
  out.periods.NBA = {
    tuned_on: "2025-26 regular season (who played was known)",
    tested_on: `2026-27 regular season through ${shortDay(dayOf(model.g.reduce((a, g) => Math.max(a, g.ts), 0)))}, using each day's injury report`, test_games: games(test), test_lines: test.length,
  };
  return { model, stages, clock };
}

/** Replay the app's own rule on this season's finished games at the prices Kalshi showed before them. */
async function againstPrices(client: Source, league: League, { model, stages, clock }: Fitted, say: Say): Promise<PriceTest> {
  say(`Reading past ${league} prices from Kalshi`);
  const rows = await collect(client, league, finished(model), (game: Game) => resolver(model, game).resolve, now() - WINDOW, DEFAULTS, say);
  return summarizeTest(replay(model, league, rows, stages, clock, DEFAULTS, say), DEFAULTS);
}

/** Rebuild the record for some or all leagues. A league that is left out keeps what is on file. */
export async function build(client: Source, onFile: CalibrationRecord | null, leagues: readonly League[], say: Say): Promise<CalibrationRecord> {
  const start = leagues.length < 2 && onFile ? structuredClone(onFile) : {}, out: Built = { default_error: DEFAULT_ERROR, models: {}, families: {}, reliability: {}, periods: {}, price_test: {}, ...start };
  for (const [league, run, version] of [["NFL", buildNfl, NFL_VERSION], ["NBA", buildNba, NBA_VERSION]] as const) {
    if (!leagues.includes(league)) continue;
    out.families = Object.fromEntries(Object.entries(out.families).filter(([k]) => !k.startsWith(league + ":")));
    const fitted = await run(client, out, say), before = onFile?.price_test?.[league];
    out.models[league] = version;
    try { out.price_test[league] = await againstPrices(client, league, fitted, say); } catch (err) {
      if (!(err instanceof FetchError)) throw err;
      say(`Kept the ${league} price test on file: ${err.reason}`);
      if (before) out.price_test[league] = before;
    }
  }
  return { ...out, built_at: iso(now()) };
}

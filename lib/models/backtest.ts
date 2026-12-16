/**
 * Walk-forward tests. Every forecast uses only rows that kicked off before the game it predicts.
 *
 * Tuning seasons set the model constants and the calibration correction. The test season is scored once with those
 * frozen, and its errors feed the probability range the app shows.
 */
import { prop as makeProp, type League, type Prop } from "../contracts";
import type { NflGame } from "../feeds/nflverse";
import { round } from "../format";
import { clip, evenly, groupBy, mean, quantile, searchsorted } from "../numeric";
import { Rng } from "../random";
import type { Time } from "../time";
import { Calibration, family, type Bucket, type FamilyRecord, type Sim } from "./common";
import { simulateNba, type Meeting, type NbaContext, type NbaModel } from "./nba";
import { NflModel, overtime, score as scorePoints, simulateNfl } from "./nfl";

type Lines = Record<string, readonly number[]>;
/** Lines scored for each stat. They span the range venues actually list. */
export const NFL_LINES: Lines = {
  receiving_yards: [15, 25, 40, 50, 60, 75, 100], receptions: [2, 3, 4, 5, 6, 8], rushing_yards: [10, 25, 40, 50, 60, 75, 100], passing_yards: [175, 200, 225, 250, 275, 300],
  passing_tds: [1, 2, 3], touchdowns: [1, 2], pass_attempts: [28, 32, 36, 40], completions: [17, 20, 23, 26], rush_attempts: [6, 10, 13, 16, 20], interceptions: [1, 2],
  scrimmage_yards: [25, 50, 75, 100],
};
export const NBA_LINES: Lines = {
  points: [8, 10, 12, 15, 18, 20, 25, 30], rebounds: [3, 4, 5, 6, 8, 10, 12], assists: [2, 3, 4, 5, 6, 8, 10], threes: [1, 2, 3, 4, 5], pra: [10, 15, 20, 25, 30, 35, 40],
  double_double: [1], triple_double: [1],
};
export const NFL_TEAM: Lines = { margin: [-13, -9, -6, -2, 1, 4, 7, 10, 14], total: [34, 38, 41, 44, 47, 51, 55], team_total: [14, 17, 21, 24, 28, 31] };
export const NBA_TEAM: Lines = { margin: [-12, -8, -5, -2, 3, 6, 9, 13], total: [205, 212, 218, 224, 230, 236, 243], team_total: [100, 105, 110, 115, 120, 125] };

/** One graded line: the forecast and what happened. */
export interface Graded {
  family: string;
  game_id: string;
  subject: string;
  line: number;
  p: number;
  /** 1 if it won. */
  y: number;
}
/** Player -> what each did in one game. */
export type Box = ReadonlyMap<string, Readonly<Record<string, number>>>;

const count = (a: ArrayLike<number>, hit: (x: number) => boolean): number => { let n = 0; for (let i = 0; i < a.length; i++) if (hit(a[i])) n++; return n; };

/** Every line one finished game can grade. */
export function scoreSim(sim: Sim, gameId: string, homePts: number, awayPts: number, actual: Box | undefined, lines: Lines, teamLines: Lines): Graded[] {
  const rows: Graded[] = [], { league } = sim, margin = homePts - awayPts;
  const add = (prop: Prop, value: number) => {
    const mask = sim.mask(prop), live = count(mask, (x) => x === 1);
    if (live < 4) return;
    const hits = sim.hits(prop);
    let won = 0;
    for (let d = 0; d < sim.draws; d++) if (mask[d]) for (let i = d * sim.sims; i < (d + 1) * sim.sims; i++) won += hits[i];
    rows.push({ family: family(league, prop), game_id: gameId, subject: prop.subject, line: prop.threshold, p: won / (live * sim.sims), y: value >= prop.threshold ? 1 : 0 });
  };
  if (margin !== 0) {
    const gaps = margins(sim), n = gaps.length, wins = count(gaps, (x) => x > 0) / n, ties = count(gaps, (x) => x === 0) / n;
    rows.push({ family: league + ":winner", game_id: gameId, subject: "", line: 1, p: wins / Math.max(1 - ties, 1e-9), y: margin > 0 ? 1 : 0 });
  }
  for (const k of teamLines.margin) add(makeProp(league, gameId, "margin", k), margin);
  for (const k of teamLines.total) add(makeProp(league, gameId, "total", k), homePts + awayPts);
  for (const [code, pts] of [[sim.meta.home, homePts], [sim.meta.away, awayPts]] as const) for (const k of teamLines.team_total) add(makeProp(league, gameId, "team_total", k, code), pts);
  for (const [id, stats] of sim.players) {
    const real = actual?.get(id);
    if (!real) continue;                                  // did not play: the contract would have been void
    for (const stat of Object.keys(stats)) if (stat in lines && stat in real) for (const k of lines[stat]) add(makeProp(league, gameId, "player", k, id, stat), real[stat]);
  }
  return rows;
}

export const margins = (sim: Sim): Int32Array => sim.home.map((h, i) => h - sim.away[i]);
export const totals = (sim: Sim): Int32Array => sim.home.map((h, i) => h + sim.away[i]);

// -- scoring ------------------------------------------------------------------------------------
/** How far a correction is expected to sit from "none needed". */
const PRIOR_SLOPE_SD = 0.08, PRIOR_SHIFT_SD = 0.1;

/** A 2 x 2 matrix, by rows. */
type Square = [number, number, number, number];
const inverse = ([a, b, c, d]: Square): Square => { const det = a * d - b * c; return [d / det, -b / det, -c / det, a / det]; };
const times = ([a, b, c, d]: Square, [e, f, g, h]: Square): Square => [a * e + b * g, a * f + b * h, c * e + d * g, c * f + d * h];
const apply = ([a, b, c, d]: Square, [x, y]: [number, number]): [number, number] => [a * x + b * y, c * x + d * y];

/**
 * Slope and shift that best line up past forecasts with results, moved only as far as the evidence supports.
 *
 * Lines from one game win or lose together, so evidence is counted by game. A handful of games barely moves the
 * correction away from "none"; several hundred can.
 */
export function fitCorrection(rows: readonly Pick<Graded, "p" | "y" | "game_id">[], weights?: ArrayLike<number>): { slope: number; shift: number } {
  const n = rows.length, x = Float64Array.from(rows, (r) => { const p = clip(r.p, 1e-4, 1 - 1e-4); return Math.log(p / (1 - p)); }), w = weights ?? new Float64Array(n).fill(1);
  let shift = 0, slope = 1, H: Square = [1, 0, 0, 1];
  const chance = (i: number) => 1 / (1 + Math.exp(-(shift + slope * x[i])));
  for (let round = 0; round < 50; round++) {
    let a = 0, b = 0, d = 0, g0 = 0, g1 = 0;
    for (let i = 0; i < n; i++) {
      const q = chance(i), v = w[i] * q * (1 - q), miss = w[i] * (rows[i].y - q);
      a += v; b += v * x[i]; d += v * x[i] * x[i]; g0 += miss; g1 += miss * x[i];
    }
    H = [a + 1e-6, b, b, d + 1e-6];
    const step = apply(inverse(H), [g0, g1]);
    shift += clip(step[0], -0.5, 0.5);
    slope += clip(step[1], -0.5, 0.5);
    if (Math.max(Math.abs(step[0]), Math.abs(step[1])) < 1e-8) break;
  }
  const perGame = new Map<string, [number, number]>();
  for (let i = 0; i < n; i++) {
    const miss = w[i] * (rows[i].y - chance(i)), got = perGame.get(rows[i].game_id) ?? [0, 0];
    got[0] += miss; got[1] += miss * x[i];
    perGame.set(rows[i].game_id, got);
  }
  const S: Square = [0, 0, 0, 0];
  for (const [u, v] of perGame.values()) { S[0] += u * u; S[1] += u * v; S[2] += u * v; S[3] += v * v; }
  const inv = inverse(H);
  let noise = times(times(inv, S), inv);
  const spread = times(noise, H);
  if (spread[0] + spread[3] < 2) noise = inv;            // a few games can look steadier than separate lines would; never trust that
  const trust: [number, number] = [PRIOR_SHIFT_SD ** 2, PRIOR_SLOPE_SD ** 2];
  const pull = apply(inverse([trust[0] + noise[0], noise[1], noise[2], trust[1] + noise[3]]), [shift, slope - 1]);
  return { shift: trust[0] * pull[0], slope: 1 + trust[1] * pull[1] };
}

/**
 * Typical gap between forecast and observed frequency, with luck removed.
 *
 * Lines in one game are correlated, so the luck in each bin is measured by game, not by line.
 */
export function calibrationError(rows: readonly Pick<Graded, "p" | "y" | "game_id">[], bins = 10): number {
  const edges = [...new Set(quantile(rows.map((r) => r.p), evenly(bins)))], top = Math.max(edges.length - 2, 0);
  const place = (p: number) => { let at = searchsorted(edges, p); while (at < edges.length && edges[at] <= p) at++; return clip(at - 1, 0, top); };
  let total = 0, weight = 0;
  for (const bin of groupBy(rows, (r) => place(r.p)).values()) {
    const m = bin.length, gap = bin.reduce((a, r) => a + (r.y - r.p), 0) / m, games = [...groupBy(bin, (r) => r.game_id).values()].map((g) => g.reduce((a, r) => a + (r.y - r.p), 0));
    const luck = games.reduce((a, g) => a + (g - (gap * m) / games.length) ** 2, 0) / m ** 2;
    total += m * (gap ** 2 - luck);
    weight += m;
  }
  return Math.sqrt(Math.max(total / Math.max(weight, 1), 0));
}

export interface Score {
  family: string;
  lines: number;
  games: number;
  mean_p: number;
  hit_rate: number;
  brier: number;
  /** Squared error of always guessing how often that line wins. */
  brier_line_average: number;
  slope: number;
  shift: number;
  error: number;
}

const byFamily = (rows: readonly Graded[]): [string, Graded[]][] => [...groupBy(rows, (r) => r.family)].sort(([a], [b]) => (a < b ? -1 : 1));

/** Accuracy by market family. The chances must already be corrected. */
export function score(rows: readonly Graded[]): Map<string, Score> {
  const out = new Map<string, Score>();
  for (const [fam, all] of byFamily(rows)) {
    const kept = all.filter((r) => r.p > 0.03 && r.p < 0.97);
    if (kept.length < 30) continue;
    const usual = new Map([...groupBy(kept, (r) => r.line)].map(([line, g]) => [line, mean(g.map((r) => r.y))]));
    out.set(fam, {
      family: fam, lines: kept.length, games: new Set(all.map((r) => r.game_id)).size, mean_p: mean(kept.map((r) => r.p)), hit_rate: mean(kept.map((r) => r.y)),
      brier: mean(kept.map((r) => (r.p - r.y) ** 2)), brier_line_average: mean(kept.map((r) => (usual.get(r.line)! - r.y) ** 2)), ...fitCorrection(kept), error: calibrationError(kept),
    });
  }
  return out;
}

/** Forecast buckets against what happened. `tenth` says which tenth a chance belongs to. */
export function reliability(rows: readonly Pick<Graded, "p" | "y">[], tenth = (p: number): number => Math.trunc(p / 0.1)): Bucket[] {
  return [...groupBy(rows, (r) => Math.min(tenth(r.p), 9))].sort(([a], [b]) => a - b)
    .map(([b, g]) => ({ bucket: `${10 * b}-${10 * b + 10}%`, forecast: mean(g.map((r) => r.p)), actual: mean(g.map((r) => r.y)), lines: g.length }));
}

/** The same rows with each family's correction applied. */
export function corrected(rows: readonly Graded[], families: Record<string, FamilyRecord>): Graded[] {
  const calib = new Calibration({ families });
  return rows.map((r) => ({ ...r, p: calib.adjust(r.family, r.p) }));
}

// -- NFL ----------------------------------------------------------------------------------------
/** Game -> player -> what really happened, under the names the app's markets use. */
export function nflActuals(model: NflModel): Map<string, Map<string, Record<string, number>>> {
  const out = new Map<string, Map<string, Record<string, number>>>();
  for (const r of model.pg) {
    const game = out.get(r.game_id) ?? new Map<string, Record<string, number>>();
    game.set(r.player_id, {
      receiving_yards: r.receiving_yards, receptions: r.receptions, rushing_yards: r.rushing_yards, passing_yards: r.passing_yards, passing_tds: r.passing_tds,
      touchdowns: r.rushing_tds + r.receiving_tds + r.special_teams_tds + r.def_tds + r.fumble_recovery_tds, pass_attempts: r.attempts, completions: r.completions,
      rush_attempts: r.carries, interceptions: r.passing_interceptions, scrimmage_yards: r.rushing_yards + r.receiving_yards,
    });
    out.set(r.game_id, game);
  }
  return out;
}

export const nflGameRow = (r: NflGame) => ({ ...r, kickoff: r.kickoff!, neutral: r.location === "Neutral" });
const gone = (r: NflGame): boolean => r.home_score !== null;
/** Simulated margins and totals of one game. */
export type Simulated = { margin: Int32Array; total: Int32Array };

/** `scores`, when given, collects each game's simulated margin and total for the closing-line comparison. */
export function runNfl(model: NflModel, seasons: readonly number[], scores?: Map<string, Simulated>, { draws = 40, sims = 150, before = Infinity }: { draws?: number; sims?: number; before?: Time } = {}): Graded[] {
  const games = model.data.games.filter((g) => seasons.includes(g.season) && g.week >= 1 && g.week <= 18 && gone(g) && g.game_type === "REG" && (before === Infinity || (g.kickoff !== null && g.kickoff < before)));
  const actual = nflActuals(model);
  return games.flatMap((r, i) => {
    const sim = simulateNfl(model.context(nflGameRow(r), {}, r.wind === null ? null : { wind: r.wind }), draws, sims, 1000 + i, {}, model.marginWeights, model.p);
    scores?.set(r.game_id, { margin: margins(sim), total: totals(sim) });
    return scoreSim(sim, r.game_id, r.home_score!, r.away_score!, actual.get(r.game_id), NFL_LINES, NFL_TEAM);
  });
}

/** How often players with a real role suited up, by injury-report tag. */
export function nflPlayRates(model: NflModel, seasons: readonly number[]): Record<string, number> {
  const on = new Set(seasons), weekOf = new Map(model.data.games.map((g) => [g.game_id, g.week])), rows = model.pg.filter((r) => on.has(r.season) && r.group !== "QB");
  const played = new Set(rows.map((r) => `${r.player_id}|${r.season}|${r.week}`)), weeks = new Map<string, number[]>();
  for (const t of model.tg) {
    const week = weekOf.get(t.game_id)!, key = `${t.season}|${t.team}`;
    if (on.has(t.season) && week <= 18) weeks.set(key, [...(weeks.get(key) ?? []), week]);
  }
  for (const list of weeks.values()) list.sort((a, b) => a - b);
  const tags = new Map<string, { status: string; practice: string }>();
  for (const r of model.data.injuries) {
    if (!on.has(r.season)) continue;
    const practice = r.practice_status ?? "";
    tags.set(`${r.gsis_id}|${r.season}|${r.week}`, {
      status: r.report_status && r.report_status !== "Note" ? r.report_status : "",
      practice: practice.startsWith("Full") ? "Full" : practice.startsWith("Limited") ? "Limited" : practice.startsWith("Did") ? "DNP" : "",
    });
  }
  const tally = new Map<string, [number, number]>();
  for (const mine of groupBy(rows, (r) => `${r.player_id}|${r.season}|${r.team}`).values()) {
    const { player_id, season, team } = mine[0], snaps = new Map(mine.map((r) => [r.week, r.snap])), schedule = weeks.get(`${season}|${team}`) ?? [];
    schedule.forEach((week, i) => {
      const last = schedule.slice(Math.max(0, i - 3), i).flatMap((w) => (snaps.has(w) ? [snaps.get(w)!] : []));
      if (last.length < 2 || mean(last) < 0.25) return;
      const tag = tags.get(`${player_id}|${season}|${week}`), keys = !tag ? (snaps.has(schedule[i - 1]) ? [""] : []) : tag.status === "" ? ["cleared"] : [tag.status, `${tag.status}|${tag.practice}`];
      for (const key of keys) {
        const got = tally.get(key) ?? [0, 0];
        if (played.has(`${player_id}|${season}|${week}`)) got[0]++;
        got[1]++;
        tally.set(key, got);
      }
    });
  }
  return Object.fromEntries([...tally].filter(([, [, n]]) => n >= 25).map(([key, [yes, n]]) => [key, round(yes / n, 3)]));
}

/** Real frequency of each winning margin divided by what the simulator gives it. */
export function nflMarginWeights(model: NflModel, simSeasons: readonly number[], realSeasons: readonly number[]): Record<string, number> {
  const games = model.data.games.filter(gone), real = new Float64Array(60), made = new Float64Array(60), plain = new NflModel(model.data, model.p), { p } = plain;
  for (const g of games) { const gap = Math.abs(g.home_score! - g.away_score!); if (realSeasons.includes(g.season) && gap < 60) real[gap]++; }
  games.filter((g) => simSeasons.includes(g.season) && g.game_type === "REG").forEach((g, i) => {
    const ctx = plain.context(nflGameRow(g)), rng = new Rng(i), n = 3000;
    const dm = Float64Array.from({ length: n }, () => rng.normal(0, p.margin_sd)), dt = Float64Array.from({ length: n }, () => rng.normal(0, p.total_sd));
    const home = scorePoints(rng, 1, dm.map((m, j) => Math.max(ctx.home.mu + (dt[j] + m) / 2, 4)), p.chances), away = scorePoints(rng, 1, dm.map((m, j) => Math.max(ctx.away.mu + (dt[j] - m) / 2, 4)), p.chances);
    overtime(rng, home, away);
    for (let j = 0; j < n; j++) made[Math.min(Math.abs(home.pts[j] - away.pts[j]), 59)]++;
  });
  const scale = real.reduce((a, b) => a + b, 0) / made.reduce((a, b) => a + b, 0);
  // Blend with the simulator where few real games exist.
  return Object.fromEntries(Array.from(real, (n, k) => [String(k), k >= 35 ? 1 : round((n + 12) / (made[k] * scale + 12), 3)]));
}

// -- NBA ----------------------------------------------------------------------------------------
export const NBA_STATS = ["points", "rebounds", "assists", "threes", "pra", "double_double", "triple_double"] as const;

/** Game -> player -> what really happened. */
export function nbaActuals(model: NbaModel, only: (gameId: string) => boolean = () => true): Map<string, Map<string, Record<string, number>>> {
  const out = new Map<string, Map<string, Record<string, number>>>();
  for (const r of model.pg) {
    if (!only(r.game_id)) continue;
    const game = out.get(r.game_id) ?? new Map<string, Record<string, number>>();
    game.set(r.player_id, Object.fromEntries(NBA_STATS.map((s) => [s, r[s]])));
    out.set(r.game_id, game);
  }
  return out;
}

export const nbaGameRow = (g: Meeting) => ({ season: g.season, home_team: g.home, away_team: g.away, tip: g.ts, neutral: g.h === 0 });

/** The regular-season games of one season, oldest first. */
export function nbaGames(model: NbaModel, season: number, before: Time = Infinity): Meeting[] {
  const regular = new Set(model.data.schedule.filter((s) => s.season_type === 2).map((s) => s.game_id));
  return model.g.filter((g) => g.season === season && regular.has(g.game_id) && g.ts < before);
}

/**
 * `knownLineups` uses who actually played (tuning only: no dated injury archive exists for that season). Without it, the
 * injury report published before each game.
 */
export function runNba(model: NbaModel, season: number, knownLineups: boolean, { draws = 40, sims = 150, before = Infinity, skip = 0 }: { draws?: number; sims?: number; before?: Time; skip?: number } = {},
  each?: (game: Meeting, ctx: NbaContext, sim: Sim) => void): Graded[] {
  const played = groupBy(model.pg.filter((r) => r.season === season), (r) => r.game_id), actual = nbaActuals(model, (id) => played.has(id));
  return nbaGames(model, season, before).slice(skip).flatMap((g, i) => {
    let ctx: NbaContext;
    try {
      const took = knownLineups ? Object.fromEntries([...groupBy(played.get(g.game_id) ?? [], (r) => r.team)].map(([team, rows]) => [team, rows.map((r) => r.player_id)])) : undefined;
      ctx = model.context(nbaGameRow(g), {}, took, false);
    } catch (err) {
      if (err instanceof RangeError) return [];
      throw err;
    }
    const sim = simulateNba(ctx, draws, sims, 5000 + i, {}, model.p);
    each?.(g, ctx, sim);
    return scoreSim(sim, g.game_id, g.hs, g.as, actual.get(g.game_id), NBA_LINES, NBA_TEAM);
  });
}

/** Pieces shared by the NFL and NBA models. */
import type { League, Prop } from "../contracts";
import { clip, mean, variance } from "../numeric";
import type { Rng } from "../random";

/**
 * Shift shares on the logit scale so each row sums to `total` with none above `cap`.
 *
 * Used when a teammate is out: everyone gains, starters already near the cap gain least. `parts` holds rows of `k`
 * players and is changed in place.
 */
export function fitTotal(parts: Float64Array, k: number, total: (row: number) => number, cap: number): Float64Array {
  const rows = parts.length / k, most = cap * k * 0.995;
  for (let r = 0; r < rows; r++) {
    const at = r * k, target = Math.min(total(r), most);
    for (let j = at; j < at + k; j++) {
      const x = clip(parts[j] / cap, 1e-6, 1 - 1e-6);
      parts[j] = Math.log(x / (1 - x));
    }
    let lo = -12, hi = 12;
    for (let i = 0; i < 40; i++) {
      const mid = (lo + hi) / 2;
      let s = 0;
      for (let j = at; j < at + k; j++) s += cap / (1 + Math.exp(-(parts[j] + mid)));
      if (s < target) lo = mid;
      else hi = mid;
    }
    const shift = (lo + hi) / 2;
    for (let j = at; j < at + k; j++) parts[j] = cap / (1 + Math.exp(-(parts[j] + shift)));
  }
  return parts;
}

/** One multinomial draw per row: n[row] items over the k chances in p[row]. */
export function multinomialRows(rng: Rng, n: ArrayLike<number>, p: Float64Array, k: number): Int32Array {
  const rows = p.length / k, out = new Int32Array(p.length), left = Int32Array.from({ length: rows }, (_, i) => n[i]), rest = new Float64Array(rows).fill(1);
  for (let j = 0; j < k - 1; j++) {
    for (let r = 0; r < rows; r++) {
      const share = rest[r] > 1e-12 ? clip(p[r * k + j] / rest[r], 0, 1) : 0;
      const draw = rng.binomial(left[r], share);
      out[r * k + j] = draw;
      left[r] -= draw;
      rest[r] -= p[r * k + j];
    }
  }
  for (let r = 0; r < rows; r++) out[r * k + k - 1] = left[r];
  return out;
}

/** What the forecast assumed about one player, kept for the explanation and the research tables. */
export interface PlayerInfo {
  id: string;
  name: string;
  team: string;
  position: string;
  /** Chance of taking part. */
  play: number;
  /** For example 'Questionable (Ankle), limited'. */
  status: string;
  features: Record<string, number>;
}

/** Players pinned active (true) or out (false) for a what-if. */
export type Force = Readonly<Record<string, boolean>>;

export interface SimMeta {
  home: string;
  away: string;
  seed: number;
  version: string;
  overtime?: number;
}

/**
 * Joint simulated outcomes of one game: every market and every parlay reads the same games.
 *
 * Arrays hold `draws` rows of `sims` games. A draw is one plausible set of team and player strengths, so the spread
 * between draws is what the probability range is built from.
 */
export class Sim {
  constructor(
    readonly league: League,
    readonly draws: number,
    readonly sims: number,
    readonly home: Int32Array,
    readonly away: Int32Array,
    readonly players: Map<string, Record<string, Int16Array>>,
    readonly info: Map<string, PlayerInfo>,
    /** Player -> 1 for each draw the player took part in. */
    readonly active: Map<string, Uint8Array>,
    readonly meta: SimMeta,
  ) {}

  /** Null if this proposition can be forecast, otherwise the reason it cannot. */
  supports(prop: Prop): string | null {
    if (prop.kind !== "player") return null;
    const stats = this.players.get(prop.subject);
    if (!stats) return "No usable playing-time projection for this player";
    return prop.stat in stats ? null : "This stat is not modelled for this player's position";
  }

  /** Draws in which every named player takes part. Player bets are void otherwise. */
  mask(...props: Prop[]): Uint8Array {
    const out = new Uint8Array(this.draws).fill(1);
    for (const prop of props) {
      const on = prop.kind === "player" ? this.active.get(prop.subject) : undefined;
      if (on) for (let d = 0; d < out.length; d++) out[d] &= on[d];
    }
    return out;
  }

  /** The number a proposition is about, in simulated game i. */
  value(prop: Prop): (i: number) => number {
    const { home, away } = this;
    if (prop.kind === "winner" || prop.kind === "margin") return (i) => home[i] - away[i];
    if (prop.kind === "total") return (i) => home[i] + away[i];
    if (prop.kind === "team_total") {
      const side = prop.subject === this.meta.home ? home : away;
      return (i) => side[i];
    }
    const stat = this.players.get(prop.subject)![prop.stat];
    return (i) => stat[i];
  }

  /** 1 where 'value is at least threshold' happened. Rows stay aligned across players, so use it with mask(). */
  hits(prop: Prop): Uint8Array {
    const n = this.home.length, out = new Uint8Array(n), value = this.value(prop), k = prop.kind === "winner" ? 1 : prop.threshold;
    for (let i = 0; i < n; i++) if (value(i) >= k) out[i] = 1;
    return out;
  }

  /** Share of simulated games that end level. */
  ties(): number {
    let n = 0;
    for (let i = 0; i < this.home.length; i++) if (this.home[i] === this.away[i]) n++;
    return n / this.home.length;
  }

  playProb(prop: Prop): number {
    return prop.kind === "player" ? this.info.get(prop.subject)!.play : 1;
  }

  /** Share of games won in each draw that `mask` keeps. */
  perDraw(hits: Uint8Array, mask: Uint8Array): Float64Array {
    const out: number[] = [];
    for (let d = 0; d < this.draws; d++) {
      if (!mask[d]) continue;
      let n = 0;
      for (let i = d * this.sims; i < (d + 1) * this.sims; i++) n += hits[i];
      out.push(n / this.sims);
    }
    return Float64Array.from(out);
  }
}

// -- probability ranges -------------------------------------------------------------------------
/** Markets that share one calibration record. */
export const family = (league: string, prop: Prop): string => `${league}:${prop.kind === "player" ? prop.stat : prop.kind}`;

/** How one market family did on games after the training period. */
export interface FamilyRecord {
  slope?: number;
  shift?: number;
  /** Typical gap between predicted and actual frequency, in probability. */
  error?: number;
  test_lines?: number;
  test_games?: number;
  test_forecast?: number;
  test_actual?: number;
  test_brier?: number;
  test_baseline?: number;
  test_error?: number;
}

/** One band of forecasts, and how often they came true. */
export interface Bucket {
  bucket: string;
  forecast: number;
  actual: number;
  lines: number;
}

/** Past picks: how often they won against how often their prices needed them to. */
export interface PriceRecord {
  picks: number;
  games: number;
  model: number;
  low: number;
  needed: number;
  won: number;
  /** Standard error of the win rate, counting each game once. */
  se: number;
  edge?: number;
  edge_low?: number;
  proven?: boolean;
}

/** How past picks did against real exchange prices. See pastPrices.ts. */
export interface PriceTest {
  hours: number;
  period: string;
  games: number;
  contracts: number;
  market_brier: number;
  model_brier: number;
  market: Bucket[];
  picks: PriceRecord;
  /** By how far the model was above break-even. */
  gaps: ({ above: number; upto: number } & PriceRecord)[];
  families: Record<string, PriceRecord>;
}

/** Accuracy beside sportsbook closing lines on the held-out season. */
export interface ClosingLine {
  games: number;
  model_brier: number;
  book_brier: number;
  model_margin_rmse: number;
  book_margin_rmse: number;
  model_total_rmse: number;
  book_total_rmse: number;
}
/** How often a side won when the model gave it at least `gap` more than the closing line did. */
export interface Disagreement {
  gap: number;
  bets: number;
  model?: number;
  book?: number;
  actual?: number;
}

/** sportscan/models/calibration.json, which both versions of the app read. Written by build.ts. */
export interface CalibrationRecord {
  default_error?: number;
  models?: Record<string, string>;
  families?: Record<string, FamilyRecord>;
  reliability?: Record<string, Bucket[]>;
  periods?: Record<string, { tuned_on: string; tested_on: string; test_games: number; test_lines: number }>;
  price_test?: Record<string, PriceTest>;
  nfl?: { play_rate?: Record<string, number>; margin_weights?: Record<string, number> };
  closing_line?: Record<string, ClosingLine>;
  disagreement?: { NFL: Disagreement[]; seasons: string };
  built_at?: string;
}

/** Out-of-sample record of each market family. */
export class Calibration {
  constructor(readonly raw: CalibrationRecord = {}) {}

  record(fam: string): FamilyRecord {
    return this.raw.families?.[fam] ?? {};
  }

  /** Typical gap between predicted and actual frequency on unseen games, in probability. */
  error(fam: string): number {
    return this.record(fam).error ?? this.raw.default_error ?? 0.05;
  }

  /** The market's price-test record, if its past picks won more often than their prices needed. */
  proven(fam: string): PriceRecord | null {
    const at = fam.indexOf(":"), rec = this.raw.price_test?.[fam.slice(0, at)]?.families[fam.slice(at + 1)];
    return rec?.proven ? rec : null;
  }

  /** Correct over- or under-confidence measured on the tuning seasons (not the test season). */
  adjust(fam: string, p: number): number {
    const { slope = 1, shift = 0 } = this.record(fam);
    if (slope === 1 && shift === 0) return p;
    const q = clip(p, 1e-5, 1 - 1e-5);
    return 1 / (1 + Math.exp(-(shift + slope * Math.log(q / (1 - q)))));
  }
}

/** Win chance with its range. All values are conditional on the player taking part. */
export interface Forecast {
  p: number;
  low: number;
  high: number;
  /** Chance of a tie paying half (NFL winner). */
  half: number;
  /** Standard deviation behind the range. */
  spread: number;
  /** The part that comes from uncertain strengths. */
  modelSd: number;
  /** The part that comes from past forecast errors. */
  calibSd: number;
  /** Before the calibration correction. */
  raw: number;
}

/**
 * Turn the share of games won in each draw into a probability and a range.
 *
 * The range adds two errors: disagreement between strength draws (with simulation noise removed) and the family's past
 * error on unseen games. Low and high are p -/+ z standard deviations.
 */
export function summarize(perDraw: Float64Array, sims: number, fam: string, calib: Calibration, z: number, half = 0): Forecast {
  const raw = mean(perDraw);
  const noise = mean(perDraw.map((x) => x * (1 - x))) / Math.max(sims - 1, 1);
  const spread = perDraw.length > 1 ? Math.max(variance(perDraw, 1) - noise, 0) : 0;
  const p = calib.adjust(fam, raw);
  // The correction stretches or squeezes the range by its local slope.
  const q = Math.min(Math.max(raw, 1e-4), 1 - 1e-4);
  const slope = p > 0 && p < 1 ? ((calib.record(fam).slope ?? 1) * p * (1 - p)) / (q * (1 - q)) : 1;
  const modelSd = Math.sqrt(spread) * Math.min(Math.max(slope, 0.2), 3);
  // Past errors shrink near 0 and 1, where there is less room to be wrong.
  const calibSd = calib.error(fam) * Math.min(1, 2 * Math.sqrt(Math.max(p * (1 - p), 1e-6)));
  const sd = Math.sqrt(modelSd ** 2 + calibSd ** 2);
  return { p, low: Math.max(0, p - z * sd), high: Math.min(1, p + z * sd), half, spread: sd, modelSd, calibSd, raw };
}

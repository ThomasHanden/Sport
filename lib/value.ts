/** From simulated games to a price worth paying: forecasts, sportsbook checks and payouts for each bet. */
import { propKey, type Bet, type League, type Prop } from "./contracts";
import type { Listing } from "./feeds/base";
import type { Benchmark } from "./feeds/odds";
import { commas, fixed } from "./format";
import { family, summarize, type Calibration, type Force, type Forecast, type Sim } from "./models/common";
import { simulateNba, type NbaContext } from "./models/nba";
import { simulateNfl, type NflContext } from "./models/nfl";
import { clip } from "./numeric";
import { evaluate, midPrice, payout, type Evaluation, type Payout, type Quote } from "./pricing";
import type { Settings } from "./settings";

/** Chance a player leaves for good before halftime. Only 'protected' contracts treat that as a refund. */
const HALFTIME_EXIT: Record<League, number> = { NFL: 0.02, NBA: 0.01 };

/** What the model thinks of one side of one contract. */
export interface View {
  bet: Bet;
  /** Chance this side wins, given the player takes part. */
  p: number;
  /** Low end used for ranking. */
  low: number;
  high: number;
  /** Low end before the sportsbook check. */
  modelLow: number;
  /** Chance of a tie that pays half. */
  half: number;
  /** Chance the player takes part. */
  play: number;
  benchmark: number | null;
  /** Where that number came from, worded to follow it. */
  benchmarkText: string;
  /** The benchmark is a sportsbook's own number, not a reworked model forecast. */
  independent: boolean;
}

/** One venue's price for one bet. */
export interface Price {
  listing: Listing;
  evaluation: Evaluation;
  /** Full order book, not just the top price. */
  live: boolean;
}

/** One bet, the forecast, and every venue that sells exactly this contract. */
export interface BetView {
  view: View;
  text: string;
  prices: Price[];
}

const RANK = { Buy: 0, "Too thin": 1, Pass: 2, "No quote": 3 } as Record<string, number>;

/** The venue to use: a qualifying price first, then the best value at the low end. */
export function best(v: { prices: Price[] }): Price | null {
  let out: Price | null = null;
  for (const x of v.prices) {
    const a = x.evaluation, b = out?.evaluation;
    if (!b || RANK[a.label] < RANK[b.label] || (a.label === b.label && (a.netLow ?? -9) > (b.netLow ?? -9))) out = x;
  }
  return out;
}

export const edge = (v: { prices: Price[] }): number => best(v)?.evaluation.netLow ?? -9;

/** Play a projected game out. The same inputs always give the same simulated games, so any request can repeat them. */
export function simulate(ctx: NflContext | NbaContext, { draws, sims_per_draw: sims, seed }: Settings, calib: Calibration, force: Force = {}): Sim {
  return ctx.league === "NFL" ? simulateNfl(ctx, draws, sims, seed, force, calib.raw.nfl?.margin_weights) : simulateNba(ctx, draws, sims, seed, force);
}

interface Outlook {
  forecast: Forecast;
  /** Sportsbook-consistent probability, and where it came from. */
  bench: number | null;
  text: string;
}

/** Turns one game's simulation into forecasts, with an optional check against sportsbook lines. */
export class Forecaster {
  /** Sportsbook prices for exact propositions. */
  readonly direct: Map<string, Benchmark>;
  /** How much each simulated game counts once scores agree with sportsbooks. Null without any odds. */
  readonly weights: Float64Array | null;
  private readonly cache = new Map<string, Outlook>();

  constructor(readonly sim: Sim, readonly calib: Calibration, readonly settings: Settings, benchmarks: readonly Benchmark[] = []) {
    this.direct = new Map(benchmarks.map((b) => [propKey(b.prop), b]));
    this.weights = this.weigh();
  }

  /**
   * Re-weight simulated games so they agree with the sportsbook spread (or moneyline) and total.
   *
   * The whole score distribution slides toward the sportsbook's number, so alternate lines move with it. This shows what
   * the same players would be projected for if the sportsbook has the score right. It is a check on the forecast, never
   * part of it.
   */
  private weigh(): Float64Array | null {
    const { sim } = this, { home, away } = sim, of = (kind: string) => [...this.direct.values()].find((b) => b.prop.kind === kind);
    const marks = [of("margin") ?? of("winner"), of("total")].flatMap((b) => (b ? [b] : []));
    if (!marks.length) return null;
    // Games with the same final score always get the same weight, so work on the list of distinct scores.
    const place = new Map<number, number>(), cell = new Int32Array(home.length), first: number[] = [], count: number[] = [];
    for (let i = 0; i < home.length; i++) {
      const score = home[i] * 1000 + away[i];
      let c = place.get(score);
      if (c === undefined) { place.set(score, (c = first.length)); first.push(i); count.push(0); }
      cell[i] = c;
      count[c]++;
    }
    const cells = first.length, games = home.length, push = marks.map(() => 0), w = new Float64Array(cells);
    const lines = marks.map((b) => {
      const value = sim.value(b.prop), k = b.prop.kind === "winner" ? 1 : b.prop.threshold, x = first.map(value);
      let mean = 0, square = 0;
      x.forEach((v, c) => { mean += v * count[c]; });
      mean /= games;
      x.forEach((v, c) => { square += (v - mean) ** 2 * count[c]; });
      const sd = Math.max(Math.sqrt(square / games), 1e-9);
      return { unit: Float64Array.from(x, (v) => (v - mean) / sd), hit: x.map((v) => v >= k), target: clip(b.prob, 0.02, 0.98) };
    });
    const weighCells = () => {
      let top = -Infinity, total = 0;
      for (let c = 0; c < cells; c++) {
        let e = 0;
        for (let m = 0; m < lines.length; m++) e += push[m] * lines[m].unit[c];
        w[c] = e;
        if (e > top) top = e;
      }
      for (let c = 0; c < cells; c++) total += (w[c] = Math.exp(w[c] - top)) * count[c];
      for (let c = 0; c < cells; c++) w[c] /= total / games;
    };
    for (let pass = 0; pass < 12; pass++) {              // each pass solves one line with the others held still
      lines.forEach((line, m) => {
        let lo = -3, hi = 3;
        for (let i = 0; i < 28; i++) {
          push[m] = (lo + hi) / 2;
          weighCells();
          let share = 0;
          for (let c = 0; c < cells; c++) if (line.hit[c]) share += w[c] * count[c];
          if (share / games < line.target) lo = push[m];
          else hi = push[m];
        }
      });
    }
    weighCells();
    return Float64Array.from(cell, (c) => w[c]);
  }

  forecast(prop: Prop): Outlook {
    const key = propKey(prop), have = this.cache.get(key);
    if (have) return have;
    const { sim, calib, weights } = this, mask = sim.mask(prop), hits = sim.hits(prop), fam = family(prop.league, prop);
    const out: Outlook = { forecast: summarize(sim.perDraw(hits, mask), sim.sims, fam, calib, this.settings.range_z, prop.kind === "winner" ? sim.ties() : 0), bench: null, text: "" };
    const b = this.direct.get(key);
    if (b) {
      out.bench = b.prob;
      out.text = `the chance implied by ${b.line} with the bookmaker margin removed (${b.source}${b.books > 1 ? `, ${b.books} books` : ""})`;
    } else if (weights) {
      let total = 0, won = 0;
      for (let d = 0; d < sim.draws; d++) {
        if (!mask[d]) continue;
        for (let i = d * sim.sims; i < (d + 1) * sim.sims; i++) {
          total += weights[i];
          if (hits[i]) won += weights[i];
        }
      }
      if (total > 0) {
        const raw = won / total;
        out.bench = prop.kind === "player" ? calib.adjust(fam, clip(raw, 1e-5, 1 - 1e-5)) : raw;
        out.text = prop.kind === "player" ? "the model's own forecast if the score goes the way sportsbooks expect. No sportsbook price for this line is on file"
          : "the chance implied by the sportsbook spread and total with the bookmaker margin removed";
      }
    }
    this.cache.set(key, out);
    return out;
  }

  view(bet: Bet): View {
    const { prop } = bet, { forecast: f, text, ...rest } = this.forecast(prop), { half } = f;
    let { p, low, high } = f, { bench } = rest;
    if (!bet.yes) {
      [p, low, high] = [1 - f.p - half, Math.max(1 - f.high - half, 0), Math.min(1 - f.low - half, 1)];
      if (bench !== null) bench = 1 - bench;
    }
    if (prop.kind === "winner" && bench !== null) bench *= 1 - half;          // sportsbooks refund ties; here a tie pays half
    const independent = bench !== null && (this.direct.has(propKey(prop)) || prop.kind !== "player");
    let guarded = low;
    if (bench !== null && this.settings.benchmark_guard) {
      // A direct market line is compared as it is. For player props the sportsbook only fixes the score, so the player's
      // own uncertainty still applies around the shifted forecast.
      guarded = Math.min(low, independent ? bench : Math.max(bench - (p - low), 0));
    }
    return { bet, p, low: guarded, high, modelLow: low, half, play: this.sim.playProb(prop), benchmark: bench, benchmarkText: text, independent };
  }
}

/**
 * What supports the model on this bet besides the model, in words. Empty when nothing does.
 *
 * Two things count: a sportsbook's own no-margin number that also clears the price, or a market type whose past picks
 * beat real exchange prices.
 */
export function backing(view: View, ev: Evaluation, calib: Calibration, settings: Settings): string {
  if (ev.allIn === null) return "";
  if (view.independent && view.benchmark !== null && view.benchmark + 0.5 * view.half - ev.allIn >= settings.min_edge) {
    return `Sportsbook odds agree: ${fixed(100 * view.benchmark, 0)}%, ${view.benchmarkText}`;
  }
  const rec = calib.proven(family(view.bet.prop.league, view.bet.prop));
  return rec ? `Past picks on this market beat Kalshi's prices: they won ${fixed(100 * rec.won, 0)}% and needed ${fixed(100 * rec.needed, 0)}% (${commas(rec.picks)} picks)` : "";
}

/** What a contract is worth at the forecast and at the low end, including the sit-out rule. */
export function payouts(view: View, quote: Quote | null): { at: Payout; low: Payout } {
  const { bet, play } = view, rule = bet.terms.absent;
  if (bet.prop.kind !== "player" || rule === "n/a") return { at: payout(view.p, view.half), low: payout(view.low, view.half) };
  if (rule === "loses") {                                 // the No side wins if the player never appears
    const sit = bet.yes ? 0 : 1 - play;
    return { at: payout(play * view.p + sit), low: payout(play * view.low + sit) };
  }
  // Refunded at the venue's last fair price, so value that branch at the current midpoint.
  const fair = quote && midPrice(quote), mid = fair ? fair.toNumber() : view.low;
  if (rule === "fair_price") return { at: payout(view.p, 0, play, mid), low: payout(view.low, 0, play, mid) };
  const out = HALFTIME_EXIT[bet.prop.league], shift = (x: number) => (bet.yes ? Math.min(x / (1 - out), 1) : Math.max((x - out) / (1 - out), 0));
  return { at: payout(shift(view.p), 0, play * (1 - out), mid), low: payout(shift(view.low), 0, play * (1 - out), mid) };
}

export function priceListing(view: View, listing: Listing, settings: Settings, live: boolean): Price {
  const worth = payouts(view, listing.quote), evaluation = evaluate(worth.at, worth.low, listing.quote, settings.quantity, listing.fees, settings.min_edge, listing.ticks);
  if (!live && (evaluation.label === "Buy" || evaluation.label === "Too thin") && listing.quote && !listing.quote.depthKnown) evaluation.flags.push("Top price only");
  return { listing, evaluation, live };
}

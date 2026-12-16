/**
 * What the user can set. The names match the Python version's, because both versions store them in the same database.
 * The browser keeps a copy and sends it with each request, and the server checks every value here before using it.
 */
import { fixed, round } from "./format";

export const POLYMARKET_VENUES: Record<string, string> = {
  us: "Polymarket US",
  international: "Polymarket International",
  off: "Don't use Polymarket",
};

// Taker coefficients from docs.polymarket.us/fees.md (checked Dec 13, 2026).
export const POLYMARKET_US_TIERS: Record<string, number> = {
  "App, under $10k in 30 days": 0.11,
  "App, $10k to $50k": 0.1,
  "App, $50k to $250k": 0.09,
  "App over $250k, API, or first 7 days": 0.0695,
};

export interface Settings {
  use_kalshi: boolean;
  polymarket_venue: string;
  quantity: number;
  /** Dollars of net return per $1 contract the LOW end of the range must clear. */
  min_edge: number;
  /** 1.2816 standard deviations each way is an 80% range. */
  range_z: number;
  /** Also require the no-margin sportsbook number, when there is one, to clear the edge. */
  benchmark_guard: boolean;
  /** Call a bet a Buy only when sportsbook odds or a winning record against past prices backs the model up. */
  require_support: boolean;
  /** Model leads further than this above break-even are set aside. Past picks like that lost money in both leagues. */
  max_lead_gap: number;
  /** 'direct' for an account opened on Kalshi itself, 'broker' for one through a broker or partner app. */
  kalshi_member: string;
  polymarket_us_theta: number;
  /** Strength draws x games simulated per draw. Many draws keep the simulation's own noise near half a point. */
  draws: number;
  sims_per_draw: number;
  seed: number;
  /** A pick this far above the exchange's own midpoint gets a "check the news" flag. */
  market_gap_flag: number;
  search_parlays: boolean;
  parlay_lookback_minutes: number;
  parlay_max_pages: number;
  parlay_min_contracts: number;
  lookahead_days: number;
}

export const DEFAULTS: Readonly<Settings> = {
  use_kalshi: true, polymarket_venue: "us", quantity: 100, min_edge: 0.02, range_z: 1.2816, benchmark_guard: true, require_support: true, max_lead_gap: 0.2,
  kalshi_member: "direct", polymarket_us_theta: 0.11, draws: 1600, sims_per_draw: 40, seed: 20260901, market_gap_flag: 0.12, search_parlays: true,
  parlay_lookback_minutes: 60, parlay_max_pages: 80, parlay_min_contracts: 10, lookahead_days: 14,
};

/** Lowest and highest value accepted for each number, so a bad request can't run the server out of time or memory. */
const LIMITS: Partial<Record<keyof Settings, [number, number, "whole"?]>> = {
  quantity: [1, 100_000, "whole"], min_edge: [0, 0.999], range_z: [0.1, 5], max_lead_gap: [0, 1], polymarket_us_theta: [0, 1], draws: [10, 1600, "whole"],
  sims_per_draw: [2, 100, "whole"], seed: [0, 4294967295, "whole"], market_gap_flag: [0, 1], parlay_lookback_minutes: [1, 240, "whole"],
  parlay_max_pages: [1, 80, "whole"], parlay_min_contracts: [1, 100_000, "whole"], lookahead_days: [1, 60, "whole"],
};

/** Settings from saved or received values. Unknown names are ignored and bad values are refused with a reason. */
export function makeSettings(raw: unknown = {}): Settings {
  const out: Settings = { ...DEFAULTS };
  const given = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  for (const key of Object.keys(DEFAULTS) as (keyof Settings)[]) {
    const value = given[key];
    if (value === undefined) continue;
    if (typeof value !== typeof DEFAULTS[key]) throw new RangeError(`${key} has the wrong type`);
    const limit = LIMITS[key];
    if (limit) {
      const [low, high, whole] = limit, n = value as number;
      if (!(n >= low && n <= high) || (whole && !Number.isInteger(n))) throw new RangeError(`${key} must be ${whole ? "a whole number " : ""}from ${low} to ${high}`);
    }
    (out as unknown as Record<string, unknown>)[key] = value;
  }
  if (!(out.polymarket_venue in POLYMARKET_VENUES)) throw new RangeError("polymarket_venue must be one of: " + Object.keys(POLYMARKET_VENUES).join(", "));
  if (out.kalshi_member !== "direct" && out.kalshi_member !== "broker") throw new RangeError("kalshi_member must be 'direct' or 'broker'");
  return out;
}

export const RANGES: Record<string, number> = { "68%": 1.0, "80%": 1.2816, "90%": 1.6449, "95%": 1.96 };

export function rangeLabel(s: Pick<Settings, "range_z">): string {
  const hit = Object.entries(RANGES).find(([, z]) => z === round(s.range_z, 4));
  return hit ? hit[0] : `${fixed(s.range_z, 2)} sd`;
}

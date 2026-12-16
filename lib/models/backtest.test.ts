/** Tests never see the future, and a lucky market is not mistaken for a good one. */
import { describe, expect, it } from "vitest";
import { mean } from "../numeric";
import { Rng } from "../random";
import { DEFAULTS } from "../settings";
import { DAY, parseIso } from "../time";
import { calibrationError, fitCorrection, type Graded } from "./backtest";
import { fit, walkForward } from "./build";
import type { PriceRecord } from "./common";
import { steady, summarizeTest, type Replayed } from "./pastPrices";

/** Forecasts that are off by `shift` on the log-odds scale. */
function rows(games: number, shift: number, seed: number, prefix: string, per = 30): Graded[] {
  const rng = new Rng(seed);
  return Array.from({ length: games * per }, (_, i) => {
    const p = 0.1 + 0.8 * rng.random(), z = Math.log(p / (1 - p)) + shift;
    return { family: "NFL:receptions", game_id: prefix + String(Math.floor(i / per)).padStart(4, "0"), subject: "", line: 1, p, y: rng.random() < 1 / (1 + Math.exp(-z)) ? 1 : 0 };
  });
}
/** Puts each block of games into its own season, in order. */
const seasons = (...blocks: [number, Graded[]][]) => new Map(blocks.flatMap(([year, f]) => [...new Set(f.map((r) => r.game_id))].map((g, i) => [g, year + i / 1000] as const)));

describe("corrections", () => {
  it("find a real bias but ignore a handful of games", () => {
    expect(Math.abs(fitCorrection(rows(400, 0.3, 1, "a")).shift - 0.3)).toBeLessThan(0.08);
    expect(Math.abs(fitCorrection(rows(4, 0.3, 2, "b")).shift)).toBeLessThan(0.15);
  });
  it("use only earlier games", () => {
    const old = rows(200, 0.3, 1, "a"), future = rows(200, -3, 2, "z"), clock = seasons([2025, old], [2026, future]);
    expect(fit([...old, ...future], clock, 2026)).toEqual(fit(old, clock, 2026));
  });
  it("each block is scored before anything is learned from it", () => {
    const tune = rows(200, 0, 1, "a"), test = rows(200, 0.3, 2, "t"), clock = seasons([2025, tune], [2026, test]), order = [...new Set(test.map((r) => r.game_id))], { scored, stages, final } = walkForward(tune, test, clock, 4);
    expect([scored.length, stages.length]).toEqual([test.length, 4]);
    const early = new Set(order.slice(0, 40)), late = new Set(order.slice(100)), first = (all: Graded[]) => all.filter((r) => early.has(r.game_id)).map((r) => r.p);
    const again = walkForward(tune, test.map((r) => (late.has(r.game_id) ? { ...r, y: 1 - r.y } : r)), clock, 4);      // rewrite the future
    expect(first(again.scored)).toEqual(first(scored));
    expect(stages.at(-1)![1]["NFL:receptions"].shift).toBeGreaterThan(stages[0][1]["NFL:receptions"].shift!);
    expect(final["NFL:receptions"].error).toBeGreaterThanOrEqual(0.015);
  });
  it("repeated chances fall in the same bins as in Python", () => {
    const f = Array.from({ length: 201 }, (_, i) => { const p = 0.1 + (0.8 * ((i * 37) % 19)) / 19; return { p, y: ((i * 53) % 101) / 101 < 0.2 + 0.5 * p ? 1 : 0, game_id: `g${Math.floor(i / 5)}` }; });
    expect(calibrationError(f)).toBeCloseTo(0.15159245959149595, 12);
  });
});

describe("the test against real prices", () => {
  const markets = (n: number, each: Partial<PriceRecord>, first: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`m${i}`, { model: 0.5, low: 0.45, won: i ? 0.45 : first, needed: 0.45, ...each } as PriceRecord]));
  it("one lucky market among many is not proven", () => {
    expect(Object.values(steady(markets(12, { se: 0.06, picks: 60, games: 40 }, 0.56))).some((g) => g.proven)).toBe(false);
  });
  it("a strong record over many games is", () => {
    const out = steady(markets(6, { se: 0.02, picks: 400, games: 120 }, 0.6));
    expect([out.m0.proven, out.m1.proven]).toEqual([true, false]);
  });
  it("applies the app's rule and fees, and claims no return", () => {
    const n = 60, start = parseIso("2026-11-01T18:00:00Z")!;
    const f = Array.from({ length: n }, (_, i) => ([["a", 0.6, i % 2], ["b", 0.42, 1]] as const).map(([subject, p, paid]): Replayed => ({      // only the first clears
      game_id: `g${i}`, start: start + (i % 30) * DAY, kind: "player", stat: "receptions", subject, buyYes: true, over: true, p, low: p - 0.05, lowChecked: p - 0.05, paid, ask: { 3: 0.4 }, mid: { 3: 0.39 },
    }))).flat();
    const { picks, games, gaps } = summarizeTest(f, DEFAULTS);
    expect([picks.picks, games, picks.won]).toEqual([n, n, 0.5]);
    expect(picks.needed).toBeCloseTo(0.4 + 0.07 * 0.4 * 0.6, 4);
    expect(gaps.map((g) => [g.above, g.upto])).toEqual([[0.12, 0.2]]);
    expect(Object.keys(picks).filter((k) => /return|profit/.test(k))).toEqual([]);
    expect(mean(f.map((r) => r.p))).toBeCloseTo(0.51, 9);
  });
  const offer = (i: number, p: number, paid: number, ask: number, mid: number): Replayed => ({
    game_id: `g${i}`, start: parseIso("2026-11-01T18:00:00Z")!, kind: "player", stat: "receptions", subject: "a", buyYes: true, over: true, p, low: p - 0.05, lowChecked: p - 0.05, paid, ask: { 3: ask }, mid: { 3: mid },
  });
  it("a price of exactly 30 cents belongs with 30 to 40", () => {
    const { market } = summarizeTest([9, 19, 29, 39, 49, 59, 69, 79, 89].map((bid, i) => offer(i, 0.5, i % 2, (bid + 2) / 100, (bid / 100 + (bid + 2) / 100) / 2)), DEFAULTS);
    expect(market.map((b) => [b.bucket, b.lines])).toEqual(Array.from({ length: 9 }, (_, i) => [`${10 * i + 10}-${10 * i + 20}%`, 1]));
  });
  it("of two contracts that tie, takes the one Python takes", () => {
    const twins = Array.from({ length: 60 }, (_, i) => [1, 0.4].map((paid) => offer(i, 0.6 + (i % 7) / 100, paid, 0.4, 0.39))).flat();
    expect(summarizeTest(twins, DEFAULTS).picks).toEqual({ picks: 60, games: 60, model: 0.629, low: 0.579, needed: 0.4168, won: 0.74, se: 0.0384 });
  });
});

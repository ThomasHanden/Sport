/** What each side of a contract is worth, and what counts as support besides the model. */
import { describe, expect, it } from "vitest";
import { prop, terms, type Bet, type Prop } from "./contracts";
import type { Benchmark } from "./feeds/odds";
import { mean } from "./numeric";
import { makeSettings } from "./settings";
import { FAIR, flatCalibration, game, listing, pastPicks, player, QB, simulateGame, WR } from "./testing/helpers";
import { backing, Forecaster, payouts, priceListing, type View } from "./value";

const S = makeSettings(), G = game(), SIM = simulateGame({ draws: 120, sims: 250 }), WIN = prop("NFL", G.game_id, "winner", 1), YARDS = player(G.game_id, WR, "receiving_yards", 70);
const fc = (marks: Benchmark[] = [], settings = S, sim = SIM) => new Forecaster(sim, flatCalibration(), settings, marks);
const mark = (p: Prop, prob: number): Benchmark => ({ prop: p, prob, source: "test", line: "line", books: 1, as_of: null });
const bet = (p: Prop, yes = true, t = p.kind === "player" ? FAIR : terms()): Bet => ({ prop: p, yes, terms: t });
const price = (v: View, ask: number) => priceListing(v, listing(YARDS, true, ask, { bid: ask - 0.02 }), S, true).evaluation;
/** The same games, with a receiver who may not play. */
const doubtful = (play: number) => {
  const sim = simulateGame({ draws: 120, sims: 250 });
  sim.info.set(WR, { ...sim.info.get(WR)!, play, status: "Questionable" });
  return sim;
};

describe("both sides of a bet", () => {
  it("add to one, and their ranges mirror", () => {
    const f = fc(), a = f.view(bet(YARDS)), b = f.view(bet(YARDS, false));
    expect(a.p + b.p).toBeCloseTo(1, 12);
    expect(a.low + b.high).toBeCloseTo(1, 12);
  });
  it("a tie belongs to neither", () => {
    const f = fc(), tie = terms({ tie: "half" }), a = f.view(bet(WIN, true, tie)), b = f.view(bet(WIN, false, tie));
    expect(a.half).toBe(b.half);
    expect(a.half).toBeCloseTo(SIM.ties(), 12);
    expect(a.p + b.p + a.half).toBeCloseTo(1, 12);
  });
});

describe("sportsbook odds", () => {
  it("cap the low end but not the forecast", () => {
    const plain = fc().view(bet(WIN)), checked = fc([mark(WIN, 0.4)]).view(bet(WIN));
    expect(checked.p).toBe(plain.p);
    expect(checked.low).toBeCloseTo(0.4 * (1 - plain.half), 12);                  // a tie refunds at a sportsbook and pays half here
    expect(checked.independent).toBe(true);
    expect(fc([mark(WIN, 0.4)], makeSettings({ benchmark_guard: false })).view(bet(WIN)).low).toBe(plain.low);
  });
  it("a reworked player forecast is not independent", () => {
    const v = fc([mark(WIN, 0.4)]).view(bet(YARDS));
    expect(v.benchmark).not.toBeNull();
    expect(v.independent).toBe(false);
  });
  it("say where their number came from", () => {
    const f = fc([mark(WIN, 0.4)]), [exact, implied, own] = [WIN, prop("NFL", G.game_id, "margin", 7), YARDS].map((p) => f.view(bet(p)).benchmarkText);
    expect(exact).toContain("implied by line with the bookmaker margin removed");
    expect(implied).toContain("sportsbook spread and total");
    expect(own).toContain("model's own forecast");
    expect(own).toContain("No sportsbook price");
    expect(own).not.toContain("margin removed");
  });
  it("support a bet only if they clear the price too", () => {
    const v = fc([mark(YARDS, 0.5)]).view(bet(YARDS));
    expect(backing(v, price(v, 0.4), flatCalibration(), S)).toContain("50%");
    expect(backing(v, price(v, 0.49), flatCalibration(), S)).toBe("");
  });
  it("only a sportsbook's own number is support, not the model's forecast reworked around one", () => {
    const v = fc([mark(WIN, 0.9)]).view(bet(YARDS));
    expect(v.benchmark!).toBeGreaterThan(0.4);
    expect(backing(v, price(v, 0.1), flatCalibration(), S)).toBe("");
  });
});

it("a market with a winning record is support, and an unproven one is not", () => {
  const v = fc().view(bet(YARDS)), ev = price(v, 0.3), record = { won: 0.55, needed: 0.45 };
  expect(backing(v, ev, flatCalibration(pastPicks(true, record)), S)).toContain("won 55% and needed 45%");
  expect(backing(v, ev, flatCalibration(pastPicks(false, record)), S)).toBe("");
});

describe("a player who may sit", () => {
  it.each([[true, "lower"], [false, "higher"]])("changes the value when absence settles No (yes side: %s, so %s)", (yes, expected) => {
    const v = fc([], S, doubtful(0.7)).view(bet(YARDS, yes, terms({ absent: "loses" }))), { win } = payouts(v, null).at;
    if (expected === "lower") expect(win).toBeLessThan(v.p);
    else expect(win).toBeGreaterThan(v.p);
  });
  it("a refund for sitting out is not counted as profit", () => {
    const [sure, maybe] = [SIM, doubtful(0.5)].map((sim) => price(fc([], S, sim).view(bet(YARDS)), 0.3).net!);
    expect(maybe).toBeGreaterThan(0);
    expect(maybe).toBeLessThan(sure);
  });
  it("someone expected to sit is never active", () => {
    const sim = simulateGame({ draws: 20, sims: 50, force: { [WR]: false } });
    expect(mean(sim.mask(YARDS))).toBe(0);
    expect(mean(sim.mask(player(G.game_id, QB, "passing_yards", 200)))).toBe(1);
  });
});

/** Joint chances: shared plays, independent games, and what a combination is worth. */
import { describe, expect, it } from "vitest";
import { prop, type Bet } from "./contracts";
import type { Game, Listing } from "./feeds/base";
import { mean } from "./numeric";
import { legGame, legListing } from "./pack";
import { ideaPool, ideas, jointProbability, priceParlay, setChances, valueFromPrices } from "./parlays";
import { parlayLimit, type Leg } from "./results";
import { makeSettings } from "./settings";
import { FAIR, flatCalibration, game, listing, player, QB, quote, simulateGame, WR } from "./testing/helpers";
import { Forecaster, priceListing } from "./value";

const S = makeSettings(), G1 = game(), G2 = game("2026_15_GB_CHI", "CHI", "GB");
const FC = new Map([[G1, 1], [G2, 2]].map(([g, seed]) => {
  const { game_id, home, away } = g as Game;
  return [game_id, new Forecaster(simulateGame({ draws: 120, sims: 250, seed: seed as number, home: home.code, away: away.code }), flatCalibration(), S)] as const;
}));

function leg(g: Game, subject: string, stat: string, k: number, { yes = true, ask, bid }: { yes?: boolean; ask?: number; bid?: number } = {}): Leg {
  const bet: Bet = { prop: player(g.game_id, subject, stat, k), yes, terms: FAIR };
  return { game: legGame(g), bet, text: `${subject} ${k} ${stat}`, p: FC.get(g.game_id)!.view(bet).p, listing: legListing(listing(bet.prop, yes, ask ?? null, { bid })), cost: null, edge: -9 };
}
const passing = (g = G1, over = {}) => leg(g, QB, "passing_yards", 240, over), catching = (g = G1, over = {}) => leg(g, WR, "receiving_yards", 75, over);
const joint = (...legs: Leg[]) => jointProbability(legs, FC, S);
const product = (legs: Leg[]) => legs.reduce((p, x) => p * x.p, 1);

describe("joint probability", () => {
  it("a quarterback and receiver win together more often than the product says", () => {
    const legs = [passing(), catching()], j = joint(...legs);
    expect(j.sameGame).toBe(true);
    expect(j.p).toBeGreaterThan(j.product * 1.15);
    expect(j.p).toBeLessThanOrEqual(Math.min(...legs.map((x) => x.p)));
  });
  it("is the share of simulated games where both happen", () => {
    const { players } = FC.get(G1.game_id)!.sim, caught = players.get(WR)!.receiving_yards, both = Array.from(players.get(QB)!.passing_yards, (y, i) => Number(y >= 240 && caught[i] >= 75));
    expect(Math.abs(joint(passing(), catching()).p - mean(both))).toBeLessThan(0.005);
  });
  it("opposite sides of the same plays win together less often", () => {
    const j = joint(passing(), catching(G1, { yes: false }));
    expect(j.p).toBeLessThan(j.product * 0.9);
  });
  it("different games are multiplied", () => {
    const legs = [passing(), catching(G2)], j = joint(...legs);
    expect(j.sameGame).toBe(false);
    expect(j.p / product(legs)).toBeCloseTo(1, 6);
  });
  it("three legs multiply only across games", () => {
    const other = passing(G2);
    expect(joint(passing(), catching(), other).p / (joint(passing(), catching()).p * other.p)).toBeCloseTo(1, 6);
  });
  it("the range contains the estimate and widens with more legs", () => {
    const two = joint(passing(), catching()), three = joint(passing(), catching(), passing(G2));
    expect(two.low).toBeLessThan(two.p);
    expect(two.high).toBeGreaterThan(two.p);
    expect((three.high - three.low) / three.p).toBeGreaterThan((two.high - two.low) / two.p);
  });
  it("legs that never happen together explain why there is no estimate", () => {
    const p = priceParlay([leg(G1, QB, "passing_yards", 900), catching()], null, FC, S);
    expect([p.joint, p.label]).toEqual([null, "No estimate"]);
    expect(p.reason).toContain("almost never win together");
  });
  it("the biggest dependency is named", () => {
    expect(priceParlay([passing(), catching()], null, FC, S).joint!.dependency).toContain("same throws");
    expect(priceParlay([passing(), passing(G2)], null, FC, S).joint!.dependency).toContain("different games");
  });
});

describe("value from the legs' own prices", () => {
  const odds = ([a, b, c, d]: number[]) => (a * d) / (b * c);
  it("hits each target and keeps the link", () => {
    const table = [40, 15, 10, 35], both = setChances(table, [0.3, 0.6]);               // bit 0 is the first leg
    expect(odds([1 - 0.3 - 0.6 + both, 0.3 - both, 0.6 - both, both]) / odds(table)).toBeCloseTo(1, 4);
    expect(both).toBeGreaterThan(0.3 * 0.6);
    expect(both).toBeLessThan(0.3);
  });
  it("is the product when legs are unrelated", () => expect(setChances([0.5 * 0.4, 0.5 * 0.4, 0.5 * 0.6, 0.5 * 0.6], [0.2, 0.7])).toBeCloseTo(0.14, 6));
  it("needs two-sided prices", () => {
    const legs = [passing(G1, { ask: 0.5 }), catching(G1, { ask: 0.5, bid: 0.48 })];    // the first has an offer but no bid
    expect(valueFromPrices(legs, joint(...legs).tables)).toBeNull();
  });
  it("is marked down when the simulated link does much of the work, because the link could be off", () => {
    const legs = [passing, catching].map((f) => f(G1, { ask: 0.42, bid: 0.4 })), cut = (counts: number[]) => valueFromPrices(legs, [{ legs: [0, 1], counts }])!.cautious / setChances(counts, [0.4, 0.4]);
    expect(cut([25, 25, 25, 25])).toBeCloseTo(1, 3);
    expect(cut([40, 10, 10, 40])).toBeLessThan(0.95);
  });
  it("takes the level from prices and the link from the model", () => {
    const legs = [passing, catching].map((f) => f(G1, { ask: 0.42, bid: 0.4 })), { fair, cautious } = valueFromPrices(legs, joint(...legs).tables)!;
    expect(fair).toBeGreaterThan(0.41 * 0.41);
    expect(fair).toBeLessThan(0.41);
    expect(cautious).toBeLessThan(fair);
  });
});

describe("labels", () => {
  const combo = (ask: number | null, size = 5000): Listing => listing(prop("NFL", "combo", "total", 1), true, ask, { size, market: "COMBO" });
  const priced = (legs: Leg[], ask: number, settings = S, size = 5000) => priceParlay(legs, combo(ask, size), FC, settings);

  it("without a quote it is an unpriced idea with a highest price", () => {
    const p = priceParlay([passing(), catching()], null, FC, S);
    expect([p.label, p.evaluation]).toEqual(["Unpriced idea", null]);
    expect(p.worth).toBeGreaterThan(0);
    expect(p.worth).toBeLessThan(p.joint!.p);
    expect([parlayLimit(p, false), parlayLimit(p, true)]).toEqual([p.worth, null]);     // these legs have no prices of their own
  });
  it("the limit on an idea is the more cautious valuation", () => {
    const p = priceParlay([passing(G1, { ask: 0.22, bid: 0.2 }), catching(G1, { ask: 0.3, bid: 0.28 })], null, FC, S);
    expect(p.worthPrices).toBeLessThan(p.worth!);
    expect(parlayLimit(p, true)).toBe(p.worthPrices);
  });
  it("a buy needs the legs' own prices to agree", () => {
    const near = (f: typeof passing) => { const p = Math.round(100 * f().p) / 100; return f(G1, { ask: p + 0.01, bid: p - 0.01 }); };
    const agree = [near(passing), near(catching)], cheap = [passing, catching].map((f) => f(G1, { ask: 0.12, bid: 0.1 }));
    expect(priced(agree, 0.04)).toMatchObject({ label: "Buy", reason: expect.stringContaining("legs' own prices also") });
    expect(priced(cheap, 0.04).label).toBe("Model lead");
    expect(priced(cheap, 0.04, makeSettings({ require_support: false })).label).toBe("Buy");
  });
  it("a dear combo is a pass, an empty book is no quote, and a tiny offer is too thin", () => {
    const legs = [passing(), catching()];
    expect(priced(legs, 0.8).label).toBe("Pass");
    expect(priceParlay(legs, { ...combo(null), quote: quote([]) }, FC, S).label).toBe("No quote");
    expect(priced(legs, 0.04, S, 3).label).toBe("Too thin");
  });
  it("ideas never repeat a player and always carry a limit", () => {
    const pool = [G1, G2].flatMap((g) => [[QB, "passing_yards", 230], [QB, "passing_yards", 240], [WR, "receiving_yards", 70]].map(([who, stat, k]) => {
      const x = listing(player(g.game_id, who as string, stat as string, k as number), true, 0.1, { bid: 0.08 }), v = FC.get(g.game_id)!.view(x.bet), { evaluation: ev } = priceListing(v, x, S, true);
      return { ...leg(g, who as string, stat as string, k as number, { ask: 0.1, bid: 0.08 }), cost: ev.allIn, edge: ev.netLow! };
    }));
    const found = ideas(ideaPool(pool), FC, S);
    expect(found.length).toBeGreaterThan(0);
    for (const p of found) {
      const who = p.legs.map((x) => `${x.bet.prop.game_id} ${x.bet.prop.subject}`);
      expect(new Set(who).size).toBe(who.length);
      expect(p.label).toBe("Unpriced idea");
      expect(p.worth).not.toBeNull();
      expect(p.joint!.dependency).not.toBe("");
    }
  });
});

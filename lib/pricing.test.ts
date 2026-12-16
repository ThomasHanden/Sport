/** Fee math, book walking, the pricing test from the original request, and buy-up-to prices. */
import { describe, expect, it, test } from "vitest";
import {
  bestAsk, breakEven, COMBO_FEE_CHANGE, costPerContract, dec, devig, evaluate, implied, levels, makeQuote, maxBuyPrice, orderFee, payout, payoutValue,
  uniformTicks, walk, CENT_TICKS, type Fee, type Level, type Quote,
} from "./pricing";
import { HOUR, now } from "./time";

const BEFORE = COMBO_FEE_CHANGE - HOUR;
const KALSHI: Fee = { kind: "kalshi", multiplier: "1", precision: "0.0001" };
const US = (over: object = {}): Fee => ({ kind: "polymarket_us", theta: "0.11", ...over });
const INTL: Fee = { kind: "polymarket_intl", rate: "0.05" };
const CENT_FEE: Fee = { kind: "flat", perContract: "0.01" };
const quote = (...pairs: [number, number][]): Quote => makeQuote({ asks: levels(pairs), fetchedAt: now() });
const level = (price: string | number, qty: number): Level => ({ price: dec(price), qty: dec(qty) });
const fee = (f: Fee, ...fills: Level[]) => orderFee(f, fills).toNumber();

describe("the pricing test from the request", () => {
  it("60% at 54 cents with a 1 cent fee makes 5 cents", () => {
    const p = payout(0.6), ev = evaluate(p, p, quote([0.54, 1000]), 100, CENT_FEE, 0.02);
    expect(ev.net).toBeCloseTo(0.05, 12);
    expect(ev.breakEven).toBeCloseTo(0.55, 12);
    expect(ev.label).toBe("Buy");
  });
  it("60% at 62 cents with a 1 cent fee loses 3 cents and is a pass", () => {
    const p = payout(0.6), ev = evaluate(p, p, quote([0.62, 1000]), 100, CENT_FEE, 0.02);
    expect(ev.net).toBeCloseTo(-0.03, 12);
    expect(ev.label).toBe("Pass");
  });
});

describe("Kalshi fees", () => {
  it("match the documented broker fill", () => {
    // docs: revenue -$0.055000, model fee $0.00363825, non-direct member -> balance moves exactly $0.06
    const rate = dec("0.00363825").div(dec("0.055").times("0.945")).toString();
    expect(orderFee({ kind: "kalshi", multiplier: "1", precision: "0.01", rate }, [level("0.055", 1)]).toString()).toBe("0.005");
  });
  it("cost $1.75 for 100 contracts at 50 cents", () => expect(fee(KALSHI, level("0.50", 100))).toBe(1.75));
  it("share rounding across fills", () => {
    const broker: Fee = { ...KALSHI, precision: "0.01" };
    const many = fee(broker, ...Array.from({ length: 50 }, () => level("0.37", 1))), one = fee(broker, level("0.37", 50));
    expect(many).toBeGreaterThanOrEqual(one);
    expect(many).toBeLessThanOrEqual(one + 0.01 + 1e-12);
  });
  it("scale with the series multiplier", () => {
    const f = level("0.40", 100);
    expect(fee({ ...KALSHI, multiplier: "0.5" }, f)).toBe(fee(KALSHI, f) / 2);
  });
});

describe("Polymarket fees", () => {
  test.each([["0.10", 0.63], ["0.65", 1.58], ["0.30", 1.46], ["0.50", 1.74], ["0.01", 0.07], ["0.25", 1.3]])("US table at %s", (price, expected) => {
    expect(fee(US({ theta: "0.0695" }), level(price, 100))).toBe(expected);
  });
  test.each([["0.10", 1.02], ["0.25", 1.78], ["0.01", 0.13], ["0.31", 1.91]])("US combo table at %s", (price, expected) => {
    expect(fee(US({ theta: "0.0695", combo: true, at: BEFORE }), level(price, 100))).toBe(expected);
  });
  it("US combo fee rises on Dec 17", () => {
    const fill = level("0.90", 100);
    const extra = 0.6 * 0.9 ** 8 * 100 * 0.9 * 0.1;
    expect(Math.abs(fee(US({ combo: true, at: COMBO_FEE_CHANGE }), fill) - fee(US({ combo: true, at: BEFORE }), fill) - extra)).toBeLessThanOrEqual(0.01);
  });
  it("US: many small fills never cost more than one big one", () => {
    expect(fee(US(), ...Array.from({ length: 100 }, () => level("0.45", 1)))).toBeLessThanOrEqual(fee(US(), level("0.45", 100)));
  });
  it("International table", () => {
    expect(fee(INTL, level("0.50", 100))).toBe(1.25);
    expect(fee(INTL, level("0.30", 100))).toBe(1.05);
  });
});

describe("order-book depth", () => {
  it("walking the book uses every level needed", () => {
    const fill = walk(levels([[0.42, 60], [0.4, 30], [0.45, 500]]), 100);
    expect(fill.fills.map((f) => [f.price.toNumber(), f.qty.toNumber()])).toEqual([[0.4, 30], [0.42, 60], [0.45, 10]]);
    expect(fill.avgPrice!.toString()).toBe("0.417");
    expect(fill.worstPrice!.toString()).toBe("0.45");
  });
  it("a good top price without the size is too thin", () => {
    const p = payout(0.5), ev = evaluate(p, p, quote([0.4, 5], [0.55, 1000]), 100, KALSHI, 0.02);
    expect(ev.topPrice).toBeCloseTo(0.4, 12);
    expect(ev.label).toBe("Too thin");
    expect(ev.maxBuySize).toBe(5);
    expect(ev.reason).toContain("5 of 100");
  });
  it("a buy never costs more than its own limit, even when the average looks fine", () => {
    const p = payout(0.655), ev = evaluate(p, p, quote([0.61, 70], [0.62, 500]), 100, KALSHI, 0.02);
    expect(ev.maxBuy).toBeCloseTo(0.61, 12);
    expect(ev.avgPrice).toBeCloseTo(0.613, 12);
    expect(ev.netLow).toBeGreaterThanOrEqual(0.02);
    expect(ev.label).toBe("Too thin");
    expect(ev.reason).toContain("70 of 100");
    const full = evaluate(p, p, quote([0.61, 100], [0.62, 500]), 100, KALSHI, 0.02);
    expect(full.label).toBe("Buy");
    expect(full.worstPrice!).toBeLessThanOrEqual(full.maxBuy!);
  });
  it("too few contracts is not a buy", () => {
    const p = payout(0.7), ev = evaluate(p, p, quote([0.4, 30]), 100, KALSHI, 0.02);
    expect(ev.label).toBe("Too thin");
    expect(ev.reason).toContain("30 of 100");
  });
});

describe("missing quotes", () => {
  test.each([["no quote", null], ["an empty book", quote()]])("%s is labelled and still gets a price limit", (_, q) => {
    const p = payout(0.6), ev = evaluate(p, p, q, 100, KALSHI, 0.02);
    expect(ev.label).toBe("No quote");
    expect([ev.net, ev.avgPrice]).toEqual([null, null]);
    expect(ev.maxBuy!).toBeGreaterThan(0.5);
    expect(ev.maxBuy!).toBeLessThan(0.58);
  });
  it("impossible levels are dropped", () => {
    expect(levels([[0, 100], [1, 50], [0.5, 0]])).toEqual([]);
    expect(bestAsk(quote())).toBeNull();
  });
});

describe("buy up to", () => {
  const fees: [string, Fee][] = [["Kalshi", KALSHI], ["Kalshi by broker", { ...KALSHI, precision: "0.01" }], ["Polymarket US", US()], ["Polymarket International", INTL]];
  for (const [name, f] of fees) {
    test.each([0.08, 0.31, 0.55, 0.93])(`${name}: the last price that clears the edge for a value of %s`, (value) => {
      const cap = maxBuyPrice(value, 100, f, uniformTicks("0.005"), 0.02)!;
      expect(value - costPerContract(cap, 100, f).toNumber()).toBeGreaterThanOrEqual(0.02 - 1e-9);
      expect(value - costPerContract(cap.plus("0.005"), 100, f).toNumber()).toBeLessThan(0.02);
    });
  }
  it("buying at the limit is a buy and one tick higher is a pass", () => {
    const p = payout(0.6), cap = evaluate(p, p, null, 100, KALSHI, 0.02).maxBuy!;
    expect(evaluate(p, p, quote([cap, 1000]), 100, KALSHI, 0.02).label).toBe("Buy");
    expect(evaluate(p, p, quote([Math.round(100 * cap + 1) / 100, 1000]), 100, KALSHI, 0.02).label).toBe("Pass");
  });
  it("no price is worth paying when the value is below the edge", () => expect(maxBuyPrice(0.015, 100, KALSHI, CENT_TICKS, 0.02)).toBeNull());
});

describe("ties and players who sit", () => {
  it("a tie pays half", () => {
    const p = payout(0.5, 0.02);
    expect(payoutValue(p)).toBeCloseTo(0.51, 12);
    expect(breakEven(p, 0.51)).toBeCloseTo(0.5, 12);
  });
  it("a player who may sit shrinks the edge rather than losing the stake", () => {
    const sure = payout(0.6), maybe = payout(0.6, 0, 0.5, 0.5);
    expect(payoutValue(maybe)).toBeCloseTo(0.55, 12);
    expect(breakEven(maybe, payoutValue(maybe))).toBeCloseTo(0.6, 12);
    expect(payoutValue(sure)).toBeGreaterThan(payoutValue(maybe));
  });
});

it("de-vigging removes the bookmaker's margin", () => {
  expect(implied(-110)).toBeCloseTo(0.5238, 4);
  expect(devig(-110, -110)).toBeCloseTo(0.5, 12);
  const p = devig(-290, 237);
  expect(devig(237, -290)).toBeCloseTo(1 - p, 6);
  expect(p).toBeGreaterThan(0.5);
  expect(p).toBeLessThan(implied(-290));
});

/**
 * Fees, order-book walking and expected value. All money math is exact decimal arithmetic.
 *
 * Fee sources (checked Dec 13, 2026):
 *   Kalshi            0.07 x C x P x (1-P), https://docs.kalshi.com/getting_started/fee_rounding
 *   Polymarket US     theta x C x p x (1-p), https://docs.polymarket.us/fees
 *   Polymarket Intl   rate x C x p x (1-p), https://docs.polymarket.com/trading/fees
 */
import DecimalBase from "decimal.js";
import { commas, fixed, general, round } from "./format";
import { ageText, now, type Time } from "./time";

/** 28 digits, ties to even: the same arithmetic as Python's decimal module. */
export const Decimal = DecimalBase.clone({ precision: 28, rounding: DecimalBase.ROUND_HALF_EVEN, toExpNeg: -20, toExpPos: 30 });
export type Decimal = DecimalBase;

const ZERO = new Decimal(0), ONE = new Decimal(1), CENT = new Decimal("0.01"), MICRO = new Decimal("0.000001");

export const dec = (x: Decimal | number | string): Decimal => (x instanceof Decimal ? x : new Decimal(x));
export const oneMinus = (x: Decimal): Decimal => ONE.minus(x);
const roundTo = (value: Decimal, step: Decimal, how: DecimalBase.Rounding) => value.div(step).toDecimalPlaces(0, how).times(step);
const sum = (xs: Decimal[]): Decimal => xs.reduce((a, b) => a.plus(b), ZERO);

/** `qty` contracts for sale at `price` dollars each. */
export interface Level {
  price: Decimal;
  qty: Decimal;
}

/** Offers to buy from, cheapest first, ignoring empty or impossible ones. */
export function levels(pairs: Iterable<readonly [Decimal | number | string, Decimal | number | string]>): Level[] {
  const out: Level[] = [];
  for (const [p, q] of pairs) {
    const price = dec(p), qty = dec(q);
    if (price.gt(ZERO) && price.lt(ONE) && qty.gt(ZERO)) out.push({ price, qty });
  }
  return out.sort((a, b) => a.price.cmp(b.price));
}

// -- fees ---------------------------------------------------------------------------------------
/** A venue's fee rule. Plain data, so a price can be sent to the browser and checked again later. */
export type Fee =
  | { kind: "flat"; perContract: string }
  /** precision: $0.0001 for accounts opened on Kalshi, $0.01 through a broker. */
  | { kind: "kalshi"; multiplier: string; precision: string; rate?: string }
  | { kind: "polymarket_us"; theta: string; combo?: boolean; at?: Time }
  | { kind: "polymarket_intl"; rate: string };

const KALSHI_RATE = new Decimal("0.07");
/** The Polymarket US combo formula gains a term at 1:00 PM ET on Dec 17, 2026. */
export const COMBO_FEE_CHANGE: Time = Date.UTC(2026, 11, 17, 18);

/** The fee for a whole order, in dollars. */
export function orderFee(fee: Fee, fills: readonly Level[]): Decimal {
  if (fee.kind === "flat") return sum(fills.map((f) => f.qty)).times(fee.perContract);
  if (fee.kind === "kalshi") {
    const precision = dec(fee.precision), rate = dec(fee.rate ?? KALSHI_RATE).times(fee.multiplier);
    let banked = ZERO, total = ZERO;
    for (const f of fills) {
      const trade = roundTo(rate.times(f.qty).times(f.price).times(ONE.minus(f.price)), MICRO, Decimal.ROUND_CEIL);
      const change = f.price.times(f.qty).neg().minus(trade);
      const rounding = change.minus(roundTo(change, precision, Decimal.ROUND_FLOOR));
      banked = banked.plus(rounding);
      const rebate = roundTo(Decimal.min(banked, trade.plus(rounding)), precision, Decimal.ROUND_FLOOR);
      banked = banked.minus(rebate);
      total = total.plus(trade).plus(rounding).minus(rebate);
    }
    return total;
  }
  if (fee.kind === "polymarket_us") {
    let total = ZERO, exact = ZERO;
    for (const f of fills) {
      const p = f.price, q = ONE.minus(p);
      let piece: Decimal;
      if (fee.combo) {
        piece = f.qty.times(p).times(dec(fee.theta).times(q).plus(new Decimal("0.06").times(q.pow(4))));
        if ((fee.at ?? now()) >= COMBO_FEE_CHANGE) piece = piece.plus(new Decimal("0.60").times(p.pow(8)).times(f.qty).times(p).times(q));
      } else {
        piece = dec(fee.theta).times(f.qty).times(p).times(q);
      }
      exact = exact.plus(piece);
      const cap = exact.toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN);
      total = total.plus(Decimal.max(ZERO, Decimal.min(piece.toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN), cap.minus(total))));
    }
    return total;
  }
  const raw = sum(fills.map((f) => dec(fee.rate).times(f.qty).times(f.price).times(ONE.minus(f.price))));
  return raw.toDecimalPlaces(5, Decimal.ROUND_HALF_UP);
}

// -- quotes -------------------------------------------------------------------------------------
/** Allowed prices, as [start, end, step] bands. */
export type Ticks = readonly (readonly [string, string, string])[];

export const CENT_TICKS: Ticks = [["0", "1", "0.01"]];
export const uniformTicks = (step: number | string): Ticks => [["0", "1", dec(step).toString()]];
export const makeTicks = (bands: readonly (readonly [number | string, number | string, number | string])[]): Ticks =>
  bands.map(([a, b, s]) => [dec(a).toString(), dec(b).toString(), dec(s).toString()] as const);

/** The price grid for the other side of the same contract. */
export const mirrored = (t: Ticks): Ticks => [...t].reverse().map(([a, b, s]) => [ONE.minus(b).toString(), ONE.minus(a).toString(), s] as const);

const grids = new Map<string, Decimal[]>();

export function gridPrices(t: Ticks): Decimal[] {
  const key = t.map((b) => b.join(",")).join(";");
  let out = grids.get(key);
  if (!out) {
    const seen = new Map<string, Decimal>();
    for (const [a, b, s] of t) {
      const start = dec(a), step = dec(s), n = Math.trunc(dec(b).minus(start).div(step).toNumber());
      for (let i = 0; i <= n; i++) {
        const p = start.plus(step.times(i));
        if (p.gt(ZERO) && p.lt(ONE)) seen.set(p.toString(), p);
      }
    }
    out = [...seen.values()].sort((x, y) => x.cmp(y));
    grids.set(key, out);
  }
  return out;
}

/** What it costs to BUY one side of one contract right now. */
export interface Quote {
  asks: Level[];
  fetchedAt: Time;
  /** Best price this side could be sold at. */
  bid: Decimal | null;
  /** False when only the top price is known. */
  depthKnown: boolean;
  venueTime: Time | null;
  ticks: Ticks | null;
}

export const makeQuote = (q: Partial<Quote> & Pick<Quote, "asks" | "fetchedAt">): Quote => ({ bid: null, depthKnown: true, venueTime: null, ticks: null, ...q });
export const bestAsk = (q: Quote): Decimal | null => (q.asks.length ? q.asks[0].price : null);

export function midPrice(q: Quote): Decimal | null {
  const best = bestAsk(q);
  return best === null ? null : q.bid !== null ? best.plus(q.bid).div(2) : best;
}

export const sizeUpTo = (q: Quote, price: Decimal): Decimal => sum(q.asks.filter((a) => a.price.lte(price)).map((a) => a.qty));
export const totalSize = (q: Quote): Decimal => sum(q.asks.map((a) => a.qty));
export const quoteAge = (q: Quote, at?: Time): string => ageText(q.fetchedAt, at);

export interface Fill {
  fills: Level[];
  qty: Decimal;
  cost: Decimal;
  complete: boolean;
  avgPrice: Decimal | null;
  worstPrice: Decimal | null;
}

/** Buy `qty` contracts from the cheapest offers up. */
export function walk(asks: readonly Level[], qty: Decimal | number): Fill {
  const wanted = dec(qty), fills: Level[] = [];
  let left = wanted;
  for (const ask of asks) {
    if (left.lte(ZERO)) break;
    const take = Decimal.min(left, ask.qty);
    fills.push({ price: ask.price, qty: take });
    left = left.minus(take);
  }
  const got = sum(fills.map((f) => f.qty)), cost = sum(fills.map((f) => f.qty.times(f.price)));
  return { fills, qty: got, cost, complete: got.gte(wanted), avgPrice: got.isZero() ? null : cost.div(got), worstPrice: fills.length ? fills[fills.length - 1].price : null };
}

// -- value --------------------------------------------------------------------------------------
/** Chances for one contract, before fees. */
export interface Payout {
  /** Chance it pays $1, given it has action. */
  win: number;
  /** Chance it pays 50¢ (an NFL tie), given it has action. */
  half: number;
  /** Chance it has action at all (the player takes the field). */
  action: number;
  /** What it pays when it does not, i.e. the venue's fair price. */
  void: number;
}

export const payout = (win: number, half = 0, action = 1, voided = 0): Payout => ({ win, half, action, void: voided });
export const payoutValue = (p: Payout): number => p.action * (p.win + 0.5 * p.half) + (1 - p.action) * p.void;
/** Win chance, given action, at which buying at `allIn` makes nothing. */
export const breakEven = (p: Payout, allIn: number): number => (p.action <= 0 ? 1 : (allIn - (1 - p.action) * p.void) / p.action - 0.5 * p.half);

export type Label = "Buy" | "Model lead" | "Pass" | "Too thin" | "No quote" | "Unpriced idea" | "No estimate";

export interface Evaluation {
  label: Label;
  reason: string;
  qty: number;
  avgPrice: number | null;
  worstPrice: number | null;
  topPrice: number | null;
  available: number;
  /** Whole order, dollars. */
  fee: number | null;
  /** Per contract with fees, dollars. */
  allIn: number | null;
  breakEven: number | null;
  /** Expected profit per contract, dollars. */
  net: number | null;
  /** The same at the low end of the range. */
  netLow: number | null;
  roi: number | null;
  maxBuy: number | null;
  /** Contracts on offer at or below maxBuy. */
  maxBuySize: number;
  flags: string[];
}

export function costPerContract(price: Decimal | number, qty: Decimal | number, fee: Fee): Decimal {
  const p = dec(price), q = dec(qty);
  return p.plus(orderFee(fee, [{ price: p, qty: q }]).div(q));
}

/** Highest price on the venue's grid that still leaves `minEdge` at the low end of the range. */
export function maxBuyPrice(valueLow: number, qty: number, fee: Fee, ticks: Ticks, minEdge: number): Decimal | null {
  const ceiling = dec(round(valueLow - minEdge, 9));
  if (ceiling.lte(ZERO)) return null;
  const grid = gridPrices(ticks);
  let lo = 0, hi = grid.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (costPerContract(grid[mid], qty, fee).lte(ceiling)) lo = mid + 1;
    else hi = mid;
  }
  return lo ? grid[lo - 1] : null;
}

/** Price one bet for the requested quantity and label it. */
export function evaluate(best: Payout, low: Payout, quote: Quote | null, qty: number, fee: Fee, minEdge: number, ticks?: Ticks | null): Evaluation {
  const lowValue = payoutValue(low), value = payoutValue(best);
  const cap = maxBuyPrice(lowValue, qty, fee, ticks ?? quote?.ticks ?? CENT_TICKS, minEdge);
  const maxBuy = cap === null ? null : cap.toNumber();
  const out: Evaluation = {
    label: "No quote", reason: "Nobody is offering this side right now", qty, avgPrice: null, worstPrice: null, topPrice: null, available: 0, fee: null, allIn: null,
    breakEven: null, net: null, netLow: null, roi: null, maxBuy, maxBuySize: 0, flags: [],
  };
  if (quote === null || !quote.asks.length) return out;
  const fill = walk(quote.asks, qty), cost = orderFee(fee, fill.fills);
  const allIn = fill.cost.plus(cost).div(fill.qty).toNumber();
  const net = value - allIn, netLow = lowValue - allIn, top = quote.asks[0].price;
  Object.assign(out, {
    label: "Pass", reason: "", avgPrice: fill.avgPrice!.toNumber(), worstPrice: fill.worstPrice!.toNumber(), topPrice: top.toNumber(), available: totalSize(quote).toNumber(),
    fee: cost.toNumber(), allIn, breakEven: breakEven(best, allIn), net, netLow, roi: net / allIn, maxBuySize: cap === null ? 0 : sizeUpTo(quote, cap).toNumber(),
  });
  if (cap === null || top.gt(cap)) {
    if (net <= 0) out.reason = `Costs ${fixed(100 * allIn, 1)}¢ with fees and is worth ${fixed(100 * value, 1)}¢`;
    else if (netLow < 0) out.reason = `Loses ${fixed(-100 * netLow, 1)}¢ a contract at the low end of the range`;
    else out.reason = `Makes ${fixed(100 * netLow, 1)}¢ a contract at the low end of the range, under your ${fixed(100 * minEdge, 1)}¢ minimum`;
    return out;
  }
  if (out.maxBuySize < qty || round(netLow, 9) < minEdge) {
    // Part of the order would cost more than the limit, so the whole order does not qualify.
    out.label = "Too thin";
    out.reason = `Only ${commas(Math.min(out.maxBuySize, qty))} of ${commas(qty)} contracts are on offer at or below ${general(round(100 * maxBuy!, 2))}¢`;
    return out;
  }
  out.label = "Buy";
  out.reason = `Makes ${fixed(100 * netLow, 1)}¢ a contract after fees at the low end of the range`;
  return out;
}

// -- sportsbook odds ----------------------------------------------------------------------------
/** American odds as a break-even probability, bookmaker margin still included. */
export const implied = (american: number): number => (american < 0 ? -american / (-american + 100) : 100 / (american + 100));

/**
 * Fair probability of side A from two-way American odds, margin removed.
 *
 * Uses the power method: raise both implied chances to the power that makes them sum to 1. It takes more margin off
 * longshots than a straight proportional split does.
 */
export function devig(oddsA: number, oddsB: number): number {
  const a = implied(oddsA), b = implied(oddsB);
  if (a + b <= 1) return a / (a + b);
  let lo = 1, hi = 10;
  for (let i = 0; i < 80; i++) {
    const k = (lo + hi) / 2;
    if (a ** k + b ** k > 1) lo = k;
    else hi = k;
  }
  return a ** ((lo + hi) / 2);
}

/**
 * Two- and three-leg combinations.
 *
 * Legs from the same game are read from the same simulated games, so shared pass attempts, shots and score are counted
 * once. Probabilities are multiplied only across different games.
 *
 * Each combination is valued twice: on the model's chance for every leg, and on what the legs sell for as singles. Both
 * use the same simulated dependency. The second one is the check, because single prices have proved accurate and the
 * combo's own price plays no part in either.
 */
import { betKey, type Bet } from "./contracts";
import type { Listing } from "./feeds/base";
import { feeModel } from "./feeds/kalshi";
import { fixed } from "./format";
import { family, type Sim } from "./models/common";
import { mean, variance } from "./numeric";
import { dec, evaluate, maxBuyPrice, midPrice, payout, uniformTicks, type Decimal, type Evaluation, type Label } from "./pricing";
import type { Joint, Leg } from "./results";
import type { Settings } from "./settings";
import type { Forecaster } from "./value";

/** How far the simulated dependency between legs could be off, as a share of its effect. */
const DEPENDENCY_ERROR = 0.25;

export interface Parlay {
  legs: Leg[];
  joint: Joint | null;
  label: Label;
  reason: string;
  evaluation: Evaluation | null;
  listing: Listing | null;
  /** Highest price worth considering on the model's numbers. */
  worth: number | null;
  /** The same on the legs' own prices. */
  worthPrices: number | null;
}

export const parlayEdge = (p: Pick<Parlay, "evaluation">): number => p.evaluation?.netLow ?? -9;
/** The same legs in any order are the same parlay. */
export const legsKey = (legs: readonly Pick<Leg, "bet">[]): string => legs.map((x) => betKey(x.bet)).sort().join(" + ");
const product = (xs: readonly number[]): number => xs.reduce((a, b) => a * b, 1);

/** A combination whose joint chance the simulation cannot support. The message is shown to the user. */
export class NoEstimate extends Error {}

/** Game id -> that game's forecaster. */
export type Forecasters = ReadonlyMap<string, Forecaster>;
const forecasterOf = (games: Forecasters, leg: Pick<Leg, "bet">): Forecaster => {
  const fc = games.get(leg.bet.prop.game_id);
  if (!fc) throw new NoEstimate("One of the games could not be simulated");
  return fc;
};

// -- joint probability --------------------------------------------------------------------------
/** 1 in every simulated game this side of the bet won. A tie is not a win for either side. */
function sideHits(sim: Sim, bet: Bet): Uint8Array {
  if (bet.prop.kind === "winner" && !bet.yes) return Uint8Array.from(sim.home, (h, i) => (h < sim.away[i] ? 1 : 0));
  const out = sim.hits(bet.prop);
  if (!bet.yes) for (let i = 0; i < out.length; i++) out[i] ^= 1;
  return out;
}

/** Side results kept per game, because the same legs turn up in many combinations. */
const kept = new WeakMap<Sim, Map<string, Uint8Array>>();
function hitsOf(sim: Sim, bet: Bet): Uint8Array {
  const mine = kept.get(sim) ?? new Map<string, Uint8Array>(), key = betKey(bet);
  kept.set(sim, mine);
  let out = mine.get(key);
  if (!out) mine.set(key, (out = sideHits(sim, bet)));
  return out;
}

/** How often each mix of results came up, over the draws every player takes part in. Bit i of a cell is set when leg i won. */
function count(sim: Sim, bets: readonly Bet[]): { table: number[]; perDraw: Float64Array; live: number } {
  const mask = sim.mask(...bets.map((b) => b.prop)), hits = bets.map((b) => hitsOf(sim, b)), table = new Array<number>(1 << bets.length).fill(0), perDraw: number[] = [], all = table.length - 1;
  for (let d = 0; d < sim.draws; d++) {
    if (!mask[d]) continue;
    let n = 0;
    for (let i = d * sim.sims; i < (d + 1) * sim.sims; i++) {
      let cell = 0;
      for (let k = 0; k < hits.length; k++) cell |= hits[k][i] << k;
      table[cell]++;
      if (cell === all) n++;
    }
    perDraw.push(n / sim.sims);
  }
  return { table, perDraw: Float64Array.from(perDraw), live: perDraw.length / mask.length };
}

const won = (table: readonly number[], leg: number): number => table.reduce((n, x, cell) => ((cell >> leg) & 1 ? n + x : n), 0);

/** Chance that all legs win. */
export function jointProbability(legs: readonly Pick<Leg, "bet">[], games: Forecasters, settings: Pick<Settings, "range_z">): Joint {
  const groups = new Map<string, number[]>();
  legs.forEach((leg, i) => { const id = leg.bet.prop.game_id; groups.set(id, [...(groups.get(id) ?? []), i]); });
  let p = 1, alone = 1, action = 1, relVar = 0, relCalib = 0, effect = 1;
  const tables: Joint["tables"] = [];
  for (const mine of groups.values()) {
    const bets = mine.map((i) => legs[i].bet), fc = forecasterOf(games, legs[mine[0]]), { table, perDraw, live } = count(fc.sim, bets);
    if (perDraw.length < 4) throw new NoEstimate("The players in these legs are rarely active together, so there is no joint sample");
    const average = mean(perDraw);
    if (average < 0.002) throw new NoEstimate("These legs almost never win together in the simulation, too rarely to price");
    const noise = mean(perDraw.map((x) => x * (1 - x))) / Math.max(fc.sim.sims - 1, 1), seen = perDraw.length * fc.sim.sims;
    relVar += Math.max(variance(perDraw, 1) - noise, 0) / average ** 2;
    const own = bets.map((b) => fc.view(b).p);
    const scale = product(own.map((f, k) => f / Math.max(won(table, k) / seen, 1e-6)));                // each leg's calibration correction
    const floor = Math.max(0, own.reduce((a, b) => a + b, 0) - (own.length - 1)), g = Math.min(Math.max(average * scale, floor), Math.min(...own)), apart = product(own);
    effect *= g / Math.max(apart, 1e-9);
    p *= g;
    alone *= apart;
    action *= live;
    // Past forecast errors can lean the same way for every leg, so add them instead of averaging them out.
    bets.forEach((b, k) => {
      const f = own[k];
      relCalib += (fc.calib.error(family(b.prop.league, b.prop)) * Math.min(1, 2 * Math.sqrt(Math.max(f * (1 - f), 1e-6)))) / Math.max(f, 0.02);
    });
    tables.push({ legs: mine, counts: table });
  }
  const lean = DEPENDENCY_ERROR * Math.abs(1 - 1 / Math.max(effect, 1e-6)), sd = p * Math.sqrt(relVar + relCalib ** 2 + lean ** 2), z = settings.range_z;
  return {
    p, low: Math.max(p - z * sd, 0), high: Math.min(p + z * sd, 1), product: alone, action, prices: null, pricesLow: null, dependency: "",
    sameGame: groups.size === 1 && legs.length > 1, tables,
  };
}

/**
 * Chance every leg wins once each leg is given its own chance, keeping how the legs move together.
 *
 * `table` counts how often each mix of results came up. Scaling rows and columns until every leg matches its target
 * leaves the odds ratios between legs unchanged.
 */
export function setChances(table: readonly number[], chances: readonly number[]): number {
  const t = table.map((x) => x + 1e-9);
  for (let round = 0; round < 80; round++) {
    chances.forEach((chance, leg) => {
      const q = Math.min(Math.max(chance, 1e-4), 1 - 1e-4);
      let yes = 0, no = 0;
      t.forEach((x, cell) => { if ((cell >> leg) & 1) yes += x; else no += x; });
      for (let cell = 0; cell < t.length; cell++) t[cell] *= (cell >> leg) & 1 ? q / yes : (1 - q) / no;
    });
  }
  return t[t.length - 1];
}

/** Fair and cautious chances that every leg wins, using what each leg sells for on its own. Null if a leg has no two-sided price. */
export function valueFromPrices(legs: readonly Pick<Leg, "listing">[], tables: Joint["tables"]): { fair: number; cautious: number } | null {
  let fair = 1, cautious = 1;
  if (legs.some((x) => !x.listing || x.listing.bid === null || x.listing.ask === null)) return null;
  for (const { legs: mine, counts } of tables) {
    const quotes = mine.map((i) => ({ bid: dec(legs[i].listing!.bid!), ask: dec(legs[i].listing!.ask!) })), mids = quotes.map((q) => q.ask.plus(q.bid).div(2).toNumber());
    const both = setChances(counts, mids), lift = both / Math.max(product(mids), 1e-6);
    fair *= both;
    cautious *= setChances(counts, quotes.map((q) => q.bid.toNumber())) * (1 - DEPENDENCY_ERROR * Math.abs(1 - 1 / Math.max(lift, 1e-6)));
  }
  return { fair, cautious: Math.max(cautious, 0) };
}

/** The strongest link between two legs, in words. */
export function dependencyText(legs: readonly Leg[], games: Forecasters): string {
  let best = 0, words = "";
  legs.forEach((a, i) => legs.slice(i + 1).forEach((b) => {
    if (a.bet.prop.game_id !== b.bet.prop.game_id) return;
    const { sim } = forecasterOf(games, a), { table } = count(sim, [a.bet, b.bet]), n = table.reduce((x, y) => x + y, 0);
    const both = table[3] / n, alone = (won(table, 0) / n) * (won(table, 1) / n), lift = both / Math.max(alone, 1e-9) - 1;
    if (Math.abs(lift) < Math.abs(best)) return;
    best = lift;
    const how = link(sim, a.bet, b.bet, lift), share = fixed(100 * both, 0);
    words = Math.abs(lift) < 0.04 ? `Weak. ${how}, but both win ${share}% of the time, about what unrelated legs would`
      : `${how}. Both win ${share}% of the time, against ${fixed(100 * alone, 0)}% if they were unrelated`;
  }));
  if (!words) return "None: the legs are in different games, so their chances are multiplied";
  return new Set(legs.map((x) => x.bet.prop.game_id)).size > 1 ? words + ". The other game is treated as independent" : words;
}

function link(sim: Sim, a: Bet, b: Bet, lift: number): string {
  const pa = a.prop, pb = b.prop;
  if (pa.kind === "player" && pb.kind === "player") {
    const ia = sim.info.get(pa.subject)!, ib = sim.info.get(pb.subject)!;
    if (pa.subject === pb.subject) return `Both legs are about ${ia.name}`;
    if (ia.team !== ib.team) return `${ia.name} and ${ib.name} both depend on the pace and score of the same game`;
    if (sim.league === "NFL" && (ia.position === "QB") !== (ib.position === "QB")) {
      const [qb, other] = ia.position === "QB" ? [ia, ib] : [ib, ia];
      return `${qb.name}'s passing and ${other.name}'s catches come from the same throws`;
    }
    if (lift < 0) return `${ia.name} and ${ib.name} compete for the same ${sim.league === "NFL" ? "targets and carries" : "shots and minutes"}`;
    return `${ia.name} and ${ib.name} both gain when their team plays a high-scoring, close game`;
  }
  if (pa.kind !== "player" && pb.kind !== "player") return "Both legs depend on the same final score";
  const [who, other] = pa.kind === "player" ? [pa, pb] : [pb, pa];
  const what = { total: "the total score", team_total: "a team's score", margin: "the margin", winner: "who wins", player: "" }[other.kind];
  return `${sim.info.get(who.subject)!.name}'s numbers move with ${what}`;
}

// -- pricing ------------------------------------------------------------------------------------
/** Value one exact combination, with or without a live price. */
export function priceParlay(legs: Leg[], listing: Listing | null, games: Forecasters, settings: Settings): Parlay {
  const out = value(legs, listing, games, settings);
  if (out.joint) out.joint.dependency = dependencyText(legs, games);
  return out;
}

/** The same before its dependency is put into words, which is too slow to do for hundreds of combinations. */
function value(legs: Leg[], listing: Listing | null, games: Forecasters, settings: Settings): Parlay {
  try {
    return priceJoint(legs, jointProbability(legs, games, settings), listing, settings);
  } catch (err) {
    if (!(err instanceof NoEstimate)) throw err;
    return { legs, joint: null, label: "No estimate", reason: err.message, evaluation: null, listing, worth: null, worthPrices: null };
  }
}

/** The price half of the work. It needs no simulation, so prices can be refreshed without one. */
export function priceJoint(legs: Leg[], joint: Joint, listing: Listing | null, settings: Settings): Parlay {
  const own = valueFromPrices(legs, joint.tables), fees = feeModel(settings), grid = uniformTicks("0.001");
  joint = { ...joint, prices: own?.fair ?? null, pricesLow: own?.cautious ?? null };
  const limit = (value: number | null) => (value === null ? null : maxBuyPrice(value, settings.quantity, fees, grid, settings.min_edge)?.toNumber() ?? null);
  const worthPrices = limit(joint.pricesLow);
  if (!listing) {
    return { legs, joint, label: "Unpriced idea", reason: "No live quote for this exact combination", evaluation: null, listing, worth: limit(joint.low), worthPrices };
  }
  // If a leg is voided Kalshi settles the whole combo at its own fair price, so that branch is valued at the midpoint.
  const fair: Decimal | null = listing.quote && midPrice(listing.quote), mid = fair ? fair.toNumber() : joint.low;
  const ev = evaluate(payout(joint.p, 0, joint.action, mid), payout(joint.low, 0, joint.action, mid), listing.quote, settings.quantity, listing.fees, settings.min_edge, listing.ticks);
  let { label, reason } = ev;
  if (label === "Buy" && settings.require_support) {
    if (joint.pricesLow === null) [label, reason] = ["Model lead", "A leg has no two-sided price of its own, so nothing confirms the model"];
    else if (joint.pricesLow - ev.allIn! < settings.min_edge) [label, reason] = ["Model lead", `Going by the legs' own prices it is worth ${fixed(100 * joint.prices!, 1)}¢, so only the model likes it`];
    else reason = `The legs' own prices also make it worth more than it costs: ${fixed(100 * joint.prices!, 1)}¢`;
  }
  return { legs, joint, label, reason, evaluation: ev, listing, worth: ev.maxBuy, worthPrices };
}

/** Best first. The same legs can be listed more than once, so only the best offer is kept. */
export function bestOffers(parlays: readonly Parlay[]): Parlay[] {
  const out = new Map<string, Parlay>();
  for (const p of parlays) {
    const key = legsKey(p.legs), have = out.get(key);
    if (!have || parlayEdge(p) > parlayEdge(have)) out.set(key, p);
  }
  return [...out.values()].sort((a, b) => parlayEdge(b) - parlayEdge(a));
}

// -- ideas with no live quote -------------------------------------------------------------------
/** Singles worth combining, best first: one line per player and stat, since the rest are the same bet, and eight to a game. */
export function ideaPool(legs: readonly Leg[]): Leg[] {
  const perGame = new Map<string, number>(), seen = new Set<string>();
  return [...legs].filter((x) => x.cost !== null && x.edge >= 0 && x.p >= 0.25 && x.p <= 0.92).sort((a, b) => b.edge - a.edge).filter((leg) => {
    const p = leg.bet.prop, slot = [p.game_id, p.kind === "winner" ? "margin" : p.kind, p.subject, p.stat].join("|"), n = perGame.get(p.game_id) ?? 0;
    if (seen.has(slot) || n >= 8) return false;
    seen.add(slot);
    perGame.set(p.game_id, n + 1);
    return true;
  });
}

function* combinations<T>(items: readonly T[], size: number, from = 0): Generator<T[]> {
  if (size === 0) { yield []; return; }
  for (let i = from; i <= items.length - size; i++) for (const rest of combinations(items, size - 1, i + 1)) yield [items[i], ...rest];
}

/** Combinations whose joint chance beats what their legs cost as singles by the most. */
export function ideas(pool: readonly Leg[], games: Forecasters, settings: Settings, taken: readonly Parlay[] = [], limit = 6): Parlay[] {
  const done = new Set(taken.map((p) => legsKey(p.legs))), scored: { gain: number; parlay: Parlay }[] = [];
  for (const [size, cap] of [[2, 24], [3, 11]]) {
    for (const combo of combinations(pool.slice(0, cap), size)) {
      const who = combo.flatMap((x) => (x.bet.prop.kind === "player" ? [x.bet.prop.subject] : []));
      if (new Set(who).size < who.length || done.has(legsKey(combo))) continue;
      const parlay = value(combo, null, games, settings);
      if (!parlay.joint || parlay.worth === null || parlay.joint.p < 0.06) continue;
      const gain = parlay.joint.low - product(combo.map((x) => x.cost!));
      if (gain >= settings.min_edge) scored.push({ gain, parlay });
    }
  }
  scored.sort((a, b) => b.gain - a.gain);
  const out: Parlay[] = [], used = new Map<string, number>(), kinds = new Map<string, number>();
  for (const { parlay } of scored) {
    const keys = parlay.legs.map((x) => betKey(x.bet)), kind = `${new Set(parlay.legs.map((x) => x.bet.prop.game_id)).size === 1}|${parlay.legs.length}`;
    if (keys.some((k) => (used.get(k) ?? 0) >= 2) || (kinds.get(kind) ?? 0) >= 2) continue;           // show a spread of ideas, not one idea six times
    for (const k of keys) used.set(k, (used.get(k) ?? 0) + 1);
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    parlay.joint!.dependency = dependencyText(parlay.legs, games);
    out.push(parlay);
    if (out.length >= limit) break;
  }
  return out;
}

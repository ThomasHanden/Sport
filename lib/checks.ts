/** Checks on what the browser sends. A bad request gets a plain reason and goes no further. */
import type { Bet, Kind, League, Prop, Terms } from "./contracts";
import type { FeedStatus, Venue } from "./feeds/base";
import type { Benchmark } from "./feeds/odds";
import type { Evaluation, Fee, Label, Ticks } from "./pricing";
import type { Combo, ComboSearch, Doubt, Group, Joint, Leg, LegGame, ListingData, ParlayData, PriceData, QuoteData, Replay, ViewData } from "./results";
import { makeSettings, type Settings } from "./settings";

export class BadRequest extends Error {}
/** Gives the value back if it is what it should be. Fields nobody asked for are dropped. */
export type Check<T> = (x: unknown, name: string) => T;
/** What a check lets through. */
export type Checked<C> = C extends Check<infer T> ? T : never;
const refuse = (name: string, why: string): never => { throw new BadRequest(`${name} ${why}`); };

export const text = (max: number, pattern?: RegExp): Check<string> => (x, name) =>
  (typeof x === "string" && x.length <= max && (!pattern || pattern.test(x)) ? x : refuse(name, "is not valid text"));
export const number = (min = -1e15, max = 1e15): Check<number> => (x, name) => (typeof x === "number" && x >= min && x <= max ? x : refuse(name, "is not a valid number"));
export const flag: Check<boolean> = (x, name) => (typeof x === "boolean" ? x : refuse(name, "must be true or false"));
export const oneOf = <T extends string>(...options: T[]): Check<T> => (x, name) => options.find((o) => o === x) ?? refuse(name, "is not a known value");
export const maybe = <T>(check: Check<T>): Check<T | null> => (x, name) => (x === null || x === undefined ? null : check(x, name));
export const list = <T>(check: Check<T>, max: number): Check<T[]> => (x, name) =>
  (Array.isArray(x) && x.length <= max ? x.map((y, i) => check(y, `${name}[${i}]`)) : refuse(name, `must be a list of at most ${max}`));
export const record = <T>(check: Check<T>, max: number): Check<Record<string, T>> => (x, name) => {
  if (!x || typeof x !== "object" || Array.isArray(x) || Object.keys(x).length > max) return refuse(name, `must hold at most ${max} named values`);
  return Object.fromEntries(Object.entries(x).map(([k, v]) => [text(200)(k, name), check(v, `${name}.${k}`)]));
};
export const object = <T extends object>(fields: { [K in keyof T]-?: Check<T[K]> }): Check<T> => (x, name) => {
  if (!x || typeof x !== "object") return refuse(name, "is missing");
  const out = {} as T;
  for (const key of Object.keys(fields) as (keyof T & string)[]) out[key] = fields[key]((x as Record<string, unknown>)[key], `${name}.${key}`);
  return out;
};
const pair = <A, B>(a: Check<A>, b: Check<B>): Check<[A, B]> => (x, name) => (Array.isArray(x) && x.length === 2 ? [a(x[0], name), b(x[1], name)] : refuse(name, "must be a pair"));

// -- the app's own shapes -----------------------------------------------------------------------
export const settings: Check<Settings> = (x) => {
  try { return makeSettings(x); } catch (err) { throw new BadRequest(`Settings: ${(err as Error).message}`); }
};
const id = text(40, /^[\w-]+$/), decimal = text(40, /^\d+(\.\d+)?$/), words = text(4000), time = number(0);
/** Goes into the address of a request, so nothing that could change where it leads. */
const marketId = text(200, /^[\w.-]+$/);

export const league = oneOf<League>("NFL", "NBA"), gameId = id;
/** One press of the Scan button. */
export const scanId = text(12, /^[0-9a-f]{12}$/);
const prop = object<Prop>({
  league, game_id: id, kind: oneOf<Kind>("winner", "margin", "total", "team_total", "player"), threshold: number(-1000, 1000), subject: text(120), stat: text(30), period: text(20),
});
const terms = object<Terms>({
  overtime: flag, tie: oneOf("half", "n/a"), absent: oneOf("fair_price", "loses", "protected", "n/a"), cancelled: oneOf("fair_price", "half"), td_scope: oneOf("all", "offense", "n/a"),
});
export const bet = object<Bet>({ prop, yes: flag, terms });
const venue = oneOf<Venue>("kalshi", "polymarket_us", "polymarket_intl");

const ticks: Check<Ticks> = (x, name) => list(list(decimal, 3), 20)(x, name).map((b) => (b.length === 3 ? [b[0], b[1], b[2]] as const : refuse(name, "must be price bands")));
const FEES: { [K in Fee["kind"]]: Check<Extract<Fee, { kind: K }>> } = {
  flat: object({ kind: oneOf("flat"), perContract: decimal }),
  kalshi: object<Extract<Fee, { kind: "kalshi" }>>({ kind: oneOf("kalshi"), multiplier: decimal, precision: decimal, rate: optional(decimal) }),
  polymarket_us: object<Extract<Fee, { kind: "polymarket_us" }>>({ kind: oneOf("polymarket_us"), theta: decimal, combo: optional(flag), at: optional(time) }),
  polymarket_intl: object({ kind: oneOf("polymarket_intl"), rate: decimal }),
};
function optional<T>(check: Check<T>): Check<T | undefined> { return (x, name) => (x === undefined ? undefined : check(x, name)); }
const fee: Check<Fee> = (x, name) => {
  const kind = (x as Fee | null)?.kind;
  return kind && Object.hasOwn(FEES, kind) ? FEES[kind](x, name) : refuse(name, "is not a known fee");
};
const quote = object<QuoteData>({ asks: list(pair(decimal, decimal), 2000), bid: maybe(decimal), fetchedAt: time, depthKnown: flag, venueTime: maybe(time) });
export const listing = object<ListingData>({
  venue, market_id: marketId, side: text(100, /^\w+$/), title: words, button: words, section: words, url: text(500, /^https:\/\//), fees: fee, ticks, quote: maybe(quote), player: words, team: words, rules: text(20_000),
});
const evaluation = object<Evaluation>({
  label: text(20) as Check<Label>, reason: words, qty: number(), avgPrice: maybe(number()), worstPrice: maybe(number()), topPrice: maybe(number()), available: number(), fee: maybe(number()),
  allIn: maybe(number()), breakEven: maybe(number()), net: maybe(number()), netLow: maybe(number()), roi: maybe(number()), maxBuy: maybe(number()), maxBuySize: number(), flags: list(words, 10),
});
export const price = object<PriceData>({ listing, evaluation, live: flag });
const chance = number(0, 1);
export const view = object<ViewData>({ p: chance, low: chance, high: chance, modelLow: chance, half: chance, play: chance, benchmark: maybe(chance), benchmarkText: words, independent: flag });
export const group = oneOf<Group>("single", "lead", "far", "near");

const legGame = object<LegGame>({ league, game_id: id, title: words, start: time });
export const leg = object<Leg>({
  game: legGame, bet, text: words, p: chance, cost: maybe(number()), edge: number(),
  listing: maybe(object<NonNullable<Leg["listing"]>>({ venue, market_id: marketId, side: text(100, /^\w+$/), url: text(500, /^https:\/\//), bid: maybe(decimal), ask: maybe(decimal) })),
});
const joint = object<Joint>({
  p: chance, low: chance, high: chance, product: chance, action: chance, prices: maybe(number()), pricesLow: maybe(number()), dependency: words, sameGame: flag,
  tables: list(object({ legs: list(number(0, 2), 3), counts: list(number(0), 8) }), 3),
});
export const parlay = object<ParlayData>({
  legs: list(leg, 3), joint: maybe(joint), label: text(20) as Check<Label>, reason: words, evaluation: maybe(evaluation), listing: maybe(listing), worth: maybe(number()), worthPrices: maybe(number()),
});
export const combo = object<Combo>({ ticker: marketId, legs: list(object({ ticker: marketId, side: oneOf("yes", "no") }), 3), ticks, rules: text(20_000) });
export const comboSearch = object<ComboSearch>({
  searched: number(0), inGames: number(0), withOffer: number(0), unmodelled: record(number(0), 200), complete: flag, failed: flag, error: words, minutes: number(0),
});
export const status = object<FeedStatus>({
  name: words, ok: flag, detail: words, url: text(2000), fetched_at: maybe(time), source_updated_at: maybe(time), stale: flag, used_for: words,
});
export const doubt = object<Doubt>({ id: text(120), name: words, team: text(10), play: chance, status: words, role: number(), note: words, props: words });

/** The inputs of one simulation. Too many players would run the server out of memory. */
const context: Check<Replay["context"]> = (x, name) => {
  const c = x as Replay["context"] | null, sides = [c?.home, c?.away];
  league(c?.league, name);
  if (!sides.every((s) => Array.isArray(s?.players) && s.players.length <= 60)) return refuse(name, "must list both teams");
  return c!;
};
const benchmark = object<Benchmark>({ prop, prob: chance, source: words, line: words, books: number(0), as_of: maybe(time) });
export const replay = object<Replay>({ game: legGame, context, benchmarks: list(benchmark, 2000) });

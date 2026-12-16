/**
 * What the server sends the page, and what the page sends back for the next step.
 *
 * Plain JSON: no classes and no functions, so it survives the trip. The helpers here run on both sides, so this file
 * must not import anything that needs the server.
 */
import type { Bet, League, Prop } from "./contracts";
import type { FeedStatus, Game, Listing, Venue } from "./feeds/base";
import type { Benchmark } from "./feeds/odds";
import type { Weather } from "./feeds/weather";
import type { NbaContext } from "./models/nba";
import type { NflContext } from "./models/nfl";
import type { Evaluation, Label } from "./pricing";
import type { Settings } from "./settings";
import type { Time } from "./time";

/** Limits on one request: combos priced, singles combined into ideas, and players tried in and out of a game. */
export const MAX_COMBOS = 400, POOL = 24, MAX_DOUBTS = 4;

// -- one bet ------------------------------------------------------------------------------------
/** An order book, with exact prices kept as text. */
export interface QuoteData {
  /** [price, contracts], cheapest first. */
  asks: [string, string][];
  bid: string | null;
  fetchedAt: Time;
  depthKnown: boolean;
  venueTime: Time | null;
}
export type ListingData = Omit<Listing, "bet" | "quote"> & { quote: QuoteData | null };
export interface PriceData {
  listing: ListingData;
  evaluation: Evaluation;
  /** Full order book, not just the top price. */
  live: boolean;
}

export interface ViewData {
  p: number;
  low: number;
  high: number;
  modelLow: number;
  half: number;
  play: number;
  benchmark: number | null;
  benchmarkText: string;
  independent: boolean;
}

/** One slice of past games against one exact line. */
export interface Window {
  label: string;
  games: number;
  average: number;
  cleared: number;
  /** What the player was given: minutes, targets and so on. */
  role: Record<string, number>;
}
export interface LogRow {
  ts: Time;
  season: number;
  opp: string;
  home: boolean;
  value: number;
  won: boolean;
  role: Record<string, number>;
}

/** The research behind one bet. */
export interface Facts {
  mean: number;
  /** One simulated game in ten is below this. */
  low: number;
  /** One in ten is above this. */
  high: number;
  windows: Window[];
  /** The last ten games, oldest first. */
  log: LogRow[];
  role: string[];
  /** Team code whose games these are, empty for a player. */
  whose: string;
  /** Games against this opponent. */
  meetings: { ts: Time; value: number; won: boolean }[];
}

/** A bet with one doubtful player certain to play, then certain to miss. */
export interface Scenario {
  name: string;
  status: string;
  team: string;
  play: number;
  active: Outcome;
  out: Outcome;
  /** The player's status decides whether this bet clears its price. */
  changes: boolean;
}
export interface Outcome {
  p: number;
  low: number;
  label: Label;
  mean: number;
}

/**
 * Buys have support besides the model. Leads rest on the model alone, and are set aside when suspiciously far above the
 * price. The close ones just miss.
 */
export type Group = "single" | "lead" | "far" | "near";

/** One bet on show, with everything needed to explain it and to price it again. */
export interface PickData {
  group: Group;
  bet: Bet;
  text: string;
  view: ViewData;
  prices: PriceData[];
  /** Which of the prices is the one to use. */
  best: number;
  /** What supports the model on this one. Empty when nothing does. */
  backing: string;
  flags: string[];
  support: string;
  risk: string;
  facts: Facts;
  /** Nearby lines that also clear the price. */
  also: string[];
  scenarios: Scenario[];
}

export const bestPrice = (p: PickData): PriceData => p.prices[p.best];
/** What the venue comparison says about a contract. `backing` is whatever supports the model on it. */
export const verdictOf = ({ evaluation: { label }, live }: Pick<PriceData, "evaluation" | "live">, backing: string): string =>
  (label !== "Buy" ? label : !live ? "Top price only" : backing ? "Buy" : "Clears on the model");
export const pickEdge = (p: PickData): number => bestPrice(p).evaluation.netLow ?? -9;
export const hingesOn = (p: PickData): Scenario[] => p.scenarios.filter((s) => s.changes);

// -- parlays ------------------------------------------------------------------------------------
export interface LegGame {
  league: League;
  game_id: string;
  title: string;
  start: Time;
}
/** One leg, with what it costs on its own. */
export interface Leg {
  game: LegGame;
  bet: Bet;
  text: string;
  /** Chance on its own, given the player takes part. */
  p: number;
  listing: { venue: Venue; market_id: string; side: string; url: string; bid: string | null; ask: string | null } | null;
  /** What the leg costs as a single, fees included. */
  cost: number | null;
  edge: number;
}

export interface Joint {
  /** Chance every leg wins, given every player takes part. */
  p: number;
  low: number;
  high: number;
  /** What multiplying the legs would have said. */
  product: number;
  /** Chance nobody sits out. */
  action: number;
  /** Chance every leg wins if the singles market has each leg right. */
  prices: number | null;
  /** The same from the legs' bids, less some doubt about the dependency. */
  pricesLow: number | null;
  dependency: string;
  sameGame: boolean;
  /** For each game: its legs, and how often each mix of results came up. Enough to price the parlay again without simulating. */
  tables: { legs: number[]; counts: number[] }[];
}

export interface ParlayData {
  legs: Leg[];
  joint: Joint | null;
  label: Label;
  reason: string;
  evaluation: Evaluation | null;
  listing: ListingData | null;
  worth: number | null;
  worthPrices: number | null;
}

export const parlayTitle = (p: { legs: Leg[] }): string => p.legs.map((x) => x.text).join(" + ");
export const parlayScope = (p: { legs: Leg[] }): string => (new Set(p.legs.map((x) => x.game.game_id)).size === 1 ? "Same game" : "Cross-game");
/** Highest price worth considering. If a Buy needs support, both valuations must clear it. */
export function parlayLimit(p: { worth: number | null; worthPrices: number | null }, needSupport: boolean): number | null {
  if (!needSupport) return p.worth;
  return p.worth === null || p.worthPrices === null ? null : Math.min(p.worth, p.worthPrices);
}

/** A combination Kalshi already lists with a live offer. */
export interface Combo {
  ticker: string;
  legs: { ticker: string; side: string }[];
  ticks: Listing["ticks"];
  rules: string;
}
export interface ComboSearch {
  searched: number;
  /** Combos whose legs are all on these games. */
  inGames: number;
  withOffer: number;
  /** Series this app does not model -> combos left out for it. */
  unmodelled: Record<string, number>;
  complete: boolean;
  /** Some of the list did not load, so there may be more. */
  failed: boolean;
  error: string;
  minutes: number;
}

// -- one game -----------------------------------------------------------------------------------
/** A player whose status is open, or who has no open props. */
export interface Doubt {
  id: string;
  name: string;
  team: string;
  play: number;
  status: string;
  role: number;
  note: string;
  /** 'not listed', 'paused on Kalshi', or empty when props are open. */
  props: string;
}

/** One row of the venue comparison: one exact contract, so prices on a row always settle the same way. */
export interface MarketRow {
  bet: Bet;
  text: string;
  p: number;
  low: number;
  high: number;
  prices: MarketPrice[];
  /** Which of the prices is the one to use. */
  best: number;
  buyUpTo: number | null;
  verdict: string;
}
export interface MarketPrice {
  venue: Venue;
  market_id: string;
  side: string;
  /** Where to find it: a position in the game's `pages`, because thousands of rows share a few addresses. */
  page: number;
  bid: string | null;
  ask: string | null;
  /** Average price for the requested size, and the same with fees. */
  average: number | null;
  allIn: number | null;
}

export interface Meeting {
  ts: Time;
  home: string;
  away: string;
  hs: number;
  as: number;
  quarterbacks?: string;
  coaches?: string;
  /** Share of tonight's projected minutes that belong to players who took part in it. */
  overlap?: number;
}
export interface HeadToHead {
  rows: Meeting[];
  summary: string;
  same: string;
}

export interface TeamForm {
  team: string;
  games: string;
  record: string;
  scored: number;
  allowed: number;
  margin: number;
  total: number;
}

export interface Outlook {
  season: number;
  home: number;
  away: number;
  total: number;
  win: { p: number; low: number; high: number };
  drivers: [string, string][];
  form: TeamForm[];
  version: string;
  seed: number;
  inputs: string;
}

/** One player's projection and past games, enough to check any line without asking the server again. */
export interface PlayerCard {
  id: string;
  name: string;
  team: string;
  status: string;
  play: number;
  /** Opportunity first: minutes, targets, shots. */
  opportunity: string;
  stats: PlayerStat[];
  games: PastGames;
}
export interface PlayerStat {
  stat: string;
  mean: number;
  low: number;
  high: number;
  /** [win chance, low, high] for "this many or more", from 1 up. Higher numbers are like the last one. */
  chances: [number, number, number][];
  /** What the player did in each past game. Null when the game says nothing about this stat. */
  values: (number | null)[];
  role: string[];
}
/** A player's past games, oldest first, kept as columns because every stat shares them. */
export interface PastGames {
  ts: Time[];
  season: number[];
  opp: string[];
  home: boolean[];
  /** What the player was given in each: minutes, targets and so on. */
  role: Record<string, (number | null)[]>;
}

/** Everything the simulation reads, so a later request can replay exactly the same games. */
export interface Replay {
  game: LegGame;
  context: NflContext | NbaContext;
  benchmarks: Benchmark[];
}

export interface GameInfo extends Omit<Game, "extra"> {
  title: string;
}

export interface GameResult {
  game: GameInfo;
  status: FeedStatus[];
  /** Why there is no forecast. Empty when there is one. */
  error: string;
  /** Markets read on each venue, the game's page there, and what was left out. */
  listed: Partial<Record<Venue, number>>;
  links: Partial<Record<Venue, string>>;
  unsupported: Partial<Record<Venue, Record<string, number>>>;
  weather: Weather | null;
  markets: MarketRow[];
  /** Addresses on the venues that the market rows point to. */
  pages: string[];
  picks: PickData[];
  dropped: string[];
  /** Singles worth combining. */
  pool: Leg[];
  uncertain: Doubt[];
  unlisted: Doubt[];
  roster: { id: string; name: string; team: string }[];
  names: Record<string, string>;
  outlook: Outlook | null;
  players: PlayerCard[];
  head: HeadToHead | null;
  bookLines: { line: string; prob: number }[];
  bookNotes: string[];
  replay: Replay | null;
}

/** What one pasted line turned into. Every outcome but 'ready' carries a reason. */
export interface ResolvedLine<G = GameInfo> {
  line: string;
  status: "ready" | "choose" | "skipped";
  games: G[];
  reason: string;
}

// -- the whole scan -----------------------------------------------------------------------------
export const ofGroup = (games: readonly GameResult[], group: Group): { game: GameResult; pick: PickData }[] =>
  games.flatMap((game) => game.picks.filter((p) => p.group === group).map((pick) => ({ game, pick }))).sort((a, b) => pickEdge(b.pick) - pickEdge(a.pick));

export interface Shown {
  singles: { game: GameResult; pick: PickData }[];
  leads: { game: GameResult; pick: PickData }[];
  far: { game: GameResult; pick: PickData }[];
  near: { game: GameResult; pick: PickData }[];
}

/** Every game's picks in one order: by the edge at the low end of the range. */
export function shown(games: readonly GameResult[]): Shown {
  // Leads that clear the price whoever plays come before those that hinge on a doubtful player.
  const leads = ofGroup(games, "lead").sort((a, b) => Number(hingesOn(a.pick).length > 0) - Number(hingesOn(b.pick).length > 0));
  return { singles: ofGroup(games, "single"), leads, far: ofGroup(games, "far"), near: ofGroup(games, "near").slice(0, 12) };
}

export type { Bet, Evaluation, FeedStatus, Game, Label, League, Listing, Prop, Settings, Venue };

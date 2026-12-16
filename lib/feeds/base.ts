/** Shapes shared by every feed. */
import type { Bet, League } from "../contracts";
import type { Fee, Quote, Ticks } from "../pricing";
import type { Team } from "../teams";
import type { Time } from "../time";

export type Venue = "kalshi" | "polymarket_us" | "polymarket_intl";
export const VENUES: Record<Venue, string> = { kalshi: "Kalshi", polymarket_us: "Polymarket US", polymarket_intl: "Polymarket International" };

/** One scheduled game, resolved and verified. */
export interface Game {
  league: League;
  game_id: string;
  home: Team;
  away: Team;
  start: Time;
  neutral: boolean;
  place: string;
  verified_by: string[];
  notes: string[];
  /** The fields of the schedule row that the app uses, under the schedule's own names. */
  extra: Record<string, string | number | boolean | null>;
}

export const gameTitle = (g: Pick<Game, "home" | "away">): string => `${g.away.nickname} at ${g.home.nickname}`;
export const gameKey = (g: Pick<Game, "league" | "game_id">): string => `${g.league}:${g.game_id}`;

/** One side of one market that can be bought on a venue. */
export interface Listing {
  venue: Venue;
  market_id: string;
  /** 'yes' or 'no' on Kalshi, 'long' or 'short' on Polymarket US, a token id elsewhere. */
  side: string;
  bet: Bet;
  /** The venue's own wording, so the user can recognise it. */
  title: string;
  /** What to press. */
  button: string;
  /** Where on the page it sits. */
  section: string;
  url: string;
  fees: Fee;
  ticks: Ticks;
  quote: Quote | null;
  player: string;
  team: string;
  rules: string;
}

export const whereToFind = (x: Pick<Listing, "venue" | "section" | "title" | "button">): string =>
  `${VENUES[x.venue]} › ${x.section} › ${x.title} › press ${x.button}`;

/** One line in the 'what loaded' table. */
export interface FeedStatus {
  name: string;
  ok: boolean;
  detail: string;
  url: string;
  fetched_at: Time | null;
  source_updated_at: Time | null;
  stale: boolean;
  used_for: string;
}

export const feedStatus = (name: string, ok: boolean, detail: string, rest: Partial<FeedStatus> = {}): FeedStatus =>
  ({ name, ok, detail, url: "", fetched_at: null, source_updated_at: null, stale: false, used_for: "", ...rest });

/** Everything one venue lists for one game. */
export interface VenueMarkets {
  venue: Venue;
  listings: Listing[];
  /** Reason -> number of markets left out for it. */
  unsupported: Record<string, number>;
  event_url: string;
  start: Time | null;
  /** Players whose markets are up but closed to trading. */
  paused: Set<string>;
}

export const tally = (counts: Record<string, number>, reason: string, n = 1): void => { counts[reason] = (counts[reason] ?? 0) + n; };

/** (player name, team code) -> canonical player id */
export type PlayerResolver = (name: string, team: string) => string;

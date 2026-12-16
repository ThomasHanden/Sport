/** Between the engine's objects and plain JSON. Prices travel as text, so no digit is lost on the way. */
import type { Bet } from "./contracts";
import { VENUES, type Listing, type Venue } from "./feeds/base";
import { bestAsk, dec, levels, makeQuote, type Quote, type Ticks } from "./pricing";
import type { Leg, LegGame, ListingData, ParlayData, PriceData, QuoteData, ViewData } from "./results";
import type { Parlay } from "./parlays";
import type { Price, View } from "./value";

export const packQuote = (q: Quote): QuoteData =>
  ({ asks: q.asks.map((a) => [a.price.toString(), a.qty.toString()]), bid: q.bid?.toString() ?? null, fetchedAt: q.fetchedAt, depthKnown: q.depthKnown, venueTime: q.venueTime });

export const openQuote = (q: QuoteData, ticks: Ticks | null): Quote =>
  makeQuote({ asks: levels(q.asks), bid: q.bid === null ? null : dec(q.bid), fetchedAt: q.fetchedAt, depthKnown: q.depthKnown, venueTime: q.venueTime, ticks });

export function packListing({ bet: _, quote, ...rest }: Listing): ListingData {
  return { ...rest, quote: quote && packQuote(quote) };
}

export const openListing = (x: ListingData, bet: Bet): Listing => ({ ...x, bet, quote: x.quote && openQuote(x.quote, x.ticks) });

export const packPrice = (x: Price): PriceData => ({ listing: packListing(x.listing), evaluation: x.evaluation, live: x.live });
export const openPrice = (x: PriceData, bet: Bet): Price => ({ ...x, listing: openListing(x.listing, bet) });

export function packView({ bet: _, ...rest }: View): ViewData {
  return rest;
}

/** The best prices on both sides of the book, as text. */
export const topOfBook = ({ quote }: Listing): { bid: string | null; ask: string | null } => ({ bid: quote?.bid?.toString() ?? null, ask: (quote && bestAsk(quote)?.toString()) ?? null });

/** What a parlay needs to know about the market behind one leg. */
export const legListing = (x: Listing): NonNullable<Leg["listing"]> => ({ venue: x.venue, market_id: x.market_id, side: x.side, url: x.url, ...topOfBook(x) });

export const packParlay = (p: Parlay): ParlayData => ({ ...p, listing: p.listing && packListing(p.listing) });

export const legGame = (g: { league: LegGame["league"]; game_id: string; start: number; home: { nickname: string }; away: { nickname: string } }): LegGame =>
  ({ league: g.league, game_id: g.game_id, title: `${g.away.nickname} at ${g.home.nickname}`, start: g.start });

export const isVenue = (x: unknown): x is Venue => typeof x === "string" && Object.hasOwn(VENUES, x);

/** Kalshi public market data. No account, no key, GET only. */
import { mapLimit } from "../async";
import { prop as makeProp, terms as makeTerms, thresholdFromStrike, thresholdFromText, type Kind, type Terms } from "../contracts";
import { capitalize } from "../format";
import { FetchError, jsonBody, type Fetched, type Source } from "../http";
import { CENT_TICKS, Decimal, dec, levels, makeQuote, makeTicks, mirrored, oneMinus, type Fee, type Quote, type Ticks } from "../pricing";
import type { Settings } from "../settings";
import { byNickname, sameTeam, type Team } from "../teams";
import { HOUR, iso, MINUTE, now, parseIso, type Time } from "../time";
import { tally, type Game, type Listing, type PlayerResolver, type VenueMarkets } from "./base";

// The exchange's own JSON. Every field used is checked where it is read.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export const BASE = "https://external-api.kalshi.com/trade-api/v2";
const MILESTONE = { NFL: "football_game", NBA: "basketball_game" };

/** Series -> what it is about. A 'PROT' suffix means the player-protected version, with different settlement. */
export const SERIES: Record<string, readonly [Kind, string]> = {
  KXNFLGAME: ["winner", ""], KXNFLSPREAD: ["margin", ""], KXNFLTOTAL: ["total", ""], KXNFLTOTALPRECISE: ["total", ""], KXNFLTEAMTOTAL: ["team_total", ""],
  KXNFLRECYDS: ["player", "receiving_yards"], KXNFLREC: ["player", "receptions"], KXNFLRSHYDS: ["player", "rushing_yards"], KXNFLPASSYDS: ["player", "passing_yards"],
  KXNFLPASSTDS: ["player", "passing_tds"], KXNFLTD: ["player", "touchdowns"], KXNFLPASSATT: ["player", "pass_attempts"], KXNFLPASSCOMP: ["player", "completions"],
  KXNFLRSHATT: ["player", "rush_attempts"], KXNFLPASSINT: ["player", "interceptions"], KXNFLRRYDS: ["player", "scrimmage_yards"],
  KXNBAGAME: ["winner", ""], KXNBASPREAD: ["margin", ""], KXNBATOTAL: ["total", ""], KXNBATOTALPRECISE: ["total", ""], KXNBATEAMTOTAL: ["team_total", ""],
  KXNBAPTS: ["player", "points"], KXNBAREB: ["player", "rebounds"], KXNBAAST: ["player", "assists"], KXNBA3PT: ["player", "threes"], KXNBAPRA: ["player", "pra"],
  KXNBA2D: ["player", "double_double"], KXNBA3D: ["player", "triple_double"],
};

export function splitSeries(series: string): { known: readonly [Kind, string] | null; protectedSeries: boolean } {
  if (Object.hasOwn(SERIES, series)) return { known: SERIES[series], protectedSeries: false };
  const plain = series.replace(/PROT$/, "");
  return plain !== series && Object.hasOwn(SERIES, plain) ? { known: SERIES[plain], protectedSeries: true } : { known: null, protectedSeries: false };
}

export const eventUrl = (ticker: string): string => `https://kalshi.com/markets/${ticker.split("-")[0].toLowerCase()}/game/${ticker.toLowerCase()}`;

export const feeModel = (settings: Pick<Settings, "kalshi_member">): Fee => ({ kind: "kalshi", multiplier: "1", precision: settings.kalshi_member === "broker" ? "0.01" : "0.0001" });

// -- finding the game ---------------------------------------------------------------------------
export interface VenueGame {
  home: Team;
  away: Team;
  start: Time;
  row: Json;
}

/** Games Kalshi lists between two times, with teams and start times. */
export async function listGames(client: Source, league: "NFL" | "NBA", start: Time, end: Time): Promise<VenueGame[]> {
  const rows: Json[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 40; i++) {
    const page: Json = jsonBody(await client.getJson(`${BASE}/milestones`, { params: { limit: 200, type: MILESTONE[league], cursor, minimum_start_date: iso(start) }, maxAge: 600 }));
    const found: Json[] = page.milestones ?? [];
    rows.push(...found.filter((r) => r.details?.league === league));
    cursor = page.cursor || null;
    if (!cursor || !found.length) break;
  }
  return rows.flatMap((row) => {
    const [away, home] = splitOnce(row.title, " at ").map((t) => byNickname(league, t)), when = parseIso(row.start_date);
    return home && away && when !== null && when <= end ? [{ home, away, start: when, row }] : [];
  });
}

/** 'a, b' from 'a<mark>b'. The second part is empty if the mark isn't there. */
export function splitOnce(text: string | null | undefined, mark: string): [string, string] {
  const at = (text ?? "").indexOf(mark);
  return at < 0 ? [text ?? "", ""] : [text!.slice(0, at), text!.slice(at + mark.length)];
}

export async function findGame(client: Source, game: Game): Promise<Json | null> {
  const day = 36 * HOUR;
  const hit = (await listGames(client, game.league, game.start - day, game.start + day))
    .find((x) => sameTeam(x.home, game.home) && sameTeam(x.away, game.away) && Math.abs(x.start - game.start) <= day);
  return hit?.row ?? null;
}

// -- markets ------------------------------------------------------------------------------------
export const priceGrid = (market: Json): Ticks =>
  market.price_ranges?.length ? makeTicks(market.price_ranges.map((r: Json) => [r.start, r.end, r.step] as const)) : CENT_TICKS;

/** Top-of-book prices carried on the market itself. */
export function summaryQuote(market: Json, side: "yes" | "no", when: Time, ticks: Ticks): Quote {
  const other = side === "yes" ? "no" : "yes", bid = market[`${side}_bid_dollars`] || "0";
  // YES is bought from whoever is bidding for NO, so the NO ask size is the YES bid size.
  const size = side === "yes" ? market.yes_ask_size_fp : market.yes_bid_size_fp;
  const hasBid = Number(bid) > 0 && Number(bid) < 1 && Number(market[`${other}_ask_dollars`] || 0) < 1;
  return makeQuote({ asks: levels([[market[`${side}_ask_dollars`] || "0", size || "0"]]), fetchedAt: when, bid: hasBid ? dec(bid) : null, depthKnown: false, ticks });
}

const OPEN = ["active"];
export const SETTLED = ["finalized", "settled", "determined"];
const teamOf = (strike: Json, ids: Map<string, string>) => ids.get(strike.football_team || strike.basketball_team || "") ?? "";
const playerOf = (m: Json) => splitOnce(m.yes_sub_title || m.title, ":")[0].trim();

/** Turn one Kalshi event into listings. Markets whose words and strike fields disagree are dropped. */
export function parseEvent(event: Json, game: Game, teamIds: Map<string, string>, resolve: PlayerResolver, settings: Pick<Settings, "kalshi_member">, fetchedAt: Time,
  statuses: readonly string[] = OPEN): { listings: Listing[]; skipped: Record<string, number> } {
  const listings: Listing[] = [], skipped: Record<string, number> = {};
  const { known, protectedSeries } = splitSeries(event.series_ticker || event.event_ticker.split("-")[0]);
  if (!known) return { listings, skipped };
  const [kind, stat] = known, section = splitOnce(event.title, ":")[1].trim() || "Game winner", fees = feeModel(settings), url = eventUrl(event.event_ticker);
  for (const m of event.markets ?? []) {
    if (!statuses.includes(m.status)) { tally(skipped, "Not open for trading"); continue; }
    const strike = m.custom_strike ?? {}, team = teamOf(strike, teamIds), rules = [m.rules_primary, m.rules_secondary].filter(Boolean).join("\n\n");
    let k: number | null = 1, yesIsYes = true, player = "", subject = "", terms: Terms = makeTerms();
    if (kind !== "winner" && stat !== "double_double" && stat !== "triple_double") {
      k = thresholdFromStrike(m.strike_type, m.floor_strike);
      const words = thresholdFromText(m.rules_primary || m.title);
      if (k === null || words?.[0] !== "ge" || words[1] !== k) { tally(skipped, "Line in the rules text does not match the strike"); continue; }
    }
    if ((kind === "winner" || kind === "margin" || kind === "team_total") && !team) { tally(skipped, "Team not recognised"); continue; }
    if (kind === "player") {
      player = playerOf(m);
      if (!strike.football_player && !strike.basketball_player) { tally(skipped, "No named player"); continue; }
      if (player.toUpperCase().endsWith("D/ST")) { tally(skipped, "Team defense touchdown"); continue; }
      subject = resolve(player, team);
      const guarded = protectedSeries || rules.toLowerCase().includes("designated as protected");
      terms = makeTerms({ absent: guarded ? "protected" : "fair_price", td_scope: stat === "touchdowns" ? "all" : "n/a" });
    } else if (kind === "winner") {
      yesIsYes = team === game.home.code;
      terms = makeTerms({ tie: game.league === "NFL" ? "half" : "n/a" });
    } else if (kind === "margin") {
      // "Away wins by k or more" is home margin <= -k, the opposite of home margin >= 1-k.
      if (team !== game.home.code) { k = 1 - k; yesIsYes = false; }
    } else if (kind === "team_total") {
      subject = team;
    }
    const prop = makeProp(game.league, game.game_id, kind, k, subject, stat), ticks = priceGrid(m);
    for (const side of ["yes", "no"] as const) {
      const grid = side === "yes" ? ticks : mirrored(ticks);
      listings.push({
        venue: "kalshi", market_id: m.ticker, side, bet: { prop, yes: (side === "yes") === yesIsYes, terms }, title: m.title.replace(/\?+$/, ""), button: capitalize(side),
        section, url, fees, ticks: grid, quote: summaryQuote(m, side, fetchedAt, grid), player, team, rules,
      });
    }
  }
  return { listings, skipped };
}

/** Players whose markets are up but closed to trading, as happens when news breaks. */
export function pausedPlayers(event: Json, teamIds: Map<string, string>, resolve: PlayerResolver): string[] {
  return (event.markets ?? []).flatMap((m: Json) => {
    const strike = m.custom_strike ?? {};
    return m.status === "inactive" && (strike.football_player || strike.basketball_player) ? [resolve(playerOf(m), teamOf(strike, teamIds))] : [];
  });
}

/** All supported markets for a game, or null if Kalshi does not list it. */
export async function fetchGame(client: Source, game: Game, resolve: PlayerResolver, settings: Settings): Promise<VenueMarkets | null> {
  const row = await findGame(client, game);
  if (!row) return null;
  const d = row.details, teamIds = new Map<string, string>([[d.home_team_id, game.home.code], [d.away_team_id, game.away.code]]);
  const tickers: string[] = [...new Set<string>([...(row.related_event_tickers ?? []), ...(row.primary_event_tickers ?? [])])].sort();
  const main = d.main_game_event_ticker || tickers.find((t) => t.includes("GAME-"));
  const out: VenueMarkets = { venue: "kalshi", listings: [], unsupported: {}, event_url: main ? eventUrl(main) : "", start: parseIso(row.start_date), paused: new Set() };
  const wanted = tickers.filter((t) => splitSeries(t.split("-")[0]).known), other = tickers.length - wanted.length;
  if (other) out.unsupported["Market groups this app does not model (halves, quarters, first scorer and so on)"] = other;
  const groups = await mapLimit(wanted, 6, async (ticker): Promise<Fetched | null> => {
    try { return await client.getJson(`${BASE}/events/${ticker}`, { params: { with_nested_markets: "true" } }); } catch (err) {
      if (err instanceof FetchError) return null;
      throw err;
    }
  });
  for (const got of groups) {
    if (!got) continue;
    const body: Json = jsonBody(got), event = body.event ?? {};
    event.markets ??= body.markets ?? [];
    const { listings, skipped } = parseEvent(event, game, teamIds, resolve, settings, got.fetchedAt);
    out.listings.push(...listings);
    for (const id of pausedPlayers(event, teamIds, resolve)) out.paused.add(id);
    for (const [reason, n] of Object.entries(skipped)) tally(out.unsupported, reason, n);
  }
  const failed = groups.filter((g) => g === null).length;
  if (failed) {
    if (failed === wanted.length) throw new FetchError(BASE, `None of the ${failed} market groups loaded`);
    out.unsupported["Market groups that failed to load"] = failed;
  }
  return out;
}

// -- order books --------------------------------------------------------------------------------
/** Kalshi shows bids only. Buying YES means taking the best NO bid at one minus its price. */
export function bookQuote(book: Json, side: string, when: Time, ticks: Ticks | null): Quote {
  const read = (rows: [string, string][] | undefined) => (rows ?? []).map(([p, q]) => [dec(p), dec(q)] as const);
  const yes = read(book.yes_dollars), no = read(book.no_dollars), [mine, theirs] = side === "yes" ? [yes, no] : [no, yes];
  const live = mine.filter(([, q]) => q.gt(0)).map(([p]) => p);
  return makeQuote({ asks: levels(theirs.map(([p, q]) => [oneMinus(p), q] as const)), fetchedAt: when, bid: live.length ? Decimal.max(...live) : null, ticks });
}

/** Replace quotes with live full books, 100 markets to a request. */
export async function refresh(client: Source, listings: readonly Listing[]): Promise<void> {
  const todo = [...new Set(listings.map((x) => x.market_id))].sort(), chunks: string[][] = [];
  for (let i = 0; i < todo.length; i += 100) chunks.push(todo.slice(i, i + 100));
  const books = new Map<string, { book: Json; at: Time }>();
  // Tickers must be repeated parameters; a comma list returns nothing.
  for (const got of await mapLimit(chunks, 4, (tickers) => client.getJson(`${BASE}/markets/orderbooks`, { params: { tickers } }))) {
    for (const item of jsonBody(got).orderbooks ?? []) books.set(item.ticker, { book: item.orderbook_fp ?? {}, at: got.fetchedAt });
  }
  for (const x of listings) {
    const got = books.get(x.market_id);
    if (got) x.quote = bookQuote(got.book, x.side, got.at, x.ticks);
  }
}

/** What YES paid on a settled market, or null if it has not settled. */
export function yesPaid(m: Json): number | null {
  if (!SETTLED.includes(m.status)) return null;
  if (m.result === "yes") return 1;
  if (m.result === "no") return 0;
  const value = m.settlement_value_dollars;
  return value === null || value === undefined || value === "" ? null : Number(value);
}

export async function settlement(client: Source, ticker: string): Promise<number | null> {
  return yesPaid(jsonBody(await client.getJson(`${BASE}/markets/${ticker}`)).market ?? {});
}

// -- combos already listed with a live offer ----------------------------------------------------
export interface ComboSearch {
  markets: Json[];
  seen: number;
  /** How many of those had two or three legs. */
  small: number;
  complete: boolean;
  errors: number;
}

/** Recent public combos of two or three legs that `keep` accepts. Kalshi only publishes combos someone has already built. */
export async function comboListings(client: Source, minutes: number, maxPages: number, keep: (legs: Json[]) => boolean, until: Time = now()): Promise<ComboSearch> {
  const workers = 6, span = (minutes * MINUTE) / workers, perWorker = Math.max(1, Math.floor(maxPages / workers));
  const parts = await mapLimit(Array.from({ length: workers }, (_, i) => i), workers, async (i) => {
    const hi = until - span * i, lo = until - span * (i + 1), rows: Json[] = [];
    let cursor: string | null = null, small = 0, seen = 0;
    const part = (how: { done?: boolean; failed?: boolean } = {}) => ({ rows, small, seen, done: false, failed: false, ...how });
    try {
      for (let pages = 1; pages <= perWorker; pages++) {
        const page: Json = jsonBody(await client.getJson(`${BASE}/markets`, {
          params: { mve_filter: "only", status: "open", limit: 1000, cursor, min_created_ts: Math.trunc(lo / 1000), max_created_ts: Math.trunc(hi / 1000) },
        }));
        const found: Json[] = page.markets ?? [];
        const few = found.filter((m) => [2, 3].includes(m.mve_selected_legs?.length));
        small += few.length;
        seen += found.length;
        rows.push(...few.filter((m) => keep(m.mve_selected_legs)));
        cursor = page.cursor || null;
        if (!cursor || !found.length) return part({ done: true });
      }
      return part();
    } catch (err) {
      if (err instanceof FetchError) return part({ failed: true });                // the pages read before it still count
      throw err;
    }
  });
  const total = (count: (p: (typeof parts)[number]) => number) => parts.reduce((n, p) => n + count(p), 0);
  return { markets: parts.flatMap((p) => p.rows), seen: total((p) => p.seen), small: total((p) => p.small), complete: parts.every((p) => p.done), errors: parts.filter((p) => p.failed).length };
}

// -- past prices --------------------------------------------------------------------------------
/** Best YES bid and ask on settled markets, as they stood some hours before the game. Sizes are not published. */
export async function hourlyQuotes(client: Source, tickers: Iterable<string>, start: Time, hours: readonly number[]): Promise<Map<string, Map<number, [number, number]>>> {
  const todo = [...new Set(tickers)].sort(), back = [...hours].sort((a, b) => a - b), t0 = Math.trunc(start / 1000), out = new Map<string, Map<number, [number, number]>>();
  for (let i = 0; i < todo.length; i += 100) {
    const body: Json = jsonBody(await client.getJson(`${BASE}/markets/candlesticks`, {
      params: { market_tickers: todo.slice(i, i + 100).join(","), start_ts: t0 - 3600 * (back[back.length - 1] + 3), end_ts: t0, period_interval: 60 },
      weight: 5,                                        // Kalshi charges a candle batch five times a normal read
    }));
    for (const item of body.markets ?? []) {
      const candles: Json[] = [...(item.candlesticks ?? [])].sort((a, b) => a.end_period_ts - b.end_period_ts);
      for (const h of back) {
        const last = candles.filter((c) => c.end_period_ts <= t0 - 3600 * h).at(-1);
        if (!last?.yes_bid || !last.yes_ask) continue;
        const mine = out.get(item.market_ticker) ?? new Map<number, [number, number]>();
        mine.set(h, [Number(last.yes_bid.close_dollars), Number(last.yes_ask.close_dollars)]);
        out.set(item.market_ticker, mine);
      }
    }
  }
  return out;
}

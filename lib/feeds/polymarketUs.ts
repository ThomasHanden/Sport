/** Polymarket US public market data. No account, no key, GET only. */
import { mapLimit } from "../async";
import { prop as makeProp, terms as makeTerms, thresholdFromText, type Kind, type League, type Terms } from "../contracts";
import { FetchError, jsonBody, type Source } from "../http";
import { Decimal, dec, levels, makeQuote, oneMinus, uniformTicks, type Fee, type Quote, type Ticks } from "../pricing";
import type { Settings } from "../settings";
import { byNickname, sameTeam, type Team } from "../teams";
import { HOUR, parseIso, type Time } from "../time";
import { tally, type Game, type Listing, type PlayerResolver, type VenueMarkets } from "./base";
import { splitOnce } from "./kalshi";

// The exchange's own JSON. Every field used is checked where it is read.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export const BASE = "https://gateway.polymarket.us";

export const TYPES: Record<string, readonly [Kind, string]> = {
  football_team_full_game_winner: ["winner", ""], football_team_full_game_spread: ["margin", ""], football_team_full_game_total: ["total", ""],
  football_team_points_full_game_total: ["team_total", ""], football_player_receiving_yards: ["player", "receiving_yards"],
  football_player_receptions: ["player", "receptions"], football_player_rushing_yards: ["player", "rushing_yards"], football_player_passing_yards: ["player", "passing_yards"],
  football_player_passing_touchdowns: ["player", "passing_tds"], football_player_touchdowns: ["player", "touchdowns"],
  football_player_passing_attempts: ["player", "pass_attempts"], football_player_passing_completions: ["player", "completions"],
  football_player_rushing_attempts: ["player", "rush_attempts"], football_player_interceptions_thrown: ["player", "interceptions"],
  football_player_scrimmage_yards: ["player", "scrimmage_yards"],
  basketball_team_full_game_winner: ["winner", ""], basketball_team_full_game_spread: ["margin", ""], basketball_team_full_game_total: ["total", ""],
  basketball_team_points_full_game_total: ["team_total", ""], basketball_player_points: ["player", "points"], basketball_player_rebounds: ["player", "rebounds"],
  basketball_player_assists: ["player", "assists"], basketball_player_threes: ["player", "threes"], basketball_player_points_rebounds_assists: ["player", "pra"],
  basketball_player_double_double: ["player", "double_double"], basketball_player_triple_double: ["player", "triple_double"],
};
const SECTIONS: Partial<Record<Kind, string>> = { winner: "Moneyline", margin: "Spread", total: "Total", team_total: "Team total" };
const COVERS = /covers? (?:a |the )?([+-]?\d+(?:\.\d+)?)[- ]point spread/i;
const UNMODELLED = "Markets this app does not model (halves, quarters, first scorer and so on)";

export const eventUrl = (slug: string): string => "https://polymarket.us/event/" + slug;
export const feeModel = (settings: Pick<Settings, "polymarket_us_theta">): Fee => ({ kind: "polymarket_us", theta: String(settings.polymarket_us_theta) });

export async function listGames(client: Source, league: League): Promise<{ home: Team; away: Team; start: Time; slug: string }[]> {
  const body: Json = jsonBody(await client.getJson(`${BASE}/v2/leagues/${league.toLowerCase()}/events`, { params: { limit: 100 }, maxAge: 600 }));
  return (body.events ?? []).flatMap((ev: Json) => {
    // Polymarket titles games 'AWAY Nick vs. HOME Nick'.
    const [away, home] = splitOnce(ev.title, " vs. ").map((t) => byNickname(league, t)), when = parseIso(ev.startTime || ev.startDate);
    return home && away && when !== null ? [{ home, away, start: when, slug: ev.slug }] : [];
  });
}

export async function findGame(client: Source, game: Game): Promise<string | null> {
  const hit = (await listGames(client, game.league)).find((x) => Math.abs(x.start - game.start) < 36 * HOUR &&
    ((sameTeam(x.home, game.home) && sameTeam(x.away, game.away)) || (sameTeam(x.home, game.away) && sameTeam(x.away, game.home))));
  return hit?.slug ?? null;
}

/**
 * Prices carried on the event.
 *
 * `quote.value` is what each side costs to buy. The sibling `price` field is NOT a per-side price: it is the long side's
 * bid on one row and the long side's ask on the other, so it is never used.
 */
export function summaryQuote(market: Json, longSide: boolean, when: Time, ticks: Ticks): Quote {
  let mine: Decimal | null = null, other: Decimal | null = null;
  for (const side of market.marketSides ?? []) {
    const value = side.quote?.value;
    if (value === null || value === undefined) continue;
    if (!!side.long === longSide) mine = dec(value);
    else other = dec(value);
  }
  return makeQuote({ asks: mine ? levels([[mine, 1]]) : [], fetchedAt: when, bid: other?.gt(0) && other.lt(1) ? oneMinus(other) : null, depthKnown: false, ticks });
}

/** Confirm the written rules say what we assume before trusting a listing. */
export function termsMatch(text: string, t: Terms, kind: Kind): boolean {
  const low = text.toLowerCase();
  if (!low.includes("overtime is included") && low.includes("overtime")) return false;
  if (t.tie === "half" && !["0.50", "50-50", "50 cents"].some((x) => low.includes(x))) return false;
  return kind !== "player" || low.includes("fair market price");
}

export function parseEvent(event: Json, game: Game, resolve: PlayerResolver, settings: Pick<Settings, "polymarket_us_theta">, fetchedAt: Time): { listings: Listing[]; skipped: Record<string, number> } {
  const listings: Listing[] = [], skipped: Record<string, number> = {}, url = eventUrl(event.slug), fees = feeModel(settings), codes = new Map<unknown, string>();
  for (const m of event.markets ?? []) {
    for (const s of m.marketSides ?? []) {
      const found = byNickname(game.league, s.team?.name);
      if (found && s.teamId) codes.set(s.teamId, found.code);
    }
  }
  for (const m of event.markets ?? []) {
    const known = Object.hasOwn(TYPES, m.sportsMarketType ?? "") ? TYPES[m.sportsMarketType] : null;
    if (!known) { tally(skipped, UNMODELLED); continue; }
    if (m.closed || !(m.active ?? true)) { tally(skipped, "Not open for trading"); continue; }
    const [kind, stat] = known, text: string = m.description ?? "", sides: Json[] = m.marketSides ?? [], longRow = sides.find((s) => s.long), shortRow = sides.find((s) => !s.long);
    if (!longRow) continue;
    const meta = m.metadata ?? {}, team = codes.get(meta.teamId || longRow.teamId) ?? "", line = m.line ?? null;
    let k = 1, longIsYes = true, player = "", subject = "", bad = "", terms = makeTerms();
    if (kind === "winner") {
      longIsYes = team === game.home.code;
      terms = makeTerms({ tie: game.league === "NFL" ? "half" : "n/a" });
      if (!team) bad = "Team not recognised";
    } else if (kind === "margin") {
      // The market title describes the short side, so the rules text decides.
      const covers = COVERS.exec(text), said = covers ? Number(covers[1]) : null;
      if (said === null || line === null || said !== Number(line) || Number.isInteger(said)) bad = "Line in the rules text does not match the listing";
      else if (!team) bad = "Team not recognised";
      else {
        const need = 0.5 - said;                          // the team's margin must be at least this
        if (team === game.home.code) k = need;
        else { k = 1 - need; longIsYes = false; }
      }
    } else if (stat === "double_double" || stat === "triple_double") {
      terms = makeTerms({ absent: "fair_price" });
    } else {
      const words = thresholdFromText(text);
      if (words?.[0] !== "ge") bad = "Could not read the line from the rules text";
      else {
        k = words[1];
        if (line !== null && (Number.isInteger(Number(line)) ? Number(line) : Math.trunc(Number(line) + 0.5)) !== k) bad = "Line in the rules text does not match the listing";
      }
      if (kind === "player") terms = makeTerms({ absent: "fair_price", td_scope: stat === "touchdowns" ? "all" : "n/a" });
    }
    if (kind === "team_total") {
      subject = team;
      if (!team) bad ||= "Team not recognised";
    }
    if (kind === "player") {
      player = meta.playerName ?? "";
      if (player) subject = resolve(player, team);
      else bad ||= "No named player";
    }
    if (!termsMatch(text, terms, kind)) bad ||= "Settlement rules did not read as expected";
    if (bad) { tally(skipped, bad); continue; }
    const prop = makeProp(game.league, game.game_id, kind, k, subject, stat), ticks = uniformTicks(m.orderPriceMinTickSize || "0.01");
    const section = SECTIONS[kind] ?? `Player props › ${meta.statLabel || stat.replace(/_/g, " ")}`;
    for (const [row, side] of [[longRow, "long"], [shortRow, "short"]] as const) {
      if (!row) continue;
      const isLong = side === "long", label = row.description || side;
      listings.push({
        venue: "polymarket_us", market_id: m.slug, side, bet: { prop, yes: isLong === longIsYes, terms }, title: kind === "margin" ? "Point spread" : m.title || m.question || m.slug,
        button: kind === "margin" ? `${row.team?.name ?? ""} ${label}`.trim() : label, section, url, fees, ticks, quote: summaryQuote(m, isLong, fetchedAt, ticks), player, team, rules: text,
      });
    }
  }
  return { listings, skipped };
}

export async function fetchGame(client: Source, game: Game, resolve: PlayerResolver, settings: Settings): Promise<VenueMarkets | null> {
  const slug = await findGame(client, game);
  if (!slug) return null;
  const got = await client.getJson(`${BASE}/v1/events/slug/${slug}`), body: Json = jsonBody(got), event = body.event || body;
  const { listings, skipped } = parseEvent(event, game, resolve, settings, got.fetchedAt);
  return { venue: "polymarket_us", listings, unsupported: skipped, event_url: eventUrl(slug), start: parseIso(event.startTime || event.startDate), paused: new Set() };
}

/** Buying long takes offers. Buying short takes bids, paying one minus the bid. */
export function bookQuote(data: Json, longSide: boolean, when: Time, ticks: Ticks | null): Quote {
  const read = (rows: Json[] | undefined) => (rows ?? []).map((x) => [dec(x.px.value), dec(x.qty)] as const);
  const live = (rows: ReturnType<typeof read>) => rows.filter(([, q]) => q.gt(0)).map(([p]) => p), bids = read(data.bids), offers = read(data.offers), low = live(offers), high = live(bids);
  return makeQuote({
    asks: longSide ? levels(offers) : levels(bids.map(([p, q]) => [oneMinus(p), q] as const)), fetchedAt: when, venueTime: parseIso(data.transactTime), ticks,
    bid: longSide ? (high.length ? Decimal.max(...high) : null) : low.length ? oneMinus(Decimal.min(...low)) : null,
  });
}

/** Replace quotes with live full books, one request per market. */
export async function refresh(client: Source, listings: readonly Listing[]): Promise<void> {
  const slugs = [...new Set(listings.map((x) => x.market_id))].sort();
  await mapLimit(slugs, 10, async (slug) => {
    try {
      const got = await client.getJson(`${BASE}/v1/markets/${slug}/book`), data: Json = jsonBody(got).marketData ?? {};
      for (const x of listings) {
        if (x.market_id !== slug) continue;
        x.quote = bookQuote(data, x.side === "long", got.fetchedAt, x.ticks);
        if (data.state && !String(data.state).toUpperCase().includes("OPEN")) x.quote.asks = [];
      }
    } catch (err) {
      if (!(err instanceof FetchError)) throw err;        // this market keeps its earlier quote
    }
  });
}

/** What the long side paid, or null if not settled. */
export async function settlement(client: Source, slug: string): Promise<number | null> {
  try {
    const body: Json = jsonBody(await client.getJson(`${BASE}/v1/markets/${slug}/settlement`)), value = body.settlement !== null && typeof body.settlement === "object" ? body.settlement.value : body.settlement;
    return value === null || value === undefined || value === "" ? null : Number(value);
  } catch (err) {
    if (err instanceof FetchError && (err.status === 400 || err.status === 404)) return null;
    throw err;
  }
}

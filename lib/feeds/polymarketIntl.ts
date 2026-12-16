/**
 * Polymarket International public market data (optional venue). GET only.
 *
 * Its contracts settle differently from Kalshi and Polymarket US: a player who never plays settles No, and a cancelled
 * game pays 50/50. Those listings therefore never share an equivalence key.
 */
import { mapLimit } from "../async";
import { prop as makeProp, terms as makeTerms, thresholdFromText, type Kind } from "../contracts";
import { round } from "../format";
import { FetchError, jsonBody, type Source } from "../http";
import { Decimal, dec, levels, makeQuote, uniformTicks, type Fee } from "../pricing";
import { byNickname, sameTeam } from "../teams";
import { HOUR, parseIso } from "../time";
import { tally, type Game, type Listing, type PlayerResolver, type VenueMarkets } from "./base";
import { splitOnce } from "./kalshi";

// The exchange's own JSON. Every field used is checked where it is read.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const GAMMA = "https://gamma-api.polymarket.com", CLOB = "https://clob.polymarket.com";
const TYPES: Record<string, readonly [Kind, string]> = {
  moneyline: ["winner", ""], spreads: ["margin", ""], totals: ["total", ""], team_totals: ["team_total", ""], receiving_yards: ["player", "receiving_yards"],
  receptions: ["player", "receptions"], rushing_yards: ["player", "rushing_yards"], passing_yards: ["player", "passing_yards"], passing_touchdowns: ["player", "passing_tds"],
  anytime_touchdowns: ["player", "touchdowns"], two_plus_touchdowns: ["player", "touchdowns"], points: ["player", "points"], rebounds: ["player", "rebounds"],
  assists: ["player", "assists"], threes: ["player", "threes"],
};
const SECTIONS: Partial<Record<Kind, string>> = { winner: "Moneyline", margin: "Spreads", total: "Totals", team_total: "Team totals" };
const UNMODELLED = "Markets this app does not model (halves, quarters, first scorer and so on)", MISMATCH = "Line in the rules text does not match the listing";

export const eventUrl = (slug: string): string => "https://polymarket.com/event/" + slug;

export async function findGame(client: Source, game: Game): Promise<string | null> {
  const day = new Date(game.start), year = day.getUTCMonth() >= 6 ? day.getUTCFullYear() : day.getUTCFullYear() - 1;
  for (let offset = 0; offset < 1000; offset += 100) {
    const rows: Json[] = jsonBody(await client.getJson(`${GAMMA}/events`, {
      params: { series_slug: `${game.league.toLowerCase()}-${year}`, closed: "false", limit: 100, offset }, maxAge: 600,
    }));
    for (const ev of rows) {
      const [a, b] = splitOnce(ev.title, " vs. ").map((t) => byNickname(game.league, t)), when = parseIso(ev.startTime);
      if (when === null || Math.abs(when - game.start) >= 36 * HOUR) continue;
      if ((sameTeam(a, game.away) && sameTeam(b, game.home)) || (sameTeam(a, game.home) && sameTeam(b, game.away))) return ev.slug;
    }
    if (rows.length < 100) break;
  }
  return null;
}

export function parseEvent(event: Json, game: Game, resolve: PlayerResolver, fetchedAt: number): { listings: Listing[]; skipped: Record<string, number> } {
  const listings: Listing[] = [], skipped: Record<string, number> = {}, skip = (reason: string) => tally(skipped, reason);
  for (const m of event.markets ?? []) {
    const known = Object.hasOwn(TYPES, m.sportsMarketType ?? "") ? TYPES[m.sportsMarketType] : null;
    if (!known) { skip(UNMODELLED); continue; }
    if (m.closed || !m.active || !(m.acceptingOrders ?? true)) { skip("Not open for trading"); continue; }
    const [kind, stat] = known, text: string = m.description ?? "", line = m.line === null || m.line === undefined ? null : Number(m.line), words = thresholdFromText(text);
    let outcomes: string[], tokens: string[];
    try { [outcomes, tokens] = [JSON.parse(m.outcomes), JSON.parse(m.clobTokenIds)]; } catch { skip("Outcome list could not be read"); continue; }
    if (outcomes?.length !== 2 || tokens?.length !== 2) { skip("Outcome list could not be read"); continue; }
    const found = byNickname(game.league, outcomes[0]);
    let k = 1, firstIsYes = true, subject = "", player = "", team = "", terms = makeTerms({ cancelled: "half" });
    if (kind === "winner") {
      if (!found) { skip("Team not recognised"); continue; }
      firstIsYes = sameTeam(found, game.home);
      terms = makeTerms({ cancelled: "half", tie: game.league === "NFL" ? "half" : "n/a" });
    } else if (kind === "margin") {
      const need = words?.[0] === "ge" ? words[1] : null;
      if (!found || line === null || need === null || line !== 0.5 - need) { skip(MISMATCH); continue; }
      if (sameTeam(found, game.home)) k = need;
      else { k = 1 - need; firstIsYes = false; }
    } else {
      if (words?.[0] !== "ge") { skip("Could not read the line from the rules text"); continue; }
      k = words[1];
      if (line !== null && Math.trunc(line + 0.5) !== k) { skip(MISMATCH); continue; }
      if (kind === "team_total") {
        const side = byNickname(game.league, (m.question ?? "").split(" Team Total")[0]);
        if (!side) { skip("Team not recognised"); continue; }
        subject = team = side.code;
      }
      if (kind === "player") {
        player = splitOnce(m.question, ":")[0].trim();
        subject = resolve(player, "");
        terms = makeTerms({ cancelled: "half", absent: "loses", td_scope: stat === "touchdowns" ? "offense" : "n/a" });
        const low = text.toLowerCase();
        if (!low.includes('resolve to "no"') && !low.includes('resolve to "under"')) { skip("Settlement rules did not read as expected"); continue; }
      }
    }
    const prop = makeProp(game.league, game.game_id, kind, k, subject, stat), ticks = uniformTicks(m.orderPriceMinTickSize || "0.01");
    const fees: Fee = { kind: "polymarket_intl", rate: String(m.feeSchedule?.rate ?? "0.05") }, bid: number | null = m.bestBid ?? null, ask: number | null = m.bestAsk ?? null;
    for (const i of [0, 1]) {
      const price = i === 0 ? ask : bid === null ? null : 1 - bid, back = i === 0 ? bid : ask === null ? null : 1 - ask;
      listings.push({
        venue: "polymarket_intl", market_id: m.slug, side: tokens[i], bet: { prop, yes: (i === 0) === firstIsYes, terms }, title: m.question || m.slug, button: outcomes[i],
        section: SECTIONS[kind] ?? "Player props", url: eventUrl(event.slug), fees, ticks, player, team, rules: text,
        quote: makeQuote({ asks: price ? levels([[round(price, 4), 1]]) : [], fetchedAt, bid: back ? dec(round(back, 4)) : null, depthKnown: false, ticks }),
      });
    }
  }
  return { listings, skipped };
}

export async function fetchGame(client: Source, game: Game, resolve: PlayerResolver): Promise<VenueMarkets | null> {
  const slug = await findGame(client, game);
  if (!slug) return null;
  const out: VenueMarkets = { venue: "polymarket_intl", listings: [], unsupported: {}, event_url: eventUrl(slug), start: null, paused: new Set() };
  for (const name of [slug, slug + "-player-props"]) {
    const got = await client.getJson(`${GAMMA}/events`, { params: { slug: name } });
    for (const event of jsonBody<Json[]>(got)) {
      const { listings, skipped } = parseEvent(event, game, resolve, got.fetchedAt);
      out.listings.push(...listings);
      out.start ??= parseIso(event.startTime);
      for (const [reason, n] of Object.entries(skipped)) tally(out.unsupported, reason, n);
    }
  }
  return out;
}

/** Replace quotes with live full books, one request per side. */
export async function refresh(client: Source, listings: readonly Listing[]): Promise<void> {
  await mapLimit(listings, 8, async (x) => {
    try {
      const got = await client.getJson(`${CLOB}/book`, { params: { token_id: x.side } }), data: Json = jsonBody(got), stamp = String(data.timestamp ?? "");
      const bids = (data.bids ?? []).filter((b: Json) => dec(b.size).gt(0)).map((b: Json) => dec(b.price));
      x.quote = makeQuote({
        asks: levels((data.asks ?? []).map((a: Json) => [a.price, a.size] as const)), fetchedAt: got.fetchedAt, bid: bids.length ? Decimal.max(...bids) : null,
        venueTime: /^\d+$/.test(stamp) ? Number(stamp) : null, ticks: x.ticks,
      });
    } catch (err) {
      if (!(err instanceof FetchError)) throw err;        // this side keeps its earlier quote
    }
  });
}

/** What one side paid, or null if not settled. */
export async function settlement(client: Source, slug: string, token: string): Promise<number | null> {
  const rows: Json[] = jsonBody(await client.getJson(`${GAMMA}/markets`, { params: { slug, closed: "true" } }));
  for (const m of rows) {
    if (!m.closed) continue;
    const at = (JSON.parse(m.clobTokenIds) as string[]).indexOf(token);
    if (at >= 0) {
      const value = Number(JSON.parse(m.outcomePrices)[at]);
      return [0, 0.5, 1].includes(value) ? value : null;
    }
  }
  return null;
}

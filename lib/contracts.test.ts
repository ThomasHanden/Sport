/** Mismatched lines, settlement rules and venue wording. The fixtures are real responses from Dec 13, 2026. */
import fs from "node:fs";
import path from "node:path";
import { describe as group, expect, it } from "vitest";
import { betKey, describe, mismatchReasons, prop, propKey, terms, thresholdFromStrike, thresholdFromText, type Bet } from "./contracts";
import type { Game, Listing } from "./feeds/base";
import * as kalshi from "./feeds/kalshi";
import * as polymarketUs from "./feeds/polymarketUs";
import { bestAsk } from "./pricing";
import { DEFAULTS } from "./settings";
import { byCode, playerKey } from "./teams";
import { now, parseIso } from "./time";

const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "../tests/fixtures", name), "utf8"));
const game = (league: "NFL" | "NBA", id: string, home: string, away: string, start: string): Game =>
  ({ league, game_id: id, home: byCode(league, home)!, away: byCode(league, away)!, start: parseIso(start)!, neutral: false, place: "", verified_by: [], notes: [], extra: {} });
const NFL = game("NFL", "g1", "JAX", "PIT", "2026-12-15T01:15:00Z"), NBA = game("NBA", "g2", "ORL", "PHI", "2026-12-15T00:00:00Z");
const TEAMS = new Map([["61a75ab7-eaf0-4601-b920-86b1e165007d", "JAX"], ["6aa76797-7833-45e1-85e3-96e0122801e1", "PIT"], ["00c3e69d-d9b9-4ac3-bf79-19707fe43637", "ORL"],
  ["0554528d-586b-461f-827b-801cf93e8a8e", "PHI"]]);
const resolve = (name: string) => playerKey(name);

const kalshiRows = (series: string): Listing[] => fixture("kalshi_events.json").filter((e: { series_ticker: string }) => e.series_ticker === series)
  .flatMap((e: object) => kalshi.parseEvent(e, series.includes("NFL") ? NFL : NBA, TEAMS, resolve, DEFAULTS, now()).listings);
const pmRows = (name = "polymarket_us_nfl.json", g = NFL) => polymarketUs.parseEvent(fixture(name), g, resolve, DEFAULTS, now());
const keys = (rows: Listing[]) => new Map(rows.map((x) => [betKey(x.bet), x]));
const points = (text: string): Bet => ({ prop: prop("NBA", "g", "player", thresholdFromText(text)![1], "x", "points"), yes: true, terms: terms() });

group("lines in words", () => {
  it.each([
    ["20 or more points", ["ge", 20]], ["20+ points", ["ge", 20]], ["at least 20 points", ["ge", 20]], ["over 20 points", ["ge", 21]], ["more than 20 points", ["ge", 21]],
    ["over 19.5 points", ["ge", 20]], ["under 20 points", ["le", 19]], ["under 20.5 points", ["le", 20]], ["20 or fewer points", ["le", 20]],
    ["records more than 99.5 passing yards, and Under if he records 99.5 or fewer", ["ge", 100]], ["wins the game", null],
  ])("%s", (text, expected) => expect(thresholdFromText(text)).toEqual(expected));

  it("20 or more and over 20 are different bets", () => {
    const a = points("20 or more points"), b = points("over 20 points");
    expect(betKey(a)).not.toBe(betKey(b));
    expect(mismatchReasons(a, b)).toEqual(["Different line: 20 or more vs 21 or more"]);
  });
  it("20 or more and over 19.5 are the same bet", () => {
    const strike = prop("NBA", "g", "player", thresholdFromStrike("greater", 19.5)!, "x", "points");
    expect(betKey({ prop: strike, yes: true, terms: terms() })).toBe(betKey(points("20 or more points")));
  });
  it.each([["greater", 29.5, 30], ["greater", 30, 31], ["greater_or_equal", 30, 30], ["structured", 30, null], ["greater", null, null]] as const)(
    "a Kalshi strike '%s' of %s starts at %s", (kind, floor, k) => expect(thresholdFromStrike(kind, floor)).toBe(k));
});

group("settlement rules", () => {
  const a: Bet = { prop: prop("NFL", "g", "player", 1, "x", "touchdowns"), yes: true, terms: terms({ absent: "fair_price", td_scope: "all" }) };
  it.each([
    [{ overtime: false }, "overtime"], [{ absent: "loses" }, "player sits"], [{ absent: "protected" }, "halftime"], [{ tie: "half" }, "tied"], [{ cancelled: "half" }, "called off"], [{ td_scope: "offense" }, "return"],
  ] as const)("%o blocks a price comparison", (change, words) => {
    const b = { ...a, terms: { ...a.terms, ...change } };
    expect(betKey(a)).not.toBe(betKey(b));
    expect(mismatchReasons(a, b).join()).toContain(words);
  });
  it("a different period blocks a price comparison", () => {
    const whole: Bet = { prop: prop("NFL", "g", "total", 40), yes: true, terms: terms() }, half = { ...whole, prop: { ...whole.prop, period: "1H" } };
    expect(betKey(whole)).not.toBe(betKey(half));
    expect(mismatchReasons(whole, half)[0]).toContain("period");
  });
});

group("real venue listings", () => {
  it("the same spread on both venues gets the same key", () => {
    const k = keys(kalshiRows("KXNFLSPREAD").filter((x) => x.market_id.endsWith("JAC7")));
    const p = keys(pmRows().listings.filter((x) => x.market_id.endsWith("pos-6pt5") && !x.market_id.includes("1h")));
    expect(k.size).toBe(2);
    expect([...k.keys()].sort()).toEqual([...p.keys()].sort());
    const yes = [...k.values()].find((x) => x.side === "yes")!, twin = p.get(betKey(yes.bet))!;
    expect([yes.bet.prop.threshold, yes.bet.yes]).toEqual([7, true]);            // Jaguars win by 7 or more
    expect(twin.side).toBe("short");                                              // the venue's title names the other side
    expect(twin.button).toContain("Jaguars");
  });
  it("an away favorite's spread is stored as the opposite of a home margin", () => {
    const long = pmRows().listings.find((x) => x.market_id.endsWith("neg-1pt5") && !x.market_id.includes("1h") && x.side === "long")!;
    expect([long.bet.prop.threshold, long.bet.yes]).toEqual([-1, false]);         // a home margin of -2 or less
    expect(describe(long.bet, { home: "Jaguars", away: "Steelers" })).toBe("Steelers -1.5 (win by 2 or more)");
  });
  it("protected props never match regular ones", () => {
    const plain = kalshiRows("KXNBAPTS"), guarded = kalshiRows("KXNBAPTSPROT"), props = new Set(plain.map((x) => propKey(x.bet.prop))), bets = keys(plain);
    expect(plain.length && guarded.length).toBeTruthy();
    expect(guarded.some((x) => props.has(propKey(x.bet.prop)))).toBe(true);       // same player, same line
    expect(guarded.some((x) => bets.has(betKey(x.bet)))).toBe(false);
    expect(plain[0].title).toBe(guarded[0].title);                                // and nothing in the title says so
  });
  it("an NFL winner pays half on a tie, and the sides mirror", () => {
    const rows = kalshiRows("KXNFLGAME"), side = (team: string, s: string) => rows.find((x) => x.market_id.endsWith(team) && x.side === s)!;
    expect(rows.every((x) => x.bet.terms.tie === "half")).toBe(true);
    expect(betKey(side("JAC", "yes").bet)).toBe(betKey(side("PIT", "no").bet));
  });
  it("half and quarter markets are left out and counted", () => {
    const { listings, skipped } = pmRows();
    expect(kalshiRows("KXNFL1HSPREAD")).toEqual([]);
    expect(listings.some((x) => x.market_id.includes("1h"))).toBe(false);
    expect(Object.values(skipped).reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(1);
  });
  it("a listing is dropped when its rules and strike disagree", () => {
    const event = fixture("kalshi_events.json").find((e: { series_ticker: string }) => e.series_ticker === "KXNFLRECYDS");
    event.markets[0].floor_strike += 1;
    const { listings, skipped } = kalshi.parseEvent(event, NFL, TEAMS, resolve, DEFAULTS, now());
    expect(skipped).toEqual({ "Line in the rules text does not match the strike": 1 });
    expect(listings).toHaveLength(2 * (event.markets.length - 1));
  });
  it("a Polymarket price comes from the quote, not the price field", () => {
    const market = fixture("polymarket_us_nfl.json").markets.find((m: { slug: string }) => m.slug.endsWith("pos-6pt5") && !m.slug.includes("1h"));
    const rows = pmRows().listings.filter((x) => x.market_id === market.slug), asks = rows.map((x) => bestAsk(x.quote!)!.toNumber()), total = asks.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(1);                                      // both sides can never cost under $1
    expect(total).toBeLessThan(1.05);
    for (const side of market.marketSides) {
      const x = rows.find((r) => (r.side === "long") === Boolean(side.long))!;
      expect(bestAsk(x.quote!)!.toNumber()).toBeCloseTo(Number(side.quote.value), 9);
    }
  });
});

group("order books", () => {
  const ask = (q: ReturnType<typeof kalshi.bookQuote>) => bestAsk(q)?.toNumber() ?? null;
  it("Kalshi Yes is bought from No bids", () => {
    const q = kalshi.bookQuote({ yes_dollars: [["0.38", "50"], ["0.40", "10"]], no_dollars: [["0.50", "70"], ["0.57", "20"]] }, "yes", now(), null);
    expect(q.asks.map((a) => [a.price.toNumber(), a.qty.toNumber()])).toEqual([[0.43, 20], [0.5, 70]]);
    expect(q.bid!.toNumber()).toBe(0.4);
  });
  it("Polymarket's short side is bought from bids", () => {
    const book = { bids: [{ px: { value: "0.51" }, qty: "30" }], offers: [{ px: { value: "0.52" }, qty: "40" }] }, short = polymarketUs.bookQuote(book, false, now(), null);
    expect([ask(short), short.asks[0].qty.toNumber(), short.bid!.toNumber()]).toEqual([0.49, 30, 0.48]);
    expect(ask(polymarketUs.bookQuote(book, true, now(), null))).toBe(0.52);
  });
  it("an empty book is a missing quote, not a zero price", () => {
    expect(ask(kalshi.bookQuote({ yes_dollars: [], no_dollars: [] }, "yes", now(), null))).toBeNull();
    expect(ask(polymarketUs.bookQuote({}, true, now(), null))).toBeNull();
  });
});

group("bets in plain words", () => {
  it.each([
    [prop("NBA", "g", "player", 20, "x", "points"), true, "Ann Lee: 20 or more points"], [prop("NBA", "g", "player", 20, "x", "points"), false, "Ann Lee: 19 or fewer points"],
    [prop("NBA", "g", "player", 1, "x", "threes"), false, "Ann Lee: no made threes"], [prop("NFL", "g", "margin", 7), true, "Home -6.5 (win by 7 or more)"],
    [prop("NFL", "g", "margin", 7), false, "Away +6.5 (win, or lose by 6 or fewer)"], [prop("NFL", "g", "total", 42), false, "Under 41.5 total points (41 or fewer)"],
  ])("%#", (p, yes, text) => expect(describe({ prop: p, yes, terms: terms() }, { home: "Home", away: "Away", player: "Ann Lee", team: "Home" })).toBe(text));
});

/** Sportsbook odds: margin removed, matched only to contracts that settle the same way. Then a few Kalshi details. */
import { describe, expect, it, test } from "vitest";
import { prop, propKey, type Prop } from "../contracts";
import { FetchError, type Source } from "../http";
import { OFFLINE } from "../testing/helpers";
import { byCode, playerKey } from "../teams";
import type { Game } from "./base";
import * as kalshi from "./kalshi";
import { fromOddsApi, fromSchedule, parseOddsEvent, type Benchmark } from "./odds";

const game = (extra: Game["extra"] = {}): Game =>
  ({ league: "NFL", game_id: "g", home: byCode("NFL", "JAX")!, away: byCode("NFL", "PIT")!, start: Date.UTC(2026, 11, 15, 1, 15), neutral: false, place: "", verified_by: [], notes: [], extra });
const resolve = (name: string) => playerKey(name);
const mark = (marks: Benchmark[], p: Prop) => marks.find((m) => propKey(m.prop) === propKey(p))!;

describe("sportsbook odds", () => {
  it("schedule lines become fair chances", () => {
    const { marks, notes } = fromSchedule(game({
      home_moneyline: -150, away_moneyline: 130, spread_line: 3.5, home_spread_odds: -110, away_spread_odds: -110, total_line: 44, over_odds: -110, under_odds: -110,
    }), null);
    const win = mark(marks, prop("NFL", "g", "winner", 1)).prob;
    expect(win).toBeGreaterThan(0.57);                                            // implied 60% before the margin comes out
    expect(win).toBeLessThan(0.6);
    expect(mark(marks, prop("NFL", "g", "margin", 4)).prob).toBeCloseTo(0.5, 9);  // -3.5 is a win by 4 or more
    expect(marks.some((m) => m.prop.kind === "total")).toBe(false);               // 44 refunds on a push, and no contract does
    expect(notes[0]).toContain("refunds on a push");
  });

  it("props from The Odds API use the middle sportsbook", () => {
    const catches = (over: number, under: number, point = 4.5) => {
      const side = (name: string, price: number) => ({ name, price, point, description: "Reid Catcher" });
      return { key: "player_receptions", outcomes: [side("Over", over), side("Under", under)] };
    };
    const winner = { key: "h2h", outcomes: [{ name: "Jacksonville Jaguars", price: -150 }, { name: "Pittsburgh Steelers", price: 130 }] };
    const books = [[catches(-110, -110), winner], [catches(100, -120)], [catches(120, -145), catches(-110, -110, 5)]];
    const marks = parseOddsEvent({ bookmakers: books.map((markets) => ({ last_update: "2026-12-14T18:00:00Z", markets })) }, game(), resolve);
    const five = mark(marks, prop("NFL", "g", "player", 5, playerKey("Reid Catcher"), "receptions"));
    expect(five.books).toBe(3);
    expect(five.prob).toBeGreaterThan(0.46);
    expect(five.prob).toBeLessThan(0.49);
    expect(marks.filter((m) => m.prop.kind === "player")).toHaveLength(1);        // the whole-number line is not comparable
    expect(mark(marks, prop("NFL", "g", "winner", 1)).prob).toBeGreaterThan(0.55);
  });

  it("no key means no request", async () => {
    const { marks, status } = await fromOddsApi(OFFLINE, game(), resolve);
    expect(marks).toEqual([]);
    expect(status.ok).toBe(false);
    expect(status.detail).toContain("ODDS_API_KEY");
  });
});

describe("Kalshi details", () => {
  it("paused markets are noticed", () => {
    const row = (who: string, status: string) => ({ status, yes_sub_title: who + ": 5+", custom_strike: { football_player: "id", football_team: "t" } });
    expect(kalshi.pausedPlayers({ markets: [row("Reid Catcher", "inactive"), row("Other Man", "active")] }, new Map([["t", "JAX"]]), resolve)).toEqual([playerKey("Reid Catcher")]);
  });
  test.each([
    [{ status: "finalized", result: "yes" }, 1], [{ status: "finalized", result: "no" }, 0], [{ status: "finalized", result: "scalar", settlement_value_dollars: "0.5000" }, 0.5], [{ status: "active", result: "" }, null],
  ])("%o paid %s", (market, paid) => expect(kalshi.yesPaid(market)).toBe(paid));
  it("a part of the combo list that fails is counted, and the rest is kept", async () => {
    const combo = (n: number) => ({ ticker: `C${n}`, mve_selected_legs: [{}, {}] });
    // Six parts are read side by side, two pages each, so requests 0 to 5 are first pages.
    const read = async (broken: number) => {
      let asked = 0;
      const source: Source = { ...OFFLINE, getJson: async (url, opts) => {
        if (asked++ === broken) throw new FetchError(url, "Rate limited (429) after 5 tries", 429);
        return { url, body: new TextEncoder().encode(JSON.stringify({ markets: [combo(asked)], cursor: opts?.params?.cursor ? "" : "more" })), fetchedAt: 0, sourceUpdatedAt: null, fromCache: false, stale: false, note: "" };
      } };
      const { markets, ...rest } = await kalshi.comboListings(source, 60, 80, () => true);
      return [markets.length, rest];
    };
    expect(await read(-1)).toEqual([12, { seen: 12, small: 12, complete: true, errors: 0 }]);
    expect(await read(2)).toEqual([10, { seen: 10, small: 10, complete: false, errors: 1 }]);
    expect(await read(8)).toEqual([11, { seen: 11, small: 11, complete: false, errors: 1 }]);
  });
});

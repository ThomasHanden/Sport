/** Pasted lines: every one ends as a game, a choice, or a specific reason. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { League } from "./contracts";
import type { Game } from "./feeds/base";
import * as kalshi from "./feeds/kalshi";
import * as polymarketUs from "./feeds/polymarketUs";
import { parseLine, parseLines, resolve } from "./matchups";
import { DEFAULTS } from "./settings";
import { byCode } from "./teams";
import { OFFLINE } from "./testing/helpers";
import { fromEastern } from "./time";

const TODAY = "2026-12-14", NOW = fromEastern(2026, 12, 14, 12);
const at = (month: number, day: number, hour = 19, year = 2026) => ({ start: fromEastern(year, month, day, hour), tag: `${String(month).padStart(2, "0")}${String(day).padStart(2, "0")}` });
const game = (league: League, away: string, home: string, { start, tag }: ReturnType<typeof at>, extra: Game["extra"] = {}): Game => ({
  league, game_id: `${away}-${home}-${tag}`, home: byCode(league, home)!, away: byCode(league, away)!, start, neutral: false, place: "Test Arena", verified_by: [], notes: [], extra: { final: false, ...extra },
});
const games = (): Record<League, Game[]> => ({
  NFL: [game("NFL", "WAS", "PHI", at(9, 13, 13), { final: true, home_score: 27, away_score: 20 }), game("NFL", "PHI", "WAS", at(11, 1, 13), { final: true, home_score: 17, away_score: 24 }),
    game("NFL", "PIT", "JAX", at(12, 14, 20)), game("NFL", "GB", "CHI", at(12, 25, 13))],
  NBA: [game("NBA", "NY", "BOS", at(1, 13, 19, 2027)), game("NBA", "WSH", "BOS", at(12, 14)), game("NBA", "WSH", "BOS", at(12, 16)), game("NBA", "BOS", "WSH", at(12, 20)),
    game("NBA", "LAL", "LAC", at(12, 14, 11)), game("NBA", "MIA", "CHI", at(12, 15), { off: true })],
});

beforeEach(() => {
  vi.spyOn(kalshi, "findGame").mockResolvedValue(null);               // no exchange lists a far-off game yet
  vi.spyOn(polymarketUs, "findGame").mockResolvedValue(null);
});
const ask = (line: string) => {
  const schedule = games();
  return resolve(OFFLINE, parseLine(line, TODAY), { down: new Map(), load: async (league) => schedule[league] }, DEFAULTS, NOW);
};

describe("reading a line", () => {
  it.each([
    ["Commanders at Eagles", "WAS", "PHI"], ["Washington Commanders @ Philadelphia Eagles", "WAS", "PHI"], ["commanders vs eagles", "WAS", "PHI"], ["1. Knicks at Celtics", "NY", "BOS"],
    ["- NYK @ BOS", "NY", "BOS"], ["Steelers - Jaguars", "PIT", "JAX"], ["NFL: Steelers at Jaguars 8:15 PM ET", "PIT", "JAX"],
  ])("finds two teams in '%s'", (line, away, home) => {
    const r = parseLine(line, TODAY);
    expect(r.problem).toBe("");
    expect(r.sides[0].map((t) => t.code)).toContain(away);
    expect(r.sides[1].map((t) => t.code)).toContain(home);
  });
  it.each([["Jan 13", "2027-01-13"], ["1/13", "2027-01-13"], ["2027-01-13", "2027-01-13"], ["tonight", TODAY], ["tomorrow", "2026-12-15"], ["Friday", "2026-12-18"]])(
    "reads the date '%s'", (text, date) => expect(parseLine("Knicks at Celtics " + text, TODAY).date).toBe(date));
  it.each([
    ["Commanders", "two teams"], ["Knicks at Celtics at Lakers", "one matchup per line"], ["Knicks at Foobars", "No NFL or NBA team matches 'Foobars'"], ["Knicks at Eagles", "play in the"],
    ["Yankees at Red Sox", "This app covers the NFL and NBA"], ["Knicks at Celtics Feb 30", "not a real date"], ["Celtics at Celtics", "same team"],
  ])("says what is wrong with '%s'", (line, words) => expect(parseLine(line, TODAY).problem).toContain(words));
  it("ignores blank lines and names repeats", () => {
    const rows = parseLines("\nSteelers at Jaguars\n\nSteelers at Jaguars\n", TODAY);
    expect(rows.map((r) => r.problem !== "")).toEqual([false, true]);
    expect(rows[1].problem).toContain("Same matchup");
  });
});

describe("finding the game", () => {
  it("one match is ready", async () => {
    const r = await ask("Steelers at Jaguars");
    expect([r.status, r.games[0].game_id]).toEqual(["ready", "PIT-JAX-1214"]);
  });
  it("several matches ask which", async () => {
    const r = await ask("Wizards at Celtics");
    expect([r.status, r.games.map((g) => g.game_id)]).toEqual(["choose", ["WSH-BOS-1214", "WSH-BOS-1216"]]);
  });
  it("a date settles it", async () => {
    const r = await ask("Wizards at Celtics Dec 16");
    expect([r.status, r.games[0].game_id]).toEqual(["ready", "WSH-BOS-1216"]);
  });
  it.each([
    ["Commanders at Eagles", "already played both games this season (Sep 13 in Philadelphia, Nov 1 in Washington)"], ["Knicks at Celtics", "30 days away"],
    ["Steelers at Jaguars Dec 20", "No Steelers and Jaguars game on Dec 20"], ["Commanders at Eagles Sep 13", "already final (Commanders 20, Eagles 27)"],
    ["Lakers at Clippers", "only analyzes games before they start"], ["Heat at Bulls Dec 15", "postponed or cancelled"], ["Bills at Jets", "not scheduled to meet"],
  ])("skips '%s' with a specific reason", async (line, words) => {
    const r = await ask(line);
    expect(r.status).toBe("skipped");
    expect(r.reason).toContain(words);
  });
  it("home and away swapped is noted", async () => {
    const r = await ask("Jaguars at Steelers");
    expect(r.status).toBe("ready");
    expect(r.games[0].notes.join()).toContain("other way round");
  });
});

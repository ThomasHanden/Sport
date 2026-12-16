/** The real NBA model on a small made-up league: repeatable, aware of the schedule, and sensible when someone sits. */
import { describe, expect, it } from "vitest";
import { mean } from "../numeric";
import { madeUpLeague, tip, TODAY } from "../testing/league";
import { addDays } from "../time";
import type { Sim } from "./common";
import { injuryTag, NbaModel, P, type Tag } from "./nba";

const LEAGUE = new NbaModel(madeUpLeague()), game = (home_team: string, away_team: string, day = TODAY, hour = 19) => ({ season: 2027, home_team, away_team, tip: tip(day, hour), neutral: false });

describe("the model", () => {
  it("the same data gives the same games", () => {
    const [a, b] = [1, 2].map(() => LEAGUE.simulate(LEAGUE.context(game("BOS", "WSH")), 60, 20, 3));
    expect(a.home).toEqual(b.home);
    expect(a.players.get("BOS0")!.points).toEqual(b.players.get("BOS0")!.points);
  });
  it("scanning another game first changes nothing", () => {
    const busy = new NbaModel(madeUpLeague()), alone = new NbaModel(madeUpLeague()).context(game("BOS", "WSH", TODAY, 18));
    busy.context(game("NY", "HOU", TODAY, 13));
    const after = busy.context(game("BOS", "WSH", TODAY, 18));
    expect([after.margin, after.total]).toEqual([alone.margin, alone.total]);
  });
  it("rest counts a game still to be played", () => {
    const day = addDays(TODAY, 2), idle = LEAGUE.context(game("BOS", "WSH", day)), busy = new NbaModel(madeUpLeague([[addDays(day, -1), "NY", "BOS"]])).context(game("BOS", "WSH", day));
    expect(idle.home.rest).toBeGreaterThan(0);
    expect(busy.home.rest).toBe(0);
    expect(idle.margin - busy.margin).toBeCloseTo(P.back_to_back, 9);
  });
  it("when a starter sits, the others play more", () => {
    const ctx = LEAGUE.context(game("BOS", "WSH")), usual = LEAGUE.simulate(ctx, 120, 20, 3), without = LEAGUE.simulate(ctx, 120, 20, 3, { BOS0: false });
    expect(without.active.get("BOS0")?.some(Boolean) ?? false).toBe(false);
    const points = (sim: Sim, id: string) => mean(sim.players.get(id)!.points), gained = [1, 2, 3, 4, 5, 6, 7].map((j) => points(without, `BOS${j}`) - points(usual, `BOS${j}`));
    expect(gained.reduce((a, b) => a + b)).toBeGreaterThan(5);
  });
});

describe("injury notes", () => {
  it.each<[string, string, string, Tag]>([
    ["Out", "OUT", "Smith (knee) is out for Monday's game.", "out"], ["Day-To-Day", "GTD", "Smith (ankle) is questionable for Monday's game.", "questionable"],
    ["Day-To-Day", "GTD", "Smith is probable for Monday's game.", "probable"], ["Day-To-Day", "GTD", "Smith is doubtful for Monday's game.", "doubtful"],
    ["Day-To-Day", "GTD", "Smith has been ruled out for Monday's game.", "out"], ["Out", "OUT", "Smith (ankle) is out for Sunday's game.", "unclear"],
  ])("%s, %s, '%s' means %s", (status, fantasy, comment, tag) => expect(injuryTag(status, fantasy, comment, null, TODAY)).toBe(tag));
  it("resting yesterday is not an injury today", () => expect(injuryTag("Out", "OUT", "Smith is out for Sunday's game (rest).", null, TODAY, "Rest")).toBe("rested"));
});

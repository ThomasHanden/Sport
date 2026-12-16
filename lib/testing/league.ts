/** A small made-up NBA season for the real model to read. */
import type { NbaData, NbaGame, NbaPlayerRow, NbaTeamRow } from "../feeds/sdvNba";
import { Rng } from "../random";
import { addDays, fromEastern, type Day, type Time } from "../time";

const TEAMS = ["BOS", "WSH", "NY", "HOU", "LAL", "DEN"], MINUTES = [35, 34, 32, 30, 28, 25, 22, 19, 15];
export const TODAY = "2026-12-14";
export const tip = (day: Day, hour = 19): Time => fromEastern(+day.slice(0, 4), +day.slice(5, 7), +day.slice(8), hour);

/** Each team plays every other day through December 12. `upcoming` adds [day, home, away] with no result yet. */
export function madeUpLeague(upcoming: [Day, string, string][] = [], days = 24): NbaData {
  const rng = new Rng(5), data: NbaData = { schedule: [], team: [], player: [], injuries: [], roster: [], status: [] };
  /** About `mean`, and different every time. */
  const around = (mean: number) => rng.binomial(100, mean / 100);
  const schedule = (game_id: string, day: Day, home_abbreviation: string, away_abbreviation: string, status_type_name: string) =>
    data.schedule.push({ game_id, season: 2027, season_type: 2, tip: tip(day), home_abbreviation, away_abbreviation, neutral_site: false, status_type_name, home_score: null, away_score: null, venue_full_name: null } satisfies NbaGame);
  for (let n = 0; n < days; n++) {
    const day = addDays(TODAY, -2 * (days - n)), order = Int32Array.from(TEAMS.keys());
    rng.shuffle(order, 0, order.length);
    for (let i = 0; i < order.length; i += 2) {
      const sides = [TEAMS[order[i]], TEAMS[order[i + 1]]], base = { game_id: `${n}-${sides[0]}`, season: 2027, season_type: 2, tip: tip(day) };
      schedule(base.game_id, day, sides[0], sides[1], "STATUS_FINAL");
      const boxes = sides.map((team_abbreviation, side) => MINUTES.map((minutes, j): NbaPlayerRow => {
        const shots = around(minutes * 0.42), made = rng.binomial(shots, 0.48);
        return {
          ...base, athlete_id: team_abbreviation + j, athlete_display_name: `${team_abbreviation} Player ${j}`, athlete_position_abbreviation: "G", team_abbreviation, home_away: side ? "away" : "home", minutes,
          points: 2 * made + around(3), rebounds: around(minutes / 6), assists: around(minutes / 9), steals: 1, blocks: 0, turnovers: 1, fouls: 2, offensive_rebounds: 1, defensive_rebounds: 3,
          field_goals_attempted: shots, free_throws_attempted: 3, three_point_field_goals_made: rng.binomial(made, 0.3), three_point_field_goals_attempted: 4,
        };
      }));
      const total = (side: number, k: "points" | "rebounds" | "assists" | "field_goals_attempted" | "free_throws_attempted" | "three_point_field_goals_made") => boxes[side].reduce((a, r) => a + r[k]!, 0);
      boxes.forEach((box, side) => {
        data.player.push(...box);
        data.team.push({
          ...base, team_abbreviation: sides[side], opponent_team_abbreviation: sides[1 - side], team_home_away: side ? "away" : "home", team_score: total(side, "points"), opponent_team_score: total(1 - side, "points"),
          field_goals_attempted: total(side, "field_goals_attempted"), free_throws_attempted: total(side, "free_throws_attempted"), offensive_rebounds: 9, total_turnovers: 12, turnovers: 12,
          total_rebounds: total(side, "rebounds"), assists: total(side, "assists"), three_point_field_goals_made: total(side, "three_point_field_goals_made"),
        } satisfies NbaTeamRow);
      });
    }
  }
  upcoming.forEach(([day, home, away], n) => schedule(`next-${n}`, day, home, away, "STATUS_SCHEDULED"));
  return data;
}

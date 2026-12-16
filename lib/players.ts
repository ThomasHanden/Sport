/** Match venue spellings of player names to one statistics id. */
import type { Game, PlayerResolver } from "./feeds/base";
import type { NbaModel } from "./models/nba";
import type { NflModel } from "./models/nfl";
import { matchPlayer, playerKey } from "./teams";

const newest = (seasons: Iterable<number>): number => { let top = -Infinity; for (const s of seasons) if (s > top) top = s; return top; };

/**
 * A lookup of (venue name, team code) for one game, and the names it has resolved so far.
 *
 * A name nobody on file has gets an id of its own, so it can be shown but not forecast.
 */
export function resolver(model: NflModel | NbaModel | null, game: Game): { resolve: PlayerResolver; known: Map<string, string> } {
  const byTeam = new Map<string, Map<string, string>>(), known = new Map<string, string>();
  for (const { code } of [game.home, game.away]) {
    const ids = new Map<string, string>();
    byTeam.set(code, ids);
    if (!model) continue;
    if ("byTeamPlayers" in model) {
      const past = model.byTeamPlayers.get(code) ?? [], last = newest(past.map((r) => r.season)), roster = model.data.roster, year = newest(roster.map((r) => r.season));
      for (const r of past) if (r.season === last) ids.set(playerKey(r.player_display_name), r.player_id);
      for (const r of roster) if (r.team === code && r.season === year && r.gsis_id) ids.set(playerKey(r.full_name), r.gsis_id);
    } else {
      const past = model.teamPlayers.get(code) ?? [], last = newest(past.map((r) => r.season));
      for (const r of past) if (r.season === last) ids.set(playerKey(r.name), r.player_id);
      for (const r of model.data.roster) if (r.team_abbreviation === code) ids.set(playerKey(r.full_name), r.athlete_id);
    }
  }
  const everyone = new Map([...byTeam.get(game.away.code)!, ...byTeam.get(game.home.code)!]);
  const resolve: PlayerResolver = (name, team) => {
    const mine = byTeam.get(team), id = matchPlayer(name, mine?.size ? mine : everyone) ?? matchPlayer(name, everyone) ?? "name:" + playerKey(name);
    known.set(id, name);
    return id;
  };
  return { resolve, known };
}

/** Past games against a line. Used on the server for picks and in the browser for "Check a line". */
import { mean } from "./numeric";
import type { LogRow, PastGames, PlayerStat, Window } from "./results";

/** Average, leaving out games without a number. */
export const average = (xs: number[]): number => mean(xs.filter((x) => !Number.isNaN(x)));

/** Season-long against the last ten and last five games. */
export function windows(log: readonly LogRow[], season: number, role: readonly string[]): Window[] {
  const slice = (label: string, rows: readonly LogRow[]): Window[] => (rows.length ? [{
    label, games: rows.length, average: average(rows.map((r) => r.value)), cleared: rows.filter((r) => r.won).length,
    role: Object.fromEntries(role.filter((c) => c in rows[0].role).map((c) => [c, average(rows.map((r) => r.role[c]))])),
  }] : []);
  const now = log.filter((r) => r.season === season);
  return [...slice("This season", now), ...slice("Last 10 games", log.slice(-10)), ...slice("Last 5 games", log.slice(-5)),
    ...(now.length < 6 ? slice("Last season", log.filter((r) => r.season === season - 1)) : [])];
}

/** The games those windows can read. The rest of a long career is not worth sending. */
export function recent<T extends { season: number }>(log: readonly T[], season: number): T[] {
  const few = log.filter((r) => r.season === season).length < 6, last = log.length - 10;
  return log.filter((r, i) => i >= last || r.season === season || (few && r.season === season - 1));
}

/** A player's past games for one stat, with whether each reached `line`. */
export function pastGames(games: PastGames, { values, role }: Pick<PlayerStat, "values" | "role">, line: number): LogRow[] {
  return values.flatMap((value, i) => (value === null ? [] : [{
    ts: games.ts[i], season: games.season[i], opp: games.opp[i], home: games.home[i], value, won: value >= line, role: Object.fromEntries(role.map((c) => [c, games.role[c][i] ?? NaN])),
  }]));
}

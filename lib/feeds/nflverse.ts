/** NFL statistics from nflverse-data (CC-BY-4.0): https://github.com/nflverse/nflverse-data */
import { commas } from "../format";
import type { Source } from "../http";
import { eastern, fromEastern, makeDay, now, type Time } from "../time";
import { feedStatus, type FeedStatus } from "./base";
import { loadSeasons, readCsv, LIVE_AGE, type Row } from "./files";

const BASE = "https://github.com/nflverse/nflverse-data/releases/download", PAGE = "https://github.com/nflverse/nflverse-data/releases";

/** One line of the schedule: teams, result, coaches, quarterbacks and sportsbook lines. */
export interface NflGame {
  game_id: string;
  season: number;
  week: number;
  game_type: string;
  kickoff: Time | null;
  location: string | null;
  stadium: string | null;
  roof: string | null;
  /** Miles per hour at kickoff, filled in after the game. */
  wind: number | null;
  home_team: string;
  away_team: string;
  home_score: number | null;
  away_score: number | null;
  home_rest: number | null;
  away_rest: number | null;
  home_qb_id: string | null;
  away_qb_id: string | null;
  home_qb_name: string | null;
  away_qb_name: string | null;
  home_coach: string | null;
  away_coach: string | null;
  home_moneyline: number | null;
  away_moneyline: number | null;
  spread_line: number | null;
  home_spread_odds: number | null;
  away_spread_odds: number | null;
  total_line: number | null;
  over_odds: number | null;
  under_odds: number | null;
}

const GAME_COLS: (keyof NflGame)[] = [
  "game_id", "season", "week", "game_type", "location", "stadium", "roof", "wind", "home_team", "away_team", "home_score", "away_score", "home_rest", "away_rest",
  "home_qb_id", "away_qb_id", "home_qb_name", "away_qb_name", "home_coach", "away_coach", "home_moneyline", "away_moneyline", "spread_line", "home_spread_odds",
  "away_spread_odds", "total_line", "over_odds", "under_odds",
];

const PLAYER_NUM = [
  "completions", "attempts", "passing_yards", "passing_tds", "passing_interceptions", "sacks_suffered", "passing_epa", "carries", "rushing_yards", "rushing_tds",
  "receptions", "targets", "receiving_yards", "receiving_tds", "special_teams_tds", "def_tds", "fumble_recovery_tds",
] as const;
const TEAM_NUM = ["attempts", "sacks_suffered", "passing_epa", "carries", "rushing_epa", "passing_tds", "rushing_tds", "targets"] as const;

/** A player's box score for one game. */
export type NflPlayerRow = { player_id: string; player_display_name: string; position: string | null; season: number; week: number; game_id: string; team: string } &
  Record<(typeof PLAYER_NUM)[number], number>;
export type NflTeamRow = { game_id: string; team: string } & Record<(typeof TEAM_NUM)[number], number>;
/** How much of the team's offense a player was on the field for. */
export interface NflSnapRow {
  player_id: string;
  game_id: string;
  season: number;
  week: number;
  player: string;
  position: string | null;
  team: string;
  offense_pct: number | null;
}
export interface NflInjuryRow {
  season: number;
  week: number;
  team: string;
  gsis_id: string;
  report_status: string | null;
  practice_status: string | null;
  report_primary_injury: string | null;
  practice_primary_injury: string | null;
}
export interface NflRosterRow {
  season: number;
  week: number;
  team: string;
  status: string;
  full_name: string;
  gsis_id: string | null;
  pfr_id: string | null;
}

export interface NflData {
  games: NflGame[];
  team: NflTeamRow[];
  player: NflPlayerRow[];
  snaps: NflSnapRow[];
  injuries: NflInjuryRow[];
  roster: NflRosterRow[];
  status: FeedStatus[];
}

/** The season a date belongs to, named by the year it starts. */
export function currentSeason(at: Time = now()): number {
  const d = eastern(at);
  return d.getUTCMonth() >= 7 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
}

/** Number columns with blanks as zero. */
const fill = (r: Row, cols: readonly string[]): Row => {
  for (const c of cols) r[c] = typeof r[c] === "number" ? r[c] : 0;
  return r;
};

function kickoff(r: Row): Time | null {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(r.gameday ?? "")), clock = /^(\d{1,2}):(\d{2})/.exec(String(r.gametime ?? "13:00"));
  if (!day || !clock || !makeDay(+day[1], +day[2], +day[3])) return null;
  return fromEastern(+day[1], +day[2], +day[3], +clock[1], +clock[2]);
}

export async function loadGames(client: Source): Promise<{ games: NflGame[]; status: FeedStatus }> {
  const got = await client.getFile(`${BASE}/schedules/games.csv`, LIVE_AGE);
  const games = readCsv(new TextDecoder().decode(got.body)).map((r) => {
    const out: Record<string, unknown> = { kickoff: kickoff(r) };
    for (const c of GAME_COLS) out[c] = r[c] ?? null;
    return out as unknown as NflGame;
  });
  return {
    games,
    status: feedStatus("NFL schedule, results and sportsbook lines (nflverse)", true, `${commas(games.length)} games`, {
      url: got.url, fetched_at: got.fetchedAt, source_updated_at: got.sourceUpdatedAt, stale: got.stale, used_for: "Teams, start time, coaches, quarterbacks, benchmark odds",
    }),
  };
}

export async function load(client: Source, seasons: readonly number[]): Promise<NflData> {
  const current = currentSeason(), newest = Math.max(...seasons);
  // Each file reports into its own list, so the order of the lines doesn't depend on which download ends first.
  const lists: FeedStatus[][] = [[], [], [], [], [], []];
  const many = (i: number, path: string, columns: readonly string[], name: string, usedFor: string, optional = false, years = seasons) =>
    loadSeasons(client, { base: BASE, page: PAGE, path, seasons: years, current, columns, name, usedFor, optional }, lists[i]);
  const [games, team, player, snaps, injuries, roster] = await Promise.all([
    loadGames(client).then((g) => { lists[0].push(g.status); return g.games; }),
    many(1, "stats_team/stats_team_week_{}.parquet", ["game_id", "team", ...TEAM_NUM], "NFL team game stats (nflverse)", "Team strength, pace, pass rate"),
    many(2, "stats_player/stats_player_week_{}.parquet", ["player_id", "player_display_name", "position", "season", "week", "game_id", "team", ...PLAYER_NUM],
      "NFL player game stats (nflverse)", "Targets, carries, yards, touchdowns"),
    many(3, "snap_counts/snap_counts_{}.parquet", ["game_id", "season", "week", "player", "pfr_player_id", "position", "team", "offense_pct"],
      "NFL snap counts (nflverse)", "Playing time, estimated routes", true),
    many(4, "injuries/injuries_{}.parquet",
      ["season", "team", "week", "gsis_id", "report_primary_injury", "report_status", "practice_status", "practice_primary_injury"],
      "NFL injury reports (nflverse)", "Who is out or questionable", true),
    many(5, "weekly_rosters/roster_weekly_{}.parquet", ["season", "team", "status", "full_name", "gsis_id", "pfr_id", "week"],
      "NFL weekly rosters (nflverse)", "Current team, active or reserve", true, seasons.filter((s) => s >= newest - 1)),
  ]);
  const ids = new Map<string, string>();
  for (const r of roster) if (r.pfr_id && r.gsis_id && !ids.has(String(r.pfr_id))) ids.set(String(r.pfr_id), String(r.gsis_id));
  return {
    games,
    team: team.map((r) => fill(r, TEAM_NUM)) as unknown as NflTeamRow[],
    player: player.filter((r) => r.player_id).map((r) => fill(r, PLAYER_NUM)) as unknown as NflPlayerRow[],
    snaps: snaps.flatMap((r) => {
      const player_id = ids.get(String(r.pfr_player_id));
      return player_id ? [{ ...r, player_id }] : [];
    }) as unknown as NflSnapRow[],
    injuries: injuries as unknown as NflInjuryRow[],
    roster: roster as unknown as NflRosterRow[],
    status: lists.flat(),
  };
}

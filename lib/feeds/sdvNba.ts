/**
 * NBA statistics from SportsDataverse data releases (CC-BY-4.0).
 *
 * https://github.com/sportsdataverse/sportsdataverse-data/releases
 * Seasons are named by the year they end, so 2027 is 2026-27. These files are republished from public ESPN box scores.
 * NBA.com feeds are deliberately not used: their terms bar use connected with gambling.
 */
import type { Source } from "../http";
import { eastern, now, parseIso, type Day, type Time } from "../time";
import type { FeedStatus } from "./base";
import { loadSeasons, type Row } from "./files";

const BASE = "https://github.com/sportsdataverse/sportsdataverse-data/releases/download", PAGE = "https://github.com/sportsdataverse/sportsdataverse-data/releases";

const PLAYER_NUM = [
  "minutes", "field_goals_attempted", "three_point_field_goals_made", "three_point_field_goals_attempted", "free_throws_attempted", "offensive_rebounds",
  "defensive_rebounds", "rebounds", "assists", "steals", "blocks", "turnovers", "fouls", "points",
] as const;
const TEAM_NUM = [
  "team_score", "opponent_team_score", "assists", "total_rebounds", "field_goals_attempted", "three_point_field_goals_made", "free_throws_attempted",
  "offensive_rebounds", "turnovers", "total_turnovers",
] as const;

// Abbreviations that have changed over the seasons we load.
const FIX: Record<string, string> = { UTA: "UTAH", WAS: "WSH", GSW: "GS", NYK: "NY", NOP: "NO", SAS: "SA", PHO: "PHX" };
const NBA = new Set(("ATL BKN BOS CHA CHI CLE DAL DEN DET GS HOU IND LAC LAL MEM MIA MIL MIN NO NY OKC ORL PHI PHX POR SAC SA TOR UTAH WSH").split(" "));

export interface NbaGame {
  game_id: string;
  season: number;
  season_type: number;
  tip: Time | null;
  home_abbreviation: string;
  away_abbreviation: string;
  neutral_site: boolean;
  status_type_name: string;
  home_score: number | null;
  away_score: number | null;
  venue_full_name: string | null;
}
/** A player's box score for one game. Blank means the source had no number. */
export type NbaPlayerRow = {
  game_id: string;
  season: number;
  season_type: number;
  tip: Time | null;
  athlete_id: string;
  athlete_display_name: string;
  athlete_position_abbreviation: string | null;
  team_abbreviation: string;
  home_away: string;
} & Record<(typeof PLAYER_NUM)[number], number | null>;
export type NbaTeamRow = {
  game_id: string;
  season: number;
  season_type: number;
  tip: Time | null;
  team_abbreviation: string;
  opponent_team_abbreviation: string;
  team_home_away: string;
} & Record<(typeof TEAM_NUM)[number], number | null>;
export interface NbaInjuryRow {
  as_of_date: Day;
  athlete_id: string;
  athlete_display_name: string;
  team_display_name: string;
  status: string | null;
  detail_type: string | null;
  detail_return_date: string | null;
  detail_fantasy_status: string | null;
  short_comment: string | null;
}
export interface NbaRosterRow {
  team_abbreviation: string;
  athlete_id: string;
  full_name: string;
}

export interface NbaData {
  schedule: NbaGame[];
  team: NbaTeamRow[];
  player: NbaPlayerRow[];
  injuries: NbaInjuryRow[];
  roster: NbaRosterRow[];
  status: FeedStatus[];
}

/** The season a date belongs to, named by the year it ends. */
export function currentSeason(at: Time = now()): number {
  const d = eastern(at);
  return d.getUTCMonth() >= 7 ? d.getUTCFullYear() + 1 : d.getUTCFullYear();
}

const code = (x: unknown): string => FIX[String(x)] ?? String(x);
const athlete = (x: unknown): string => (Number.isFinite(Number(x)) && x !== null ? String(Math.trunc(Number(x))) : "0");

function many(client: Source, path: string, seasons: readonly number[], columns: readonly string[], name: string, usedFor: string, status: FeedStatus[], optional = false) {
  return loadSeasons(client, { base: BASE, page: PAGE, path, seasons, current: currentSeason(), columns, name, usedFor, optional, years: "seasons ending" }, status);
}

export async function loadSchedule(client: Source, seasons: readonly number[], status: FeedStatus[]): Promise<NbaGame[]> {
  const rows = await many(client, "espn_nba_schedules/nba_schedule_{}.parquet", seasons,
    ["game_id", "season", "season_type", "date", "home_abbreviation", "away_abbreviation", "neutral_site", "status_type_name", "home_score", "away_score", "venue_full_name"],
    "NBA schedule and results (SportsDataverse)", "Teams, start time, rest days", status);
  const seen = new Set<string>();
  return rows.flatMap(({ date, ...r }) => {
    const game_id = String(r.game_id);
    if (seen.has(game_id)) return [];
    seen.add(game_id);
    return [{ ...r, game_id, tip: parseIso(date), home_abbreviation: code(r.home_abbreviation), away_abbreviation: code(r.away_abbreviation), neutral_site: !!r.neutral_site } as unknown as NbaGame];
  });
}

export async function load(client: Source, seasons: readonly number[]): Promise<NbaData> {
  const newest = [Math.max(...seasons)], lists: FeedStatus[][] = [[], [], [], [], []];
  const [schedule, team, player, injuries, roster] = await Promise.all([
    loadSchedule(client, seasons, lists[0]),
    many(client, "espn_nba_team_boxscores/team_box_{}.parquet", seasons,
      ["game_id", "season", "season_type", "game_date_time", "team_abbreviation", "team_home_away", "opponent_team_abbreviation", ...TEAM_NUM],
      "NBA team box scores (SportsDataverse)", "Team strength and pace", lists[1]),
    many(client, "espn_nba_player_boxscores/player_box_{}.parquet", seasons,
      ["game_id", "season", "season_type", "game_date_time", "athlete_id", "athlete_display_name", "athlete_position_abbreviation", "team_abbreviation", "home_away", ...PLAYER_NUM],
      "NBA player box scores (SportsDataverse)", "Minutes, usage, scoring, rebounds, assists", lists[2]),
    many(client, "espn_nba_injuries/injuries_{}.parquet", newest,
      ["as_of_date", "athlete_id", "athlete_display_name", "team_display_name", "status", "detail_type", "detail_return_date", "detail_fantasy_status", "short_comment"],
      "NBA injury report (SportsDataverse, daily)", "Who is out or day-to-day", lists[3], true),
    many(client, "espn_nba_rosters/rosters_{}.parquet", newest, ["team_abbreviation", "athlete_id", "full_name"], "NBA rosters (SportsDataverse)", "Current team", lists[4], true),
  ]);
  const tips = new Map(schedule.map((g) => [g.game_id, g.tip])), homes = new Set(schedule.map((g) => g.home_abbreviation)), aways = new Set(schedule.map((g) => g.away_abbreviation));
  const inNba = (c: string) => NBA.has(c) && homes.has(c) && aways.has(c);
  const box = ({ game_date_time, ...r }: Row, numbers: readonly string[]): Row => {
    const game_id = String(r.game_id);
    for (const c of numbers) r[c] = typeof r[c] === "number" ? r[c] : r[c] === null || r[c] === "" || Number.isNaN(Number(r[c])) ? null : Number(r[c]);
    return { ...r, game_id, tip: tips.get(game_id) ?? parseIso(game_date_time), team_abbreviation: code(r.team_abbreviation) };
  };
  return {
    schedule,
    team: team.map((r) => ({ ...box(r, TEAM_NUM), opponent_team_abbreviation: code(r.opponent_team_abbreviation) }) as unknown as NbaTeamRow)
      .filter((r) => inNba(r.team_abbreviation) && inNba(r.opponent_team_abbreviation)),
    player: player.filter((r) => r.athlete_id !== null).map((r) => ({ ...box(r, PLAYER_NUM), athlete_id: athlete(r.athlete_id) }) as unknown as NbaPlayerRow)
      .filter((r) => inNba(r.team_abbreviation)),
    injuries: injuries.map((r) => ({ ...r, athlete_id: athlete(r.athlete_id), as_of_date: String(r.as_of_date).slice(0, 10) }) as unknown as NbaInjuryRow),
    roster: roster.map((r) => ({ ...r, athlete_id: athlete(r.athlete_id), team_abbreviation: code(r.team_abbreviation) }) as unknown as NbaRosterRow),
    status: lists.flat(),
  };
}

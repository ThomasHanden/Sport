"""NFL statistics from nflverse-data (CC-BY-4.0): https://github.com/nflverse/nflverse-data"""
from __future__ import annotations

import io
from dataclasses import dataclass, field
from typing import Dict, List, Optional

import numpy as np
import pandas as pd

from ..http import Client, FetchError
from ..timeutil import ET, utcnow
from .base import FeedStatus

BASE = "https://github.com/nflverse/nflverse-data/releases/download"
PAGE = "https://github.com/nflverse/nflverse-data/releases"
LIVE_AGE = 20 * 60            # seconds before a current-season file is re-checked
OLD_AGE = 60 * 24 * 3600

PLAYER_COLS = ["player_id", "player_display_name", "position", "position_group", "season", "week", "season_type",
               "game_id", "team", "opponent_team", "completions", "attempts", "passing_yards", "passing_tds",
               "passing_interceptions", "sacks_suffered", "passing_epa", "passing_air_yards", "carries",
               "rushing_yards", "rushing_tds", "rushing_epa", "receptions", "targets", "receiving_yards",
               "receiving_tds", "receiving_air_yards", "target_share", "special_teams_tds", "def_tds",
               "fumble_recovery_tds"]
TEAM_COLS = ["season", "week", "team", "season_type", "game_id", "opponent_team", "completions", "attempts",
             "passing_yards", "passing_tds", "passing_interceptions", "sacks_suffered", "passing_epa", "carries",
             "rushing_yards", "rushing_tds", "rushing_epa", "targets", "receptions", "receiving_yards",
             "receiving_tds", "special_teams_tds", "def_tds", "fumble_recovery_tds", "fg_made", "fg_att", "pat_made"]


def current_season() -> int:
    now = utcnow().astimezone(ET)
    return now.year if now.month >= 8 else now.year - 1


@dataclass
class NFLData:
    games: pd.DataFrame
    team: pd.DataFrame
    player: pd.DataFrame
    snaps: pd.DataFrame
    injuries: pd.DataFrame
    roster: pd.DataFrame
    status: List[FeedStatus] = field(default_factory=list)


def _read(client: Client, path: str, season: Optional[int], columns: Optional[List[str]] = None):
    age = LIVE_AGE if season is None or season >= current_season() else OLD_AGE
    got = client.get_file("{}/{}".format(BASE, path), max_age=age)
    if path.endswith(".parquet"):
        frame = pd.read_parquet(io.BytesIO(got.body))
    else:
        frame = pd.read_csv(io.BytesIO(got.body), low_memory=False)
    if columns:
        frame = frame[[c for c in columns if c in frame.columns]].copy()
    return frame, got


def _many(client, pattern: str, seasons, columns, name: str, used_for: str, status: List[FeedStatus], optional=False):
    frames, last, missing = [], None, []
    for yr in seasons:
        try:
            frame, got = _read(client, pattern.format(yr), yr, columns)
        except FetchError as exc:
            missing.append("{}: {}".format(yr, exc.reason))
            continue
        frames.append(frame)
        last = got
    out = pd.concat(frames, ignore_index=True) if frames else pd.DataFrame(columns=columns or [])
    ok = bool(frames) and not any(str(max(seasons)) in m for m in missing)
    detail = "{:,} rows, seasons {}".format(len(out), ", ".join(map(str, seasons)))
    if missing:
        detail += ". Missing " + "; ".join(missing)
    if last is not None and last.stale:
        detail += ". " + last.note
    status.append(FeedStatus(name, ok, detail, last.url if last else PAGE, last.fetched_at if last else None,
                             last.source_updated_at if last else None, bool(last and last.stale), used_for))
    if not ok and not optional:
        raise FetchError(BASE, "{} unavailable ({})".format(name, "; ".join(missing) or "no rows"))
    return out


def load_games(client: Client) -> tuple:
    frame, got = _read(client, "schedules/games.csv", None)
    frame["kickoff"] = pd.to_datetime(frame["gameday"] + " " + frame["gametime"].fillna("13:00"), errors="coerce")
    frame["kickoff"] = frame["kickoff"].dt.tz_localize("America/New_York", nonexistent="shift_forward",
                                                       ambiguous="NaT").dt.tz_convert("UTC")
    return frame, FeedStatus("NFL schedule, results and sportsbook lines (nflverse)", True,
                             "{:,} games".format(len(frame)), got.url, got.fetched_at, got.source_updated_at,
                             got.stale, "Teams, start time, coaches, quarterbacks, benchmark odds")


def load(client: Client, seasons: List[int]) -> NFLData:
    status: List[FeedStatus] = []
    games, st = load_games(client)
    status.append(st)
    team = _many(client, "stats_team/stats_team_week_{}.parquet", seasons, TEAM_COLS,
                 "NFL team game stats (nflverse)", "Team strength, pace, pass rate", status)
    player = _many(client, "stats_player/stats_player_week_{}.parquet", seasons, PLAYER_COLS,
                   "NFL player game stats (nflverse)", "Targets, carries, yards, touchdowns", status)
    snaps = _many(client, "snap_counts/snap_counts_{}.parquet", seasons,
                  ["game_id", "season", "week", "player", "pfr_player_id", "position", "team", "offense_snaps", "offense_pct"],
                  "NFL snap counts (nflverse)", "Playing time, estimated routes", status, optional=True)
    injuries = _many(client, "injuries/injuries_{}.parquet", seasons,
                     ["season", "game_type", "team", "week", "gsis_id", "position", "full_name", "report_primary_injury",
                      "report_status", "practice_status", "practice_primary_injury", "date_modified"],
                     "NFL injury reports (nflverse)", "Who is out or questionable", status, optional=True)
    yr = max(seasons)
    roster = _many(client, "weekly_rosters/roster_weekly_{}.parquet", [s for s in seasons if s >= yr - 1],
                   ["season", "team", "position", "status", "full_name", "gsis_id", "pfr_id", "week",
                    "status_description_abbr"],
                   "NFL weekly rosters (nflverse)", "Current team, active or reserve", status, optional=True)
    player = player[player["player_id"].notna() & (player["player_id"] != "")].copy()
    when = games.set_index("game_id")["kickoff"]
    for frame in (team, player):
        num = frame.select_dtypes(include=[np.number]).columns
        frame[num] = frame[num].fillna(0)
        frame["kickoff"] = frame["game_id"].map(when)
    if len(snaps):
        ids = {}
        if len(roster):
            ids = roster.dropna(subset=["pfr_id", "gsis_id"]).drop_duplicates("pfr_id").set_index("pfr_id")["gsis_id"].to_dict()
        snaps["player_id"] = snaps["pfr_player_id"].map(ids)
        snaps["kickoff"] = snaps["game_id"].map(when)
    return NFLData(games, team, player, snaps, injuries, roster, status)

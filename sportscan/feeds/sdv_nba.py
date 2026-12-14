"""NBA statistics from SportsDataverse data releases (CC-BY-4.0).

https://github.com/sportsdataverse/sportsdataverse-data/releases
Seasons are named by the year they end, so 2027 is 2026-27. These files are republished from public ESPN
box scores. NBA.com feeds are deliberately not used: their terms bar use connected with gambling.
"""
from __future__ import annotations

import io
from dataclasses import dataclass, field
from typing import List, Optional

import numpy as np
import pandas as pd

from ..http import Client, FetchError
from ..timeutil import ET, utcnow
from .base import FeedStatus

BASE = "https://github.com/sportsdataverse/sportsdataverse-data/releases/download"
PAGE = "https://github.com/sportsdataverse/sportsdataverse-data/releases"
LIVE_AGE = 20 * 60
OLD_AGE = 60 * 24 * 3600

PLAYER_COLS = ["game_id", "season", "season_type", "game_date_time", "athlete_id", "athlete_display_name",
               "minutes", "field_goals_made", "field_goals_attempted", "three_point_field_goals_made",
               "three_point_field_goals_attempted", "free_throws_made", "free_throws_attempted", "offensive_rebounds",
               "defensive_rebounds", "rebounds", "assists", "steals", "blocks", "turnovers", "fouls", "points",
               "starter", "did_not_play", "athlete_position_abbreviation", "team_abbreviation", "home_away",
               "opponent_team_abbreviation"]
TEAM_COLS = ["game_id", "season", "season_type", "game_date_time", "team_abbreviation", "team_home_away",
             "team_score", "opponent_team_abbreviation", "opponent_team_score", "assists", "total_rebounds",
             "field_goals_made", "field_goals_attempted", "three_point_field_goals_made",
             "three_point_field_goals_attempted", "free_throws_made", "free_throws_attempted", "offensive_rebounds",
             "defensive_rebounds", "turnovers", "total_turnovers"]
SCHED_COLS = ["game_id", "season", "season_type", "date", "home_abbreviation", "away_abbreviation", "neutral_site",
              "status_type_name", "status_type_completed", "home_score", "away_score", "venue_full_name",
              "venue_address_city", "notes_headline"]
INJ_COLS = ["as_of_date", "athlete_id", "athlete_display_name", "team_display_name", "status", "injury_date",
            "detail_type", "detail_return_date", "detail_fantasy_status", "short_comment"]
# Abbreviations that have changed over the seasons we load.
FIX = {"UTA": "UTAH", "WAS": "WSH", "GSW": "GS", "NYK": "NY", "NOP": "NO", "SAS": "SA", "PHO": "PHX"}


def current_season() -> int:
    now = utcnow().astimezone(ET)
    return now.year + 1 if now.month >= 8 else now.year


@dataclass
class NBAData:
    schedule: pd.DataFrame
    team: pd.DataFrame
    player: pd.DataFrame
    injuries: pd.DataFrame
    roster: pd.DataFrame
    status: List[FeedStatus] = field(default_factory=list)


def _read(client: Client, path: str, season: int, columns):
    age = LIVE_AGE if season >= current_season() else OLD_AGE
    got = client.get_file("{}/{}".format(BASE, path), max_age=age)
    frame = pd.read_parquet(io.BytesIO(got.body))
    return frame[[c for c in columns if c in frame.columns]].copy(), got


def _many(client, pattern, seasons, columns, name, used_for, status, optional=False):
    frames, last, missing = [], None, []
    for yr in seasons:
        try:
            frame, got = _read(client, pattern.format(yr), yr, columns)
        except FetchError as exc:
            missing.append("{}: {}".format(yr, exc.reason))
            continue
        frames.append(frame)
        last = got
    out = pd.concat(frames, ignore_index=True) if frames else pd.DataFrame(columns=columns)
    ok = bool(frames) and not any(str(max(seasons)) in m for m in missing)
    detail = "{:,} rows, seasons ending {}".format(len(out), ", ".join(map(str, seasons)))
    if missing:
        detail += ". Missing " + "; ".join(missing)
    if last is not None and last.stale:
        detail += ". " + last.note
    status.append(FeedStatus(name, ok, detail, last.url if last else PAGE, last.fetched_at if last else None,
                             last.source_updated_at if last else None, bool(last and last.stale), used_for))
    if not ok and not optional:
        raise FetchError(BASE, "{} unavailable ({})".format(name, "; ".join(missing) or "no rows"))
    return out


def load_schedule(client: Client, seasons: List[int], status: List[FeedStatus]) -> pd.DataFrame:
    sched = _many(client, "espn_nba_schedules/nba_schedule_{}.parquet", seasons, SCHED_COLS,
                  "NBA schedule and results (SportsDataverse)", "Teams, start time, rest days", status)
    sched["tip"] = pd.to_datetime(sched["date"], utc=True, errors="coerce")
    for c in ("home_abbreviation", "away_abbreviation"):
        sched[c] = sched[c].replace(FIX)
    sched["game_id"] = sched["game_id"].astype(str)
    return sched.drop_duplicates("game_id")


def load(client: Client, seasons: List[int]) -> NBAData:
    status: List[FeedStatus] = []
    sched = load_schedule(client, seasons, status)
    team = _many(client, "espn_nba_team_boxscores/team_box_{}.parquet", seasons, TEAM_COLS,
                 "NBA team box scores (SportsDataverse)", "Team strength and pace", status)
    player = _many(client, "espn_nba_player_boxscores/player_box_{}.parquet", seasons, PLAYER_COLS,
                   "NBA player box scores (SportsDataverse)", "Minutes, usage, scoring, rebounds, assists", status)
    now = max(seasons)
    injuries = _many(client, "espn_nba_injuries/injuries_{}.parquet", [now], INJ_COLS,
                     "NBA injury report (SportsDataverse, daily)", "Who is out or day-to-day", status, optional=True)
    roster = _many(client, "espn_nba_rosters/rosters_{}.parquet", [now],
                   ["team_abbreviation", "athlete_id", "full_name", "position_abbreviation"],
                   "NBA rosters (SportsDataverse)", "Current team", status, optional=True)
    codes = set(sched["home_abbreviation"]) & set(sched["away_abbreviation"])
    for frame, cols in ((team, ("team_abbreviation", "opponent_team_abbreviation")),
                        (player, ("team_abbreviation", "opponent_team_abbreviation")), (roster, ("team_abbreviation",))):
        for c in cols:
            if c in frame:
                frame[c] = frame[c].replace(FIX)
    for frame in (team, player):
        frame["game_id"] = frame["game_id"].astype(str)
        frame["tip"] = frame["game_id"].map(sched.set_index("game_id")["tip"])
        fallback = pd.to_datetime(frame["game_date_time"], utc=True, errors="coerce")
        frame["tip"] = frame["tip"].fillna(fallback)
        num = [c for c in frame.columns if c not in ("game_id", "season", "season_type", "game_date_time", "tip",
                                                     "athlete_id", "athlete_display_name", "starter", "did_not_play",
                                                     "athlete_position_abbreviation", "team_abbreviation", "home_away",
                                                     "team_home_away", "opponent_team_abbreviation")]
        frame[num] = frame[num].apply(pd.to_numeric, errors="coerce").astype(float)
    nba = {"ATL", "BKN", "BOS", "CHA", "CHI", "CLE", "DAL", "DEN", "DET", "GS", "HOU", "IND", "LAC", "LAL", "MEM", "MIA",
           "MIL", "MIN", "NO", "NY", "OKC", "ORL", "PHI", "PHX", "POR", "SAC", "SA", "TOR", "UTAH", "WSH"} & codes
    team = team[team["team_abbreviation"].isin(nba) & team["opponent_team_abbreviation"].isin(nba)].copy()
    player = player[player["team_abbreviation"].isin(nba) & player["athlete_id"].notna()].copy()
    for frame in (player, injuries, roster):
        if "athlete_id" in frame:
            frame["athlete_id"] = pd.to_numeric(frame["athlete_id"], errors="coerce").fillna(0).astype(np.int64).astype(str)
    return NBAData(sched, team, player, injuries, roster, status)

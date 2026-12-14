"""The real NBA model on a small made-up league: repeatable, aware of the schedule, and sensible when someone sits."""
import datetime as dt

import numpy as np
import pandas as pd
import pytest

from sportscan.feeds.sdv_nba import NBAData
from sportscan.models.nba import NBAModel
from sportscan.timeutil import ET

TEAMS = ["BOS", "WSH", "NY", "HOU", "LAL", "DEN"]
TODAY = dt.date(2026, 12, 14)


def tip(day, hour=19):
    return pd.Timestamp(dt.datetime.combine(day, dt.time(hour), tzinfo=ET)).tz_convert("UTC")


def league(upcoming=(), days=24):
    """Each team plays every other day through December 12. `upcoming` adds (day, home, away) with no result yet."""
    rng = np.random.default_rng(5)
    sched, team, player = [], [], []

    def schedule(gid, day, home, away, state):
        sched.append(dict(game_id=gid, season=2027, season_type=2, tip=tip(day), home_abbreviation=home, away_abbreviation=away,
                          neutral_site=False, status_type_name=state))
    for n in range(days):
        day = TODAY - dt.timedelta(days=2 * (days - n))
        order = rng.permutation(TEAMS)
        for home, away in zip(order[::2], order[1::2]):
            gid = "{}-{}".format(n, home)
            schedule(gid, day, home, away, "STATUS_FINAL")
            boxes = {}
            for code in (home, away):
                boxes[code] = []
                for j in range(9):
                    mins = [35, 34, 32, 30, 28, 25, 22, 19, 15][j]
                    shots = rng.poisson(mins * 0.42)
                    made = rng.binomial(shots, 0.48)
                    boxes[code].append(dict(game_id=gid, season=2027, season_type=2, tip=tip(day), athlete_id="{}{}".format(code, j),
                                            athlete_display_name="{} Player {}".format(code, j), athlete_position_abbreviation="G",
                                            team_abbreviation=code, home_away="home" if code == home else "away", minutes=float(mins),
                                            points=2.0 * made + rng.poisson(3), rebounds=float(rng.poisson(mins / 6)),
                                            assists=float(rng.poisson(mins / 9)), steals=1.0, blocks=0.0, turnovers=1.0, fouls=2.0,
                                            offensive_rebounds=1.0, defensive_rebounds=3.0, field_goals_made=float(made),
                                            field_goals_attempted=float(shots), free_throws_made=2.0, free_throws_attempted=3.0,
                                            three_point_field_goals_made=float(rng.binomial(made, 0.3)), three_point_field_goals_attempted=4.0))
            pts = {c: sum(r["points"] for r in boxes[c]) for c in boxes}
            for code, other in ((home, away), (away, home)):
                player.extend(boxes[code])
                tot = lambda k: sum(r[k] for r in boxes[code])
                team.append(dict(game_id=gid, season=2027, season_type=2, tip=tip(day), team_abbreviation=code, opponent_team_abbreviation=other,
                                 team_home_away="home" if code == home else "away", team_score=pts[code], opponent_team_score=pts[other],
                                 field_goals_attempted=tot("field_goals_attempted"), free_throws_attempted=tot("free_throws_attempted"),
                                 offensive_rebounds=9.0, total_turnovers=12.0, turnovers=12.0, total_rebounds=tot("rebounds"),
                                 assists=tot("assists"), three_point_field_goals_made=tot("three_point_field_goals_made")))
    for n, (day, home, away) in enumerate(upcoming):
        schedule("next-{}".format(n), day, home, away, "STATUS_SCHEDULED")
    return NBAData(pd.DataFrame(sched), pd.DataFrame(team), pd.DataFrame(player), pd.DataFrame(), pd.DataFrame(), [])


def game(home, away, day=TODAY, hour=19):
    return dict(season=2027, home_team=home, away_team=away, tip=tip(day, hour), neutral=False)


@pytest.fixture(scope="module")
def model():
    return NBAModel(league())


def test_the_same_data_gives_the_same_games(model):
    a, b = (model.simulate(model.context(game("BOS", "WSH")), 60, 20, seed=3) for _ in range(2))
    assert np.array_equal(a.home, b.home) and np.array_equal(a.players["BOS0"]["points"], b.players["BOS0"]["points"])


def test_scanning_another_game_first_changes_nothing(model):
    alone = NBAModel(league()).context(game("BOS", "WSH", hour=18))
    model._cache.clear()
    model.context(game("NY", "HOU", hour=13))
    after = model.context(game("BOS", "WSH", hour=18))
    assert (alone.margin, alone.total) == (after.margin, after.total)


def test_rest_counts_a_game_still_to_be_played():
    day = TODAY + dt.timedelta(days=2)
    idle = NBAModel(league()).context(game("BOS", "WSH", day))
    busy = NBAModel(league([(day - dt.timedelta(days=1), "NY", "BOS")])).context(game("BOS", "WSH", day))
    assert idle.home.rest > 0 and busy.home.rest == 0
    assert idle.margin - busy.margin == pytest.approx(NBAModel(league()).p["back_to_back"])


def test_when_a_starter_sits_the_others_play_more(model):
    ctx = model.context(game("BOS", "WSH"))
    usual, without = (model.simulate(ctx, 120, 20, 3, force) for force in ({}, {"BOS0": False}))
    assert "BOS0" not in without.players or not without.active["BOS0"].any()
    mean = lambda sim, pid: sim.players[pid]["points"].mean()
    assert sum(mean(without, "BOS{}".format(j)) - mean(usual, "BOS{}".format(j)) for j in range(1, 8)) > 5

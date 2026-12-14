"""Pasted lines: every one ends as a game, a choice, or a specific reason."""
import datetime as dt

import pytest

from sportscan.config import Settings
from sportscan.feeds.base import Game
from sportscan.matchups import parse_line, parse_lines, resolve
from sportscan.teams import by_code
from sportscan.timeutil import ET

TODAY = dt.date(2026, 12, 14)
NOW = dt.datetime(2026, 12, 14, 12, 0, tzinfo=ET)


def game(league, away, home, when, **extra):
    gid = "{}-{}-{:%m%d}".format(away, home, when)
    return Game(league, gid, by_code(league, home), by_code(league, away), when, extra=dict({"final": False}, **extra), place="Test Arena")


def at(month, day, hour=19, year=2026):
    return dt.datetime(year, month, day, hour, tzinfo=ET)


GAMES = {
    "NFL": [game("NFL", "WAS", "PHI", at(9, 13, 13), final=True, home_score=27.0, away_score=20.0),
            game("NFL", "PHI", "WAS", at(11, 1, 13), final=True, home_score=17.0, away_score=24.0),
            game("NFL", "PIT", "JAX", at(12, 14, 20)), game("NFL", "GB", "CHI", at(12, 25, 13))],
    "NBA": [game("NBA", "NY", "BOS", at(1, 13, year=2027)), game("NBA", "WSH", "BOS", at(12, 14)), game("NBA", "WSH", "BOS", at(12, 16)),
            game("NBA", "BOS", "WSH", at(12, 20)), game("NBA", "LAL", "LAC", at(12, 14, 11)), game("NBA", "MIA", "CHI", at(12, 15), off=True)],
}


class Fixed:
    """A schedule that needs no network."""
    down, status = {}, []

    def load(self, league):
        return GAMES[league]


@pytest.fixture(autouse=True)
def unlisted(monkeypatch):
    monkeypatch.setattr("sportscan.matchups._listed", lambda *a: [])


def ask(line):
    return resolve(None, parse_line(line, TODAY), Fixed(), Settings(), NOW)


# -- reading a line -----------------------------------------------------------------------------
@pytest.mark.parametrize("line,away,home", [
    ("Commanders at Eagles", "WAS", "PHI"), ("Washington Commanders @ Philadelphia Eagles", "WAS", "PHI"), ("commanders vs eagles", "WAS", "PHI"),
    ("1. Knicks at Celtics", "NY", "BOS"), ("- NYK @ BOS", "NY", "BOS"), ("Steelers - Jaguars", "PIT", "JAX"), ("NFL: Steelers at Jaguars 8:15 PM ET", "PIT", "JAX")])
def test_two_teams_are_found(line, away, home):
    r = parse_line(line, TODAY)
    assert not r.problem
    assert away in {t.code for t in r.sides[0]} and home in {t.code for t in r.sides[1]}


@pytest.mark.parametrize("text,date", [("Jan 13", dt.date(2027, 1, 13)), ("1/13", dt.date(2027, 1, 13)), ("2027-01-13", dt.date(2027, 1, 13)),
                                       ("tonight", TODAY), ("tomorrow", dt.date(2026, 12, 15)), ("Friday", dt.date(2026, 12, 18))])
def test_dates(text, date):
    assert parse_line("Knicks at Celtics " + text, TODAY).date == date


@pytest.mark.parametrize("line,words", [
    ("Commanders", "two teams"), ("Knicks at Celtics at Lakers", "one matchup per line"), ("Knicks at Foobars", "No NFL or NBA team matches 'Foobars'"),
    ("Knicks at Eagles", "play in the"), ("Yankees at Red Sox", "This app covers the NFL and NBA"), ("Knicks at Celtics Feb 30", "not a real date"),
    ("Celtics at Celtics", "same team")])
def test_bad_lines_say_why(line, words):
    assert words in parse_line(line, TODAY).problem


def test_blank_lines_are_ignored_and_repeats_are_named():
    rows = parse_lines("\nSteelers at Jaguars\n\nSteelers at Jaguars\n", TODAY)
    assert [bool(r.problem) for r in rows] == [False, True]
    assert "Same matchup" in rows[1].problem


# -- finding the game ---------------------------------------------------------------------------
def test_one_match_is_ready():
    r = ask("Steelers at Jaguars")
    assert r.status == "ready" and r.games[0].game_id == "PIT-JAX-1214"


def test_several_matches_ask_which():
    r = ask("Wizards at Celtics")
    assert r.status == "choose" and [g.game_id for g in r.games] == ["WSH-BOS-1214", "WSH-BOS-1216"]


def test_a_date_settles_it():
    r = ask("Wizards at Celtics Dec 16")
    assert r.status == "ready" and r.games[0].game_id == "WSH-BOS-1216"


@pytest.mark.parametrize("line,words", [
    ("Commanders at Eagles", "already played both games this season (Sep 13 in Philadelphia, Nov 1 in Washington)"),
    ("Knicks at Celtics", "30 days away"), ("Steelers at Jaguars Dec 20", "No Steelers and Jaguars game on Dec 20"),
    ("Commanders at Eagles Sep 13", "already final (Commanders 20, Eagles 27)"), ("Lakers at Clippers", "only analyzes games before they start"),
    ("Heat at Bulls Dec 15", "postponed or cancelled"), ("Bills at Jets", "not scheduled to meet")])
def test_every_skip_has_a_specific_reason(line, words):
    r = ask(line)
    assert r.status == "skipped" and words in r.reason


def test_home_and_away_swapped_is_noted():
    r = ask("Jaguars at Steelers")
    assert r.status == "ready" and any("other way round" in n for n in r.games[0].notes)

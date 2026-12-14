"""Sportsbook odds: margin removed, matched only to contracts that settle the same way."""
import datetime as dt

import pytest

from sportscan.contracts import Prop
from sportscan.feeds import kalshi, odds
from sportscan.feeds.base import Game
from sportscan.teams import by_code, player_key

G = Game("NFL", "g", by_code("NFL", "JAX"), by_code("NFL", "PIT"), dt.datetime(2026, 12, 15, 1, 15, tzinfo=dt.timezone.utc))
resolve = lambda name, team: player_key(name)


def test_schedule_lines_become_fair_chances():
    marks, notes = odds.from_schedule(G, dict(home_moneyline=-150.0, away_moneyline=130.0, spread_line=3.5, home_spread_odds=-110.0, away_spread_odds=-110.0,
                                              total_line=44.0, over_odds=-110.0, under_odds=-110.0), None)
    by = {m.prop: m.prob for m in marks}
    assert 0.57 < by[Prop("NFL", "g", "winner", 1)] < 0.60                       # implied 60% before the margin comes out
    assert by[Prop("NFL", "g", "margin", 4)] == pytest.approx(0.5)               # -3.5 is a win by 4 or more
    assert not any(m.prop.kind == "total" for m in marks)                        # 44 refunds on a push, and no contract does
    assert "refunds on a push" in notes[0]


def book(name, *markets):
    return dict(key=name, last_update="2026-12-14T18:00:00Z", markets=list(markets))


def two_way(key, a, b, pa, pb, point=None, who=None):
    side = lambda name, price: dict(name=name, price=price, **({"point": point} if point is not None else {}), **({"description": who} if who else {}))
    return dict(key=key, outcomes=[side(a, pa), side(b, pb)])


def test_odds_api_props_use_the_median_book():
    event = dict(bookmakers=[book("x", two_way("player_receptions", "Over", "Under", -110, -110, 4.5, "Reid Catcher"), two_way("h2h", "Jacksonville Jaguars", "Pittsburgh Steelers", -150, 130)),
                             book("y", two_way("player_receptions", "Over", "Under", 100, -120, 4.5, "Reid Catcher")),
                             book("z", two_way("player_receptions", "Over", "Under", 120, -145, 4.5, "Reid Catcher"), two_way("player_receptions", "Over", "Under", -110, -110, 5.0, "Reid Catcher"))])
    marks = {m.prop: m for m in odds.parse_odds_event(event, G, resolve)}
    prop = Prop("NFL", "g", "player", 5, player_key("Reid Catcher"), "receptions")
    assert marks[prop].books == 3 and 0.46 < marks[prop].prob < 0.49
    assert len([p for p in marks if p.kind == "player"]) == 1                    # the whole-number line is not comparable
    assert marks[Prop("NFL", "g", "winner", 1)].prob > 0.55


def test_no_key_means_no_request(monkeypatch):
    monkeypatch.delenv("ODDS_API_KEY", raising=False)
    marks, status = odds.from_odds_api(None, G, resolve)
    assert marks == [] and not status.ok and "ODDS_API_KEY" in status.detail


# -- Kalshi details -----------------------------------------------------------------------------
def test_paused_markets_are_noticed():
    row = lambda who, status: dict(status=status, yes_sub_title=who + ": 5+", custom_strike={"football_player": "id", "football_team": "t"})
    event = dict(markets=[row("Reid Catcher", "inactive"), row("Other Man", "active")])
    assert kalshi.paused_players(event, {"t": "JAX"}, resolve) == {player_key("Reid Catcher")}


@pytest.mark.parametrize("market,paid", [(dict(status="finalized", result="yes"), 1.0), (dict(status="finalized", result="no"), 0.0),
                                         (dict(status="finalized", result="scalar", settlement_value_dollars="0.5000"), 0.5), (dict(status="active", result=""), None)])
def test_settlement(market, paid):
    assert kalshi.yes_paid(market) == paid

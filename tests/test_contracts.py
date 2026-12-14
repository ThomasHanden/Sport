"""Mismatched lines, settlement rules and venue wording. Fixtures are real responses from Dec 13, 2026."""
import datetime as dt
import json
from dataclasses import replace
from pathlib import Path

import pytest

from sportscan.config import Settings
from sportscan.contracts import (Bet, Names, Prop, Terms, describe, mismatch_reasons, threshold_from_strike,
                                 threshold_from_text)
from sportscan.feeds import kalshi, polymarket_us
from sportscan.feeds.base import Game
from sportscan.teams import by_code, player_key
from sportscan.timeutil import parse_iso, utcnow

FIX = Path(__file__).parent / "fixtures"
NFL = Game("NFL", "g1", by_code("NFL", "JAX"), by_code("NFL", "PIT"), parse_iso("2026-12-15T01:15:00Z"))
NBA = Game("NBA", "g2", by_code("NBA", "ORL"), by_code("NBA", "PHI"), parse_iso("2026-12-15T00:00:00Z"))
KALSHI_TEAMS = {"61a75ab7-eaf0-4601-b920-86b1e165007d": "JAX", "6aa76797-7833-45e1-85e3-96e0122801e1": "PIT",
                "00c3e69d-d9b9-4ac3-bf79-19707fe43637": "ORL", "0554528d-586b-461f-827b-801cf93e8a8e": "PHI"}


def resolve(name, team):
    return player_key(name)


def kalshi_rows(series):
    rows = []
    for ev in json.loads((FIX / "kalshi_events.json").read_text()):
        if ev["series_ticker"] == series:
            game = NFL if "NFL" in series else NBA
            rows += kalshi.parse_event(ev, game, KALSHI_TEAMS, resolve, Settings(), utcnow())[0]
    return rows


def pm_rows(name, game):
    return polymarket_us.parse_event(json.loads((FIX / name).read_text()), game, resolve, Settings(), utcnow())


# -- lines in words -----------------------------------------------------------------------------
@pytest.mark.parametrize("text,expected", [
    ("20 or more points", ("ge", 20)), ("20+ points", ("ge", 20)), ("at least 20 points", ("ge", 20)),
    ("over 20 points", ("ge", 21)), ("more than 20 points", ("ge", 21)), ("over 19.5 points", ("ge", 20)),
    ("under 20 points", ("le", 19)), ("under 20.5 points", ("le", 20)), ("20 or fewer points", ("le", 20)),
    ("records more than 99.5 passing yards, and Under if he records 99.5 or fewer", ("ge", 100)),
    ("wins the game", None),
])
def test_lines_are_read_exactly(text, expected):
    assert threshold_from_text(text) == expected


def test_20_or_more_and_over_20_are_different_bets():
    a = Bet(Prop("NBA", "g", "player", threshold_from_text("20 or more points")[1], "x", "points"), True)
    b = Bet(Prop("NBA", "g", "player", threshold_from_text("over 20 points")[1], "x", "points"), True)
    assert a.key != b.key
    assert mismatch_reasons(a, b) == ["Different line: 20 or more vs 21 or more"]


def test_20_or_more_and_over_19_5_are_the_same_bet():
    a = Prop("NBA", "g", "player", threshold_from_text("20 or more points")[1], "x", "points")
    b = Prop("NBA", "g", "player", threshold_from_strike("greater", 19.5), "x", "points")
    assert Bet(a, True).key == Bet(b, True).key


@pytest.mark.parametrize("kind,floor,k", [("greater", 29.5, 30), ("greater", 30, 31), ("greater_or_equal", 30, 30),
                                          ("structured", 30, None), ("greater", None, None)])
def test_kalshi_strike_fields(kind, floor, k):
    assert threshold_from_strike(kind, floor) == k


@pytest.mark.parametrize("change,words", [
    (dict(overtime=False), "overtime"), (dict(absent="loses"), "player sits"), (dict(absent="protected"), "halftime"),
    (dict(tie="half"), "tied"), (dict(cancelled="half"), "called off"), (dict(td_scope="offense"), "return"),
])
def test_settlement_differences_block_a_price_comparison(change, words):
    a = Bet(Prop("NFL", "g", "player", 1, "x", "touchdowns"), True, Terms(absent="fair_price", td_scope="all"))
    b = replace(a, terms=replace(a.terms, **change))
    assert a.key != b.key
    assert any(words in r for r in mismatch_reasons(a, b))


def test_period_blocks_a_price_comparison():
    a = Bet(Prop("NFL", "g", "total", 40), True)
    b = Bet(replace(a.prop, period="1H"), True)
    assert a.key != b.key and "period" in mismatch_reasons(a, b)[0]


# -- real venue listings ------------------------------------------------------------------------
def test_same_spread_on_both_venues_gets_the_same_key():
    k = {x.bet.key: x for x in kalshi_rows("KXNFLSPREAD") if x.market_id.endswith("JAC7")}
    p = {x.bet.key: x for x in pm_rows("polymarket_us_nfl.json", NFL)[0]
         if x.market_id.endswith("pos-6pt5") and "1h" not in x.market_id}
    assert len(k) == 2 and set(k) == set(p)
    yes = next(x for x in k.values() if x.side == "yes")
    assert (yes.bet.prop.threshold, yes.bet.yes) == (7, True)            # Jaguars win by 7 or more
    twin = p[yes.bet.key]
    assert twin.side == "short" and "Jaguars" in twin.button             # the venue's title names the other side


def test_an_away_favorite_spread_is_stored_as_the_opposite_of_a_home_margin():
    long = next(x for x in pm_rows("polymarket_us_nfl.json", NFL)[0]
                if x.market_id.endswith("neg-1pt5") and "1h" not in x.market_id and x.side == "long")
    assert (long.bet.prop.threshold, long.bet.yes) == (-1, False)        # home margin of -2 or less
    assert describe(long.bet, Names("Jaguars", "Steelers")) == "Steelers -1.5 (win by 2 or more)"


def test_protected_props_never_match_regular_ones():
    plain, guarded = kalshi_rows("KXNBAPTS"), kalshi_rows("KXNBAPTSPROT")
    assert plain and guarded
    assert {x.bet.prop for x in plain} & {x.bet.prop for x in guarded}   # same player, same line
    assert not {x.bet.key for x in plain} & {x.bet.key for x in guarded}
    assert plain[0].title == guarded[0].title                            # and nothing in the title says so


def test_nfl_winner_pays_half_on_a_tie_and_sides_mirror():
    rows = kalshi_rows("KXNFLGAME")
    assert all(x.bet.terms.tie == "half" for x in rows)
    jax_yes = next(x for x in rows if x.market_id.endswith("JAC") and x.side == "yes")
    pit_no = next(x for x in rows if x.market_id.endswith("PIT") and x.side == "no")
    assert jax_yes.bet.key == pit_no.bet.key


def test_half_and_quarter_markets_are_left_out_and_counted():
    assert kalshi_rows("KXNFL1HSPREAD") == []
    rows, skipped = pm_rows("polymarket_us_nfl.json", NFL)
    assert not any("1h" in x.market_id for x in rows)
    assert sum(skipped.values()) >= 1


def test_listing_is_dropped_when_rules_and_strike_disagree():
    ev = next(e for e in json.loads((FIX / "kalshi_events.json").read_text()) if e["series_ticker"] == "KXNFLRECYDS")
    ev["markets"][0]["floor_strike"] += 1
    rows, skipped = kalshi.parse_event(ev, NFL, KALSHI_TEAMS, resolve, Settings(), utcnow())
    assert skipped == {"Line in the rules text does not match the strike": 1}
    assert len(rows) == 2 * (len(ev["markets"]) - 1)


def test_polymarket_price_comes_from_quote_not_the_price_field():
    event = json.loads((FIX / "polymarket_us_nfl.json").read_text())
    m = next(m for m in event["markets"] if m["slug"].endswith("pos-6pt5") and "1h" not in m["slug"])
    rows = [x for x in pm_rows("polymarket_us_nfl.json", NFL)[0] if x.market_id == m["slug"]]
    total = sum(float(x.quote.best) for x in rows)
    assert 1.0 <= total < 1.05                                           # both sides can never cost under $1
    for side in m["marketSides"]:
        x = next(r for r in rows if (r.side == "long") == bool(side["long"]))
        assert float(x.quote.best) == pytest.approx(float(side["quote"]["value"]))


# -- order books --------------------------------------------------------------------------------
def test_kalshi_yes_is_bought_from_no_bids():
    q = kalshi.book_quote({"yes_dollars": [["0.38", "50"], ["0.40", "10"]],
                           "no_dollars": [["0.50", "70"], ["0.57", "20"]]}, "yes", utcnow(), None)
    assert [(float(a.price), float(a.qty)) for a in q.asks] == [(0.43, 20), (0.50, 70)]
    assert float(q.bid) == 0.40


def test_polymarket_short_is_bought_from_bids():
    book = {"bids": [{"px": {"value": "0.51"}, "qty": "30"}], "offers": [{"px": {"value": "0.52"}, "qty": "40"}]}
    short = polymarket_us.book_quote(book, False, utcnow(), None)
    assert (float(short.best), float(short.asks[0].qty), float(short.bid)) == (0.49, 30, 0.48)
    assert float(polymarket_us.book_quote(book, True, utcnow(), None).best) == 0.52


def test_empty_book_is_a_missing_quote_not_a_zero_price():
    assert kalshi.book_quote({"yes_dollars": [], "no_dollars": []}, "yes", utcnow(), None).best is None
    assert polymarket_us.book_quote({}, True, utcnow(), None).best is None


# -- words shown to the user --------------------------------------------------------------------
@pytest.mark.parametrize("prop,yes,text", [
    (Prop("NBA", "g", "player", 20, "x", "points"), True, "Ann Lee: 20 or more points"),
    (Prop("NBA", "g", "player", 20, "x", "points"), False, "Ann Lee: 19 or fewer points"),
    (Prop("NBA", "g", "player", 1, "x", "threes"), False, "Ann Lee: no made threes"),
    (Prop("NFL", "g", "margin", 7), True, "Home -6.5 (win by 7 or more)"),
    (Prop("NFL", "g", "margin", 7), False, "Away +6.5 (win, or lose by 6 or fewer)"),
    (Prop("NFL", "g", "total", 42), False, "Under 41.5 total points (41 or fewer)"),
])
def test_bets_in_plain_words(prop, yes, text):
    assert describe(Bet(prop, yes), Names("Home", "Away", "Ann Lee", "Home")) == text

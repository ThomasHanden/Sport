"""Whole scans against made-up exchanges: failed feeds, missing quotes, moving prices and labels."""
import pytest

from helpers import QB, WR, FakeModel, FakeVenue, flat_calibration, game, listing, player, quote
from sportscan import scan as scan_module
from sportscan.config import Settings
from sportscan.contracts import Bet, Prop, Terms
from sportscan.db import Store
from sportscan.explain import HeadToHead
from sportscan.http import FetchError
from sportscan.matchups import Request, Resolved
from sportscan.scan import Engine

G = game()
YARDS = player(G.game_id, WR, "receiving_yards", 60)           # the model gives this about 65%
PASSING = player(G.game_id, QB, "passing_yards", 200)
WIN = Prop("NFL", G.game_id, "winner", 1)
HALF = Terms(tie="half")


@pytest.fixture
def make(monkeypatch, tmp_path):
    """An engine whose feeds are FakeVenues and whose combos come from `combos`."""
    def build(kalshi=None, poly=None, settings=None, combos=(), calib=None, model=None, store=False):
        venues = {"kalshi": kalshi or FakeVenue("kalshi"), "polymarket_us": poly or FakeVenue("polymarket_us")}
        monkeypatch.setattr(scan_module, "FEEDS", venues)
        monkeypatch.setattr(scan_module.weather, "kickoff_weather", lambda c, g: (None, None))
        monkeypatch.setattr(scan_module.explain, "head_to_head", lambda *a: HeadToHead([], "", ""))
        monkeypatch.delenv("ODDS_API_KEY", raising=False)
        monkeypatch.setattr(scan_module.kalshi, "combo_listings", lambda *a: dict(seen=len(combos), markets=list(combos), complete=True, errors=0))
        monkeypatch.setattr(scan_module.kalshi, "refresh", venues["kalshi"].refresh)
        s = settings or Settings(draws=60, sims_per_draw=200)
        e = Engine(s, client=object(), store=Store(tmp_path / "t.sqlite3") if store else None, calib=calib or flat_calibration())
        monkeypatch.setattr(e, "model", lambda league: (model or FakeModel(), []))
        return e
    return build


def ready(g=G):
    return Resolved(Request(g.title), "ready", [g])


def run(engine, *games):
    return engine.scan([ready(g) for g in (games or (G,))])


def status(out, word):
    return [s for s in out.status if word in s.name]


# -- labels -------------------------------------------------------------------------------------
def test_a_cheap_price_is_a_lead_until_something_else_supports_it(make):
    rows = [listing(YARDS, True, 0.50, 0.48)]
    out = run(make(FakeVenue("kalshi", rows)))
    assert not out.singles
    assert [p.view.bet.prop for p in out.leads] == [YARDS]
    proven = {"families": {"receiving_yards": dict(picks=99, games=50, won=0.5, needed=0.4, proven=True)}}
    out = run(make(FakeVenue("kalshi", rows), calib=flat_calibration(NFL=proven)))
    assert [p.view.bet.prop for p in out.singles] == [YARDS] and not out.leads
    assert "beat Kalshi's prices" in out.singles[0].view.backing
    out = run(make(FakeVenue("kalshi", rows), settings=Settings(draws=60, sims_per_draw=200, require_support=False)))
    assert len(out.singles) == 1


def test_sportsbook_agreement_makes_it_a_buy(make):
    g = game(home_moneyline=-190.0, away_moneyline=170.0)                     # about 64% for the home side
    win = Prop("NFL", g.game_id, "winner", 1)
    out = run(make(FakeVenue("kalshi", [listing(win, True, 0.40, 0.38, terms=HALF)])), g)
    assert [p.view.bet.prop for p in out.singles] == [win]
    assert "Sportsbook odds agree" in out.singles[0].view.backing


def test_nothing_clears_returns_no_pick_and_lists_near_misses(make):
    out = run(make(FakeVenue("kalshi", [listing(YARDS, True, 0.64, 0.62)])))
    assert not out.singles and not out.leads and not out.quoted
    assert [p.view.best.evaluation.label for p in out.near] == ["Pass"]


def test_every_pick_answers_the_four_questions(make):
    out = run(make(FakeVenue("kalshi", [listing(YARDS, True, 0.50, 0.48)])))
    v = out.leads[0].view
    assert v.text == "Reid Catcher: 60 or more receiving yards"                # what
    assert "press Yes" in v.best.listing.where and v.best.listing.url          # where
    assert v.support and v.risk                                                # why, and why not
    assert v.best.evaluation.max_buy is not None                               # when to pass
    assert v.best.listing.quote.fetched_at is not None


def test_neighboring_lines_are_one_idea(make):
    rows = [listing(player(G.game_id, WR, "receiving_yards", k), True, ask, ask - .02) for k, ask in ((55, .57), (60, .50), (65, .42))]
    out = run(make(FakeVenue("kalshi", rows)))
    assert len(out.leads) == 1 and len(out.leads[0].view.also) == 2


# -- missing and failing data -------------------------------------------------------------------
def test_one_exchange_failing_does_not_stop_the_scan(make):
    out = run(make(FakeVenue("kalshi", error="Server error (503) after 5 tries"),
                   FakeVenue("polymarket_us", [listing(YARDS, True, 0.50, 0.48, venue="polymarket_us", terms=Terms(absent="fair_price"))])))
    bad = status(out, "Kalshi markets")[0]
    assert not bad.ok and "503" in bad.detail
    assert out.leads and out.leads[0].view.best.listing.venue == "polymarket_us"


def test_a_failed_order_book_is_never_recommended(make):
    class Broken(FakeVenue):
        def refresh(self, client, rows):
            raise FetchError("https://example.com", "Timed out after 5 tries")
    out = run(make(Broken("kalshi", [listing(YARDS, True, 0.50, 0.48)])))
    assert not out.singles and not out.leads
    assert not status(out, "order books")[0].ok


def test_a_market_with_no_offers_is_no_quote(make):
    rows = [listing(YARDS, True, 0.50, 0.48), listing(PASSING, True, 0.42, 0.40)]
    venue = FakeVenue("kalshi", rows, books={rows[1].market_id: quote(bid=0.40)})
    out = run(make(venue))
    labels = {v.bet.prop: v.best.evaluation.label for v in out.games[0].views}
    assert labels[PASSING] == "No quote"
    assert [p.view.bet.prop for p in out.leads] == [YARDS]


def test_quantity_comes_from_the_whole_book_not_the_top_price(make):
    rows = [listing(YARDS, True, 0.50, 0.48)]
    book = quote((0.50, 10), (0.66, 5000), bid=0.48)                           # only ten at the good price
    out = run(make(FakeVenue("kalshi", rows, books={rows[0].market_id: book})))
    assert not out.leads
    ev = out.games[0].views[0].best.evaluation
    assert ev.label == "Too thin" and "10 of 100" in ev.reason


def test_a_price_that_moves_during_the_scan_is_dropped_and_mentioned(make):
    rows = [listing(YARDS, True, 0.50, 0.48)]
    venue = FakeVenue("kalshi", rows)
    plain = venue.refresh

    def refresh(client, xs):
        venue.books = {} if venue.asked == 0 else {rows[0].market_id: quote((0.66, 5000), bid=0.64)}
        return plain(client, xs)
    venue.refresh = refresh
    out = run(make(venue))
    assert not out.leads and any("price moved" in x for x in out.dropped)


def test_a_model_failure_still_shows_the_exchanges(make):
    class NoInputs(FakeModel):
        def context(self, *a, **k):
            raise ValueError("No usable roster")
    out = run(make(FakeVenue("kalshi", [listing(YARDS, True, 0.50, 0.48)]), model=NoInputs()))
    g = out.games[0]
    assert g.error == "No usable roster" and g.listed["kalshi"] == 1
    assert not out.leads


def test_a_started_game_is_skipped_with_a_reason(make):
    out = run(make(), game(hours=-0.5))
    assert not out.games
    assert out.resolved[0].status == "skipped" and "started at" in out.resolved[0].reason


# -- settlement, players and repeatability ------------------------------------------------------
def test_contracts_that_settle_differently_never_share_a_row(make):
    a = listing(YARDS, True, 0.50, 0.48)
    b = listing(YARDS, True, 0.20, 0.18, venue="polymarket_us", terms=Terms(absent="loses"))
    out = run(make(FakeVenue("kalshi", [a]), FakeVenue("polymarket_us", [b])))
    assert [len(v.prices) for v in out.games[0].views] == [1, 1]


def test_the_same_contract_on_two_venues_uses_the_cheaper_one(make):
    a = listing(YARDS, True, 0.54, 0.52)
    b = listing(YARDS, True, 0.50, 0.48, venue="polymarket_us")
    v = run(make(FakeVenue("kalshi", [a]), FakeVenue("polymarket_us", [b]))).leads[0].view
    assert len(v.prices) == 2 and v.best.listing.venue == "polymarket_us"


def test_a_teammate_in_doubt_shows_the_forecast_both_ways(make):
    model = FakeModel(play=0.6, status="Questionable (Ankle)")
    out = run(make(FakeVenue("kalshi", [listing(PASSING, True, 0.42, 0.40)]), model=model))
    row = next(s for p in out.leads + out.near for s in p.view.scenarios if s["name"] == "Reid Catcher")
    assert row["active"]["p"] > row["out"]["p"] + 0.1


def test_marking_a_player_out_removes_those_props(make):
    e = make(FakeVenue("kalshi", [listing(YARDS, True, 0.50, 0.48)]))
    out = e.scan([ready()], overrides={WR: "out"})
    assert not out.leads and not out.games[0].views
    assert "Player is expected to sit out" in out.games[0].unsupported["kalshi"]


def test_the_same_inputs_give_the_same_forecast(make):
    a, b = (run(make(FakeVenue("kalshi", [listing(YARDS, True, 0.50, 0.48)]))) for _ in range(2))
    assert a.games[0].inputs_hash == b.games[0].inputs_hash
    assert a.leads[0].view.view == b.leads[0].view.view


def test_the_fingerprint_changes_with_any_input(make):
    prints = [run(make(model=FakeModel(**person))).games[0].inputs_hash for person in ({}, {"trate": 0.2}, {"trate": 0.21}, {"play": 0.9})]
    assert len(set(prints)) == 4


def test_the_price_being_judged_never_changes_the_forecast(make):
    a, b = (run(make(FakeVenue("kalshi", [listing(YARDS, True, ask, ask - .02)]))) for ask in (0.20, 0.60))
    assert a.games[0].views[0].view.p == b.games[0].views[0].view.p


# -- parlays ------------------------------------------------------------------------------------
def combo(rows, ask="0.0500", size="500.00"):
    return {"ticker": "KXMVE-1", "mve_selected_legs": [{"market_ticker": x.market_id, "side": x.side} for x in rows], "yes_ask_dollars": ask,
            "yes_ask_size_fp": size, "rules_primary": "", "title": "combo"}


def test_a_live_combo_on_these_games_is_priced(make):
    rows = [listing(YARDS, True, 0.63, 0.61, market="KXREC-G1-A"), listing(PASSING, True, 0.55, 0.53, market="KXPASS-G1-B")]
    venue = FakeVenue("kalshi", rows, books={"KXMVE-1": quote((0.10, 500), bid=0.08)})
    out = run(make(venue, combos=[combo(rows, "0.1000")]))
    assert len(out.quoted) == 1
    p = out.quoted[0]
    assert p.evaluation.avg_price == pytest.approx(0.10)
    assert p.label == "Buy" and p.joint.p > p.joint.product


def test_combos_without_an_offer_or_outside_the_scan_are_left_out(make):
    rows = [listing(YARDS, True, 0.63, 0.61, market="KXREC-G1-A"), listing(PASSING, True, 0.55, 0.53, market="KXPASS-G1-B")]
    other = listing(YARDS, True, 0.5, 0.48, market="KXREC-OTHER-A")
    out = run(make(FakeVenue("kalshi", rows), combos=[combo(rows, "0.0000", "0.00"), combo([rows[0], other])]))
    assert not out.quoted
    assert out.parlay_info["in_games"] == 1 and out.parlay_info["with_offer"] == 0


def test_a_failed_combo_search_is_reported_and_ideas_still_appear(make, monkeypatch):
    rows = [listing(YARDS, True, 0.50, 0.48, market="KXREC-G1-A"), listing(PASSING, True, 0.40, 0.38, market="KXPASS-G1-B")]
    e = make(FakeVenue("kalshi", rows))

    def fail(*a):
        raise FetchError("https://example.com", "Rate limited (429) after 5 tries")
    monkeypatch.setattr(scan_module.kalshi, "combo_listings", fail)
    out = run(e)
    assert not status(out, "Kalshi combos")[0].ok
    assert out.ideas and all(p.label == "Unpriced idea" for p in out.ideas)


def test_a_lead_far_above_the_price_is_set_aside(make):
    out = run(make(FakeVenue("kalshi", [listing(YARDS, True, 0.20, 0.18), listing(PASSING, True, 0.42, 0.40)])))
    assert [p.view.bet.prop for p in out.far] == [YARDS]
    assert [p.view.bet.prop for p in out.leads] == [PASSING]
    assert YARDS not in [x.bet.prop for p in out.ideas for x in p.legs]


def test_leads_that_hinge_on_a_doubtful_player_come_last(make):
    total = Prop("NFL", G.game_id, "total", 30)                                # holds whoever plays
    model = FakeModel(play=0.6, status="Questionable (Ankle)")
    rows = [listing(PASSING, True, 0.38, 0.36), listing(total, True, 0.68, 0.66)]
    out = run(make(FakeVenue("kalshi", rows), model=model))
    assert {p.view.bet.prop: bool(p.view.hinges_on) for p in out.leads} == {PASSING: True, total: False}
    assert [p.view.bet.prop for p in out.leads] == [total, PASSING]

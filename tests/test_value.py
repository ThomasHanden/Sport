"""What each side of a contract is worth, and what counts as support besides the model."""
import pytest

from helpers import FAIR, QB, WR, flat_calibration, game, listing, player, simulate
from sportscan.config import Settings
from sportscan.contracts import Bet, Prop, Terms
from sportscan.feeds.odds import Benchmark
from sportscan.models.common import PlayerInfo
from sportscan.value import Forecaster, backing, payouts, price_listing

S = Settings()
G = game()
SIM = simulate(120, 250)
WIN = Prop("NFL", G.game_id, "winner", 1)
YARDS = player(G.game_id, WR, "receiving_yards", 70)


def fc(marks=(), settings=S, calib=None, sim=SIM):
    return Forecaster(sim, calib or flat_calibration(), settings, marks)


def mark(prop, p):
    return Benchmark(prop, p, "test", "line", 1, None)


def test_both_sides_add_to_one_and_ranges_mirror():
    f = fc()
    a, b = f.view(Bet(YARDS, True, FAIR)), f.view(Bet(YARDS, False, FAIR))
    assert a.p + b.p == pytest.approx(1)
    assert a.low + b.high == pytest.approx(1)


def test_a_tie_belongs_to_neither_side():
    f = fc()
    a, b = f.view(Bet(WIN, True, Terms(tie="half"))), f.view(Bet(WIN, False, Terms(tie="half")))
    assert a.half == b.half == pytest.approx(float(SIM.ties().mean()))
    assert a.p + b.p + a.half == pytest.approx(1)


def test_sportsbook_number_caps_the_low_end_but_not_the_forecast():
    plain, checked = fc().view(Bet(WIN, True)), fc([mark(WIN, 0.40)]).view(Bet(WIN, True))
    assert checked.p == plain.p
    assert checked.low == pytest.approx(0.40 * (1 - plain.half))                 # a tie refunds at a sportsbook and pays half here
    assert checked.independent
    off = fc([mark(WIN, 0.40)], Settings(benchmark_guard=False)).view(Bet(WIN, True))
    assert off.low == plain.low


def test_a_reworked_player_forecast_is_not_independent():
    v = fc([mark(WIN, 0.40)]).view(Bet(YARDS, True, FAIR))
    assert v.benchmark is not None and not v.independent


def test_the_sportsbook_check_says_where_its_number_came_from():
    alternate = Prop("NFL", G.game_id, "margin", 7)
    f = fc([mark(WIN, 0.40)])
    exact, implied, own = (f.view(Bet(p, True, FAIR)).benchmark_text for p in (WIN, alternate, YARDS))
    assert "implied by line with the bookmaker margin removed" in exact
    assert "sportsbook spread and total" in implied
    assert "model's own forecast" in own and "No sportsbook price" in own and "margin removed" not in own


def test_sportsbook_support_must_clear_the_price_too():
    f = fc([mark(YARDS, 0.50)])
    v = f.view(Bet(YARDS, True, FAIR))
    cheap, dear = (price_listing(v, listing(YARDS, True, ask, ask - 0.02), S, True).evaluation for ask in (0.40, 0.49))
    assert "50%" in backing(v, cheap, flat_calibration(), S)
    assert backing(v, dear, flat_calibration(), S) == ""


def test_a_market_with_a_winning_record_is_support_and_an_unproven_one_is_not():
    rec = dict(picks=200, games=60, won=0.55, needed=0.45, edge=0.08, edge_low=0.03)
    v = fc().view(Bet(YARDS, True, FAIR))
    ev = price_listing(v, listing(YARDS, True, 0.30, 0.28), S, True).evaluation
    yes = flat_calibration(NFL={"families": {"receiving_yards": dict(rec, proven=True)}})
    no = flat_calibration(NFL={"families": {"receiving_yards": dict(rec, proven=False)}})
    assert "won 55% and needed 45%" in backing(v, ev, yes, S)
    assert backing(v, ev, no, S) == ""


@pytest.mark.parametrize("rule,yes,expected", [("loses", True, "lower"), ("loses", False, "higher")])
def test_a_player_who_may_sit_changes_the_value_when_absence_settles_no(rule, yes, expected):
    sim = simulate(120, 250)
    sim.info[WR] = PlayerInfo(WR, "Reid Catcher", "JAX", "WR", 0.7, "Questionable", {})
    terms = Terms(absent=rule)
    v = fc(sim=sim).view(Bet(YARDS, yes, terms))
    best, _ = payouts(v, None)
    assert (best.win < v.p) if expected == "lower" else (best.win > v.p)


def test_a_refund_for_sitting_out_is_not_counted_as_profit():
    sim = simulate(120, 250)
    sim.info[WR] = PlayerInfo(WR, "Reid Catcher", "JAX", "WR", 0.5, "Questionable", {})
    sure, maybe = (fc(sim=x).view(Bet(YARDS, True, FAIR)) for x in (SIM, sim))
    a, b = (price_listing(v, listing(YARDS, True, 0.30, 0.28), S, True).evaluation for v in (sure, maybe))
    assert 0 < b.net < a.net


def test_expected_to_sit_is_never_active():
    sim = simulate(20, 50, force={WR: False})
    assert sim.mask(YARDS).sum() == 0
    assert sim.mask(player(G.game_id, QB, "passing_yards", 200)).all()

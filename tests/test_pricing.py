"""Fee math, book walking, the spec's pricing test and buy-up-to prices."""
import datetime as dt
from decimal import Decimal as D

import pytest

from sportscan.pricing import (COMBO_FEE_CHANGE, FlatFee, KalshiFee, Level, Payout, PolymarketIntlFee,
                               PolymarketUSFee, Quote, Ticks, cost_per_contract, devig, evaluate, implied,
                               levels, max_buy_price, walk)
from sportscan.timeutil import utcnow

BEFORE = COMBO_FEE_CHANGE - dt.timedelta(hours=1)


def quote(*pairs, bid=None):
    return Quote(asks=levels(pairs), fetched_at=utcnow(), bid=D(str(bid)) if bid else None)


# -- the pricing test from the spec -------------------------------------------------------------
def test_60_percent_at_54_cents_with_1_cent_fee_makes_5_cents():
    p = Payout(win=0.60)
    ev = evaluate(p, p, quote((0.54, 1000)), 100, FlatFee(D("0.01")), min_edge=0.02)
    assert ev.net == pytest.approx(0.05)
    assert ev.break_even == pytest.approx(0.55)
    assert ev.label == "Buy"


def test_60_percent_at_62_cents_with_1_cent_fee_loses_3_cents_and_is_a_pass():
    p = Payout(win=0.60)
    ev = evaluate(p, p, quote((0.62, 1000)), 100, FlatFee(D("0.01")), min_edge=0.02)
    assert ev.net == pytest.approx(-0.03)
    assert ev.label == "Pass"


# -- Kalshi -------------------------------------------------------------------------------------
def test_kalshi_documented_broker_fill():
    # docs: revenue -$0.055000, model fee $0.00363825, non-direct member -> balance moves exactly $0.06
    fill = Level(D("0.055"), D(1))
    fee = KalshiFee(precision=D("0.01"), rate=D("0.00363825") / (D("0.055") * D("0.945"))).order_fee([fill])
    assert fee == D("0.005")


def test_kalshi_100_contracts_at_50_cents():
    assert KalshiFee().order_fee([Level(D("0.50"), D(100))]) == D("1.75")


def test_kalshi_rounding_is_shared_across_fills():
    fees = KalshiFee(precision=D("0.01"))
    many = fees.order_fee([Level(D("0.37"), D(1))] * 50)
    one = fees.order_fee([Level(D("0.37"), D(50))])
    assert one <= many <= one + D("0.01")


def test_kalshi_multiplier_scales_fee():
    f = [Level(D("0.40"), D(100))]
    assert KalshiFee(multiplier=D("0.5")).order_fee(f) == KalshiFee().order_fee(f) / 2


# -- Polymarket US (examples from docs.polymarket.us/fees) --------------------------------------
@pytest.mark.parametrize("price,fee", [("0.10", "0.63"), ("0.65", "1.58"), ("0.30", "1.46"), ("0.50", "1.74"),
                                       ("0.01", "0.07"), ("0.25", "1.30")])
def test_polymarket_us_published_table(price, fee):
    assert PolymarketUSFee(theta=D("0.0695")).order_fee([Level(D(price), D(100))]) == D(fee)


@pytest.mark.parametrize("price,fee", [("0.10", "1.02"), ("0.25", "1.78"), ("0.01", "0.13"), ("0.31", "1.91")])
def test_polymarket_us_published_combo_table(price, fee):
    model = PolymarketUSFee(theta=D("0.0695"), combo=True, at=BEFORE)
    assert model.order_fee([Level(D(price), D(100))]) == D(fee)


def test_polymarket_us_combo_fee_rises_on_dec_17():
    fill = [Level(D("0.90"), D(100))]
    old = PolymarketUSFee(combo=True, at=BEFORE).order_fee(fill)
    new = PolymarketUSFee(combo=True, at=COMBO_FEE_CHANGE).order_fee(fill)
    extra = D("0.60") * D("0.9") ** 8 * 100 * D("0.9") * D("0.1")
    assert abs((new - old) - extra) <= D("0.01")


def test_polymarket_us_many_small_fills_never_cost_more_than_one_big_one():
    model = PolymarketUSFee(theta=D("0.11"))
    assert model.order_fee([Level(D("0.45"), D(1))] * 100) <= model.order_fee([Level(D("0.45"), D(100))])


def test_polymarket_international_table():
    assert PolymarketIntlFee().order_fee([Level(D("0.50"), D(100))]) == D("1.25000")
    assert PolymarketIntlFee().order_fee([Level(D("0.30"), D(100))]) == D("1.05000")


# -- depth --------------------------------------------------------------------------------------
def test_walking_the_book_uses_every_level_needed():
    fill = walk(levels([(0.42, 60), (0.40, 30), (0.45, 500)]), 100)
    assert [(f.price, f.qty) for f in fill.fills] == [(D("0.4"), D(30)), (D("0.42"), D(60)), (D("0.45"), D(10))]
    assert fill.avg_price == D("0.417")
    assert fill.worst_price == D("0.45")


def test_good_top_price_without_the_size_is_too_thin():
    p = Payout(win=0.50)
    ev = evaluate(p, p, quote((0.40, 5), (0.55, 1000)), 100, KalshiFee(), min_edge=0.02)
    assert ev.top_price == pytest.approx(0.40)
    assert ev.label == "Too thin" and not ev.is_buy
    assert ev.max_buy_size == 5
    assert "5 of 100" in ev.reason


def test_a_buy_never_costs_more_than_its_own_limit():
    """The average can clear the edge while the last contracts do not. That is not a buy."""
    p = Payout(win=0.655)
    ev = evaluate(p, p, quote((0.61, 70), (0.62, 500)), 100, KalshiFee(), min_edge=0.02)
    assert ev.max_buy == pytest.approx(0.61)
    assert ev.avg_price == pytest.approx(0.613) and ev.net_low >= 0.02      # the average looks fine
    assert ev.label == "Too thin" and "70 of 100" in ev.reason
    full = evaluate(p, p, quote((0.61, 100), (0.62, 500)), 100, KalshiFee(), min_edge=0.02)
    assert full.is_buy and full.worst_price <= full.max_buy


def test_too_few_contracts_is_not_a_buy():
    p = Payout(win=0.70)
    ev = evaluate(p, p, quote((0.40, 30)), 100, KalshiFee(), min_edge=0.02)
    assert ev.label == "Too thin"
    assert "30 of 100" in ev.reason


# -- missing quotes -----------------------------------------------------------------------------
@pytest.mark.parametrize("q", [None, Quote(asks=[], fetched_at=utcnow())])
def test_missing_quote_is_labelled_and_still_gets_a_price_limit(q):
    p = Payout(win=0.60)
    ev = evaluate(p, p, q, 100, KalshiFee(), min_edge=0.02)
    assert ev.label == "No quote"
    assert ev.net is None and ev.avg_price is None
    assert 0.5 < ev.max_buy < 0.58


def test_impossible_levels_are_dropped():
    assert levels([(0, 100), (1, 50), (0.5, 0)]) == []


# -- buy up to ----------------------------------------------------------------------------------
@pytest.mark.parametrize("fees", [KalshiFee(), KalshiFee(precision=D("0.01")), PolymarketUSFee(), PolymarketIntlFee()])
@pytest.mark.parametrize("value", [0.08, 0.31, 0.55, 0.93])
def test_buy_up_to_is_the_last_price_that_clears_the_edge(fees, value):
    ticks = Ticks.uniform("0.005")
    cap = max_buy_price(value, 100, fees, ticks, 0.02)
    assert value - float(cost_per_contract(cap, 100, fees)) >= 0.02 - 1e-9
    assert value - float(cost_per_contract(cap + D("0.005"), 100, fees)) < 0.02


def test_buying_at_the_limit_is_a_buy_and_one_tick_higher_is_a_pass():
    p = Payout(win=0.60)
    cap = evaluate(p, p, None, 100, KalshiFee(), 0.02).max_buy
    assert evaluate(p, p, quote((cap, 1000)), 100, KalshiFee(), 0.02).label == "Buy"
    assert evaluate(p, p, quote((cap + 0.01, 1000)), 100, KalshiFee(), 0.02).label == "Pass"


def test_no_price_is_worth_paying_when_value_is_below_the_edge():
    assert max_buy_price(0.015, 100, KalshiFee(), Ticks(), 0.02) is None


# -- ties and players who sit -------------------------------------------------------------------
def test_tie_pays_half():
    p = Payout(win=0.50, half=0.02)
    assert p.value == pytest.approx(0.51)
    assert p.break_even(0.51) == pytest.approx(0.50)


def test_a_player_who_may_sit_shrinks_the_edge_rather_than_losing_the_stake():
    sure = Payout(win=0.60)
    maybe = Payout(win=0.60, action=0.5, void=0.50)
    assert maybe.value == pytest.approx(0.55)
    assert maybe.break_even(maybe.value) == pytest.approx(0.60)
    assert sure.value > maybe.value > 0.50


# -- sportsbook odds ----------------------------------------------------------------------------
def test_devig_removes_the_margin():
    assert implied(-110) == pytest.approx(0.5238, abs=1e-4)
    assert devig(-110, -110) == pytest.approx(0.5)
    p = devig(-290, 237)
    assert devig(237, -290) == pytest.approx(1 - p, abs=1e-6)
    assert 0.5 < p < implied(-290)

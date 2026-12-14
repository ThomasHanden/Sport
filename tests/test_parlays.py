"""Joint chances: shared plays, independent games, and what a combination is worth."""
import numpy as np
import pytest

from helpers import QB, WR, flat_calibration, game, listing, player, quote, simulate
from sportscan import parlays
from sportscan.config import Settings
from sportscan.contracts import Bet, Prop
from sportscan.parlays import make_leg, price_parlay, set_chances, value_from_prices
from sportscan.value import Forecaster

S = Settings()
G1, G2 = game(), game("2026_15_GB_CHI", "CHI", "GB")
FC = {g.game_id: Forecaster(simulate(120, 250, seed, home=g.home.code, away=g.away.code), flat_calibration(), S) for g, seed in ((G1, 1), (G2, 2))}


def leg(g, subject, stat, k, yes=True, ask=None, bid=None):
    x = listing(player(g.game_id, subject, stat, k), yes, ask, bid)
    return make_leg(g, x, "{} {} {}".format(subject, k, stat), FC[g.game_id])


def joint(*legs):
    return parlays.joint_probability([(FC[x.game.game_id], x.bet) for x in legs], S)


# -- joint probability --------------------------------------------------------------------------
def test_quarterback_and_his_receiver_win_together_more_than_the_product_says():
    qb, wr = leg(G1, QB, "passing_yards", 240), leg(G1, WR, "receiving_yards", 75)
    j = joint(qb, wr)
    assert j.same_game
    assert j.p > j.product * 1.15
    assert j.p <= min(qb.p, wr.p)


def test_the_joint_chance_is_the_share_of_simulated_games_where_both_happen():
    qb, wr = leg(G1, QB, "passing_yards", 240), leg(G1, WR, "receiving_yards", 75)
    sim = FC[G1.game_id].sim
    both = (sim.players[QB]["passing_yards"] >= 240) & (sim.players[WR]["receiving_yards"] >= 75)
    assert joint(qb, wr).p == pytest.approx(both.mean(), abs=0.005)


def test_opposite_sides_of_the_same_plays_win_together_less_often():
    j = joint(leg(G1, QB, "passing_yards", 240), leg(G1, WR, "receiving_yards", 75, yes=False))
    assert j.p < j.product * 0.9


def test_different_games_are_multiplied():
    a, b = leg(G1, QB, "passing_yards", 240), leg(G2, WR, "receiving_yards", 75)
    j = joint(a, b)
    assert not j.same_game
    assert j.p == pytest.approx(a.p * b.p, rel=1e-6)


def test_three_legs_multiply_only_across_games():
    qb, wr, other = leg(G1, QB, "passing_yards", 240), leg(G1, WR, "receiving_yards", 75), leg(G2, QB, "passing_yards", 240)
    assert joint(qb, wr, other).p == pytest.approx(joint(qb, wr).p * other.p, rel=1e-6)


def test_range_contains_the_estimate_and_widens_with_more_legs():
    qb, wr, other = leg(G1, QB, "passing_yards", 240), leg(G1, WR, "receiving_yards", 75), leg(G2, QB, "passing_yards", 240)
    two, three = joint(qb, wr), joint(qb, wr, other)
    assert two.low < two.p < two.high
    assert (three.high - three.low) / three.p > (two.high - two.low) / two.p


def test_legs_that_never_happen_together_explain_why_there_is_no_estimate():
    p = price_parlay([leg(G1, QB, "passing_yards", 900), leg(G1, WR, "receiving_yards", 75)], None, FC, S)
    assert p.joint is None and p.label == "No estimate"
    assert "almost never win together" in p.reason


def test_dependency_is_named():
    p = price_parlay([leg(G1, QB, "passing_yards", 240), leg(G1, WR, "receiving_yards", 75)], None, FC, S)
    assert "same throws" in p.joint.dependency
    p = price_parlay([leg(G1, QB, "passing_yards", 240), leg(G2, QB, "passing_yards", 240)], None, FC, S)
    assert "different games" in p.joint.dependency


# -- value from the legs' own prices ------------------------------------------------------------
def test_set_chances_hits_each_target_and_keeps_the_link():
    t = np.array([[40.0, 10.0], [15.0, 35.0]])
    odds = lambda a: a[0, 0] * a[1, 1] / (a[0, 1] * a[1, 0])
    both = set_chances(t, [0.3, 0.6])
    table = np.array([[1 - 0.3 - 0.6 + both, 0.6 - both], [0.3 - both, both]])
    assert odds(table) == pytest.approx(odds(t), rel=1e-4)
    assert 0.3 * 0.6 < both < 0.3


def test_set_chances_on_unrelated_legs_is_the_product():
    assert set_chances(np.outer([0.5, 0.5], [0.4, 0.6]), [0.2, 0.7]) == pytest.approx(0.14, abs=1e-6)


def test_legs_prices_need_two_sides():
    one = leg(G1, QB, "passing_yards", 240, ask=0.5)                       # an offer but no bid
    two = leg(G1, WR, "receiving_yards", 75, ask=0.5, bid=0.48)
    assert value_from_prices([one, two], FC) == (None, None)


def test_value_from_prices_uses_prices_for_the_level_and_the_model_for_the_link():
    legs = [leg(G1, QB, "passing_yards", 240, ask=0.42, bid=0.40), leg(G1, WR, "receiving_yards", 75, ask=0.42, bid=0.40)]
    fair, cautious = value_from_prices(legs, FC)
    assert 0.41 * 0.41 < fair < 0.41
    assert cautious < fair


# -- labels -------------------------------------------------------------------------------------
def combo(legs, ask, bid=None, size=5000):
    return listing(Prop("NFL", "combo", "total", 1), True, ask, bid, size, market="COMBO")


def priced(legs, ask, settings=S, **kw):
    return price_parlay(legs, combo(legs, ask, **kw), FC, settings)


def test_without_a_quote_it_is_an_unpriced_idea_with_a_highest_price():
    p = price_parlay([leg(G1, QB, "passing_yards", 240), leg(G1, WR, "receiving_yards", 75)], None, FC, S)
    assert p.label == "Unpriced idea"
    assert p.evaluation is None
    assert 0 < p.worth < p.joint.p
    assert p.limit(False) == p.worth and p.limit(True) is None               # these legs have no prices of their own


def test_the_limit_on_an_idea_is_the_more_cautious_valuation():
    legs = [leg(G1, QB, "passing_yards", 240, ask=0.22, bid=0.20), leg(G1, WR, "receiving_yards", 75, ask=0.30, bid=0.28)]
    p = price_parlay(legs, None, FC, S)
    assert p.worth_prices < p.worth and p.limit(True) == p.worth_prices


def test_buy_needs_the_legs_own_prices_to_agree():
    p_qb, p_wr = (FC[G1.game_id].sim.players[k][s] for k, s in ((QB, "passing_yards"), (WR, "receiving_yards")))
    q, w = float((p_qb >= 240).mean()), float((p_wr >= 75).mean())
    agree = [leg(G1, QB, "passing_yards", 240, ask=round(q + .01, 2), bid=round(q - .01, 2)), leg(G1, WR, "receiving_yards", 75, ask=round(w + .01, 2), bid=round(w - .01, 2))]
    cheap = [leg(G1, QB, "passing_yards", 240, ask=0.12, bid=0.10), leg(G1, WR, "receiving_yards", 75, ask=0.12, bid=0.10)]
    ask = 0.04
    assert priced(agree, ask).label == "Buy"
    assert "legs' own prices also" in priced(agree, ask).reason
    lead = priced(cheap, ask)
    assert lead.label == "Model lead"
    assert priced(cheap, ask, Settings(require_support=False)).label == "Buy"


def test_a_dear_combo_is_a_pass_and_a_missing_book_is_no_quote():
    legs = [leg(G1, QB, "passing_yards", 240), leg(G1, WR, "receiving_yards", 75)]
    assert priced(legs, 0.80).label == "Pass"
    none = combo(legs, None)
    none.quote = quote()
    assert price_parlay(legs, none, FC, S).label == "No quote"
    assert priced(legs, 0.04, size=3).label == "Too thin"


def test_ideas_never_repeat_a_player_and_always_carry_a_limit():
    from sportscan.value import BetView, price_listing
    views = []
    for g in (G1, G2):
        for who, stat, k in ((QB, "passing_yards", 230), (QB, "passing_yards", 240), (WR, "receiving_yards", 70)):
            x = listing(player(g.game_id, who, stat, k), True, 0.10, 0.08)
            v = FC[g.game_id].view(x.bet)
            views.append((g, BetView(v, "{} {}".format(who, k), [price_listing(v, x, S, True)])))
    found = parlays.ideas(views, FC, S)
    assert found
    for p in found:
        slots = [(x.bet.prop.game_id, x.bet.prop.subject) for x in p.legs]
        assert len(set(slots)) == len(slots)
        assert p.label == "Unpriced idea" and p.worth is not None
        assert Bet(p.legs[0].bet.prop, True, p.legs[0].bet.terms) == p.legs[0].bet

"""Tests never see the future, and a lucky market is not mistaken for a good one."""
import numpy as np
import pandas as pd
import pytest

from sportscan.config import Settings
from sportscan.models import backtest as bt
from sportscan.models.build import fit, walk_forward
from sportscan.models.nba import injury_tag
from sportscan.models.past_prices import steady, summarize_test
import datetime as dt


def rows(n_games, true_shift, seed, prefix, per=30, family="NFL:receptions"):
    """Forecasts that are off by `true_shift` on the log-odds scale."""
    rng = np.random.default_rng(seed)
    p = rng.uniform(0.1, 0.9, (n_games, per))
    z = np.log(p / (1 - p)) + true_shift
    y = rng.random((n_games, per)) < 1 / (1 + np.exp(-z))
    ids = np.repeat(["{}{:04d}".format(prefix, i) for i in range(n_games)], per)
    return pd.DataFrame(dict(family=family, game_id=ids, p=p.ravel(), y=y.ravel().astype(float), line=1))


# -- corrections --------------------------------------------------------------------------------
def test_the_correction_finds_a_real_bias_but_ignores_a_handful_of_games():
    many, few = rows(400, 0.3, 1, "a"), rows(4, 0.3, 2, "b")
    one = lambda f: bt.fit_correction(f["p"].values, f["y"].values, f["game_id"].values)
    assert one(many)[1] == pytest.approx(0.3, abs=0.08)
    assert abs(one(few)[1]) < 0.15


def test_the_correction_uses_only_earlier_games():
    old, future = rows(200, 0.3, 1, "a"), rows(200, -3.0, 2, "z")
    both = pd.concat([old, future], ignore_index=True)
    clock = {g: 2025.0 + i / 1000 for i, g in enumerate(old["game_id"].unique())}
    clock.update({g: 2026.0 + i / 1000 for i, g in enumerate(future["game_id"].unique())})
    assert fit(both, clock, 2026.0) == fit(old, clock, 2026.0)


def test_walk_forward_scores_each_block_before_learning_from_it():
    tune, test = rows(200, 0.0, 1, "a"), rows(200, 0.3, 2, "t")
    order = sorted(test["game_id"].unique())
    clock = {g: 2025.0 + i / 1000 for i, g in enumerate(tune["game_id"].unique())}
    clock.update({g: 2026.0 + i / 1000 for i, g in enumerate(order)})
    scored, stages, final = walk_forward(tune, test, clock, blocks=4)
    assert len(scored) == len(test) and len(stages) == 4
    first = scored[scored["game_id"].isin(order[:40])]
    changed = test.copy()
    late = changed["game_id"].isin(order[100:])
    changed.loc[late, "y"] = 1 - changed.loc[late, "y"]                      # rewrite the future
    again = walk_forward(tune, changed, clock, blocks=4)[0]
    assert np.allclose(first["p"], again[again["game_id"].isin(order[:40])]["p"])
    assert stages[-1][1]["NFL:receptions"]["shift"] > stages[0][1]["NFL:receptions"]["shift"]
    assert final["NFL:receptions"]["error"] >= 0.015


# -- the test against real prices ---------------------------------------------------------------
def test_one_lucky_market_among_many_is_not_proven():
    lucky = {"m{}".format(i): dict(won=0.45, needed=0.45, se=0.06, picks=60, games=40) for i in range(12)}
    lucky["m0"]["won"] = 0.56
    assert not any(g["proven"] for g in steady(lucky).values())


def test_a_strong_record_over_many_games_is_proven():
    groups = {"m{}".format(i): dict(won=0.45, needed=0.45, se=0.02, picks=400, games=120) for i in range(6)}
    groups["m0"]["won"] = 0.60
    out = steady(groups)
    assert out["m0"]["proven"] and not out["m1"]["proven"]


def test_the_price_test_applies_the_apps_rule_and_fees():
    n = 60
    base = dict(league="NFL", kind="player", stat="receptions", player="", absent="fair_price", buy_yes=True, over=True, sd=0.05, play=1.0)
    start = pd.Timestamp("2026-11-01T18:00:00Z")
    f = []
    for i in range(n):
        for subject, p, ask, paid in (("a", 0.60, 0.40, float(i % 2)), ("b", 0.42, 0.40, 1.0)):          # only the first clears
            f.append(dict(base, game_id="g{}".format(i), start=start + pd.Timedelta(days=i % 30), ticker="{}{}".format(subject, i), subject=subject, threshold=5, p=p,
                          low=p - 0.05, low_checked=p - 0.05, paid=paid, ask3=ask, mid3=ask - 0.01))
    out = summarize_test(pd.DataFrame(f), "NFL", Settings())
    assert out["picks"]["picks"] == n and out["games"] == n
    assert out["picks"]["won"] == pytest.approx(0.5)
    assert out["picks"]["needed"] == pytest.approx(0.40 + 0.07 * 0.4 * 0.6, abs=1e-4)
    assert [(g["above"], g["upto"]) for g in out["gaps"]] == [(0.12, 0.20)]
    assert "return" not in out["picks"] and "profit" not in out["picks"]


# -- injury notes -------------------------------------------------------------------------------
@pytest.mark.parametrize("status,fantasy,comment,tag", [
    ("Out", "OUT", "Smith (knee) is out for Monday's game.", "out"),
    ("Day-To-Day", "GTD", "Smith (ankle) is questionable for Monday's game.", "questionable"),
    ("Day-To-Day", "GTD", "Smith is probable for Monday's game.", "probable"),
    ("Day-To-Day", "GTD", "Smith is doubtful for Monday's game.", "doubtful"),
    ("Day-To-Day", "GTD", "Smith has been ruled out for Monday's game.", "out"),
    ("Out", "OUT", "Smith (ankle) is out for Sunday's game.", "unclear")])
def test_injury_notes(status, fantasy, comment, tag):
    assert injury_tag(status, fantasy, comment, None, dt.date(2026, 12, 14)) == tag


def test_resting_yesterday_is_not_an_injury_today():
    assert injury_tag("Out", "OUT", "Smith is out for Sunday's game (rest).", None, dt.date(2026, 12, 14), "Rest") == "rested"

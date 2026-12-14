"""The record: only what was saved before a game counts, and only recorded prices earn a return."""
import datetime as dt

import pytest

from sportscan import track
from sportscan.db import Store
from sportscan.timeutil import iso, utcnow

NOW = utcnow()


def pick(kind="single", made=-30, start=-26, market="M1", price=0.40, fee=1.68, qty=100, p=0.55, legs=None):
    hours = lambda h: iso(NOW + dt.timedelta(hours=h))
    return dict(scan_id="s", game_key="NFL:g", made_at=hours(made), start_utc=hours(start), type=kind, label="Buy", bet="bet", venue="kalshi", market_id=market,
                side="yes", url="", qty=qty, filled=float(qty) if price else None, avg_price=price, fee=fee if price else None, p=p, p_low=p - .1, p_high=p + .1,
                net=0.1, net_low=0.03, max_buy=0.45, quote_time=hours(made), legs=legs, family="NFL:receptions", settled_at=None, payout=None, pnl=None, result=None)


@pytest.fixture
def store(tmp_path):
    return Store(tmp_path / "t.sqlite3")


@pytest.fixture
def results(monkeypatch):
    paid = {}
    monkeypatch.setattr(track, "settled_value", lambda client, venue, market, side: paid.get(market))
    return paid


def test_profit_uses_the_recorded_price_size_and_fee(store, results):
    results.update(M1=1.0, M2=0.0)
    store.insert("picks", [pick(), pick(market="M2")])
    assert track.grade(store, None)["settled"] == 2
    by = {r["market_id"]: r for r in store.query("SELECT * FROM picks")}
    assert by["M1"]["pnl"] == pytest.approx(100 * 0.60 - 1.68) and by["M1"]["result"] == "won"
    assert by["M2"]["pnl"] == pytest.approx(-40 - 1.68) and by["M2"]["result"] == "lost"


def test_a_refund_is_not_a_win_or_a_loss(store, results):
    results.update(M1=0.42)
    store.insert("picks", [pick()])
    track.grade(store, None)
    row = store.query("SELECT * FROM picks")[0]
    assert row["result"] == "refunded or split" and row["pnl"] == pytest.approx(100 * 0.02 - 1.68)


def test_open_and_recent_games_wait(store, results):
    store.insert("picks", [pick(), pick(market="M2", made=-2, start=-1)])
    got = track.grade(store, None)
    assert got["checked"] == 1 and got["open"] == 1 and got["settled"] == 0


def test_a_pick_saved_after_the_start_never_counts(store, results):
    results.update(M1=1.0)
    store.insert("picks", [pick(made=-25, start=-26)])
    track.grade(store, None)
    assert track.record(store)["settled"] == 0


def test_the_first_price_saved_is_the_one_that_counts(store, results):
    results.update(M1=1.0)
    store.insert("picks", [pick(made=-30, price=0.40), pick(made=-28, price=0.20)])
    track.grade(store, None)
    rec = track.record(store)
    assert rec["settled"] == 1
    assert rec["returns"].iloc[0]["cost"] == pytest.approx(41.68)


def test_an_idea_without_a_price_gets_a_result_but_no_return(store, results):
    results.update(A=1.0, B=1.0)
    legs = [dict(text="x", venue="kalshi", market_id=m, side="yes") for m in "AB"]
    store.insert("picks", [pick("idea", price=None, market=None, legs=legs)])
    track.grade(store, None)
    rec = track.record(store)
    assert rec["settled"] == 1 and rec["picks"].iloc[0]["result"] == "won"
    assert len(rec["returns"]) == 0


def test_leads_and_buys_are_recorded_apart(store, results):
    results.update(M1=1.0, M2=0.0)
    store.insert("picks", [pick(), pick("lead", market="M2")])
    track.grade(store, None)
    t = track.record(store)["returns"].set_index("type")
    assert t.loc["single", "won"] == 1.0 and t.loc["lead", "won"] == 0.0
    assert t.loc["single", "needed"] == pytest.approx(0.4168)


def test_wins_and_returns_are_kept_for_each_predicted_chance(store, results):
    results.update(M1=1.0, M2=0.0, M3=1.0)
    store.insert("picks", [pick(p=0.55), pick(market="M2", p=0.58), pick(market="M3", p=0.91, price=0.80, fee=1.12)])
    track.grade(store, None)
    t = track.record(store)["by_chance"].set_index("chance")
    assert list(t.index) == ["50-60%", "80-100%"]
    assert t.loc["50-60%", "won"] == 0.5 and t.loc["50-60%", "return"] == pytest.approx((100 - 2 * 41.68) / (2 * 41.68))
    assert t.loc["80-100%", "profit"] == pytest.approx(20 - 1.12)


def test_forecast_record_counts_each_line_once_at_the_last_forecast(store):
    start = iso(NOW - dt.timedelta(hours=20))
    store.insert("games", [dict(game_key="NFL:g", league="NFL", home="JAX", away="PIT", start_utc=start, title="t", sources="")])
    row = lambda made, p: dict(scan_id="s", game_key="NFL:g", made_at=iso(NOW - dt.timedelta(hours=made)), kind="total", subject="", stat="", threshold=45, p_yes=p,
                               p_low=0, p_high=1, play_prob=1, half=0, model="m", seed=1, inputs_hash="h", label="", outcome=1.0)
    store.insert("forecasts", [row(30, 0.30), row(22, 0.55), row(10, 0.99)])          # the last was saved after the start
    rec = track.record(store)
    assert rec["forecast_count"] == 1
    assert rec["forecasts"].iloc[0]["forecast"] == pytest.approx(0.55)

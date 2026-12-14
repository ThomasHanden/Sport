"""Save forecasts and quotes before games start, then grade them.

Only rows saved before the start time count. Paper returns use the recorded price, size and fee, and the
venue's own settlement. A pick without a recorded price gets no return.
"""
from __future__ import annotations

import datetime as dt
import json
from typing import Dict, List, Optional, Tuple

import pandas as pd

from . import __version__
from .db import Store
from .feeds import kalshi, polymarket_intl, polymarket_us
from .http import Client, FetchError
from .models.common import family
from .timeutil import iso, parse_iso, utcnow

GRADE_AFTER = dt.timedelta(hours=3)
BUCKETS = [(0.0, 0.2), (0.2, 0.4), (0.4, 0.5), (0.5, 0.6), (0.6, 0.7), (0.7, 0.8), (0.8, 1.01)]


def game_key(game) -> str:
    return "{}:{}".format(game.league, game.game_id)


# -- saving -------------------------------------------------------------------------------------
def save_scan(store: Store, result) -> Dict[str, int]:
    """Write one scan. Games that have already started are never written as forecasts."""
    now = utcnow()
    sid, stamp = result.scan_id, iso(now)
    store.insert("scans", [dict(scan_id=sid, created_at=iso(result.created_at), input="\n".join(r.line for r in result.resolved),
                                settings=result.settings.to_dict(), app_version=__version__)])
    store.insert("scan_matchups", [dict(scan_id=sid, line=r.line, status=r.status, reason=r.reason,
                                        game_key=game_key(r.games[0]) if r.status == "ready" else None) for r in result.resolved])
    feeds, forecasts, quotes, picks = [], [], [], []
    open_games = {}
    for st in result.status:
        feeds.append(dict(scan_id=sid, game_key=None, feed=st.name, ok=st.ok, detail=st.detail, url=st.url, fetched_at=iso(st.fetched_at),
                          source_updated_at=iso(st.source_updated_at), stale=st.stale))
    for g in result.games:
        if g.game.start <= now:
            continue
        key = game_key(g.game)
        open_games[g.game.game_id] = key
        store.insert("games", [dict(game_key=key, league=g.game.league, home=g.game.home.code, away=g.game.away.code,
                                    start_utc=iso(g.game.start), title=g.game.title, sources=", ".join(g.game.verified_by))])
        if g.forecaster is None:
            continue
        done = set()
        for v in g.views:
            p = v.bet.prop
            if p not in done:
                done.add(p)
                fc = v.view.forecast
                forecasts.append(dict(scan_id=sid, game_key=key, made_at=stamp, kind=p.kind, subject=p.subject, stat=p.stat,
                                      threshold=p.threshold, p_yes=fc.p, p_low=fc.low, p_high=fc.high, play_prob=v.view.play, half=fc.half,
                                      model=g.model.version, seed=result.settings.seed, inputs_hash=g.inputs_hash,
                                      label=g.names.get(p.subject, ""), outcome=None))
            for x in v.prices:
                q = x.listing.quote
                if q is None:
                    continue
                quotes.append(dict(scan_id=sid, game_key=key, venue=x.listing.venue, market_id=x.listing.market_id, side=x.listing.side,
                                   fetched_at=iso(q.fetched_at), best_ask=float(q.best) if q.best is not None else None,
                                   bid=float(q.bid) if q.bid is not None else None,
                                   depth=float(sum(a.qty for a in q.asks)) if q.depth_known else None, full_book=q.depth_known,
                                   book=[[str(a.price), str(a.qty)] for a in q.asks[:40]] if q.depth_known else None))
    for kind, p in [(k, p) for k, rows in (("single", result.singles), ("lead", result.leads), ("far lead", result.far)) for p in rows]:
        key = open_games.get(p.game.game.game_id)
        if key:
            b = p.view.best
            picks.append(_pick_row(sid, key, stamp, p.game.game.start, kind, p.view.text, p.view.bet.prop, p.view.view.p, p.view.view.low,
                                   p.view.view.high, b.listing, b.evaluation, None))
    for kind, rows in (("parlay", [p for p in result.quoted if p.label == "Buy"]),
                       ("parlay lead", [p for p in result.quoted if p.label == "Model lead"]), ("idea", result.ideas)):
        for p in rows:
            keys = [open_games.get(leg.game.game_id) for leg in p.legs]
            if not all(keys):
                continue
            legs = [dict(text=leg.text, venue=leg.listing.venue, market_id=leg.listing.market_id, side=leg.listing.side) for leg in p.legs]
            row = _pick_row(sid, keys[0], stamp, min(leg.game.start for leg in p.legs), kind, p.title, None, p.joint.p, p.joint.low,
                            p.joint.high, p.listing, p.evaluation, legs)
            row["max_buy"] = p.limit(result.settings.require_support)
            row["start_utc"] = iso(min(leg.game.start for leg in p.legs))
            picks.append(row)
    store.insert("feed_log", feeds)
    store.insert("forecasts", forecasts)
    store.insert("quotes", quotes)
    store.insert("picks", picks)
    return {"forecasts": len(forecasts), "quotes": len(quotes), "picks": len(picks)}


def _pick_row(sid, key, stamp, start, kind, text, prop, p, low, high, listing, ev, legs) -> dict:
    priced = ev is not None and ev.avg_price is not None
    label = "Model lead" if kind.endswith("lead") else ev.label if ev else "Unpriced idea"
    return dict(scan_id=sid, game_key=key, made_at=stamp, start_utc=iso(start), type=kind, label=label, bet=text,
                venue=listing.venue if listing else None, market_id=listing.market_id if listing else None,
                side=listing.side if listing else None, url=listing.url if listing else None, qty=ev.qty if ev else None,
                filled=float(ev.qty) if priced else None, avg_price=ev.avg_price if priced else None, fee=ev.fee if priced else None, p=p,
                p_low=low, p_high=high, net=ev.net if ev else None, net_low=ev.net_low if ev else None, max_buy=ev.max_buy if ev else None,
                quote_time=iso(listing.quote.fetched_at) if listing and listing.quote else None, legs=legs,
                family=family(prop.league, prop) if prop else kind)


# -- grading ------------------------------------------------------------------------------------
def settled_value(client: Client, venue: str, market_id: str, side: str) -> Optional[float]:
    """What one contract on this side paid, or None while it is open."""
    if venue == "kalshi":
        v = kalshi.settlement(client, market_id)
        return None if v is None else v if side == "yes" else 1.0 - v
    if venue == "polymarket_us":
        v = polymarket_us.settlement(client, market_id)
        return None if v is None else v if side == "long" else 1.0 - v
    return polymarket_intl.settlement(client, market_id, side)


def grade(store: Store, client: Client, now: Optional[dt.datetime] = None) -> Dict[str, int]:
    """Settle finished picks from the venues' own results."""
    now = now or utcnow()
    todo = store.query("SELECT * FROM picks WHERE settled_at IS NULL AND start_utc < ?", (iso(now - GRADE_AFTER),))
    cache: Dict[Tuple[str, str, str], Optional[float]] = {}
    out = {"checked": len(todo), "settled": 0, "open": 0, "failed": 0}

    def value(venue, market, side):
        key = (venue, market, side)
        if key not in cache:
            cache[key] = settled_value(client, venue, market, side)
        return cache[key]

    for r in todo:
        try:
            if r["type"] == "idea":
                parts = [value(x["venue"], x["market_id"], x["side"]) for x in json.loads(r["legs"])]
                if any(p == 0.0 for p in parts):
                    paid: Optional[float] = 0.0
                else:
                    paid = None if any(p is None for p in parts) else float(pd.Series(parts).prod())
            else:
                paid = value(r["venue"], r["market_id"], r["side"])
        except FetchError:
            out["failed"] += 1
            continue
        if paid is None:
            out["open"] += 1
            continue
        pnl = None
        if r["avg_price"] is not None and r["filled"]:
            pnl = r["filled"] * (paid - r["avg_price"]) - (r["fee"] or 0.0)
        result = "won" if paid >= 0.999 else "lost" if paid <= 0.001 else "refunded or split"
        store.execute("UPDATE picks SET settled_at=?, payout=?, pnl=?, result=? WHERE pick_id=?", (iso(now), paid, pnl, result, r["pick_id"]))
        out["settled"] += 1
    return out


def grade_forecasts(store: Store, engine) -> int:
    """Fill in what happened for every saved forecast, from box scores. -1 marks a player who did not play."""
    from .models import backtest
    rows = store.query("""SELECT DISTINCT f.game_key, g.league, g.home, g.away, g.start_utc FROM forecasts f JOIN games g USING (game_key)
                          WHERE f.outcome IS NULL AND g.start_utc < ?""", (iso(utcnow() - dt.timedelta(hours=4)),))
    n = 0
    actuals: Dict[str, object] = {}
    for r in rows:
        league, gid = r["game_key"].split(":", 1)
        model, _ = engine.model(league)
        if league == "NFL":
            g = model.data.games
            g = g[(g["game_id"] == gid) & g["home_score"].notna()]
            if g.empty:
                continue
            hs, as_ = float(g["home_score"].iloc[0]), float(g["away_score"].iloc[0])
            if league not in actuals:
                actuals[league] = backtest.nfl_actuals(model)
            box = actuals[league].get(gid)
        else:
            g = model.g[model.g["game_id"] == gid]
            if g.empty:
                continue
            hs, as_ = float(g["hs"].iloc[0]), float(g["as"].iloc[0])
            f = model.pg[model.pg["game_id"] == gid]
            box = {x.player_id: {s: float(getattr(x, s)) for s in backtest.NBA_STATS} for x in f.itertuples()}
        if not box:
            continue
        for f in store.query("SELECT DISTINCT kind, subject, stat, threshold FROM forecasts WHERE game_key=? AND outcome IS NULL", (r["game_key"],)):
            if f["kind"] in ("winner", "margin"):
                y = float(hs - as_ >= f["threshold"])
            elif f["kind"] == "total":
                y = float(hs + as_ >= f["threshold"])
            elif f["kind"] == "team_total":
                y = float((hs if f["subject"] == r["home"] else as_) >= f["threshold"])
            else:
                real = box.get(f["subject"])
                y = -1.0 if real is None or f["stat"] not in real else float(real[f["stat"]] >= f["threshold"])
            store.execute("UPDATE forecasts SET outcome=? WHERE game_key=? AND kind=? AND subject=? AND stat=? AND threshold=?",
                          (y, r["game_key"], f["kind"], f["subject"], f["stat"], f["threshold"]))
            n += 1
    return n


# -- reading the record -------------------------------------------------------------------------
def picks_frame(store: Store) -> pd.DataFrame:
    """Each bet once, at the first price recorded before the game started."""
    f = pd.DataFrame(store.query("SELECT * FROM picks ORDER BY made_at"))
    if f.empty:
        return f
    f = f[f["made_at"] < f["start_utc"]]
    f["key"] = [r.legs if r.type == "idea" else "{}|{}|{}".format(r.venue, r.market_id, r.side) for r in f.itertuples()]
    return f.drop_duplicates(["type", "key"], keep="first").drop(columns="key").reset_index(drop=True)


def bucket(p: float) -> str:
    lo, hi = next((lo, hi) for lo, hi in BUCKETS if p < hi)
    return "{:.0f}-{:.0f}%".format(100 * lo, 100 * min(hi, 1.0))


def reliability(p: pd.Series, y: pd.Series) -> pd.DataFrame:
    f = pd.DataFrame({"p": p.values, "y": y.values, "bucket": [bucket(x) for x in p]})
    t = f.groupby("bucket").agg(forecast=("p", "mean"), actual=("y", "mean"), count=("y", "size")).sort_values("forecast")
    return t.reset_index()


def returns(priced: pd.DataFrame, by: str) -> pd.DataFrame:
    """What the model said, what the price needed and what happened, with the paper return after fees."""
    t = priced.groupby(by).agg(bets=("pnl", "size"), model=("p", "mean"), needed=("needed", "mean"), won=("payout", "mean"), cost=("cost", "sum"),
                               profit=("pnl", "sum"))
    t["return"] = t["profit"] / t["cost"]
    return t.sort_values("model").reset_index()


def record(store: Store) -> dict:
    """Everything the track-record page shows."""
    f = picks_frame(store)
    out = {"picks": f, "open": 0, "settled": 0, "returns": pd.DataFrame(), "by_chance": pd.DataFrame(), "forecasts": pd.DataFrame(), "forecast_count": 0}
    if len(f):
        done = f[f["settled_at"].notna()]
        out["settled"], out["open"] = len(done), len(f) - len(done)
        priced = done[done["pnl"].notna()]
        if len(priced):
            priced = priced.assign(cost=priced["filled"] * priced["avg_price"] + priced["fee"])
            priced["needed"], priced["chance"] = priced["cost"] / priced["filled"], [bucket(x) for x in priced["p"]]
            out["returns"], out["by_chance"] = returns(priced, "type"), returns(priced, "chance")
    g = pd.DataFrame(store.query("""SELECT f.game_key, f.kind, f.subject, f.stat, f.threshold, f.p_yes, f.outcome, f.made_at FROM forecasts f
                                    JOIN games g USING (game_key) WHERE f.outcome >= 0 AND f.made_at < g.start_utc ORDER BY f.made_at"""))
    if len(g):
        g = g.drop_duplicates(["game_key", "kind", "subject", "stat", "threshold"], keep="last")
        out["forecasts"], out["forecast_count"] = reliability(g["p_yes"], g["outcome"]), len(g)
    return out

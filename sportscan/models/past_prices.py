"""Past Kalshi prices beside what the model said before the same games.

Kalshi publishes hourly bids and asks for settled markets, but not how many contracts were on offer. That is
enough to check whether picks at those prices won as often as they needed to. It is not enough for a return,
so none is claimed.
"""
from __future__ import annotations

import datetime as dt
import math
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Callable, Dict, List, Optional

import numpy as np
import pandas as pd

from ..config import DATA_DIR, Settings
from ..contracts import Bet, Prop
from ..feeds import kalshi, odds
from ..feeds.base import Game
from ..http import Client, FetchError
from ..teams import by_code
from ..timeutil import utcnow
from . import backtest as bt
from .common import Calibration

HOURS = (6, 3, 1)                       # hours before the game at which prices are read
WINDOW = dt.timedelta(days=60)          # older settled markets leave Kalshi's live endpoints
COLS = ["game_id", "start", "ticker", "kind", "stat", "subject", "threshold", "yes", "absent", "player", "paid"] + \
       [side + str(h) for h in HOURS for side in ("bid", "ask")]


def path(league: str) -> Path:
    return DATA_DIR / "past_prices_{}.parquet".format(league.lower())


def finished(model, league: str) -> Dict[tuple, tuple]:
    """This season's finished games: (home, away, Eastern date) -> (game id, start)."""
    if league == "NFL":
        g = model.data.games
        g = g[(g["season"] == g["season"].max()) & g["home_score"].notna()]
        rows = zip(g["home_team"], g["away_team"], g["kickoff"], g["game_id"])
    else:
        g = model.g[(model.g["season"] == model.g["season"].max()) & model.g["hs"].notna()]
        rows = zip(g["home"], g["away"], pd.to_datetime(g["ts"], utc=True), g["game_id"])
    return {(h, a, t.tz_convert("America/New_York").date()): (gid, t.to_pydatetime()) for h, a, t, gid in rows}


def one_game(client: Client, game: Game, row: dict, resolve, settings: Settings) -> List[tuple]:
    """Every settled market this app supports for one finished game."""
    d = row["details"]
    team_ids = {d.get("home_team_id"): game.home.code, d.get("away_team_id"): game.away.code}
    tickers = sorted(set(row.get("related_event_tickers") or []) | set(row.get("primary_event_tickers") or []))
    listings, paid = {}, {}
    for t in tickers:
        if not kalshi.split_series(t.split("-")[0])[0]:
            continue
        try:
            got = client.get_json("{}/events/{}".format(kalshi.BASE, t), {"with_nested_markets": "true"})
        except FetchError:
            continue
        body = got.json()
        event = body.get("event") or {}
        event["markets"] = event.get("markets") or body.get("markets") or []
        for m in event["markets"]:
            paid[m["ticker"]] = kalshi.yes_paid(m)
        for x in kalshi.parse_event(event, game, team_ids, resolve, settings, got.fetched_at, kalshi.SETTLED)[0]:
            if x.side == "yes":
                listings[x.market_id] = x
    quotes = kalshi.hourly_quotes(client, listings, game.start, HOURS)
    out = []
    for t, x in listings.items():
        q = quotes.get(t)
        if not q or paid.get(t) is None:
            continue
        p = x.bet.prop
        line = [game.game_id, game.start, t, p.kind, p.stat, p.subject, p.threshold, x.bet.yes, x.bet.terms.absent, x.player, paid[t]]
        for h in HOURS:
            line += list(q.get(h, (None, None)))
        out.append(tuple(line))
    return out


def collect(client: Client, league: str, games: Dict[tuple, tuple], resolver_for: Callable[[Game], Callable], since: dt.datetime,
            settings: Settings, say: Callable[[str], None] = print, limit: Optional[int] = None) -> pd.DataFrame:
    """Read past prices for finished games and keep them on disk, so later runs only fetch new games.

    `games` is what finished() returns.
    """
    file = path(league)
    have = pd.read_parquet(file) if file.exists() else pd.DataFrame(columns=COLS)
    done = set(have["game_id"])
    jobs = []
    for item in kalshi.list_games(client, league, since, utcnow()):
        hit = next((games[k] for k in ((item["home"].code, item["away"].code, (item["start"] + dt.timedelta(hours=x)).date()) for x in (-5, -29, 19))
                    if k in games), None)
        if hit and hit[0] not in done:
            jobs.append((Game(league, hit[0], item["home"], item["away"], hit[1]), item["row"]))
    jobs = jobs[-limit:] if limit else jobs
    say("{}: {} finished games to read, {} already on file".format(league, len(jobs), len(done)))
    rows: List[tuple] = []

    def save() -> pd.DataFrame:
        new = pd.DataFrame(rows, columns=COLS)
        out = pd.concat([have, new], ignore_index=True) if len(have) else new
        file.parent.mkdir(parents=True, exist_ok=True)
        out.to_parquet(file)
        return out

    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [(g, pool.submit(one_game, client, g, row, resolver_for(g), settings)) for g, row in jobs]
        for i, (g, f) in enumerate(futures):
            try:
                rows += f.result()
            except FetchError as exc:
                say("{} {}: {}".format(g.title, g.start.date(), exc.reason))
            if i % 25 == 24:
                say("{}: {} of {} games, {:,} markets".format(league, i + 1, len(jobs), len(rows)))
                save()
    return save()


# -- the model beside those prices --------------------------------------------------------------
def replay(model, league: str, rows: pd.DataFrame, stages: List[tuple], clock: Dict[str, float], settings: Settings,
           draws: int = 100, sims: int = 150, say: Callable[[str], None] = lambda text: None) -> pd.DataFrame:
    """Forecast each past game from what was known before it, then put both sides of every market beside its price.

    `stages` holds the forecast corrections in force at each point of the season, so no game helps price itself.
    One row per side that could be bought: the model's chance and range, the ask, and what the side paid.
    """
    from ..value import Forecaster                      # value imports the models package
    by_game = {k: f for k, f in rows.groupby("game_id")}
    out: List[dict] = []
    for n, (gid, ctx, seed, marks) in enumerate(_contexts(model, league, set(by_game))):
        calib = Calibration({"families": [fams for start, fams in stages if start <= clock[gid]][-1]})
        sim = model.simulate(ctx, draws, sims, seed=seed)
        plain, checked = Forecaster(sim, calib, settings), Forecaster(sim, calib, settings, marks) if marks else None
        for r in by_game[gid].itertuples(index=False):
            prop = Prop(league, gid, r.kind, int(r.threshold), r.subject, r.stat)
            if sim.supports(prop) or float(sim.mask(prop).mean()) < 0.05:
                continue
            for buy_yes in (True, False):
                bet = Bet(prop, buy_yes == bool(r.yes))
                v = plain.view(bet)
                low = checked.view(bet).low if checked else v.low
                row = dict(league=league, game_id=gid, start=r.start, ticker=r.ticker, kind=r.kind, stat=r.stat, subject=r.subject,
                           player=r.player, threshold=r.threshold, absent=r.absent, buy_yes=buy_yes, over=bet.yes, p=v.p, low=v.low,
                           low_checked=low, sd=v.forecast.spread, play=v.play, paid=r.paid if buy_yes else 1 - r.paid)
                for h in HOURS:
                    bid, ask = getattr(r, "bid{}".format(h)), getattr(r, "ask{}".format(h))
                    if bid is None or ask is None or bid != bid or ask != ask:
                        row["ask{}".format(h)] = row["mid{}".format(h)] = None
                        continue
                    price = ask if buy_yes else 1 - bid
                    row["ask{}".format(h)] = price if 0 < price < 1 else None
                    both = 0 < bid < ask < 1
                    row["mid{}".format(h)] = ((bid + ask) / 2 if buy_yes else 1 - (bid + ask) / 2) if both else None
                out.append(row)
        if n % 25 == 24:
            say("{}: {} games replayed".format(league, n + 1))
    return pd.DataFrame(out)


def _contexts(model, league: str, wanted: set):
    """Each wanted game as the model would have seen it beforehand: (game_id, context, seed, sportsbook lines)."""
    if league == "NFL":
        g = model.data.games
        for i, r in enumerate(g[g["game_id"].isin(wanted)].itertuples()):
            ctx = model.context(bt.nfl_game_row(r), weather={"wind": r.wind} if r.wind == r.wind else None)
            game = Game(league, r.game_id, by_code(league, r.home_team), by_code(league, r.away_team), r.kickoff.to_pydatetime())
            yield r.game_id, ctx, 9000 + i, odds.from_schedule(game, r._asdict(), None)[0]
        return
    g = model.g
    for i, r in enumerate(g[g["game_id"].isin(wanted)].itertuples()):
        game = dict(season=int(r.season), home_team=r.home, away_team=r.away, tip=pd.Timestamp(r.ts, tz="UTC"), neutral=r.h == 0.0)
        try:
            ctx = model.context(game, participants=None, use_roster=False)
        except ValueError:
            continue
        yield r.game_id, ctx, 9000 + i, []


# -- what the comparison shows ------------------------------------------------------------------
READ_AT = 3                             # hours before the game, a typical time to scan


def _record(f: pd.DataFrame) -> dict:
    """Win rate against the rate the price needed. `se` counts each game once, since its bets move together."""
    gain = f["paid"] - f["need"]
    per = gain.groupby(f["game_id"]).agg(["sum", "size"])
    n, mean = len(f), float(gain.mean())
    se = math.sqrt(float(((per["sum"] - per["size"] * mean) ** 2).sum())) / n if n else 0.0
    return dict(picks=n, games=len(per), model=round(float(f["p"].mean()), 4), low=round(float(f["use_low"].mean()), 4),
                needed=round(float(f["need"].mean()), 4), won=round(float(f["paid"].mean()), 4), se=round(se, 4))


def steady(groups: Dict[str, dict]) -> Dict[str, dict]:
    """Pull each market's result toward the average of all of them, by how little evidence it has.

    With a dozen markets one will look good by luck. A market counts as proven only if its result still beats
    the price after this, with 90% confidence.
    """
    x = np.array([g["won"] - g["needed"] for g in groups.values()])
    v = np.array([max(g["se"], 0.35 / math.sqrt(max(g["games"], 1))) ** 2 for g in groups.values()])
    w = 1 / v
    fixed = float((w * x).sum() / w.sum())
    q = float((w * (x - fixed) ** 2).sum())
    between = max(0.0, (q - (len(x) - 1)) / max(w.sum() - (w ** 2).sum() / w.sum(), 1e-9)) if len(x) > 1 else 0.0
    wr = 1 / (v + between)
    mean, mean_var = float((wr * x).sum() / wr.sum()), float(1 / wr.sum())
    for g, xi, vi in zip(groups.values(), x, v):
        pull = between / (between + vi)
        edge = mean + pull * (xi - mean)
        sd = math.sqrt(pull * vi + (1 - pull) ** 2 * mean_var)
        g.update(edge=round(float(edge), 4), edge_low=round(float(edge - 1.2816 * sd), 4))
        g["proven"] = bool(g["edge_low"] > 0 and g["picks"] >= 50 and g["games"] >= 30)
    return groups


def summarize_test(replayed: pd.DataFrame, league: str, settings: Settings, hours: int = READ_AT) -> dict:
    """How accurate the exchange was, how accurate the model was, and how the app's own rule would have done."""
    f = replayed.copy()
    f["ask"], f["mid"] = f["ask{}".format(hours)].astype(float), f["mid{}".format(hours)].astype(float)
    f["need"] = f["ask"] + 0.07 * f["ask"] * (1 - f["ask"])
    f["use_low"] = f["low_checked"] if settings.benchmark_guard else f["low"]
    f["family"] = np.where(f["kind"] == "player", f["stat"], f["kind"])
    tight = f[f["buy_yes"] & f["paid"].isin([0, 1]) & f["mid"].between(0.03, 0.97) & (f["ask"] - f["mid"] <= 0.05)]
    band = np.minimum((tight["mid"] * 10).astype(int), 9)
    buckets = [dict(bucket="{}-{}%".format(10 * b, 10 * b + 10), forecast=round(float(t["mid"].mean()), 4), actual=round(float(t["paid"].mean()), 4),
                    lines=len(t)) for b, t in tight.groupby(band)]
    f["edge"] = f["use_low"] - f["need"]
    picks = f[f["ask"].notna() & (f["edge"] >= settings.min_edge) & f["p"].between(0.02, 0.98)].copy()
    # Neighboring lines are one idea, as in the app.
    picks["idea"] = picks["game_id"] + "|" + picks["kind"].replace({"winner": "margin"}) + "|" + picks["subject"].fillna("") + "|" + \
        picks["stat"].fillna("") + "|" + picks["over"].astype(str)
    picks = picks.sort_values("edge", ascending=False).drop_duplicates("idea")
    first, last = (pd.Timestamp(x).tz_convert("America/New_York") for x in (f["start"].min(), f["start"].max()))
    day = lambda t: "{:%b} {}".format(t, t.day)
    gaps = []
    for lo, hi in ((0.0, 0.12), (0.12, 0.20), (0.20, 1.0)):
        g = picks[(picks["p"] - picks["need"] > lo) & (picks["p"] - picks["need"] <= hi)]
        if len(g) >= 30:
            gaps.append(dict(above=lo, upto=hi, **_record(g)))
    fams = {k: _record(g) for k, g in picks.groupby("family") if len(g) >= 10}
    return dict(hours=hours, period="{} to {}".format(day(first), day(last)), games=int(f["game_id"].nunique()), contracts=int(len(tight)),
                market_brier=round(float(((tight["mid"] - tight["paid"]) ** 2).mean()), 4),
                model_brier=round(float(((tight["p"] - tight["paid"]) ** 2).mean()), 4), market=buckets,
                picks=_record(picks), gaps=gaps, families=steady(fams) if fams else {})

"""A small made-up game, two made-up exchanges and a model that simulates it, so a whole scan runs offline."""
import datetime as dt
from types import SimpleNamespace

import numpy as np
import pandas as pd

from sportscan.contracts import Bet, Prop, Terms
from sportscan.feeds.base import Game, Listing, VenueMarkets
from sportscan.http import FetchError
from sportscan.models.common import Calibration, PlayerInfo, Sim
from sportscan.pricing import FlatFee, KalshiFee, Quote, Ticks, dec, levels
from sportscan.teams import by_code
from sportscan.timeutil import utcnow

QB, WR = "00-qb", "00-wr"
FAIR = Terms(absent="fair_price")


def game(gid="2026_15_PIT_JAX", home="JAX", away="PIT", hours=6.0, **extra):
    row = dict(season=2026, week=15, home_team=home, away_team=away, final=False)
    row.update(extra)
    return Game("NFL", gid, by_code("NFL", home), by_code("NFL", away), utcnow() + dt.timedelta(hours=hours), extra=row,
                verified_by=["test schedule"])


def simulate(draws=60, sims=200, seed=1, force=None, home="JAX", away="PIT"):
    """One quarterback and one receiver who share the same pass attempts."""
    rng = np.random.default_rng(seed)
    shape = (draws, sims)
    passes = rng.poisson(np.clip(rng.normal(34, 1.5, (draws, 1)), 15, None), shape)
    caught = rng.binomial(passes, 0.2)
    catch_yards = np.round(caught * rng.normal(11, 1.5, shape)).astype(int)
    qb_yards = catch_yards + np.round(rng.binomial(passes - caught, 0.5) * rng.normal(10, 1.0, shape)).astype(int)
    margin = np.round(rng.normal(3, 13, shape)).astype(int)
    away_pts = np.clip(np.round(rng.normal(21, 7, shape)), 0, None).astype(int)
    info = {QB: PlayerInfo(QB, "Quinn Passer", home, "QB", 1.0, "", {"target_share": 0.0, "carry_share": 0.1, "games_this_season": 12}),
            WR: PlayerInfo(WR, "Reid Catcher", home, "WR", 1.0, "", {"target_share": 0.25, "carry_share": 0.0, "games_this_season": 12})}
    active = {k: np.full(draws, (force or {}).get(k, True)) for k in info}
    if not active[WR].all():
        qb_yards = qb_yards - catch_yards                  # without the receiver those throws gain nothing
    return Sim("NFL", np.clip(away_pts + margin, 0, None), away_pts, {QB: {"passing_yards": qb_yards}, WR: {"receiving_yards": catch_yards}},
               info, active, {"home_code": home, "away_code": away})


class FakeModel:
    version = "fake-1"
    p = {}
    by_player, by_team_players = {}, {}
    tg = pd.DataFrame(columns=["team", "ts", "game_id", "season", "opp", "h", "pts", "opp_pts"])
    data = SimpleNamespace(roster=pd.DataFrame(), games=pd.DataFrame())

    def __init__(self, **person):
        self.person = person                               # extra fields for the receiver, such as status='Questionable'

    def context(self, row, overrides=None, weather=None):
        mates = [dict(id=QB, name="Quinn Passer", play=1.0, status="", snap=1.0),
                 dict(dict(id=WR, name="Reid Catcher", play=1.0, status="", snap=0.9), **self.person)]
        for r in mates:
            state = (overrides or {}).get(r["id"])
            r["play"] = {"out": 0.0, "active": 1.0}.get(state, r["play"])
        home = SimpleNamespace(code=row["home_team"], opp=row["away_team"], mu=24.0, players=mates, attempts=34.0, carries=26.0, qb_id=QB)
        away = SimpleNamespace(code=row["away_team"], opp=row["home_team"], mu=21.0, players=[], attempts=33.0, carries=25.0, qb_id="")
        return SimpleNamespace(home=home, away=away, margin=3.0, total=45.0, game=row, notes={})

    def simulate(self, ctx, draws, sims, seed, force=None):
        sitting = {r["id"]: False for r in ctx.home.players if r["play"] == 0}
        return simulate(draws, sims, seed, dict(sitting, **(force or {})), ctx.home.code, ctx.away.code)


def quote(*asks, bid=None, full=True):
    return Quote(asks=levels(asks), fetched_at=utcnow(), bid=dec(str(bid)) if bid is not None else None, depth_known=full)


def listing(prop, yes, ask=None, bid=None, size=5000, venue="kalshi", market=None, terms=None, side=None):
    market = market or "{}-{}-{}-{}".format(prop.kind, prop.subject, prop.stat, prop.threshold)
    side = side or (("yes" if yes else "no") if venue == "kalshi" else ("long" if yes else "short"))
    fees = KalshiFee() if venue == "kalshi" else FlatFee(dec("0.01"))
    q = None if ask is None else quote((ask, size), bid=bid)
    return Listing(venue, market, side, Bet(prop, yes, terms or (FAIR if prop.kind == "player" else Terms())), market, side.capitalize(), "Test section",
                   "https://example.com/" + market, fees, Ticks.uniform("0.01"), q)


class FakeVenue:
    """Lists what it is given. `books` replaces quotes on refresh, as a live order book would."""

    def __init__(self, name, rows=(), error="", books=None, paused=()):
        self.name, self.rows, self.error, self.books, self.paused, self.asked = name, list(rows), error, books or {}, set(paused), 0

    def fetch_game(self, client, g, resolve, settings):
        if self.error:
            raise FetchError("https://example.com", self.error)
        rows = [x for x in self.rows if x.bet.prop.game_id == g.game_id]
        return VenueMarkets(self.name, rows, {}, "https://example.com/" + self.name, g.start, self.paused) if rows else None

    def refresh(self, client, rows):
        self.asked += len(rows)
        for x in rows:
            x.quote = self.books.get(x.market_id, x.quote)
            if x.quote is not None:
                x.quote.fetched_at, x.quote.depth_known = utcnow(), True
        return len(rows)


def flat_calibration(error=0.015, **price_test):
    """A record with no correction and a small past error for every market used here."""
    fams = {"NFL:" + k: {"slope": 1.0, "shift": 0.0, "error": error} for k in ("winner", "margin", "total", "passing_yards", "receiving_yards")}
    return Calibration({"families": fams, "default_error": error, "price_test": price_test})


def player(gid, subject, stat, k):
    return Prop("NFL", gid, "player", k, subject, stat)

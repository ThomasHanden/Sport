"""Run a scan: resolve games, pull both venues, forecast, price, and rank."""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Callable, Dict, List, Optional, Sequence, Tuple

import numpy as np
import pandas as pd

from . import explain, parlays
from .config import Settings
from .contracts import Bet, Names, describe
from .db import Store
from .feeds import kalshi, nflverse, odds, polymarket_intl, polymarket_us, sdv_nba, weather
from .feeds.base import FeedStatus, Game, Listing, VenueMarkets, VENUES
from .http import Client, FetchError
from .matchups import Request, Resolved, Schedules, parse_lines, resolve, verify_start
from .models.common import Calibration, family
from .models.nba import NBAModel
from .models.nfl import NFLModel
from .players import resolver
from .timeutil import ET, fmt_et, iso, utcnow
from .value import BetView, Forecaster, Price, backing, price_listing

MODEL_AGE = 20 * 60                         # seconds a loaded model is reused before its files are re-checked
FEEDS = {"kalshi": kalshi, "polymarket_us": polymarket_us, "polymarket_intl": polymarket_intl}
Progress = Callable[[str, float], None]


@dataclass
class GameScan:
    """Everything found out about one game."""
    game: Game
    status: List[FeedStatus] = field(default_factory=list)
    error: str = ""                          # why there is no forecast
    ctx: object = None
    model: object = None
    forecaster: Optional[Forecaster] = None
    views: List[BetView] = field(default_factory=list)
    unsupported: Dict[str, Dict[str, int]] = field(default_factory=dict)
    links: Dict[str, str] = field(default_factory=dict)
    listed: Dict[str, int] = field(default_factory=dict)
    weather: Optional[dict] = None
    benchmarks: List[odds.Benchmark] = field(default_factory=list)
    bench_notes: List[str] = field(default_factory=list)
    uncertain: List[dict] = field(default_factory=list)
    report_hours: Optional[float] = None
    unlisted: List[dict] = field(default_factory=list)        # regulars with no open props anywhere
    as_of: Optional[dt.datetime] = None
    head: Optional[explain.HeadToHead] = None
    names: Dict[str, str] = field(default_factory=dict)
    inputs_hash: str = ""

    @property
    def before(self) -> int:
        return int(pd.Timestamp(min(self.as_of or utcnow(), self.game.start)).value)


@dataclass
class Pick:
    game: GameScan
    view: BetView


@dataclass
class ScanResult:
    scan_id: str
    created_at: dt.datetime
    settings: Settings
    resolved: List[Resolved] = field(default_factory=list)
    games: List[GameScan] = field(default_factory=list)
    singles: List[Pick] = field(default_factory=list)          # clear the edge and something besides the model agrees
    leads: List[Pick] = field(default_factory=list)            # clear the edge on the model alone
    far: List[Pick] = field(default_factory=list)              # the same, but suspiciously far above the price
    near: List[Pick] = field(default_factory=list)
    quoted: List[parlays.Parlay] = field(default_factory=list)
    ideas: List[parlays.Parlay] = field(default_factory=list)
    parlay_info: dict = field(default_factory=dict)
    status: List[FeedStatus] = field(default_factory=list)
    dropped: List[str] = field(default_factory=list)
    seconds: float = 0.0


def _plain(x):
    """A copy that JSON can hold, with numbers rounded so differences too small to matter are ignored."""
    if isinstance(x, dict):
        return {str(k): _plain(v) for k, v in x.items()}
    if isinstance(x, (list, tuple, np.ndarray)):
        return [_plain(v) for v in x]
    if isinstance(x, (set, frozenset)):
        return sorted(str(v) for v in x)
    if isinstance(x, (float, np.floating)):
        return round(float(x), 6)
    return x if isinstance(x, (int, str, type(None))) else str(x)


class Engine:
    """Holds the loaded models between scans."""

    def __init__(self, settings: Settings, client: Optional[Client] = None, store: Optional[Store] = None,
                 calib: Optional[Calibration] = None):
        self.settings = settings
        self.client = client or Client()
        self.store = store
        self.calib = calib or Calibration()
        self._models: Dict[str, Tuple[float, object, List[FeedStatus]]] = {}

    # -- loading ---------------------------------------------------------------------------------
    def model(self, league: str):
        have = self._models.get(league)
        if have and time.time() - have[0] < MODEL_AGE:
            return have[1], have[2]
        if league == "NFL":
            cur = nflverse.current_season()
            data = nflverse.load(self.client, list(range(cur - 3, cur + 1)))
            fitted = self.calib.raw.get("nfl", {})
            made = NFLModel(data, play_rate=fitted.get("play_rate"),
                            margin_weights={int(k): v for k, v in fitted.get("margin_weights", {}).items()})
        else:
            cur = sdv_nba.current_season()
            data = sdv_nba.load(self.client, list(range(cur - 3, cur + 1)))
            made = NBAModel(data)
        self._models[league] = (time.time(), made, data.status)
        return made, data.status

    def resolve_lines(self, text: str) -> Tuple[List[Resolved], List[FeedStatus]]:
        schedules = Schedules(self.client, self.settings)
        out, seen = [], {}
        for req in parse_lines(text):
            r = resolve(self.client, req, schedules, self.settings)
            if r.status == "ready":
                gid = r.games[0].game_id
                if gid in seen:
                    r = Resolved(req, "skipped", reason="Same game as '{}'".format(seen[gid]))
                else:
                    seen[gid] = req.raw
            out.append(r)
        return out, schedules.status

    # -- one game --------------------------------------------------------------------------------
    def _context(self, g: GameScan, overrides: Dict[str, str]) -> None:
        game = g.game
        if game.extra.get("no_stats"):
            raise ValueError("The {} statistics schedule is down, so the model has no inputs for this game".format(game.league))
        g.model, status = self.model(game.league)
        g.status.extend(status)
        g.as_of = utcnow()
        e = game.extra
        if game.league == "NFL":
            g.weather, st = weather.kickoff_weather(self.client, game)
            if st:
                g.status.append(st)
            row = dict(season=e["season"], week=e["week"], home_team=e["home_team"], away_team=e["away_team"], kickoff=game.start,
                       neutral=game.neutral, home_qb_id=e.get("home_qb_id"), home_qb_name=e.get("home_qb_name"),
                       away_qb_id=e.get("away_qb_id"), away_qb_name=e.get("away_qb_name"), home_rest=e.get("home_rest"),
                       away_rest=e.get("away_rest"), roof=e.get("roof"), game_id=game.game_id)
            g.ctx = g.model.context(row, overrides=overrides, weather=g.weather)
        else:
            g.ctx = g.model.context(dict(season=int(e["season"]), home_team=game.home.code, away_team=game.away.code,
                                         tip=game.start, neutral=game.neutral), overrides=overrides)
            report = g.ctx.notes.get("report_date")
            if report is not None:                # files are captured about 11 PM Eastern the evening before their date
                taken = dt.datetime.combine(report, dt.time(0), tzinfo=ET) - dt.timedelta(hours=1)
                g.report_hours = (game.start - taken).total_seconds() / 3600
        g.uncertain = self._uncertain(g)

    @staticmethod
    def _uncertain(g: GameScan) -> List[dict]:
        """Players with a real role whose status is open, biggest roles first."""
        out = []
        for side in (g.ctx.home, g.ctx.away):
            for r in side.players:
                role = r["snap"] if g.game.league == "NFL" else r["minutes"] / 48.0
                if 0.1 <= r["play"] <= 0.95 and role >= (0.35 if g.game.league == "NFL" else 0.36) and r["status"]:
                    out.append(dict(id=r["id"], name=r["name"], team=side.code, play=r["play"], status=r["status"], role=role,
                                    note=r.get("note", "")))
        return sorted(out, key=lambda x: -x["role"])

    def _venues(self, g: GameScan, resolve_name) -> List[VenueMarkets]:
        s, names = self.settings, []
        if s.use_kalshi:
            names.append("kalshi")
        if s.polymarket_enabled:
            names.append("polymarket_us" if s.polymarket_venue == "us" else "polymarket_intl")
        out = []

        def load(name: str):
            return FEEDS[name].fetch_game(self.client, g.game, resolve_name, s)

        with ThreadPoolExecutor(max_workers=3) as pool:
            jobs = [(n, pool.submit(load, n)) for n in names]
            for name, job in jobs:
                label, use = VENUES[name] + " markets", "Prices, order books and settlement rules"
                try:
                    got = job.result()
                except FetchError as exc:
                    g.status.append(FeedStatus(label, False, exc.reason, exc.url, used_for=use))
                    continue
                except (KeyError, TypeError, ValueError) as exc:      # a changed response must not sink the scan
                    g.status.append(FeedStatus(label, False, "Unexpected response ({}: {})".format(type(exc).__name__, exc), used_for=use))
                    continue
                if got is None:
                    g.status.append(FeedStatus(label, False, "This game is not listed", used_for=use))
                    continue
                verify_start(g.game, VENUES[name], got.start)
                g.links[name], g.listed[name] = got.event_url, len({x.market_id for x in got.listings})
                g.unsupported[name] = dict(got.unsupported)
                g.status.append(FeedStatus(label, True, "{:,} markets read".format(g.listed[name]), got.event_url, utcnow(), used_for=use))
                out.append(got)
        return out

    def scan_game(self, game: Game, overrides: Dict[str, str], say: Progress = lambda a, b: None) -> GameScan:
        s = self.settings
        g = GameScan(game)
        try:
            self._context(g, overrides)
        except (FetchError, ValueError) as exc:
            g.error = exc.reason if isinstance(exc, FetchError) else str(exc)
            g.status.append(FeedStatus("{} forecast".format(game.league), False, g.error, used_for="Win chances"))
        resolve_name, known = resolver(g.model, game)
        say("{}: reading exchange markets".format(game.title), 0.3)
        venues = self._venues(g, resolve_name)
        g.names = {game.home.code: game.home.nickname, game.away.code: game.away.nickname}
        if g.error:
            return g
        if game.league == "NFL":
            stamp = next((x for x in g.status if x.name.startswith("NFL schedule")), None)
            marks, notes = odds.from_schedule(game, game.extra, stamp.source_updated_at if stamp else None)
            g.benchmarks += marks
            g.bench_notes += notes
        marks, st = odds.from_odds_api(self.client, game, resolve_name)
        g.status.append(st)
        have = {b.prop for b in marks}
        g.benchmarks = marks + [b for b in g.benchmarks if b.prop not in have]
        say("{}: simulating the game".format(game.title), 0.5)
        sim = g.model.simulate(g.ctx, s.draws, s.sims_per_draw, s.seed)
        g.forecaster = Forecaster(sim, self.calib, s, g.benchmarks)
        g.names.update({pid: i.name for pid, i in sim.info.items()})
        g.names.update({pid: n for pid, n in known.items() if pid not in g.names})
        g.inputs_hash = self._hash(g)
        g.head = explain.head_to_head(g.model, game, g.ctx, g.before)
        say("{}: pricing every market".format(game.title), 0.7)
        self._price(g, venues)
        missing = {u["id"]: u for u in self._unlisted(g, venues)}
        for u in g.uncertain:
            u["props"] = missing.pop(u["id"])["props"] if u["id"] in missing else ""
        g.unlisted = list(missing.values())
        return g

    @staticmethod
    def _unlisted(g: GameScan, venues: Sequence[VenueMarkets]) -> List[dict]:
        """Regulars with no open player market anywhere, biggest roles first. Most still play, but it can be the first
        sign of news, and it can be read without using any price."""
        seen = {x.bet.prop.subject for v in venues for x in v.listings if x.bet.prop.kind == "player"}
        paused = set().union(*[v.paused for v in venues]) if venues else set()
        out = []
        for side in (g.ctx.home, g.ctx.away):
            mine = [r for r in side.players if r["id"] in g.forecaster.sim.info]
            if sum(r["id"] in seen for r in mine) < 4:
                continue                                  # props for this team are not up yet
            for r in mine:
                f = g.forecaster.sim.info[r["id"]].features
                big = f["minutes"] >= 24 if g.game.league == "NBA" else max(f["target_share"], f["carry_share"] * 0.5) >= 0.14
                if big and r["id"] not in seen:
                    out.append(dict(id=r["id"], name=r["name"], team=side.code, play=r["play"], status="No injury note",
                                    role=r["snap"] if g.game.league == "NFL" else r["minutes"] / 48.0,
                                    props="paused on Kalshi" if r["id"] in paused else "not listed"))
        return sorted(out, key=lambda u: -u["role"])

    def _hash(self, g: GameScan) -> str:
        """Fingerprint of everything the simulation reads. It changes only when an input does."""
        c, s = g.ctx, self.settings
        blob = json.dumps(_plain([g.model.version, g.model.p, s.seed, s.draws, s.sims_per_draw, c.margin, c.total, c.notes,
                                  vars(c.home), vars(c.away), self.calib.raw.get("built_at")]), sort_keys=True)
        return hashlib.sha256(blob.encode()).hexdigest()[:16]

    # -- pricing ---------------------------------------------------------------------------------
    def _price(self, g: GameScan, venues: Sequence[VenueMarkets]) -> None:
        sim, by_key = g.forecaster.sim, {}
        for v in venues:
            skipped = g.unsupported.setdefault(v.venue, {})
            for x in v.listings:
                why = sim.supports(x.bet.prop)
                if why is None and float(sim.mask(x.bet.prop).mean()) < 0.05:
                    why = "Player is expected to sit out"
                if why:
                    if x.side in ("yes", "long") or x.bet.yes:
                        skipped[why] = skipped.get(why, 0) + 1
                    continue
                b = by_key.get(x.bet.key)
                if b is None:
                    view = g.forecaster.view(x.bet)
                    b = by_key[x.bet.key] = BetView(view, self.words(g, x.bet))
                b.prices.append(price_listing(b.view, x, self.settings, live=False))
        g.views = list(by_key.values())
        self.refresh(g, self._worth_checking(g))

    def words(self, g: GameScan, bet: Bet) -> str:
        p = bet.prop
        text = describe(bet, Names(g.game.home.nickname, g.game.away.nickname, g.names.get(p.subject, "") if p.kind == "player" else "",
                                   g.names.get(p.subject, "") if p.kind == "team_total" else ""))
        return text + (" (Protected)" if bet.terms.absent == "protected" else "")

    def _worth_checking(self, g: GameScan, cap: int = 90) -> List[Price]:
        """Listings whose full order book is worth a request: possible picks, near misses and main lines."""
        rows = [(v, x) for v in g.views for x in v.prices]
        kal = [x for _, x in rows if x.listing.venue == "kalshi"]               # books come 100 to a request
        rest = []
        for v, x in rows:
            if x.listing.venue == "kalshi":
                continue
            ev = x.evaluation
            main = v.bet.prop.kind != "player" and abs(v.view.p - 0.5) < 0.12
            score = ev.net_low if ev.net_low is not None else -1.0
            rest.append((score + (0.05 if main else 0.0), len(rest), x))
        rest.sort(key=lambda t: (-t[0], t[1]))
        chosen, markets = [], set()
        for score, _, x in rest:
            if x.listing.market_id not in markets and (len(markets) >= cap or score < -0.12):
                continue
            markets.add(x.listing.market_id)
            chosen.append(x)
        return kal + chosen

    def refresh(self, g: GameScan, prices: Sequence[Price]) -> None:
        """Fetch live order books and re-price. A venue that fails keeps its earlier quotes and is reported."""
        by_venue: Dict[str, List[Price]] = {}
        for x in prices:
            by_venue.setdefault(x.listing.venue, []).append(x)
        index = {id(x): v for v in g.views for x in v.prices}
        for venue, rows in by_venue.items():
            began = utcnow()
            try:
                FEEDS[venue].refresh(self.client, [x.listing for x in rows])
            except FetchError as exc:
                g.status.append(FeedStatus(VENUES[venue] + " order books", False, exc.reason, exc.url, used_for="Depth and fills"))
                continue
            for x in rows:
                fresh = x.listing.quote is not None and x.listing.quote.depth_known and x.listing.quote.fetched_at >= began
                v = index[id(x)]
                new = price_listing(v.view, x.listing, self.settings, fresh)
                x.evaluation, x.live = new.evaluation, new.live

    # -- whole scan ------------------------------------------------------------------------------
    def scan(self, resolved: List[Resolved], overrides: Optional[Dict[str, str]] = None, say: Progress = lambda a, b: None,
             status: Optional[List[FeedStatus]] = None) -> ScanResult:
        """Scan every resolved game. One failing game or feed never stops the rest."""
        began = time.time()
        out = ScanResult(uuid.uuid4().hex[:12], utcnow(), self.settings, resolved, status=list(status or []))
        ready = [r for r in resolved if r.status == "ready"]
        for i, r in enumerate(ready):
            base = 0.05 + 0.75 * i / max(len(ready), 1)
            step = 0.75 / max(len(ready), 1)
            say("{}: loading statistics".format(r.games[0].title), base)
            if r.games[0].start <= utcnow():
                r.status, r.reason = "skipped", "{} started at {}. This app only analyzes games before they start".format(
                    r.games[0].title, fmt_et(r.games[0].start))
                continue
            out.games.append(self.scan_game(r.games[0], overrides or {}, lambda text, f: say(text, base + step * f)))
        for g in out.games:
            for st in g.status:
                if not any(st.name == x.name and st.detail == x.detail for x in out.status):
                    out.status.append(st)
        if self.settings.search_parlays and any(g.views for g in out.games):
            say("Looking for parlays with a live price", 0.84)
            self._parlays(out)
        say("Refreshing prices for the picks", 0.93)
        self.rank(out)
        out.seconds = time.time() - began
        if self.store is not None:
            from .track import save_scan
            save_scan(self.store, out)
        say("Done", 1.0)
        return out

    def rank(self, out: ScanResult) -> None:
        """Re-fetch the books behind every candidate, then sort by the edge at the low end of the range."""
        found: List[Pick] = []
        for g in out.games:
            hot = [x for v in g.views for x in v.prices if x.evaluation.label in ("Buy", "Too thin")]
            before = {id(v): v.text for v in g.views if v.best and v.best.evaluation.is_buy and v.best.live}
            if hot:
                self.refresh(g, hot)
            for v in g.views:
                ok = v.best is not None and v.best.evaluation.is_buy and v.best.live
                if id(v) in before and not ok:
                    out.dropped.append("{} ({}): the price moved while the scan ran".format(v.text, g.game.title))
                found.append(Pick(g, v))
        key = lambda p: -p.view.edge
        buys = sorted((p for p in found if p.view.best and p.view.best.evaluation.is_buy and p.view.best.live), key=key)
        self._split(out, buys)
        near = sorted((p for p in found if p.view.best and not p.view.best.evaluation.is_buy and p.view.best.evaluation.net_low is not None
                       and p.view.best.live and 0.05 < p.view.view.p < 0.95), key=key)
        taken = {self._slot(p.view.bet) for p in out.singles + out.leads + out.far}
        out.near = [p for p in self._one_per_idea(near) if self._slot(p.view.bet) not in taken][:12]
        for p in out.singles + out.leads + out.far + out.near:
            self.explain(p.game, p.view)
        self._scenarios(out)
        self._steady_first(out)
        if self.settings.search_parlays and out.games:
            pool = [(p.game.game, p.view) for p in found if p.view.best and p.view.best.live and p.view.edge >= 0 and not self._too_far(p)]
            fcs = {g.game.game_id: g.forecaster for g in out.games if g.forecaster}
            out.ideas = parlays.ideas(pool, fcs, self.settings, taken=out.quoted)

    def _split(self, out: ScanResult, buys: List[Pick]) -> None:
        """Separate bets that something besides the model supports from those resting on the model alone."""
        for p in buys:
            p.view.backing = backing(p.view.view, p.view.best.evaluation, self.calib, self.settings)
        free = not self.settings.require_support
        out.singles = self._one_per_idea([p for p in buys if p.view.backing or free])
        taken = {self._slot(p.view.bet) for p in out.singles}
        alone = self._one_per_idea([p for p in buys if not (p.view.backing or free) and self._slot(p.view.bet) not in taken])
        out.far = [p for p in alone if self._too_far(p)]
        out.leads = [p for p in alone if not self._too_far(p)]

    @staticmethod
    def _steady_first(out: ScanResult) -> None:
        """Leads that clear the price whoever plays come before those that hinge on a doubtful player."""
        out.leads.sort(key=lambda p: (bool(p.view.hinges_on), -p.view.edge))

    def _too_far(self, p: Pick) -> bool:
        return p.view.view.p - p.view.best.evaluation.break_even > self.settings.max_lead_gap

    @staticmethod
    def _slot(bet: Bet) -> Tuple:
        p = bet.prop
        return (p.game_id, "margin" if p.kind == "winner" else p.kind, p.subject, p.stat, bet.yes)

    def _one_per_idea(self, picks: List[Pick]) -> List[Pick]:
        """Neighboring lines on one player and stat are the same bet, so list the best and mention the rest."""
        out: Dict[Tuple, Pick] = {}
        for p in picks:
            slot = self._slot(p.view.bet)
            if slot not in out:
                out[slot] = p
                p.view.also = []
            elif p.view.text not in [out[slot].view.text] + out[slot].view.also:
                out[slot].view.also.append(p.view.text)
        return list(out.values())

    def _parlays(self, out: ScanResult) -> None:
        listings, fcs = {}, {}
        for g in out.games:
            if not g.forecaster:
                continue
            fcs[g.game.game_id] = g.forecaster
            for v in g.views:
                for x in v.prices:
                    if x.listing.venue == "kalshi":
                        listings[(x.listing.market_id, x.listing.side)] = (g.game, x.listing, v.text)
        if listings:
            out.quoted, out.parlay_info = parlays.quoted(self.client, listings, fcs, self.settings)
            err = out.parlay_info.get("error")
            out.status.append(FeedStatus("Kalshi combos", not err, err or "{:,} recent combos searched, {} on these games, {} with a live offer".format(
                out.parlay_info["searched"], out.parlay_info["in_games"], out.parlay_info["with_offer"]), fetched_at=utcnow(),
                used_for="Parlays with a live price"))

    def requote(self, out: ScanResult) -> None:
        """Fetch live books for what is on screen and re-rank it. Forecasts stay as they were."""
        for g in out.games:
            mine = {id(p.view) for p in out.singles + out.leads + out.far + out.near if p.game is g}
            rows = [x for v in g.views if id(v) in mine for x in v.prices if x.live or x.listing.venue == "kalshi"]
            if rows:
                self.refresh(g, rows)
        shown = out.singles + out.leads + out.far
        good = lambda p: p.view.best.evaluation.is_buy and p.view.best.live
        for p in shown:
            if not good(p):
                out.dropped.append("{} ({}): the price moved".format(p.view.text, p.game.game.title))
        every = sorted(shown + out.near, key=lambda p: -p.view.edge)
        self._split(out, [p for p in every if good(p)])
        self._steady_first(out)
        out.near = [p for p in every if not good(p)][:12]
        live = [p for p in out.quoted if p.listing is not None]
        if live:
            try:
                kalshi.refresh(self.client, [p.listing for p in live])
            except FetchError as exc:
                out.status.append(FeedStatus("Kalshi combo order books", False, exc.reason, exc.url, used_for="Parlay prices"))
                return
            fcs = {g.game.game_id: g.forecaster for g in out.games if g.forecaster}
            out.quoted = sorted((parlays.price_parlay(p.legs, p.listing, fcs, self.settings) for p in live), key=lambda p: -p.edge)

    # -- evidence --------------------------------------------------------------------------------
    def explain(self, g: GameScan, v: BetView) -> None:
        """Fill in the research behind one bet. Cheap enough to run on demand."""
        if v.support or g.forecaster is None:
            return
        prop, sim = v.bet.prop, g.forecaster.sim
        log, whose = explain.prop_log(g.model, prop, g.game.home.code, g.game.away.code, v.bet.yes, g.before)
        season = int(g.ctx.game["season"])
        role = explain.role_columns(prop)
        wins = explain.windows(log, season, role) if len(log) else []
        best = v.best
        be = best.evaluation.break_even if best else None
        v.support = explain.support(v.view, log, wins, sim, g.names, whose, be)
        fam = family(prop.league, prop)
        v.risk = explain.risk(v.view, best, sim, g.ctx, g.game, self.calib.error(fam), self.settings.market_gap_flag, g.weather,
                              g.report_hours, sorted(g.uncertain + g.unlisted, key=lambda u: -u["role"]), wins)
        x = explain.values(sim, v.bet)
        rival = ""
        if prop.kind == "player":
            side = g.ctx.home if sim.info[prop.subject].team == g.ctx.home.code else g.ctx.away
            rival = side.opp
        lo, mid, hi = (float(q) for q in pd.Series(x).quantile([0.1, 0.5, 0.9]))
        v.facts = {"mean": float(x.mean()), "low": lo, "median": mid, "high": hi, "windows": wins, "log": log, "role": role, "whose": whose,
                   "meetings": explain.player_head_to_head(log, rival, role) if prop.kind == "player" and len(log) else []}
        v.flags = []
        quote = best.listing.quote if best else None
        if quote is not None and quote.mid is not None and v.view.p - float(quote.mid) >= self.settings.market_gap_flag:
            v.flags.append("Far from the market")
        if prop.kind == "player" and 0 < sim.info[prop.subject].play_prob < 0.9:
            v.flags.append("May not play")

    def _scenarios(self, out: ScanResult) -> None:
        """Re-run the game with an uncertain teammate in and out, and note when that changes a pick."""
        s = self.settings
        for g in out.games:
            rows = [p.view for p in out.singles + out.leads + out.near[:6] if p.game is g]
            doubts = sorted(g.uncertain + g.unlisted, key=lambda u: -u["role"])[:4]
            if not rows or not doubts:
                continue
            for u in doubts:
                runs = {}
                for label, state in (("active", True), ("out", False)):
                    sim = g.model.simulate(g.ctx, s.draws, s.sims_per_draw, s.seed, {u["id"]: state})
                    runs[label] = Forecaster(sim, self.calib, s, g.benchmarks)
                for v in rows:
                    prop = v.bet.prop
                    if prop.kind == "player" and prop.subject == u["id"]:
                        continue
                    row = {"name": u["name"], "status": u["status"], "play": u["play"], "team": u["team"]}
                    for label, fc in runs.items():
                        if fc.sim.supports(prop) or fc.sim.mask(prop).sum() < 5:
                            break
                        view = fc.view(v.bet)
                        # Keep the width of the main range, so a label only changes when the forecast itself moves.
                        guard = view.low if view.low < view.model_low else 1.0
                        view.low = max(min(view.p - (v.view.p - v.view.model_low), guard), 0.0)
                        price = price_listing(view, v.best.listing, s, v.best.live)
                        x = explain.values(fc.sim, v.bet)
                        row[label] = {"p": view.p, "low": view.low, "label": price.evaluation.label, "mean": float(x.mean())}
                    if "active" in row and "out" in row:
                        moved = abs(row["active"]["p"] - row["out"]["p"])
                        clears = [row[k]["label"] in ("Buy", "Too thin") for k in ("active", "out")]
                        row["changes"] = clears[0] != clears[1] and moved >= 0.015
                        if row["changes"] or moved >= 0.03:
                            v.scenarios.append(row)

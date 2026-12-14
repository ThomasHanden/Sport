"""From simulated games to a price worth paying: forecasts, sportsbook checks and payouts for each bet."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np

from .config import Settings
from .contracts import Bet, Prop
from .feeds.base import Listing
from .feeds.odds import Benchmark
from .models.common import Calibration, Forecast, Sim, family, summarize
from .pricing import Evaluation, Payout, Quote, evaluate

# Chance a player leaves for good before halftime. Only 'protected' contracts treat that as a refund.
HALFTIME_EXIT = {"NFL": 0.02, "NBA": 0.01}


@dataclass
class View:
    """What the model thinks of one side of one contract."""
    bet: Bet
    p: float                          # chance this side wins, given the player takes part
    low: float                        # low end used for ranking
    high: float
    model_low: float                  # low end before the sportsbook check
    half: float = 0.0                 # chance of a tie that pays half
    play: float = 1.0                 # chance the player takes part
    benchmark: Optional[float] = None
    benchmark_text: str = ""          # where that number came from, worded to follow it
    independent: bool = False         # the benchmark is a sportsbook's own number, not a reworked model forecast
    forecast: Optional[Forecast] = None


@dataclass
class Price:
    """One venue's price for one bet."""
    listing: Listing
    evaluation: Evaluation
    live: bool = False                # full order book, not just the top price


@dataclass
class BetView:
    """One bet, the forecast, and every venue that sells exactly this contract."""
    view: View
    text: str
    prices: List[Price] = field(default_factory=list)
    flags: List[str] = field(default_factory=list)
    support: str = ""
    risk: str = ""
    facts: Dict[str, object] = field(default_factory=dict)
    scenarios: List[dict] = field(default_factory=list)
    also: List[str] = field(default_factory=list)
    backing: str = ""                 # what supports the model on this one; empty when nothing does

    @property
    def bet(self) -> Bet:
        return self.view.bet

    @property
    def hinges_on(self) -> List[dict]:
        """Doubtful players whose status decides whether this bet clears its price."""
        return [s for s in self.scenarios if s["changes"]]

    @property
    def best(self) -> Optional[Price]:
        """The venue to use: a qualifying price first, then the best value at the low end."""
        order = {"Buy": 0, "Too thin": 1, "Pass": 2, "No quote": 3}
        key = lambda x: (order[x.evaluation.label], -(x.evaluation.net_low if x.evaluation.net_low is not None else -9.0))
        return min(self.prices, key=key) if self.prices else None

    @property
    def edge(self) -> float:
        b = self.best
        return b.evaluation.net_low if b and b.evaluation.net_low is not None else -9.0


class Forecaster:
    """Turns one game's simulation into forecasts, with an optional check against sportsbook lines."""

    def __init__(self, sim: Sim, calib: Calibration, settings: Settings, benchmarks: Sequence[Benchmark] = ()):
        self.sim, self.calib, self.settings = sim, calib, settings
        self.direct: Dict[Prop, Benchmark] = {b.prop: b for b in benchmarks}
        self.weights, self.anchors = self._weights()
        self._cache: Dict[Prop, Tuple[Forecast, Optional[float], str]] = {}

    def _weights(self) -> Tuple[Optional[np.ndarray], List[Benchmark]]:
        """Re-weight simulated games so they agree with the sportsbook spread (or moneyline) and total.

        The whole score distribution slides toward the sportsbook's number, so alternate lines move with it.
        This shows what the same players would be projected for if the sportsbook has the score right. It is a
        check on the forecast, never part of it.
        """
        by_kind = {}
        for b in self.direct.values():
            by_kind.setdefault(b.prop.kind, b)
        side = by_kind.get("margin") or by_kind.get("winner")
        marks = [(self.sim.margin, side), (self.sim.total, by_kind.get("total"))]
        marks = [(x.astype(float), b) for x, b in marks if b is not None]
        if not marks:
            return None, []
        push = [0.0] * len(marks)
        units = [(x - x.mean()) / max(x.std(), 1e-9) for x, _ in marks]
        hits = [self.sim.hits(b.prop) for _, b in marks]

        def weigh(t):
            e = sum(k * u for k, u in zip(t, units))
            w = np.exp(e - e.max())
            return w / w.mean()

        for _ in range(12):                              # each pass solves one line with the others held still
            for i, (_, b) in enumerate(marks):
                target = min(max(b.prob, 0.02), 0.98)
                lo, hi = -3.0, 3.0
                for _ in range(28):
                    push[i] = (lo + hi) / 2
                    w = weigh(push)
                    if float((w * hits[i]).mean()) < target:
                        lo = push[i]
                    else:
                        hi = push[i]
        return weigh(push), [b for _, b in marks]

    def forecast(self, prop: Prop) -> Tuple[Forecast, Optional[float], str]:
        """(forecast, sportsbook-consistent probability, where that came from)."""
        if prop in self._cache:
            return self._cache[prop]
        mask = self.sim.mask(prop)
        hits = self.sim.hits(prop)[mask]
        fam = family(prop.league, prop)
        half = float(self.sim.ties().mean()) if prop.kind == "winner" else 0.0
        fc = summarize(hits, fam, self.calib, self.settings.range_z, half)
        bench, text = None, ""
        if prop in self.direct:
            b = self.direct[prop]
            bench, text = b.prob, "the chance implied by {} with the bookmaker margin removed ({}{})".format(
                b.line, b.source, ", {} books".format(b.books) if b.books > 1 else "")
        elif self.weights is not None:
            w = self.weights[mask]
            total = float(w.sum())
            if total > 0:
                raw = float((w * hits).sum() / total)
                bench = float(self.calib.adjust(fam, np.array(min(max(raw, 1e-5), 1 - 1e-5)))) if prop.kind == "player" else raw
                text = "the model's own forecast if the score goes the way sportsbooks expect. No sportsbook price for this line is on " \
                    "file" if prop.kind == "player" else "the chance implied by the sportsbook spread and total with the bookmaker margin removed"
        self._cache[prop] = (fc, bench, text)
        return self._cache[prop]

    def view(self, bet: Bet) -> View:
        prop = bet.prop
        fc, bench, text = self.forecast(prop)
        half = fc.half
        if bet.yes:
            p, low, high = fc.p, fc.low, fc.high
        else:
            p, low, high = 1 - fc.p - half, max(1 - fc.high - half, 0.0), min(1 - fc.low - half, 1.0)
            bench = None if bench is None else 1 - bench
        if prop.kind == "winner" and bench is not None:
            bench = bench * (1 - half)                # sportsbooks refund ties; here a tie pays half
        guarded = low
        direct = bench is not None and (prop in self.direct or prop.kind != "player")
        if bench is not None and self.settings.benchmark_guard:
            # A direct market line is compared as it is. For player props the sportsbook only fixes the score,
            # so the player's own uncertainty still applies around the shifted forecast.
            guarded = min(low, bench if direct else max(bench - (p - low), 0.0))
        return View(bet, p, guarded, high, low, half, self.sim.play_prob(prop), bench, text, direct, fc)


def backing(view: View, ev: Evaluation, calib: Calibration, settings: Settings) -> str:
    """What supports the model on this bet besides the model, in words. Empty when nothing does.

    Two things count: a sportsbook's own no-margin number that also clears the price, or a market type whose
    past picks beat real exchange prices.
    """
    if ev.all_in is None:
        return ""
    if view.independent and view.benchmark is not None and view.benchmark + 0.5 * view.half - ev.all_in >= settings.min_edge:
        return "Sportsbook odds agree: {:.0f}%, {}".format(100 * view.benchmark, view.benchmark_text)
    rec = calib.proven(family(view.bet.prop.league, view.bet.prop))
    if rec:
        return "Past picks on this market beat Kalshi's prices: they won {:.0f}% and needed {:.0f}% ({:,} picks)".format(
            100 * rec["won"], 100 * rec["needed"], rec["picks"])
    return ""


def payouts(view: View, quote: Optional[Quote]) -> Tuple[Payout, Payout]:
    """What a contract is worth at the forecast and at the low end, including the sit-out rule."""
    bet, play = view.bet, view.play
    rule = bet.terms.absent
    if bet.prop.kind != "player" or rule == "n/a":
        return Payout(view.p, view.half), Payout(view.low, view.half)
    if rule == "loses":                               # the No side wins if he never plays
        sit = 0.0 if bet.yes else 1 - play
        return Payout(play * view.p + sit), Payout(play * view.low + sit)
    # Refunded at the venue's last fair price, so value that branch at the current midpoint.
    mid = float(quote.mid) if quote is not None and quote.mid is not None else view.low
    p, low, action = view.p, view.low, play
    if rule == "protected":
        out = HALFTIME_EXIT[bet.prop.league]
        shift = (lambda x: min(x / (1 - out), 1.0)) if bet.yes else (lambda x: max((x - out) / (1 - out), 0.0))
        p, low, action = shift(p), shift(low), play * (1 - out)
    return Payout(p, 0.0, action, mid), Payout(low, 0.0, action, mid)


def price_listing(view: View, listing: Listing, settings: Settings, live: bool) -> Price:
    best, low = payouts(view, listing.quote)
    ev = evaluate(best, low, listing.quote, settings.quantity, listing.fees, settings.min_edge, listing.ticks)
    if not live and ev.label in ("Buy", "Too thin") and listing.quote is not None and not listing.quote.depth_known:
        ev.flags.append("Top price only")
    return Price(listing, ev, live)

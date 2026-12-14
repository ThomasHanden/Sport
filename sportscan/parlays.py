"""Two- and three-leg combinations.

Legs from the same game are read from the same simulated games, so shared pass attempts, shots and score are
counted once. Probabilities are multiplied only across different games.

Each combination is valued twice: on the model's chance for every leg, and on what the legs sell for as
singles. Both use the same simulated dependency. The second one is the check, because single prices have
proved accurate and the combo's own price plays no part in either.
"""
from __future__ import annotations

import datetime as dt
import itertools
import math
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np

from .config import Settings
from .contracts import STATS, Bet
from .feeds import kalshi
from .feeds.base import Game, Listing
from .http import Client, FetchError
from .models.common import Calibration, Sim, family
from .pricing import Evaluation, Payout, Ticks, dec, evaluate, max_buy_price
from .value import BetView, Forecaster

# How far the simulated dependency between legs could be off, as a share of its effect.
DEPENDENCY_ERROR = 0.25


@dataclass
class Leg:
    game: Game
    bet: Bet
    text: str
    p: float                                   # chance on its own, given the player takes part
    listing: Optional[Listing] = None
    cost: Optional[float] = None               # what the leg costs as a single, fees included
    edge: float = -9.0


@dataclass
class Joint:
    p: float                                   # chance every leg wins, given every player takes part
    low: float
    high: float
    product: float                             # what multiplying the legs would have said
    action: float = 1.0                        # chance nobody sits out
    prices: Optional[float] = None             # chance every leg wins if the singles market has each leg right
    prices_low: Optional[float] = None         # the same from the legs' bids, less some doubt about the dependency
    dependency: str = ""
    same_game: bool = False


@dataclass
class Parlay:
    legs: List[Leg]
    joint: Optional[Joint]
    label: str                                 # Buy, Model lead, Pass, Too thin, No quote, Unpriced idea or No estimate
    reason: str = ""
    evaluation: Optional[Evaluation] = None
    listing: Optional[Listing] = None
    worth: Optional[float] = None              # highest price worth considering on the model's numbers
    worth_prices: Optional[float] = None       # the same on the legs' own prices

    @property
    def edge(self) -> float:
        return self.evaluation.net_low if self.evaluation and self.evaluation.net_low is not None else -9.0

    def limit(self, need_support: bool) -> Optional[float]:
        """Highest price worth considering. If a Buy needs support, both valuations must clear it."""
        if not need_support:
            return self.worth
        return None if self.worth is None or self.worth_prices is None else min(self.worth, self.worth_prices)

    @property
    def title(self) -> str:
        return " + ".join(leg.text for leg in self.legs)

    @property
    def scope(self) -> str:
        return "Same game" if len({leg.game.game_id for leg in self.legs}) == 1 else "Cross-game"


# -- joint probability --------------------------------------------------------------------------
def _side_hits(sim: Sim, bet: Bet) -> np.ndarray:
    if bet.prop.kind == "winner" and not bet.yes:
        return sim.margin < 0                  # a tie is not a win for either side
    h = sim.hits(bet.prop)
    return h if bet.yes else ~h


def _group(forecaster: Forecaster, bets: Sequence[Bet]) -> Tuple[np.ndarray, List[float], List[float], float]:
    """Per-draw chance that all these legs from one game win, plus raw and calibrated chances of each."""
    sim = forecaster.sim
    mask = sim.mask(*[b.prop for b in bets])
    hits = [_side_hits(sim, b) for b in bets]
    every = np.logical_and.reduce(hits)[mask]
    raw = [float(h[mask].mean()) for h in hits]
    fixed = [forecaster.view(b).p for b in bets]
    live = np.ones(len(mask), dtype=bool)
    for b in bets:
        live &= sim.mask(b.prop)
    return every.mean(axis=1), raw, fixed, float(live.mean())


def joint_probability(items: Sequence[Tuple[Forecaster, Bet]], settings: Settings) -> Joint:
    """Chance that all legs win. `items` pairs each bet with its own game's forecaster."""
    groups: Dict[int, Tuple[Forecaster, List[Bet]]] = {}
    for fc, bet in items:
        groups.setdefault(id(fc), (fc, []))[1].append(bet)
    p = product = action = 1.0
    rel_var = rel_calib = 0.0
    effect = 1.0
    for fc, bets in groups.values():
        per_draw, raw, fixed, live = _group(fc, bets)
        if len(per_draw) < 4:
            raise ValueError("The players in these legs are rarely active together, so there is no joint sample")
        m = fc.sim.home.shape[1]
        mean = float(per_draw.mean())
        if mean < 0.002:
            raise ValueError("These legs almost never win together in the simulation, too rarely to price")
        noise = float(np.mean(per_draw * (1 - per_draw)) / max(m - 1, 1))
        rel_var += max(float(per_draw.var(ddof=1)) - noise, 0.0) / mean ** 2
        scale = math.prod(f / max(r, 1e-6) for f, r in zip(fixed, raw))      # each leg's calibration correction
        floor, cap = max(0.0, sum(fixed) - (len(fixed) - 1)), min(fixed)
        g = min(max(mean * scale, floor), cap)
        alone = math.prod(fixed)
        effect *= g / max(alone, 1e-9)
        p *= g
        product *= alone
        action *= live
        # Past forecast errors can lean the same way for every leg, so add them instead of averaging them out.
        for b, f in zip(bets, fixed):
            err = fc.calib.error(family(b.prop.league, b.prop)) * min(1.0, 2 * math.sqrt(max(f * (1 - f), 1e-6)))
            rel_calib += err / max(f, 0.02)
    lean = DEPENDENCY_ERROR * abs(1 - 1 / max(effect, 1e-6))
    sd = p * math.sqrt(rel_var + rel_calib ** 2 + lean ** 2)
    z = settings.range_z
    return Joint(p, max(p - z * sd, 0.0), min(p + z * sd, 1.0), product, action, same_game=len(groups) == 1 and len(items) > 1)


def set_chances(table: np.ndarray, chances: Sequence[float]) -> float:
    """Chance every leg wins once each leg is given its own chance, keeping how the legs move together.

    `table` has one two-long axis per leg (lost, won) holding how often each mix of results came up. Scaling
    rows and columns until every leg matches its target leaves the odds ratios between legs unchanged.
    """
    t = np.asarray(table, float) + 1e-9
    for _ in range(80):
        for axis, q in enumerate(chances):
            q = min(max(q, 1e-4), 1 - 1e-4)
            lost, won = t.take(0, axis=axis).sum(), t.take(1, axis=axis).sum()
            shape = [1] * t.ndim
            shape[axis] = 2
            t = t * np.array([(1 - q) / lost, q / won]).reshape(shape)
    return float(t[(1,) * t.ndim])


def value_from_prices(legs: Sequence[Leg], forecasters: Dict[str, Forecaster]) -> Tuple[Optional[float], Optional[float]]:
    """(fair, cautious) chance that every leg wins, using what each leg sells for on its own."""
    groups: Dict[str, List[Leg]] = {}
    for leg in legs:
        q = leg.listing.quote if leg.listing is not None else None
        if q is None or q.bid is None or q.best is None:
            return None, None
        groups.setdefault(leg.game.game_id, []).append(leg)
    fair = cautious = 1.0
    for gid, mine in groups.items():
        sim = forecasters[gid].sim
        mask = sim.mask(*[leg.bet.prop for leg in mine])
        hits = [_side_hits(sim, leg.bet)[mask].ravel().astype(int) for leg in mine]
        table = np.zeros((2,) * len(mine))
        np.add.at(table, tuple(hits), 1.0)
        mids, bids = [float(leg.listing.quote.mid) for leg in mine], [float(leg.listing.quote.bid) for leg in mine]
        both = set_chances(table, mids)
        lift = both / max(math.prod(mids), 1e-6)
        fair *= both
        cautious *= set_chances(table, bids) * (1 - DEPENDENCY_ERROR * abs(1 - 1 / max(lift, 1e-6)))
    return fair, max(cautious, 0.0)


def dependency_text(legs: Sequence[Leg], forecasters: Dict[str, Forecaster], joint: Joint) -> str:
    """The strongest link between two legs, in words."""
    best, words = 0.0, ""
    for a, b in itertools.combinations(legs, 2):
        if a.game.game_id != b.game.game_id:
            continue
        sim = forecasters[a.game.game_id].sim
        mask = sim.mask(a.bet.prop, b.bet.prop)
        x, y = _side_hits(sim, a.bet)[mask], _side_hits(sim, b.bet)[mask]
        both, alone = float((x & y).mean()), float(x.mean() * y.mean())
        lift = both / max(alone, 1e-9) - 1
        if abs(lift) >= abs(best):
            best = lift
            if abs(lift) < 0.04:
                words = "Weak. {}, but both win {:.0f}% of the time, about what unrelated legs would".format(_link(sim, a, b, lift), 100 * both)
            else:
                words = "{}. Both win {:.0f}% of the time, against {:.0f}% if they were unrelated".format(
                    _link(sim, a, b, lift), 100 * both, 100 * alone)
    if not words:
        return "None: the legs are in different games, so their chances are multiplied"
    if len({leg.game.game_id for leg in legs}) > 1:
        words += ". The other game is treated as independent"
    return words


def _link(sim: Sim, a: Leg, b: Leg, lift: float) -> str:
    pa, pb = a.bet.prop, b.bet.prop
    if pa.kind == "player" and pb.kind == "player":
        ia, ib = sim.info[pa.subject], sim.info[pb.subject]
        if pa.subject == pb.subject:
            return "Both legs are about {}".format(ia.name)
        if ia.team == ib.team:
            if sim.league == "NFL" and "QB" in (ia.position, ib.position) and ia.position != ib.position:
                qb, other = (ia, ib) if ia.position == "QB" else (ib, ia)
                return "{}'s passing and {}'s catches come from the same throws".format(qb.name, other.name)
            if lift < 0:
                return "{} and {} compete for the same {}".format(ia.name, ib.name, "targets and carries" if sim.league == "NFL" else "shots and minutes")
            return "{} and {} both gain when their team plays a high-scoring, close game".format(ia.name, ib.name)
        return "{} and {} both depend on the pace and score of the same game".format(ia.name, ib.name)
    if "player" in (pa.kind, pb.kind):
        who = sim.info[(pa if pa.kind == "player" else pb).subject].name
        other = pb if pa.kind == "player" else pa
        what = {"total": "the total score", "team_total": "a team's score", "margin": "the margin", "winner": "who wins"}[other.kind]
        return "{}'s numbers move with {}".format(who, what)
    return "Both legs depend on the same final score"


# -- combos already on offer --------------------------------------------------------------------
def quoted(client: Client, listings: Dict[Tuple[str, str], Tuple[Game, Listing, str]], forecasters: Dict[str, Forecaster],
           settings: Settings, until: Optional[dt.datetime] = None) -> Tuple[List[Parlay], dict]:
    """Public Kalshi combos with a live offer whose legs are all in this scan.

    listings maps (market ticker, side) to its game, listing and wording.
    """
    info = {"searched": 0, "two_three": 0, "in_games": 0, "with_offer": 0, "unmodelled": {}, "complete": True, "error": "",
            "minutes": settings.parlay_lookback_minutes}
    try:
        got = kalshi.combo_listings(client, settings.parlay_lookback_minutes, settings.parlay_max_pages, until)
    except FetchError as exc:
        info["error"] = exc.reason
        return [], info
    info.update(searched=got["seen"], two_three=len(got["markets"]), complete=got["complete"])
    if got["errors"] and not got["markets"]:
        info["error"] = "The combo list did not load"
    games = {t.split("-")[1] for t in (listing.market_id for _, listing, _ in listings.values()) if "-" in t}
    found: List[Tuple[dict, List[Tuple[Game, Listing, str]]]] = []
    for m in got["markets"]:
        legs = m.get("mve_selected_legs") or []
        if not all(str(x.get("market_ticker", "")).split("-")[1:2] and x["market_ticker"].split("-")[1] in games for x in legs):
            continue
        info["in_games"] += 1
        if int(m.get("allowed_leg_misses") or 0) != 0:
            continue
        ask = float(m.get("yes_ask_dollars") or 0)
        if not 0 < ask < 1 or float(m.get("yes_ask_size_fp") or 0) <= 0:
            continue
        info["with_offer"] += 1
        matched = [listings.get((x["market_ticker"], x["side"])) for x in legs]
        if any(x is None for x in matched):
            missing = next(x["market_ticker"].split("-")[0] for x, y in zip(legs, matched) if y is None)
            info["unmodelled"][missing] = info["unmodelled"].get(missing, 0) + 1
            continue
        found.append((m, matched))
    out: List[Parlay] = []
    combos: List[Listing] = []
    for m, matched in found:
        ticks = kalshi.price_grid(m)
        # Kalshi has no documented page address for a combo, so link the first leg's game page instead.
        listing = Listing("kalshi", m["ticker"], "yes", matched[0][1].bet, "Combo of these legs", "Yes", "Combos", matched[0][1].url,
                          kalshi.fee_model(settings), ticks, rules=m.get("rules_primary") or "")
        combos.append(listing)
    try:
        if combos:
            kalshi.refresh(client, combos)
    except FetchError as exc:
        info["error"] = "Combo order books did not load: " + exc.reason
        return [], info
    for (m, matched), listing in zip(found, combos):
        legs = [make_leg(g, x, text, forecasters[g.game_id]) for g, x, text in matched]
        out.append(price_parlay(legs, listing, forecasters, settings))
    best: Dict[Tuple, Parlay] = {}
    for p in out:                                     # the same legs can be listed more than once
        key = tuple(sorted(str(leg.bet.key) for leg in p.legs))
        if key not in best or p.edge > best[key].edge:
            best[key] = p
    return sorted(best.values(), key=lambda p: -p.edge), info


def make_leg(game: Game, listing: Listing, text: str, forecaster: Forecaster) -> Leg:
    return Leg(game, listing.bet, text, forecaster.view(listing.bet).p, listing)


def price_parlay(legs: List[Leg], listing: Optional[Listing], forecasters: Dict[str, Forecaster], settings: Settings) -> Parlay:
    """Value one exact combination, with or without a live price."""
    try:
        joint = joint_probability([(forecasters[leg.game.game_id], leg.bet) for leg in legs], settings)
    except ValueError as exc:
        return Parlay(legs, None, "No estimate", str(exc), listing=listing)
    joint.dependency = dependency_text(legs, forecasters, joint)
    joint.prices, joint.prices_low = value_from_prices(legs, forecasters)
    limit = lambda value: None if value is None else max_buy_price(
        value, settings.quantity, kalshi.fee_model(settings), Ticks.uniform("0.001"), settings.min_edge)
    caps = [None if c is None else float(c) for c in (limit(joint.low), limit(joint.prices_low))]
    if listing is None:
        return Parlay(legs, joint, "Unpriced idea", "No live quote for this exact combination", worth=caps[0], worth_prices=caps[1])
    quote = listing.quote
    # If a leg is voided Kalshi settles the whole combo at its own fair price, so that branch is valued at the midpoint.
    mid = float(quote.mid) if quote is not None and quote.mid is not None else joint.low
    ev = evaluate(Payout(joint.p, 0.0, joint.action, mid), Payout(joint.low, 0.0, joint.action, mid), quote, settings.quantity,
                  listing.fees, settings.min_edge, listing.ticks)
    label, reason = ev.label, ev.reason
    if ev.is_buy and settings.require_support:
        if joint.prices_low is None:
            label, reason = "Model lead", "A leg has no two-sided price of its own, so nothing confirms the model"
        elif joint.prices_low - ev.all_in < settings.min_edge:
            label, reason = "Model lead", "Going by the legs' own prices it is worth {:.1f}¢, so only the model likes it".format(100 * joint.prices)
        else:
            reason = "The legs' own prices also make it worth more than it costs: {:.1f}¢".format(100 * joint.prices)
    return Parlay(legs, joint, label, reason, ev, listing, ev.max_buy, caps[1])


# -- ideas with no live quote -------------------------------------------------------------------
def ideas(views: Sequence[Tuple[Game, BetView]], forecasters: Dict[str, Forecaster], settings: Settings, limit: int = 6,
          taken: Sequence[Parlay] = ()) -> List[Parlay]:
    """Combinations whose joint chance beats what their legs cost as singles by the most."""
    legs: List[Leg] = []
    for game, v in views:
        b = v.best
        if b is None or b.evaluation.all_in is None or v.edge < 0 or not 0.25 <= v.view.p <= 0.92:
            continue
        legs.append(Leg(game, v.bet, v.text, v.view.p, b.listing, b.evaluation.all_in, v.edge))
    legs.sort(key=lambda x: -x.edge)
    per_game: Dict[str, int] = {}
    pool, seen = [], set()
    for leg in legs:
        p = leg.bet.prop
        slot = (p.game_id, p.kind if p.kind != "winner" else "margin", p.subject, p.stat)
        if slot in seen or per_game.get(p.game_id, 0) >= 8:
            continue                                  # one line per player and stat: the rest are the same bet
        seen.add(slot)
        per_game[p.game_id] = per_game.get(p.game_id, 0) + 1
        pool.append(leg)
    done = {tuple(sorted(str(leg.bet.key) for leg in p.legs)) for p in taken}
    scored = []
    for size, cap in ((2, 24), (3, 11)):
        for combo in itertools.combinations(pool[:cap], size):
            who = [leg.bet.prop.subject for leg in combo if leg.bet.prop.kind == "player"]
            if len(set(who)) < len(who) or tuple(sorted(str(leg.bet.key) for leg in combo)) in done:
                continue
            parlay = price_parlay(list(combo), None, forecasters, settings)
            if parlay.joint is None or parlay.worth is None or parlay.joint.p < 0.06:
                continue
            market = math.prod(leg.cost for leg in combo)
            gain = parlay.joint.low - market
            if gain >= settings.min_edge:
                scored.append((gain, parlay))
    scored.sort(key=lambda x: -x[0])
    out: List[Parlay] = []
    used: Dict[str, int] = {}
    kinds: Dict[Tuple[str, int], int] = {}
    for _, p in scored:
        keys = [str(leg.bet.key) for leg in p.legs]
        kind = (p.scope, len(p.legs))
        if any(used.get(k, 0) >= 2 for k in keys) or kinds.get(kind, 0) >= 2:
            continue                                  # show a spread of ideas, not one idea six times
        for k in keys:
            used[k] = used.get(k, 0) + 1
        kinds[kind] = kinds.get(kind, 0) + 1
        out.append(p)
        if len(out) >= limit:
            break
    return out

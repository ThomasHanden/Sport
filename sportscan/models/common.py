"""Pieces shared by the NFL and NBA models."""
from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

import numpy as np

from ..config import CALIBRATION_PATH
from ..contracts import Prop


def ridge(X: np.ndarray, y: np.ndarray, w: np.ndarray, penalty: np.ndarray, prior: np.ndarray) -> np.ndarray:
    """Weighted ridge regression that shrinks toward `prior`."""
    # numpy's matmul raises false floating-point warnings on Apple's Accelerate library, so silence them
    # here and check the answer instead.
    with np.errstate(all="ignore"):
        A = X.T @ (X * w[:, None]) + np.diag(penalty)
        b = X.T @ (w * y) + penalty * prior
    out = np.linalg.solve(A, b)
    if not np.all(np.isfinite(out)):
        raise ValueError("Ratings did not solve")
    return out


def decay(age: np.ndarray, half_life: float) -> np.ndarray:
    return 0.5 ** (np.maximum(age, 0.0) / half_life)


def fit_total(parts: np.ndarray, total, cap: float) -> np.ndarray:
    """Shift shares on the logit scale so they sum to `total` with none above `cap`.

    Used when a teammate is out: everyone gains, starters already near the cap gain least.
    parts has shape (draws, players); total is a scalar or (draws,).
    """
    x = np.clip(parts / cap, 1e-6, 1 - 1e-6)
    logit = np.log(x / (1 - x))
    target = np.minimum(np.broadcast_to(np.asarray(total, float), parts.shape[:1]), cap * parts.shape[1] * 0.995)
    lo, hi = np.full(parts.shape[0], -12.0), np.full(parts.shape[0], 12.0)
    for _ in range(40):
        mid = (lo + hi) / 2
        s = (cap / (1 + np.exp(-(logit + mid[:, None])))).sum(axis=1)
        lo, hi = np.where(s < target, mid, lo), np.where(s < target, hi, mid)
    return cap / (1 + np.exp(-(logit + ((lo + hi) / 2)[:, None])))


def multinomial_rows(rng: np.random.Generator, n: np.ndarray, p: np.ndarray) -> np.ndarray:
    """One multinomial draw per row. n: (N,), p: (N, K) with rows summing to 1."""
    out = np.zeros(p.shape, dtype=np.int32)
    left = n.astype(np.int64).copy()
    rest = np.ones(p.shape[0])
    for j in range(p.shape[1] - 1):
        share = np.clip(np.divide(p[:, j], rest, out=np.zeros_like(rest), where=rest > 1e-12), 0.0, 1.0)
        draw = rng.binomial(left, share)
        out[:, j] = draw
        left -= draw
        rest -= p[:, j]
    out[:, -1] = left
    return out


@dataclass
class PlayerInfo:
    """What the forecast assumed about one player, kept for the explanation and the research tables."""
    player_id: str
    name: str
    team: str
    position: str
    play_prob: float = 1.0
    status: str = ""                    # e.g. 'Questionable (Ankle), limited'
    features: Dict[str, float] = field(default_factory=dict)


@dataclass
class Sim:
    """Joint simulated outcomes of one game: every market and every parlay reads the same games.

    Arrays have shape (draws, sims). A draw is one plausible set of team and player strengths, so the spread
    between draws is what the probability range is built from.
    """
    league: str
    home: np.ndarray
    away: np.ndarray
    players: Dict[str, Dict[str, np.ndarray]]
    info: Dict[str, PlayerInfo]
    active: Dict[str, np.ndarray] = field(default_factory=dict)      # player -> (draws,) took part
    meta: Dict[str, object] = field(default_factory=dict)

    @property
    def margin(self) -> np.ndarray:
        return self.home - self.away

    @property
    def total(self) -> np.ndarray:
        return self.home + self.away

    def supports(self, prop: Prop) -> Optional[str]:
        """None if this proposition can be forecast, otherwise the reason it cannot."""
        if prop.kind != "player":
            return None
        stats = self.players.get(prop.subject)
        if stats is None:
            return "No usable playing-time projection for this player"
        if prop.stat not in stats:
            return "This stat is not modelled for this player's position"
        return None

    def mask(self, *props: Prop) -> np.ndarray:
        """Draws in which every named player takes part. Player bets are void otherwise."""
        out = np.ones(self.home.shape[0], dtype=bool)
        for prop in props:
            if prop.kind == "player" and prop.subject in self.active:
                out &= self.active[prop.subject]
        return out

    def hits(self, prop: Prop) -> np.ndarray:
        """True where 'value >= threshold' happened. Use with mask(): rows stay aligned across players."""
        if prop.kind == "winner":
            return self.margin > 0
        if prop.kind == "margin":
            return self.margin >= prop.threshold
        if prop.kind == "total":
            return self.total >= prop.threshold
        if prop.kind == "team_total":
            side = self.home if prop.subject == self.meta["home_code"] else self.away
            return side >= prop.threshold
        return self.players[prop.subject][prop.stat] >= prop.threshold

    def ties(self) -> np.ndarray:
        return self.margin == 0

    def play_prob(self, prop: Prop) -> float:
        if prop.kind != "player":
            return 1.0
        return self.info[prop.subject].play_prob


# -- probability ranges -------------------------------------------------------------------------
def family(league: str, prop: Prop) -> str:
    """Markets that share one calibration record."""
    return "{}:{}".format(league, prop.stat if prop.kind == "player" else prop.kind)


class Calibration:
    """Out-of-sample record of each market family, written by models/backtest.py."""

    def __init__(self, raw: Optional[dict] = None):
        if raw is None:
            try:
                raw = json.loads(CALIBRATION_PATH.read_text())
            except (OSError, ValueError):
                raw = {}
        self.raw = raw
        self.families = raw.get("families", {})

    def record(self, fam: str) -> dict:
        return self.families.get(fam, {})

    def error(self, fam: str) -> float:
        """Typical gap between predicted and actual frequency on unseen games, in probability."""
        return float(self.record(fam).get("error", self.raw.get("default_error", 0.05)))

    def price_test(self, league: str) -> dict:
        """How past picks did against real exchange prices. See models/past_prices.py."""
        return self.raw.get("price_test", {}).get(league, {})

    def proven(self, fam: str) -> Optional[dict]:
        """The market's price-test record, if its past picks won more often than their prices needed."""
        league, _, key = fam.partition(":")
        rec = self.price_test(league).get("families", {}).get(key)
        return rec if rec and rec.get("proven") else None

    def gap_record(self, league: str, gap: float) -> Optional[dict]:
        """How past picks did when the model was this far above the price."""
        return next((g for g in self.price_test(league).get("gaps", []) if g["above"] < gap <= g["upto"]), None)

    def adjust(self, fam: str, p: np.ndarray) -> np.ndarray:
        """Correct over- or under-confidence measured on the tuning seasons (not the test season)."""
        slope = float(self.record(fam).get("slope", 1.0))
        shift = float(self.record(fam).get("shift", 0.0))
        if slope == 1.0 and shift == 0.0:
            return p
        q = np.clip(p, 1e-5, 1 - 1e-5)
        z = shift + slope * np.log(q / (1 - q))
        return 1 / (1 + np.exp(-z))


@dataclass
class Forecast:
    """Win chance with its range. All values are conditional on the player taking part."""
    p: float
    low: float
    high: float
    half: float = 0.0             # chance of a tie paying half (NFL winner)
    spread: float = 0.0           # standard deviation behind the range
    model_sd: float = 0.0         # part that comes from uncertain strengths
    calib_sd: float = 0.0         # part that comes from past forecast errors
    raw: float = 0.0              # before the calibration correction


def summarize(hits: np.ndarray, fam: str, calib: Calibration, z: float, half: float = 0.0) -> Forecast:
    """Turn (draws, sims) outcomes into a probability and a range.

    The range adds two errors: disagreement between strength draws (with simulation noise removed) and the
    family's past error on unseen games. Low and high are p -/+ z standard deviations.
    """
    per_draw = hits.mean(axis=1)
    raw = float(per_draw.mean())
    m = hits.shape[1]
    noise = float(np.mean(per_draw * (1 - per_draw)) / max(m - 1, 1))
    var = max(float(per_draw.var(ddof=1)) - noise, 0.0) if len(per_draw) > 1 else 0.0
    p = float(calib.adjust(fam, np.array(raw)))
    # The correction stretches or squeezes the range by its local slope.
    q = min(max(raw, 1e-4), 1 - 1e-4)
    slope = float(calib.record(fam).get("slope", 1.0)) * p * (1 - p) / (q * (1 - q)) if 0 < p < 1 else 1.0
    model_sd = math.sqrt(var) * min(max(slope, 0.2), 3.0)
    # Past errors shrink near 0 and 1, where there is less room to be wrong.
    calib_sd = calib.error(fam) * min(1.0, 2.0 * math.sqrt(max(p * (1 - p), 1e-6)))
    sd = math.sqrt(model_sd ** 2 + calib_sd ** 2)
    return Forecast(p, max(0.0, p - z * sd), min(1.0, p + z * sd), half, sd, model_sd, calib_sd, raw)

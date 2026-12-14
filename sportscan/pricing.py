"""Fees, order-book walking and expected value. All money math uses Decimal.

Fee sources (checked Dec 13, 2026):
  Kalshi            0.07 x C x P x (1-P), https://docs.kalshi.com/getting_started/fee_rounding
  Polymarket US     theta x C x p x (1-p), https://docs.polymarket.us/fees
  Polymarket Intl   rate x C x p x (1-p), https://docs.polymarket.com/trading/fees
"""
from __future__ import annotations

import datetime as dt
from dataclasses import dataclass, field
from decimal import ROUND_CEILING, ROUND_FLOOR, ROUND_HALF_EVEN, ROUND_HALF_UP, Decimal
from typing import List, Optional, Sequence

from .timeutil import ET, age_text, utcnow

ZERO = Decimal(0)
ONE = Decimal(1)
CENT = Decimal("0.01")
MICRO = Decimal("0.000001")


def dec(value) -> Decimal:
    return value if isinstance(value, Decimal) else Decimal(str(value))


def _round_to(value: Decimal, step: Decimal, how) -> Decimal:
    return (value / step).to_integral_value(rounding=how) * step


@dataclass(frozen=True)
class Level:
    """`qty` contracts for sale at `price` dollars each."""
    price: Decimal
    qty: Decimal


def levels(pairs) -> List[Level]:
    """Asks to buy from, cheapest first, ignoring empty or impossible levels."""
    out = [Level(dec(p), dec(q)) for p, q in pairs]
    return sorted((x for x in out if ZERO < x.price < ONE and x.qty > ZERO), key=lambda x: x.price)


# -- fees ---------------------------------------------------------------------------------------
class FeeModel:
    note = ""

    def order_fee(self, fills: Sequence[Level]) -> Decimal:
        raise NotImplementedError


@dataclass(frozen=True)
class FlatFee(FeeModel):
    """A fixed dollar fee per contract."""
    per_contract: Decimal = ZERO

    def order_fee(self, fills):
        return sum((f.qty for f in fills), ZERO) * dec(self.per_contract)


@dataclass(frozen=True)
class KalshiFee(FeeModel):
    multiplier: Decimal = ONE
    # Balance precision: $0.0001 for accounts opened on Kalshi, $0.01 through a broker.
    precision: Decimal = Decimal("0.0001")
    rate: Decimal = Decimal("0.07")
    note = "Kalshi taker fee: 7% × price × (1 − price) per contract, plus balance rounding"

    def order_fee(self, fills):
        banked = total = ZERO
        for f in fills:
            trade = _round_to(self.rate * self.multiplier * f.qty * f.price * (ONE - f.price), MICRO, ROUND_CEILING)
            change = -(f.price * f.qty) - trade
            rounding = change - _round_to(change, self.precision, ROUND_FLOOR)
            banked += rounding
            rebate = _round_to(min(banked, trade + rounding), self.precision, ROUND_FLOOR)
            banked -= rebate
            total += trade + rounding - rebate
        return total


# The combo formula gains a term at 1:00 PM ET on Dec 17, 2026.
COMBO_FEE_CHANGE = dt.datetime(2026, 12, 17, 13, 0, tzinfo=ET)


@dataclass(frozen=True)
class PolymarketUSFee(FeeModel):
    theta: Decimal = Decimal("0.11")
    combo: bool = False
    at: Optional[dt.datetime] = None
    note = "Polymarket US taker fee: your tier's rate × price × (1 − price) per contract, rounded to the cent"

    def _exact(self, f: Level) -> Decimal:
        p, q = f.price, ONE - f.price
        if not self.combo:
            return self.theta * f.qty * p * q
        fee = f.qty * p * (self.theta * q + Decimal("0.06") * q ** 4)
        if (self.at or utcnow()) >= COMBO_FEE_CHANGE:
            fee += Decimal("0.60") * p ** 8 * f.qty * p * q
        return fee

    def order_fee(self, fills):
        total = exact = ZERO
        for f in fills:
            piece = self._exact(f)
            exact += piece
            cap = exact.quantize(CENT, rounding=ROUND_HALF_EVEN)
            total += max(ZERO, min(piece.quantize(CENT, rounding=ROUND_HALF_EVEN), cap - total))
        return total


@dataclass(frozen=True)
class PolymarketIntlFee(FeeModel):
    rate: Decimal = Decimal("0.05")
    note = "Polymarket taker fee: 5% × price × (1 − price) per contract"

    def order_fee(self, fills):
        raw = sum((self.rate * f.qty * f.price * (ONE - f.price) for f in fills), ZERO)
        return raw.quantize(Decimal("0.00001"), rounding=ROUND_HALF_UP)


# -- quotes -------------------------------------------------------------------------------------
@dataclass
class Quote:
    """What it costs to BUY one side of one contract right now."""
    asks: List[Level]
    fetched_at: dt.datetime
    bid: Optional[Decimal] = None          # best price this side could be sold at
    depth_known: bool = True               # False when only the top price is known
    venue_time: Optional[dt.datetime] = None
    ticks: Optional["Ticks"] = None

    @property
    def best(self) -> Optional[Decimal]:
        return self.asks[0].price if self.asks else None

    @property
    def mid(self) -> Optional[Decimal]:
        if self.best is None:
            return None
        return (self.best + self.bid) / 2 if self.bid is not None else self.best

    def size_up_to(self, price: Decimal) -> Decimal:
        return sum((a.qty for a in self.asks if a.price <= price), ZERO)

    def age(self, now: Optional[dt.datetime] = None) -> str:
        return age_text(self.fetched_at, now)


@dataclass(frozen=True)
class Ticks:
    """Allowed prices, as (start, end, step) bands."""
    bands: tuple = ((ZERO, ONE, CENT),)

    @classmethod
    def uniform(cls, step) -> "Ticks":
        return cls(((ZERO, ONE, dec(step)),))

    def mirrored(self) -> "Ticks":
        """Grid for the other side of the same contract."""
        return Ticks(tuple((ONE - b, ONE - a, s) for a, b, s in reversed(self.bands)))

    def prices(self) -> List[Decimal]:
        seen = set()
        for start, end, step in self.bands:
            n = int((end - start) / step)
            seen.update(start + step * i for i in range(n + 1))
        return sorted(p for p in seen if ZERO < p < ONE)


@dataclass
class Fill:
    fills: List[Level]
    wanted: Decimal

    @property
    def qty(self) -> Decimal:
        return sum((f.qty for f in self.fills), ZERO)

    @property
    def cost(self) -> Decimal:
        return sum((f.qty * f.price for f in self.fills), ZERO)

    @property
    def complete(self) -> bool:
        return self.qty >= self.wanted

    @property
    def avg_price(self) -> Optional[Decimal]:
        return self.cost / self.qty if self.qty else None

    @property
    def worst_price(self) -> Optional[Decimal]:
        return self.fills[-1].price if self.fills else None


def walk(asks: Sequence[Level], qty) -> Fill:
    """Buy `qty` contracts from the cheapest offers up."""
    left = wanted = dec(qty)
    fills: List[Level] = []
    for ask in asks:
        if left <= ZERO:
            break
        take = min(left, ask.qty)
        fills.append(Level(ask.price, take))
        left -= take
    return Fill(fills, wanted)


# -- value --------------------------------------------------------------------------------------
@dataclass(frozen=True)
class Payout:
    """Chances for one contract, before fees.

    win     chance it pays $1, given it has action
    half    chance it pays 50c (an NFL tie), given it has action
    action  chance it has action at all (the player takes the field)
    void    what it pays when it does not, i.e. the venue's fair price
    """
    win: float
    half: float = 0.0
    action: float = 1.0
    void: float = 0.0

    @property
    def value(self) -> float:
        return self.action * (self.win + 0.5 * self.half) + (1.0 - self.action) * self.void

    def break_even(self, all_in: float) -> float:
        """Win chance, given action, at which buying at `all_in` makes nothing."""
        if self.action <= 0:
            return 1.0
        return (all_in - (1.0 - self.action) * self.void) / self.action - 0.5 * self.half


@dataclass
class Evaluation:
    label: str                       # 'Buy' | 'Pass' | 'Too thin' | 'No quote'
    reason: str
    qty: int
    avg_price: Optional[float] = None
    worst_price: Optional[float] = None
    top_price: Optional[float] = None
    available: float = 0.0
    fee: Optional[float] = None            # whole order, dollars
    all_in: Optional[float] = None         # per contract, dollars
    break_even: Optional[float] = None
    net: Optional[float] = None            # expected profit per contract, dollars
    net_low: Optional[float] = None        # same at the low end of the range
    roi: Optional[float] = None
    max_buy: Optional[float] = None
    max_buy_size: float = 0.0              # contracts on offer at or below max_buy
    flags: List[str] = field(default_factory=list)

    @property
    def is_buy(self) -> bool:
        return self.label == "Buy"


def cost_per_contract(price, qty, fees: FeeModel) -> Decimal:
    price, qty = dec(price), dec(qty)
    return price + fees.order_fee([Level(price, qty)]) / qty


def max_buy_price(value_low: float, qty, fees: FeeModel, ticks: Ticks, min_edge: float) -> Optional[Decimal]:
    """Highest price on the venue's grid that still leaves `min_edge` at the low end of the range."""
    ceiling = dec(round(value_low - min_edge, 9))
    if ceiling <= ZERO:
        return None
    grid = ticks.prices()
    lo, hi = 0, len(grid)
    while lo < hi:
        mid = (lo + hi) // 2
        if cost_per_contract(grid[mid], qty, fees) <= ceiling:
            lo = mid + 1
        else:
            hi = mid
    return grid[lo - 1] if lo else None


def evaluate(payout: Payout, payout_low: Payout, quote: Optional[Quote], qty: int, fees: FeeModel,
             min_edge: float, ticks: Optional[Ticks] = None) -> Evaluation:
    """Price one bet for the requested quantity and label it."""
    ticks = ticks or (quote.ticks if quote else None) or Ticks()
    cap = max_buy_price(payout_low.value, qty, fees, ticks, min_edge)
    cap_f = float(cap) if cap is not None else None
    if quote is None or not quote.asks:
        return Evaluation("No quote", "Nobody is offering this side right now", qty, max_buy=cap_f)
    fill = walk(quote.asks, qty)
    fee = fees.order_fee(fill.fills)
    all_in = (fill.cost + fee) / fill.qty
    net = payout.value - float(all_in)
    net_low = payout_low.value - float(all_in)
    out = Evaluation(
        "Pass", "", qty, avg_price=float(fill.avg_price), worst_price=float(fill.worst_price),
        top_price=float(quote.best), available=float(sum((a.qty for a in quote.asks), ZERO)), fee=float(fee),
        all_in=float(all_in), break_even=payout.break_even(float(all_in)), net=net, net_low=net_low,
        roi=net / float(all_in), max_buy=cap_f,
        max_buy_size=float(quote.size_up_to(cap)) if cap is not None else 0.0)
    if cap is None or quote.best > cap:
        if net <= 0:
            out.reason = "Costs {:.1f}¢ with fees and is worth {:.1f}¢".format(100 * out.all_in, 100 * payout.value)
        elif net_low < 0:
            out.reason = "Loses {:.1f}¢ a contract at the low end of the range".format(-100 * net_low)
        else:
            out.reason = "Makes {:.1f}¢ a contract at the low end of the range, under your {:.1f}¢ minimum".format(100 * net_low, 100 * min_edge)
        return out
    if out.max_buy_size < qty or round(net_low, 9) < min_edge:
        # Part of the order would cost more than the limit, so the whole order does not qualify.
        out.label = "Too thin"
        out.reason = "Only {:,.0f} of {:,} contracts are on offer at or below {:g}¢".format(
            min(out.max_buy_size, qty), qty, round(100 * cap_f, 2))
        return out
    out.label = "Buy"
    out.reason = "Makes {:.1f}¢ a contract after fees at the low end of the range".format(100 * net_low)
    return out


# -- sportsbook odds ----------------------------------------------------------------------------
def implied(american: float) -> float:
    """American odds -> break-even probability, bookmaker margin still included."""
    a = float(american)
    return -a / (-a + 100.0) if a < 0 else 100.0 / (a + 100.0)


def devig(odds_a: float, odds_b: float) -> float:
    """Fair probability of side A from two-way American odds, margin removed.

    Uses the power method: raise both implied chances to the power that makes them sum to 1. It takes
    more margin off longshots than a straight proportional split does.
    """
    a, b = implied(odds_a), implied(odds_b)
    if a + b <= 1.0:
        return a / (a + b)
    lo, hi = 1.0, 10.0
    for _ in range(80):
        k = (lo + hi) / 2
        if a ** k + b ** k > 1.0:
            lo = k
        else:
            hi = k
    return a ** ((lo + hi) / 2)

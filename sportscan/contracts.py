"""One common language for contracts, so prices are compared only when they settle the same way.

Every supported contract is reduced to "value is at least k" for a whole number k, plus a side.
"20 or more points" is k=20. "Over 20 points" is k=21. "Over 19.5" is k=20. The opposite side of a
contract is its exact complement ("19 or fewer").
"""
from __future__ import annotations

import math
import re
from dataclasses import dataclass, field, replace
from typing import List, Optional, Tuple

STATS = {
    # NFL players
    "receiving_yards": "receiving yards", "receptions": "receptions", "rushing_yards": "rushing yards",
    "passing_yards": "passing yards", "passing_tds": "passing touchdowns",
    "touchdowns": "touchdowns (not counting passing)", "pass_attempts": "pass attempts",
    "completions": "completions", "rush_attempts": "rush attempts", "interceptions": "interceptions thrown",
    "scrimmage_yards": "rushing + receiving yards",
    # NBA players
    "points": "points", "rebounds": "rebounds", "assists": "assists", "threes": "made threes",
    "pra": "points + rebounds + assists", "double_double": "double-double", "triple_double": "triple-double",
}

KIND_LABELS = {
    "winner": "Game winner", "margin": "Spread", "total": "Game total", "team_total": "Team total",
    "player": "Player prop",
}


@dataclass(frozen=True)
class Terms:
    """Settlement rules that can make two similar-looking contracts different bets."""
    overtime: bool = True
    # What each side is paid when the game ends level: 'half' or 'n/a' (level games impossible/irrelevant).
    tie: str = "n/a"
    # When the player never takes the field: 'fair_price' (stake roughly returned at the venue's last fair
    # price), 'loses' (settles No), 'protected' (fair price, and also refunds if he leaves at halftime).
    absent: str = "n/a"
    # Game called off or moved: 'fair_price' or 'half'.
    cancelled: str = "fair_price"
    # Touchdown markets: 'all' non-passing touchdowns, or 'offense' for rushing and receiving only.
    td_scope: str = "n/a"

    def describe(self) -> List[str]:
        out = ["Overtime counts" if self.overtime else "Overtime does not count"]
        if self.tie == "half":
            out.append("A tie pays 50¢ a contract to both sides")
        if self.absent == "fair_price":
            out.append("If the player never enters the game it settles at the venue's last fair price")
        elif self.absent == "loses":
            out.append("If the player never enters the game it settles No")
        elif self.absent == "protected":
            out.append("Protected: settles at the pre-game fair price if the player never enters, or does not "
                       "play after halftime with the line still uncleared")
        if self.td_scope == "all":
            out.append("Return and defensive touchdowns count; passing touchdowns do not")
        elif self.td_scope == "offense":
            out.append("Only rushing and receiving touchdowns count")
        out.append("Moved more than 48 hours or cancelled: settles at the venue's last fair price"
                   if self.cancelled == "fair_price" else "Cancelled with no make-up date: pays 50¢ to both sides")
        return out


@dataclass(frozen=True)
class Prop:
    """The statement 'value is at least threshold'. Margin is always home minus away."""
    league: str
    game_id: str
    kind: str                 # winner | margin | total | team_total | player
    threshold: int
    subject: str = ""         # team code for team_total, player id for player
    stat: str = ""
    period: str = "game"


@dataclass(frozen=True)
class Bet:
    prop: Prop
    yes: bool
    terms: Terms = field(default_factory=Terms)

    @property
    def key(self) -> Tuple:
        """Two listings may be price-compared only if this matches exactly."""
        return (self.prop, self.yes, self.terms)

    @property
    def opposite(self) -> "Bet":
        return replace(self, yes=not self.yes)


@dataclass(frozen=True)
class Names:
    """Display names needed to put a bet into words."""
    home: str
    away: str
    player: str = ""
    team: str = ""


def _line(value: float) -> str:
    return "{:+g}".format(value)


def describe(bet: Bet, names: Names) -> str:
    """The bet in plain words, independent of how a venue titles it."""
    p, k = bet.prop, bet.prop.threshold
    if p.kind == "winner":
        return "{} to win".format(names.home if bet.yes else names.away)
    if p.kind == "margin":
        if bet.yes:
            team, line, need = names.home, 0.5 - k, k
        else:
            team, line, need = names.away, k - 0.5, 1 - k
        if need >= 1:
            how = "win by {} or more".format(need) if need > 1 else "win"
        elif need == 0:
            how = "win or tie"
        else:
            how = "win, or lose by {} or fewer".format(-need)
        return "{} {} ({})".format(team, _line(line), how)
    if p.kind == "total":
        return ("Over {:g} total points ({} or more)".format(k - 0.5, k) if bet.yes
                else "Under {:g} total points ({} or fewer)".format(k - 0.5, k - 1))
    if p.kind == "team_total":
        return ("{} over {:g} points ({} or more)".format(names.team, k - 0.5, k) if bet.yes
                else "{} under {:g} points ({} or fewer)".format(names.team, k - 0.5, k - 1))
    stat = STATS.get(p.stat, p.stat)
    if p.stat in ("double_double", "triple_double"):
        return "{} {} a {}".format(names.player, "to record" if bet.yes else "not to record", stat)
    if bet.yes:
        return "{}: {} or more {}".format(names.player, k, stat)
    if k == 1:
        return "{}: no {}".format(names.player, stat)
    return "{}: {} or fewer {}".format(names.player, k - 1, stat)


# -- reading thresholds -------------------------------------------------------------------------
_NUM = r"(-?\d+(?:\.\d+)?)"
_AT_LEAST = [re.compile(r"\bat least " + _NUM, re.I), re.compile(_NUM + r"\s*(?:\+|or more\b|or greater\b|or higher\b)", re.I)]
_OVER = re.compile(r"\b(?:over|more than|above|greater than|exceeds?)\s+" + _NUM, re.I)
_AT_MOST = re.compile(_NUM + r"\s*(?:or fewer\b|or less\b|or under\b|or lower\b)", re.I)
_UNDER = re.compile(r"\b(?:under|fewer than|less than|below)\s+" + _NUM, re.I)


def threshold_from_text(text: str) -> Optional[Tuple[str, int]]:
    """Read a line out of words. Returns ('ge', k) for 'k or more' or ('le', k) for 'k or fewer'.

    Rules often state both sides ("more than 99.5 ... 99.5 or fewer"), so the first phrase wins: venues
    describe the Yes/Over side first.
    """
    found = []
    for pattern in _AT_LEAST:
        for m in pattern.finditer(text or ""):
            found.append((m.start(), "ge", int(math.ceil(float(m.group(1))))))
    for m in _AT_MOST.finditer(text or ""):
        found.append((m.start(), "le", int(math.floor(float(m.group(1))))))
    for m in _OVER.finditer(text or ""):
        found.append((m.start(), "ge", int(math.floor(float(m.group(1)))) + 1))
    for m in _UNDER.finditer(text or ""):
        found.append((m.start(), "le", int(math.ceil(float(m.group(1)))) - 1))
    if not found:
        return None
    _, direction, k = min(found)
    return direction, k


def threshold_from_strike(strike_type: Optional[str], floor: Optional[float]) -> Optional[int]:
    """Kalshi strike fields -> smallest whole number that wins."""
    if floor is None:
        return None
    if strike_type == "greater":
        return int(math.floor(float(floor))) + 1
    if strike_type == "greater_or_equal":
        return int(math.ceil(float(floor)))
    return None


def mismatch_reasons(a: Bet, b: Bet) -> List[str]:
    """Why two bets must not be price-compared. Empty list means they settle the same way."""
    out: List[str] = []
    pa, pb = a.prop, b.prop
    if (pa.league, pa.game_id) != (pb.league, pb.game_id):
        return ["Different games"]
    if (pa.kind, pa.subject, pa.stat) != (pb.kind, pb.subject, pb.stat):
        return ["Different markets"]
    if pa.threshold != pb.threshold:
        out.append("Different line: {} or more vs {} or more".format(pa.threshold, pb.threshold))
    if pa.period != pb.period:
        out.append("Different period: {} vs {}".format(pa.period, pb.period))
    if a.yes != b.yes:
        out.append("Opposite sides")
    ta, tb = a.terms, b.terms
    if ta.overtime != tb.overtime:
        out.append("Only one of them counts overtime")
    if ta.tie != tb.tie:
        out.append("They pay differently if the game is tied")
    if ta.absent != tb.absent:
        words = {"fair_price": "settles at a fair price", "loses": "settles No",
                 "protected": "is refunded, even after leaving at halftime", "n/a": "has no player rule"}
        out.append("If the player sits, one {} and the other {}".format(words[ta.absent], words[tb.absent]))
    if ta.cancelled != tb.cancelled:
        out.append("They pay differently if the game is called off")
    if ta.td_scope != tb.td_scope:
        out.append("Only one of them counts return and defensive touchdowns")
    return out

"""Shapes shared by every feed."""
from __future__ import annotations

import datetime as dt
from dataclasses import dataclass, field
from typing import Callable, Dict, List, Optional, Set

from ..contracts import Bet
from ..pricing import FeeModel, Quote, Ticks
from ..teams import Team

VENUES = {"kalshi": "Kalshi", "polymarket_us": "Polymarket US", "polymarket_intl": "Polymarket International"}


@dataclass
class Game:
    """One scheduled game, resolved and verified."""
    league: str
    game_id: str
    home: Team
    away: Team
    start: dt.datetime
    neutral: bool = False
    place: str = ""
    verified_by: List[str] = field(default_factory=list)
    notes: List[str] = field(default_factory=list)
    extra: Dict[str, object] = field(default_factory=dict)

    @property
    def title(self) -> str:
        return "{} at {}".format(self.away.nickname, self.home.nickname)

    def team(self, code: str) -> Optional[Team]:
        for t in (self.home, self.away):
            if t.code == code:
                return t
        return None


@dataclass
class Listing:
    """One side of one market that can be bought on a venue."""
    venue: str
    market_id: str
    side: str                   # 'yes'/'no' on Kalshi, 'long'/'short' on Polymarket US, token id elsewhere
    bet: Bet
    title: str                  # the venue's own wording, so the user can recognise it
    button: str                 # what to press
    section: str                # where on the page it sits
    url: str
    fees: FeeModel
    ticks: Ticks
    quote: Optional[Quote] = None
    player: str = ""
    team: str = ""
    rules: str = ""

    @property
    def venue_name(self) -> str:
        return VENUES[self.venue]

    @property
    def uid(self) -> str:
        return "{}|{}|{}".format(self.venue, self.market_id, self.side)

    @property
    def where(self) -> str:
        return "{} › {} › {} › press {}".format(self.venue_name, self.section, self.title, self.button)


@dataclass
class FeedStatus:
    """One line in the 'what worked' table."""
    name: str
    ok: bool
    detail: str
    url: str = ""
    fetched_at: Optional[dt.datetime] = None
    source_updated_at: Optional[dt.datetime] = None
    stale: bool = False
    used_for: str = ""


@dataclass
class VenueMarkets:
    """Everything one venue lists for one game."""
    venue: str
    listings: List[Listing] = field(default_factory=list)
    unsupported: Dict[str, int] = field(default_factory=dict)   # reason -> number of markets
    event_url: str = ""
    start: Optional[dt.datetime] = None
    paused: Set[str] = field(default_factory=set)               # players whose markets are up but closed to trading


# (player name, team code) -> canonical player id
PlayerResolver = Callable[[str, str], str]

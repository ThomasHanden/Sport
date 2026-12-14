"""Polymarket US public market data. No account, no key, GET only."""
from __future__ import annotations

import datetime as dt
import re
from concurrent.futures import ThreadPoolExecutor
from typing import Dict, List, Optional, Tuple

from ..config import Settings
from ..contracts import Bet, Prop, Terms, threshold_from_text
from ..http import Client, FetchError
from ..pricing import ONE, PolymarketUSFee, Quote, Ticks, dec, levels
from ..teams import by_nickname
from ..timeutil import parse_iso
from .base import Game, Listing, PlayerResolver, VenueMarkets

BASE = "https://gateway.polymarket.us"

TYPES: Dict[str, Tuple[str, str]] = {
    "football_team_full_game_winner": ("winner", ""), "football_team_full_game_spread": ("margin", ""),
    "football_team_full_game_total": ("total", ""), "football_team_points_full_game_total": ("team_total", ""),
    "football_player_receiving_yards": ("player", "receiving_yards"),
    "football_player_receptions": ("player", "receptions"),
    "football_player_rushing_yards": ("player", "rushing_yards"),
    "football_player_passing_yards": ("player", "passing_yards"),
    "football_player_passing_touchdowns": ("player", "passing_tds"),
    "football_player_touchdowns": ("player", "touchdowns"),
    "football_player_passing_attempts": ("player", "pass_attempts"),
    "football_player_passing_completions": ("player", "completions"),
    "football_player_rushing_attempts": ("player", "rush_attempts"),
    "football_player_interceptions_thrown": ("player", "interceptions"),
    "football_player_scrimmage_yards": ("player", "scrimmage_yards"),
    "basketball_team_full_game_winner": ("winner", ""), "basketball_team_full_game_spread": ("margin", ""),
    "basketball_team_full_game_total": ("total", ""), "basketball_team_points_full_game_total": ("team_total", ""),
    "basketball_player_points": ("player", "points"), "basketball_player_rebounds": ("player", "rebounds"),
    "basketball_player_assists": ("player", "assists"), "basketball_player_threes": ("player", "threes"),
    "basketball_player_points_rebounds_assists": ("player", "pra"),
    "basketball_player_double_double": ("player", "double_double"),
    "basketball_player_triple_double": ("player", "triple_double"),
}
SECTIONS = {"winner": "Moneyline", "margin": "Spread", "total": "Total", "team_total": "Team total"}
_COVERS = re.compile(r"covers? (?:a |the )?([+-]?\d+(?:\.\d+)?)[- ]point spread", re.I)


def event_url(slug: str) -> str:
    return "https://polymarket.us/event/" + slug


def fee_model(settings: Settings, combo: bool = False) -> PolymarketUSFee:
    return PolymarketUSFee(theta=dec(settings.polymarket_us_theta), combo=combo)


def _event_teams(event: dict, league: str):
    """Polymarket titles games 'AWAY Nick vs. HOME Nick'."""
    left, _, right = (event.get("title") or "").partition(" vs. ")
    return by_nickname(league, left), by_nickname(league, right)


def list_games(client: Client, league: str) -> List[dict]:
    body = client.get_json("{}/v2/leagues/{}/events".format(BASE, league.lower()), {"limit": 100}, max_age=600).json()
    out = []
    for ev in body.get("events") or []:
        away, home = _event_teams(ev, league)
        when = parse_iso(ev.get("startTime") or ev.get("startDate"))
        if home and away and when:
            out.append({"home": home, "away": away, "start": when, "slug": ev["slug"]})
    return out


def find_game(client: Client, game: Game) -> Optional[str]:
    for item in list_games(client, game.league):
        if {item["home"], item["away"]} == {game.home, game.away} and abs(item["start"] - game.start) < dt.timedelta(hours=36):
            return item["slug"]
    return None


def summary_quote(market: dict, long_side: bool, when: dt.datetime, ticks: Ticks) -> Quote:
    """Prices carried on the event.

    `quote.value` is what each side costs to buy. The sibling `price` field is NOT a per-side price: it
    is the long side's bid on one row and the long side's ask on the other, so it is never used.
    """
    mine = other = None
    for side in market.get("marketSides") or []:
        value = (side.get("quote") or {}).get("value")
        if value is None:
            continue
        if bool(side.get("long")) == long_side:
            mine = dec(value)
        else:
            other = dec(value)
    asks = levels([(mine, 1)]) if mine is not None else []
    bid = ONE - other if other is not None and 0 < other < 1 else None
    return Quote(asks=asks, fetched_at=when, bid=bid, depth_known=False, ticks=ticks)


def parse_event(event: dict, game: Game, resolve: PlayerResolver, settings: Settings, fetched_at: dt.datetime
                ) -> Tuple[List[Listing], Dict[str, int]]:
    out: List[Listing] = []
    skipped: Dict[str, int] = {}
    unmodelled = "Markets this app does not model (halves, quarters, first scorer and so on)"
    url = event_url(event["slug"])
    codes = {}
    for m in event.get("markets") or []:
        for s in m.get("marketSides") or []:
            team = s.get("team") or {}
            found = by_nickname(game.league, team.get("name") or "")
            if found and s.get("teamId"):
                codes[s["teamId"]] = found.code
    for m in event.get("markets") or []:
        known = TYPES.get(m.get("sportsMarketType") or "")
        if not known:
            skipped[unmodelled] = skipped.get(unmodelled, 0) + 1
            continue
        if m.get("closed") or not m.get("active", True):
            skipped["Not open for trading"] = skipped.get("Not open for trading", 0) + 1
            continue
        kind, stat = known
        text = m.get("description") or ""
        sides = m.get("marketSides") or []
        long_row = next((s for s in sides if s.get("long")), None)
        short_row = next((s for s in sides if not s.get("long")), None)
        if long_row is None:
            continue
        meta = m.get("metadata") or {}
        team = codes.get(meta.get("teamId") or long_row.get("teamId"), "")
        player, subject, long_is_yes = "", "", True
        bad = None
        if kind == "winner":
            k, long_is_yes = 1, team == game.home.code
            terms = Terms(tie="half" if game.league == "NFL" else "n/a")
            bad = None if team else "Team not recognised"
        elif kind == "margin":
            found = _COVERS.search(text)
            line = float(found.group(1)) if found else None
            # The market title describes the short side, so the rules text decides.
            if line is None or line != float(m.get("line") if m.get("line") is not None else "nan") or line % 1 == 0:
                bad = "Line in the rules text does not match the listing"
            elif not team:
                bad = "Team not recognised"
            else:
                need = int(round(0.5 - line))          # team margin must be at least this
                if team == game.home.code:
                    k = need
                else:
                    k, long_is_yes = 1 - need, False
            terms = Terms()
        elif stat in ("double_double", "triple_double"):
            k, terms = 1, Terms(absent="fair_price")
        else:
            words = threshold_from_text(text)
            if words is None or words[0] != "ge":
                bad = "Could not read the line from the rules text"
            else:
                k = words[1]
                line = m.get("line")
                expected = None if line is None else (int(line) if float(line) == int(line) else int(float(line) + 0.5))
                if expected is not None and expected != k:
                    bad = "Line in the rules text does not match the listing"
            terms = Terms(absent="fair_price", td_scope="all" if stat == "touchdowns" else "n/a") \
                if kind == "player" else Terms()
        if kind == "team_total":
            subject = team
            bad = bad or (None if team else "Team not recognised")
        if kind == "player":
            player = meta.get("playerName") or ""
            if not player:
                bad = bad or "No named player"
            else:
                subject = resolve(player, team)
        if not terms_match(text, terms, kind):
            bad = bad or "Settlement rules did not read as expected"
        if bad:
            skipped[bad] = skipped.get(bad, 0) + 1
            continue
        prop = Prop(game.league, game.game_id, kind, k, subject, stat)
        ticks = Ticks.uniform(m.get("orderPriceMinTickSize") or "0.01")
        section = SECTIONS.get(kind) or "Player props › " + (meta.get("statLabel") or stat.replace("_", " "))
        for row, side, is_long in ((long_row, "long", True), (short_row, "short", False)):
            if row is None:
                continue
            label = row.get("description") or side
            title = m.get("title") or m.get("question") or m["slug"]
            if kind == "margin":
                label = "{} {}".format((row.get("team") or {}).get("name") or "", label).strip()
                title = "Point spread"
            out.append(Listing(
                venue="polymarket_us", market_id=m["slug"], side=side, bet=Bet(prop, is_long == long_is_yes, terms),
                title=title, button=label, section=section, url=url, fees=fee_model(settings), ticks=ticks,
                quote=summary_quote(m, is_long, fetched_at, ticks), player=player, team=team, rules=text))
    return out, skipped


def terms_match(text: str, terms: Terms, kind: str) -> bool:
    """Confirm the written rules say what we assume before trusting a listing."""
    low = text.lower()
    if "overtime is included" not in low and "overtime" in low:
        return False
    if terms.tie == "half" and "0.50" not in low and "50-50" not in low and "50 cents" not in low:
        return False
    if kind == "player" and "fair market price" not in low:
        return False
    return True


def fetch_game(client: Client, game: Game, resolve: PlayerResolver, settings: Settings) -> Optional[VenueMarkets]:
    slug = find_game(client, game)
    if not slug:
        return None
    got = client.get_json("{}/v1/events/slug/{}".format(BASE, slug))
    event = got.json().get("event") or got.json()
    rows, skipped = parse_event(event, game, resolve, settings, got.fetched_at)
    return VenueMarkets("polymarket_us", rows, skipped, event_url(slug),
                        parse_iso(event.get("startTime") or event.get("startDate")))


def book_quote(data: dict, long_side: bool, when: dt.datetime, ticks: Optional[Ticks]) -> Quote:
    """Buying long takes offers. Buying short takes bids, paying one minus the bid."""
    bids = [(dec(x["px"]["value"]), dec(x["qty"])) for x in data.get("bids") or []]
    offers = [(dec(x["px"]["value"]), dec(x["qty"])) for x in data.get("offers") or []]
    if long_side:
        asks, best = levels(offers), max((p for p, q in bids if q > 0), default=None)
    else:
        asks = levels([(ONE - p, q) for p, q in bids])
        low = min((p for p, q in offers if q > 0), default=None)
        best = ONE - low if low is not None else None
    return Quote(asks=asks, fetched_at=when, bid=best, venue_time=parse_iso(data.get("transactTime")), ticks=ticks)


def refresh(client: Client, listings: List[Listing]) -> int:
    """Replace quotes with live full books, one request per market."""
    by_market: Dict[str, List[Listing]] = {}
    for x in listings:
        by_market.setdefault(x.market_id, []).append(x)

    def load(slug: str):
        try:
            return slug, client.get_json("{}/v1/markets/{}/book".format(BASE, slug))
        except FetchError:
            return slug, None

    n = 0
    with ThreadPoolExecutor(max_workers=10) as pool:
        for slug, got in pool.map(load, sorted(by_market)):
            if got is None:
                continue
            data = got.json().get("marketData") or {}
            for x in by_market[slug]:
                x.quote = book_quote(data, x.side == "long", got.fetched_at, x.ticks)
                if data.get("state") and "OPEN" not in str(data["state"]).upper():
                    x.quote.asks = []
                n += 1
    return n


def settlement(client: Client, slug: str) -> Optional[float]:
    """What the long side paid, or None if not settled."""
    try:
        body = client.get_json("{}/v1/markets/{}/settlement".format(BASE, slug)).json()
    except FetchError as exc:
        if exc.status in (400, 404):
            return None
        raise
    value = body.get("settlement")
    if isinstance(value, dict):
        value = value.get("value")
    return float(value) if value not in (None, "") else None

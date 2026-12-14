"""Polymarket International public market data (optional venue). GET only.

Its contracts settle differently from Kalshi and Polymarket US: a player who never plays settles No,
and a cancelled game pays 50/50. Those listings therefore never share an equivalence key.
"""
from __future__ import annotations

import datetime as dt
import json
from concurrent.futures import ThreadPoolExecutor
from typing import Dict, List, Optional, Tuple

from ..config import Settings
from ..contracts import Bet, Prop, Terms, threshold_from_text
from ..http import Client, FetchError
from ..pricing import ONE, PolymarketIntlFee, Quote, Ticks, dec, levels
from ..teams import by_nickname
from ..timeutil import parse_iso
from .base import Game, Listing, PlayerResolver, VenueMarkets

GAMMA = "https://gamma-api.polymarket.com"
CLOB = "https://clob.polymarket.com"

TYPES: Dict[str, Tuple[str, str]] = {
    "moneyline": ("winner", ""), "spreads": ("margin", ""), "totals": ("total", ""),
    "team_totals": ("team_total", ""),
    "receiving_yards": ("player", "receiving_yards"), "receptions": ("player", "receptions"),
    "rushing_yards": ("player", "rushing_yards"), "passing_yards": ("player", "passing_yards"),
    "passing_touchdowns": ("player", "passing_tds"), "anytime_touchdowns": ("player", "touchdowns"),
    "two_plus_touchdowns": ("player", "touchdowns"),
    "points": ("player", "points"), "rebounds": ("player", "rebounds"), "assists": ("player", "assists"),
    "threes": ("player", "threes"),
}
SECTIONS = {"winner": "Moneyline", "margin": "Spreads", "total": "Totals", "team_total": "Team totals"}


def event_url(slug: str) -> str:
    return "https://polymarket.com/event/" + slug


def season_year(game: Game) -> int:
    return game.start.year if game.start.month >= 7 else game.start.year - 1


def find_game(client: Client, game: Game) -> Optional[str]:
    series = "{}-{}".format(game.league.lower(), season_year(game))
    for offset in range(0, 1000, 100):
        rows = client.get_json(GAMMA + "/events", {"series_slug": series, "closed": "false", "limit": 100,
                                                   "offset": offset}, max_age=600).json()
        for ev in rows:
            left, _, right = (ev.get("title") or "").partition(" vs. ")
            pair = {by_nickname(game.league, left), by_nickname(game.league, right)}
            when = parse_iso(ev.get("startTime"))
            if pair == {game.home, game.away} and when and abs(when - game.start) < dt.timedelta(hours=36):
                return ev["slug"]
        if len(rows) < 100:
            break
    return None


def parse_event(event: dict, game: Game, resolve: PlayerResolver, settings: Settings, fetched_at: dt.datetime
                ) -> Tuple[List[Listing], Dict[str, int]]:
    out: List[Listing] = []
    skipped: Dict[str, int] = {}
    unmodelled = "Markets this app does not model (halves, quarters, first scorer and so on)"

    def skip(reason: str) -> None:
        skipped[reason] = skipped.get(reason, 0) + 1

    for m in event.get("markets") or []:
        known = TYPES.get(m.get("sportsMarketType") or "")
        if not known:
            skip(unmodelled)
            continue
        if m.get("closed") or not m.get("active") or not m.get("acceptingOrders", True):
            skip("Not open for trading")
            continue
        kind, stat = known
        text = m.get("description") or ""
        try:
            outcomes, tokens = json.loads(m["outcomes"]), json.loads(m["clobTokenIds"])
        except (KeyError, ValueError, TypeError):
            skip("Outcome list could not be read")
            continue
        if len(outcomes) != 2 or len(tokens) != 2:
            skip("Outcome list could not be read")
            continue
        line = m.get("line")
        first_is_yes, subject, player, team = True, "", "", ""
        terms = Terms(cancelled="half")
        words = threshold_from_text(text)
        if kind == "winner":
            found = by_nickname(game.league, outcomes[0])
            if not found:
                skip("Team not recognised")
                continue
            k, first_is_yes = 1, found == game.home
            terms = Terms(cancelled="half", tie="half" if game.league == "NFL" else "n/a")
        elif kind == "margin":
            found = by_nickname(game.league, outcomes[0])
            need = words[1] if words and words[0] == "ge" else None
            if not found or line is None or need is None or float(line) != 0.5 - need:
                skip("Line in the rules text does not match the listing")
                continue
            if found == game.home:
                k = need
            else:
                k, first_is_yes = 1 - need, False
        else:
            if words is None or words[0] != "ge":
                skip("Could not read the line from the rules text")
                continue
            k = words[1]
            if line is not None and int(float(line) + 0.5) != k:
                skip("Line in the rules text does not match the listing")
                continue
            if kind == "team_total":
                found = by_nickname(game.league, (m.get("question") or "").split(" Team Total")[0])
                if not found:
                    skip("Team not recognised")
                    continue
                subject = team = found.code
            if kind == "player":
                player = (m.get("question") or "").split(":")[0].strip()
                subject = resolve(player, "")
                terms = Terms(cancelled="half", absent="loses",
                              td_scope="offense" if stat == "touchdowns" else "n/a")
                if "resolve to \"no\"" not in text.lower() and "resolve to \"under\"" not in text.lower():
                    skip("Settlement rules did not read as expected")
                    continue
        prop = Prop(game.league, game.game_id, kind, k, subject, stat)
        ticks = Ticks.uniform(m.get("orderPriceMinTickSize") or "0.01")
        rate = (m.get("feeSchedule") or {}).get("rate")
        fees = PolymarketIntlFee(rate=dec(rate if rate is not None else "0.05"))
        bid, ask = m.get("bestBid"), m.get("bestAsk")
        for i in (0, 1):
            price = ask if i == 0 else (1 - bid if bid is not None else None)
            back = bid if i == 0 else (1 - ask if ask is not None else None)
            quote = Quote(asks=levels([(round(price, 4), 1)]) if price else [], fetched_at=fetched_at,
                          bid=dec(round(back, 4)) if back else None, depth_known=False, ticks=ticks)
            out.append(Listing(
                venue="polymarket_intl", market_id=m["slug"], side=tokens[i],
                bet=Bet(prop, (i == 0) == first_is_yes, terms), title=m.get("question") or m["slug"],
                button=outcomes[i], section=SECTIONS.get(kind, "Player props"), url=event_url(event["slug"]),
                fees=fees, ticks=ticks, quote=quote, player=player, team=team, rules=text))
    return out, skipped


def fetch_game(client: Client, game: Game, resolve: PlayerResolver, settings: Settings) -> Optional[VenueMarkets]:
    slug = find_game(client, game)
    if not slug:
        return None
    out = VenueMarkets("polymarket_intl", event_url=event_url(slug))
    for name in (slug, slug + "-player-props"):
        got = client.get_json(GAMMA + "/events", {"slug": name})
        for event in got.json():
            rows, skipped = parse_event(event, game, resolve, settings, got.fetched_at)
            out.listings.extend(rows)
            out.start = out.start or parse_iso(event.get("startTime"))
            for reason, n in skipped.items():
                out.unsupported[reason] = out.unsupported.get(reason, 0) + n
    return out


def refresh(client: Client, listings: List[Listing]) -> int:
    def load(x: Listing):
        try:
            return x, client.get_json(CLOB + "/book", {"token_id": x.side})
        except FetchError:
            return x, None

    n = 0
    with ThreadPoolExecutor(max_workers=8) as pool:
        for x, got in pool.map(load, listings):
            if got is None:
                continue
            data = got.json()
            bids = [dec(b["price"]) for b in data.get("bids") or [] if dec(b["size"]) > 0]
            stamp = data.get("timestamp")
            when = dt.datetime.fromtimestamp(int(stamp) / 1000, dt.timezone.utc) if str(stamp or "").isdigit() else None
            x.quote = Quote(asks=levels([(a["price"], a["size"]) for a in data.get("asks") or []]),
                            fetched_at=got.fetched_at, bid=max(bids) if bids else None, venue_time=when, ticks=x.ticks)
            n += 1
    return n


def settlement(client: Client, slug: str, token: str) -> Optional[float]:
    rows = client.get_json(GAMMA + "/markets", {"slug": slug, "closed": "true"}).json()
    for m in rows:
        if not m.get("closed"):
            continue
        tokens, prices = json.loads(m["clobTokenIds"]), json.loads(m["outcomePrices"])
        if token in tokens:
            value = float(prices[tokens.index(token)])
            return value if value in (0.0, 0.5, 1.0) else None
    return None

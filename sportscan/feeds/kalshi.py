"""Kalshi public market data. No account, no key, GET only."""
from __future__ import annotations

import datetime as dt
from concurrent.futures import ThreadPoolExecutor
from typing import Dict, Iterable, List, Optional, Set, Tuple

from ..config import Settings
from ..contracts import Bet, Prop, Terms, threshold_from_strike, threshold_from_text
from ..http import Client, FetchError
from ..pricing import ONE, KalshiFee, Quote, Ticks, dec, levels
from ..teams import by_nickname
from ..timeutil import parse_iso, utcnow
from .base import Game, Listing, PlayerResolver, VenueMarkets

BASE = "https://external-api.kalshi.com/trade-api/v2"
MILESTONE = {"NFL": "football_game", "NBA": "basketball_game"}

# series -> (kind, stat). A 'PROT' suffix means the player-protected version with different settlement.
SERIES: Dict[str, Tuple[str, str]] = {
    "KXNFLGAME": ("winner", ""), "KXNFLSPREAD": ("margin", ""), "KXNFLTOTAL": ("total", ""),
    "KXNFLTOTALPRECISE": ("total", ""), "KXNFLTEAMTOTAL": ("team_total", ""),
    "KXNFLRECYDS": ("player", "receiving_yards"), "KXNFLREC": ("player", "receptions"),
    "KXNFLRSHYDS": ("player", "rushing_yards"), "KXNFLPASSYDS": ("player", "passing_yards"),
    "KXNFLPASSTDS": ("player", "passing_tds"), "KXNFLTD": ("player", "touchdowns"),
    "KXNFLPASSATT": ("player", "pass_attempts"), "KXNFLPASSCOMP": ("player", "completions"),
    "KXNFLRSHATT": ("player", "rush_attempts"), "KXNFLPASSINT": ("player", "interceptions"),
    "KXNFLRRYDS": ("player", "scrimmage_yards"),
    "KXNBAGAME": ("winner", ""), "KXNBASPREAD": ("margin", ""), "KXNBATOTAL": ("total", ""),
    "KXNBATOTALPRECISE": ("total", ""), "KXNBATEAMTOTAL": ("team_total", ""),
    "KXNBAPTS": ("player", "points"), "KXNBAREB": ("player", "rebounds"), "KXNBAAST": ("player", "assists"),
    "KXNBA3PT": ("player", "threes"), "KXNBAPRA": ("player", "pra"),
    "KXNBA2D": ("player", "double_double"), "KXNBA3D": ("player", "triple_double"),
}


def split_series(series: str) -> Tuple[Optional[Tuple[str, str]], bool]:
    if series in SERIES:
        return SERIES[series], False
    if series.endswith("PROT") and series[:-4] in SERIES:
        return SERIES[series[:-4]], True
    return None, False


def event_url(event_ticker: str) -> str:
    series = event_ticker.split("-")[0].lower()
    return "https://kalshi.com/markets/{}/game/{}".format(series, event_ticker.lower())


def fee_model(settings: Settings, multiplier=1) -> KalshiFee:
    precision = "0.01" if settings.kalshi_member == "broker" else "0.0001"
    return KalshiFee(multiplier=dec(multiplier), precision=dec(precision))


# -- finding the game ---------------------------------------------------------------------------
def list_games(client: Client, league: str, start: dt.datetime, end: dt.datetime) -> List[dict]:
    """Games Kalshi lists between two times, with teams and start times."""
    out, cursor = [], None
    for _ in range(40):
        page = client.get_json(BASE + "/milestones", {
            "limit": 200, "type": MILESTONE[league], "cursor": cursor,
            "minimum_start_date": start.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        }, max_age=600).json()
        rows = page.get("milestones") or []
        out.extend(r for r in rows if (r.get("details") or {}).get("league") == league)
        cursor = page.get("cursor")
        if not cursor or not rows:
            break
    games = []
    for row in out:
        away_text, _, home_text = row["title"].partition(" at ")
        home, away = by_nickname(league, home_text), by_nickname(league, away_text)
        when = parse_iso(row.get("start_date"))
        if home and away and when and when <= end:
            games.append({"home": home, "away": away, "start": when, "row": row})
    return games


def find_game(client: Client, game: Game) -> Optional[dict]:
    day = dt.timedelta(hours=36)
    for item in list_games(client, game.league, game.start - day, game.start + day):
        if item["home"] == game.home and item["away"] == game.away and abs(item["start"] - game.start) <= day:
            return item["row"]
    return None


# -- markets ------------------------------------------------------------------------------------
def price_grid(market: dict) -> Ticks:
    bands = tuple((dec(r["start"]), dec(r["end"]), dec(r["step"])) for r in market.get("price_ranges") or [])
    return Ticks(bands) if bands else Ticks()


def summary_quote(market: dict, side: str, when: dt.datetime, ticks: Ticks) -> Quote:
    """Top-of-book prices carried on the market itself."""
    other = "no" if side == "yes" else "yes"
    ask = market.get(side + "_ask_dollars") or "0"
    # YES is bought from whoever is bidding for NO, so the NO ask size is the YES bid size.
    size = market.get("yes_ask_size_fp") if side == "yes" else market.get("yes_bid_size_fp")
    bid = market.get(side + "_bid_dollars") or "0"
    asks = levels([(ask, size or "0")])
    has_bid = 0 < float(bid) < 1 and float(market.get(other + "_ask_dollars") or 0) < 1
    return Quote(asks=asks, fetched_at=when, bid=dec(bid) if has_bid else None, depth_known=False, ticks=ticks)


OPEN = ("active",)
SETTLED = ("finalized", "settled", "determined")


def parse_event(event: dict, game: Game, team_ids: Dict[str, str], resolve: PlayerResolver, settings: Settings,
                fetched_at: dt.datetime, statuses: Tuple[str, ...] = OPEN) -> Tuple[List[Listing], Dict[str, int]]:
    """Turn one Kalshi event into listings. Markets whose words and strike fields disagree are dropped."""
    series = event.get("series_ticker") or event["event_ticker"].split("-")[0]
    known, protected = split_series(series)
    skipped: Dict[str, int] = {}
    if not known:
        return [], {}
    kind, stat = known
    out: List[Listing] = []
    section = (event.get("title") or "").partition(":")[2].strip() or "Game winner"
    for m in event.get("markets") or []:
        if m.get("status") not in statuses:
            skipped["Not open for trading"] = skipped.get("Not open for trading", 0) + 1
            continue
        strike = m.get("custom_strike") or {}
        team = team_ids.get(strike.get("football_team") or strike.get("basketball_team") or "", "")
        rules = "\n\n".join(x for x in (m.get("rules_primary"), m.get("rules_secondary")) if x)
        player, subject = "", ""
        if kind == "winner":
            k = 1
        elif stat in ("double_double", "triple_double"):
            k = 1
        else:
            k = threshold_from_strike(m.get("strike_type"), m.get("floor_strike"))
            words = threshold_from_text(m.get("rules_primary") or m.get("title") or "")
            if k is None or words != ("ge", k):
                reason = "Line in the rules text does not match the strike"
                skipped[reason] = skipped.get(reason, 0) + 1
                continue
        if kind in ("winner", "margin", "team_total") and not team:
            skipped["Team not recognised"] = skipped.get("Team not recognised", 0) + 1
            continue
        if kind == "player":
            player = (m.get("yes_sub_title") or m.get("title") or "").split(":")[0].strip()
            if not strike.get("football_player") and not strike.get("basketball_player"):
                skipped["No named player"] = skipped.get("No named player", 0) + 1
                continue
            if player.upper().endswith("D/ST"):
                skipped["Team defense touchdown"] = skipped.get("Team defense touchdown", 0) + 1
                continue
            subject = resolve(player, team)
        yes_is_yes = True
        if kind == "winner":
            yes_is_yes = team == game.home.code
            terms = Terms(tie="half" if game.league == "NFL" else "n/a")
        elif kind == "margin":
            # "Away wins by k or more" is home margin <= -k, the opposite of home margin >= 1-k.
            if team != game.home.code:
                k, yes_is_yes = 1 - k, False
            terms = Terms()
        elif kind == "player":
            guarded = protected or "designated as protected" in rules.lower()
            terms = Terms(absent="protected" if guarded else "fair_price",
                          td_scope="all" if stat == "touchdowns" else "n/a")
        else:
            terms = Terms()
            subject = team if kind == "team_total" else ""
        prop = Prop(game.league, game.game_id, kind, k, subject, stat)
        ticks = price_grid(m)
        for side in ("yes", "no"):
            grid = ticks if side == "yes" else ticks.mirrored()
            out.append(Listing(
                venue="kalshi", market_id=m["ticker"], side=side, bet=Bet(prop, (side == "yes") == yes_is_yes, terms),
                title=m["title"].rstrip("?"), button=side.capitalize(), section=section,
                url=event_url(event["event_ticker"]), fees=fee_model(settings), ticks=grid,
                quote=summary_quote(m, side, fetched_at, grid), player=player, team=team, rules=rules))
    return out, skipped


def paused_players(event: dict, team_ids: Dict[str, str], resolve: PlayerResolver) -> Set[str]:
    """Players whose markets are up but closed to trading, as happens when news breaks."""
    out = set()
    for m in event.get("markets") or []:
        strike = m.get("custom_strike") or {}
        if m.get("status") == "inactive" and (strike.get("football_player") or strike.get("basketball_player")):
            team = team_ids.get(strike.get("football_team") or strike.get("basketball_team") or "", "")
            out.add(resolve((m.get("yes_sub_title") or m.get("title") or "").split(":")[0].strip(), team))
    return out


def fetch_game(client: Client, game: Game, resolve: PlayerResolver, settings: Settings) -> Optional[VenueMarkets]:
    """All supported markets for a game, or None if Kalshi does not list it."""
    row = find_game(client, game)
    if not row:
        return None
    d = row["details"]
    team_ids = {d.get("home_team_id"): game.home.code, d.get("away_team_id"): game.away.code}
    tickers = sorted(set(row.get("related_event_tickers") or []) | set(row.get("primary_event_tickers") or []))
    main = d.get("main_game_event_ticker") or next((t for t in tickers if "GAME-" in t), "")
    out = VenueMarkets("kalshi", event_url=event_url(main) if main else "", start=parse_iso(row.get("start_date")))
    wanted = [t for t in tickers if split_series(t.split("-")[0])[0]]
    other = len(tickers) - len(wanted)
    if other:
        out.unsupported["Market groups this app does not model (halves, quarters, first scorer and so on)"] = other

    def load(ticker: str):
        return client.get_json("{}/events/{}".format(BASE, ticker), {"with_nested_markets": "true"})

    failed = 0
    with ThreadPoolExecutor(max_workers=6) as pool:
        for future in [pool.submit(load, t) for t in wanted]:
            try:
                got = future.result()
            except FetchError:
                failed += 1
                continue
            body = got.json()
            event = body.get("event") or {}
            if "markets" not in event:
                event["markets"] = body.get("markets") or []
            rows, skipped = parse_event(event, game, team_ids, resolve, settings, got.fetched_at)
            out.listings.extend(rows)
            out.paused |= paused_players(event, team_ids, resolve)
            for reason, n in skipped.items():
                out.unsupported[reason] = out.unsupported.get(reason, 0) + n
    if failed:
        if failed == len(wanted):
            raise FetchError(BASE, "None of the {} market groups loaded".format(failed))
        out.unsupported["Market groups that failed to load"] = failed
    return out


# -- order books --------------------------------------------------------------------------------
def book_quote(book: dict, side: str, when: dt.datetime, ticks: Optional[Ticks]) -> Quote:
    """Kalshi shows bids only. Buying YES means taking the best NO bid at one minus its price."""
    yes = [(dec(p), dec(q)) for p, q in book.get("yes_dollars") or []]
    no = [(dec(p), dec(q)) for p, q in book.get("no_dollars") or []]
    mine, theirs = (yes, no) if side == "yes" else (no, yes)
    live = [p for p, q in mine if q > 0]
    return Quote(asks=levels([(ONE - p, q) for p, q in theirs]), fetched_at=when, bid=max(live) if live else None,
                 ticks=ticks)


def fetch_books(client: Client, tickers: Iterable[str]) -> Dict[str, Tuple[dict, dt.datetime]]:
    """Full books for many markets. Tickers must be repeated parameters; a comma list returns nothing."""
    todo = sorted(set(tickers))
    chunks = [todo[i:i + 100] for i in range(0, len(todo), 100)]
    out: Dict[str, Tuple[dict, dt.datetime]] = {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        for got in pool.map(lambda c: client.get_json(BASE + "/markets/orderbooks", {"tickers": c}), chunks):
            for item in got.json().get("orderbooks") or []:
                out[item["ticker"]] = (item.get("orderbook_fp") or {}, got.fetched_at)
    return out


def refresh(client: Client, listings: List[Listing]) -> int:
    """Replace quotes with live full books. Returns how many listings were refreshed."""
    books = fetch_books(client, (x.market_id for x in listings))
    n = 0
    for x in listings:
        if x.market_id in books:
            book, when = books[x.market_id]
            x.quote = book_quote(book, x.side, when, x.ticks)
            n += 1
    return n


def yes_paid(m: dict) -> Optional[float]:
    """What YES paid on a settled market, or None if it has not settled."""
    if m.get("status") not in SETTLED:
        return None
    if m.get("result") == "yes":
        return 1.0
    if m.get("result") == "no":
        return 0.0
    value = m.get("settlement_value_dollars")
    return float(value) if value not in (None, "") else None


def settlement(client: Client, ticker: str) -> Optional[float]:
    return yes_paid(client.get_json("{}/markets/{}".format(BASE, ticker)).json().get("market") or {})


# -- past prices --------------------------------------------------------------------------------
def hourly_quotes(client: Client, tickers: Iterable[str], start: dt.datetime, hours: Iterable[int]) -> Dict[str, Dict[int, Tuple[float, float]]]:
    """Best YES bid and ask on settled markets, as they stood `hours` before the game. Sizes are not published."""
    todo, hours = sorted(set(tickers)), sorted(hours)
    t0 = int(start.timestamp())
    out: Dict[str, Dict[int, Tuple[float, float]]] = {}
    for i in range(0, len(todo), 100):
        body = client.get_json(BASE + "/markets/candlesticks", {
            "market_tickers": ",".join(todo[i:i + 100]), "start_ts": t0 - 3600 * (hours[-1] + 3), "end_ts": t0, "period_interval": 60},
            weight=5).json()                              # Kalshi charges a candle batch five times a normal read
        for item in body.get("markets") or []:
            candles = sorted(item.get("candlesticks") or [], key=lambda c: c["end_period_ts"])
            for h in hours:
                past = [c for c in candles if c["end_period_ts"] <= t0 - 3600 * h]
                if past and past[-1].get("yes_bid") and past[-1].get("yes_ask"):
                    out.setdefault(item["market_ticker"], {})[h] = (
                        float(past[-1]["yes_bid"]["close_dollars"]), float(past[-1]["yes_ask"]["close_dollars"]))
    return out


# -- combos already listed with a live offer ----------------------------------------------------
def combo_listings(client: Client, minutes: int, max_pages: int, until: Optional[dt.datetime] = None) -> dict:
    """Recent public 2-3 leg combos. Kalshi only publishes combos someone has already built."""
    until = until or utcnow()
    workers = 6
    span = dt.timedelta(minutes=minutes) / workers
    per_worker = max(1, max_pages // workers)

    def crawl(i: int):
        hi, lo = until - span * i, until - span * (i + 1)
        rows, cursor, pages, oldest = [], None, 0, hi
        while pages < per_worker:
            page = client.get_json(BASE + "/markets", {
                "mve_filter": "only", "status": "open", "limit": 1000, "cursor": cursor,
                "min_created_ts": int(lo.timestamp()), "max_created_ts": int(hi.timestamp())}).json()
            found = page.get("markets") or []
            pages += 1
            rows.extend(m for m in found if len(m.get("mve_selected_legs") or []) in (2, 3))
            if found:
                oldest = min(oldest, parse_iso(found[-1].get("created_time")) or oldest)
            cursor = page.get("cursor")
            if not cursor or not found:
                return rows, pages * 1000 - (1000 - len(found)), True
        return rows, pages * 1000, False

    rows, seen, complete, errors = [], 0, True, 0
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for future in [pool.submit(crawl, i) for i in range(workers)]:
            try:
                got, n, done = future.result()
            except FetchError:
                errors += 1
                complete = False
                continue
            rows.extend(got)
            seen += n
            complete = complete and done
    return {"markets": rows, "seen": seen, "complete": complete, "errors": errors, "minutes": minutes}

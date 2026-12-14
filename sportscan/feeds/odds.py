"""Sportsbook benchmarks, with the bookmaker margin removed.

Two sources: the closing-style lines in the nflverse schedule (NFL, no key), and The Odds API when the
ODDS_API_KEY environment variable is set. Neither is ever an input to the forecast.
"""
from __future__ import annotations

import datetime as dt
import math
from dataclasses import dataclass
from statistics import median
from typing import Dict, List, Optional, Tuple

import pandas as pd

from ..config import odds_api_key
from ..contracts import Prop
from ..http import Client, FetchError
from ..pricing import devig
from ..teams import find_teams
from ..timeutil import parse_iso
from .base import FeedStatus, Game, PlayerResolver

ODDS_URL = "https://api.the-odds-api.com/v4/sports"
SPORT = {"NFL": "americanfootball_nfl", "NBA": "basketball_nba"}
PROP_MARKETS = {
    "NFL": {"player_reception_yds": "receiving_yards", "player_receptions": "receptions", "player_rush_yds": "rushing_yards",
            "player_pass_yds": "passing_yards", "player_pass_tds": "passing_tds", "player_pass_attempts": "pass_attempts",
            "player_pass_completions": "completions", "player_rush_attempts": "rush_attempts"},
    "NBA": {"player_points": "points", "player_rebounds": "rebounds", "player_assists": "assists",
            "player_threes": "threes", "player_points_rebounds_assists": "pra"},
}


@dataclass
class Benchmark:
    """Fair chance that 'value >= threshold', from sportsbook odds with the margin removed."""
    prop: Prop
    prob: float
    source: str
    line: str
    books: int
    as_of: Optional[dt.datetime]


def from_schedule(game: Game, row: dict, as_of: Optional[dt.datetime]) -> Tuple[List[Benchmark], List[str]]:
    """NFL moneyline, spread and total from the nflverse schedule file."""
    out: List[Benchmark] = []
    notes: List[str] = []
    num = lambda k: float(row[k]) if row.get(k) is not None and row.get(k) == row.get(k) else None
    src = "Sportsbook line in the nflverse schedule"
    ml_h, ml_a = num("home_moneyline"), num("away_moneyline")
    if ml_h and ml_a:
        out.append(Benchmark(Prop(game.league, game.game_id, "winner", 1), devig(ml_h, ml_a), src,
                             "{} {:+.0f} / {} {:+.0f}".format(game.home.nickname, ml_h, game.away.nickname, ml_a), 1, as_of))
    spread, total = num("spread_line"), num("total_line")       # spread_line is positive when the home team is favored
    for name, line, a, b, kind in (("spread", spread, num("home_spread_odds"), num("away_spread_odds"), "margin"),
                                   ("total", total, num("over_odds"), num("under_odds"), "total")):
        if line is None:
            continue
        if line % 1 == 0:
            notes.append("The sportsbook {} is a whole number ({:g}), which refunds on a push. No exchange contract "
                         "settles that way, so it is not used as a direct match.".format(name, line))
            continue
        fair = devig(a, b) if a and b else 0.5
        text = ("{} {:+g}".format(game.home.nickname, -line) if kind == "margin" else "Over {:g}".format(line))
        if a and b:
            text += " ({:+.0f} / {:+.0f})".format(a, b)
        out.append(Benchmark(Prop(game.league, game.game_id, kind, int(math.floor(line)) + 1), fair, src, text, 1, as_of))
    return out, notes


def parse_odds_event(event: dict, game: Game, resolve: PlayerResolver) -> List[Benchmark]:
    """Median de-vigged probability across books for each half-point line."""
    found: Dict[Prop, List[Tuple[float, Optional[dt.datetime]]]] = {}
    words: Dict[Prop, str] = {}

    def add(prop: Prop, p: float, stamp, text: str):
        found.setdefault(prop, []).append((p, parse_iso(stamp)))
        words[prop] = text

    for book in event.get("bookmakers") or []:
        for m in book.get("markets") or []:
            key, rows, stamp = m.get("key"), m.get("outcomes") or [], m.get("last_update") or book.get("last_update")
            by_team = {}
            for o in rows:
                teams = [t for t in find_teams(o.get("name") or "")[0] if t.league == game.league]
                if len(teams) == 1:
                    by_team[teams[0].code] = o
            h, a = by_team.get(game.home.code), by_team.get(game.away.code)
            if key == "h2h" and h and a:
                add(Prop(game.league, game.game_id, "winner", 1), devig(h["price"], a["price"]), stamp, "Moneyline")
            elif key == "spreads" and h and a and h.get("point") is not None and float(h["point"]) % 1 == 0.5:
                add(Prop(game.league, game.game_id, "margin", int(math.floor(-float(h["point"]))) + 1),
                    devig(h["price"], a["price"]), stamp, "{} {:+g}".format(game.home.nickname, float(h["point"])))
            elif key == "totals" or key in PROP_MARKETS[game.league]:
                pairs: Dict[Tuple[str, float], Dict[str, float]] = {}
                for o in rows:
                    if o.get("point") is not None and float(o["point"]) % 1 == 0.5:
                        pairs.setdefault((o.get("description") or "", float(o["point"])), {})[o["name"]] = o["price"]
                for (who, point), side in pairs.items():
                    if "Over" not in side or "Under" not in side:
                        continue
                    k = int(math.floor(point)) + 1
                    if key == "totals":
                        prop = Prop(game.league, game.game_id, "total", k)
                    else:
                        prop = Prop(game.league, game.game_id, "player", k, resolve(who, ""), PROP_MARKETS[game.league][key])
                    add(prop, devig(side["Over"], side["Under"]), stamp, "{} Over {:g}".format(who, point).strip())
    out = []
    for prop, vals in found.items():
        times = [t for _, t in vals if t]
        out.append(Benchmark(prop, float(median(p for p, _ in vals)), "The Odds API", words[prop], len(vals),
                             max(times) if times else None))
    return out


def from_odds_api(client: Client, game: Game, resolve: PlayerResolver) -> Tuple[List[Benchmark], FeedStatus]:
    name, use = "Sportsbook odds (The Odds API)", "Benchmark only, never an input to the forecast"
    key = odds_api_key()
    if not key:
        return [], FeedStatus(name, False, "Optional: set ODDS_API_KEY to add spreads, totals and player-prop benchmarks",
                              "https://the-odds-api.com", used_for=use)
    sport = SPORT[game.league]
    try:
        events = client.get_json("{}/{}/events".format(ODDS_URL, sport), {"apiKey": key}, max_age=900).json()
        hit = None
        for ev in events:
            teams = [t for n in (ev.get("home_team"), ev.get("away_team")) for t in find_teams(n or "")[0] if t.league == game.league]
            when = parse_iso(ev.get("commence_time"))
            if set(teams) == {game.home, game.away} and when and abs(when - game.start) < dt.timedelta(hours=36):
                hit = ev
        if not hit:
            return [], FeedStatus(name, False, "This game is not listed", ODDS_URL, used_for=use)
        got = client.get_json("{}/{}/events/{}/odds".format(ODDS_URL, sport, hit["id"]), {
            "apiKey": key, "regions": "us", "oddsFormat": "american",
            "markets": ",".join(["h2h", "spreads", "totals"] + list(PROP_MARKETS[game.league]))}, max_age=300)
    except FetchError as exc:
        reason = "Key rejected" if exc.status in (401, 403) else exc.reason
        return [], FeedStatus(name, False, reason, ODDS_URL, used_for=use)
    marks = parse_odds_event(got.json(), game, resolve)
    return marks, FeedStatus(name, True, "{} de-vigged lines".format(len(marks)), got.url, got.fetched_at, used_for=use)

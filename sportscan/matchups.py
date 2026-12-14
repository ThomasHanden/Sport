"""Turn pasted lines into verified games, or say exactly why a line was skipped."""
from __future__ import annotations

import datetime as dt
import re
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

import pandas as pd

from .config import Settings
from .feeds import kalshi, nflverse, polymarket_us, sdv_nba
from .feeds.base import FeedStatus, Game
from .http import Client, FetchError
from .teams import Team, by_code, find_teams, other_league
from .timeutil import ET, et, fmt_et, utcnow

MONTHS = {m: i + 1 for i, m in enumerate(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"])}
DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
_MONTH = r"(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?"
_DATES = [
    ("iso", re.compile(r"\b(\d{4})-(\d{1,2})-(\d{1,2})\b")),
    ("us", re.compile(r"\b(\d{1,2})/(\d{1,2})(?:/(\d{4}|\d{2}))?\b")),
    ("words", re.compile(r"\b" + _MONTH + r"\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b", re.I)),
    ("flipped", re.compile(r"\b(\d{1,2})(?:st|nd|rd|th)?\s+" + _MONTH + r"(?:,?\s+(\d{4}))?\b", re.I)),
]
_RELATIVE = re.compile(r"\b(today|tonight|tomorrow|mon|tues?|wed|thu|thurs?|fri|sat|sun|" + "|".join(DAYS) + r")\b", re.I)
_SPLIT = re.compile(r"\s+(?:at|vs?|versus|against)\.?\s+|\s*@\s*|\s+[-–—]\s+", re.I)


@dataclass
class Request:
    """One line as typed."""
    raw: str
    sides: Tuple[List[Team], List[Team]] = field(default_factory=lambda: ([], []))
    at: bool = True                        # 'A at B' says who is home
    date: Optional[dt.date] = None
    notes: List[str] = field(default_factory=list)
    problem: str = ""


@dataclass
class Resolved:
    """What a line turned into."""
    request: Request
    status: str                            # 'ready' | 'choose' | 'skipped'
    games: List[Game] = field(default_factory=list)
    reason: str = ""

    @property
    def line(self) -> str:
        return self.request.raw


# -- reading the text ---------------------------------------------------------------------------
def _find_date(text: str, today: dt.date) -> Tuple[Optional[dt.date], str, str]:
    """(date, text without it, problem)."""
    for kind, pattern in _DATES:
        m = pattern.search(text)
        if not m:
            continue
        g = m.groups()
        if kind == "iso":
            y, mo, d = int(g[0]), int(g[1]), int(g[2])
        elif kind == "us":
            y, mo, d = g[2], int(g[0]), int(g[1])
        elif kind == "words":
            y, mo, d = g[2], MONTHS[g[0][:3].lower()], int(g[1])
        else:
            y, mo, d = g[2], MONTHS[g[1][:3].lower()], int(g[0])
        rest = (text[:m.start()] + " " + text[m.end():]).strip()
        try:
            if y is None:                              # nearest occurrence, so 'Jan 3' in December means next month
                options = [dt.date(today.year + k, mo, d) for k in (-1, 0, 1)]
                return min(options, key=lambda x: abs((x - today).days)), rest, ""
            year = int(y)
            return dt.date(year + 2000 if year < 100 else year, mo, d), rest, ""
        except ValueError:
            return None, rest, "'{}' is not a real date".format(m.group(0).strip())
    m = _RELATIVE.search(text)
    if m:
        word = m.group(1).lower()
        rest = (text[:m.start()] + " " + text[m.end():]).strip()
        if word in ("today", "tonight"):
            return today, rest, ""
        if word == "tomorrow":
            return today + dt.timedelta(days=1), rest, ""
        want = next(i for i, name in enumerate(DAYS) if name.startswith(word[:3]))
        return today + dt.timedelta(days=(want - today.weekday()) % 7), rest, ""
    return None, text, ""


def parse_line(line: str, today: dt.date) -> Request:
    raw = line.strip()
    text = re.sub(r"^\s*(?:[-*•·]|\d{1,2}[.)])\s+", "", raw)              # bullets and list numbers
    date, text, problem = _find_date(text, today)
    out = Request(raw, date=date, problem=problem)
    if problem:
        return out
    text = re.sub(r"\b(?:on|nfl|nba)\b", " ", text, flags=re.I) if _SPLIT.search(text) else text
    text = re.sub(r"\b\d{1,2}(?::\d{2})?\s*[ap]\.?m\.?(?:\s*et)?\b", " ", text, flags=re.I)       # a pasted start time
    text = re.sub(r"[(),;|]+", " ", text).strip(" -–—,.")
    parts = [p.strip(" -–—,.") for p in _SPLIT.split(text) if p.strip(" -–—,.")]
    out.at = bool(re.search(r"\s+at\s+|@", text, re.I))
    if len(parts) != 2:
        out.problem = "Write it as two teams, like 'Commanders at Eagles'" if len(parts) < 2 else \
            "More than two teams on one line: put one matchup per line"
        return out
    found = []
    for part in parts:
        teams, note = find_teams(part)
        if not teams:
            league = other_league(part)
            out.problem = "'{}' is {} {} team. This app covers the NFL and NBA".format(
                part, "an" if league in ("MLB", "NHL", "NFL") else "a", league) if league else "No NFL or NBA team matches '{}'".format(part)
            return out
        if note:
            out.notes.append(note)
        found.append(teams)
    out.sides = (found[0], found[1])
    pairs = [(a, b) for a in found[0] for b in found[1] if a.league == b.league and a != b]
    if not pairs:
        a, b = found[0][0], found[1][0]
        out.problem = "{} and {} are the same team".format(parts[0], parts[1]) if a == b else \
            "{} play in the {} and {} play in the {}".format(a.name, a.league, b.name, b.league)
    return out


def parse_lines(text: str, today: Optional[dt.date] = None) -> List[Request]:
    today = today or et(utcnow()).date()
    out, seen = [], set()
    for line in text.splitlines():
        if not line.strip():
            continue
        req = parse_line(line, today)
        key = (tuple(t.name for t in req.sides[0]), tuple(t.name for t in req.sides[1]), req.date)
        if not req.problem and key in seen:
            req.problem = "Same matchup as an earlier line"
        seen.add(key)
        out.append(req)
    return out


# -- schedules ----------------------------------------------------------------------------------
class Schedules:
    """Loads each league's schedule once, falling back to what the exchanges list if it is down."""

    def __init__(self, client: Client, settings: Settings):
        self.client, self.settings = client, settings
        self.games: Dict[str, List[Game]] = {}
        self.done: Dict[str, List[dict]] = {}
        self.status: List[FeedStatus] = []
        self.down: Dict[str, str] = {}

    def load(self, league: str) -> List[Game]:
        if league in self.games:
            return self.games[league]
        try:
            rows = self._nfl() if league == "NFL" else self._nba()
        except FetchError as exc:
            self.down[league] = exc.reason
            name = "NFL schedule (nflverse)" if league == "NFL" else "NBA schedule (SportsDataverse)"
            self.status.append(FeedStatus(name, False, exc.reason + ". Using the exchanges' own listings to find games", exc.url,
                                          used_for="Teams and start times"))
            rows = self._from_venues(league)
        self.games[league] = sorted(rows, key=lambda g: g.start)
        return self.games[league]

    def _nfl(self) -> List[Game]:
        frame, status = nflverse.load_games(self.client)
        self.status.append(status)
        out = []
        for r in frame[frame["season"] >= nflverse.current_season()].to_dict("records"):
            home, away = by_code("NFL", r["home_team"]), by_code("NFL", r["away_team"])
            if home is None or away is None or pd.isna(r["kickoff"]):
                continue
            done = r["home_score"] == r["home_score"]
            out.append(Game("NFL", r["game_id"], home, away, r["kickoff"].to_pydatetime(), r["location"] == "Neutral",
                            str(r.get("stadium") or ""), ["nflverse schedule"], [], dict(r, final=done)))
        return out

    def _nba(self) -> List[Game]:
        got: List[FeedStatus] = []
        frame = sdv_nba.load_schedule(self.client, [sdv_nba.current_season()], got)
        self.status.extend(got)
        out = []
        for r in frame.to_dict("records"):
            home, away = by_code("NBA", r["home_abbreviation"]), by_code("NBA", r["away_abbreviation"])
            if home is None or away is None or pd.isna(r["tip"]) or r["season_type"] == 1:
                continue
            state = str(r.get("status_type_name") or "")
            out.append(Game("NBA", r["game_id"], home, away, r["tip"].to_pydatetime(), bool(r.get("neutral_site")),
                            str(r.get("venue_full_name") or ""), ["SportsDataverse schedule"], [],
                            dict(r, final="FINAL" in state, off="POSTPONED" in state or "CANCEL" in state)))
        return out

    def _from_venues(self, league: str) -> List[Game]:
        now, out = utcnow(), []
        sources = []
        if self.settings.use_kalshi:
            sources.append(("Kalshi", lambda: kalshi.list_games(self.client, league, now, now + dt.timedelta(days=30))))
        if self.settings.polymarket_venue == "us":
            sources.append(("Polymarket US", lambda: polymarket_us.list_games(self.client, league)))
        for name, call in sources:
            try:
                rows = call()
            except FetchError:
                continue
            for r in rows:
                same = [g for g in out if g.home == r["home"] and g.away == r["away"] and abs(g.start - r["start"]) < dt.timedelta(hours=12)]
                if same:
                    same[0].verified_by.append(name)
                else:
                    gid = "{}-{}-{}-{:%Y%m%d}".format(league, r["away"].code, r["home"].code, et(r["start"]))
                    out.append(Game(league, gid, r["home"], r["away"], r["start"], verified_by=[name],
                                    notes=["The statistics schedule was unavailable, so this game was found on {}".format(name)],
                                    extra={"final": False, "no_stats": True}))
        return out


# -- resolving ----------------------------------------------------------------------------------
def _day(game: Game) -> str:
    d = et(game.start)
    return "{} {}".format(d.strftime("%b"), d.day)


def _listed(client: Client, settings: Settings, game: Game) -> List[str]:
    """Exchanges that already list a far-off game."""
    out = []
    checks = []
    if settings.use_kalshi:
        checks.append(("Kalshi", lambda: kalshi.find_game(client, game)))
    if settings.polymarket_venue == "us":
        checks.append(("Polymarket US", lambda: polymarket_us.find_game(client, game)))
    for name, call in checks:
        try:
            if call():
                out.append(name)
        except FetchError:
            continue
    return out


def resolve(client: Client, request: Request, schedules: Schedules, settings: Settings, now: Optional[dt.datetime] = None) -> Resolved:
    """Find the game(s) a line means. Every outcome carries a specific reason."""
    if request.problem:
        return Resolved(request, "skipped", reason=request.problem)
    now = now or utcnow()
    pairs = [(a, b) for a in request.sides[0] for b in request.sides[1] if a.league == b.league and a != b]
    met: List[Game] = []
    for league in sorted({a.league for a, _ in pairs}):
        wanted = [{a, b} for a, b in pairs if a.league == league]
        met += [g for g in schedules.load(league) if {g.home, g.away} in wanted]
    names = " or ".join("{} and {}".format(a.nickname, b.nickname) for a, b in pairs[:3])
    down = [schedules.down[l] for l in {a.league for a, _ in pairs} if l in schedules.down]
    tail = ". The statistics schedule was unavailable, so only exchange listings were checked" if down else ""
    if not met:
        return Resolved(request, "skipped", reason="The {} are not scheduled to meet this season{}".format(names, tail))
    coming = [g for g in met if g.start > now and not g.extra.get("final") and not g.extra.get("off")]
    if request.date is not None:
        same = [g for g in met if et(g.start).date() == request.date]
        if not same:
            when = "{} {}".format(request.date.strftime("%b"), request.date.day)
            nxt = "Their next game is {}".format(fmt_et(coming[0].start)) if coming else "They have no more games scheduled this season"
            return Resolved(request, "skipped", reason="No {} game on {}. {}".format(names, when, nxt))
        picked = [g for g in same if g in coming]
        if not picked:
            return Resolved(request, "skipped", reason=_gone(same[0], now))
        return _finish(request, picked)
    if not coming:
        live = [g for g in met if not g.extra.get("final") and g.start <= now < g.start + dt.timedelta(hours=5)]
        if live:
            return Resolved(request, "skipped", reason=_gone(live[0], now))
        played = [g for g in met if g.extra.get("final")]
        count = {1: "their only", 2: "both", 3: "all three", 4: "all four"}.get(len(played), "all {}".format(len(played)))
        word = "game" if len(played) == 1 else "games"
        return Resolved(request, "skipped", reason="The {} have already played {} {} this season ({}). No further meeting is scheduled".format(
            names, count, word, ", ".join("{} in {}".format(_day(g), g.home.city) for g in played)))
    soon = [g for g in coming if g.start <= now + dt.timedelta(days=settings.lookahead_days)]
    if not soon:
        first = coming[0]
        where = _listed(client, settings, first)
        if not where:
            days = (et(first.start).date() - et(now).date()).days
            return Resolved(request, "skipped", games=[first], reason="Their next game is {} ({} days away) and no exchange lists it yet. "
                            "Try again closer to the game".format(fmt_et(first.start), days))
        first.notes.append("Listed on {} well ahead of time, so expect thin prices".format(" and ".join(where)))
        soon = [first]
    if request.at and len(soon) > 1:
        # 'A at B' names the home team. Use it when exactly one upcoming game fits.
        exact = [g for g in soon if g.away in request.sides[0] and g.home in request.sides[1]]
        if len(exact) == 1:
            others = [g for g in soon if g is not exact[0]]
            exact[0].notes.append("They also meet {}".format(", ".join("{} ({})".format(fmt_et(g.start), g.title) for g in others)))
            soon = exact
        elif exact:
            soon = exact
    return _finish(request, soon)


def _gone(game: Game, now: dt.datetime) -> str:
    if game.extra.get("off"):
        return "{} on {} was postponed or cancelled".format(game.title, _day(game))
    if game.extra.get("final"):
        e = game.extra
        score = e.get("home_score"), e.get("away_score")
        text = " ({} {:.0f}, {} {:.0f})".format(game.away.nickname, score[1], game.home.nickname, score[0]) \
            if None not in score and score[0] == score[0] else ""
        return "{} on {} is already final{}".format(game.title, _day(game), text)
    return "{} started at {}. This app only analyzes games before they start".format(game.title, fmt_et(game.start))


def _finish(request: Request, games: List[Game]) -> Resolved:
    for g in games:
        for note in request.notes:
            if note not in g.notes:
                g.notes.append(note)
        if request.at and g.away in request.sides[1] and g.home in request.sides[0]:
            g.notes.append("You wrote it the other way round: this one is played at {}".format(g.place or g.home.city))
    if len(games) == 1:
        return Resolved(request, "ready", games)
    return Resolved(request, "choose", games, "{} games match. Pick one".format(len(games)))


def verify_start(game: Game, venue_name: str, start: Optional[dt.datetime]) -> None:
    """Record whether an exchange agrees with the schedule on the start time."""
    if start is None:
        return
    gap = abs((start - game.start).total_seconds()) / 60
    if gap <= 15:
        if venue_name not in game.verified_by:
            game.verified_by.append(venue_name)
    else:
        game.notes.append("{} shows a different start time: {}".format(venue_name, fmt_et(start)))

"""NFL and NBA team registry and free-text team matching."""
from __future__ import annotations

import difflib
import re
import unicodedata
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple


@dataclass(frozen=True)
class Team:
    league: str
    code: str       # nflverse code for NFL, SportsDataverse abbreviation for NBA
    city: str
    nickname: str
    aliases: Tuple[str, ...] = ()
    lat: Optional[float] = None
    lon: Optional[float] = None

    @property
    def name(self) -> str:
        return "{} {}".format(self.city, self.nickname)

    @property
    def key(self) -> str:
        return "{}:{}".format(self.league, self.code)


def _nfl(code, city, nick, aliases, lat, lon):
    return Team("NFL", code, city, nick, tuple(aliases.split("|")) if aliases else (), lat, lon)


def _nba(code, city, nick, aliases=""):
    return Team("NBA", code, city, nick, tuple(aliases.split("|")) if aliases else ())


TEAMS: List[Team] = [
    _nfl("ARI", "Arizona", "Cardinals", "cards|arz", 33.5276, -112.2626),
    _nfl("ATL", "Atlanta", "Falcons", "", 33.7554, -84.4009),
    _nfl("BAL", "Baltimore", "Ravens", "blt", 39.2780, -76.6227),
    _nfl("BUF", "Buffalo", "Bills", "", 42.7738, -78.7870),
    _nfl("CAR", "Carolina", "Panthers", "", 35.2258, -80.8528),
    _nfl("CHI", "Chicago", "Bears", "", 41.8623, -87.6167),
    _nfl("CIN", "Cincinnati", "Bengals", "cincy", 39.0955, -84.5161),
    _nfl("CLE", "Cleveland", "Browns", "clv", 41.5061, -81.6995),
    _nfl("DAL", "Dallas", "Cowboys", "", 32.7473, -97.0945),
    _nfl("DEN", "Denver", "Broncos", "", 39.7439, -105.0201),
    _nfl("DET", "Detroit", "Lions", "", 42.3400, -83.0456),
    _nfl("GB", "Green Bay", "Packers", "gnb|pack", 44.5013, -88.0622),
    _nfl("HOU", "Houston", "Texans", "hst", 29.6847, -95.4107),
    _nfl("IND", "Indianapolis", "Colts", "indy", 39.7601, -86.1639),
    _nfl("JAX", "Jacksonville", "Jaguars", "jac|jags", 30.3239, -81.6373),
    _nfl("KC", "Kansas City", "Chiefs", "kan", 39.0489, -94.4839),
    _nfl("LV", "Las Vegas", "Raiders", "oak|vegas", 36.0909, -115.1833),
    _nfl("LAC", "Los Angeles", "Chargers", "la chargers|bolts", 33.9535, -118.3392),
    _nfl("LA", "Los Angeles", "Rams", "lar|la rams", 33.9535, -118.3392),
    _nfl("MIA", "Miami", "Dolphins", "fins", 25.9580, -80.2389),
    _nfl("MIN", "Minnesota", "Vikings", "vikes", 44.9738, -93.2577),
    _nfl("NE", "New England", "Patriots", "nwe|pats", 42.0909, -71.2643),
    _nfl("NO", "New Orleans", "Saints", "nor|nola|nola saints", 29.9511, -90.0812),
    _nfl("NYG", "New York", "Giants", "ny giants|g-men", 40.8135, -74.0745),
    _nfl("NYJ", "New York", "Jets", "ny jets", 40.8135, -74.0745),
    _nfl("PHI", "Philadelphia", "Eagles", "philly|birds", 39.9008, -75.1675),
    _nfl("PIT", "Pittsburgh", "Steelers", "", 40.4468, -80.0158),
    _nfl("SEA", "Seattle", "Seahawks", "hawks seattle", 47.5952, -122.3316),
    _nfl("SF", "San Francisco", "49ers", "sfo|niners|forty niners|san fran", 37.4030, -121.9700),
    _nfl("TB", "Tampa Bay", "Buccaneers", "tam|bucs|tampa", 27.9759, -82.5033),
    _nfl("TEN", "Tennessee", "Titans", "", 36.1665, -86.7713),
    _nfl("WAS", "Washington", "Commanders", "wsh|commies|football team", 38.9077, -76.8645),
    _nba("ATL", "Atlanta", "Hawks"),
    _nba("BKN", "Brooklyn", "Nets", "brk"),
    _nba("BOS", "Boston", "Celtics", "celts"),
    _nba("CHA", "Charlotte", "Hornets", "cho"),
    _nba("CHI", "Chicago", "Bulls"),
    _nba("CLE", "Cleveland", "Cavaliers", "cavs"),
    _nba("DAL", "Dallas", "Mavericks", "mavs"),
    _nba("DEN", "Denver", "Nuggets", "nugs"),
    _nba("DET", "Detroit", "Pistons"),
    _nba("GS", "Golden State", "Warriors", "gsw|dubs"),
    _nba("HOU", "Houston", "Rockets"),
    _nba("IND", "Indiana", "Pacers"),
    _nba("LAC", "Los Angeles", "Clippers", "la clippers|clips"),
    _nba("LAL", "Los Angeles", "Lakers", "la lakers"),
    _nba("MEM", "Memphis", "Grizzlies", "grizz"),
    _nba("MIA", "Miami", "Heat"),
    _nba("MIL", "Milwaukee", "Bucks"),
    _nba("MIN", "Minnesota", "Timberwolves", "wolves|t-wolves|twolves"),
    _nba("NO", "New Orleans", "Pelicans", "nop|pels"),
    _nba("NY", "New York", "Knicks", "nyk|ny knicks"),
    _nba("OKC", "Oklahoma City", "Thunder"),
    _nba("ORL", "Orlando", "Magic"),
    _nba("PHI", "Philadelphia", "76ers", "sixers|philly|seventy sixers"),
    _nba("PHX", "Phoenix", "Suns", "pho"),
    _nba("POR", "Portland", "Trail Blazers", "blazers"),
    _nba("SAC", "Sacramento", "Kings"),
    _nba("SA", "San Antonio", "Spurs", "sas"),
    _nba("TOR", "Toronto", "Raptors", "raps"),
    _nba("UTAH", "Utah", "Jazz", "uta"),
    _nba("WSH", "Washington", "Wizards", "was|wiz"),
]

BY_KEY: Dict[str, Team] = {t.key: t for t in TEAMS}

# Teams we recognise only so the skip reason can be specific.
OTHER_LEAGUES = {
    "MLB": "yankees|red sox|dodgers|mets|cubs|white sox|astros|braves|phillies|padres|brewers|guardians|twins|"
           "royals|tigers|orioles|rays|blue jays|mariners|athletics|angels|nationals|marlins|pirates|reds|"
           "rockies|diamondbacks|dbacks",
    "NHL": "bruins|sabres|red wings|canadiens|senators|lightning|maple leafs|leafs|hurricanes|blue jackets|"
           "devils|islanders|rangers|flyers|penguins|capitals|caps|blackhawks|avalanche|stars|wild|predators|"
           "blues|ducks|flames|oilers|sharks|kraken|canucks|golden knights|mammoth",
    "WNBA": "aces|liberty|lynx|storm|sun|mercury|sky|fever|dream|sparks|mystics|valkyries",
}


def normalize(text: str) -> str:
    """Lowercase, drop accents and punctuation, collapse spaces."""
    text = unicodedata.normalize("NFKD", text or "")
    text = "".join(ch for ch in text if not unicodedata.combining(ch)).lower()
    text = re.sub(r"[^a-z0-9 ]+", " ", text.replace("'", "").replace("’", ""))
    return re.sub(r"\s+", " ", text).strip()


def _build_index() -> Dict[str, List[Team]]:
    index: Dict[str, List[Team]] = {}
    for team in TEAMS:
        names = {team.code, team.city, team.nickname, team.name, *team.aliases}
        if team.city == "Los Angeles":
            names.update({"LA", "L.A.", "LA " + team.nickname, "L.A. " + team.nickname})
        if team.city == "New York":
            names.update({"NY", "NY " + team.nickname})
        for name in names:
            bucket = index.setdefault(normalize(name), [])
            if team not in bucket:
                bucket.append(team)
    return index


INDEX = _build_index()


def other_league(text: str) -> Optional[str]:
    words = normalize(text)
    for league, names in OTHER_LEAGUES.items():
        for name in names.split("|"):
            if words == name or words.endswith(" " + name):
                return league
    return None


def find_teams(text: str) -> Tuple[List[Team], Optional[str]]:
    """Teams a piece of text could mean, plus a note if spelling was corrected."""
    key = normalize(text)
    if key in INDEX:
        return list(INDEX[key]), None
    # 'the Eagles', '(8-5) Eagles', 'Eagles -3'
    trimmed = re.sub(r"^(the|no \d+|\d+) ", "", key)
    trimmed = re.sub(r"( ml| \d+)+$", "", trimmed)
    if trimmed in INDEX:
        return list(INDEX[trimmed]), None
    # A nickname inside a longer phrase beats a fuzzy guess.
    for team in TEAMS:
        nick = normalize(team.nickname)
        if key.endswith(" " + nick) or key.startswith(nick + " "):
            same = [t for t in TEAMS if normalize(t.nickname) == nick]
            return same, None
    if other_league(text):
        return [], None
    if len(key) >= 4:
        close = difflib.get_close_matches(key, [k for k in INDEX if len(k) >= 4], n=1, cutoff=0.82)
        if close:
            teams = INDEX[close[0]]
            return list(teams), "Read '{}' as {}".format(text.strip(), " / ".join(t.name for t in teams))
    return [], None


def by_code(league: str, code: str) -> Optional[Team]:
    return BY_KEY.get("{}:{}".format(league, code))


def by_nickname(league: str, text: str) -> Optional[Team]:
    """Match a venue's team label ('NOLA Saints', 'LA Clippers') by its nickname."""
    words = normalize(text)
    hits = [t for t in TEAMS if t.league == league
            and (words == normalize(t.nickname) or words.endswith(" " + normalize(t.nickname)))]
    return hits[0] if len(hits) == 1 else None


# -- player names -------------------------------------------------------------------------------
_SUFFIX = re.compile(r"\s+(jr|sr|ii|iii|iv|v)$")


def player_key(name: str) -> str:
    """Name key that survives accents, punctuation and suffixes: 'Luka Dončić' -> 'luka doncic'."""
    key = normalize(str(name).replace(".", "").replace("-", " "))
    return _SUFFIX.sub("", key)


_NICK = {
    "cam": "cameron", "josh": "joshua", "mike": "michael", "matt": "matthew", "chris": "christopher",
    "nic": "nicolas", "nick": "nicholas", "rob": "robert", "bob": "robert", "bobby": "robert",
    "will": "william", "bill": "william", "alex": "alexander", "ben": "benjamin", "dan": "daniel",
    "danny": "daniel", "dave": "david", "ed": "edward", "greg": "gregory", "jake": "jacob",
    "joe": "joseph", "jon": "jonathan", "ken": "kenneth", "kenny": "kenneth", "pat": "patrick",
    "sam": "samuel", "steve": "steven", "tom": "thomas", "tony": "anthony", "zach": "zachary",
    "zack": "zachary", "gabe": "gabriel", "tim": "timothy", "vince": "vincent", "jeff": "jeffrey",
    "drew": "andrew", "andy": "andrew", "marv": "marvin", "herb": "herbert", "ron": "ronald",
    "ronnie": "ronald", "russ": "russell", "dom": "dominick", "cj": "c j", "hollywood": "marquise",
}


def match_player(name: str, roster: Dict[str, str]) -> Optional[str]:
    """Find `name` in {player_key: player_id}. Exact key first, then one unambiguous close match."""
    key = player_key(name)
    if key in roster:
        return roster[key]
    squashed = {k.replace(" ", ""): v for k, v in roster.items()}
    if key.replace(" ", "") in squashed:
        return squashed[key.replace(" ", "")]
    parts = key.split()
    if len(parts) < 2:
        return None
    first, last = parts[0], " ".join(parts[1:])
    full = _NICK.get(first, first)
    hits = set()
    for cand, pid in roster.items():
        bits = cand.split()
        if len(bits) < 2 or " ".join(bits[1:]) != last:
            continue
        other = _NICK.get(bits[0], bits[0])
        if other == full or (min(len(first), len(bits[0])) >= 3
                             and (bits[0].startswith(first) or first.startswith(bits[0]))):
            hits.add(pid)
    return hits.pop() if len(hits) == 1 else None

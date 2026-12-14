"""Match venue spellings of player names to one statistics id."""
from __future__ import annotations

from typing import Callable, Dict, Tuple

from .feeds.base import Game
from .teams import match_player, player_key


def resolver(model, game: Game) -> Tuple[Callable[[str, str], str], Dict[str, str]]:
    """A lookup of (venue name, team code) for one game, and the names it has resolved so far.

    A name nobody on file has gets an id of its own, so it can be shown but not forecast.
    """
    league, codes = game.league, (game.home.code, game.away.code)
    by_team: Dict[str, Dict[str, str]] = {c: {} for c in codes}
    if model is not None:
        for c in codes:
            past = (model.by_team_players if league == "NFL" else model.team_players).get(c)
            if past is not None:
                col = "player_display_name" if league == "NFL" else "name"
                recent = past[past["season"] == past["season"].max()]
                for name, pid in zip(recent[col], recent["player_id"]):
                    by_team[c][player_key(name)] = pid
            roster = model.data.roster
            if len(roster):
                if league == "NFL":
                    r = roster[(roster["team"] == c) & (roster["season"] == roster["season"].max())].dropna(subset=["gsis_id"])
                    pairs = zip(r["full_name"], r["gsis_id"])
                else:
                    r = roster[roster["team_abbreviation"] == c]
                    pairs = zip(r["full_name"], r["athlete_id"])
                for name, pid in pairs:
                    by_team[c][player_key(name)] = pid
    everyone = dict(by_team[codes[1]], **by_team[codes[0]])
    known: Dict[str, str] = {}

    def resolve(name: str, team: str) -> str:
        pid = match_player(name, by_team.get(team) or everyone) or match_player(name, everyone) or "name:" + player_key(name)
        known[pid] = name
        return pid

    return resolve, known

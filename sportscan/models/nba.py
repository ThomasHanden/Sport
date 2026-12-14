"""NBA model: who plays and for how long, then the score, then who produced it.

Order of simulation for every game:
  1. Decide who is active, then share out 240 minutes. A missing teammate's minutes go to the others.
  2. Player and team strength from past margins (opponent-adjusted, weighted by minutes, recent games count more)
     give the projected margin and total. Level games go to overtime.
  3. Starters lose minutes in blowouts.
  4. Team points, rebounds and assists are split by minutes x rate, so one player's gain is another's loss.

Exchange prices and sportsbook lines are never read here.
"""
from __future__ import annotations

import datetime as dt
from dataclasses import dataclass, field
from typing import Dict, Iterable, List, Optional, Tuple

import numpy as np
import pandas as pd

from ..feeds.sdv_nba import NBAData
from ..teams import by_nickname
from ..timeutil import ET
from .common import PlayerInfo, Sim, decay, fit_total, ridge

VERSION = "nba-1.0"
DAY = 86400e9

# Tuned on 2025-26, with box-score weights from 2023-24 and 2024-25. 2026-27 is held out for testing.
P = {
    "half_life": 90.0, "prior_season": 0.6, "player_shrink": 25.0, "team_shrink": 12.0,
    "player_total_shrink": 80.0, "team_total_shrink": 10.0, "hca": 1.8, "back_to_back": 1.3,
    "level_half_life": 25.0, "level_games": 400.0,       # league scoring level, updated faster than players
    "total_scale": 0.94,
    "margin_sd": 3.8, "total_sd": 5.0,                    # how wrong the projected margin and total tend to be
    "margin_noise": 13.4, "total_noise": 18.0,            # luck within one game
    "minutes_half_life": 5.0, "role_noise": 0.10, "minutes_noise": 4.3, "cap": 39.5, "early_exit": 0.02,
    "blowout": 0.20, "blowout_pivot": 9.5,                # starter minutes lost per point of margin beyond the pivot
    "use_half_life": 8.0, "eff_half_life": 35.0, "reb_half_life": 20.0, "ast_half_life": 12.0, "three_half_life": 20.0,
    "points_spread": 2.45, "reb_spread": 1.15, "ast_spread": 1.15, "three_conc": 9.0,
    "ot_band": 0.80,
    "use_steady": 25.0, "eff_steady": 120.0,              # minutes / shots of league-average play mixed in
    "points_power": 1.03,                                 # how much scoring tilts to the leaders
}
BOX = ["points", "field_goals_attempted", "three_point_field_goals_attempted", "free_throws_attempted", "assists",
       "offensive_rebounds", "defensive_rebounds", "steals", "blocks", "turnovers", "fouls"]
# What one more of each stat per 36 minutes has meant for margin and for total points, all else equal
# (regression on 2023-24 and 2024-25). Used only as a starting point before a player's own on-court results.
BOX_MARGIN = np.array([1.42, -1.45, 0.47, -0.10, 0.51, 0.79, 0.75, 2.78, 0.20, -3.16, 0.26])
BOX_TOTAL = np.array([0.96, -0.43, 0.29, -1.08, 1.08, -0.18, -0.90, -2.28, -1.09, 0.70, 2.17])
BOX_LEAGUE = 225.9
# Per-minute league rates used to steady small samples.
LEAGUE = {"use": 0.405, "eff": 1.16, "reb": 0.182, "ast": 0.110, "three": 0.0555}
# Chance to play by injury note before any results are in. Updated with this season's results so far.
TAG_PRIOR = {"out": 0.0, "doubtful": 0.08, "unclear": 0.30, "questionable": 0.55, "rested": 0.80, "probable": 0.93}
TAG_TEXT = {"out": "Out", "doubtful": "Doubtful", "unclear": "Status unclear", "questionable": "Questionable",
            "rested": "Rested last game", "probable": "Probable"}
WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]


def injury_tag(status: str, fantasy: str, comment: str, returns: Optional[dt.date], day: dt.date, injury: str = "") -> str:
    """Read one injury note for a game on `day`."""
    text = (comment or "").lower()
    today = WEEKDAYS[day.weekday()] in text
    other = not today and any(w in text for w in WEEKDAYS)
    if other and not (returns is not None and returns > day):
        # The note is about an earlier game. Sitting that one out to rest usually means playing this one.
        return "rested" if injury.lower() == "rest" and " out " in text else "unclear"
    if "probable" in text:
        return "probable"
    if "doubtful" in text:
        return "doubtful"
    if status == "Out":
        return "questionable" if fantasy == "GTD" and today else "out"
    if any(w in text for w in ("won't play", "will not play", "ruled out", "is out for", "has been ruled")):
        return "out"
    return "questionable"


@dataclass
class TeamSide:
    code: str
    opp: str
    players: List[dict] = field(default_factory=list)
    strength: float = 0.0             # team effect on margin
    scoring: float = 0.0              # team effect on total
    rest: int = 2
    pace: float = 100.0
    minutes: Optional[np.ndarray] = None
    mu: float = 0.0
    notes: Dict[str, object] = field(default_factory=dict)


@dataclass
class Context:
    game: dict
    home: TeamSide
    away: TeamSide
    margin: float
    total: float
    notes: Dict[str, object] = field(default_factory=dict)


class NBAModel:
    version = VERSION

    def __init__(self, data: NBAData, params: Optional[dict] = None):
        self.p = dict(P, **(params or {}))
        self.data = data
        t = data.team[data.team["season_type"].isin([2, 3, 5])].copy()
        t["poss"] = (t["field_goals_attempted"] + 0.44 * t["free_throws_attempted"] - t["offensive_rebounds"]
                     + t["total_turnovers"].fillna(t["turnovers"]))
        t = t[t["team_score"].notna() & (t["team_score"] > 60) & t["tip"].notna()].sort_values("tip")
        t["ts"] = t["tip"].astype("int64")
        self.tg = t.reset_index(drop=True)
        h = t[t["team_home_away"] == "home"]
        a = t[t["team_home_away"] == "away"].drop_duplicates("game_id").set_index("game_id")
        h = h[h["game_id"].isin(a.index)].drop_duplicates("game_id").reset_index(drop=True)
        neutral = data.schedule.set_index("game_id")["neutral_site"].reindex(h["game_id"]).fillna(False).astype(bool).values
        self.g = pd.DataFrame({"game_id": h["game_id"], "season": h["season"].astype(int), "ts": h["ts"], "home": h["team_abbreviation"],
                               "away": h["opponent_team_abbreviation"], "hs": h["team_score"], "as": h["opponent_team_score"],
                               "h": np.where(neutral, 0.0, 1.0)})
        self.teams = sorted(set(self.g["home"]) | set(self.g["away"]))
        self.ix = {c: i for i, c in enumerate(self.teams)}
        self.hi, self.ai = self.g["home"].map(self.ix).values, self.g["away"].map(self.ix).values
        p = data.player[(data.player["minutes"] > 0) & data.player["season_type"].isin([2, 3, 5])].copy()
        row = {k: i for i, k in enumerate(self.g["game_id"])}
        p = p[p["game_id"].isin(row)].copy()
        p["g"] = p["game_id"].map(row)
        p["ts"] = self.g["ts"].values[p["g"].values]
        p["opp"] = np.where(p["home_away"] == "home", self.g["away"].values[p["g"].values], self.g["home"].values[p["g"].values])
        p["use"] = p["field_goals_attempted"] + 0.44 * p["free_throws_attempted"]
        p["pra"] = p["points"] + p["rebounds"] + p["assists"]
        tens = sum((p[c] >= 10).astype(int) for c in ("points", "rebounds", "assists", "steals", "blocks"))
        p["double_double"], p["triple_double"] = (tens >= 2).astype(float), (tens >= 3).astype(float)
        p = p.rename(columns={"three_point_field_goals_made": "threes", "athlete_id": "player_id",
                              "athlete_display_name": "name", "team_abbreviation": "team"})
        num = [c for c in BOX if c in p] + ["threes", "rebounds", "use"]
        p[num] = p[num].fillna(0.0)
        self.pg = p.sort_values(["ts", "game_id"]).reset_index(drop=True)
        ids = sorted(self.pg["player_id"].unique())
        self.pix = {k: i for i, k in enumerate(ids)}
        self.pg["i"] = self.pg["player_id"].map(self.pix)
        n = len(ids)
        sign = np.where(self.pg["home_away"] == "home", 1.0, -1.0)
        self.M = np.zeros((len(self.g), n), dtype=np.float64)
        np.add.at(self.M, (self.pg["g"].values, self.pg["i"].values), sign * self.pg["minutes"].values / 48.0)
        self.Mabs = np.abs(self.M)
        r = np.arange(len(self.g))
        self.T = np.zeros((len(self.g), len(self.teams)))
        self.T[r, self.hi] += 1.0
        self.T[r, self.ai] -= 1.0
        cols = ["ts", "season", "minutes", "use", "points", "rebounds", "assists", "threes", "g"]
        self.by_player = {}
        for pid, f in self.pg.groupby("player_id"):
            d = {c: f[c].values for c in cols}
            d["team"], d["name"], d["pos"] = f["team"].values, f["name"].iloc[-1], f["athlete_position_abbreviation"].iloc[-1]
            self.by_player[pid] = d
        self.team_games = {k: f for k, f in self.tg.groupby("team_abbreviation")}
        self.team_ts = {k: f["ts"].values for k, f in self.team_games.items()}
        s = data.schedule[data.schedule["tip"].notna() & data.schedule["season_type"].isin([2, 3, 5])
                          & ~data.schedule["status_type_name"].isin(["STATUS_POSTPONED", "STATUS_CANCELED"])]
        both = pd.concat([s["home_abbreviation"], s["away_abbreviation"]])
        self.tips = {k: v.values for k, v in pd.concat([s["tip"], s["tip"]]).astype("int64").groupby(both.values)}
        self.opp_games = {k: f for k, f in self.tg.groupby("opponent_team_abbreviation")}
        self.team_players = {k: f for k, f in self.pg.groupby("team")}
        self._cache: Dict[Tuple, dict] = {}
        self._injuries()

    # -- injuries --------------------------------------------------------------------------------
    def _injuries(self) -> None:
        inj = self.data.injuries
        self.snapshots: Dict[dt.date, Dict[str, Dict[str, dict]]] = {}
        self.tag_log = pd.DataFrame(columns=["ts", "tag", "played"])
        if not len(inj):
            return
        for r in inj.itertuples():
            team = by_nickname("NBA", r.team_display_name)
            if team is None:
                continue
            day = pd.Timestamp(r.as_of_date).date()
            back = pd.to_datetime(r.detail_return_date, errors="coerce")
            self.snapshots.setdefault(day, {}).setdefault(team.code, {})[r.athlete_id] = dict(
                status=str(r.status or ""), fantasy=str(r.detail_fantasy_status or ""), comment=str(r.short_comment or ""),
                injury=str(r.detail_type or "") if r.detail_type == r.detail_type else "",
                returns=None if pd.isna(back) else back.date(), name=r.athlete_display_name)
        played = set(zip(self.pg["game_id"], self.pg["player_id"]))
        rows = []
        for g in self.g[self.g["season"] == self.g["season"].max()].itertuples():
            day = pd.Timestamp(g.ts, tz="UTC").tz_convert(ET).date()
            for team in (g.home, g.away):
                for pid, note in self.snapshots.get(day, {}).get(team, {}).items():
                    rows.append((g.ts, injury_tag(note["status"], note["fantasy"], note["comment"], note["returns"], day, note["injury"]),
                                 (g.game_id, pid) in played))
        self.tag_log = pd.DataFrame(rows, columns=["ts", "tag", "played"])

    def tag_rate(self, tag: str, now: int) -> float:
        """Chance to play given the note, from this season's games before `now`."""
        f = self.tag_log[(self.tag_log["ts"] < now) & (self.tag_log["tag"] == tag)]
        k = 12.0
        return float((f["played"].sum() + k * TAG_PRIOR[tag]) / (len(f) + k)) if tag != "out" else 0.0

    def injury_report(self, team: str, day: dt.date) -> Tuple[Optional[dt.date], Dict[str, dict]]:
        """Latest report for game day. Each file is captured late the evening before the date it carries."""
        days = [d for d in self.snapshots if d <= day]
        if not days:
            return None, {}
        d = max(days)
        return d, self.snapshots[d].get(team, {})

    # -- strength --------------------------------------------------------------------------------
    def ratings(self, day: dt.date, season: int) -> dict:
        """Strengths as of the start of game day, Eastern. Every game that day shares them."""
        key, now = (day, season), int(pd.Timestamp(day, tz=ET).value)
        if key in self._cache:
            return self._cache[key]
        p = self.p
        ts, ss = self.g["ts"].values, self.g["season"].values
        tr = np.flatnonzero((ts < now) & (ss >= season - 2))
        days = (now - ts[tr]) / DAY
        # The offseason should not count as ageing; the prior-season factor handles it.
        days = np.where(ss[tr] < season, np.maximum(days - 120.0 * (season - ss[tr]), 0.0), days)
        w = decay(days, p["half_life"]) * p["prior_season"] ** (season - ss[tr])
        q = self.pg[(self.pg["ts"].values < now) & (self.pg["season"].values >= season - 3)]
        pw = decay((now - q["ts"].values) / DAY, 200.0)
        n = len(self.pix)
        sums = np.zeros((n, len(BOX)))
        np.add.at(sums, q["i"].values, q[BOX].values * pw[:, None])
        mins = np.bincount(q["i"].values, weights=q["minutes"].values * pw, minlength=n)
        league = sums.sum(axis=0) / mins.sum()
        rate = ((sums + 400.0 * league) / (mins[:, None] + 400.0) - league) * 36.0
        with np.errstate(all="ignore"):
            v0, u0 = rate @ BOX_MARGIN, rate @ BOX_TOTAL
        used = np.flatnonzero(self.Mabs[tr].sum(axis=0) > 0)
        nt = len(self.teams)
        margin = (self.g["hs"] - self.g["as"]).values[tr] - p["hca"] * self.g["h"].values[tr]
        X = np.column_stack([self.M[np.ix_(tr, used)], self.T[tr]])
        b = ridge(X, margin, w, np.r_[np.full(len(used), p["player_shrink"]), np.full(nt, p["team_shrink"])],
                  np.r_[v0[used], np.zeros(nt)])
        total = (self.g["hs"] + self.g["as"]).values[tr]
        Xt = np.column_stack([self.Mabs[np.ix_(tr, used)], np.abs(self.T[tr]), np.ones(len(tr))])
        c = ridge(Xt, total, w, np.r_[np.full(len(used), p["player_total_shrink"]), np.full(nt, p["team_total_shrink"]), 1e-6],
                  np.r_[u0[used], np.zeros(nt), BOX_LEAGUE])
        v, u = v0.copy(), u0.copy()
        v[used], u[used] = b[:len(used)], c[:len(used)]
        # League scoring drifts within a season, so let recent games move the overall level.
        with np.errstate(all="ignore"):
            left = total - Xt @ c
        lw = decay(days, p["level_half_life"]) * (ss[tr] == season)
        level = float(np.sum(lw * left) / (lw.sum() + p["level_games"] * 0.2))
        out = {"v": v, "u": u, "T": b[len(used):], "Tt": c[len(used):-1], "L": float(c[-1]) + level,
               "avg_total": float(np.average(total, weights=w))}
        tg = self.tg[(self.tg["ts"].values < now) & (self.tg["season"].values >= season - 1)]
        a = (now - tg["ts"].values) / DAY
        tw = decay(a, 45.0) * np.where(tg["season"].values < season, 0.15, 1.0)
        f = pd.DataFrame({"team": tg["team_abbreviation"].values, "opp": tg["opponent_team_abbreviation"].values, "w": tw,
                          "poss": tg["poss"].values * tw, "reb": tg["total_rebounds"].values * tw, "ast": tg["assists"].values * tw,
                          "three": tg["three_point_field_goals_made"].values * tw, "pts": tg["team_score"].values * tw}).dropna()
        lg = {c2: float(f[c2].sum() / f["w"].sum()) for c2 in ("poss", "reb", "ast", "three", "pts")}
        own, opp = f.groupby("team").sum(numeric_only=True), f.groupby("opp").sum(numeric_only=True)
        k2 = 6.0
        out["lg"] = lg
        out["own"] = {c2: ((own[c2] + k2 * lg[c2]) / (own["w"] + k2)).to_dict() for c2 in lg}
        out["allowed"] = {c2: ((opp[c2] + k2 * lg[c2]) / (opp["w"] + k2)).to_dict() for c2 in lg}
        self._cache[key] = out
        return out

    # -- one team --------------------------------------------------------------------------------
    def _player(self, pid: str, team: str, now: int, season: int, R: dict) -> Optional[dict]:
        d = self.by_player.get(pid)
        if d is None:
            return None
        n = int(np.searchsorted(d["ts"], now))
        lo = int(np.searchsorted(d["season"][:n], season - 1))
        if n - lo <= 0:
            return None
        sl = slice(lo, n)
        ss, mins = d["season"][sl], d["minutes"][sl]
        back = np.arange(n - lo)[::-1].astype(float)
        old = np.where(ss < season, 0.35, 1.0)
        p = self.p
        mw = decay(back, p["minutes_half_life"]) * old
        minutes = float(np.sum(mw * mins) / mw.sum())

        def rate(col, hl, league, k):
            w = decay(back, hl) * np.where(ss < season, 0.6, 1.0)
            m = np.sum(w * mins)
            return float((np.sum(w * d[col][sl]) + k * league) / (m + k)), float(m)

        use, use_n = rate("use", p["use_half_life"], LEAGUE["use"], p["use_steady"])
        ew = decay(back, p["eff_half_life"]) * np.where(ss < season, 0.6, 1.0)
        shots = float(np.sum(ew * d["use"][sl]))
        eff = (float(np.sum(ew * d["points"][sl])) + p["eff_steady"] * LEAGUE["eff"]) / (shots + p["eff_steady"])
        reb, reb_n = rate("rebounds", p["reb_half_life"], LEAGUE["reb"], 60.0)
        ast, ast_n = rate("assists", p["ast_half_life"], LEAGUE["ast"], 60.0)
        three, three_n = rate("threes", p["three_half_life"], LEAGUE["three"], 80.0)
        cur = int(np.sum(ss == season))
        i = self.pix[pid]
        return dict(id=pid, name=d["name"], pos=str(d["pos"]), minutes=minutes, use=use, use_n=use_n, eff=eff, shots=shots, reb=reb,
                    reb_n=reb_n, ast=ast, ast_n=ast_n, three=three, three_n=three_n, v=float(R["v"][i]), u=float(R["u"][i]),
                    games=cur, last_ts=int(d["ts"][n - 1]), last_team=str(d["team"][n - 1]), play=1.0, status="", note="", tag="")

    def days_off(self, team: str, tip: int, day: dt.date) -> int:
        """Days without a game before this one. Read from the schedule, so games still to be played count."""
        before = self.tips.get(team, np.array([], dtype=np.int64))
        before = before[before < tip]
        if not len(before):
            return 2
        last = pd.Timestamp(before.max(), tz="UTC").tz_convert(ET).date()
        return max((day - last).days - 1, 0)

    def _side(self, team: str, opp: str, now: int, day: dt.date, season: int, R: dict,
              overrides: Dict[str, str], participants: Optional[Iterable[str]], use_roster: bool) -> TeamSide:
        side = TeamSide(team, opp, strength=float(R["T"][self.ix[team]]), scoring=float(R["Tt"][self.ix[team]]))
        past = self.team_ts.get(team, np.array([], dtype=np.int64))
        past = past[past < now]
        side.rest = self.days_off(team, now, day)
        side.pace = float(R["own"]["poss"].get(team, R["lg"]["poss"]))
        if participants is not None:                          # tuning only: the players who took part are known
            for pid in participants:
                row = self._player(pid, team, now, season, R)
                if row is None:
                    i = self.pix.get(pid)
                    if i is None:
                        continue
                    row = dict(id=pid, name=self.by_player[pid]["name"], pos=str(self.by_player[pid]["pos"]), minutes=12.0,
                               use=LEAGUE["use"], use_n=0.0, eff=1.08, shots=0.0, reb=LEAGUE["reb"], reb_n=0.0, ast=LEAGUE["ast"],
                               ast_n=0.0, three=LEAGUE["three"], three_n=0.0, v=float(R["v"][i]), u=float(R["u"][i]), games=0,
                               last_ts=0, last_team=team, play=1.0, status="", note="", tag="")
                side.players.append(row)
            return side
        as_of, report = self.injury_report(team, day)
        side.notes["report_date"] = as_of
        recent = past[-12:]
        f = self.team_players.get(team)
        ids = set(f[(f["ts"].values < now) & (f["season"].values == season)]["player_id"]) if f is not None else set()
        if len(past) < 3 and f is not None:
            ids |= set(f[(f["ts"].values < now) & (f["season"].values == season - 1)]["player_id"])
        if use_roster and len(self.data.roster):
            on = self.data.roster
            mine = set(on[on["team_abbreviation"] == team]["athlete_id"])
            if len(mine) >= 10:
                ids = {i for i in ids if i in mine} | {i for i in mine if i in self.by_player}
        for pid in ids:
            row = self._player(pid, team, now, season, R)
            if row is None or (not use_roster and row["last_team"] != team):
                continue
            d = self.by_player[pid]
            seen = d["ts"][(d["ts"] < now) & (d["team"] == team)]
            on = np.isin(recent, seen)
            w = decay(np.arange(len(recent))[::-1].astype(float), 4.0)
            rate = float((np.sum(w * on) + 0.35) / (w.sum() + 0.7)) if len(recent) else 0.8
            missed = int(len(recent) - 1 - np.flatnonzero(on)[-1]) if on.any() else len(recent)
            note = report.get(pid)
            if note:
                tag = injury_tag(note["status"], note["fantasy"], note["comment"], note["returns"], day, note["injury"])
                row["tag"], row["play"] = tag, self.tag_rate(tag, now)
                row["status"] = "{}{}".format(TAG_TEXT[tag], " ({})".format(note["injury"].lower()) if note["injury"] and tag != "rested" else "")
                row["note"] = note["comment"]
                if tag != "out" and row["minutes"] < 12 and missed >= 2:
                    row["play"] *= max(rate, 0.2)
            elif missed == 0:
                row["play"] = max(rate, 0.985) if row["minutes"] >= 15 else max(min(rate + 0.05, 0.98), 0.5)
            elif row["minutes"] >= 20 and row["games"] >= 1:  # a rotation player no longer listed as hurt
                row["play"] = {1: 0.90, 2: 0.85}.get(missed, 0.70 if missed <= 12 else 0.3)
                row["status"] = "Missed the last {} games, not on the report".format(missed) if missed > 1 else \
                    "Missed the last game, not on the report"
                row["minutes"] *= 0.92
            else:
                row["play"] = rate if missed <= 4 else 0.0
            choice = overrides.get(pid)
            if choice in ("out", "active"):
                row["play"] = 0.0 if choice == "out" else 1.0
                row["status"], row["tag"] = "Set to {} by you".format(choice), choice
            if row["play"] < 0.10:
                row["play"] = 0.0
            side.players.append(row)
        side.players.sort(key=lambda r: (-r["minutes"], r["id"]))
        return side

    # -- public ----------------------------------------------------------------------------------
    def context(self, game: dict, overrides: Optional[Dict[str, str]] = None,
                participants: Optional[Dict[str, Iterable[str]]] = None, use_roster: bool = True) -> Context:
        """Projections for one game using only games that tipped off before it.

        Ages are counted back from the game, never from the clock, so the same data always gives the same numbers.
        game needs: season, home_team, away_team, tip, neutral.
        """
        tip = pd.Timestamp(game["tip"])
        ts, season = int(tip.value), int(game["season"])
        day = tip.tz_convert(ET).date()
        R = self.ratings(day, season)
        part = participants or {}
        home, away = (self._side(t, o, ts, day, season, R, overrides or {}, part.get(t), use_roster)
                      for t, o in ((game["home_team"], game["away_team"]), (game["away_team"], game["home_team"])))
        edge = 0.0 if game.get("neutral") else self.p["hca"]
        edge += self.p["back_to_back"] * (float(away.rest == 0) - float(home.rest == 0))
        for side in (home, away):
            play = np.array([r["play"] for r in side.players])
            m = np.array([r["minutes"] for r in side.players])
            if not len(m) or play.sum() < 5:
                raise ValueError("Fewer than five {} players have a usable projection".format(side.code))
            side.minutes = fit_total(np.maximum(m * play, 1e-6)[None, :], 240.0, self.p["cap"])[0]
        margin, total = self._expected(R, home, away, home.minutes[None, :], away.minutes[None, :], edge)
        home.mu, away.mu = float((total[0] + margin[0]) / 2), float((total[0] - margin[0]) / 2)
        lg = R["lg"]["poss"]
        pace = lg + 0.8 * ((R["own"]["poss"][home.code] - lg) + (R["own"]["poss"][away.code] - lg))
        order = sorted(self.teams, key=lambda c: -R["own"]["poss"].get(c, lg))
        notes = dict(edge=edge, pace=pace, league_pace=lg, pace_rank={c: i + 1 for i, c in enumerate(order)},
                     report_date=home.notes.get("report_date"), R=R)
        return Context(dict(game), home, away, float(margin[0]), float(total[0]), notes)

    def _expected(self, R, home, away, mh, ma, edge):
        arr = lambda s, k: np.array([r[k] for r in s.players])
        with np.errstate(all="ignore"):
            margin = edge + mh @ arr(home, "v") / 48.0 - ma @ arr(away, "v") / 48.0 + home.strength - away.strength
            total = R["L"] + mh @ arr(home, "u") / 48.0 + ma @ arr(away, "u") / 48.0 + home.scoring + away.scoring
        return margin, R["avg_total"] + self.p["total_scale"] * (total - R["avg_total"])

    def simulate(self, ctx: Context, draws: int, sims: int, seed: int, force: Optional[Dict[str, bool]] = None) -> Sim:
        """Play the game draws x sims times. `force` pins named players active (True) or out (False)."""
        rng = np.random.default_rng(seed)
        p, N, force = self.p, draws * sims, force or {}
        R = ctx.notes["R"]
        base, active, kept = {}, {}, {}
        for side in (ctx.home, ctx.away):
            rows = side.players
            play = np.array([1.0 if force.get(r["id"]) else 0.0 if force.get(r["id"]) is False else r["play"] for r in rows])
            on = rng.random((draws, len(rows))) < play
            short = on.sum(axis=1) < 8                # too few bodies in this draw: call up the likeliest others
            if short.any():
                order = np.argsort(-(play + 1e-3 * np.array([r["minutes"] for r in rows])))
                order = [j for j in order if play[j] > 0][:9]
                for d in np.flatnonzero(short):
                    need = 8 - int(on[d].sum())
                    for j in order:
                        if need <= 0:
                            break
                        if not on[d, j]:
                            on[d, j] = True
                            need -= 1
            m = np.array([r["minutes"] for r in rows]) * np.exp(p["role_noise"] * rng.normal(size=on.shape))
            m = np.where(on, np.maximum(m, 1.5), 1e-9)
            base[side.code] = np.where(on, fit_total(m, 240.0, p["cap"]), 0.0)
            active[side.code], kept[side.code] = on, play
        margin, total = self._expected(R, ctx.home, ctx.away, base[ctx.home.code], base[ctx.away.code], ctx.notes["edge"])
        mu_m, mu_t = margin.copy(), total.copy()
        margin = margin + rng.normal(0, p["margin_sd"], draws)
        total = total + rng.normal(0, p["total_sd"], draws)
        M, T, ot = self._score(rng, np.repeat(margin, sims), np.repeat(total, sims))
        home = (T + M) // 2
        away = home - M
        players, info, on_field = {}, {}, {}
        for side, pts, opp, sgn in ((ctx.home, home, away, 1.0), (ctx.away, away, home, -1.0)):
            mu = (mu_t + sgn * mu_m) / 2
            omu = mu_t - mu
            got = self._box(rng, side, pts.astype(float), opp.astype(float), np.repeat(mu, sims), np.repeat(omu, sims), np.abs(M),
                            ot, base[side.code], active[side.code], kept[side.code], R, ctx.notes["pace"], draws, sims)
            players.update(got[0])
            info.update(got[1])
            on_field.update(got[2])
        shape = (draws, sims)
        players = {k: {s: v.reshape(shape).astype(np.int16) for s, v in d.items()} for k, d in players.items()}   # whole numbers under 1,000
        return Sim("NBA", home.reshape(shape), away.reshape(shape), players, info, on_field,
                   {"home_code": ctx.home.code, "away_code": ctx.away.code, "seed": seed, "version": VERSION,
                    "overtime": float(ot.mean())})

    def _score(self, rng, margin, total):
        N, p = len(margin), self.p
        raw = margin + rng.normal(0, p["margin_noise"], N)
        T = total + rng.normal(0, p["total_noise"], N)
        M = np.rint(raw).astype(np.int64)
        ot = np.abs(raw) < p["ot_band"]                     # level after four quarters
        k = int(ot.sum())
        if k:
            # Overtime winning margins, 2023-24 to 2025-26: mostly 1 to 9 points.
            size = rng.choice(np.arange(1, 13), size=k, p=np.array([9, 13, 12, 11, 11, 11, 10, 8, 6, 4, 3, 2]) / 100.0)
            M[ot] = np.where(rng.random(k) < 1 / (1 + np.exp(-margin[ot] / 8.0)), size, -size)
            T[ot] += rng.normal(21.0, 5.0, k)
        M = np.where((M == 0) & ~ot, np.where(raw > 0, 1, -1), M)
        T = np.rint(np.maximum(T, 150.0)).astype(np.int64)
        T += (T + M) % 2                                    # points must split into two whole scores
        return M, T, ot

    def _box(self, rng, side, pts, opp, mu, omu, gap, ot, base, active, play, R, pace, draws, sims):
        p, N = self.p, draws * sims
        cols = np.flatnonzero(active.any(axis=0))
        rows = [side.players[j] for j in cols]
        K = len(rows)
        arr = lambda k: np.array([r[k] for r in rows], float)
        m0, on = base[:, cols], active[:, cols]
        rep = lambda x: np.repeat(x, sims, axis=0)
        # Minutes: noise, blowouts, the odd early exit, then back to a full 240 (265 with overtime).
        starter = np.clip((m0 - 18.0) / 12.0, 0.0, 1.0)
        bend = np.clip(p["blowout"] * (p["blowout_pivot"] - gap), -6.5, 1.9)
        size = np.interp(m0, [0.0, 10.0, 18.0, 26.0, 34.0], [0.5, 1.15, 1.2, 1.1, 0.95])     # bench roles swing most
        mins = rep(m0) + rep(starter) * bend[:, None] + rep(size) * p["minutes_noise"] * rng.normal(size=(N, K))
        mins = np.where(rng.random((N, K)) < p["early_exit"], mins * rng.random((N, K)), mins)
        mins = np.where(rep(on), np.clip(mins, 1.0, 46.0), 0.0)
        mins *= (240.0 / mins.sum(axis=1))[:, None]
        mins = np.minimum(mins, 47.0) * np.where(ot, 265.0 / 240.0, 1.0)[:, None]

        def draw_rate(r, n, k):
            """Uncertain per-minute rate: the more minutes seen, the tighter."""
            shape = np.maximum((n + 60.0) * r / k, 0.6)
            return r * rng.gamma(shape, size=(draws, K)) / shape

        def share(total, weight, spread):
            """Split a team total: expected share by weight, with the usual game-to-game variation."""
            w = weight / np.maximum(weight.sum(axis=1, keepdims=True), 1e-9)
            g = np.where(w > 0, rng.gamma(np.maximum(w * total[:, None] / spread, 1e-3)), 0.0)
            return g / np.maximum(g.sum(axis=1, keepdims=True), 1e-12) * total[:, None]

        use, eff = draw_rate(arr("use"), arr("use_n"), 1.3), arr("eff") * (1 + rng.normal(size=(draws, K)) * 0.9 / np.sqrt(arr("shots") + 200.0))
        points = np.rint(share(pts, (mins * rep(use * eff)) ** p["points_power"], p["points_spread"]))
        ds, do = pts - mu, opp - omu
        lg = R["lg"]
        r_rate, a_rate, t_rate = draw_rate(arr("reb"), arr("reb_n"), 1.1), draw_rate(arr("ast"), arr("ast_n"), 1.1), draw_rate(arr("three"), arr("three_n"), 1.1)
        exp = rep((m0 * r_rate).sum(axis=1))
        team_reb = exp * 0.5 + 0.5 * R["own"]["reb"].get(side.code, lg["reb"]) + 0.6 * (R["allowed"]["reb"].get(side.opp, lg["reb"]) - lg["reb"])
        team_reb = team_reb + 0.35 * (pace - side.pace) + 0.046 * ds - 0.22 * do + np.where(ot, 4.0, 0.0) + rng.normal(0, 5.2, N)
        rebounds = np.rint(share(np.maximum(team_reb, 22.0), mins * rep(r_rate), p["reb_spread"]))
        exp = rep((m0 * a_rate).sum(axis=1))
        team_ast = exp * 0.6 + 0.4 * R["own"]["ast"].get(side.code, lg["ast"]) + 0.5 * (R["allowed"]["ast"].get(side.opp, lg["ast"]) - lg["ast"])
        team_ast = team_ast + 0.262 * ds + rng.normal(0, 3.7, N)
        assists = np.rint(share(np.maximum(team_ast, 8.0), mins * rep(a_rate), p["ast_spread"]))
        # Threes are part of a player's points: choose how many of his baskets were threes.
        tries = points // 3
        fac = (R["allowed"]["three"].get(side.opp, lg["three"]) / lg["three"]) ** 0.6
        want = (mins * rep(t_rate)).sum(axis=0) * fac
        q = np.clip(want / np.maximum(tries.sum(axis=0), 1e-9), 0.0, 0.93)
        drift = t_rate / np.maximum(t_rate.mean(axis=0), 1e-9)
        qd = np.clip(rep(q * drift), 1e-4, 0.97)
        conc = p["three_conc"]
        threes = rng.binomial(tries.astype(np.int64), np.clip(rng.beta(qd * conc, (1 - qd) * conc), 0.0, 1.0)).astype(float)
        tens = (points >= 10).astype(int) + (rebounds >= 10).astype(int) + (assists >= 10).astype(int)
        out, info, on_field = {}, {}, {}
        for j, r in enumerate(rows):
            live = on[:, j]
            sel = np.repeat(live, sims)
            mean = float(mins[sel, j].mean())
            if mean < 8.0:
                continue                                   # garbage-time roles are too unstable to price
            out[r["id"]] = {"points": points[:, j], "rebounds": rebounds[:, j], "assists": assists[:, j], "threes": threes[:, j],
                            "pra": points[:, j] + rebounds[:, j] + assists[:, j], "double_double": (tens[:, j] >= 2).astype(np.int8),
                            "triple_double": (tens[:, j] >= 3).astype(np.int8)}
            on_field[r["id"]] = live
            info[r["id"]] = PlayerInfo(r["id"], r["name"], side.code, r["pos"], float(play[cols[j]]), r["status"], {
                "minutes": mean, "recent_minutes": r["minutes"], "usage": float(r["use"] / lg_use(rows)), "shots_per_36": 36 * r["use"],
                "points_per_shot": r["eff"], "rebounds_per_36": 36 * r["reb"], "assists_per_36": 36 * r["ast"],
                "threes_per_36": 36 * r["three"], "share_of_points": float(points[sel, j].mean() / max(pts[sel].mean(), 1.0)),
                "games_this_season": r["games"], "on_off": r["v"]})
        return out, info, on_field


def lg_use(rows: List[dict]) -> float:
    w = np.array([r["minutes"] for r in rows])
    return float(np.average([r["use"] for r in rows], weights=np.maximum(w, 0.1)))

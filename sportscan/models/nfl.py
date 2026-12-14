"""NFL model: simulate the score, then the plays that produced it, then who got them.

Order of simulation for every game:
  1. Team strength from past scores and EPA (opponent-adjusted, recent games count more), plus the
     projected quarterback, home field, rest and weather.
  2. Scoring chances become touchdowns and field goals. Level games go to overtime.
  3. The simulated score drives how often each team passes and runs.
  4. Targets and carries are shared out by projected snaps and usage, then turned into catches and yards.
     A quarterback's yards are the sum of his receivers' yards, so those legs move together.

Exchange prices and sportsbook lines are never read here.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

from ..feeds.nflverse import NFLData
from .common import PlayerInfo, Sim, decay, fit_total, multinomial_rows, ridge

VERSION = "nfl-1.1"

# Tuned on 2022-2025. The 2026 season is held out for testing (see backtest.py).
P = {
    "half_life": 14.0, "prior_season": 0.5, "shrink": 4.0, "points_weight": 0.65, "hfa": 1.7,
    "qb_shrink": 150.0, "qb_replacement": -0.10, "qb_weight": 0.9, "qb_half_life": 30.0,
    "total_shrink": 0.80, "rest": 0.12, "wind": -0.24, "dome": 1.2,
    "margin_sd": 3.4, "total_sd": 2.9,            # how wrong the projected margin and total tend to be
    "chances": 9,                                  # effective scoring chances per team
    "usage_half_life": 12.0, "snap_half_life": 2.2, "eff_half_life": 16.0,
    "share_conc": 70.0, "carry_conc": 38.0,       # lower = targets/carries vary more from game to game
    "role_noise": 0.18,                           # how uncertain roles are
    "lead_power": 1.10, "carry_power": 1.0,       # how much targets and carries tilt to the leaders
    "qb_volume": 0.972,                           # starter's share of team passes, net of garbage time
    "crowd": 0.35,                                # share of a crowded position group's overlap that costs snaps
    "new_role": 0.30,                             # targets per snap lost for each extra full share of snaps
}
GROUPS = ("WR", "TE", "RB", "QB")
CAP = {"WR": 0.97, "TE": 0.95, "RB": 0.88}
# League-average usage per offensive snap and efficiency by position (2022-2025 regular seasons).
TARGET_RATE = {"WR": 0.232, "TE": 0.160, "RB": 0.185, "QB": 0.002}
# What to expect from a player before seeing his own usage, as base + slope x snap share: receivers who stay on
# the field also draw more targets per snap. Then how much evidence that expectation is worth, in snap-weighted
# team targets or carries. Fitted on 2023-2025.
TARGET_PRIOR = {"WR": (0.16, 0.10, 30.0), "TE": (0.06, 0.22, 20.0), "RB": (0.15, 0.02, 20.0), "QB": (0.002, 0.0, 45.0)}
CARRY_PRIOR = {"WR": (0.012, 0.0, 45.0), "TE": (0.003, 0.0, 45.0), "RB": (0.65, 0.10, 3.0), "QB": (0.145, 0.0, 45.0)}
CARRY_RATE = {"WR": 0.012, "TE": 0.003, "RB": 0.82, "QB": 0.145}
CATCH = {"WR": 0.625, "TE": 0.705, "RB": 0.775, "QB": 0.6}
YPR = {"WR": 12.7, "TE": 10.4, "RB": 7.6, "QB": 7.0}
YPR_SHAPE = {"WR": 1.75, "TE": 1.85, "RB": 1.25, "QB": 1.2}
YPC = {"WR": 5.6, "TE": 3.0, "RB": 4.25, "QB": 4.7}
REC_TD = {"WR": 0.077, "TE": 0.085, "RB": 0.036, "QB": 0.05}     # touchdowns per catch
RUSH_TD = {"WR": 0.030, "TE": 0.06, "RB": 0.031, "QB": 0.050}    # touchdowns per carry
ROUTES = {"WR": 0.97, "TE": 0.80, "RB": 0.60, "QB": 0.0}         # rough share of pass snaps spent on a route

# Chance a listed player suits up, measured on 2021-2025 (see backtest.play_rates). The app prefers the
# table stored with the calibration file when there is one.
PLAY_RATE = {"Out": 0.0, "Doubtful": 0.04, "Questionable|DNP": 0.35, "Questionable|Limited": 0.72,
             "Questionable|Full": 0.86, "Questionable": 0.70, "cleared": 0.96, "": 0.97}


def group_of(position: str) -> Optional[str]:
    position = (position or "").upper()
    if position in ("WR", "TE", "QB"):
        return position
    if position in ("RB", "FB", "HB"):
        return "RB"
    return None


@dataclass
class TeamSide:
    """Everything projected for one offense."""
    code: str
    opp: str
    mu: float
    attempts: float
    carries: float
    qb_id: str = ""
    qb_name: str = ""
    players: List[dict] = field(default_factory=list)
    notes: Dict[str, object] = field(default_factory=dict)


@dataclass
class Context:
    game: dict
    home: TeamSide
    away: TeamSide
    margin: float
    total: float
    notes: Dict[str, object] = field(default_factory=dict)


class NFLModel:
    version = VERSION

    def __init__(self, data: NFLData, params: Optional[dict] = None, play_rate: Optional[dict] = None,
                 margin_weights: Optional[Dict[int, float]] = None):
        self.p = dict(P, **(params or {}))
        self.play_rate = dict(PLAY_RATE, **(play_rate or {}))
        self.margin_weights = margin_weights or {}
        self.data = data
        g = data.games
        g = g[g["home_score"].notna() & g["kickoff"].notna()]
        cols = ["game_id", "season", "week", "kickoff", "location"]
        home = g[cols + ["home_team", "away_team", "home_score", "away_score"]].set_axis(
            cols + ["team", "opp", "pts", "opp_pts"], axis=1).assign(h=0.5)
        away = g[cols + ["away_team", "home_team", "away_score", "home_score"]].set_axis(
            cols + ["team", "opp", "pts", "opp_pts"], axis=1).assign(h=-0.5)
        score = pd.concat([home, away], ignore_index=True)
        score.loc[score["location"] == "Neutral", "h"] = 0.0
        t = data.team.copy()
        t["epa"] = t["passing_epa"] + t["rushing_epa"]
        t["dropbacks"] = t["attempts"] + t["sacks_suffered"]
        t = t.drop(columns=["season", "week", "kickoff", "season_type", "opponent_team"])
        self.tg = score.merge(t, on=["game_id", "team"], how="inner").sort_values("kickoff").reset_index(drop=True)
        self.teams = sorted(self.tg["team"].unique())
        self.ix = {c: i for i, c in enumerate(self.teams)}
        self.tg["ti"], self.tg["oi"] = self.tg["team"].map(self.ix), self.tg["opp"].map(self.ix)
        pl = data.player.copy()
        pl["group"] = pl["position"].map(group_of)
        pl = pl[pl["kickoff"].notna()]
        snaps = data.snaps
        if len(snaps):
            s = snaps[snaps["player_id"].notna()][["player_id", "game_id", "offense_pct", "offense_snaps"]]
            pl = pl.merge(s.drop_duplicates(["player_id", "game_id"]), on=["player_id", "game_id"], how="outer",
                          indicator=True)
            only = pl["_merge"] == "right_only"
            if only.any():        # on the field but no box-score line: a real zero, not a missing game
                ref = snaps.drop_duplicates(["player_id", "game_id"]).set_index(["player_id", "game_id"])
                idx = pd.MultiIndex.from_frame(pl.loc[only, ["player_id", "game_id"]])
                got = ref.reindex(idx)
                pl.loc[only, "team"] = got["team"].values
                pl.loc[only, "season"] = got["season"].values
                pl.loc[only, "week"] = got["week"].values
                pl.loc[only, "group"] = [group_of(x) for x in got["position"].values]
                pl.loc[only, "player_display_name"] = got["player"].values
            pl = pl.drop(columns="_merge")
            pl["kickoff"] = pl["game_id"].map(data.games.set_index("game_id")["kickoff"])
        else:
            pl["offense_pct"], pl["offense_snaps"] = np.nan, np.nan
        num = ["attempts", "completions", "passing_yards", "passing_tds", "passing_interceptions", "sacks_suffered",
               "passing_epa", "carries", "rushing_yards", "rushing_tds", "receptions", "targets", "receiving_yards",
               "receiving_tds", "special_teams_tds", "def_tds", "fumble_recovery_tds"]
        pl[num] = pl[num].fillna(0.0)
        pl = pl[pl["group"].notna() & pl["kickoff"].notna()]
        tot = self.tg.set_index(["game_id", "team"])
        key = pd.MultiIndex.from_frame(pl[["game_id", "team"]])
        for c in ("targets", "carries", "attempts"):
            pl["team_" + c] = tot[c].reindex(key).values
        # Snap counts lag a day behind box scores. Estimate the missing ones from usage.
        est = np.where(pl["group"] == "QB", np.where(pl["attempts"] >= 10, 0.97, 0.1),
                       (pl["targets"] / pl["team_targets"].clip(lower=1) / pl["group"].map(TARGET_RATE)
                        ).clip(upper=0.9).where(pl["group"] != "RB",
                                                ((pl["targets"] + pl["carries"]) / 32.0).clip(upper=0.85)))
        pl["snap"] = pl["offense_pct"].fillna(pd.Series(est, index=pl.index)).fillna(0.0).astype(float)
        pl = pl[(pl["snap"] > 0) | (pl["targets"] > 0) | (pl["carries"] > 0) | (pl["attempts"] > 0)]
        self.pg = pl.sort_values("kickoff").reset_index(drop=True)
        self.pg["ts"] = self.pg["kickoff"].astype("int64")
        self.tg["ts"] = self.tg["kickoff"].astype("int64")
        self.by_player = {k: v for k, v in self.pg.groupby("player_id")}
        self.by_team = {k: v for k, v in self.tg.groupby("team")}
        self.by_opp = {k: v for k, v in self.tg.groupby("opp")}
        self.by_team_players = {k: v for k, v in self.pg.groupby("team")}
        self.allowed = self._allowed_table()
        self._rating_cache: Dict[Tuple, dict] = {}

    # -- as-of inputs ----------------------------------------------------------------------------
    def _allowed_table(self) -> Dict[Tuple[str, str], pd.DataFrame]:
        a = self.pg.merge(self.tg[["game_id", "team", "opp"]], on=["game_id", "team"])
        a = a.groupby(["opp", "group", "game_id", "ts", "season"], as_index=False)[
            ["targets", "receptions", "receiving_yards", "carries", "rushing_yards", "receiving_tds"]].sum()
        return {k: v.sort_values("ts") for k, v in a.groupby(["opp", "group"])}

    def _age(self, ts: np.ndarray, season: np.ndarray, now: int, cur: int) -> Tuple[np.ndarray, np.ndarray]:
        weeks = (now - ts) / (7 * 86400e9)
        # The offseason should not count as 30 weeks of ageing; the prior-season factor handles it.
        weeks = np.where(season < cur, np.maximum(weeks - 30.0 * (cur - season), 0.5), weeks)
        return weeks, np.where(season < cur, self.p["prior_season"] ** (cur - season), 1.0)

    def ratings(self, now: int, season: int) -> dict:
        key = (now, season)
        if key in self._rating_cache:
            return self._rating_cache[key]
        t = self.tg[(self.tg["ts"] < now) & (self.tg["season"] >= season - 2)]
        age, carry = self._age(t["ts"].values, t["season"].values, now, season)
        w = decay(age, self.p["half_life"]) * carry
        league = float(np.average(t["pts"], weights=w))
        epa = t["epa"].values - np.average(t["epa"], weights=w)
        y = self.p["points_weight"] * t["pts"].values + (1 - self.p["points_weight"]) * (league + epa)
        n = len(self.teams)
        X = np.zeros((len(t), 2 * n + 1))
        r = np.arange(len(t))
        X[r, t["ti"]], X[r, n + t["oi"]], X[:, 2 * n] = 1.0, -1.0, 1.0
        y = y - self.p["hfa"] * t["h"].values
        pen = np.r_[np.full(2 * n, self.p["shrink"]), 1e-6]
        b = ridge(X, y, w, pen, np.r_[np.zeros(2 * n), league])
        q = self.pg[(self.pg["ts"] < now) & (self.pg["group"] == "QB") & (self.pg["season"] >= season - 3)]
        q = q[(q["attempts"] + q["sacks_suffered"]) > 0]
        qa, qc = self._age(q["ts"].values, q["season"].values, now, season)
        db = (q["attempts"] + q["sacks_suffered"]).values
        qw = decay(qa, self.p["qb_half_life"]) * np.sqrt(qc)
        base = float(np.sum(qw * q["passing_epa"]) / np.sum(qw * db)) + self.p["qb_replacement"]
        ypa = float(np.sum(qw * q["passing_yards"]) / np.sum(qw * q["attempts"]))
        f = pd.DataFrame({"id": q["player_id"].values, "e": qw * q["passing_epa"].values, "d": qw * db,
                          "y": qw * q["passing_yards"].values, "a": qw * q["attempts"].values,
                          "i": qw * q["passing_interceptions"].values}).groupby("id").sum()
        k = self.p["qb_shrink"]
        rush = {"mean_att": float(np.average(t["attempts"], weights=w)), "mean_car": float(np.average(t["carries"], weights=w))}
        mix_w = pd.DataFrame({"team": q["team"].values, "id": q["player_id"].values,
                              "w": decay(qa, self.p["half_life"]) * qc * db})
        out = {"off": b[:n], "def": b[n:2 * n], "mean": float(b[-1]), "league": league, **rush,
               "qb": ((f["e"] + k * base) / (f["d"] + k)).to_dict(), "qb_base": base,
               "qb_ypa": ((f["y"] + k * ypa * 0.94) / (f["a"] + k)).to_dict(), "ypa": ypa, "ypa_base": ypa * 0.94,
               "qb_int": ((f["i"] + 300 * 0.0220) / (f["a"] + 300)).to_dict(),
               "qb_n": f["d"].to_dict(), "mix": {k2: v for k2, v in mix_w.groupby("team")}}
        self._rating_cache[key] = out
        return out

    def _qb_mix(self, R: dict, team: str, table: str, base: float) -> float:
        m = R["mix"].get(team)
        if m is None or m["w"].sum() <= 0:
            return base
        return float(np.average(m["id"].map(R[table]).fillna(base), weights=m["w"]))

    def _smooth(self, frame: Optional[pd.DataFrame], col: str, now: int, season: int, prior: float, k: float,
                half_life: float) -> float:
        if frame is None:
            return prior
        f = frame[(frame["ts"] < now) & (frame["season"] >= season - 1)]
        if f.empty:
            return prior
        age, carry = self._age(f["ts"].values, f["season"].values, now, season)
        w = decay(age, half_life) * carry
        return float((np.sum(w * f[col].values) + k * prior) / (w.sum() + k))

    def injury_status(self, season: int, week: int, team: str) -> Dict[str, dict]:
        inj = self.data.injuries
        if not len(inj):
            return {}
        rows = inj[(inj["season"] == season) & (inj["week"] == week) & (inj["team"] == team)]
        out = {}
        for r in rows.itertuples():
            status = r.report_status if isinstance(r.report_status, str) and r.report_status != "Note" else ""
            practice = str(r.practice_status or "")
            p = "Full" if practice.startswith("Full") else "Limited" if practice.startswith("Limited") else \
                "DNP" if practice.startswith("Did Not") else ""
            injury = r.report_primary_injury if isinstance(r.report_primary_injury, str) else \
                r.practice_primary_injury if isinstance(r.practice_primary_injury, str) else ""
            out[r.gsis_id] = {"status": status, "practice": p, "injury": injury, "rest": "rest" in injury.lower()}
        final = any(v["status"] for v in out.values())       # teams post game statuses together, late in the week
        for v in out.values():
            v["final"] = final
        return out

    def starter(self, team: str, pid: str, name: str, now: int, season: int, week: int,
                overrides: Dict[str, str]) -> Tuple[str, str, str]:
        """Projected quarterback: the listed starter unless he is ruled out, then the next one who has played."""
        report = self.injury_status(season, week, team)

        def gone(q: str) -> bool:
            if overrides.get(q):
                return overrides[q] == "out"
            return report.get(q, {}).get("status") in ("Out", "Doubtful")

        if pid and not gone(pid):
            return pid, name, ""
        f = self.by_team_players.get(team)
        roster = self._roster(season, week, team)
        if f is not None:
            f = f[(f["ts"] < now) & (f["season"] >= season - 1) & (f["group"] == "QB") & (f["attempts"] >= 5)]
            for q, n in reversed(list(dict(zip(f["player_id"], f["player_display_name"])).items())):
                if q != pid and not gone(q) and (roster is None or roster.get(q) == "ACT"):
                    return q, n, "{} is out, so {} is projected to start".format(name, n) if name else ""
        return "", "Backup quarterback", "{} is out and no backup has played: using a replacement-level quarterback".format(name or "The starter")

    def rate_for(self, status: str, practice: str) -> float:
        for key in ("{}|{}".format(status, practice), status):
            if key in self.play_rate:
                return self.play_rate[key]
        return self.play_rate[""]

    # -- one offense -----------------------------------------------------------------------------
    def _side(self, team: str, opp: str, mu: float, opp_mu: float, qb_id: str, qb_name: str, now: int, season: int,
              week: int, R: dict, overrides: Dict[str, str]) -> TeamSide:
        p = self.p
        mine, theirs = self.by_team.get(team), self.by_opp.get(team)
        faced = self.by_opp.get(opp)
        pm, total = mu - opp_mu, mu + opp_mu
        la, lc = R["mean_att"], R["mean_car"]
        own_a, opp_a = (self._smooth(f, "attempts", now, season, la, 3.0, 6.0) for f in (mine, faced))
        own_c, opp_c = (self._smooth(f, "carries", now, season, lc, 3.0, 6.0) for f in (mine, faced))
        side = TeamSide(team, opp, mu,
                        attempts=la + 0.93 * (own_a - la) + 0.48 * (opp_a - la) + 0.08 * pm + 0.129 * (total - 45.0),
                        carries=lc + 0.756 * (own_c - lc) + 0.494 * (opp_c - lc) + 0.047 * pm - 0.055 * (total - 45.0),
                        qb_id=qb_id, qb_name=qb_name)
        injuries = self.injury_status(season, week, team)
        hist = self.by_team_players.get(team)
        recent = hist[(hist["ts"] < now) & (hist["season"] == season)] if hist is not None else None
        games = np.sort(self.by_team[team][(self.by_team[team]["ts"] < now) &
                                           (self.by_team[team]["season"] == season)]["ts"].unique())
        ids = set(recent["player_id"]) if recent is not None else set()
        roster_now = self._roster(season, week, team)
        if roster_now is not None:
            ids = {i for i in ids if roster_now.get(i, "ACT") in ("ACT", "INA")} | {
                i for i, st in roster_now.items() if st == "ACT" and i in self.by_player}
        elif len(games) < 3 and hist is not None:
            ids |= set(hist[(hist["ts"] < now) & (hist["season"] == season - 1)]["player_id"])
        if qb_id:
            ids.add(qb_id)
        rows = []
        for pid in ids:
            row = self._player(pid, team, opp, now, season, games, injuries.get(pid), R, overrides, qb_id)
            if row:
                rows.append(row)
        qbs = [r for r in rows if r["group"] == "QB"]
        if qb_id and not any(r["id"] == qb_id for r in qbs):
            rows.append(dict(id=qb_id, name=qb_name, group="QB", snap=0.97, trate=0.002, crate=CARRY_RATE["QB"], n_t=0.0,
                             n_c=0.0, catch=0.6, n_cr=0.0, ypr=7.0, n_y=0.0, ypc=4.0, n_yc=0.0, rtd=0.05, ctd=0.04, play=1.0,
                             status="", games=0, recent_games=0))
        # Team's usual snaps per position group, so an absence is absorbed by the same group first.
        side.notes["group_total"] = self._group_totals(team, now, season)
        side.players = sorted((r for r in rows if r["group"] != "QB" or r["id"] == qb_id), key=lambda r: (-r["snap"], r["id"]))
        ypa_mine = R["qb_ypa"].get(qb_id, R["ypa_base"])
        side.notes["qb_ypa"], side.notes["qb_ypa_mix"] = ypa_mine, self._qb_mix(R, team, "qb_ypa", R["ypa_base"])
        side.notes["qb_factor"] = (ypa_mine / max(side.notes["qb_ypa_mix"], 4.0)) ** 0.6
        side.notes["qb_dropbacks"] = float(R["qb_n"].get(qb_id, 0.0))
        side.notes["int_rate"] = R["qb_int"].get(qb_id, 0.0255)
        tds = self.by_team.get(team)
        side.notes["pass_td_share"] = self._td_share(tds, now, season)
        side.notes["injuries"] = injuries
        side.notes["own_attempts"], side.notes["opp_attempts_faced"] = own_a, opp_a
        return side

    def _td_share(self, f: Optional[pd.DataFrame], now: int, season: int) -> float:
        pt = self._smooth(f, "passing_tds", now, season, 1.437, 6.0, 12.0)
        rt = self._smooth(f, "rushing_tds", now, season, 0.910, 6.0, 12.0)
        return pt / (pt + rt)

    def _group_totals(self, team: str, now: int, season: int) -> Dict[str, float]:
        base = {"WR": 2.62, "TE": 1.28, "RB": 1.08}
        f = self.by_team_players.get(team)
        if f is None:
            return base
        f = f[(f["ts"] < now) & (f["season"] == season)]
        out = {}
        for grp, prior in base.items():
            s = f[f["group"] == grp].groupby("ts")["snap"].sum()
            s = s[s > 0.3].tail(6)
            w = decay(np.arange(len(s))[::-1].astype(float), 3.0)
            out[grp] = float((np.sum(w * s.values) + 1.5 * prior) / (w.sum() + 1.5))
        return out

    def _roster(self, season: int, week: int, team: str) -> Optional[Dict[str, str]]:
        r = self.data.roster
        if not len(r):
            return None
        if not hasattr(self, "_roster_index"):
            self._roster_index = {k: dict(zip(v["gsis_id"], v["status"])) for k, v in
                                  r.dropna(subset=["gsis_id"]).groupby(["season", "week", "team"])}
            self._roster_weeks = r.groupby("season")["week"].max().to_dict()
        wk = min(week, int(self._roster_weeks.get(season, 0)))
        return self._roster_index.get((season, wk, team))

    def _player(self, pid: str, team: str, opp: str, now: int, season: int, games: np.ndarray, injury: Optional[dict],
                R: dict, overrides: Dict[str, str], qb_id: str) -> Optional[dict]:
        f = self.by_player.get(pid)
        if f is None:
            return None
        full = f[f["ts"] < now]
        f = full[full["season"] >= season - 1]
        if f.empty:
            return None
        grp = f["group"].iloc[-1]
        cur = f[f["season"] == season]
        use = cur if len(cur) else f
        if not len(cur) and len(games) >= 4 and pid != qb_id:
            return None                                   # has not played in the first month: no role to project
        k = np.arange(len(use))[::-1].astype(float)
        sw = decay(k, self.p["snap_half_life"])
        snap = float(np.sum(sw * use["snap"]) / sw.sum()) * (1.0 if len(cur) else 0.85)
        # Chance to take part
        status, practice = "", ""
        if injury:
            status, practice = injury["status"], injury["practice"]
        play = self.rate_for(status, practice)
        missed = int(np.sum(games[-3:] > use["ts"].iloc[-1])) if len(games) and len(cur) else 0
        if injury and not status:
            if injury["final"]:                            # on this week's report but given no game status: cleared
                play = self.play_rate["cleared"] if missed < 2 else 0.85
            else:                                          # game statuses are not out yet
                play = {"DNP": 0.60, "Limited": 0.85}.get(practice, 0.94)
                if injury["rest"]:
                    play = self.play_rate["cleared"]
        elif not status and missed and pid != qb_id:
            # Sat recently with no injury tag: usually a depth player.
            play = {1: 0.80, 2: 0.55, 3: 0.30}[missed]
        if pid == qb_id and status not in ("Out", "Doubtful"):
            play = max(play, 0.97)
        choice = overrides.get(pid)
        if choice == "out":
            play = 0.0
        elif choice == "active":
            play = 1.0
        if play < 0.15:
            play = 0.0                                    # treated as out: too unlikely to forecast
        # Usage per snap, recent games first, shrunk to the position average
        w6, carry = self._age(f["ts"].values, f["season"].values, now, season)
        uw = decay(w6, self.p["usage_half_life"]) * carry
        tt, tc = f["team_targets"].fillna(31.0).values, f["team_carries"].fillna(27.0).values
        ts, cs = np.sum(uw * f["snap"].values * tt), np.sum(uw * f["snap"].values * tc)
        (ta, tb, kt), (ca_, cb, kc) = TARGET_PRIOR[grp], CARRY_PRIOR[grp]
        trate = (np.sum(uw * f["targets"]) + kt * (ta + tb * snap)) / (ts + kt)
        crate = (np.sum(uw * f["carries"]) + kc * (ca_ + cb * snap)) / (cs + kc)
        if grp == "QB":
            # How much a quarterback runs is a lasting habit, so read every season on file, not just recent weeks.
            hw = decay((now - full["ts"].values) / (7 * 86400e9), 60.0)
            seen = float(np.sum(hw * full["snap"].values * full["team_carries"].fillna(27.0).values))
            crate = (float(np.sum(hw * full["carries"])) + 25.0 * 0.11) / (seen + 25.0)
        ew = decay(w6, self.p["eff_half_life"]) * np.sqrt(carry)
        tg, rc = np.sum(ew * f["targets"]), np.sum(ew * f["receptions"])
        ca = np.sum(ew * f["carries"])
        catch = (rc + 45.0 * CATCH[grp]) / (tg + 45.0)
        ypr = (np.sum(ew * f["receiving_yards"]) + 35.0 * YPR[grp]) / (rc + 35.0)
        ypc = (np.sum(ew * f["rushing_yards"]) + 90.0 * YPC[grp]) / (ca + 90.0)
        rtd = (np.sum(ew * f["receiving_tds"]) + 70.0 * REC_TD[grp]) / (rc + 70.0)
        ctd = (np.sum(ew * f["rushing_tds"]) + 90.0 * RUSH_TD[grp]) / (ca + 90.0)
        # Opponent: yards allowed per target / per carry to this position, shrunk toward average
        al = self.allowed.get((opp, grp))
        fac_rec = fac_run = 1.0
        if al is not None:
            a = al[(al["ts"] < now) & (al["season"] >= season - 1)]
            if len(a):
                aw, ac = self._age(a["ts"].values, a["season"].values, now, season)
                w = decay(aw, 10.0) * ac
                lg = CATCH[grp] * YPR[grp]
                fac_rec = ((np.sum(w * a["receiving_yards"]) + 140.0 * lg) / (np.sum(w * a["targets"]) + 140.0)) / lg
                fac_run = ((np.sum(w * a["rushing_yards"]) + 260.0 * YPC[grp]) / (np.sum(w * a["carries"]) + 260.0)) / YPC[grp]
        label = ""
        if injury and (status or injury["practice"] in ("DNP", "Limited")):
            bits = [b for b in (status or "No game status", injury["injury"]) if b]
            label = bits[0] + (" ({})".format(bits[1]) if len(bits) > 1 else "")
            if practice:
                label += ", practice: {}".format({"DNP": "did not practice", "Limited": "limited", "Full": "full"}[practice])
        if choice:
            label = "Set to {} by you".format(choice)
        return dict(id=pid, name=f["player_display_name"].iloc[-1], group=grp, snap=snap, trate=float(trate),
                    crate=float(crate), n_t=float(np.sum(uw * f["targets"])), n_c=float(np.sum(uw * f["carries"])),
                    catch=float(catch), n_cr=float(tg), ypr=float(ypr), n_y=float(rc), ypc=float(ypc), n_yc=float(ca),
                    rtd=float(rtd), ctd=float(ctd), fac_rec=float(fac_rec), fac_run=float(fac_run), play=float(play),
                    status=label, games=int(len(cur)), recent_games=int(len(use)), missed=missed)

    # -- public ----------------------------------------------------------------------------------
    def context(self, game: dict, overrides: Optional[Dict[str, str]] = None, weather: Optional[dict] = None) -> Context:
        """Projections for one game using only games that kicked off before it.

        Ages are counted back from kickoff, never from the clock, so the same data always gives the same numbers.
        game needs: season, week, home_team, away_team, kickoff, neutral, home_qb_id/name, away_qb_id/name,
        home_rest, away_rest, roof.
        """
        ts, season, week = int(pd.Timestamp(game["kickoff"]).value), int(game["season"]), int(game["week"])
        R = self.ratings(ts, season)
        n = len(self.teams)
        h, a = self.ix[game["home_team"]], self.ix[game["away_team"]]
        hfa = 0.0 if game.get("neutral") else self.p["hfa"] / 2
        mh = R["mean"] + R["off"][h] - R["def"][a] + hfa
        ma = R["mean"] + R["off"][a] - R["def"][h] - hfa
        qb = {}
        for side, team in (("home", game["home_team"]), ("away", game["away_team"])):
            pid, name = game.get(side + "_qb_id"), game.get(side + "_qb_name")
            pid, name, swap = self.starter(team, pid if isinstance(pid, str) else "", name if isinstance(name, str) else "",
                                           ts, season, week, overrides or {})
            mine, mix = R["qb"].get(pid, R["qb_base"]), self._qb_mix(R, team, "qb", R["qb_base"])
            qb[side] = dict(id=pid, name=name, value=mine, mix=mix, points=self.p["qb_weight"] * 35.0 * (mine - mix),
                            dropbacks=float(R["qb_n"].get(pid, 0.0)), swap=swap)
        mh, ma = mh + qb["home"]["points"], ma + qb["away"]["points"]
        rest = np.clip((game.get("home_rest") or 7) - (game.get("away_rest") or 7), -7, 7)
        margin = mh - ma + self.p["rest"] * float(rest)
        total = 2 * R["mean"] + self.p["total_shrink"] * (mh + ma - 2 * R["mean"])
        wx = 0.0
        roof = str(game.get("roof") or "")
        if roof in ("dome", "closed"):
            wx = self.p["dome"]
        elif weather and weather.get("wind") is not None:
            wx = self.p["wind"] * max(0.0, float(weather["wind"]) - 8.0)
        total += wx
        mu_h, mu_a = max((total + margin) / 2, 6.0), max((total - margin) / 2, 6.0)
        ov = overrides or {}
        home = self._side(game["home_team"], game["away_team"], mu_h, mu_a, qb["home"]["id"], qb["home"]["name"], ts, season, week, R, ov)
        away = self._side(game["away_team"], game["home_team"], mu_a, mu_h, qb["away"]["id"], qb["away"]["name"], ts, season, week, R, ov)
        notes = dict(qb=qb, rest=float(rest), weather_points=wx, league_points=R["mean"], hfa=2 * hfa,
                     off={"home": float(R["off"][h]), "away": float(R["off"][a])},
                     dfn={"home": float(R["def"][h]), "away": float(R["def"][a])},
                     rank_off=_ranks(R["off"], self.teams), rank_def=_ranks(R["def"], self.teams))
        return Context(dict(game), home, away, mu_h - mu_a, mu_h + mu_a, notes)

    def simulate(self, ctx: Context, draws: int, sims: int, seed: int,
                 force: Optional[Dict[str, bool]] = None) -> Sim:
        """Play the game draws x sims times. `force` pins named players active (True) or out (False)."""
        rng = np.random.default_rng(seed)
        p, N = self.p, draws * sims
        dm, dt_ = rng.normal(0, p["margin_sd"], draws), rng.normal(0, p["total_sd"], draws)
        mu_h = np.maximum(ctx.home.mu + (dt_ + dm) / 2, 4.0)
        mu_a = np.maximum(ctx.away.mu + (dt_ - dm) / 2, 4.0)
        rep = lambda x: np.repeat(x, sims)
        home, td_h = self._score(rng, rep(mu_h))
        away, td_a = self._score(rng, rep(mu_a))
        self._overtime(rng, home, away, td_h, td_a)
        idx = self._key_numbers(rng, home - away, draws, sims)
        home, away, td_h, td_a = home[idx], away[idx], td_h[idx], td_a[idx]
        players: Dict[str, Dict[str, np.ndarray]] = {}
        info: Dict[str, PlayerInfo] = {}
        on_field: Dict[str, np.ndarray] = {}
        for side, pts, opp, td, mu, omu in ((ctx.home, home, away, td_h, ctx.home.mu, ctx.away.mu),
                                            (ctx.away, away, home, td_a, ctx.away.mu, ctx.home.mu)):
            got, meta, took_part = self._offense(rng, side, pts.astype(float), opp.astype(float), td, mu, omu, draws, sims, force or {})
            players.update(got)
            info.update(meta)
            on_field.update(took_part)
        shape = (draws, sims)
        players = {k: {s: v.reshape(shape).astype(np.int16) for s, v in d.items()} for k, d in players.items()}   # whole numbers under 1,000
        return Sim("NFL", home.reshape(shape), away.reshape(shape), players, info, on_field,
                   {"home_code": ctx.home.code, "away_code": ctx.away.code, "seed": seed, "version": VERSION})

    def _score(self, rng, mu):
        n = self.p["chances"]
        xtd = np.clip(2.433 + 0.135 * (mu - 22.0), 0.35, 6.5)
        xfg = np.clip((mu - 0.12 - 6.95 * xtd) / 3.0, 0.5, 2.6)
        # If field goals hit a limit, let touchdowns carry the rest so the average score is right.
        xtd = np.clip((mu - 0.12 - 3.0 * xfg) / 6.95, 0.2, 7.0)
        ptd, pfg = xtd / n, np.minimum(xfg / n, 0.95 - xtd / n)
        td = rng.binomial(n, ptd)
        fg = rng.binomial(n - td, np.clip(pfg / (1 - ptd), 0, 1))
        extra = rng.multinomial(1, [0.065, 0.885, 0.05], size=(len(mu), 8)).argmax(axis=2)      # 6, 7 or 8 points
        mask = np.arange(8)[None, :] < np.minimum(td, 8)[:, None]
        pts = 6 * td + (extra * mask).sum(axis=1) + 3 * fg + 2 * (rng.random(len(mu)) < 0.03)
        return pts.astype(np.int32), td.astype(np.int32)

    @staticmethod
    def _overtime(rng, home, away, td_h, td_a):
        level = np.flatnonzero(home == away)
        if not len(level):
            return
        # Winning margins in overtime games since 2017: 3 (58%), 6 (30%), 7 (3%), 1 (3%); 6% stay level.
        pick = rng.choice([3, 6, 7, 0], size=len(level), p=[0.60, 0.30, 0.04, 0.06])
        both = 3 * (rng.random(len(level)) < 0.2)
        win_home = rng.random(len(level)) < 0.52
        home[level] += both + np.where(win_home, pick, 0)
        away[level] += both + np.where(win_home, 0, pick)
        td_h[level] += (win_home & (pick >= 6)).astype(np.int32)
        td_a[level] += (~win_home & (pick >= 6)).astype(np.int32)

    def _key_numbers(self, rng, margin, draws, sims):
        """Resample within each draw so margins of 3, 7 and so on appear as often as they do in real games."""
        n = len(margin)
        if not self.margin_weights:
            return np.arange(n)
        table = np.ones(80)
        for k, v in self.margin_weights.items():
            table[int(k)] = v
        w = table[np.minimum(np.abs(margin), 79)].reshape(draws, sims)
        c = np.cumsum(w, axis=1)
        c /= c[:, -1:]
        u = (np.arange(sims)[None, :] + rng.random((draws, 1))) / sims
        out = np.empty((draws, sims), dtype=np.int64)
        for i in range(draws):
            out[i] = np.searchsorted(c[i], u[i]) + i * sims
        # Systematic resampling leaves equal outcomes next to each other; shuffle so later draws stay independent.
        return rng.permuted(out, axis=1).ravel()

    def _offense(self, rng, side: TeamSide, pts, opp, td, mu, omu, draws, sims, force):
        p, N = self.p, draws * sims
        rep = lambda x: np.repeat(x, sims, axis=0)
        dm, dt_ = (pts - opp) - (mu - omu), (pts + opp) - (mu + omu)
        ds = pts - mu
        # Plays. Pass and run volume errors are negatively correlated (-0.28 in 2022-2025 games).
        e1 = rng.normal(size=N)
        e2 = -0.28 * e1 + np.sqrt(1 - 0.28 ** 2) * rng.normal(size=N)
        base_a = rep(side.attempts + rng.normal(0, 1.6, draws))
        base_c = rep(side.carries + rng.normal(0, 1.4, draws))
        att = np.clip(np.rint(base_a - 0.159 * dm + 0.085 * dt_ + 7.0 * e1), 10, 68).astype(np.int64)
        car = np.clip(np.rint(base_c + 0.288 * dm + 0.017 * dt_ + 6.0 * e2), 6, 60).astype(np.int64)
        pl = [r for r in side.players if r["play"] > 0 or force.get(r["id"])]
        pl.sort(key=lambda r: (-r["snap"] * (r["trate"] + r["crate"]), r["id"]))
        K = len(pl)
        if not K:
            return {}, {}, {}
        play = np.array([1.0 if force.get(r["id"]) else 0.0 if force.get(r["id"]) is False else r["play"] for r in pl])
        active = rng.random((draws, K)) < play
        for j, r in enumerate(pl):
            if r["id"] == side.qb_id:
                active[:, j] = True
        grp = np.array([r["group"] for r in pl])
        # Snaps: noise on each role, then the position group is filled back to its usual total.
        snap = np.array([r["snap"] for r in pl])
        z = rng.normal(size=(draws, K))
        s = np.clip(snap, 0.01, 0.985)
        s = 1 / (1 + np.exp(-(np.log(s / (1 - s)) + p["role_noise"] * z))) * active
        for g_, cap in CAP.items():
            cols = np.flatnonzero(grp == g_)
            if len(cols):
                # When someone is out his snaps are shared out in full. When everyone is healthy the regulars keep
                # most of their usual work, so only part of the overlap is taken back (measured on 2023-2025).
                want = side.notes["group_total"][g_]
                have = s[:, cols].sum(axis=1)
                want = np.where(have > want, have - p["crowd"] * (have - want), want)
                live = np.maximum(s[:, cols], 1e-6 * active[:, cols])
                s[:, cols] = np.where(active[:, cols], fit_total(np.maximum(live, 1e-9), want, cap), 0.0)
        qbs = np.flatnonzero(grp == "QB")
        s[:, qbs] = 0.97 * active[:, qbs]
        gam = lambda shape, scale: rng.gamma(np.maximum(shape, 0.05), 1.0, size=(draws, K)) * scale
        nt = np.array([r["n_t"] for r in pl]) + 14.0
        nc = np.array([r["n_c"] for r in pl]) + 14.0
        tr = gam(nt, 1.0 / nt) * np.array([r["trate"] for r in pl])
        cr = gam(nc, 1.0 / nc) * np.array([r["crate"] for r in pl])
        tr = tr * (1.0 - p["new_role"] * np.clip(s - snap, 0.0, 0.6))      # fill-ins draw fewer targets per snap
        ws, wc = (s * tr) ** p["lead_power"], (s * cr) ** p["carry_power"]
        ws /= np.maximum(ws.sum(axis=1, keepdims=True), 1e-9)
        wc /= np.maximum(wc.sum(axis=1, keepdims=True), 1e-9)
        # Who gets the ball, with game-to-game variation beyond pure chance. A few players leave early.
        exits = np.where(rng.random((N, K)) < 0.035, rng.random((N, K)) * 0.8, 1.0)
        def split(total, w, conc):
            g_ = rng.gamma(np.maximum(rep(w) * conc, 1e-4)) * exits
            g_ = np.where(rep(w) > 0, g_, 0.0) + 1e-12
            return multinomial_rows(rng, total, g_ / g_.sum(axis=1, keepdims=True))
        thrown = rng.binomial(att, 0.957)
        tgt = split(thrown, ws, p["share_conc"])
        rush = split(car, wc, p["carry_conc"])
        # Efficiency: player skill x opponent x quarterback x how well the offense scored in this simulation.
        catch = np.array([r["catch"] for r in pl])
        ncr = np.array([r["n_cr"] for r in pl]) + 45.0
        catch_d = np.clip(rng.beta(catch * ncr, (1 - catch) * ncr, size=(draws, K)), 0.2, 0.96)
        ypr = np.array([r["ypr"] for r in pl])
        ypr_d = ypr * np.clip(1 + rng.normal(size=(draws, K)) * 0.80 / np.sqrt(np.array([r["n_y"] for r in pl]) + 35.0), 0.6, 1.5)
        fac = np.array([r.get("fac_rec", 1.0) for r in pl]) ** 0.7 * side.notes["qb_factor"]
        implied = float(np.sum(ws.mean(axis=0) * catch * ypr * fac)) * 0.957
        expect = np.exp(1.922 + 0.0234 * (mu - 22.0))
        level = (expect / max(implied, 3.5)) ** 0.5
        surprise = np.exp(0.0142 * ds - 0.004 * (att - 33.0))
        surprise /= surprise.mean()
        cmul = np.clip((level * surprise) ** 0.35, 0.6, 1.4)
        ymul = (level * surprise) ** 0.65
        pc = np.clip(rep(catch_d * fac ** 0.35) * cmul[:, None], 0.05, 0.97)
        rec = rng.binomial(tgt, pc)
        shape = np.array([YPR_SHAPE[g_] for g_ in grp])
        mean = rep(ypr_d * fac ** 0.65) * ymul[:, None]
        yds = np.where(rec > 0, rng.gamma(np.maximum(rec, 1) * shape) * mean / shape, 0.0)
        yds = np.rint(yds)
        ypc = np.array([r["ypc"] for r in pl]) * np.array([r.get("fac_run", 1.0) for r in pl]) ** 0.7
        ypc_d = ypc + rng.normal(size=(draws, K)) * 3.2 / np.sqrt(np.array([r["n_yc"] for r in pl]) + 90.0) * 2.0
        shock = 0.0268 * ds + rng.normal(0, 0.45, N)
        n_ = np.maximum(rush, 1)
        skew = 4.0 / np.sqrt(n_)
        k_ = 4.0 / skew ** 2
        zed = (rng.gamma(k_) - k_) / np.sqrt(k_)
        ryd = np.where(rush > 0, np.rint(rush * (rep(ypc_d) + shock[:, None]) + np.sqrt(n_) * 5.8 * zed), 0.0)
        ryd = np.maximum(ryd, -12.0)
        # Touchdowns: share the simulated team touchdowns among passes, runs and returns.
        share = side.notes["pass_td_share"]
        score_kind = multinomial_rows(rng, td.astype(np.int64), np.tile([0.945 * share, 0.945 * (1 - share), 0.055], (N, 1)))
        def give(count, weights):
            tot = weights.sum(axis=1, keepdims=True)
            ok = tot[:, 0] > 0
            probs = np.where(ok[:, None], weights / np.maximum(tot, 1e-12), 1.0 / K)
            return multinomial_rows(rng, np.where(ok, count, 0), probs)
        rec_td = give(score_kind[:, 0], rec * np.array([r["rtd"] for r in pl]))
        run_td = give(score_kind[:, 1], rush * np.array([r["ctd"] for r in pl]))
        out, info, on_field = {}, {}, {}
        for j, r in enumerate(pl):
            pid = r["id"]
            row = {"receptions": rec[:, j], "receiving_yards": yds[:, j], "rush_attempts": rush[:, j],
                   "rushing_yards": ryd[:, j], "scrimmage_yards": yds[:, j] + ryd[:, j],
                   "touchdowns": rec_td[:, j] + run_td[:, j]}
            feats = {"snap_share": float(s[:, j][active[:, j]].mean()) if active[:, j].any() else 0.0,
                     "target_share": float(ws[:, j][active[:, j]].mean()) if active[:, j].any() else 0.0,
                     "carry_share": float(wc[:, j][active[:, j]].mean()) if active[:, j].any() else 0.0,
                     "catch_rate": r["catch"], "yards_per_catch": r["ypr"], "yards_per_carry": r["ypc"],
                     "opp_rec_factor": r.get("fac_rec", 1.0), "opp_run_factor": r.get("fac_run", 1.0),
                     "games_this_season": r["games"], "targets_seen": r["n_t"], "carries_seen": r["n_c"]}
            if r["id"] == side.qb_id:
                left = exits[:, j]
                share_q = np.where(left < 1, left, 1.0)
                q_att = np.rint(att * share_q * p["qb_volume"]).astype(np.int64)
                row = {"pass_attempts": q_att, "completions": np.minimum(np.rint(rec.sum(axis=1) * share_q * (p["qb_volume"] + 0.012)), q_att),
                       "passing_yards": np.rint(yds.sum(axis=1) * share_q),
                       "passing_tds": np.minimum(rng.binomial(score_kind[:, 0], share_q), score_kind[:, 0]),
                       "interceptions": rng.binomial(q_att, np.clip(side.notes["int_rate"] * np.exp(-0.022 * (dm + (mu - omu))), 0.004, 0.09)),
                       "rush_attempts": rush[:, j], "rushing_yards": ryd[:, j], "touchdowns": run_td[:, j],
                       "scrimmage_yards": ryd[:, j] + yds[:, j]}
                feats.update(yards_per_attempt=side.notes["qb_ypa"], dropbacks_seen=side.notes["qb_dropbacks"])
            feats["team_attempts"], feats["team_carries"] = float(att.mean()), float(car.mean())
            feats["est_routes"] = feats["snap_share"] * ROUTES[r["group"]] * float(att.mean()) * 1.075
            if not active[:, j].any():
                continue
            out[pid] = row
            on_field[pid] = active[:, j]
            info[pid] = PlayerInfo(pid, r["name"], side.code, r["group"], float(play[j]), r["status"], feats)
        return out, info, on_field


def _ranks(values: np.ndarray, teams: List[str]) -> Dict[str, int]:
    order = np.argsort(-values)
    return {teams[i]: int(k + 1) for k, i in enumerate(order)}

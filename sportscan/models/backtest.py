"""Walk-forward tests. Every forecast uses only rows that kicked off before the game it predicts.

Tuning seasons set the model constants and the calibration correction. The test season is scored once
with those frozen, and its errors feed the probability range the app shows.
"""
from __future__ import annotations

import datetime as dt
import math
from typing import Dict, Iterable, List, Optional, Tuple

import numpy as np
import pandas as pd

from ..contracts import Prop
from .common import Calibration, family

# Lines scored for each stat. They span the range venues actually list.
NFL_LINES = {
    "receiving_yards": [15, 25, 40, 50, 60, 75, 100], "receptions": [2, 3, 4, 5, 6, 8],
    "rushing_yards": [10, 25, 40, 50, 60, 75, 100], "passing_yards": [175, 200, 225, 250, 275, 300],
    "passing_tds": [1, 2, 3], "touchdowns": [1, 2], "pass_attempts": [28, 32, 36, 40], "completions": [17, 20, 23, 26],
    "rush_attempts": [6, 10, 13, 16, 20], "interceptions": [1, 2], "scrimmage_yards": [25, 50, 75, 100],
}
NBA_LINES = {
    "points": [8, 10, 12, 15, 18, 20, 25, 30], "rebounds": [3, 4, 5, 6, 8, 10, 12], "assists": [2, 3, 4, 5, 6, 8, 10],
    "threes": [1, 2, 3, 4, 5], "pra": [10, 15, 20, 25, 30, 35, 40], "double_double": [1], "triple_double": [1],
}
NFL_TEAM = {"margin": [-13, -9, -6, -2, 1, 4, 7, 10, 14], "total": [34, 38, 41, 44, 47, 51, 55],
            "team_total": [14, 17, 21, 24, 28, 31]}
NBA_TEAM = {"margin": [-12, -8, -5, -2, 3, 6, 9, 13], "total": [205, 212, 218, 224, 230, 236, 243],
            "team_total": [100, 105, 110, 115, 120, 125]}


def score_sim(sim, league: str, game_id: str, home_pts: float, away_pts: float, actual: Dict[str, Dict[str, float]],
              lines: dict, team_lines: dict, codes: Tuple[str, str]) -> List[tuple]:
    """(family, game, subject, line, probability, outcome) for every line this game can grade."""
    rows = []

    def add(prop: Prop, value: float):
        mask = sim.mask(prop)
        if mask.sum() < 4:
            return
        p = float(sim.hits(prop)[mask].mean())
        rows.append((family(league, prop), game_id, prop.subject, prop.threshold, p, float(value >= prop.threshold)))

    margin = home_pts - away_pts
    if margin != 0:
        wins, ties = float((sim.margin > 0).mean()), float((sim.margin == 0).mean())
        rows.append((league + ":winner", game_id, "", 1, wins / max(1 - ties, 1e-9), float(margin > 0)))
    for k in team_lines["margin"]:
        add(Prop(league, game_id, "margin", k), margin)
    for k in team_lines["total"]:
        add(Prop(league, game_id, "total", k), home_pts + away_pts)
    for code, pts in zip(codes, (home_pts, away_pts)):
        for k in team_lines["team_total"]:
            add(Prop(league, game_id, "team_total", k, code), pts)
    for pid, stats in sim.players.items():
        real = actual.get(pid)
        if real is None:                      # did not play: the contract would have been void
            continue
        for stat in stats:
            if stat in lines and stat in real:
                for k in lines[stat]:
                    add(Prop(league, game_id, "player", k, pid, stat), real[stat])
    return rows


ROW_COLS = ["family", "game_id", "subject", "line", "p", "y"]


# -- scoring ------------------------------------------------------------------------------------
PRIOR_SLOPE_SD, PRIOR_SHIFT_SD = 0.08, 0.10       # how far a correction is expected to sit from "none needed"


def fit_correction(p: np.ndarray, y: np.ndarray, game: np.ndarray, w: Optional[np.ndarray] = None) -> Tuple[float, float]:
    """Slope and shift that best line up past forecasts with results, moved only as far as the evidence supports.

    Lines from one game win or lose together, so evidence is counted by game. A handful of games barely moves
    the correction away from "none"; several hundred can.
    """
    w = np.ones(len(p)) if w is None else w
    x = np.log(np.clip(p, 1e-4, 1 - 1e-4) / (1 - np.clip(p, 1e-4, 1 - 1e-4)))
    X = np.column_stack([np.ones(len(x)), x])
    b = np.array([0.0, 1.0])
    H = np.eye(2)
    for _ in range(50):
        q = 1 / (1 + np.exp(-(b[0] + b[1] * x)))
        v = w * q * (1 - q)
        H = np.array([[v.sum(), (v * x).sum()], [(v * x).sum(), (v * x * x).sum()]]) + 1e-6 * np.eye(2)
        step = np.linalg.solve(H, np.array([np.sum(w * (y - q)), np.sum(w * (y - q) * x)]))
        b = b + np.clip(step, -0.5, 0.5)
        if np.abs(step).max() < 1e-8:
            break
    q = 1 / (1 + np.exp(-(b[0] + b[1] * x)))
    by_game = pd.DataFrame(X * (w * (y - q))[:, None]).groupby(game).sum().values
    inv = np.linalg.inv(H)
    noise = inv @ np.einsum("ij,ik->jk", by_game, by_game) @ inv
    if np.trace(noise @ H) < 2:                        # a few games can look steadier than separate lines would; never trust that
        noise = inv
    prior, trust = np.array([0.0, 1.0]), np.diag([PRIOR_SHIFT_SD ** 2, PRIOR_SLOPE_SD ** 2])
    out = prior + trust @ np.linalg.solve(trust + noise, b - prior)
    return float(out[1]), float(out[0])


def calibration_error(p: np.ndarray, y: np.ndarray, game: np.ndarray, bins: int = 10) -> float:
    """Typical gap between forecast and observed frequency, with luck removed.

    Lines in one game are correlated, so the luck in each bin is measured by game, not by line.
    """
    edges = np.unique(np.quantile(p, np.linspace(0, 1, bins + 1)))
    which = np.clip(np.searchsorted(edges, p, side="right") - 1, 0, max(len(edges) - 2, 0))
    total, weight = 0.0, 0.0
    for b in np.unique(which):
        m = which == b
        gap = float((y[m] - p[m]).mean())
        per_game = pd.Series(y[m] - p[m]).groupby(game[m]).sum().values
        luck = float(np.sum((per_game - gap * m.sum() / len(per_game)) ** 2)) / m.sum() ** 2
        total += m.sum() * (gap ** 2 - luck)
        weight += m.sum()
    return math.sqrt(max(total / max(weight, 1.0), 0.0))


def score(rows: pd.DataFrame, calib: Optional[Calibration] = None) -> pd.DataFrame:
    """Accuracy by market family. Leave `calib` out when `p` is already corrected."""
    out = []
    for fam, f in rows.groupby("family"):
        p = f["p"].values if calib is None else calib.adjust(fam, f["p"].values)
        y = f["y"].values
        keep = (p > 0.03) & (p < 0.97)
        if keep.sum() < 30:
            continue
        pk, yk = p[keep], y[keep]
        slope, shift = fit_correction(pk, yk, f["game_id"].values[keep])
        base = f[keep].groupby("line")["y"].transform("mean").values
        out.append(dict(family=fam, lines=int(keep.sum()), games=int(f["game_id"].nunique()),
                        mean_p=float(pk.mean()), hit_rate=float(yk.mean()), brier=float(np.mean((pk - yk) ** 2)),
                        brier_line_average=float(np.mean((base - yk) ** 2)), slope=slope, shift=shift,
                        error=calibration_error(pk, yk, f["game_id"].values[keep])))
    return pd.DataFrame(out)


def reliability(rows: pd.DataFrame, calib: Optional[Calibration] = None, width: float = 0.1) -> pd.DataFrame:
    """Forecast buckets against what happened."""
    p = np.concatenate([calib.adjust(f, g["p"].values) if calib else g["p"].values for f, g in rows.groupby("family")])
    y = np.concatenate([g["y"].values for _, g in rows.groupby("family")])
    b = np.minimum((p / width).astype(int), int(round(1 / width)) - 1)
    t = pd.DataFrame({"b": b, "p": p, "y": y}).groupby("b").agg(forecast=("p", "mean"), actual=("y", "mean"), lines=("y", "size"))
    t.index = ["{:.0f}-{:.0f}%".format(100 * i * width, 100 * (i + 1) * width) for i in t.index]
    return t.rename_axis("bucket").reset_index()


# -- NFL ----------------------------------------------------------------------------------------
def nfl_actuals(model) -> Dict[str, Dict[str, Dict[str, float]]]:
    out: Dict[str, Dict[str, Dict[str, float]]] = {}
    f = model.pg
    for r in f[["game_id", "player_id", "receiving_yards", "receptions", "rushing_yards", "passing_yards", "passing_tds",
                "rushing_tds", "receiving_tds", "special_teams_tds", "def_tds", "fumble_recovery_tds", "attempts",
                "completions", "carries", "passing_interceptions"]].itertuples(index=False):
        out.setdefault(r.game_id, {})[r.player_id] = {
            "receiving_yards": r.receiving_yards, "receptions": r.receptions, "rushing_yards": r.rushing_yards,
            "passing_yards": r.passing_yards, "passing_tds": r.passing_tds,
            "touchdowns": r.rushing_tds + r.receiving_tds + r.special_teams_tds + r.def_tds + r.fumble_recovery_tds,
            "pass_attempts": r.attempts, "completions": r.completions, "rush_attempts": r.carries,
            "interceptions": r.passing_interceptions, "scrimmage_yards": r.rushing_yards + r.receiving_yards}
    return out


def nfl_game_row(r) -> dict:
    return dict(season=int(r.season), week=int(r.week), home_team=r.home_team, away_team=r.away_team, kickoff=r.kickoff,
                neutral=r.location == "Neutral", home_qb_id=r.home_qb_id, home_qb_name=r.home_qb_name,
                away_qb_id=r.away_qb_id, away_qb_name=r.away_qb_name, home_rest=r.home_rest, away_rest=r.away_rest,
                roof=r.roof, game_id=r.game_id)


def run_nfl(model, seasons: Iterable[int], weeks: Tuple[int, int] = (1, 18), draws: int = 40, sims: int = 150,
            before: Optional[dt.datetime] = None, scores: Optional[dict] = None) -> pd.DataFrame:
    """`scores`, when given, collects each game's simulated margin and total for the closing-line comparison."""
    g = model.data.games
    g = g[g["season"].isin(list(seasons)) & g["week"].between(*weeks) & g["home_score"].notna() & (g["game_type"] == "REG")]
    if before is not None:
        g = g[g["kickoff"] < pd.Timestamp(before)]
    actual = nfl_actuals(model)
    rows: List[tuple] = []
    for i, r in enumerate(g.itertuples()):
        wx = {"wind": r.wind} if r.wind == r.wind else None
        ctx = model.context(nfl_game_row(r), weather=wx)
        sim = model.simulate(ctx, draws, sims, seed=1000 + i)
        if scores is not None:
            scores[r.game_id] = (sim.margin.ravel(), sim.total.ravel())
        rows += score_sim(sim, "NFL", r.game_id, r.home_score, r.away_score, actual.get(r.game_id, {}), NFL_LINES,
                          NFL_TEAM, (r.home_team, r.away_team))
    return pd.DataFrame(rows, columns=ROW_COLS)


def nfl_play_rates(model, seasons: Iterable[int]) -> Dict[str, float]:
    """How often players with a real role suited up, by injury-report tag."""
    pg, inj = model.pg, model.data.injuries
    f = pg[pg["season"].isin(list(seasons)) & (pg["group"] != "QB")]
    played = set(zip(f["player_id"], f["season"], f["week"]))
    tw = model.tg[model.tg["season"].isin(list(seasons)) & (model.tg["week"] <= 18)]
    weeks = {k: sorted(v["week"]) for k, v in tw.groupby(["season", "team"])}
    tags = {}
    for r in inj[inj["season"].isin(list(seasons))].itertuples():
        st = r.report_status if isinstance(r.report_status, str) and r.report_status != "Note" else ""
        pr = str(r.practice_status or "")
        pr = "Full" if pr.startswith("Full") else "Limited" if pr.startswith("Limited") else "DNP" if pr.startswith("Did") else ""
        tags[(r.gsis_id, r.season, r.week)] = (st, pr)
    tally: Dict[str, List[int]] = {}
    for (pid, season, team), v in f.groupby(["player_id", "season", "team"]):
        wk = dict(zip(v["week"], v["snap"]))
        sched = weeks.get((season, team), [])
        for i, w in enumerate(sched):
            last = [wk[x] for x in sched[max(0, i - 3):i] if x in wk]
            if len(last) < 2 or np.mean(last) < 0.25:
                continue
            st, pr = tags.get((pid, season, w), (None, ""))
            on = (pid, season, w) in played
            keys = [""] if st is None and sched[i - 1] in wk else ["cleared"] if st == "" else \
                [] if st is None else [st, "{}|{}".format(st, pr)]
            for k in keys:
                a = tally.setdefault(k, [0, 0])
                a[0] += on
                a[1] += 1
    return {k: round(a / b, 3) for k, (a, b) in tally.items() if b >= 25}


def nfl_margin_weights(model, sim_seasons: Iterable[int], real_seasons: Iterable[int]) -> Dict[int, float]:
    """Real frequency of each winning margin divided by what the simulator gives it."""
    g = model.data.games
    real = g[g["season"].isin(list(real_seasons)) & g["home_score"].notna()]
    real = np.bincount((real["home_score"] - real["away_score"]).abs().astype(int), minlength=60)[:60].astype(float)
    plain = type(model)(model.data, model.p, model.play_rate)
    sims = np.zeros(60)
    rows = g[g["season"].isin(list(sim_seasons)) & g["home_score"].notna() & (g["game_type"] == "REG")]
    for i, r in enumerate(rows.itertuples()):
        ctx = plain.context(nfl_game_row(r))
        rng = np.random.default_rng(i)
        dm, dt_ = rng.normal(0, plain.p["margin_sd"], 3000), rng.normal(0, plain.p["total_sd"], 3000)
        h, th = plain._score(rng, np.maximum(ctx.home.mu + (dt_ + dm) / 2, 4))
        a, ta = plain._score(rng, np.maximum(ctx.away.mu + (dt_ - dm) / 2, 4))
        plain._overtime(rng, h, a, th, ta)
        sims += np.bincount(np.minimum(np.abs(h - a), 59), minlength=60)
    sims *= real.sum() / sims.sum()
    # Blend with the simulator where few real games exist.
    out = (real + 12.0) / (sims + 12.0)
    out[35:] = 1.0
    return {int(k): round(float(v), 3) for k, v in enumerate(out)}


# -- NBA ----------------------------------------------------------------------------------------
NBA_STATS = ["points", "rebounds", "assists", "threes", "pra", "double_double", "triple_double"]


def nba_games(model, season: int, before: Optional[dt.datetime] = None) -> pd.DataFrame:
    g = model.g[model.g["season"] == season]
    kind = model.data.schedule.set_index("game_id")["season_type"]
    g = g[g["game_id"].map(kind).isin([2])]
    if before is not None:
        g = g[g["ts"] < int(pd.Timestamp(before).value)]
    return g


def run_nba(model, season: int, known_lineups: bool, draws: int = 40, sims: int = 150, before: Optional[dt.datetime] = None,
            skip: int = 0, detail: Optional[list] = None) -> pd.DataFrame:
    """known_lineups=True uses who actually played (tuning only, no dated injury archive exists for that season).
    False uses the injury report published before each game."""
    actual = {gid: {r.player_id: {s: getattr(r, s) for s in NBA_STATS} for r in f.itertuples()}
              for gid, f in model.pg[model.pg["season"] == season].groupby("game_id")}
    teams = {gid: {t: list(f["player_id"]) for t, f in fr.groupby("team")}
             for gid, fr in model.pg[model.pg["season"] == season].groupby("game_id")}
    rows: List[tuple] = []
    for i, r in enumerate(nba_games(model, season, before).iloc[skip:].itertuples()):
        game = dict(season=season, home_team=r.home, away_team=r.away, tip=pd.Timestamp(r.ts, tz="UTC"), neutral=r.h == 0.0)
        try:
            ctx = model.context(game, participants=teams.get(r.game_id) if known_lineups else None, use_roster=False)
        except ValueError:
            continue
        sim = model.simulate(ctx, draws, sims, seed=5000 + i)
        away_pts = model.g.at[r.Index, "as"]
        if detail is not None:
            detail.append((r.game_id, ctx, sim, r.hs, away_pts))
        rows += score_sim(sim, "NBA", r.game_id, r.hs, away_pts, actual.get(r.game_id, {}), NBA_LINES, NBA_TEAM, (r.home, r.away))
    return pd.DataFrame(rows, columns=ROW_COLS)

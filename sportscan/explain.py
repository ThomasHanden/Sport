"""The evidence behind a forecast: game logs, recent form, head-to-head history, and what could go wrong."""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

from .contracts import STATS, Prop
from .feeds.base import Game
from .timeutil import ET

NFL_STAT = {"receiving_yards": ["receiving_yards"], "receptions": ["receptions"], "rushing_yards": ["rushing_yards"],
            "passing_yards": ["passing_yards"], "passing_tds": ["passing_tds"], "pass_attempts": ["attempts"],
            "completions": ["completions"], "rush_attempts": ["carries"], "interceptions": ["passing_interceptions"],
            "scrimmage_yards": ["rushing_yards", "receiving_yards"],
            "touchdowns": ["rushing_tds", "receiving_tds", "special_teams_tds", "def_tds", "fumble_recovery_tds"]}
# Opportunity first: what a player was given, before what he did with it.
NFL_ROLE = {"receiving_yards": ["Snaps", "Targets", "Target share"], "receptions": ["Snaps", "Targets", "Target share"],
            "rushing_yards": ["Snaps", "Carries", "Carry share"], "rush_attempts": ["Snaps", "Carry share"],
            "passing_yards": ["Pass attempts"], "passing_tds": ["Pass attempts"], "completions": ["Pass attempts"],
            "pass_attempts": [], "interceptions": ["Pass attempts"],
            "scrimmage_yards": ["Snaps", "Carries", "Targets"], "touchdowns": ["Snaps", "Carries", "Targets"]}
NBA_ROLE = {"points": ["Minutes", "Shots", "Free throws"], "threes": ["Minutes", "Three-point tries"], "rebounds": ["Minutes"],
            "assists": ["Minutes"], "pra": ["Minutes", "Shots"], "double_double": ["Minutes"], "triple_double": ["Minutes"]}
PERCENT = {"Snaps", "Target share", "Carry share"}
COACH_NOTE = "NBA coaching changes are not checked: no reliable free source was found"


@dataclass
class Window:
    """One slice of past games against one exact line."""
    label: str
    games: int
    average: float
    cleared: int
    role: Dict[str, float] = field(default_factory=dict)

    @property
    def rate(self) -> float:
        return self.cleared / self.games if self.games else 0.0


def player_log(model, league: str, pid: str, stat: str, before: int) -> pd.DataFrame:
    """Past games, oldest first, with opportunity columns and the stat itself in `value`."""
    if league == "NFL":
        f = model.by_player.get(pid)
        if f is None:
            return pd.DataFrame()
        f = f[f["ts"] < before]
        if stat in ("passing_yards", "passing_tds", "completions", "pass_attempts", "interceptions"):
            f = f[f["attempts"] > 0]
        if f.empty:
            return pd.DataFrame()
        tg = model.tg.set_index(["game_id", "team"])
        key = pd.MultiIndex.from_frame(f[["game_id", "team"]])
        ref = tg.reindex(key)
        out = pd.DataFrame({"game_id": f["game_id"].values, "ts": f["ts"].values, "season": f["season"].astype(int).values,
                            "team": f["team"].values, "opp": ref["opp"].values, "home": ref["h"].values > 0,
                            "value": f[NFL_STAT[stat]].sum(axis=1).values.astype(float)})
        out["Snaps"] = f["snap"].values
        out["Targets"], out["Carries"], out["Pass attempts"] = f["targets"].values, f["carries"].values, f["attempts"].values
        out["Target share"] = f["targets"].values / np.maximum(f["team_targets"].fillna(0).values, 1)
        out["Carry share"] = f["carries"].values / np.maximum(f["team_carries"].fillna(0).values, 1)
        return out.reset_index(drop=True)
    f = model.pg[(model.pg["player_id"] == pid) & (model.pg["ts"] < before)]
    if f.empty:
        return pd.DataFrame()
    return pd.DataFrame({"game_id": f["game_id"].values, "ts": f["ts"].values, "season": f["season"].astype(int).values,
                         "team": f["team"].values, "opp": f["opp"].values, "home": (f["home_away"] == "home").values,
                         "value": f[stat].values.astype(float), "Minutes": f["minutes"].values,
                         "Shots": f["field_goals_attempted"].values, "Free throws": f["free_throws_attempted"].values,
                         "Three-point tries": f["three_point_field_goals_attempted"].values})


def team_log(model, league: str, code: str, before: int) -> pd.DataFrame:
    """Past results for a team from its own side."""
    if league == "NFL":
        t = model.tg[(model.tg["team"] == code) & (model.tg["ts"] < before)]
        out = pd.DataFrame({"game_id": t["game_id"], "ts": t["ts"], "season": t["season"].astype(int), "opp": t["opp"],
                            "home": t["h"] > 0, "pts": t["pts"], "opp_pts": t["opp_pts"]})
    else:
        t = model.tg[(model.tg["team_abbreviation"] == code) & (model.tg["ts"] < before)]
        out = pd.DataFrame({"game_id": t["game_id"], "ts": t["ts"], "season": t["season"].astype(int),
                            "opp": t["opponent_team_abbreviation"], "home": t["team_home_away"] == "home",
                            "pts": t["team_score"], "opp_pts": t["opponent_team_score"]})
    out["margin"], out["total"] = out["pts"] - out["opp_pts"], out["pts"] + out["opp_pts"]
    return out.reset_index(drop=True)


def prop_log(model, prop: Prop, home: str, away: str, yes: bool, before: int) -> Tuple[pd.DataFrame, str]:
    """The most relevant past games for a bet, with `value` and whether this side would have won."""
    if prop.kind == "player":
        f = player_log(model, prop.league, prop.subject, prop.stat, before)
        whose = ""
    elif prop.kind == "team_total":
        f = team_log(model, prop.league, prop.subject, before)
        f["value"], whose = f["pts"], prop.subject
    else:
        # For spreads and winners follow the team being backed; for totals follow the home team.
        whose = home if yes or prop.kind == "total" else away
        f = team_log(model, prop.league, whose, before)
        f["value"] = f["total"] if prop.kind == "total" else f["margin"]
    if f.empty:
        return f, whose
    k = 1 if prop.kind == "winner" else prop.threshold
    if prop.kind in ("winner", "margin") and not yes:
        need = 1 if prop.kind == "winner" else 1 - k          # the away side's own margin
        f["won"] = f["value"] >= need
    else:
        f["won"] = (f["value"] >= k) == (yes or prop.kind == "winner")
    return f, whose


def windows(log: pd.DataFrame, season: int, role: List[str]) -> List[Window]:
    """Season-long against the last ten and last five games."""
    out = []
    now = log[log["season"] == season]
    for label, f in (("This season", now), ("Last 10 games", log.tail(10)), ("Last 5 games", log.tail(5))):
        if len(f):
            out.append(Window(label, len(f), float(f["value"].mean()), int(f["won"].sum()),
                              {c: float(f[c].mean()) for c in role if c in f}))
    prior = log[log["season"] == season - 1]
    if len(prior) and len(now) < 6:
        out.append(Window("Last season", len(prior), float(prior["value"].mean()), int(prior["won"].sum()),
                          {c: float(prior[c].mean()) for c in role if c in prior}))
    return out


def role_columns(prop: Prop) -> List[str]:
    if prop.kind != "player":
        return []
    return (NFL_ROLE if prop.league == "NFL" else NBA_ROLE).get(prop.stat, [])


# -- head to head -------------------------------------------------------------------------------
@dataclass
class HeadToHead:
    rows: List[dict]
    summary: str
    same: str


def head_to_head(model, game: Game, ctx, before: int) -> HeadToHead:
    """Past meetings, and how much of what is on the field tonight was involved."""
    rows = []
    h, a = game.home.code, game.away.code
    if game.league == "NFL":
        g = model.data.games
        m = g[g["home_score"].notna() & (g["season"] >= int(ctx.game["season"]) - 3) & (g["kickoff"].astype("int64") < before)
              & (((g["home_team"] == h) & (g["away_team"] == a)) | ((g["home_team"] == a) & (g["away_team"] == h)))]
        now_qb = {h: ctx.home.qb_id, a: ctx.away.qb_id}
        now_coach = {h: game.extra.get("home_coach"), a: game.extra.get("away_coach")}
        for r in m.sort_values("kickoff").itertuples():
            qb = {r.home_team: (r.home_qb_id, r.home_qb_name), r.away_team: (r.away_qb_id, r.away_qb_name)}
            coach = {r.home_team: r.home_coach, r.away_team: r.away_coach}
            rows.append(dict(game_id=r.game_id, ts=int(r.kickoff.value), home=r.home_team, away=r.away_team,
                             hs=int(r.home_score), as_=int(r.away_score),
                             same_qbs=sum(qb[t][0] == now_qb[t] for t in (h, a)), same_coaches=sum(coach[t] == now_coach[t] for t in (h, a)),
                             quarterbacks="{} / {}".format(qb[a][1], qb[h][1]), coaches="{} / {}".format(coach[a], coach[h])))
        n = len(rows)
        both_qb, both_co = sum(r["same_qbs"] == 2 for r in rows), sum(r["same_coaches"] == 2 for r in rows)
        same = "Both of today's quarterbacks started {} of {}; both of today's head coaches were there for {} of {}".format(
            both_qb, n, both_co, n) if n else ""
    else:
        g = model.g
        m = g[(g["season"] >= int(ctx.game["season"]) - 2) & (g["ts"] < before)
              & (((g["home"] == h) & (g["away"] == a)) | ((g["home"] == a) & (g["away"] == h)))]
        tonight = {s.code: {r["id"]: s.minutes[i] for i, r in enumerate(s.players) if r["play"] > 0} for s in (ctx.home, ctx.away)}
        for r in m.itertuples():
            who = set(model.pg[model.pg["game_id"] == r.game_id]["player_id"])
            both = sum(sum(v for k, v in tonight[t].items() if k in who) for t in (h, a))
            rows.append(dict(game_id=r.game_id, ts=int(r.ts), home=r.home, away=r.away, hs=int(r.hs), as_=int(model.g.at[r.Index, "as"]),
                             overlap=both / max(sum(sum(v.values()) for v in tonight.values()), 1.0)))
        n = len(rows)
        same = "Players projected for {:.0f}% of tonight's minutes took part in them on average. {}".format(
            100 * np.mean([r["overlap"] for r in rows]), COACH_NOTE) if n else ""
    wins = sum((r["hs"] > r["as_"]) == (r["home"] == h) and r["hs"] != r["as_"] for r in rows)
    if not rows:
        return HeadToHead([], "No meetings in the seasons on file", "")
    text = "{} meeting{} on file. {} won {}. Too few games to lean on, so the forecast does not use this".format(
        n, "" if n == 1 else "s", game.home.nickname, wins)
    return HeadToHead(rows, text, same)


def player_head_to_head(log: pd.DataFrame, opp: str, role: List[str]) -> List[dict]:
    """One player's games against this opponent, with the role in each."""
    f = log[log["opp"] == opp]
    return [dict(ts=int(r["ts"]), team=r["team"], value=r["value"], won=bool(r["won"]), **{c: r[c] for c in role if c in r})
            for _, r in f.iterrows()]


# -- one line each: why, and why not ------------------------------------------------------------
def _pct(x: float) -> str:
    return "{:.0f}%".format(100 * x)


def support(view, log: pd.DataFrame, wins: List[Window], sim, names: Dict[str, str], whose: str, break_even: Optional[float]) -> str:
    """The single strongest supporting statistic."""
    prop = view.bet.prop
    base = break_even if break_even is not None else 0.5
    options: List[Tuple[float, str]] = []
    subject = names.get(prop.subject, "") if prop.kind == "player" else names.get(whose, whose)
    need = bet_need(view.bet)
    for w in wins:
        if w.games < 5 or w.label == "Last season" or w.rate <= base:
            continue
        z = (w.rate - base) / math.sqrt(max(base * (1 - base), 0.02) / w.games)
        where = {"This season": "{} games this season", "Last 10 games": "the last {} games", "Last 5 games": "the last {} games"}[w.label]
        text = "{} {} in {} of {} ({}, and the price needs {})".format(subject, need, w.cleared, where.format(w.games), _pct(w.rate), _pct(base))
        options.append((z * (0.8 if w.label == "Last 5 games" else 1.0), text))
    x = values(sim, view.bet)
    mean, target = float(x.mean()), prop.threshold
    sd = max(float(x.std()), 0.5)
    if prop.kind == "winner":
        edge, text = (mean if view.bet.yes else -mean) / sd, "Projected to win by {:.1f}".format(abs(mean))
    elif prop.kind == "margin":
        own = mean if view.bet.yes else -mean
        line = 0.5 - target if view.bet.yes else target - 0.5
        edge = (own + line) / sd
        text = "{} projected to {} by {:.1f}, against a line of {:+g}".format(subject, "win" if own >= 0 else "lose", abs(own), line)
    else:
        edge = (mean - (target - 0.5)) / sd * (1 if view.bet.yes else -1)
        unit = STATS.get(prop.stat, "points") if prop.kind == "player" else "points"
        text = "Projected {:.1f} {}, against a line of {:g}".format(mean, unit, target - 0.5)
    if prop.stat not in ("double_double", "triple_double") and edge > 0:
        options.append((edge * 2.2, text))
    if not options:
        return "The model gives it {}, and the price only needs {}".format(_pct(view.p), _pct(base))
    return max(options)[1]


def bet_need(bet) -> str:
    """'had 5 or more receptions', 'lost by 6 or fewer or won'."""
    p, k = bet.prop, bet.prop.threshold
    if p.kind == "winner":
        return "won"
    if p.kind == "margin":
        need = k if bet.yes else 1 - k
        return "won by {} or more".format(need) if need > 1 else "won" if need == 1 else "won or lost by {} or fewer".format(-need) if need < 0 else "won or tied"
    if p.kind == "total":
        return "games totaled {} or {}".format(k if bet.yes else k - 1, "more" if bet.yes else "fewer")
    if p.kind == "team_total":
        return "scored {} or {}".format(k if bet.yes else k - 1, "more" if bet.yes else "fewer")
    if p.stat in ("double_double", "triple_double"):
        return ("had a " if bet.yes else "had no ") + STATS[p.stat]
    if not bet.yes and k == 1:
        return "had no {}".format(STATS[p.stat])
    return "had {} or {} {}".format(k if bet.yes else k - 1, "more" if bet.yes else "fewer", STATS[p.stat])


def values(sim, bet) -> np.ndarray:
    """Simulated values for the quantity a bet is about, over games the player takes part in."""
    p = bet.prop
    mask = sim.mask(p)
    if p.kind in ("winner", "margin"):
        return sim.margin.ravel().astype(float)
    if p.kind == "total":
        return sim.total.ravel().astype(float)
    if p.kind == "team_total":
        return (sim.home if p.subject == sim.meta["home_code"] else sim.away).ravel().astype(float)
    return sim.players[p.subject][p.stat][mask].ravel().astype(float)


def risk(view, price, sim, ctx, game: Game, calib_error: float, gap_flag: float, weather: Optional[dict], report_hours: Optional[float],
         uncertain: List[dict], wins: List[Window]) -> str:
    """The single biggest reason this forecast could be wrong."""
    prop, out = view.bet.prop, []
    ten = next((w for w in wins if w.label == "Last 10 games" and w.games >= 8), None)
    if ten and view.p - ten.rate >= 0.2:
        who = sim.info[prop.subject].name if prop.kind == "player" else "This"
        out.append(((view.p - ten.rate) * 7, "{} {} in only {} of the last {} games. The forecast needs a bigger role or a better game than "
                    "usual".format(who, bet_need(view.bet) if prop.kind == "player" else "happened", ten.cleared, ten.games)))
    mid = price.listing.quote.mid if price and price.listing.quote else None
    gap = view.p - float(mid) if mid is not None else 0.0
    old = game.league == "NBA" and report_hours is not None and report_hours >= 10
    if gap >= 0.15 and old and prop.kind == "player":
        out.append((1.5 + gap, "The market is {} and the injury report behind this forecast will be {:.0f} hours old at tip. That pattern "
                    "usually means lineup news, so check tonight's starters first".format(_pct(float(mid)), report_hours)))
    elif gap >= gap_flag:
        out.append((0.75 + gap, "The market says {}, the model says {}. A gap that wide often means news or context the model cannot "
                    "see".format(_pct(float(mid)), _pct(view.p))))
    elif gap > 0.05:
        out.append((0.45, "The market is at {}, below the model's {}".format(_pct(float(mid)), _pct(view.p))))
    if view.benchmark is not None and view.p - view.benchmark > 0.04:
        says = "Sportsbook lines point to" if view.independent else "If the score goes the way sportsbooks expect, the chance is"
        out.append(((view.p - view.benchmark) * 9, "{} {}, not {}".format(says, _pct(view.benchmark), _pct(view.p))))
    if prop.kind == "player":
        info = sim.info[prop.subject]
        if info.status:
            out.append((1.3, "{}: {}. Without an appearance the bet is {}".format(
                info.name, info.status, "lost" if view.bet.terms.absent == "loses" and view.bet.yes else "refunded at the venue's fair price")))
        n = int(info.features.get("games_this_season", 0))
        if n < 6:
            out.append((1.0, "Only {} game{} this season to judge the role by".format(n, "" if n == 1 else "s")))
        mates = [u for u in uncertain if u["team"] == info.team and u["id"] != prop.subject]
    else:
        mates = uncertain
    if mates:
        out.append((0.9 + 0.3 * len(mates), "{} may not play".format(
            " and ".join("{} ({})".format(u["name"], doubt(u)) for u in mates[:2]))))
    spread = abs(ctx.margin)
    if game.league == "NBA" and prop.kind == "player" and view.bet.yes and spread >= 11:
        out.append((0.8 + (spread - 11) / 10, "A projected {:.0f}-point game: starters may sit the fourth quarter".format(spread)))
    if game.league == "NFL" and prop.kind == "player" and view.bet.yes and spread >= 9.5:
        out.append((0.7, "A projected {:.0f}-point game could change how often each team throws".format(spread)))
    if weather and weather.get("wind", 0) >= 15:
        out.append((0.9, "Wind near {:.0f} mph at kickoff".format(weather["wind"])))
    if calib_error >= 0.03:
        out.append((calib_error * 22, "This kind of market has been the model's weakest: past forecasts missed by about {:.0f} points".format(100 * calib_error)))
    if old:
        out.append((0.6, "The injury report will be {:.0f} hours old at tip. Check lineups before buying".format(report_hours)))
    if prop.kind == "player":
        out.append((0.5, "One player's workload can swing on foul trouble, a minor injury or game flow"
                    if game.league == "NBA" else "One player's workload can swing on game script or a minor injury"))
    else:
        out.append((0.4, "One game is mostly luck: even a right forecast loses {} of the time".format(_pct(1 - view.p))))
    return max(out)[1]


def doubt(u: dict) -> str:
    """'questionable, ankle; props not listed'"""
    text = u["status"].replace(" (", ", ").replace(")", "").lower()
    props = "props " + u["props"] if u.get("props") else ""
    return props if props and text == "no injury note" else "; ".join(x for x in (text, props) if x)


# -- what moved the game forecast ---------------------------------------------------------------
def team_form(model, league: str, code: str, before: int, season: int) -> pd.DataFrame:
    """Season-long scoring against the last ten and last five games."""
    log = team_log(model, league, code, before)
    rows = []
    for label, f in (("This season", log[log["season"] == season]), ("Last 10 games", log.tail(10)), ("Last 5 games", log.tail(5))):
        if len(f):
            rows.append({"Team": code, "Games": label, "Record": "{}-{}".format(int((f["margin"] > 0).sum()), int((f["margin"] < 0).sum())),
                         "Scored": round(float(f["pts"].mean()), 1), "Allowed": round(float(f["opp_pts"].mean()), 1),
                         "Average margin": round(float(f["margin"].mean()), 1), "Average total": round(float(f["total"].mean()), 1)})
    return pd.DataFrame(rows)


def drivers(game: Game, ctx, weather: Optional[dict]) -> List[Tuple[str, str]]:
    """Plain list of what pushed the projected score, biggest inputs first."""
    out: List[Tuple[str, str]] = []
    h, a, n = game.home.nickname, game.away.nickname, ctx.notes
    if game.league == "NFL":
        teams = len(n["rank_off"])
        out.append(("Opponent-adjusted strength", "{}: offense {} of {}, defense {}. {}: offense {}, defense {}".format(
            h, n["rank_off"][game.home.code], teams, n["rank_def"][game.home.code], a, n["rank_off"][game.away.code], n["rank_def"][game.away.code])))
        for side, name in (("home", h), ("away", a)):
            q = n["qb"][side]
            text = "{}, worth {:+.1f} points a game against the quarterback play behind this team's rating".format(q["name"] or "Unknown", q["points"])
            out.append(("{} quarterback".format(name), text + (". " + q["swap"] if q.get("swap") else "")))
        out.append(("Home field", "{:+.1f} points".format(n["hfa"]) if n["hfa"] else "Neutral site"))
        if n["rest"]:
            out.append(("Rest", "{} have {:.0f} more days of rest".format(h if n["rest"] > 0 else a, abs(n["rest"]))))
        if weather:
            moved = "{:+.1f} points on the total".format(n["weather_points"]) if abs(n["weather_points"]) >= 0.05 else "no effect on the total"
            out.append(("Weather", "{:.0f}°F, wind {:.0f} mph, {:.0f}% chance of rain ({})".format(
                weather["temp"], weather["wind"], weather["rain_chance"], moved)))
        elif n["weather_points"]:
            out.append(("Roof", "Closed ({:+.1f} points on the total)".format(n["weather_points"])))
        for side, name in ((ctx.home, h), (ctx.away, a)):
            out.append(("{} play volume".format(name), "{:.0f} passes and {:.0f} runs projected".format(side.attempts, side.carries)))
    else:
        out.append(("Pace", "{:.1f} possessions projected, league average {:.1f}. {} rank {} in pace, {} rank {}".format(
            n["pace"], n["league_pace"], h, n["pace_rank"][game.home.code], a, n["pace_rank"][game.away.code])))
        out.append(("Home court and rest", "{:+.1f} points for {}. Days off: {} {}, {} {}".format(n["edge"], h, h, ctx.home.rest, a, ctx.away.rest)))
        if n.get("report_date"):
            out.append(("Injury report", "Dated {} {}, captured about 11 PM ET the night before".format(
                n["report_date"].strftime("%b"), n["report_date"].day)))
    for side, name in ((ctx.home, h), (ctx.away, a)):
        gone = [r for r in side.players if r["play"] == 0 and r.get("status")]
        big = (lambda r: r["snap"] >= 0.3) if game.league == "NFL" else (lambda r: r["minutes"] >= 15)
        names = ["{} ({})".format(r["name"], r["status"].split(",")[0].replace("Out (", "").rstrip(")").lower()) for r in gone if big(r)]
        if names:
            out.append(("{} without".format(name), ", ".join(names)))
    return out

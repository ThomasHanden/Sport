"""Build calibration.json: tune on past seasons, freeze, then score the held-out season.

Run with:  python -m sportscan.cli calibrate
"""
from __future__ import annotations

import json
from typing import Callable, Dict, Iterable, List, Tuple

import numpy as np
import pandas as pd

from ..config import CALIBRATION_PATH, Settings
from ..feeds import nflverse, sdv_nba
from ..http import Client, FetchError
from ..players import resolver
from ..pricing import devig
from ..timeutil import iso, utcnow
from . import backtest as bt
from . import past_prices as pp
from .common import Calibration
from .nba import NBAModel
from .nba import VERSION as NBA_VERSION
from .nfl import VERSION as NFL_VERSION
from .nfl import NFLModel

NFL_TUNE, NFL_TEST = [2023, 2024, 2025], 2026
NBA_TUNE, NBA_TEST = 2026, 2027
FLOOR = 0.015            # never claim a market family is better calibrated than this
DEFAULT_ERROR = 0.05     # families with too few past games to measure
MIN_LINES, MIN_GAMES = 400, 60


HALF_LIFE = 1.0          # seasons until a past game counts half as much toward the correction


def fit(rows: pd.DataFrame, clock: Dict[str, float], now: float) -> Dict[str, dict]:
    """Slope and shift for each market family, from games before `now` only. Recent games count more.

    `clock` puts every game on one time line measured in seasons, such as 2026.4.
    """
    at = rows["game_id"].map(clock).values
    past = rows[at < now]
    weight = 0.5 ** ((now - at[at < now]) / HALF_LIFE)
    out = {}
    for fam, ix in past.reset_index(drop=True).groupby("family").indices.items():
        p, y, g, w = past["p"].values[ix], past["y"].values[ix], past["game_id"].values[ix], weight[ix]
        keep = (p > 0.02) & (p < 0.98)
        if keep.sum() >= 100:
            slope, shift = bt.fit_correction(p[keep], y[keep], g[keep], w[keep])
            out[fam] = {"slope": round(slope, 4), "shift": round(shift, 4)}
    return out


def corrected(rows: pd.DataFrame, families: Dict[str, dict]) -> pd.DataFrame:
    calib, p = Calibration({"families": families}), rows["p"].values.copy()
    for fam, ix in rows.reset_index(drop=True).groupby("family").indices.items():
        p[ix] = calib.adjust(fam, p[ix])
    return rows.assign(p=p)


def walk_forward(tune: pd.DataFrame, test: pd.DataFrame, clock: Dict[str, float], blocks: int) -> Tuple[pd.DataFrame, List[tuple], Dict[str, dict]]:
    """Score the test season in order. Each block of games is corrected using only games played before it.

    Returns the corrected test rows, the correction in force at each stage, and the one to use from now on.
    """
    both = pd.concat([tune, test], ignore_index=True)
    at = test["game_id"].map(clock).values
    cuts = np.unique(np.quantile(at, np.linspace(0, 1, blocks + 1)[:-1]))
    done, stages = [], []
    for i, start in enumerate(cuts):
        fams = fit(both, clock, start)
        seen = pd.concat(done) if done else test.iloc[:0]
        stages.append((float(start), attach_errors(fams, corrected(tune, fams), seen)))
        end = cuts[i + 1] if i + 1 < len(cuts) else np.inf
        done.append(corrected(test[(at >= start) & (at < end)], fams))
    out = pd.concat(done)
    final = fit(both, clock, float(at.max()) + 1e-6)
    return out, stages, attach_errors(final, corrected(tune, final), out)


def attach_errors(families: Dict[str, dict], tune: pd.DataFrame, test: pd.DataFrame) -> Dict[str, dict]:
    """Add each family's past error. Both sets of rows must already be corrected."""
    before = bt.score(tune).set_index("family")
    after = bt.score(test).set_index("family") if len(test) else pd.DataFrame()
    out = {}
    for fam in sorted(set(tune["family"])):
        rec = dict(families.get(fam, {"slope": 1.0, "shift": 0.0}))
        t = after.loc[fam] if fam in after.index else None
        b = before.loc[fam] if fam in before.index else None
        enough = t is not None and (t["lines"] >= MIN_LINES or fam.endswith(":winner")) and t["games"] >= MIN_GAMES
        seen = [float(x["error"]) for x in (t if enough else None, b) if x is not None]
        # The larger of the two periods' gaps, so one lucky season cannot narrow the range.
        rec["error"] = round(max([FLOOR] + seen) if enough else max([DEFAULT_ERROR] + seen), 4)
        if t is not None:
            rec.update(test_lines=int(t["lines"]), test_games=int(t["games"]), test_forecast=round(float(t["mean_p"]), 4),
                       test_actual=round(float(t["hit_rate"]), 4), test_brier=round(float(t["brier"]), 4),
                       test_baseline=round(float(t["brier_line_average"]), 4), test_error=round(float(t["error"]), 4))
        out[fam] = rec
    return out


def closing_lines(model: NFLModel, scores: Dict[str, tuple], calib: Calibration) -> pd.DataFrame:
    """The model beside sportsbook closing lines on the same past games. `scores` holds simulated margins and totals."""
    g = model.data.games
    g = g[g["game_id"].isin(set(scores)) & g["home_moneyline"].notna()]
    rows = []
    for r in g.itertuples():
        sim_margin, sim_total = scores[r.game_id]
        margin, total = r.home_score - r.away_score, r.home_score + r.away_score
        base = dict(game=r.game_id, season=int(r.season), margin=margin, total=total, m_margin=float(sim_margin.mean()),
                    m_total=float(sim_total.mean()), b_margin=r.spread_line, b_total=r.total_line)
        tie = float((sim_margin == 0).mean())
        win = float(calib.adjust("NFL:winner", np.array(float((sim_margin > 0).mean()) / max(1 - tie, 1e-9))))
        if margin != 0:
            rows.append(dict(base, market="winner", p=win, book=devig(r.home_moneyline, r.away_moneyline), y=float(margin > 0)))
        for market, x, line, over, under, real in (("margin", sim_margin, r.spread_line, r.home_spread_odds, r.away_spread_odds, margin),
                                                   ("total", sim_total, r.total_line, r.over_odds, r.under_odds, total)):
            if line != line or line % 1 == 0 or over != over or under != under:
                continue
            p = float(calib.adjust("NFL:" + market, np.array(float((x > line).mean()))))
            rows.append(dict(base, market=market, p=p, book=devig(over, under), y=float(real > line)))
    return pd.DataFrame(rows)


def versus_closing_line(f: pd.DataFrame, season: int) -> dict:
    """Accuracy on the held-out season. The closing line is the harder test."""
    w = f[(f["season"] == season) & (f["market"] == "winner")]
    g = f[f["season"] == season].drop_duplicates("game")
    rmse = lambda a, b: round(float(np.sqrt(np.mean((g[a] - g[b]) ** 2))), 2)
    return dict(games=len(w), model_brier=round(float(np.mean((w.p - w.y) ** 2)), 4), book_brier=round(float(np.mean((w.book - w.y) ** 2)), 4),
                model_margin_rmse=rmse("margin", "m_margin"), book_margin_rmse=rmse("margin", "b_margin"),
                model_total_rmse=rmse("total", "m_total"), book_total_rmse=rmse("total", "b_total"))


def disagreements(f: pd.DataFrame, gap: float) -> dict:
    """When the model gave a side at least `gap` more than the closing line did, how often did that side win?"""
    home = f["p"] >= f["book"]
    p, book, y = np.where(home, f.p, 1 - f.p), np.where(home, f.book, 1 - f.book), np.where(home, f.y, 1 - f.y)
    m = (p - book) >= gap
    return dict(gap=gap, bets=int(m.sum()), model=round(float(p[m].mean()), 4), book=round(float(book[m].mean()), 4),
                actual=round(float(y[m].mean()), 4)) if m.sum() >= 30 else dict(gap=gap, bets=int(m.sum()))


def build_nfl(client: Client, out: dict, say: Callable[[str], None]) -> tuple:
    say("Loading NFL seasons")
    nfl = nflverse.load(client, list(range(2021, NFL_TEST + 1)))
    plain = NFLModel(nfl)
    rates = bt.nfl_play_rates(plain, range(2021, NFL_TEST))
    weights = bt.nfl_margin_weights(plain, NFL_TUNE, range(2015, NFL_TEST))
    model = NFLModel(nfl, play_rate=rates, margin_weights=weights)
    scores: Dict[str, tuple] = {}
    say("Tuning NFL on {}-{}".format(NFL_TUNE[0], NFL_TUNE[-1]))
    tune = bt.run_nfl(model, NFL_TUNE, scores=scores)
    say("Scoring the held-out {} NFL season in order".format(NFL_TEST))
    test = bt.run_nfl(model, [NFL_TEST], scores=scores)
    clock = dict(zip(nfl.games["game_id"], nfl.games["season"] + nfl.games["week"] / 23.0))
    scored, stages, final = walk_forward(tune, test, clock, blocks=7)
    out["families"].update(final)
    out["nfl"] = {"play_rate": rates, "margin_weights": {str(k): v for k, v in weights.items()}}
    out["reliability"]["NFL"] = bt.reliability(scored).round(4).to_dict("records")
    say("Comparing with sportsbook closing lines")
    lines = closing_lines(model, scores, Calibration({"families": stages[0][1]}))
    out["closing_line"] = {"NFL": versus_closing_line(lines, NFL_TEST)}
    out["disagreement"] = {"NFL": [disagreements(lines, x) for x in (0.05, 0.10, 0.15)], "seasons": "2023 to {}".format(NFL_TEST)}
    done = nfl.games[(nfl.games["season"] == NFL_TEST) & nfl.games["home_score"].notna()]
    out["periods"]["NFL"] = dict(tuned_on="2023 to 2025 regular seasons", tested_on="2026 regular season, weeks 1 to {}".format(int(done["week"].max())),
                                 test_games=int(test["game_id"].nunique()), test_lines=int(len(test)))
    return model, stages, clock


def build_nba(client: Client, out: dict, say: Callable[[str], None]) -> tuple:
    say("Loading NBA seasons")
    model = NBAModel(sdv_nba.load(client, [2023, 2024, 2025, 2026, 2027]))
    say("Tuning NBA on 2025-26")
    tune = bt.run_nba(model, NBA_TUNE, known_lineups=True)
    say("Scoring the held-out 2026-27 NBA season in order")
    test = bt.run_nba(model, NBA_TEST, known_lineups=False)
    start = model.g.groupby("season")["ts"].min()
    clock = dict(zip(model.g["game_id"], model.g["season"] + (model.g["ts"] - model.g["season"].map(start)) / (230 * 86400e9)))
    scored, stages, final = walk_forward(tune, test, clock, blocks=7)
    out["families"].update(final)
    out["reliability"]["NBA"] = bt.reliability(scored).round(4).to_dict("records")
    last = pd.Timestamp(model.g["ts"].max(), tz="UTC").tz_convert("America/New_York")
    out["periods"]["NBA"] = dict(tuned_on="2025-26 regular season (who played was known)",
                                 tested_on="2026-27 regular season through {:%b} {}, using each day's injury report".format(last, last.day),
                                 test_games=int(test["game_id"].nunique()), test_lines=int(len(test)))
    return model, stages, clock


def against_prices(client: Client, league: str, model, stages: List[tuple], clock: Dict[str, float], say: Callable[[str], None]) -> dict:
    """Replay the app's own rule on this season's finished games at the prices Kalshi showed before them."""
    say("Reading past {} prices from Kalshi".format(league))
    s = Settings()
    rows = pp.collect(client, league, pp.finished(model, league), lambda g: resolver(model, g)[0], utcnow() - pp.WINDOW, s, say)
    return pp.summarize_test(pp.replay(model, league, rows, stages, clock, s, say=say), league, s)


def build(client: Client, say: Callable[[str], None] = print, path=CALIBRATION_PATH, leagues: Iterable[str] = ("NFL", "NBA")) -> dict:
    """Rebuild the record for some or all leagues. A league that is left out keeps what is on file."""
    out = {"default_error": DEFAULT_ERROR, "models": {}, "families": {}, "reliability": {}, "periods": {}, "price_test": {}}
    if set(leagues) != {"NFL", "NBA"} and path is not None and path.exists():
        out.update(json.loads(path.read_text()))
    for league, run, version in (("NFL", build_nfl, NFL_VERSION), ("NBA", build_nba, NBA_VERSION)):
        if league in leagues:
            out["families"] = {k: v for k, v in out["families"].items() if not k.startswith(league + ":")}
            fitted = run(client, out, say)
            out["models"][league] = version
            try:
                out["price_test"][league] = against_prices(client, league, *fitted, say=say)
            except FetchError as exc:
                say("Kept the {} price test on file: {}".format(league, exc.reason))
    out["built_at"] = iso(utcnow())
    if path is not None:
        path.write_text(json.dumps(out, indent=1) + "\n")
        say("Wrote {}".format(path))
    return out

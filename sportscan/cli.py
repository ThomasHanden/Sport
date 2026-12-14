"""Command line for the same engine the app uses.

  python -m sportscan.cli scan "Steelers at Jaguars" "Wizards at Celtics"
  python -m sportscan.cli grade
  python -m sportscan.cli calibrate [--league NFL]
"""
from __future__ import annotations

import argparse
import sys
from typing import List, Optional

from . import track
from .config import load_settings
from .db import Store
from .feeds.base import VENUES
from .http import Client
from .scan import Engine, Pick, ScanResult
from .timeutil import fmt_et
from .ui import cents, pct, quoted_at


def show_pick(p: Pick) -> None:
    v, ev = p.view, p.view.best.evaluation
    print("\n  {}  ({})".format(v.text, p.game.game.title))
    print("    Price {}  buy up to {}  model {} ({} to {})  break-even {}  net {}".format(
        cents(ev.avg_price), cents(ev.max_buy), pct(v.view.p), pct(v.view.low), pct(v.view.high), pct(ev.break_even), cents(ev.net, sign=True)))
    print("    Why: {}.".format(v.support))
    if v.backing:
        print("    Support besides the model: {}.".format(v.backing))
    print("    What could make it wrong: {}.".format(v.risk))
    print("    Where: {}  {}".format(v.best.listing.where, v.best.listing.url))
    print("    Quoted {}".format(quoted_at(v.best.listing.quote)))


def show_parlay(p, strict: bool) -> None:
    print("\n  {}, {}: {}".format(p.label, p.scope.lower(), p.title))
    if p.joint is None:
        print("    No joint chance: {}.".format(p.reason))
        return
    ev = p.evaluation
    if ev is not None and ev.avg_price is not None:
        print("    Price {}  buy up to {}  all legs win {} ({} to {})  net {}".format(
            cents(ev.avg_price), cents(p.worth), pct(p.joint.p), pct(p.joint.low), pct(p.joint.high), cents(ev.net, sign=True)))
        print("    {}.".format(p.reason))
    else:
        print("    All legs win {} ({} to {}).  Highest price worth considering {}, or {} if the model is right".format(
            pct(p.joint.p), pct(p.joint.low), pct(p.joint.high), cents(p.limit(strict)), cents(p.worth)))
    print("    Biggest dependency: {}.".format(p.joint.dependency))


def show(out: ScanResult) -> None:
    for r in out.resolved:
        if r.status == "skipped":
            print("Skipped {}: {}.".format(r.line, r.reason.rstrip(".")))
    for g in out.games:
        listed = ", ".join("{} {:,} markets".format(VENUES[k], n) for k, n in g.listed.items()) or "no markets"
        print("Scanned {}, {}: {}{}".format(g.game.title, fmt_et(g.game.start), listed, "; no forecast: " + g.error if g.error else ""))
    print("\nBEST BETS")
    buys = [p for p in out.quoted if p.label == "Buy"]
    for p in out.singles:
        show_pick(p)
    for p in buys:
        show_parlay(p, out.settings.require_support)
    if not out.singles and not buys:
        print("  No qualifying bet")
    if out.leads:
        print("\nMODEL LEADS (nothing besides the model supports these)")
        for p in out.leads:
            show_pick(p)
    if out.far:
        print("\nSET ASIDE (so far above the price that past picks like them lost)")
        for p in out.far:
            print("  {}: price {}, model {}".format(p.view.text, cents(p.view.best.evaluation.avg_price), pct(p.view.view.p)))
    rest = [p for p in out.quoted if p.label == "Model lead"] + out.ideas
    if rest:
        print("\nPARLAY IDEAS")
        for p in rest:
            show_parlay(p, out.settings.require_support)
    print("\nFEEDS")
    for s in out.status:
        print("  {:<8} {}: {}".format("worked" if s.ok else "missing", s.name, s.detail))


def scan(lines: List[str]) -> int:
    engine = Engine(load_settings(), store=Store())
    resolved, status = engine.resolve_lines("\n".join(lines))
    unclear = [r for r in resolved if r.status == "choose"]
    for r in unclear:
        print("{} matches more than one game. Add a date:".format(r.line))
        for g in r.games:
            print("  {} {}".format(r.line, fmt_et(g.start)))
    if unclear:
        return 2
    show(engine.scan(resolved, status=status))
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m sportscan.cli", description="Read-only sports betting research.")
    sub = ap.add_subparsers(dest="command", required=True)
    a = sub.add_parser("scan", help="scan one or more matchups")
    a.add_argument("matchup", nargs="+", help='such as "Steelers at Jaguars" or "Knicks at Celtics Jan 13"')
    sub.add_parser("grade", help="settle saved picks and grade saved forecasts")
    b = sub.add_parser("calibrate", help="rebuild the backtest and the test against past Kalshi prices (30 minutes or more the first time)")
    b.add_argument("--league", choices=["NFL", "NBA"], help="only this league; the other keeps what is on file")
    args = ap.parse_args(argv)
    if args.command == "scan":
        return scan(args.matchup)
    if args.command == "grade":
        engine, store = Engine(load_settings(), store=Store()), Store()
        got = track.grade(store, engine.client)
        print("Settled {settled} picks, {open} still open, {failed} could not be checked".format(**got))
        print("Graded {:,} forecasts".format(track.grade_forecasts(store, engine)))
        return 0
    from .models.build import build
    build(Client(retries=7, pace=0.8), leagues=[args.league] if args.league else ["NFL", "NBA"])
    return 0


if __name__ == "__main__":
    sys.exit(main())

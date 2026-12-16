"""The Python half of the comparison between the two versions of this app.

  .venv/bin/python scripts/compare/python_side.py record NAME [--runs FILE]
  .venv/bin/python scripts/compare/python_side.py export NAME

`record` runs the Python engine on live data with the clock frozen and keeps every response, so both versions can
later be run on exactly the same inputs. `export` runs the Python engine on a recording and writes down what it finds,
shows, prints, saves and grades, for `npm run compare` to check the other version against. The track record is left
alone: saving and grading use databases made for this, beside the recording. All of it goes in data/compare, which git
ignores.
"""
from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import gzip
import hashlib
import html
import io
import json
import logging
import re
import shutil
import sys
import threading
import time
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(ROOT))
HOME = ROOT / "data" / "compare"


def freeze(clock: dt.datetime) -> None:
    """Stop the app's clock. Must run before any other sportscan module is imported."""
    import sportscan.timeutil as timeutil
    timeutil.utcnow = lambda: clock


class Tape:
    """Every response one comparison needs, kept by address."""

    def __init__(self, folder: Path):
        self.folder, self.index, self.lock = folder, {}, threading.Lock()
        self.meta = {}
        if (folder / "tape.json").exists():
            raw = json.loads((folder / "tape.json").read_text())
            self.index, self.meta = raw["entries"], raw["meta"]

    def put(self, url: str, entry: dict, body: bytes = b"") -> None:
        with self.lock:
            if url in self.index:
                return                                # the first answer is the one both versions will see
            if "error" not in entry:
                name = hashlib.sha1(body).hexdigest() + ".gz"
                path = self.folder / "bodies" / name
                path.parent.mkdir(parents=True, exist_ok=True)
                if not path.exists():
                    path.write_bytes(gzip.compress(body, 5))
                entry = dict(entry, body=name)
            self.index[url] = entry

    def body(self, entry: dict) -> bytes:
        return gzip.decompress((self.folder / "bodies" / entry["body"]).read_bytes())

    def save(self) -> None:
        self.folder.mkdir(parents=True, exist_ok=True)
        (self.folder / "tape.json").write_text(json.dumps({"meta": self.meta, "entries": self.index}, indent=1))


def make_client(tape: Tape, live: bool):
    """The app's own client, answering from the tape. With `live`, a request not on it yet is made and kept."""
    from urllib.parse import urlencode

    from sportscan.http import Client, Fetched, FetchError, redact
    from sportscan.timeutil import iso, parse_iso

    class TapeClient(Client):
        def _through(self, url: str, call):
            key = redact(url)
            if key not in tape.index:
                if not live:
                    raise AssertionError("Not on the tape: " + key)
                try:
                    got = call()
                except FetchError as exc:
                    tape.put(key, {"error": exc.reason, "status": exc.status})
                else:
                    tape.put(key, {"fetched_at": iso(got.fetched_at), "source_updated_at": iso(got.source_updated_at), "from_cache": got.from_cache,
                                   "stale": got.stale, "note": got.note}, got.body)
            e = tape.index[key]
            if "error" in e:
                raise FetchError(url, e["error"], e["status"])
            return Fetched(key, tape.body(e), parse_iso(e["fetched_at"]), parse_iso(e["source_updated_at"]), e["from_cache"], e["stale"], e["note"])

        def get_json(self, url, params=None, max_age=0.0, headers=None, weight=1.0):
            if params:
                url = url + "?" + urlencode({k: v for k, v in params.items() if v is not None}, doseq=True)
            return self._through(url, lambda: super(TapeClient, self).get_json(url, None, max_age, headers, weight))

        def get_file(self, url, max_age, headers=None):
            return self._through(url, lambda: super(TapeClient, self).get_file(url, max_age, headers))

    return TapeClient()


# What to scan. Each run is one press of the Scan button, all at the same frozen moment.
DEFAULT_RUNS = [
    {"name": "default", "settings": {}, "lines": [
        "Steelers at Jaguars", "49ers at Chargers Dec 17", "Eagles vs Seahawks", "Wizards at Celtics", "Raptors @ Hornets", "Knicks at Rockets tonight",
        "Celtics vs Wizards", "Yankees at Red Sox", "Bears at Lakers", "Knicks at Celtics Feb 30", "Commanders at Eagels", "Lakers"]},
    {"name": "lineups", "settings": {}, "lines": ["Steelers at Jaguars", "Wizards at Celtics"], "overrides": "auto"},
    {"name": "strict", "lines": ["Hawks at Suns", "Steelers at Jaguars", "Timberwolves at Jazz"], "settings": {
        "polymarket_venue": "international", "quantity": 25, "min_edge": 0.01, "range_z": 1.6449, "benchmark_guard": False, "require_support": False,
        "kalshi_member": "broker", "polymarket_us_theta": 0.0695, "market_gap_flag": 0.08, "parlay_lookback_minutes": 30}},
]


def choose_overrides(out) -> dict:
    """One open player marked out and one marked in for each game, so both kinds of change are covered."""
    marks = {}
    for g in out.games:
        people = [u["id"] for u in g.uncertain + g.unlisted] or [r["id"] for r in g.ctx.home.players[:2]]
        marks[people[0]] = "out"
        if len(people) > 1:
            marks[people[1]] = "active"
        side = g.ctx.away.players
        marks[max(side, key=lambda r: r["snap"] if g.game.league == "NFL" else r["minutes"])["id"]] = "out"
    return marks


def find(engine, lines):
    """Resolve the typed lines. Where a choice is offered, take the first game."""
    resolved, status = engine.resolve_lines("\n".join(lines))
    for r in resolved:
        if r.status == "choose":
            r.games, r.status, r.reason = r.games[:1], "ready", ""
    return resolved, status


def record(name: str, runs) -> None:
    tape = Tape(HOME / name)
    clock = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
    freeze(clock)
    from sportscan.config import Settings
    from sportscan.scan import Engine
    tape.meta = {"clock": clock.strftime("%Y-%m-%dT%H:%M:%SZ"), "runs": []}
    client = make_client(tape, live=True)
    for run in runs:
        began = time.time()
        settings = Settings.from_dict(run["settings"])
        engine = Engine(settings, client)
        marks = run.get("overrides") or {}
        if marks == "auto":
            resolved, status = find(engine, run["lines"])
            marks = choose_overrides(engine.scan(resolved, status=status))
        resolved, status = find(engine, run["lines"])
        out = engine.scan(resolved, marks, status=status)
        tape.meta["runs"].append({"name": run["name"], "settings": settings.to_dict(), "lines": run["lines"], "overrides": marks})
        tape.save()
        print("{}: {} games, {} singles, {} leads, {} set aside, {} close, {} quoted parlays, {} ideas, {:.0f}s, {} responses on the tape".format(
            run["name"], len(out.games), len(out.singles), len(out.leads), len(out.far), len(out.near), len(out.quoted), len(out.ideas),
            time.time() - began, len(tape.index)))
        for st in out.status:
            if not st.ok:
                print("   missing:", st.name, "-", st.detail)
        for r in out.resolved:
            print("  ", r.line, "->", r.status, r.reason or r.games[0].title)


# -- what the Python version makes of a recording -------------------------------------------------
def key_of(bet) -> str:
    """The same text as betKey() in lib/contracts.ts."""
    p, t = bet.prop, bet.terms
    return "|".join([p.league, p.game_id, p.kind, str(p.threshold), p.subject, p.stat, p.period, "yes" if bet.yes else "no",
                     str(t.overtime).lower(), t.tie, t.absent, t.cancelled, t.td_scope])


def day(ts) -> str:
    from sportscan import ui
    return ui.day(ts)


def status_row(s) -> dict:
    from sportscan.timeutil import iso
    return dict(name=s.name, ok=s.ok, detail=s.detail, url=s.url, fetched=iso(s.fetched_at), updated=iso(s.source_updated_at), stale=s.stale, used_for=s.used_for)


def quote_row(q):
    from sportscan.timeutil import iso
    return None if q is None else dict(asks=[[float(a.price), float(a.qty)] for a in q.asks], bid=None if q.bid is None else float(q.bid),
                                       full=q.depth_known, at=iso(q.fetched_at), venue_time=iso(q.venue_time))


def price_row(x) -> dict:
    y = x.listing
    return dict(venue=y.venue, market=y.market_id, side=y.side, url=y.url, rules=y.rules, where=y.where, quote=quote_row(y.quote),
                evaluation=dict(vars(x.evaluation)), live=x.live)


def view_row(v) -> dict:
    w = v.view
    return dict(p=w.p, low=w.low, high=w.high, model_low=w.model_low, half=w.half, play=w.play, benchmark=w.benchmark, benchmark_text=w.benchmark_text,
                independent=w.independent)


def window_rows(log, season, role) -> list:
    from sportscan import explain
    return [dict(label=w.label, games=w.games, average=w.average, cleared=w.cleared, role=w.role) for w in (explain.windows(log, season, role) if len(log) else [])]


def log_rows(log, role) -> list:
    return [dict(day=day(r["ts"]), opp=r["opp"], home=bool(r["home"]), value=float(r["value"]), won=bool(r["won"]), role={c: float(r[c]) for c in role if c in r})
            for _, r in log.tail(10).iterrows()]


def pick_row(p) -> dict:
    v, f = p.view, p.view.facts
    return dict(game=p.game.game.game_id, key=key_of(v.bet), text=v.text, backing=v.backing, flags=v.flags, support=v.support, risk=v.risk, also=v.also,
                scenarios=v.scenarios, best=[v.best.listing.venue, v.best.listing.market_id, v.best.listing.side],
                facts=dict(mean=f["mean"], low=f["low"], high=f["high"], windows=window_rows(f["log"], int(p.game.ctx.game["season"]), f["role"]),
                           log=log_rows(f["log"], f["role"]), role=f["role"], whose=f["whose"], meetings=[[day(m["ts"]), float(m["value"]), m["won"]] for m in f["meetings"]]))


def parlay_row(p, strict: bool) -> dict:
    return dict(title=p.title, scope=p.scope, label=p.label, reason=p.reason, legs=[dict(key=key_of(x.bet), p=x.p) for x in p.legs], worth=p.worth, worth_prices=p.worth_prices,
                limit=p.limit(strict), market=p.listing.market_id if p.listing else None, quote=quote_row(p.listing.quote) if p.listing else None,
                evaluation=dict(vars(p.evaluation)) if p.evaluation else None, joint=dict(vars(p.joint)) if p.joint else None)


def outlook_row(g) -> dict:
    """The numbers on the Game forecast tab."""
    from sportscan import explain
    from sportscan.contracts import Bet, Prop, Terms
    sim, game = g.forecaster.sim, g.game
    win = g.forecaster.view(Bet(Prop(game.league, game.game_id, "winner", 1), True, Terms(tie="half" if game.league == "NFL" else "n/a")))
    season = int(g.ctx.game["season"])
    form = [list(r.values()) for t in (game.home, game.away) for r in explain.team_form(g.model, game.league, t.code, g.before, season).to_dict("records")]
    return dict(home=float(sim.home.mean()), away=float(sim.away.mean()), total=float(sim.total.mean()), win=[win.p, win.model_low, win.high],
                drivers=[list(x) for x in explain.drivers(game, g.ctx, g.weather)], form=form, version=g.model.version)


def opportunity(info, league: str) -> str:
    """The sentence app.py builds on the Players tab."""
    from sportscan.ui import pct
    f = info.features
    if league == "NBA":
        return "; ".join(["{:.0f} minutes ({:.0f} recently)".format(f["minutes"], f["recent_minutes"]), "{:.1f} shots per 36 minutes".format(f["shots_per_36"]),
                          "{} of the team's points".format(pct(f["share_of_points"])), "{:.2f} points per shot".format(f["points_per_shot"])])
    pieces = ["{:.0f}% of snaps".format(100 * f["snap_share"])]
    if info.position == "QB":
        pieces += ["{:.0f} projected pass attempts".format(f["team_attempts"]), "{} of {:.0f} projected runs".format(pct(f["carry_share"]), f["team_carries"])]
    else:
        if f["est_routes"] >= 3:
            pieces.append("about {:.0f} routes (estimated, because routes are not published during the season)".format(f["est_routes"]))
        pieces.append("{} of {:.0f} projected passes thrown to {}".format(pct(f["target_share"]), f["team_attempts"], info.name.split()[-1] if " " in info.name else info.name))
        if f["carry_share"] >= 0.01:
            pieces.append("{} of {:.0f} projected runs".format(pct(f["carry_share"]), f["team_carries"]))
        pieces.append("this opponent allows {:.0f}% {} yards per target than average to the position".format(
            100 * abs(f["opp_rec_factor"] - 1), "more" if f["opp_rec_factor"] >= 1 else "fewer"))
    return "; ".join(pieces)


def player_rows(g) -> list:
    """The numbers on the Players tab, with a few lines checked for every stat."""
    import pandas as pd

    from sportscan import explain
    from sportscan.contracts import Bet, Prop, Terms
    sim, league, season, out = g.forecaster.sim, g.game.league, int(g.ctx.game["season"]), []
    for pid in sorted(sim.info, key=lambda k: (sim.info[k].team, -sim.info[k].features.get("minutes", 100 * sim.info[k].features.get("snap_share", 0)))):
        info, stats = sim.info[pid], []
        for stat, x in sim.players[pid].items():
            q = pd.Series(x[sim.active[pid]].ravel())
            mean, lines = float(q.mean()), []
            for k in sorted({1, max(int(round(mean)), 1), max(int(round(1.6 * mean)), 2), 600}):
                prop = Prop(league, g.game.game_id, "player", k, pid, stat)
                v = g.forecaster.view(Bet(prop, True, Terms(absent="fair_price", td_scope="all" if stat == "touchdowns" else "n/a")))
                log, _ = explain.prop_log(g.model, prop, g.game.home.code, g.game.away.code, True, g.before)
                role = explain.role_columns(prop)
                lines.append(dict(k=k, p=v.p, low=v.model_low, high=v.high, windows=window_rows(log, season, role), log=log_rows(log, role)))
            stats.append(dict(stat=stat, mean=mean, low=float(q.quantile(0.1)), high=float(q.quantile(0.9)), lines=lines))
        out.append(dict(id=pid, name=info.name, team=info.team, status=info.status, play=info.play_prob, opportunity=opportunity(info, league), stats=stats))
    return out


def game_row(g) -> dict:
    from sportscan.timeutil import iso
    game = g.game
    out = dict(id=game.game_id, title=game.title, start=iso(game.start), place=game.place, verified_by=game.verified_by, notes=game.notes, error=g.error,
               status=[status_row(s) for s in g.status], listed=g.listed, links=g.links, unsupported=g.unsupported, weather=g.weather, names=g.names,
               uncertain=g.uncertain, unlisted=g.unlisted, report_hours=g.report_hours)
    if g.forecaster is None:
        return out
    from sportscan import ui
    meetings = [dict(day=day(r["ts"]), home=r["home"], away=r["away"], hs=r["hs"], away_score=r["as_"], quarterbacks=r.get("quarterbacks"), coaches=r.get("coaches"),
                     overlap=r.get("overlap")) for r in g.head.rows]
    return dict(out, benchmarks=[dict(line=b.line, prob=b.prob, source=b.source, books=b.books, at=iso(b.as_of)) for b in g.benchmarks], bench_notes=g.bench_notes,
                views=[dict(view_row(v), key=key_of(v.bet), text=v.text, verdict=ui.verdict(v, v.best), prices=[price_row(x) for x in v.prices]) for v in g.views],
                head=dict(summary=g.head.summary, same=g.head.same, rows=meetings), outlook=outlook_row(g), players=player_rows(g))


# -- what the page says ---------------------------------------------------------------------------
def plain(text: str) -> list:
    """Streamlit's markdown as the lines of text a reader sees."""
    text = re.sub(r"\\([$*_~\[\]`])", lambda m: chr(0xE000 + ord(m.group(1))), str(text))      # keep escaped marks out of the way
    text = re.sub(r":material/\w+:|\*\*|`|^#+ |^- ", "", text, flags=re.M)
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = re.sub("[\ue000-\ue0ff]", lambda m: chr(ord(m.group(0)) - 0xE000), html.unescape(text))
    return [" ".join(x.split()) for x in text.split("\n") if x.strip()]


def shown(value, form) -> str:
    """One table cell the way Streamlit draws it."""
    if value is None or value != value:
        return ""
    if form == "dollar":
        return "{}${:,.2f}".format("-" if value < 0 else "", abs(value))
    return form % value if form else "{:g}".format(value) if isinstance(value, float) else str(value)


class Screen:
    """Stands in for Streamlit. Nothing is drawn: every piece of text is written down with the part of the page it is in."""

    def __init__(self, answers=None, shared=None, path=None):
        import streamlit
        self.shared = shared or dict(said=[], stack=[""], answers=answers or {})
        self.path, self.session_state, self.column_config = path, {}, streamlit.column_config
        self.context = types.SimpleNamespace(theme=None)

    # Anything opened with "with" becomes the place the next pieces of text belong to.
    def _where(self) -> str:
        return self.shared["stack"][-1] if self.path is None else self.path

    def _part(self, name="") -> "Screen":
        return Screen(shared=self.shared, path=" / ".join(x for x in (self._where(), name) if x))

    def __enter__(self):
        self.shared["stack"].append(self._where())
        return self

    def __exit__(self, *_):
        self.shared["stack"].pop()

    def _say(self, *lines) -> None:
        self.shared["said"] += [[self._where(), line] for line in lines if line]

    def container(self, *_, **__): return self._part()
    def form(self, *_, **__): return self._part()
    def spinner(self, *_, **__): return self._part()
    def columns(self, spec, **_): return [self._part() for _ in range(spec if isinstance(spec, int) else len(spec))]
    def tabs(self, names): return [self._part(name) for name in names]

    def expander(self, title, **_):
        self._say(*plain(title))
        return self._part(title)

    def popover(self, title): return self.expander(title)

    def markdown(self, text, **_): self._say(*plain(text))
    caption = info = warning = error = subheader = title = header = markdown

    def text(self, text): self._say(" ".join(text.split()))

    def metric(self, label, value, help=None): self._say(label, value, help)

    def link_button(self, label, url, **_): self._say(label, "-> " + url)

    def html(self, text): self._say(*re.findall('aria-label="([^"]*)"', text))

    def altair_chart(self, *_, **__): pass

    def dataframe(self, frame, column_config=None, **_):
        config = column_config or {}
        forms = {c: (config[c].get("type_config") or {}).get("format") if c in config else None for c in frame.columns}
        self._say(" | ".join(frame.columns), *[config[c].get("help") for c in frame.columns if c in config])
        self._say(*[" | ".join(" ".join(shown(r[c], forms[c]).split()) for c in frame.columns) for r in frame.to_dict("records")])

    # Controls say what they offer, with [x] on what is chosen, and answer with that unless this screen was told otherwise.
    def _ask(self, label, value, *offer, help=None):
        self._say(label, *offer, help)
        return self.shared["answers"].get(label, value)

    @staticmethod
    def _marked(options, chosen, name=str) -> list:
        return ["[{}] {}".format("x" if o in chosen else " ", name(o)) for o in options]

    def selectbox(self, label, options, index=0, format_func=str, help=None, **_):
        options = list(options)
        return self._ask(label, options[index], "; ".join(("[x] " if i == index else "") + format_func(o) for i, o in enumerate(options)), help=help)

    def segmented_control(self, label, options, default=None, **_):
        chosen = self.shared["answers"].get(label, default)
        return self._ask(label, chosen, *self._marked(options, [chosen]))

    def radio(self, label, options, format_func=str, **_): return self._ask(label, options[0], *self._marked(options, [options[0]], format_func))

    def multiselect(self, label, options, default=None, format_func=str, **_):
        chosen = default or []
        return self._ask(label, chosen, "; ".join(format_func(o) for o in options if o not in chosen), *[format_func(o) for o in chosen])

    def number_input(self, label, low, high, value, step=None, help=None, **_): return self._ask(label, value, "{:g}".format(value), help=help)

    def checkbox(self, label, value=False, help=None, **_):
        self._say(*self._marked([label], [label] if value else []), help)
        return value

    def text_input(self, label, placeholder="", **_):
        self._say(label, placeholder)
        return ""

    def text_area(self, label, value="", placeholder="", help=None, **_):
        self._say(label, help, " ".join(placeholder.split()))
        return value

    def button(self, label, **_):
        self._say(label)
        return False

    def form_submit_button(self, label, **_): return self.button(label)

    @property
    def sidebar(self): return self._part()


def load_page():
    """app.py's functions, without running the page."""
    logging.disable(logging.WARNING)                  # Streamlit warns that nothing is being served
    source = (ROOT / "app.py").read_text().rstrip()
    assert source.endswith("\nmain()")
    page = types.ModuleType("page")
    exec(compile(source[:-len("main()")], "app.py", "exec"), page.__dict__)
    return page


def front(page, engine, resolved, status) -> list:
    """The settings, the box for matchups, and the question about which game is meant."""
    page.st = Screen()
    page.sidebar(engine)
    page.scan_form(engine)
    if any(r.status == "choose" for r in resolved):
        page.st.session_state["pending"] = (resolved, status)
        page.choose(engine)
    return page.st.shared["said"]


def screens(page, engine, out, marks) -> list:
    """Everything the page says about a scan. The venue comparison is opened once for each kind of market."""
    page.st = Screen()
    page.st.session_state["overrides"] = marks
    page.show_result(engine, out)
    said = page.st.shared["said"]
    for kind in ("Team totals", "Player props"):
        for g in out.games:
            if g.forecaster is not None:
                page.st = Screen({"Markets": kind})
                page.compare(out, g)
                said += [["{} / {}".format(g.game.title, kind), line] for _, line in page.st.shared["said"]]
    return said


def printed(out) -> str:
    from sportscan import cli
    with contextlib.redirect_stdout(io.StringIO()) as text:
        cli.show(out)
    return text.getvalue()


# -- what it saves, grades and reads back --------------------------------------------------------
def fresh(path: Path):
    from sportscan.db import Store
    for old in path.parent.glob(path.name + "*"):
        old.unlink()
    return Store(path)


def rows_of(store) -> dict:
    return {t: store.query("SELECT * FROM {}".format(t)) for t in ("scans", "scan_matchups", "games", "feed_log", "forecasts", "quotes", "picks")}


def settle(store) -> None:
    """Make up results for the saved picks and forecasts, with every kind of outcome among them."""
    for r in store.query("SELECT * FROM picks"):
        n = int(hashlib.sha1("{bet}{type}{market_id}{side}".format(**r).encode()).hexdigest(), 16)
        if n % 5 == 0:
            continue
        paid = (1.0, 0.0, 1.0, 0.0, 0.5)[n % 7 % 5]
        pnl = r["filled"] * (paid - r["avg_price"]) - r["fee"] if r["filled"] else None
        store.execute("UPDATE picks SET settled_at='2026-12-20T00:00:00Z', payout=?, pnl=?, result=? WHERE pick_id=?",
                      (paid, pnl, "won" if paid == 1 else "lost" if paid == 0 else "refunded or split", r["pick_id"]))
    store.execute("UPDATE forecasts SET outcome = CASE WHEN rowid % 11 = 0 THEN -1 WHEN (rowid * 7919) % 1000 < 1000 * p_yes THEN 1 ELSE 0 END WHERE rowid % 13 > 0")


def past_lines(engine) -> tuple:
    """Forecasts on finished games: every stat of everyone who played, and some that can't be graded."""
    from sportscan.models import backtest
    from sportscan.timeutil import iso
    import pandas as pd
    games, lines = [], []
    for league in ("NFL", "NBA"):
        model, _ = engine.model(league)
        if league == "NFL":
            g = model.data.games
            done = [dict(id=r["game_id"], home=r["home_team"], away=r["away_team"], start="2026-12-01T00:00:00Z") for _, r in g[g["home_score"].notna()].tail(6).iterrows()]
            played = {k: list(v) for k, v in backtest.nfl_actuals(model).items()}
        else:
            done = [dict(id=r["game_id"], home=r["home"], away=r["away"], start=iso(pd.Timestamp(int(r["ts"]), tz="UTC").to_pydatetime())) for _, r in model.g.tail(6).iterrows()]
            played = {d["id"]: list(model.pg[model.pg["game_id"] == d["id"]]["player_id"]) for d in done}
        stats = ("passing_yards", "receptions", "touchdowns", "no_such_stat") if league == "NFL" else tuple(backtest.NBA_STATS) + ("no_such_stat",)
        for d in done:
            key = "{}:{}".format(league, d["id"])
            games.append(dict(game_key=key, league=league, home=d["home"], away=d["away"], start_utc=d["start"], title="past", sources=""))
            rows = [("winner", "", "", 1), ("margin", "", "", -6), ("margin", "", "", 4), ("team_total", d["home"], "", 24), ("team_total", d["away"], "", 24)]
            rows += [("total", "", "", k) for k in (44, 230)] + [("player", p, s, k) for p in played.get(d["id"], [])[:40] + ["nobody"] for s in stats for k in (1, 5, 20)]
            lines += [dict(scan_id="past", game_key=key, made_at="2026-11-01T00:00:00Z", kind=a, subject=b, stat=c, threshold=k, p_yes=0.5, outcome=None) for a, b, c, k in rows]
    return games, lines


def export(name: str) -> None:
    """Run every scan on a recording and write down all that the Python version would show."""
    tape = Tape(HOME / name)
    freeze(dt.datetime.strptime(tape.meta["clock"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=dt.timezone.utc))
    from sportscan import parlays, track
    from sportscan.config import Settings
    from sportscan.scan import Engine
    from sportscan.timeutil import iso
    client, runs, page = make_client(tape, live=False), [], load_page()
    record = fresh(tape.folder / "record.sqlite3")
    for run in tape.meta["runs"]:
        settings = Settings.from_dict(run["settings"])
        engine = Engine(settings, client)
        resolved, status = engine.resolve_lines("\n".join(run["lines"]))
        lines = [dict(line=r.line, status=r.status, reason=r.reason, games=[dict(id=g.game_id, title=g.title, start=iso(g.start), place=g.place, notes=list(g.notes))
                                                                              for g in r.games]) for r in resolved]
        start = front(page, engine, resolved, status)
        # Take the first game wherever there is a choice. The other version scans a game chosen twice only once, so do the same here.
        taken = {r.games[0].game_id: r.line for r in resolved if r.status == "ready"}
        for r in resolved:
            if r.status == "choose":
                first = taken.setdefault(r.games[0].game_id, r.line)
                r.games, r.status, r.reason = (r.games[:1], "ready", "") if first == r.line else ([], "skipped", "Same game as '{}'".format(first))
        out = engine.scan(resolved, run["overrides"], status=status)
        # Combos were priced just before the legs' books were read for the last time. Price them once more, as the
        # Refresh button does, so both versions are asked about the same leg prices.
        games = {g.game.game_id: g.forecaster for g in out.games if g.forecaster}
        out.quoted = quoted = sorted((parlays.price_parlay(p.legs, p.listing, games, settings) for p in out.quoted), key=lambda p: -p.edge)
        strict, mine = settings.require_support, fresh(tape.folder / "saved.sqlite3")
        for store in (mine, record):
            track.save_scan(store, out)
        runs.append(dict(name=run["name"], lines=lines, status=[status_row(s) for s in out.status], games=[game_row(g) for g in out.games], dropped=out.dropped,
                         singles=[pick_row(p) for p in out.singles], leads=[pick_row(p) for p in out.leads], far=[pick_row(p) for p in out.far],
                         near=[pick_row(p) for p in out.near], quoted=[parlay_row(p, strict) for p in quoted], ideas=[parlay_row(p, strict) for p in out.ideas],
                         combos=out.parlay_info, saved=rows_of(mine), printed=printed(out), front=start, page=screens(page, engine, out, run["overrides"])))
        print("{}: {} games, {} singles, {} leads, {} set aside, {} close, {} quoted, {} ideas".format(
            run["name"], len(out.games), len(out.singles), len(out.leads), len(out.far), len(out.near), len(quoted), len(out.ideas)))

    settle(record)
    page.st, engine = Screen(), Engine(Settings(), client, store=record)
    page.track_tab(engine)
    got = track.record(record)
    past, (games, lines) = fresh(tape.folder / "past.sqlite3"), past_lines(engine)
    past.insert("games", games)
    past.insert("forecasts", lines)
    with past.open() as con:
        con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    shutil.copy(past.path, tape.folder / "graded.sqlite3")
    graded = track.Store(tape.folder / "graded.sqlite3")
    count = track.grade_forecasts(graded, engine)
    print("{:,} past forecasts graded, {} picks on record".format(count, len(got["picks"])))
    record_ = {k: v.astype(object).where(v.notna(), None).to_dict("records") if hasattr(v, "to_dict") else v for k, v in got.items()}
    path = tape.folder / "python.json.gz"
    plain_json = lambda x: x.item() if hasattr(x, "item") else sorted(x)
    path.write_bytes(gzip.compress(json.dumps(dict(runs=runs, record=record_, track_page=page.st.shared["said"], graded=dict(
        count=count, rows=graded.query("SELECT game_key, kind, subject, stat, threshold, outcome FROM forecasts ORDER BY rowid"))), default=plain_json, allow_nan=False).encode(), 6))
    print("Wrote", path)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="command", required=True)
    a = sub.add_parser("record", help="scan live games and keep every response")
    a.add_argument("name")
    a.add_argument("--runs", help="a JSON file of runs to use instead of the built-in ones")
    b = sub.add_parser("export", help="run the Python version on a recording and write down the results")
    b.add_argument("name")
    args = ap.parse_args()
    if args.command == "record":
        record(args.name, json.loads(Path(args.runs).read_text()) if args.runs else DEFAULT_RUNS)
    else:
        export(args.name)


if __name__ == "__main__":
    main()

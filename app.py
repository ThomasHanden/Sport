"""Sports betting research. Read-only: it compares prices and forecasts and never places a bet."""
from __future__ import annotations

import pandas as pd
import streamlit as st

from sportscan import explain, track, ui
from sportscan.config import POLYMARKET_US_TIERS, POLYMARKET_VENUES, Settings, load_settings, save_settings
from sportscan.contracts import STATS, Bet, Prop, Terms
from sportscan.db import Store
from sportscan.feeds.base import VENUES
from sportscan.models.common import Calibration
from sportscan.scan import Engine, GameScan, Pick, ScanResult
from sportscan.timeutil import fmt_et, utcnow
from sportscan.ui import cents, dollars, esc, pct

REQUOTE_AFTER = 90            # seconds: older prices are refreshed before they are shown
EXAMPLE = "Steelers at Jaguars\nWizards at Celtics"

st.set_page_config(page_title="Sports betting research", page_icon=":material/query_stats:", layout="wide")


@st.cache_resource
def get_engine() -> Engine:
    return Engine(load_settings(), store=Store())


STYLE = """<style>
.stMainBlockContainer{padding-top:4rem;padding-bottom:3rem;max-width:1180px}
@media(max-width:640px){
.stColumn:has([data-testid=stMetric]){min-width:calc(33% - 1rem);flex:1 1 calc(33% - 1rem)}
}
.stMainBlockContainer h1{font-size:1.9rem;padding:0 0 .25rem}
.stMainBlockContainer h3{padding:1.4rem 0 .3rem}
[data-testid=stMetricValue]{font-size:1.45rem}
[data-testid=stMetricLabel] p{font-size:.82rem}
</style>"""


def is_dark() -> bool:
    return getattr(st.context.theme, "type", "light") == "dark"


# -- settings -----------------------------------------------------------------------------------
def sidebar(engine: Engine) -> Settings:
    s = engine.settings
    with st.sidebar:
        st.header("Settings")
        with st.form("settings", border=False):
            qty = st.number_input("Contracts per bet", 1, 100000, s.quantity, step=10, help="Prices are the average cost of buying this many, with fees.")
            edge = st.number_input("Minimum edge (¢ per contract)", 0.0, 50.0, 100 * s.min_edge, step=0.5,
                                   help="The low end of the model's range must beat the full cost by at least this much.")
            widths = {"68%": 1.0, "80%": 1.2816, "90%": 1.6449, "95%": 1.96}
            names = list(widths)
            now = min(names, key=lambda k: abs(widths[k] - s.range_z))
            width = st.selectbox("Probability range", names, names.index(now), help="Wider is stricter. Picks are ranked on the low end.")
            venues = list(POLYMARKET_VENUES)
            venue = st.selectbox("Polymarket venue", venues, venues.index(s.polymarket_venue), format_func=POLYMARKET_VENUES.get)
            use_k = st.checkbox("Use Kalshi", s.use_kalshi)
            guard = st.checkbox("Sportsbook line must agree", s.benchmark_guard,
                                help="When sportsbook odds are available, the low end can be no higher than their no-margin chance.")
            back_up = st.checkbox("Need support besides the model", s.require_support,
                                  help="On: a bet is a Buy only if sportsbook odds also clear the price, or past picks on that market beat real exchange "
                                       "prices. Everything else is a model lead. Off: the model's range alone decides.")
            par = st.checkbox("Look for parlays", s.search_parlays)
            with st.expander("Fees and model"):
                tiers = list(POLYMARKET_US_TIERS)
                tier = st.selectbox("Polymarket US fee tier", tiers, min(range(len(tiers)), key=lambda i: abs(
                    POLYMARKET_US_TIERS[tiers[i]] - s.polymarket_us_theta)))
                member = st.selectbox("Kalshi account", ["direct", "broker"], ["direct", "broker"].index(s.kalshi_member),
                                      format_func={"direct": "Opened on Kalshi", "broker": "Through a broker or partner app"}.get,
                                      help="Changes how fees are rounded.")
                gap = st.number_input("Flag picks this far from the market (points)", 1, 100, int(round(100 * s.market_gap_flag)))
                back = st.number_input("Search combos listed in the last (minutes)", 5, 240, s.parlay_lookback_minutes, step=5)
            if st.form_submit_button("Save settings", width="stretch"):
                new = Settings.from_dict(dict(s.to_dict(), quantity=int(qty), min_edge=edge / 100, range_z=widths[width], polymarket_venue=venue,
                                              use_kalshi=use_k, benchmark_guard=guard, require_support=back_up, search_parlays=par, polymarket_us_theta=POLYMARKET_US_TIERS[tier],
                                              kalshi_member=member, market_gap_flag=gap / 100, parlay_lookback_minutes=int(back)))
                save_settings(new)
                engine.settings = new
                st.session_state.pop("result", None)
                st.toast("Saved. Scan again to use the new settings.")
        st.caption("Read-only. This app has no login and cannot place a bet. Forecasts are estimates and can be wrong. "
                   "Help with gambling problems: 1-800-GAMBLER.")
    return engine.settings


# -- running a scan -----------------------------------------------------------------------------
def run(engine: Engine, resolved, status) -> None:
    bar = st.progress(0.0, "Starting")
    result = engine.scan(resolved, st.session_state.get("overrides", {}), lambda text, f: bar.progress(min(f, 1.0), text), status)
    bar.empty()
    st.session_state["result"] = result


def scan_form(engine: Engine) -> None:
    with st.form("matchups", border=False):
        text = st.text_area("Matchups", st.session_state.get("lines", ""), height=130, placeholder=EXAMPLE,
                            help="One per line, like 'Commanders at Eagles' or 'Knicks at Celtics Jan 13'. NFL and NBA.")
        go = st.form_submit_button("Scan", type="primary")
    if go:
        st.session_state.update(lines=text, overrides={})
        st.session_state.pop("result", None)
        st.session_state.pop("pending", None)
        if not text.strip():
            st.info("Enter at least one matchup, like 'Steelers at Jaguars'.")
            return
        with st.spinner("Finding the games"):
            resolved, status = engine.resolve_lines(text)
        if any(r.status == "choose" for r in resolved):
            st.session_state["pending"] = (resolved, status)
        else:
            run(engine, resolved, status)
    if "pending" in st.session_state:
        choose(engine)


def choose(engine: Engine) -> None:
    resolved, status = st.session_state["pending"]
    st.subheader("Which game?")
    with st.form("choose", border=False):
        picks = {}
        for i, r in enumerate(resolved):
            if r.status == "choose":
                picks[i] = st.radio(r.line, range(len(r.games)), format_func=lambda k, r=r: "{}, {}".format(r.games[k].title, fmt_et(r.games[k].start)))
        if not st.form_submit_button("Scan these games", type="primary"):
            return
    for i, k in picks.items():
        resolved[i].games, resolved[i].status, resolved[i].reason = [resolved[i].games[k]], "ready", ""
    st.session_state.pop("pending")
    run(engine, resolved, status)
    st.rerun()


# -- results ------------------------------------------------------------------------------------
LEAD_CARDS = 6                # leads shown in full; the rest go in a table
IDEA_CARDS = 3


def show_result(engine: Engine, out: ScanResult) -> None:
    ages = [(utcnow() - p.view.best.listing.quote.fetched_at).total_seconds() for p in out.singles + out.leads if p.view.best.listing.quote]
    ages += [(utcnow() - p.listing.quote.fetched_at).total_seconds() for p in out.quoted if p.listing and p.listing.quote]
    if ages and max(ages) > REQUOTE_AFTER:
        with st.spinner("Refreshing prices"):
            engine.requote(out)
    for r in out.resolved:
        st.markdown(matchup_line(out, r))
    if not out.games:
        return
    missing = problems(out)
    if missing:
        st.warning("Finished without some data. " + " ".join(missing), icon=":material/cloud_off:")
    left, right = st.columns([5, 1], vertical_alignment="center")
    left.caption("Scanned {}. Prices are the average cost of {:,} contracts. Ranked by the low end of the model's {} range, after fees.".format(
        fmt_et(out.created_at), out.settings.quantity, out.settings.range_label))
    if right.button("Refresh prices", width="stretch"):
        with st.spinner("Refreshing prices"):
            engine.requote(out)
    parlays_ = [p for p in out.quoted if p.label == "Buy"]
    st.subheader("Best bets")
    for i, p in enumerate(out.singles):
        single_card(engine, p, "s{}".format(i))
    for p in parlays_:
        parlay_card(out, p)
    if not out.singles and not parlays_:
        st.info("**No qualifying bet.** " + nothing_text(out), icon=":material/block:")
    if out.leads or out.far:
        show_leads(engine, out)
    show_parlays(out)
    if out.near:
        st.subheader("Passed, but close")
        st.caption("At the low end of the range these make less than your {} minimum. The model would consider them at a lower price.".format(cents(out.settings.min_edge)))
        pick_table(out.near)
    for note in out.dropped[:6]:
        st.caption("No longer qualifies: " + esc(note) + ".")
    st.subheader("Matchups")
    for g in out.games:
        matchup(engine, out, g)
    with st.expander("What loaded and what is missing"):
        st.dataframe(ui.feed_table(out.status), hide_index=True, width="stretch", column_config={"Link": st.column_config.LinkColumn("Link", display_text="Open")})


def problems(out: ScanResult):
    """Feeds that failed or fell back to an old copy, with the games they affect."""
    found = {}
    for title, rows in [(g.game.title, g.status) for g in out.games] + [("", out.status)]:
        for s in rows:
            if (not s.ok or s.stale) and not s.name.startswith("Sportsbook odds (The Odds API)"):
                games = found.setdefault((s.name, s.detail), [])
                if title and title not in games:
                    games.append(title)
    return ["**{}**{}: {}.".format(esc(name), " for " + esc(join(games)) if games else "", esc(detail.rstrip("."))) for (name, detail), games in found.items()]


def matchup_line(out: ScanResult, r) -> str:
    """One line for every matchup typed in: what was found, or why it was skipped."""
    if r.status == "skipped":
        return ":material/event_busy: **{}** skipped. {}.".format(esc(r.line), esc(r.reason.rstrip(".")))
    g = next((g for g in out.games if r.games and g.game.game_id == r.games[0].game_id), None)
    if g is None:
        return ":material/error: **{}** was not scanned.".format(esc(r.line))
    bits = ["{} {:,} market{}".format(VENUES[v], n, "" if n == 1 else "s") for v, n in g.listed.items()]
    if g.error:
        bits.append("no forecast: " + g.error.rstrip("."))
    else:
        mine = lambda rows: sum(p.game is g for p in rows)
        aside = ", {} more set aside".format(mine(out.far)) if mine(out.far) else ""
        bits.append("{} and {}{}".format(count(mine(out.singles), "bet"), count(mine(out.leads), "model lead"), aside))
    text = ":material/check_circle: **{}**, {}. {}.".format(esc(g.game.title), fmt_et(g.game.start), esc("; ".join(bits) or "No markets found"))
    quiet = [u for u in g.unlisted + g.uncertain if u.get("props")]
    if quiet:
        groups = [(words, [u["name"] for u in quiet if u["props"] == key]) for key, words in (
            ("paused on Kalshi", "Kalshi has paused props for {}"), ("not listed", "No props are listed for {}"))]
        text += " " + ". ".join(words.format(esc(join(names, "or" if "No" in words else "and"))) for words, names in groups if names)
        text += ". Check the news, then use Lineup changes below if {} is out.".format("that player" if len(quiet) == 1 else "anyone")
    mine = [p for p in out.singles + out.leads if p.game is g]
    needs = {}
    for p in mine:
        for s in p.view.hinges_on:
            if s["active"]["p"] > s["out"]["p"]:
                needs[s["name"]] = needs.get(s["name"], 0) + 1
    name, n = max(needs.items(), key=lambda x: x[1]) if needs else ("", 0)
    if n > 1:
        text += " **{} clear the price only if {} plays.**".format(
            ("Both picks below" if n == 2 else "All {} picks below".format(n)) if n == len(mine) else
            "{} of the {} picks below".format(n, len(mine)), esc(name))
    return text


def join(names, word: str = "and") -> str:
    return names[0] if len(names) == 1 else "{} {} {}".format(", ".join(names[:-1]), word, names[-1])


def count(n: int, word: str) -> str:
    return "{} {}{}".format(n or "no", word, "" if n == 1 else "s")


def nothing_text(out: ScanResult) -> str:
    edge = cents(out.settings.min_edge)
    n = len(out.leads) + len(out.far)
    if not n:
        return "Nothing on offer beats its price by {} at the low end of the range.".format(edge)
    return "{} on the model's numbers, but nothing besides the model supports {}.".format(
        "One bet beats its price by {}".format(edge) if n == 1 else "{} bets beat their prices by {}".format(n, edge), "it" if n == 1 else "them")


def show_leads(engine: Engine, out: ScanResult) -> None:
    st.subheader("Model leads")
    st.caption("Worth researching, not yet worth buying: the model is the only thing that likes them. " + past_leads(engine, out.leads + out.far))
    for i, p in enumerate(out.leads[:LEAD_CARDS]):
        single_card(engine, p, "l{}".format(i), lead=True)
    rest = out.leads[LEAD_CARDS:]
    if rest:
        with st.expander(count(len(rest), "more lead")):
            pick_table(rest)
    if out.far:
        with st.expander("{} set aside as too far from the price".format(count(len(out.far), "lead")), expanded=not out.leads):
            records = {p.game.game.league: engine.calib.gap_record(p.game.game.league, 1.0) for p in out.far}
            st.caption("The model puts these more than {:.0f} points above break-even. A gap that size has usually meant the model was missing something{}".format(
                100 * out.settings.max_lead_gap, ". " + " ".join(gap_text(k, r) + "." for k, r in sorted(records.items()) if r) if any(records.values()) else "."))
            pick_table(out.far)


def past_leads(engine: Engine, picks) -> str:
    """How this same rule did on past games at real exchange prices."""
    tests = [(league, engine.calib.price_test(league)) for league in sorted({p.game.game.league for p in picks}, reverse=True)]
    rows = [(league, t["picks"]) for league, t in tests if t]
    if not rows:
        return ""
    beat = any(r["won"] - r["needed"] > 1.64 * r["se"] for _, r in rows)
    return "On past games at real Kalshi prices, this rule {}: {}.".format("has had mixed results" if beat else "has not beaten the market", "; ".join(
        "{} picks won {} and needed {} to break even ({:,} picks)".format(league, pct(r["won"], 1), pct(r["needed"], 1), r["picks"]) for league, r in rows))


def single_card(engine: Engine, p: Pick, key: str, lead: bool = False) -> None:
    v, g = p.view, p.game
    b = v.best
    ev, quote = b.evaluation, b.listing.quote
    with st.container(border=True):
        head, link = st.columns([4, 1], vertical_alignment="center")
        head.markdown("##### {}".format(esc(v.text)))
        head.caption("{} · {}, {}{}".format("Model lead" if lead else "Buy", esc(g.game.title), fmt_et(g.game.start), "".join(" · " + f for f in v.flags)))
        link.link_button("Open on {}".format(b.listing.venue_name), b.listing.url, width="stretch")
        a, c, d, e, f = st.columns(5)
        a.metric("Price now", cents(ev.avg_price), help="Average price to buy {:,} contracts. {} each with fees.".format(ev.qty, cents(ev.all_in)))
        c.metric("Buy up to", cents(ev.max_buy), help="Above this price, pass. {:,.0f} contracts are on offer at or below it.".format(ev.max_buy_size))
        d.metric("Model", pct(v.view.p), help="{} range: {} to {}".format(engine.settings.range_label, pct(v.view.low), pct(v.view.high)))
        e.metric("Break-even", pct(ev.break_even), help="The chance at which this price makes nothing and loses nothing after fees.")
        f.metric("Net if the model is right" if lead else "Expected net", cents(ev.net, sign=True),
                 help="Per $1 contract after fees. {} at the low end of the range.".format(cents(ev.net_low, sign=True)))
        st.html(ui.range_bar(v.view.low, v.view.p, v.view.high, ev.break_even, is_dark()))
        lines = ["**Why:** {}.".format(esc(v.support)), "**What could make it wrong:** {}.".format(esc(v.risk))]
        if v.backing:
            lines.insert(1, "**Support besides the model:** {}.".format(esc(v.backing)))
        rec = engine.calib.gap_record(g.game.league, v.view.p - ev.break_even) if lead and ev.break_even is not None else None
        if rec:
            lines.append("**Track record:** {}.".format(esc(gap_text(g.game.league, rec))))
        lines.append("**Where:** {}.".format(esc(b.listing.where)))
        st.markdown("  \n".join(lines))
        st.caption("Quoted {}. {:,} contracts cost {}, including {} in fees.".format(
            ui.quoted_at(quote), ev.qty, esc(dollars(ev.all_in * ev.qty)), esc(dollars(ev.fee))))
        if v.hinges_on:
            s = v.hinges_on[0]
            st.warning("**This depends on {name}.** With {name}: {a} ({b}). Without: {c} ({d}).".format(
                name=esc(s["name"]), a=verdict(s["active"]), b=pct(s["active"]["p"]), c=verdict(s["out"]), d=pct(s["out"]["p"])),
                icon=":material/swap_horiz:")
        with st.expander("Evidence and rules"):
            details(engine, g, v)


def verdict(state: dict) -> str:
    return {"Buy": "clears the price", "Too thin": "clears the price, but too few contracts"}.get(state["label"], "pass")


def gap_size(rec: dict) -> str:
    if rec["upto"] >= 1:
        return "more than {:.0f} points".format(100 * rec["above"])
    if rec["above"] <= 0:
        return "up to {:.0f} points".format(100 * rec["upto"])
    return "{:.0f} to {:.0f} points".format(100 * rec["above"], 100 * rec["upto"])


def gap_text(league: str, rec: dict) -> str:
    return "{} picks where the model was {} above break-even won {} and needed {} ({:,} picks)".format(
        league, gap_size(rec), pct(rec["won"], 1), pct(rec["needed"], 1), rec["picks"])


def details(engine: Engine, g: GameScan, v) -> None:
    engine.explain(g, v)
    f, prop = v.facts, v.bet.prop
    unit = STATS.get(prop.stat, "points") if prop.kind == "player" else "point margin" if prop.kind in ("winner", "margin") else "points"
    if prop.stat not in ("double_double", "triple_double"):
        flip = -1 if prop.kind in ("winner", "margin") and not v.bet.yes else 1
        lo, hi = sorted((flip * f["low"], flip * f["high"]))
        st.markdown("Projected **{:.1f}** {}. Eight games in ten should land between **{:.0f}** and **{:.0f}**.".format(flip * f["mean"], unit, lo, hi))
    if f["windows"]:
        st.dataframe(ui.window_table(f["windows"], ""), hide_index=True, width="stretch")
        if f["whose"]:
            st.caption("{} games.".format(g.names.get(f["whose"], f["whose"])))
        st.dataframe(ui.log_table(f["log"], f["role"]), hide_index=True, width="stretch")
    if prop.kind == "player":
        meet = f["meetings"]
        st.caption("Against this opponent: " + ("cleared it in {} of {} games on file ({}). Not used in the forecast.".format(
            sum(m["won"] for m in meet), len(meet), "; ".join("{}: {:g}".format(ui.day(m["ts"]), m["value"]) for m in meet[-4:])) if meet else "no games on file."))
    for s in v.scenarios:
        st.markdown("**If {} plays:** {} to win, {}. **If not:** {}, {}.".format(
            esc(s["name"]), pct(s["active"]["p"]), verdict(s["active"]), pct(s["out"]["p"]), verdict(s["out"])))
    if v.view.benchmark is not None:
        st.markdown("**Sportsbook check:** {}, {}.".format(pct(v.view.benchmark), esc(v.view.benchmark_text)))
    if len(v.prices) > 1:
        st.markdown("**Same contract elsewhere:** " + "; ".join("{} {} with fees".format(x.listing.venue_name, cents(x.evaluation.all_in)) for x in v.prices
                                                                 if x.evaluation.all_in is not None) + ".")
    if v.also:
        st.markdown("**Nearby lines that also clear the price:** " + esc("; ".join(v.also[:5])) + ".")
    st.markdown("**How it settles:** " + ". ".join(v.bet.terms.describe()) + ".")
    with st.popover("Venue's own rules"):
        st.text(v.best.listing.rules or "Not provided")


def show_parlays(out: ScanResult) -> None:
    """Quoted combinations that are not buys, then combinations nobody is offering."""
    if not out.settings.search_parlays or not any(g.views for g in out.games):
        return
    st.subheader("Parlays")
    info, leads = out.parlay_info, [p for p in out.quoted if p.label == "Model lead"]
    if info.get("error"):
        st.warning("The search for live combos failed: {}.".format(esc(info["error"])), icon=":material/cloud_off:")
    elif info:
        st.caption("Searched {:,} Kalshi combos listed in the last {} minutes{}: {:,} on these games, {:,} with a live offer. Polymarket US shows "
                   "combo prices only after sign-in, so none are included.".format(
                       info["searched"], info["minutes"], "" if info["complete"] else " (the list was longer than the search limit)",
                       info["in_games"], info["with_offer"]))
    for p in leads:
        parlay_card(out, p)
    if not leads and not any(p.label == "Buy" for p in out.quoted):
        rest = [p for p in out.quoted if p.evaluation and p.evaluation.avg_price][:2]
        st.info("**No quoted parlay qualifies.**" + (" The closest {}:".format("is" if len(rest) == 1 else "are") if rest else ""), icon=":material/block:")
        for p in rest:
            parlay_card(out, p)
    if out.ideas:
        st.markdown("##### Unpriced ideas")
        st.caption("The model likes these together, but nobody is publicly offering the exact combination. On Kalshi you can build one and ask for a quote.")
        for p in out.ideas[:IDEA_CARDS]:
            parlay_card(out, p)
        if out.ideas[IDEA_CARDS:]:
            with st.expander(count(len(out.ideas) - IDEA_CARDS, "more idea").capitalize()):
                for p in out.ideas[IDEA_CARDS:]:
                    parlay_card(out, p)


def parlay_card(out: ScanResult, p) -> None:
    with st.container(border=True):
        st.markdown("**{}** · {} legs · {}".format(p.label, len(p.legs), p.scope))
        st.markdown("\n".join("- {} ({}, {} on its own){}".format(
            esc(leg.text), esc(leg.game.title), pct(leg.p), " [{}]({})".format(leg.listing.venue_name, leg.listing.url) if leg.listing else "") for leg in p.legs))
        j, ev = p.joint, p.evaluation
        if j is None:
            st.caption("No joint chance: {}.".format(esc(p.reason)))
            return
        priced = ev is not None and ev.avg_price is not None
        wins = dict(label="All legs win", value=pct(j.p), help="Range {} to {}. Multiplying the legs would give {}.".format(
            pct(j.low), pct(j.high), pct(j.product)))
        if priced:
            a, b, c, d, e = st.columns(5)
            a.metric("Price now", cents(ev.avg_price), help="{} each with fees for {:,} contracts.".format(cents(ev.all_in), ev.qty))
            b.metric("Buy up to", cents(p.worth), help="Above this price, pass.")
            c.metric(**wins)
            d.metric("Break-even", pct(ev.break_even))
            e.metric("Expected net" if p.label == "Buy" else "Net if the model is right", cents(ev.net, sign=True),
                     help="Per $1 contract after fees. {} at the low end of the range.".format(cents(ev.net_low, sign=True)))
        else:
            a, b, c = st.columns(3)
            strict = out.settings.require_support
            a.metric("Highest price worth considering", cents(p.limit(strict)) if p.limit(strict) is not None else "Nothing",
                     help="Takes each leg at what it sells for alone and adds the simulated link between them. Above this, only the model would call it a good price."
                     if strict else "On the model's numbers, at the low end of the range.")
            b.metric("If the model is right", cents(p.worth), help="The same limit using the model's own chance for each leg, at the low end of its range.")
            c.metric(**wins)
        st.html(ui.range_bar(j.low, j.p, j.high, ev.break_even if priced else None, is_dark()))
        lines = ["**Biggest dependency:** {}.".format(esc(j.dependency))]
        if priced and p.reason:
            lines.append("**Check against the legs:** {}.".format(esc(p.reason)) if p.label in ("Buy", "Model lead") else "**Why not:** {}.".format(esc(p.reason)))
        st.markdown("  \n".join(lines))
        if p.listing is not None:
            st.caption("Kalshi combo {}. Quoted {}. If any leg is voided, Kalshi settles the whole combo at its own fair price.".format(
                esc(p.listing.market_id), ui.quoted_at(p.listing.quote)))


VENUE_LINK = st.column_config.LinkColumn("Venue", display_text=r"https://(?:www\.)?(\w+)\.")
CENTS = st.column_config.NumberColumn(format="%.1f¢")
WHOLE = st.column_config.NumberColumn(format="%.0f%%")


def pick_table(picks) -> None:
    rows = []
    for p in picks:
        ev, v = p.view.best.evaluation, p.view
        hundred = lambda x: None if x is None else 100 * x
        rows.append({"Bet": v.text, "Game": "{} at {}".format(p.game.game.away.code, p.game.game.home.code), "Venue": v.best.listing.url,
                     "Price now": hundred(ev.avg_price), "Buy up to": hundred(ev.max_buy), "Model": 100 * v.view.p, "Break-even": hundred(ev.break_even),
                     "Low-end net": hundred(ev.net_low), "Verdict": "Lead" if ev.is_buy else ev.label})
    st.dataframe(pd.DataFrame(rows), hide_index=True, width="stretch", column_config={
        "Bet": st.column_config.TextColumn(width=300), "Venue": VENUE_LINK, "Price now": CENTS, "Buy up to": CENTS, "Model": WHOLE, "Break-even": WHOLE,
        "Low-end net": st.column_config.NumberColumn(format="%.1f¢", help="What the bet makes or loses per contract, after fees, at the low end of the model's range.")})


# -- one matchup --------------------------------------------------------------------------------
def matchup(engine: Engine, out: ScanResult, g: GameScan) -> None:
    game = g.game
    with st.expander("{}, {}".format(game.title, fmt_et(game.start))):
        for note in game.notes:
            st.caption(esc(note) + ".")
        st.caption("Teams and start time confirmed by {}. {}".format(", ".join(game.verified_by), game.place))
        if g.error:
            st.error("No forecast: {}.".format(esc(g.error.rstrip("."))))
            return
        tabs = st.tabs(["Compare venues", "Game forecast", "Players", "Head to head", "Lineup changes", "Sources"])
        with tabs[0]:
            compare(out, g)
        with tabs[1]:
            forecast_tab(engine, g)
        with tabs[2]:
            players_tab(g)
        with tabs[3]:
            st.markdown("{}.".format(esc(g.head.summary)))
            if g.head.rows:
                st.caption(esc(g.head.same) + ".")
                st.dataframe(pd.DataFrame([{"Date": ui.day(r["ts"]), "Score": "{} {}, {} {}".format(r["away"], r["as_"], r["home"], r["hs"]), **(
                    {"Quarterbacks (away / home)": r["quarterbacks"], "Head coaches (away / home)": r["coaches"]} if "quarterbacks" in r else
                    {"Tonight's minutes that were there": pct(r["overlap"])})} for r in reversed(g.head.rows)]), hide_index=True, width="stretch")
        with tabs[4]:
            lineup_tab(engine, out, g)
        with tabs[5]:
            st.dataframe(ui.feed_table(g.status), hide_index=True, width="stretch", column_config={"Link": st.column_config.LinkColumn("Link", display_text="Open")})
            for venue, reasons in g.unsupported.items():
                if reasons:
                    st.caption("{} markets left out: {}.".format(VENUES[venue], "; ".join("{} ({:,})".format(esc(k), n) for k, n in reasons.items())))


def compare(out: ScanResult, g: GameScan) -> None:
    kinds = {"Game lines": lambda p: p.kind in ("winner", "margin", "total"), "Team totals": lambda p: p.kind == "team_total",
             "Player props": lambda p: p.kind == "player"}
    a, b, c = st.columns([2, 2, 1], vertical_alignment="bottom")
    kind = a.segmented_control("Markets", list(kinds), default="Game lines", key="kind" + g.game.game_id) or "Game lines"
    find = b.text_input("Find", key="find" + g.game.game_id, placeholder="Player, team or stat")
    both = c.checkbox("On both venues", key="both" + g.game.game_id)
    views = [v for v in g.views if kinds[kind](v.bet.prop) and find.lower() in v.text.lower() and (not both or len({x.listing.venue for x in v.prices}) > 1)]
    if not views:
        st.info("No markets match.")
        return
    if kind == "Player props":
        views.sort(key=lambda v: (g.names.get(v.bet.prop.subject, ""), v.bet.prop.stat, v.bet.prop.threshold, not v.bet.yes))
    else:                                              # the most even lines first, with both sides together
        order = {"winner": 0, "margin": 1, "total": 2, "team_total": 3}
        views.sort(key=lambda v: (order[v.bet.prop.kind], v.bet.prop.subject, round(abs(v.view.p - 0.5), 2), v.bet.prop.threshold, not v.bet.yes))
    venues = [x for x in VENUES if x in g.links]
    frame = ui.compare_table(views[:600], venues)
    st.dataframe(frame, hide_index=True, width="stretch", column_config={
        "Buy up to": CENTS, "Model": WHOLE, "Link": VENUE_LINK, "Bet": st.column_config.TextColumn(width=240)})
    st.caption("Prices are per contract, with fees in brackets. Each row is one exact contract: same line, period, overtime and sit-out rules. Contracts that "
               "settle differently get their own rows. 'Top price only' means the full order book was not checked.")


def forecast_tab(engine: Engine, g: GameScan) -> None:
    game, sim = g.game, g.forecaster.sim
    h, a = game.home, game.away
    x, y, z = st.columns(3)
    x.metric("Projected score", "{} {:.0f}, {} {:.0f}".format(h.code, sim.home.mean(), a.code, sim.away.mean()))
    win = g.forecaster.view(Bet(Prop(game.league, game.game_id, "winner", 1), True, Terms(tie="half" if game.league == "NFL" else "n/a")))
    y.metric("{} win".format(h.nickname), pct(win.p), help="Range {} to {}".format(pct(win.model_low), pct(win.high)))
    z.metric("Projected total", "{:.1f}".format(sim.total.mean()))
    st.markdown("\n".join("- **{}:** {}".format(esc(k), esc(v)) for k, v in explain.drivers(game, g.ctx, g.weather)))
    season = int(g.ctx.game["season"])
    st.dataframe(pd.concat([explain.team_form(g.model, game.league, t.code, g.before, season) for t in (h, a)]), hide_index=True, width="stretch")
    if g.benchmarks:
        st.markdown("**Sportsbook benchmark** (never an input to the forecast): " + "; ".join(
            "{} = {} with the margin removed".format(esc(b.line), pct(b.prob)) for b in g.benchmarks[:4]) + ".")
    for note in g.bench_notes:
        st.caption(esc(note))
    st.caption("Model {}, seed {}, inputs {}. The same inputs and seed always give the same forecast.".format(g.model.version, engine.settings.seed, g.inputs_hash))


def players_tab(g: GameScan) -> None:
    sim, league = g.forecaster.sim, g.game.league
    ids = sorted(sim.info, key=lambda k: (sim.info[k].team, -sim.info[k].features.get("minutes", 100 * sim.info[k].features.get("snap_share", 0))))
    pid = st.selectbox("Player", ids, format_func=lambda k: "{} ({})".format(sim.info[k].name, sim.info[k].team), key="player" + g.game.game_id)
    info, f = sim.info[pid], sim.info[pid].features
    if info.status:
        st.caption("{}. The model puts the chance to play at {}.".format(esc(info.status), pct(info.play_prob)))
    if league == "NFL":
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
    else:
        pieces = ["{:.0f} minutes ({:.0f} recently)".format(f["minutes"], f["recent_minutes"]), "{:.1f} shots per 36 minutes".format(f["shots_per_36"]),
                  "{} of the team's points".format(pct(f["share_of_points"])), "{:.2f} points per shot".format(f["points_per_shot"])]
    st.markdown("**Opportunity first:** " + "; ".join(pieces) + ".")
    mask = sim.active[pid]
    rows = []
    for stat, x in sim.players[pid].items():
        q = pd.Series(x[mask].ravel())
        rows.append({"Stat": STATS[stat].capitalize(), "Projected": round(float(q.mean()), 2), "Low (1 in 10)": float(q.quantile(0.1)), "High (1 in 10)": float(q.quantile(0.9))})
    st.dataframe(pd.DataFrame(rows), hide_index=True, width="stretch", column_config={"Projected": st.column_config.NumberColumn(format="%.1f")})
    a, b = st.columns(2)
    stats = [s for s in sim.players[pid] if s not in ("double_double", "triple_double")]
    stat = a.selectbox("Check a line", stats, format_func=lambda s: STATS[s].capitalize(), key="stat" + g.game.game_id)
    k = b.number_input("This many or more", 1, 600, max(int(round(float(sim.players[pid][stat][mask].mean()))), 1), key="line{}{}{}".format(g.game.game_id, pid, stat))
    prop = Prop(league, g.game.game_id, "player", int(k), pid, stat)
    view = g.forecaster.view(Bet(prop, True, Terms(absent="fair_price", td_scope="all" if stat == "touchdowns" else "n/a")))
    st.markdown("Model: **{}** ({} to {}) for {} or more.".format(pct(view.p), pct(view.model_low), pct(view.high), int(k)))
    log, _ = explain.prop_log(g.model, prop, g.game.home.code, g.game.away.code, True, g.before)
    if len(log):
        role = explain.role_columns(prop)
        st.dataframe(ui.window_table(explain.windows(log, int(g.ctx.game["season"]), role), ""), hide_index=True, width="stretch")
        st.dataframe(ui.log_table(log, role), hide_index=True, width="stretch")


def lineup_tab(engine: Engine, out: ScanResult, g: GameScan) -> None:
    open_ = g.uncertain + g.unlisted
    if open_:
        st.dataframe(pd.DataFrame([{"Player": u["name"], "Team": u["team"], "Status": u["status"], "Props": (u.get("props") or "open").capitalize(),
                                    "Chance to play used": pct(u["play"]), "Note": u.get("note", "")} for u in open_]),
                     hide_index=True, width="stretch")
    else:
        st.caption("No regular is listed as uncertain.")
    names = {r["id"]: "{} ({})".format(r["name"], side.code) for side in (g.ctx.home, g.ctx.away) for r in side.players}
    had = st.session_state.get("overrides", {})
    with st.form("lineup" + g.game.game_id, border=False):
        outs = st.multiselect("Mark as out", list(names), [k for k in names if had.get(k) == "out"], format_func=names.get)
        ins = st.multiselect("Mark as playing", list(names), [k for k in names if had.get(k) == "active"], format_func=names.get)
        if st.form_submit_button("Rescan with these changes"):
            new = {k: v for k, v in had.items() if k not in names}
            new.update({k: "out" for k in outs}, **{k: "active" for k in ins if k not in outs})
            st.session_state["overrides"] = new
            run(engine, out.resolved, [])
            st.rerun()


# -- track record -------------------------------------------------------------------------------
KINDS = {"single": "Buy", "lead": "Model lead", "far lead": "Lead set aside", "parlay": "Parlay buy", "parlay lead": "Parlay lead", "idea": "Unpriced idea"}
PERCENTS = st.column_config.NumberColumn(format="%.1f%%")


def track_tab(engine: Engine) -> None:
    st.subheader("Your saved picks")
    if st.button("Grade finished games"):
        with st.spinner("Reading settlements"):
            got = track.grade(engine.store, engine.client)
            lines = track.grade_forecasts(engine.store, engine)
        st.toast("Settled {} picks and graded {:,} forecasts. {} still open.".format(got["settled"], lines, got["open"]))
    rec = track.record(engine.store)
    if not len(rec["picks"]):
        st.caption("Nothing saved yet. Every scan saves its picks, forecasts and quotes before the game starts.")
    else:
        st.caption("{:,} settled, {:,} waiting for results. Each bet counts once, at the first price saved before the game. Returns use the recorded "
                   "price, size and fees, so ideas without a live price never get one.".format(rec["settled"], rec["open"]))
        if len(rec["returns"]):
            paper_table("Type", rec["returns"]["type"].map(KINDS), rec["returns"])
            paper_table("Model's chance", rec["by_chance"]["chance"], rec["by_chance"])
        f = rec["picks"]
        st.dataframe(pd.DataFrame({"Saved": [fmt_et(pd.Timestamp(x).to_pydatetime()) for x in f["made_at"]], "Type": f["type"].map(KINDS), "Bet": f["bet"],
                                   "Venue": f["venue"].map(VENUES).fillna(""), "Price": 100 * f["avg_price"].astype(float), "Model": 100 * f["p"].astype(float),
                                   "Result": f["result"].fillna("open"), "Profit": f["pnl"].astype(float)}).iloc[::-1], hide_index=True, width="stretch",
                     column_config={"Price": st.column_config.NumberColumn(format="%.1f¢"), "Model": st.column_config.NumberColumn(format="%.0f%%"),
                                    "Profit": st.column_config.NumberColumn(format="dollar")})
    if rec["forecast_count"]:
        st.markdown("**How often saved forecasts came true** ({:,} graded lines)".format(rec["forecast_count"]))
        st.altair_chart(ui.reliability_chart(rec["forecasts"], is_dark(), "count"), use_container_width=True, theme=None)
        ui_reliability(rec["forecasts"].rename(columns={"count": "lines"}))
    price_test(engine.calib)
    backtest(engine.calib)


def paper_table(name: str, labels: pd.Series, t: pd.DataFrame) -> None:
    st.dataframe(pd.DataFrame({name: labels, "Bets": t["bets"], "Model said": 100 * t["model"], "Needed to break even": 100 * t["needed"], "Won": 100 * t["won"],
                               "Cost": t["cost"], "Profit after fees": t["profit"], "Return": 100 * t["return"]}), hide_index=True, width="stretch",
                 column_config=dict({k: PERCENTS for k in ("Model said", "Needed to break even", "Won", "Return")},
                                    **{k: st.column_config.NumberColumn(format="dollar") for k in ("Cost", "Profit after fees")}))


def ui_reliability(frame: pd.DataFrame) -> None:
    """The numbers behind a calibration chart."""
    with st.expander("Numbers behind the chart"):
        st.dataframe(pd.DataFrame({"Forecast": frame["bucket"], "Average forecast": 100 * frame["forecast"], "Happened": 100 * frame["actual"], "Lines": frame["lines"]}),
                     hide_index=True, width="stretch", column_config={k: PERCENTS for k in ("Average forecast", "Happened")})


def price_test(calib: Calibration) -> None:
    """The app's own rule on past games, at the prices Kalshi showed before each one."""
    tests = [(league, calib.price_test(league)) for league in ("NFL", "NBA")]
    tests = [(league, t) for league, t in tests if t]
    if not tests:
        return
    st.subheader("Test against real Kalshi prices")
    st.markdown("Each past game was forecast from what was known before it, then the rule this app uses was applied to the prices Kalshi showed "
                "{} hours before the start. A pick pays off when **Won** is higher than **Needed to break even**, which includes fees.".format(tests[0][1]["hours"]))
    rows = []
    for league, t in tests:
        rows.append(("{}, all picks".format(league), t["picks"]))
        rows += [("{}, model {} above break-even".format(league, gap_size(g)), g) for g in t["gaps"]]
    percents = {k: PERCENTS for k in ("Model said", "Low end", "Needed to break even", "Won", "Give or take")}
    st.dataframe(pd.DataFrame([{"Picks": name, "Count": r["picks"], "Games": r["games"], "Model said": 100 * r["model"], "Low end": 100 * r["low"],
                                "Needed to break even": 100 * r["needed"], "Won": 100 * r["won"], "Give or take": 100 * r["se"]} for name, r in rows]),
                 hide_index=True, width="stretch", column_config=percents)
    for league, t in tests:
        st.caption("{}: {:,} games, {}. Kalshi's own prices were {} than the model (average squared error {:.3f} against {:.3f}, over {:,} contracts).".format(
            league, t["games"], t["period"], "closer" if t["market_brier"] < t["model_brier"] else "further off", t["market_brier"], t["model_brier"], t["contracts"]))
    with st.expander("By market"):
        table = [{"Market": "{} {}".format(league, name.replace("_", " ")), "Count": r["picks"], "Needed to break even": 100 * r["needed"], "Won": 100 * r["won"],
                  "Give or take": 100 * r["se"], "Beats the price": "Yes" if r["proven"] else "Not shown"} for league, t in tests for name, r in t["families"].items()]
        st.dataframe(pd.DataFrame(table), hide_index=True, width="stretch", column_config=percents)
        st.caption("A market counts as beating the price only with 50 or more picks in 30 or more games, and only if the result holds up after allowing "
                   "for luck across this many markets. Then its picks can be labeled Buy without a sportsbook check.")
    st.caption("Kalshi's history has prices but not how many contracts were on offer, so this shows win rates and no past returns.")


def backtest(calib: Calibration) -> None:
    raw = calib.raw
    if not raw.get("reliability"):
        st.info("No backtest on file. Run `python -m sportscan.cli calibrate`.")
        return
    st.subheader("Forecasts on games after the training period")
    cols = st.columns(2)
    for col, league in zip(cols, ("NFL", "NBA")):
        p, frame = raw["periods"][league], pd.DataFrame(raw["reliability"][league])
        with col:
            st.markdown("**{}**: {:,} games, {:,} lines".format(league, p["test_games"], p["test_lines"]))
            st.altair_chart(ui.reliability_chart(frame, is_dark(), "lines"), use_container_width=True, theme=None)
            st.caption("Tuned on {}. Tested on {}.".format(p["tuned_on"], p["tested_on"]))
            ui_reliability(frame)
    c = raw.get("closing_line", {}).get("NFL")
    if c:
        st.markdown("**Against sportsbook closing lines** (lower is better, {} NFL games)".format(c["games"]))
        st.dataframe(pd.DataFrame([["Winner (average squared error)", "{:.4f}".format(c["model_brier"]), "{:.4f}".format(c["book_brier"])],
                                   ["Margin (typical miss, points)", "{:.2f}".format(c["model_margin_rmse"]), "{:.2f}".format(c["book_margin_rmse"])],
                                   ["Total (typical miss, points)", "{:.2f}".format(c["model_total_rmse"]), "{:.2f}".format(c["book_total_rmse"])]],
                                  columns=["Error", "This model", "Sportsbooks"]), hide_index=True)
    gaps = [r for r in raw.get("disagreement", {}).get("NFL", []) if r.get("actual") is not None]
    if gaps:
        st.markdown("**When the model disagreed with sportsbooks** (NFL game lines, {})".format(raw["disagreement"]["seasons"]))
        st.dataframe(pd.DataFrame([{"Model higher by": "{:.0f}+ points".format(100 * r["gap"]), "Bets": r["bets"], "Model said": 100 * r["model"],
                                    "Sportsbooks said": 100 * r["book"], "Happened": 100 * r["actual"]} for r in gaps]), hide_index=True,
                     column_config={k: PERCENTS for k in ("Model said", "Sportsbooks said", "Happened")})
    with st.expander("By market"):
        rows = [{"Market": k.replace(":", " ").replace("_", " "), "Games": v.get("test_games"), "Lines": v.get("test_lines"), "Average forecast": 100 * v["test_forecast"],
                 "Happened": 100 * v["test_actual"], "Squared error": v["test_brier"], "Error of always guessing the average": v["test_baseline"],
                 "Added to ranges": 100 * v["error"]} for k, v in raw["families"].items() if "test_forecast" in v]
        st.dataframe(pd.DataFrame(rows), hide_index=True, width="stretch", column_config=dict(
            {k: PERCENTS for k in ("Average forecast", "Happened", "Added to ranges")},
            **{k: st.column_config.NumberColumn(format="%.4f") for k in ("Squared error", "Error of always guessing the average")}))


def main() -> None:
    engine = get_engine()
    st.html(STYLE)
    st.title("Sports betting research")
    sidebar(engine)
    scan, record_ = st.tabs(["Scan", "Track record"])
    with scan:
        scan_form(engine)
        if "result" in st.session_state:
            show_result(engine, st.session_state["result"])
    with record_:
        track_tab(engine)


main()

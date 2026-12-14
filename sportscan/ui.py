"""Display helpers for the Streamlit app: number formats, the range bar, and the calibration chart."""
from __future__ import annotations

import html
from typing import Dict, List, Optional

import altair as alt
import pandas as pd

from .explain import PERCENT, Window
from .feeds.base import VENUES, FeedStatus
from .timeutil import age_text, et, fmt_et

# One blue, stepped for each background; everything else is neutral ink.
INK = {False: dict(mark="#257de0", wash="rgba(37,125,224,0.16)", surface="#ffffff", text="#191919", quiet="#666666", grid="#e6e6e6"),
       True: dict(mark="#338ced", wash="rgba(51,140,237,0.24)", surface="#0e1117", text="#efefef", quiet="#9c9c9c", grid="#33363d")}


def cents(x: Optional[float], sign: bool = False) -> str:
    """0.465 -> '46.5¢'"""
    if x is None:
        return "none"
    text = ("{:+.1f}" if sign else "{:.1f}").format(100 * x)
    return (text[:-2] if text.endswith(".0") else text) + "¢"


def pct(x: Optional[float], digits: int = 0) -> str:
    return "none" if x is None else "{:.{}f}%".format(100 * x, digits)


def dollars(x: float, sign: bool = False) -> str:
    mark = "-" if x < 0 else "+" if sign else ""
    return "{}${:,.2f}".format(mark, abs(x))


def quoted_at(quote) -> str:
    return "{} ({})".format(fmt_et(quote.fetched_at, with_date=False, seconds=True), age_text(quote.fetched_at)) if quote else "no quote"


def range_bar(low: float, p: float, high: float, need: Optional[float], dark: bool) -> str:
    """Model range as a band, the forecast as a dot, and the break-even chance as a dashed line."""
    c = INK[dark]
    x = lambda v: "{:.1f}%".format(100 * min(max(v, 0.0), 1.0))
    parts = ['<div role="img" aria-label="Model {}, range {} to {}{}" style="position:relative;height:38px;margin:2px 8px 0 8px;'
             'font:12px/1.2 sans-serif;color:{}">'.format(pct(p), pct(low), pct(high), ", break-even {}".format(pct(need)) if need is not None else "",
                                                          c["quiet"]),
             '<div style="position:absolute;left:0;right:0;top:10px;height:1px;background:{}"></div>'.format(c["grid"]),
             '<div style="position:absolute;left:{};width:{};top:5px;height:11px;border-radius:4px;background:{}"></div>'.format(
                 x(low), "{:.1f}%".format(100 * max(high - low, 0.004)), c["wash"]),
             '<div title="Model {}" style="position:absolute;left:calc({} - 6px);top:4px;width:9px;height:9px;border-radius:50%;'
             'background:{};border:2px solid {}"></div>'.format(pct(p), x(p), c["mark"], c["surface"])]
    if need is not None:
        side = "right:calc(100% - {} + 5px)".format(x(need)) if need > 0.5 else "left:calc({} + 5px)".format(x(need))
        parts.append('<div style="position:absolute;left:{};top:0;height:34px;border-left:1.5px dashed {}"></div>'.format(x(need), c["quiet"]))
        parts.append('<div style="position:absolute;{};top:22px;white-space:nowrap">break-even {}</div>'.format(side, pct(need)))
    return "".join(parts) + "</div>"


def reliability_chart(frame: pd.DataFrame, dark: bool, count: str) -> alt.LayerChart:
    """Forecast chance against how often it happened. On the dashed line is perfect."""
    c = INK[dark]
    f = frame.rename(columns={count: "n"})
    axis = alt.Axis(format="%", values=[0, 0.25, 0.5, 0.75, 1], gridColor=c["grid"], domainColor=c["grid"], tickColor=c["grid"],
                    labelColor=c["quiet"], titleColor=c["quiet"], titleFontWeight="normal")
    scale = alt.Scale(domain=[0, 1])
    line = alt.Chart(pd.DataFrame({"x": [0, 1], "y": [0, 1]})).mark_line(strokeDash=[6, 4], strokeWidth=1.5, color=c["quiet"]).encode(
        x=alt.X("x:Q", scale=scale, axis=axis, title="Forecast chance"), y=alt.Y("y:Q", scale=scale, axis=axis, title="How often it happened"))
    tip = [alt.Tooltip("bucket:N", title="Forecast"), alt.Tooltip("forecast:Q", title="Average forecast", format=".1%"),
           alt.Tooltip("actual:Q", title="Happened", format=".1%"), alt.Tooltip("n:Q", title="Lines", format=",")]
    path = alt.Chart(f).mark_line(strokeWidth=2, color=c["mark"], strokeJoin="round", strokeCap="round").encode(x="forecast:Q", y="actual:Q")
    dots = alt.Chart(f).mark_circle(size=90, color=c["mark"], opacity=1, stroke=c["surface"], strokeWidth=2).encode(
        x="forecast:Q", y="actual:Q", tooltip=tip)
    return alt.layer(line, path, dots).properties(height=280).configure_view(strokeWidth=0).configure(background="transparent")


def window_table(windows: List[Window], need: str) -> pd.DataFrame:
    rows = []
    for w in windows:
        row = {"Games": w.label, "Played": w.games}
        for k, v in w.role.items():
            row[k] = pct(v) if k in PERCENT else "{:.1f}".format(v)
        row["Average"] = "{:.1f}".format(w.average)
        row["Cleared this line"] = "{} of {} ({})".format(w.cleared, w.games, pct(w.rate))
        rows.append(row)
    return pd.DataFrame(rows)


def log_table(log: pd.DataFrame, role: List[str], n: int = 10) -> pd.DataFrame:
    f = log.tail(n).iloc[::-1]
    out = pd.DataFrame({"Date": [day(t) for t in f["ts"]], "Opponent": [("vs " if h else "at ") + str(o) for h, o in zip(f["home"], f["opp"])]})
    for c in role:
        if c in f:
            out[c] = [pct(v) if c in PERCENT else "{:.0f}".format(v) for v in f[c]]
    out["Result"] = ["{:g}".format(v) for v in f["value"]]
    out["Cleared"] = ["Yes" if w else "No" for w in f["won"]]
    return out


def day(ts: int) -> str:
    d = pd.Timestamp(int(ts), tz="UTC").tz_convert("America/New_York")
    return "{} {}, {}".format(d.strftime("%b"), d.day, d.year)


def feed_table(status: List[FeedStatus]) -> pd.DataFrame:
    return pd.DataFrame([{"Feed": s.name, "Status": ("Old copy" if s.stale else "Worked") if s.ok else "Missing", "Detail": s.detail,
                          "Used for": s.used_for, "Source updated": fmt_et(s.source_updated_at) if s.source_updated_at else "",
                          "Fetched": fmt_et(s.fetched_at, with_date=False) if s.fetched_at else "", "Link": s.url or None} for s in status])


def compare_table(views, venue_order: List[str]) -> pd.DataFrame:
    """One row per exact contract, so prices on a row always settle the same way."""
    rows = []
    for v in views:
        row: Dict[str, object] = {"Bet": v.text, "Model": 100 * v.view.p, "Range": "{:.0f} to {:.0f}%".format(100 * v.view.low, 100 * v.view.high)}
        costs = {}
        for venue in venue_order:
            name = VENUES[venue]
            found = min((x for x in v.prices if x.listing.venue == venue), key=lambda x: x.evaluation.all_in or 9.0, default=None)
            ev = found.evaluation if found else None
            row[name] = ""
            if ev and ev.all_in is not None:
                costs[name] = ev.all_in
                row[name] = "{} ({})".format(cents(ev.avg_price), cents(ev.all_in))
        best = v.best
        if len(venue_order) > 1:
            row["Cheaper at"] = min(costs, key=costs.get) if len(costs) > 1 else ""
        row["Buy up to"] = 100 * best.evaluation.max_buy if best and best.evaluation.max_buy is not None else None
        row["Verdict"] = verdict(v, best)
        row["Link"] = best.listing.url if best else None
        rows.append(row)
    return pd.DataFrame(rows)


def verdict(v, best) -> str:
    if best is None:
        return ""
    if not best.evaluation.is_buy:
        return best.evaluation.label
    return "Top price only" if not best.live else "Buy" if v.backing else "Clears on the model"


def esc(text: str) -> str:
    """Plain text that Streamlit's markdown will not reinterpret."""
    out = html.escape(str(text), quote=False)
    for ch in ("$", "*", "_", "~", "[", "]", "`"):
        out = out.replace(ch, "\\" + ch)
    return out


def clock(value) -> str:
    return et(value).strftime("%I:%M %p").lstrip("0") + " ET"

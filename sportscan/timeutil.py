"""Time helpers. Everything is stored in UTC and shown in US Eastern time."""
from __future__ import annotations

import datetime as dt
from typing import Optional
from zoneinfo import ZoneInfo

ET = ZoneInfo("America/New_York")
UTC = dt.timezone.utc


def utcnow() -> dt.datetime:
    return dt.datetime.now(UTC)


def parse_iso(value) -> Optional[dt.datetime]:
    """Parse an ISO timestamp into an aware UTC datetime. Returns None if it is unusable."""
    if value is None:
        return None
    if isinstance(value, dt.datetime):
        return value.astimezone(UTC) if value.tzinfo else value.replace(tzinfo=UTC)
    text = str(value).strip()
    if not text or text.lower() in ("nan", "nat", "none"):
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    # Python 3.9 only accepts 3 or 6 fractional digits.
    if "." in text:
        head, _, tail = text.partition(".")
        digits = ""
        rest = ""
        for i, ch in enumerate(tail):
            if ch.isdigit():
                digits += ch
            else:
                rest = tail[i:]
                break
        text = head + "." + (digits + "000000")[:6] + rest
    try:
        out = dt.datetime.fromisoformat(text)
    except ValueError:
        return None
    return out.astimezone(UTC) if out.tzinfo else out.replace(tzinfo=UTC)


def iso(value: Optional[dt.datetime]) -> Optional[str]:
    return value.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ") if value else None


def et(value: dt.datetime) -> dt.datetime:
    return value.astimezone(ET)


def fmt_et(value: Optional[dt.datetime], with_date: bool = True, seconds: bool = False) -> str:
    """'Mon Dec 14, 8:15 PM ET'"""
    if value is None:
        return "time unknown"
    local = et(value)
    clock = local.strftime("%I:%M:%S %p" if seconds else "%I:%M %p").lstrip("0")
    if not with_date:
        return clock + " ET"
    return "{} {}, {} ET".format(local.strftime("%a %b"), local.day, clock)


def age_text(value: Optional[dt.datetime], now: Optional[dt.datetime] = None) -> str:
    if value is None:
        return "unknown age"
    secs = int(((now or utcnow()) - value).total_seconds())
    if secs < 0:
        return "just now"
    if secs < 90:
        return "{}s ago".format(secs)
    if secs < 5400:
        return "{} min ago".format(round(secs / 60))
    if secs < 172800:
        return "{} h ago".format(round(secs / 3600))
    return "{} days ago".format(round(secs / 86400))

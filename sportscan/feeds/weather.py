"""Kickoff weather for outdoor NFL games from Open-Meteo (CC-BY-4.0, no key)."""
from __future__ import annotations

import datetime as dt
from typing import Optional, Tuple

from ..http import Client, FetchError
from ..timeutil import parse_iso, utcnow
from .base import FeedStatus, Game

URL = "https://api.open-meteo.com/v1/forecast"
NAME = "Kickoff weather (Open-Meteo)"


def kickoff_weather(client: Client, game: Game) -> Tuple[Optional[dict], Optional[FeedStatus]]:
    """Average of the three hours from kickoff, in mph, °F and inches."""
    roof = str(game.extra.get("roof") or "")
    if game.league != "NFL" or roof in ("dome", "closed"):
        return None, None
    if game.neutral or game.home.lat is None:
        return None, FeedStatus(NAME, False, "Neutral-site game: no stadium location on file", used_for="Wind effect on scoring")
    if game.start - utcnow() > dt.timedelta(days=15):
        return None, FeedStatus(NAME, False, "Kickoff is too far ahead for a forecast", used_for="Wind effect on scoring")
    day = game.start.date()
    try:
        got = client.get_json(URL, {
            "latitude": game.home.lat, "longitude": game.home.lon, "timezone": "UTC",
            "hourly": "temperature_2m,precipitation,precipitation_probability,wind_speed_10m,wind_gusts_10m",
            "temperature_unit": "fahrenheit", "wind_speed_unit": "mph", "precipitation_unit": "inch",
            "start_date": day.isoformat(), "end_date": (day + dt.timedelta(days=1)).isoformat()}, max_age=1800)
        hourly = got.json()["hourly"]
    except (FetchError, KeyError) as exc:
        reason = exc.reason if isinstance(exc, FetchError) else "Unexpected response"
        return None, FeedStatus(NAME, False, reason, URL, used_for="Wind effect on scoring")
    start = game.start.replace(minute=0, second=0, microsecond=0)
    pick = [i for i, t in enumerate(hourly["time"]) if start <= parse_iso(t) < start + dt.timedelta(hours=3)]
    if not pick:
        return None, FeedStatus(NAME, False, "No forecast for the kickoff hours", URL, used_for="Wind effect on scoring")
    mean = lambda k: sum(float(hourly[k][i] or 0) for i in pick) / len(pick)
    out = {"wind": mean("wind_speed_10m"), "gust": max(float(hourly["wind_gusts_10m"][i] or 0) for i in pick),
           "temp": mean("temperature_2m"), "rain_chance": max(float(hourly["precipitation_probability"][i] or 0) for i in pick),
           "rain": mean("precipitation") * len(pick)}
    detail = "{:.0f}°F, wind {:.0f} mph (gusts {:.0f}), {:.0f}% chance of rain".format(
        out["temp"], out["wind"], out["gust"], out["rain_chance"])
    if roof not in ("outdoors", "open") and roof:
        detail += "; roof status not announced"
    return out, FeedStatus(NAME, True, detail, got.url, got.fetched_at, used_for="Wind effect on scoring")

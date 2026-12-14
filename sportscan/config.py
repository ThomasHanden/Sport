"""Paths and user settings. Settings persist in data/settings.json."""
from __future__ import annotations

import json
import os
from dataclasses import asdict, dataclass, fields
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("SPORTSCAN_DATA") or ROOT / "data")
CACHE_DIR = DATA_DIR / "cache"
DB_PATH = DATA_DIR / "sportscan.sqlite3"
SETTINGS_PATH = DATA_DIR / "settings.json"
CALIBRATION_PATH = ROOT / "sportscan" / "models" / "calibration.json"

POLYMARKET_VENUES = {
    "us": "Polymarket US",
    "international": "Polymarket International",
    "off": "Don't use Polymarket",
}

# Taker coefficients from docs.polymarket.us/fees.md (checked Dec 13, 2026).
POLYMARKET_US_TIERS = {
    "App, under $10k in 30 days": 0.11,
    "App, $10k to $50k": 0.10,
    "App, $50k to $250k": 0.09,
    "App over $250k, API, or first 7 days": 0.0695,
}


@dataclass
class Settings:
    use_kalshi: bool = True
    polymarket_venue: str = "us"
    quantity: int = 100
    # Dollars of net return per $1 contract the LOW end of the range must clear.
    min_edge: float = 0.02
    # 1.2816 standard deviations each way is an 80% range.
    range_z: float = 1.2816
    # Also require the de-vigged sportsbook number, when there is one, to clear the edge.
    benchmark_guard: bool = True
    # Call a bet a Buy only when sportsbook odds or a winning record against past prices backs the model up.
    # Off, anything that clears the edge on the model alone is a Buy.
    require_support: bool = True
    # Model leads further than this above their break-even chance are set aside. In the tests against past Kalshi
    # prices, picks like that lost money in both leagues.
    max_lead_gap: float = 0.20
    # 'direct' = account opened on Kalshi itself, 'broker' = through an FCM or partner app.
    kalshi_member: str = "direct"
    polymarket_us_theta: float = 0.11
    # Strength draws x games simulated per draw. Many draws keep the simulation's own noise near half a point.
    draws: int = 1600
    sims_per_draw: int = 40
    seed: int = 20260901
    # A pick this far above the exchange's own midpoint gets a "check the news" flag.
    market_gap_flag: float = 0.12
    search_parlays: bool = True
    parlay_lookback_minutes: int = 60
    parlay_max_pages: int = 80
    parlay_min_contracts: int = 10
    lookahead_days: int = 14

    @property
    def polymarket_enabled(self) -> bool:
        return self.polymarket_venue in ("us", "international")

    @property
    def range_label(self) -> str:
        known = {1.0: "68%", 1.2816: "80%", 1.6449: "90%", 1.96: "95%"}
        return known.get(round(self.range_z, 4), "{:.2f} sd".format(self.range_z))

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, raw: dict) -> "Settings":
        known = {f.name for f in fields(cls)}
        out = cls(**{k: v for k, v in (raw or {}).items() if k in known})
        out.validate()
        return out

    def validate(self) -> None:
        if self.polymarket_venue not in POLYMARKET_VENUES:
            raise ValueError("polymarket_venue must be one of: " + ", ".join(POLYMARKET_VENUES))
        if self.kalshi_member not in ("direct", "broker"):
            raise ValueError("kalshi_member must be 'direct' or 'broker'")
        if self.quantity < 1:
            raise ValueError("quantity must be at least 1")
        if not 0 <= self.min_edge < 1:
            raise ValueError("min_edge is dollars per contract, between 0 and 1")


def load_settings() -> Settings:
    try:
        return Settings.from_dict(json.loads(SETTINGS_PATH.read_text()))
    except (OSError, ValueError, TypeError):
        return Settings()


def save_settings(settings: Settings) -> None:
    settings.validate()
    SETTINGS_PATH.parent.mkdir(parents=True, exist_ok=True)
    SETTINGS_PATH.write_text(json.dumps(settings.to_dict(), indent=2))


def odds_api_key() -> str:
    """Optional. Read from the environment only, so it is never written to disk by this app."""
    return os.environ.get("ODDS_API_KEY", "").strip()

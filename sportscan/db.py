"""SQLite storage: what was forecast, at what price, when, and what happened.

A row only counts toward the track record if it was saved before the game started.
"""
from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Iterable, List

from .config import DB_PATH

SCHEMA = """
CREATE TABLE IF NOT EXISTS scans (
    scan_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, input TEXT NOT NULL, settings TEXT NOT NULL, app_version TEXT);
CREATE TABLE IF NOT EXISTS scan_matchups (
    scan_id TEXT NOT NULL, line TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, game_key TEXT);
CREATE TABLE IF NOT EXISTS games (
    game_key TEXT PRIMARY KEY, league TEXT, home TEXT, away TEXT, start_utc TEXT NOT NULL, title TEXT, sources TEXT);
CREATE TABLE IF NOT EXISTS feed_log (
    scan_id TEXT NOT NULL, game_key TEXT, feed TEXT, ok INTEGER, detail TEXT, url TEXT, fetched_at TEXT,
    source_updated_at TEXT, stale INTEGER);
CREATE TABLE IF NOT EXISTS forecasts (
    scan_id TEXT NOT NULL, game_key TEXT NOT NULL, made_at TEXT NOT NULL, kind TEXT, subject TEXT, stat TEXT,
    threshold INTEGER, p_yes REAL, p_low REAL, p_high REAL, play_prob REAL, half REAL, model TEXT, seed INTEGER,
    inputs_hash TEXT, label TEXT, outcome REAL);
CREATE INDEX IF NOT EXISTS ix_forecasts ON forecasts (game_key, kind, subject, stat, threshold);
CREATE TABLE IF NOT EXISTS quotes (
    quote_id INTEGER PRIMARY KEY, scan_id TEXT NOT NULL, game_key TEXT NOT NULL, venue TEXT, market_id TEXT, side TEXT,
    fetched_at TEXT, best_ask REAL, bid REAL, depth REAL, full_book INTEGER, book TEXT);
CREATE INDEX IF NOT EXISTS ix_quotes ON quotes (game_key, venue, market_id);
CREATE TABLE IF NOT EXISTS picks (
    pick_id INTEGER PRIMARY KEY, scan_id TEXT NOT NULL, game_key TEXT NOT NULL, made_at TEXT NOT NULL, start_utc TEXT NOT NULL,
    type TEXT NOT NULL, label TEXT NOT NULL, bet TEXT, venue TEXT, market_id TEXT, side TEXT, url TEXT, qty INTEGER,
    filled REAL, avg_price REAL, fee REAL, p REAL, p_low REAL, p_high REAL, net REAL, net_low REAL, max_buy REAL,
    quote_time TEXT, legs TEXT, family TEXT, settled_at TEXT, payout REAL, pnl REAL, result TEXT);
CREATE INDEX IF NOT EXISTS ix_picks ON picks (settled_at, start_utc);
"""


class Store:
    def __init__(self, path: Path = DB_PATH):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.open() as con:
            con.executescript(SCHEMA)

    @contextmanager
    def open(self):
        con = sqlite3.connect(str(self.path), timeout=30)
        con.row_factory = sqlite3.Row
        try:
            con.execute("PRAGMA journal_mode=WAL")
            yield con
            con.commit()
        finally:
            con.close()

    def insert(self, table: str, rows: Iterable[dict]) -> int:
        rows = list(rows)
        if not rows:
            return 0
        cols = list(rows[0])
        sql = "INSERT OR REPLACE INTO {} ({}) VALUES ({})".format(table, ",".join(cols), ",".join("?" * len(cols)))
        with self.open() as con:
            con.executemany(sql, [[_plain(r[c]) for c in cols] for r in rows])
        return len(rows)

    def query(self, sql: str, args: tuple = ()) -> List[dict]:
        with self.open() as con:
            return [dict(r) for r in con.execute(sql, args)]

    def execute(self, sql: str, args: tuple = ()) -> None:
        with self.open() as con:
            con.execute(sql, args)


def _plain(value):
    if isinstance(value, (dict, list, tuple)):
        return json.dumps(value, default=str)
    if isinstance(value, bool):
        return int(value)
    if hasattr(value, "item"):
        return value.item()
    return value

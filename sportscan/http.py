"""GET-only HTTP client.

This is the app's only route to the network. It has no method that can place an order, request a
quote or change anything on an exchange, and it refuses hosts that are not on the list below.
"""
from __future__ import annotations

import datetime as dt
import email.utils
import hashlib
import json
import random
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Optional
from urllib.parse import urlencode, urljoin, urlsplit

import requests

from .config import CACHE_DIR
from .timeutil import iso, parse_iso, utcnow

USER_AGENT = "sports-research/1.0 (read-only)"

# host -> most requests per second we allow ourselves
ALLOWED_HOSTS = {
    "external-api.kalshi.com": 12.0,
    "gateway.polymarket.us": 18.0,
    "gamma-api.polymarket.com": 8.0,
    "clob.polymarket.com": 12.0,
    "github.com": 5.0,
    "objects.githubusercontent.com": 10.0,
    "release-assets.githubusercontent.com": 10.0,
    "api.open-meteo.com": 5.0,
    "api.the-odds-api.com": 3.0,
}
RETRY_STATUS = {429, 500, 502, 503, 504}
REDIRECTS = {301, 302, 303, 307, 308}


class FetchError(Exception):
    """A request that failed after retries. `reason` is safe to show in the UI."""

    def __init__(self, url: str, reason: str, status: Optional[int] = None):
        self.url = redact(url)
        self.reason = reason
        self.status = status
        super().__init__("{} ({})".format(reason, urlsplit(url).netloc))


def redact(url: str) -> str:
    """Never log an API key."""
    if "apiKey=" not in url:
        return url
    head, _, tail = url.partition("apiKey=")
    rest = tail.partition("&")
    return head + "apiKey=REDACTED" + ("&" + rest[2] if rest[2] else "")


@dataclass
class Fetched:
    url: str
    body: bytes
    fetched_at: dt.datetime
    source_updated_at: Optional[dt.datetime] = None
    from_cache: bool = False
    stale: bool = False
    note: str = ""

    def json(self) -> Any:
        return json.loads(self.body.decode("utf-8"))


class _Limiter:
    def __init__(self, pace: float = 1.0) -> None:
        self._lock = threading.Lock()
        self._next: Dict[str, float] = {}
        self._pace = pace

    def wait(self, host: str, weight: float = 1.0) -> None:
        """Hold the caller until its turn. A request the host charges more for takes up more of the line."""
        gap = weight / (ALLOWED_HOSTS.get(host, 1.0) * self._pace)
        with self._lock:
            now = time.monotonic()
            slot = max(now, self._next.get(host, 0.0))
            self._next[host] = slot + gap
        if slot > now:
            time.sleep(slot - now)


def _http_date(value: Optional[str]) -> Optional[dt.datetime]:
    if not value:
        return None
    try:
        parsed = email.utils.parsedate_to_datetime(value)
    except (TypeError, ValueError):
        return None
    return parsed.astimezone(dt.timezone.utc) if parsed.tzinfo else parsed.replace(tzinfo=dt.timezone.utc)


class Client:
    def __init__(self, cache_dir: Path = CACHE_DIR, retries: int = 5, timeout: float = 30.0, pace: float = 1.0):
        self.cache_dir = Path(cache_dir)
        self.retries = retries
        self.timeout = timeout
        self._limiter = _Limiter(pace)                  # below 1 for long jobs, so they stay well under the limits
        self._local = threading.local()

    # -- transport ---------------------------------------------------------------------------
    def _session(self) -> requests.Session:
        if not hasattr(self._local, "session"):
            self._local.session = requests.Session()
        return self._local.session

    def _send(self, url: str, headers: Dict[str, str], weight: float = 1.0) -> requests.Response:
        """One GET, following redirects by hand so every hop is checked against the host list."""
        for _ in range(6):
            parts = urlsplit(url)
            if parts.scheme != "https" or parts.netloc not in ALLOWED_HOSTS:
                raise FetchError(url, "Blocked: {} is not an approved host".format(parts.netloc or "URL"))
            self._limiter.wait(parts.netloc, weight)
            resp = self._session().get(url, headers=headers, timeout=self.timeout, allow_redirects=False)
            if resp.status_code in REDIRECTS and resp.headers.get("Location"):
                url = urljoin(url, resp.headers["Location"])
                continue
            return resp
        raise FetchError(url, "Too many redirects")

    def _get(self, url: str, headers: Dict[str, str], weight: float = 1.0) -> requests.Response:
        delay = 0.6
        reason = "No response"
        status: Optional[int] = None
        for attempt in range(self.retries):
            try:
                resp = self._send(url, headers, weight)
            except requests.exceptions.Timeout:
                reason, status = "Timed out", None
            except requests.exceptions.SSLError:
                reason, status = "Secure connection failed", None
            except requests.exceptions.RequestException:
                reason, status = "Could not connect", None
            else:
                if resp.status_code not in RETRY_STATUS:
                    return resp
                status = resp.status_code
                reason = "Rate limited (429)" if status == 429 else "Server error ({})".format(status)
                wait = resp.headers.get("Retry-After", "")
                if wait.isdigit():
                    delay = max(delay, min(float(wait), 20.0))
            if attempt + 1 < self.retries:
                time.sleep(delay + random.random() * 0.4 * delay)
                delay = min(delay * 2.0, 12.0)
        raise FetchError(url, reason + " after {} tries".format(self.retries), status)

    # -- public API --------------------------------------------------------------------------
    def get_json(self, url: str, params: Optional[dict] = None, max_age: float = 0.0,
                 headers: Optional[dict] = None, weight: float = 1.0) -> Fetched:
        if params:
            url = url + "?" + urlencode({k: v for k, v in params.items() if v is not None}, doseq=True)
        base = {"User-Agent": USER_AGENT, "Accept": "application/json"}
        base.update(headers or {})
        if max_age > 0:
            out = self.get_file(url, max_age=max_age, headers=base)
        else:
            resp = self._get(url, base, weight)
            if resp.status_code != 200:
                raise FetchError(url, "HTTP {}".format(resp.status_code), resp.status_code)
            out = Fetched(redact(url), resp.content, utcnow(), _http_date(resp.headers.get("Last-Modified")))
        try:
            out.json()
        except ValueError:
            raise FetchError(url, "The response was not valid JSON")
        return out

    def _paths(self, url: str):
        key = hashlib.sha1(url.encode("utf-8")).hexdigest()
        return self.cache_dir / (key + ".bin"), self.cache_dir / (key + ".json")

    def get_file(self, url: str, max_age: float, headers: Optional[dict] = None) -> Fetched:
        """Fetch with a disk cache. If the source is down, returns the old copy marked stale."""
        body_path, meta_path = self._paths(url)
        meta: dict = {}
        if body_path.exists() and meta_path.exists():
            try:
                meta = json.loads(meta_path.read_text())
            except ValueError:
                meta = {}
        fetched_at = parse_iso(meta.get("fetched_at"))
        if fetched_at and (utcnow() - fetched_at).total_seconds() < max_age:
            return Fetched(redact(url), body_path.read_bytes(), fetched_at,
                           parse_iso(meta.get("source_updated_at")), from_cache=True)
        send = {"User-Agent": USER_AGENT}
        send.update(headers or {})
        if fetched_at and meta.get("etag"):
            send["If-None-Match"] = meta["etag"]
        try:
            resp = self._get(url, send)
            if resp.status_code not in (200, 304):
                raise FetchError(url, "HTTP {}".format(resp.status_code), resp.status_code)
        except FetchError as exc:
            # 404 means the file does not exist, so an old copy would be misleading.
            if fetched_at and exc.status != 404:
                return Fetched(redact(url), body_path.read_bytes(), fetched_at,
                               parse_iso(meta.get("source_updated_at")), from_cache=True, stale=True,
                               note="{}; using the copy from {}".format(exc.reason, meta["fetched_at"]))
            raise
        now = utcnow()
        if resp.status_code == 304:
            meta["fetched_at"] = iso(now)
            meta_path.write_text(json.dumps(meta))
            return Fetched(redact(url), body_path.read_bytes(), now,
                           parse_iso(meta.get("source_updated_at")), from_cache=True)
        updated = _http_date(resp.headers.get("Last-Modified"))
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        tmp = body_path.with_suffix(".tmp{}".format(threading.get_ident()))
        tmp.write_bytes(resp.content)
        tmp.replace(body_path)
        meta_path.write_text(json.dumps({
            "url": redact(url), "fetched_at": iso(now), "etag": resp.headers.get("ETag"),
            "source_updated_at": iso(updated), "bytes": len(resp.content),
        }))
        return Fetched(redact(url), resp.content, now, updated)

"""The app can only read, only from approved hosts, and it degrades instead of crashing."""
import json
import re
from pathlib import Path

import pytest
import requests

from sportscan import http
from sportscan.http import Client, FetchError

ROOT = Path(__file__).resolve().parent.parent
CODE = [ROOT / "app.py"] + sorted((ROOT / "sportscan").rglob("*.py"))


class Reply:
    def __init__(self, status=200, body=b"{}", **headers):
        self.status_code, self.content, self.headers = status, body, headers


@pytest.fixture
def client(tmp_path, monkeypatch):
    c = Client(tmp_path, retries=2)
    monkeypatch.setattr(http.time, "sleep", lambda s: None)
    c.calls, c.replies = [], []

    def get(url, **kw):
        c.calls.append(url)
        r = c.replies.pop(0)
        if isinstance(r, Exception):
            raise r
        return r
    monkeypatch.setattr(c, "_session", lambda: type("S", (), {"get": staticmethod(get)})())
    return c


# -- read-only ----------------------------------------------------------------------------------
def test_no_code_can_write_to_an_exchange():
    for path in CODE:
        text = path.read_text()
        assert not re.search(r"\.(post|put|patch|delete)\(", text), path
        assert not re.search(r"method\s*=\s*['\"](POST|PUT|PATCH|DELETE)", text), path


def test_the_models_never_read_the_clock():
    """A forecast depends on the data and the seed, so scanning again a minute later gives the same numbers."""
    for name in ("nfl", "nba", "common"):
        text = (ROOT / "sportscan" / "models" / (name + ".py")).read_text()
        assert not re.search(r"utcnow|\.now\(|today\(|time\.time", text), name


def test_only_the_client_touches_the_network():
    for path in CODE:
        if path.name != "http.py":
            assert not re.search(r"^\s*(import|from)\s+(requests|urllib\.request|httpx|aiohttp|socket|websocket)", path.read_text(), re.M), path


def test_the_client_has_no_way_to_send_data():
    public = [n for n in dir(Client) if not n.startswith("_")]
    assert public == ["get_file", "get_json"]


@pytest.mark.parametrize("url", ["https://example.com/x", "http://external-api.kalshi.com/x", "https://kalshi.com.evil.test/x"])
def test_other_hosts_are_refused(client, url):
    with pytest.raises(FetchError, match="not an approved host"):
        client.get_json(url)
    assert not client.calls


def test_redirects_are_checked_too(client):
    client.replies = [Reply(302, Location="https://example.com/elsewhere")]
    with pytest.raises(FetchError, match="not an approved host"):
        client.get_json("https://github.com/file")
    assert len(client.calls) == 1


# -- failures -----------------------------------------------------------------------------------
def test_it_retries_then_gives_a_plain_reason(client):
    client.replies = [Reply(503), Reply(503)]
    with pytest.raises(FetchError) as e:
        client.get_json("https://external-api.kalshi.com/x")
    assert e.value.reason == "Server error (503) after 2 tries" and len(client.calls) == 2


def test_a_dropped_connection_recovers(client):
    client.replies = [requests.exceptions.ConnectionError(), Reply(body=b'{"a": 1}')]
    assert client.get_json("https://external-api.kalshi.com/x").json() == {"a": 1}


def test_a_source_that_goes_down_falls_back_to_the_saved_copy_and_says_so(client):
    url = "https://github.com/data.csv"
    client.replies = [Reply(body=b"old"), Reply(500), Reply(500)]
    assert client.get_file(url, max_age=0).body == b"old"
    again = client.get_file(url, max_age=0)
    assert again.body == b"old" and again.stale and "Server error" in again.note


def test_a_missing_file_is_not_papered_over(client):
    url = "https://github.com/data.csv"
    client.replies = [Reply(body=b"old"), Reply(404)]
    client.get_file(url, max_age=0)
    with pytest.raises(FetchError, match="404"):
        client.get_file(url, max_age=0)


def test_a_key_never_reaches_the_disk_or_an_error(client):
    url = "https://api.the-odds-api.com/v4/sports?apiKey=SECRET&x=1"
    client.replies = [Reply(body=b"[]"), Reply(401)]
    client.get_json(url, max_age=60)
    assert not any("SECRET" in p.read_text() for p in client.cache_dir.glob("*.json"))
    assert any("REDACTED" in json.loads(p.read_text())["url"] for p in client.cache_dir.glob("*.json"))
    with pytest.raises(FetchError) as e:
        client.get_json(url)
    assert "SECRET" not in str(e.value) and "SECRET" not in e.value.url

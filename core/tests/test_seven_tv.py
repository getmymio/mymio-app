import asyncio
import copy
import json
import threading
from urllib.error import HTTPError, URLError

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from mymio_heart import seven_tv as tv
from mymio_heart.storage import Store

ID = "01FCY771D800007PQ2DF3GDTN6"
SET = "01HKQT8EWR000ESSWF3625XCS4"


def emote(name="KEKW", identifier=ID, **overrides):
    return {"id": identifier, "name": name, "data": {"id": identifier, "animated": True,
        "host": {"url": f"//cdn.7tv.app/emote/{identifier}",
                 "files": [{"name": "2x.webp", "static_name": "2x_static.webp", "size": 2000}]}}, **overrides}


def document(name="Global Emotes", values=None):
    return {"id": SET, "name": name, "emotes": [emote()] if values is None else values}


@pytest.fixture
def client(tmp_path):
    app = FastAPI()
    app.state.store = Store(tmp_path)
    app.include_router(tv.router)
    with TestClient(app) as client:
        yield client


@pytest.mark.parametrize("value,expected", [
    ("global", "global"), (" Global ", "global"), ("a" * 24, "a" * 24), (SET.lower(), SET),
    (f"https://7tv.app/emote-sets/{SET}", SET), (f"https://7tv.io/emote-sets/{SET}/", SET),
    (f"https://api.7tv.app/v3/emote-sets/{SET}", SET),
    (f"https://7tv.app/emote-sets/{SET}#emotes", SET),
])
def test_source_parser_supports_current_ulid_and_legacy_set_links(value, expected):
    assert tv.source_id(value) == expected


@pytest.mark.parametrize("value", [
    "http://7tv.app/emote-sets/" + SET, "https://evil.test/emote-sets/" + SET,
    "https://7tv.app.evil.test/emote-sets/" + SET, "https://user@7tv.app/emote-sets/" + SET,
    "https://7tv.app:8443/emote-sets/" + SET, "https://7tv.app/emote-sets/" + SET + "?token=secret",
    "https://7tv.app/users/" + SET, "https://7tv.app/emote-sets/../" + SET,
    "https://7tv.app/emote-sets/%2f" + SET, "https://7tv.app\\@evil.test/emote-sets/" + SET,
    "file:///etc/passwd", "127.0.0.1", "not-a-set", "Z" * 26,
])
def test_arbitrary_targets_and_private_urls_are_rejected(value):
    with pytest.raises(ValueError):
        tv.source_id(value)


def test_get_is_offline_and_does_not_create_settings_or_cache(client, monkeypatch):
    store = client.app.state.store
    before = store.path.read_bytes()
    monkeypatch.setattr(tv, "fetch_set", lambda *_: pytest.fail("GET fetched remote metadata"))
    result = client.get("/api/donation-analysis/7tv")
    assert result.status_code == 200 and result.json()["emotes"] == []
    assert tv.KEY not in store.data and store.path.read_bytes() == before


def test_sync_stores_safe_cache_with_channel_alias_priority_and_offline_restart(client, monkeypatch):
    calls = []
    def fetch(identifier, deadline, cancelled):
        calls.append(identifier)
        return document("Globals", [emote("KEKW"), emote("GlobalOnly")]) if identifier == "global" else document("My stream", [emote("KEKW", "a" * 24), emote("CustomOnly")])
    monkeypatch.setattr(tv, "fetch_set", fetch)
    response = client.post("/api/donation-analysis/7tv/sync", json={"source": f"https://7tv.app/emote-sets/{SET}"})
    assert response.status_code == 200
    value = response.json()
    assert calls == ["global", SET] and value["count"] == 3
    assert {item["name"]: item for item in value["emotes"]}["KEKW"]["id"] == "a" * 24
    assert value["emotes"][0]["static_url"].endswith("/2x_static.webp")
    restored = Store(client.app.state.store.root)
    assert tv.cached_snapshot(restored)["count"] == 3
    assert tv.cached_emotes(restored)["CustomOnly"]["animated"] is True
    assert restored.data["profiles"] == restored.data["jobs"] == []


@pytest.mark.parametrize("mutation", [
    {"data": {"id": ID, "animated": True, "host": {"url": "https://evil.test/emote/" + ID, "files": [{"name": "2x.webp"}]}}},
    {"name": "KE KW"}, {"name": "\x00KEKW"},
    {"data": {"id": ID, "host": {"url": "//cdn.7tv.app/emote/" + ID, "files": [{"name": "../evil.svg"}]}}},
    {"data": {"id": "a" * 24, "host": {"url": "//cdn.7tv.app/emote/" + ID, "files": [{"name": "2x.webp"}]}}},
    {"data": {"id": ID, "host": {"url": "//cdn.7tv.app/emote/" + "a" * 24, "files": [{"name": "2x.webp"}]}}},
])
def test_unsafe_or_mismatched_images_cannot_reach_cached_emotes(client, monkeypatch, mutation):
    monkeypatch.setattr(tv, "fetch_set", lambda *_: document(values=[emote(**mutation)]))
    response = client.post("/api/donation-analysis/7tv/sync", json={"source": "global"})
    assert response.status_code == 200 and response.json()["count"] == 0


@pytest.mark.parametrize("error,status", [(HTTPError("https://api.7tv.app/", 404, "Not found", {}, None), 502),
    (URLError("offline"), 503), (ValueError("Metadata missing"), 422)])
def test_source_failures_keep_previous_cache(client, monkeypatch, error, status):
    store = client.app.state.store
    saved = tv.empty_cache()
    store.data[tv.KEY] = saved
    store.save()
    before = store.path.read_bytes()
    def fail(*args):
        raise error
    monkeypatch.setattr(tv, "fetch_set", fail)
    response = client.post("/api/donation-analysis/7tv/sync", json={"source": "global"})
    assert response.status_code == status
    assert store.data[tv.KEY] is saved and store.path.read_bytes() == before


def test_failed_persistence_rolls_back_cache(client, monkeypatch):
    store = client.app.state.store
    monkeypatch.setattr(tv, "fetch_set", lambda *_: document())
    before = copy.deepcopy(store.data)
    monkeypatch.setattr(store, "save", lambda: (_ for _ in ()).throw(OSError("disk full")))
    response = client.post("/api/donation-analysis/7tv/sync", json={"source": "global"})
    assert response.status_code == 503 and store.data == before


def test_set_bound_is_reported_and_custom_emotes_kept_first(monkeypatch):
    monkeypatch.setattr(tv, "MAX_EMOTES", 2)
    monkeypatch.setattr(tv, "fetch_set", lambda identifier, *_: document(values=[emote("A"), emote("B")]) if identifier == "global" else document("Custom", [emote("C"), emote("D")]))
    result = tv.inspect_sets(tv.SyncRequest(source=SET), threading.Event())
    assert [item["name"] for item in result["emotes"]] == ["C", "D"]
    assert result["truncated"] is True


def test_wrong_returned_set_identity_preserves_previous_cache(client, monkeypatch):
    store = client.app.state.store
    store.data[tv.KEY] = tv.empty_cache()
    store.save()
    before = store.path.read_bytes()
    monkeypatch.setattr(tv, "fetch_set", lambda *_: {**document(), "id": "b" * 24})
    response = client.post("/api/donation-analysis/7tv/sync", json={"source": SET, "include_global": False})
    assert response.status_code == 422 and "different emote set" in response.json()["detail"]
    assert store.path.read_bytes() == before


def test_legacy_object_id_matches_current_ulid_serialization(monkeypatch):
    legacy, current = "62cdd34e72a832540de95857", "01G7T02T5G00075A1JAG6YJP2Q"
    assert tv._canonical_id(legacy) == tv._canonical_id(current)
    monkeypatch.setattr(tv, "fetch_set", lambda *_: {**document(), "id": current})
    result = tv.inspect_sets(tv.SyncRequest(source=legacy, include_global=False), threading.Event())
    assert result["set_id"] == current and result["count"] == 1


def test_redirects_are_not_followed_to_arbitrary_targets():
    with pytest.raises(ValueError, match="redirected"):
        tv._NoRedirect().redirect_request(None, None, 302, "Redirect", {}, "http://127.0.0.1/private")


def test_matching_snapshots_only_exact_visible_tokens():
    safe = tv._emote(emote())
    assert tv.matched_emotes("KEKW! wow KEKWers. KEKW", {"KEKW": safe}) == [safe]
    assert tv.matched_emotes("xKEKW KEKWx KEKW_ ąKEKW KEKWę", [safe]) == []
    assert tv.matched_emotes("Unknown", [safe]) == []


def test_cancelled_sync_joins_worker_and_never_commits(tmp_path, monkeypatch):
    async def exercise():
        app = FastAPI()
        app.state.store = Store(tmp_path)
        started, finished = threading.Event(), threading.Event()
        def inspect(payload, cancelled):
            started.set()
            assert cancelled.wait(3)
            finished.set()
            return tv.empty_cache()
        monkeypatch.setattr(tv, "inspect_sets", inspect)
        request = type("Request", (), {"app": app})()
        task = asyncio.create_task(tv.synchronize(tv.SyncRequest(source="global"), request))
        assert await asyncio.to_thread(started.wait, 3)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert finished.is_set() and tv.KEY not in app.state.store.data
        assert app.state.store._seven_tv_sync_lock.acquire(blocking=False)
    asyncio.run(exercise())

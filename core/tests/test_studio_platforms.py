import asyncio
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import httpx
import pytest

from mymio_heart.kick_chat import KickChatControl
from mymio_heart.launchpad_twitch import TwitchControl
from mymio_heart import studio_platforms as studio


def session(*scopes):
    return SimpleNamespace(login="owner", user_id="42", scopes=set(scopes))


def test_studio_permission_upgrades_preserve_active_live_channels_and_tools():
    async def scenario():
        twitch_account = {"user_id":"42","client_id":"app","login":"owner","scopes":["user:read:chat"],"expires_in":3600}
        async def twitch_api(*args):
            return 200, dict(twitch_account)
        twitch = TwitchControl(twitch_api)
        try:
            await twitch.connect("old")
            old = twitch._current()
            twitch_account.update(user_id="43",scopes=["channel:manage:clips","user:read:chat"])
            with pytest.raises(HTTPException, match="same channel"):
                await twitch.connect("new",studio_task="download")
            twitch_account.update(user_id="42",scopes=["channel:manage:clips"])
            with pytest.raises(HTTPException, match="user:read:chat"):
                await twitch.connect("new",studio_task="download")
            assert twitch._current() is old
            twitch_account.update(scopes=["user:read:chat"])
            with pytest.raises(HTTPException, match="download Twitch clips"):
                await twitch.connect("new",studio_task="download")
            twitch_account.update(scopes=["user:read:chat","editor:manage:clips"])
            assert (await twitch.connect("new",studio_task="download"))["capabilities"]["chat_read"]
        finally:
            await twitch.close()

        from time import time
        kick_account = {"active":True,"token_type":"user","scope":"user:read chat:write","exp":int(time())+3600}
        async def kick_api(method, host, path, headers):
            if path.endswith("introspect"):
                return 200, {"data":dict(kick_account)}
            return 200, {"data":[{"user_id":42,"name":"owner"}]}
        kick = KickChatControl(kick_api)
        await kick.connect("old")
        with pytest.raises(HTTPException, match="read your Kick broadcast"):
            await kick.connect("new",studio_task="kick")
        kick_account["scope"]="user:read channel:read"
        with pytest.raises(HTTPException, match="chat:write"):
            await kick.connect("new",studio_task="kick")
        assert kick.status()["capabilities"]["chat_send"]
        kick_account["scope"]+=" chat:write"
        assert (await kick.connect("new",studio_task="kick"))["capabilities"]["chat_send"]
        await kick.close()
    asyncio.run(scenario())


def test_clip_windows_and_marker_offsets_preserve_zero_and_omit_missing_media():
    requests = []

    async def helix(account, method, path, query, **options):
        requests.append((method, path, query))
        if path == "/clips":
            return [
                {"id": "Opening", "title": "The opener", "video_id": "123", "vod_offset": 0, "duration": 8.5},
                {"id": "Incomplete", "title": "Busy crowd", "video_id": "", "vod_offset": None},
            ]
        return [{"user_id": "another-editor", "videos": [{"video_id": "123", "markers": [
            {"id": "intro", "position_seconds": 0}, {"id": "bad", "position_seconds": -5}]}]}]

    async def scenario():
        clips = await studio.twitch_sources(session(), helix, "clips")
        assert [clip["start"] for clip in clips["clips"]] == [0, None]
        assert clips["clips"][0]["duration"] == 8.5 and not clips["can_download"]
        assert requests[0][2]["broadcaster_id"] == "42" and "started_at" in requests[0][2]
        basic = await studio.twitch_sources(session(), helix, "markers")
        assert basic["markers"] == [] and not basic["can_read_markers"] and len(requests) == 1
        library = await studio.twitch_sources(session("user:read:broadcast"), helix, "markers")
        assert library["markers"] == [{"id": "intro", "position": 0, "video_id": "123", "title": "Stream marker"}]

    asyncio.run(scenario())


def test_download_permission_identity_signed_urls_and_missing_archive():
    calls = []
    media = "https://production.assets.clips.twitchcdn.net/video.mp4?sig=example"

    async def helix(account, method, path, query, **options):
        calls.append((method, path, query))
        if path == "/streams/markers":
            raise HTTPException(404, "Missing archive")
        return [{"clip_id": "other", "landscape_download_url": media},
                {"clip_id": "Approved", "landscape_download_url": "https://twitchcdn.net.example/video",
                 "portrait_download_url": media}]

    async def scenario():
        with pytest.raises(HTTPException) as denied:
            await studio.twitch_sources(session(), helix, "download", "Approved")
        assert denied.value.status_code == 403 and not calls
        authorized = session("channel:manage:clips", "channel:manage:broadcast")
        assert await studio.twitch_sources(authorized, helix, "download", "Approved") == {"url": media}
        assert calls[0] == ("GET", "/clips/downloads", {"broadcaster_id": "42", "editor_id": "42", "clip_id": "Approved"})
        with pytest.raises(HTTPException) as missing:
            await studio.twitch_sources(authorized, helix, "download", "SomeoneElsesClip")
        assert missing.value.status_code == 404
        assert (await studio.twitch_sources(authorized, helix, "markers"))["markers"] == []

    asyncio.run(scenario())


def test_kick_only_exposes_editing_metadata_and_never_stream_key():
    calls = []

    async def upstream(account, method, path, query):
        calls.append(query)
        return {"data": [{"broadcaster_user_id": 42, "stream_title": "Our final", "category": {"name": "Chess"},
                          "stream": {"is_live": True, "key": "private-key", "url": "private-ingest-url",
                                     "start_time": "2026-11-28T15:00:00Z"}}]}

    async def scenario():
        account = session("user:read")
        account.user_id = 42
        assert (await studio.kick_sources(account, upstream))["broadcast"] is None and not calls
        account.scopes.add("channel:read")
        result = await studio.kick_sources(account, upstream)
        assert result["broadcast"]["category"] == "Chess" and result["broadcast"]["live"]
        assert "private-" not in str(result) and calls == [{"broadcaster_user_id": 42}]

    asyncio.run(scenario())


def test_library_routes_use_desktop_session_and_never_require_a_connection_for_local_editor():
    app = FastAPI()
    app.include_router(studio.router)
    app.state.launchpad_connection = SimpleNamespace(service=SimpleNamespace(twitch=TwitchControl(), kick=KickChatControl()))
    with TestClient(app, client=("127.0.0.1", 4000)) as local:
        for path in ("/twitch/clips", "/twitch/markers", "/kick"):
            r = local.get("/api/studio/platforms" + path)
            assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
            assert not r.json()["connected"]
        assert local.get("/api/studio/platforms/twitch/clips/Hello/download").status_code == 409
        assert local.get("/api/studio/platforms/twitch/clips/bad%20name/download").status_code == 422
    with TestClient(app, client=("192.168.0.54", 4000)) as remote:
        assert remote.get("/api/studio/platforms/kick").status_code == 403


def test_twitch_fallback_streams_only_authorized_clip_and_refuses_redirects_and_large_files(monkeypatch):
    app = FastAPI()
    app.include_router(studio.router)
    host = "production.assets.clips.twitchcdn.net"
    writes = []
    mode = "valid"

    async def resolve(collection, clip_id):
        writes.append((collection, clip_id))
        return {"url": "https://" + host + "/clip.mp4?signature=test"}
    app.state.launchpad_connection = SimpleNamespace(service=SimpleNamespace(twitch=SimpleNamespace(studio_sources=resolve)))

    def reply(request):
        assert request.url.host == host
        assert "authorization" not in request.headers and request.headers["Accept-Encoding"] == "identity"
        if mode == "redirect":
            return httpx.Response(302, headers={"Location": "http://localhost/a"})
        if mode == "large":
            return httpx.Response(200, headers={"content-type":"video/mp4", "content-length":str(studio.MAX_CLIP_BYTES + 1)}, content=b"")
        return httpx.Response(200, headers={"content-type":"video/mp4"}, content=b"approved clip")

    # Substitute only the CDN transport for this route. No real Twitch session or request.
    def cdn_client(**options):
        assert options["follow_redirects"] is False and options["trust_env"] is False
        return httpx.AsyncClient(transport=httpx.MockTransport(reply), **options)
    monkeypatch.setattr(studio, "httpx", SimpleNamespace(AsyncClient=cdn_client, Timeout=httpx.Timeout, HTTPError=httpx.HTTPError))
    path = "/api/studio/platforms/twitch/clips/OurClip/media"
    headers = {"X-Mymio-Launchpad": "1"}
    with TestClient(app, client=("127.0.0.1", 4000)) as local:
        assert local.get(path).status_code == 403 and not writes
        video = local.get(path, headers=headers)
        assert video.status_code == 200 and video.content == b"approved clip"
        assert video.headers["cache-control"] == "no-store" and "signature" not in video.text
        assert writes == [("download", "OurClip")]
        mode = "redirect"
        assert local.get(path, headers=headers).status_code == 502
        mode = "large"
        assert local.get(path, headers=headers).status_code == 413

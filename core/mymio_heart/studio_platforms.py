"""Official broadcaster API reads used by the desktop Studio source picker."""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone
from typing import Literal
from urllib.parse import urlsplit

import anyio
import httpx
from fastapi import APIRouter, HTTPException, Path, Request
from fastapi.responses import JSONResponse, StreamingResponse

from .launchpad_network import desktop_request


router = APIRouter(prefix="/api/studio/platforms")
CLIP_ID = r"[a-zA-Z0-9_-]{1,200}"
MARKER_SCOPES = {"user:read:broadcast", "channel:manage:broadcast"}
DOWNLOAD_SCOPES = {"channel:manage:clips", "editor:manage:clips"}
MAX_CLIP_BYTES = 160 * 1024 ** 2


def check_studio_connection(current, candidate, provider, purpose, capabilities):
    """Validate a Studio permission upgrade before touching the shared Live session."""
    requirements = {"markers": (MARKER_SCOPES, "read your Twitch markers"),
                    "download": (DOWNLOAD_SCOPES, "download Twitch clips"),
                    "kick": ({"channel:read"}, "read your Kick broadcast")}
    if current and candidate.user_id != current.user_id:
        raise HTTPException(409, f"Mymio Live is connected as {current.login}. Use a {provider} token for that same channel.")
    if purpose in requirements:
        scopes, label = requirements[purpose]
        if not candidate.scopes & scopes:
            raise HTTPException(403, f"This token needs permission to {label}. Include " + " or ".join(sorted(scopes)) + ".")
    if current:
        groups = [*capabilities.values(), *([MARKER_SCOPES, DOWNLOAD_SCOPES] if provider == "Twitch" else [{"channel:read"}])]
        missing = set().union(*(current.scopes & group for group in groups if current.scopes & group and not candidate.scopes & group))
        if missing:
            raise HTTPException(409, "This token would remove channel permissions. Your current connection is still active. "
                                "Include " + ", ".join(sorted(missing)) + " in the new token.")


def _text(value, size=200):
    return value.strip()[:size] if isinstance(value, str) else ""


def _rows(value, limit=50):
    return [row for row in value[:limit] if isinstance(row, dict)] if isinstance(value, list) else []


def _seconds(value):
    return value if type(value) in (int, float) and 0 <= value < 2**31 else None


def _media_url(value):
    if not isinstance(value, str) or len(value) > 8192:
        return None
    try:
        parts = urlsplit(value)
        host = parts.hostname or ""
        known_cdn = any(host == root or host.endswith("." + root) for root in ("twitchcdn.net", "twitch.tv", "ttvnw.net"))
        if parts.scheme == "https" and known_cdn and parts.port in (None, 443) and not parts.username and not parts.password:
            return value
    except ValueError:
        pass
    return None


def _clip(row):
    clip_id = _text(row.get("id"))
    if not re.fullmatch(CLIP_ID, clip_id):
        return None
    vod = _text(row.get("video_id"), 32)
    return {
        "id": clip_id, "title": _text(row.get("title")) or "Untitled clip",
        "url": "https://clips.twitch.tv/" + clip_id, "duration": _seconds(row.get("duration")),
        "views": max(0, row["view_count"]) if type(row.get("view_count")) is int else 0,
        "video_id": vod if vod.isascii() and vod.isdigit() else None,
        "start": _seconds(row.get("vod_offset")) if vod.isascii() and vod.isdigit() else None,
    }


def _markers(users):
    markers = []
    for user in users:
        for video in _rows(user.get("videos")):
            vod = _text(video.get("video_id"), 32)
            if not re.fullmatch(r"[0-9]+", vod):
                continue
            for item in _rows(video.get("markers")):
                position = _seconds(item.get("position_seconds"))
                key = _text(item.get("id"), 128)
                if position is not None and key:
                    markers.append({"id": key, "title": _text(item.get("description")) or "Stream marker",
                                    "video_id": vod, "position": position})
    return sorted(markers, key=lambda m: (m["video_id"], m["position"]))[:50]


async def twitch_sources(session, helix, collection, clip_id=None):
    if collection == "download":
        if not session:
            raise HTTPException(409, "Connect the Twitch channel in Studio first.")
        if not session.scopes & DOWNLOAD_SCOPES:
            raise HTTPException(403, "Reconnect Twitch with channel:manage:clips to download your clips.")
        rows = await helix(session, "GET", "/clips/downloads", {
            "broadcaster_id": session.user_id, "editor_id": session.user_id, "clip_id": clip_id,
        })
        for row in rows:
            if row.get("clip_id") == clip_id:
                url = _media_url(row.get("landscape_download_url")) or _media_url(row.get("portrait_download_url"))
                if url:
                    return {"url": url}
        raise HTTPException(404, "Twitch has no downloadable file for this clip. Open the clip or choose a local recording.")

    payload = {"connected": session is not None, "channel": session.login if session else None,
               "can_download": bool(session and session.scopes & DOWNLOAD_SCOPES),
               "can_read_markers": bool(session and session.scopes & MARKER_SCOPES), "clips": [], "markers": []}
    if not session:
        return payload
    if collection == "clips":
        now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
        last_week = now - timedelta(days=7)
        rows = await helix(session, "GET", "/clips", {"broadcaster_id": session.user_id, "first": 20,
                           "started_at": last_week.isoformat(), "ended_at": now.isoformat()})
        payload["clips"] = [clip for row in rows if (clip := _clip(row))]
    elif collection == "markers" and payload["can_read_markers"]:
        try:
            rows = await helix(session, "GET", "/streams/markers", {"user_id": session.user_id, "first": 50},
                               row_limit=50)
        except HTTPException as error:
            if error.status_code != 404:
                raise
        else:
            payload["markers"] = _markers(rows)
    return payload


async def kick_sources(session, kick_api):
    payload = {"connected": session is not None, "channel": session.login if session else None,
               "can_read_channel": bool(session and "channel:read" in session.scopes), "broadcast": None}
    if not payload["can_read_channel"]:
        return payload
    result = await kick_api(session, "GET", "/channels", {"broadcaster_user_id": session.user_id})
    rows = _rows(result.get("data"), 1)
    if rows and rows[0].get("broadcaster_user_id") == session.user_id:
        row = rows[0]
        stream = row.get("stream") if isinstance(row.get("stream"), dict) else {}
        category = row.get("category") if isinstance(row.get("category"), dict) else {}
        # Kick can also return the channel's stream key. Only send the editing fields.
        payload["broadcast"] = {"title": _text(row.get("stream_title")), "category": _text(category.get("name")),
                                "live": stream.get("is_live") is True, "started_at": _text(stream.get("start_time"), 50)}
    return payload


def _private(data):
    return JSONResponse(data, headers={"Cache-Control": "no-store"})


@router.get("/twitch/clips/{clip_id}/download")
async def twitch_download(request: Request, clip_id: str = Path(pattern="^" + CLIP_ID + "$")):
    service = desktop_request(request).service.twitch
    return _private(await service.studio_sources("download", clip_id=clip_id))


async def _stream_twitch_mp4(url):
    # This URL comes from the authenticated Helix clip lookup, not from the browser.
    if not _media_url(url):
        raise HTTPException(502, "Twitch did not return a supported clip download link.")
    client = httpx.AsyncClient(follow_redirects=False, trust_env=False, timeout=httpx.Timeout(20, connect=5))
    response = None

    async def close():
        with anyio.CancelScope(shield=True):
            try:
                if response is not None:
                    await response.aclose()
            finally:
                await client.aclose()

    try:
        response = await client.send(client.build_request("GET", url, headers={"Accept-Encoding": "identity"}), stream=True)
        media_type = response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if response.status_code != 200 or (media_type and media_type not in {"video/mp4", "application/octet-stream"}):
            raise HTTPException(502, "Twitch did not provide the clip file. Use Save MP4 if the link is available.")
        length = response.headers.get("content-length", "")
        encoded = response.headers.get("content-encoding", "identity").lower() != "identity"
        expected = int(length) if not encoded and re.fullmatch(r"[0-9]{1,20}", length) else None
        if expected is not None and expected > MAX_CLIP_BYTES:
            raise HTTPException(413, "This clip exceeds the 160 MiB transfer limit. Save the MP4 and open the file in Studio.")
    except BaseException as error:
        await close()
        if isinstance(error, httpx.HTTPError):
            raise HTTPException(502, "The Twitch download did not respond. Try again or use Save MP4.") from None
        raise

    async def stream():
        size = 0
        try:
            async for chunk in response.aiter_bytes(64 * 1024):
                size += len(chunk)
                if size > MAX_CLIP_BYTES:
                    raise RuntimeError("Twitch clip exceeds the transfer limit.")
                yield chunk
        finally:
            await close()

    headers = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
    if expected is not None:
        headers["Content-Length"] = str(expected)
    return StreamingResponse(stream(), media_type="video/mp4", headers=headers)


@router.get("/twitch/clips/{clip_id}/media")
async def twitch_clip_media(request: Request, clip_id: str = Path(pattern="^" + CLIP_ID + "$")):
    service = desktop_request(request, changing=True).service.twitch
    link = await service.studio_sources("download", clip_id=clip_id)
    return await _stream_twitch_mp4(link["url"])


@router.get("/twitch/{collection}")
async def twitch_library(collection: Literal["clips", "markers"], request: Request):
    return _private(await desktop_request(request).service.twitch.studio_sources(collection))


@router.get("/kick")
async def kick_library(request: Request):
    return _private(await desktop_request(request).service.kick.studio_sources())

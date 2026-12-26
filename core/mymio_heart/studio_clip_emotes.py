"""Freeze only used Twitch emotes into the chat snapshot, never the message text."""
from __future__ import annotations

import base64
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPException
from io import BytesIO
import json
import re
import threading
import time
from urllib.error import HTTPError
from urllib.request import Request, build_opener

from PIL import Image

from . import seven_tv
from .voice_import_source import ImportCancelled


MAX_ART = 256
MAX_IMAGE_BYTES = 512 * 1024
PREFIX = "data:image/png;base64,"


def _check(stop):
    if stop.is_set():
        raise ImportCancelled()


def _fetch(url, limit, stop, deadline):
    # Inputs are fixed API paths or seven_tv._emote validated CDN paths.
    _check(stop)
    left = deadline - time.monotonic()
    if left <= 0:
        raise TimeoutError
    request = Request(url, headers={"User-Agent": "Yap-Studio/1.0 Clip Farm"})
    with build_opener(seven_tv._NoRedirect()).open(request, timeout=min(5, left)) as response:
        data = bytearray()
        while True:
            _check(stop)
            if time.monotonic() >= deadline:
                raise TimeoutError
            piece = response.read(min(65536, limit + 1 - len(data)))
            if not piece:
                return data
            data.extend(piece)
            if len(data) > limit:
                raise ValueError("Oversize artwork response.")


def _catalog(channel, stop, deadline):
    url = "https://api.7tv.app/v3/" + ("users/twitch/" + channel if channel else "emote-sets/global")
    try:
        response = json.loads(_fetch(url, seven_tv.MAX_RESPONSE, stop, deadline))
        if channel:
            if str(response.get("id")) != channel:
                return None
            response = response.get("emote_set") or {"emotes": []}
        emotes = response.get("emotes")
        if not isinstance(emotes, list):
            return None
        return {item["name"]: item["static_url"] or item["url"]
                for record in emotes[:5000] if (item := seven_tv._emote(record))}
    except HTTPError as e:
        # Many channels have never set up a 7TV account.
        return {} if channel and e.code == 404 else None
    except (OSError, HTTPException, ValueError, AttributeError, TypeError, RecursionError):
        return None


def _decode(payload):
    if not isinstance(payload, str) or len(payload) > MAX_IMAGE_BYTES * 4 // 3 + 4:
        raise ValueError("Invalid emote image.")
    return base64.b64decode(payload, validate=True)


def _thumbnail(raw):
    # Never pass a remote image, animation, or arbitrary data URI to the browser.
    with Image.open(BytesIO(raw), formats=("PNG", "WEBP", "GIF", "JPEG")) as src:
        if max(src.size) > 1024 or src.width * src.height > 262144:
            return None
        ratio = min(72/src.width, 24/src.height)
        size = tuple(max(1, int(dim*ratio + .5)) for dim in src.size)
        thumb = src.convert("RGBA").resize(size, Image.Resampling.LANCZOS)
        thumb.info.clear()
        out = BytesIO()
        thumb.save(out, "PNG")
        return PREFIX + base64.b64encode(out.getvalue()).decode("ascii")


def _used(snapshot, names):
    return Counter(token for row in snapshot["entries"] if row.get("platform") == "twitch"
                   for token in row["text"].split() if token in names).most_common(MAX_ART + 1)


def _with_art(snapshot, art, missing, origin):
    result = dict(snapshot)
    if art:
        result["emotes"] = art
    if missing:
        notice = f"Some {origin} emotes were unavailable. Unmatched codes stay as text."
        result["notice"] = (snapshot.get("notice", "") + " " + notice).strip()
    return result


def embedded(snapshot, metadata):
    """Import the original image bytes in TwitchDownloader JSON entirely offline."""
    data = metadata.get("embeddedData")
    rows = data.get("thirdParty") if isinstance(data, dict) else None
    if not isinstance(rows, list):
        return snapshot
    images = {item["name"]: item.get("data") for item in rows if isinstance(item, dict)
              and isinstance(item.get("name"), str) and len(item["name"]) <= 100}
    used = _used(snapshot, images)
    art = {}
    for name, _ in used[:MAX_ART]:
        try:
            if image := _thumbnail(_decode(images[name])):
                art[name] = image
        except (ValueError, OSError, SyntaxError, OverflowError, Image.DecompressionBombError):
            continue
    return _with_art(snapshot, art, len(used) > len(art), "embedded")


def enrich(snapshot: dict, channel_id: str, stop: threading.Event, report=None) -> dict:
    """Look up public aliases once. Export and review use only local PNGs thereafter."""
    _check(stop)
    if not any(row.get("platform") == "twitch" for row in snapshot["entries"]):
        return snapshot
    if report:
        report(0, "Checking global and channel 7TV emotes.")
    deadline = time.monotonic() + 20
    channels = [""]
    if re.fullmatch(r"[1-9][0-9]{0,19}", str(channel_id)):
        channels.append(str(channel_id))
    art = dict(snapshot.get("emotes", {}))
    with ThreadPoolExecutor(max_workers=6, thread_name_prefix="clip-emotes") as pool:
        catalogs = list(pool.map(lambda cid: _catalog(cid, stop, deadline), channels))
        _check(stop)
        names = {}
        for catalog in catalogs:
            names.update(catalog or {})
        # Prefer the captured artwork to a channel alias that may have changed.
        for key in art:
            names.pop(key, None)
        used = _used(snapshot, names)
        tasks = {}
        missing = None in catalogs or len(art) + len(used) > MAX_ART
        for name, _ in used[:MAX_ART - len(art)]:
            tasks.setdefault(names[name], []).append(name)

        def load(url):
            try:
                return _thumbnail(_fetch(url, MAX_IMAGE_BYTES, stop, deadline))
            except (ValueError, OSError, HTTPException, SyntaxError, OverflowError, Image.DecompressionBombError):
                return None

        for i, (aliases, data) in enumerate(zip(tasks.values(), pool.map(load, tasks)), 1):
            _check(stop)
            if data:
                art.update(dict.fromkeys(aliases, data))
            else:
                missing = True
            if report and (i % 10 == 0 or i == len(tasks)):
                report(100*i/len(tasks), f"Saving 7TV emotes {i} of {len(tasks)}.")
    _check(stop)
    return _with_art(snapshot, art, missing, "7TV")


def thumbnails(art):
    """Decode the bounded thumbnails once per export, outside the frame loop."""
    result = {}
    if isinstance(art, dict):
        for name, data in list(art.items())[:MAX_ART]:
            if not isinstance(data, str) or not data.startswith(PREFIX):
                continue
            try:
                with Image.open(BytesIO(_decode(data[len(PREFIX):])), formats=("PNG",)) as image:
                    if image.width <= 72 and image.height <= 24:
                        result[name] = image.convert("RGBA")
            except (ValueError, OSError, SyntaxError, OverflowError, Image.DecompressionBombError):
                continue
    return result

"""Explicit public 7TV metadata synchronization and offline emote snapshots."""
from __future__ import annotations

import asyncio
import copy
from functools import lru_cache
from datetime import datetime, timezone
import json
import re
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request as UrlRequest, build_opener

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator

router = APIRouter(prefix="/api/donation-analysis/7tv", tags=["Donation emotes"])
KEY = "seven_tv_cache"
MAX_EMOTES = 1000
MAX_RESPONSE = 8 * 1024 * 1024
MAX_CACHE = 1024 * 1024
MAX_SECONDS = 18
_ID = re.compile(r"(?:[a-fA-F0-9]{24}|[0-7][0-9A-HJKMNP-TV-Z]{25})\Z", re.I | re.ASCII)
_FILE = re.compile(r"[1-4]x(?:_static)?\.(?:webp|avif|png|gif)\Z")
_URL_HOSTS = {"7tv.app", "7tv.io", "www.7tv.app", "www.7tv.io", "api.7tv.app"}


def _canonical_id(value):
    # 7TV's current Id::from_object_id preserves legacy links by converting
    # seconds to the ULID millisecond timestamp plus the original 64-bit random.
    if len(value) == 24:
        return (int(value[:8], 16) * 1000 << 80) | int(value[8:], 16)
    result = 0
    alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
    for character in value.upper():
        result = result * 32 + alphabet.index(character)
    return result


def source_id(value: str) -> str:
    """Return only a set identity; never use a pasted URL as a network target."""
    if not isinstance(value, str) or len(value) > 500:
        raise ValueError("Use global, a 7TV emote-set ID or its public set link.")
    value = value.strip()
    if value.lower() == "global":
        return "global"
    if _ID.fullmatch(value):
        return value.lower() if len(value) == 24 else value.upper()
    try:
        parsed = urlsplit(value)
        if (parsed.scheme != "https" or parsed.hostname not in _URL_HOSTS or parsed.port not in (None, 443)
                or parsed.username is not None or parsed.password is not None or parsed.query
                or "\\" in value or any(char.isspace() or ord(char) < 32 for char in value)):
            raise ValueError
        parts = parsed.path.strip("/").split("/")
        if parts[:1] == ["v3"]:
            parts = parts[1:]
        if len(parts) != 2 or parts[0] != "emote-sets":
            raise ValueError
        if parts[1].lower() == "global":
            return "global"
        if not _ID.fullmatch(parts[1]):
            raise ValueError
        return parts[1].lower() if len(parts[1]) == 24 else parts[1].upper()
    except ValueError as error:
        raise ValueError("Paste a public HTTPS 7TV emote-set link, a set ID, or global. User/channel links and private tokens are not needed.") from error


def _name(value):
    return isinstance(value, str) and 0 < len(value) <= 100 and not any(char.isspace() or ord(char) < 32 or 127 <= ord(char) <= 159 for char in value)


def safe_image_url(value: str | None) -> str | None:
    if not isinstance(value, str) or len(value) > 250:
        return None
    if value.startswith("//"):
        value = "https:" + value
    try:
        parsed = urlsplit(value)
        parts = parsed.path.split("/")
        if (parsed.scheme == "https" and parsed.netloc in {"cdn.7tv.app", "cdn.7tv.io"}
                and not parsed.query and not parsed.fragment and len(parts) == 4
                and parts[1] == "emote" and _ID.fullmatch(parts[2]) and _FILE.fullmatch(parts[3])):
            return value
    except ValueError:
        pass
    return None


def _emote(value):
    if not isinstance(value, dict):
        return None
    identifier, name = value.get("id"), value.get("name")
    if not isinstance(identifier, str) or not _ID.fullmatch(identifier) or not _name(name):
        return None
    data = value.get("data")
    if isinstance(data, dict):
        if data.get("id") != identifier or not isinstance(data.get("host"), dict):
            return None
        host = data["host"]
        base = host.get("url", "")
        if not isinstance(base, str):
            return None
        if base.startswith("//"):
            base = "https:" + base
        if safe_image_url(base + "/1x.webp") is None:
            return None
        files = host.get("files")
        if not isinstance(files, list):
            return None
        available = {item.get("name"): item for item in files[:100] if isinstance(item, dict)
                     and isinstance(item.get("name"), str) and _FILE.fullmatch(item["name"])
                     and type(item.get("size", 0)) is int and 0 <= item.get("size", 0) <= 1024 * 1024}
        order = ("2x.webp", "2x.avif", "1x.webp", "1x.avif", "2x.png", "1x.png", "2x.gif", "1x.gif")
        selected = next((available[name] for name in order if name in available), None)
        if selected is None:
            return None
        url = safe_image_url(base + "/" + selected["name"])
        static = safe_image_url(base + "/" + str(selected.get("static_name", "")))
        animated = data.get("animated") is True
        if not animated:
            static = static or url
    else:
        url, static, animated = safe_image_url(value.get("url")), safe_image_url(value.get("static_url")), value.get("animated") is True
    if url is None:
        return None
    if urlsplit(url).path.split("/")[2] != identifier or (static and urlsplit(static).path.split("/")[2] != identifier):
        return None
    return {"id": identifier, "name": name, "url": url, "static_url": static, "animated": animated}


def empty_cache():
    return {"source": None, "set_id": None, "set_name": None, "updated_at": None, "emotes": [], "sets": [],
            "count": 0, "truncated": False, "limits": {"max_sets": 2, "max_emotes": MAX_EMOTES},
            "message": "Load a public 7TV emote set to make its names available for donation analysis."}


def cached_snapshot(store):
    with store.lock:
        saved = store.data.get(KEY)
        saved = copy.deepcopy(saved) if isinstance(saved, dict) else None
    if saved is None:
        return empty_cache()
    emotes = [safe for item in saved.get("emotes", [])[:MAX_EMOTES] if (safe := _emote(item)) is not None] if isinstance(saved.get("emotes"), list) else []
    result = {**empty_cache(), **{key: saved[key] for key in ("source", "set_id", "set_name", "updated_at", "truncated") if key in saved},
              "emotes": emotes, "count": len(emotes), "sets": saved.get("sets", [])[:2] if isinstance(saved.get("sets"), list) else []}
    result["message"] = "Cached 7TV names are available offline. Images load from the 7TV CDN when shown."
    return result


def cached_emotes(store):
    """Exact, case-sensitive aliases; callers snapshot matches on each alert."""
    # Sync atomically replaces the saved snapshot. Keep validated metadata with
    # that object so an older in-flight snapshot stays internally consistent.
    with store.lock:
        saved = store.data.get(KEY)
        if not saved:
            return {}
        last = getattr(store, '_seven_tv_validated', None)
        if last is None or last[0] is not saved:
            names = {item['name']: item for item in cached_snapshot(store)['emotes']}
            last = store._seven_tv_validated = (saved, names)
        return last[1]


@lru_cache(maxsize=8)
def _token_pattern(names):
    import regex
    return regex.compile(r"(?<![\p{L}\p{N}\p{M}_])(?:" + "|".join(regex.escape(name) for name in names) + r")(?![\p{L}\p{N}\p{M}_])")


def token_matches(text, names):
    """Longest literal aliases, including repeated occurrences and Unicode boundaries."""
    if not names or not text:
        return ()
    return _token_pattern(tuple(sorted(names, key=lambda name: (-len(name), name)))).finditer(text)


def matched_cached(store, text):
    from .speech_reactions import reaction_source

    # Keep the public image limit separate from recognition used in speech.
    available = cached_emotes(store)
    if not available:
        return []
    names = dict.fromkeys(match.group() for match in token_matches(reaction_source(text), available))
    return [dict(available[name]) for name in names]


def warm_reading_index(store):
    names = cached_emotes(store)
    if names:
        _token_pattern(tuple(sorted(names, key=lambda name: (-len(name), name))))


def matched_emotes(text, emotes, limit=64):
    """Snapshot only exact matched aliases, in first-appearance order."""
    if not isinstance(text, str) or not text or not isinstance(emotes, (dict, list)):
        return []
    values = emotes.values() if isinstance(emotes, dict) else emotes
    available = {item["name"]: item for raw in list(values)[:MAX_EMOTES] if (item := _emote(raw)) is not None}
    if not available:
        return []
    from .speech_reactions import reaction_source
    names = tuple(sorted(available, key=lambda name: (-len(name), name)))
    selected = {}
    for match in _token_pattern(names).finditer(reaction_source(text), timeout=.05):
        selected[match.group()] = available[match.group()]
        if len(selected) >= min(64, max(1, limit)):
            break
    return list(selected.values())


class SyncRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    source: str = Field(min_length=1, max_length=500)
    include_global: bool = True

    @field_validator("source")
    @classmethod
    def valid_source(cls, value):
        source_id(value)
        return value.strip()


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, newurl):
        raise ValueError("7TV redirected its public API. Retry later; the saved emote set is kept.")


def fetch_set(identifier, deadline, cancelled):
    if cancelled.is_set() or time.monotonic() >= deadline:
        raise ValueError("7TV loading stopped before completion. The saved set is kept.")
    url = f"https://api.7tv.app/v3/emote-sets/{identifier}"
    request = UrlRequest(url, headers={"Accept": "application/json", "User-Agent": "Mymio/0.1 emote-metadata"})
    with build_opener(_NoRedirect()).open(request, timeout=min(6, max(.1, deadline - time.monotonic()))) as response:
        raw = bytearray()
        while True:
            if cancelled.is_set() or time.monotonic() >= deadline:
                raise ValueError("7TV took too long to respond. The saved emote set is kept; retry later.")
            chunk = response.read(min(65536, MAX_RESPONSE + 1 - len(raw)))
            raw.extend(chunk)
            if len(raw) > MAX_RESPONSE:
                raise ValueError("This 7TV response exceeds the bounded metadata limit. The saved set is kept.")
            if not chunk:
                break
    value = json.loads(raw)
    if not isinstance(value, dict) or not isinstance(value.get("emotes", []), list):
        raise ValueError("7TV returned an invalid emote set. The saved set is kept.")
    return value


def inspect_sets(payload: SyncRequest, cancelled):
    selected, deadline = source_id(payload.source), time.monotonic() + MAX_SECONDS
    requested = ["global", selected] if payload.include_global and selected != "global" else [selected]
    names, sets, truncated = {}, [], False
    for identifier in requested:
        value = fetch_set(identifier, deadline, cancelled)
        set_id, set_name, raw = value.get("id"), value.get("name"), value.get("emotes", [])
        if not isinstance(set_id, str) or not _ID.fullmatch(set_id) or not isinstance(set_name, str) or not 0 < len(set_name) <= 200:
            raise ValueError("7TV did not confirm a valid emote set. The saved set is kept.")
        if identifier != "global" and _canonical_id(set_id) != _canonical_id(identifier):
            raise ValueError("7TV returned a different emote set from the requested link. The saved set is kept.")
        fresh = {}
        for item in raw[:MAX_EMOTES]:
            safe = _emote(item)
            if safe is not None:
                fresh[safe["name"]] = safe
        # A channel's renamed aliases take precedence over the global set.
        names = {**fresh, **{name: item for name, item in names.items() if name not in fresh}}
        truncated = truncated or len(raw) > MAX_EMOTES or len(names) > MAX_EMOTES
        names = dict(list(names.items())[:MAX_EMOTES])
        sets.append({"id": set_id, "name": set_name, "source": identifier, "count": len(fresh)})
    if cancelled.is_set():
        raise ValueError("7TV loading stopped before completion. The saved set is kept.")
    result = {**empty_cache(), "source": "global" if selected == "global" else f"https://7tv.app/emote-sets/{selected}",
              "set_id": sets[-1]["id"], "set_name": sets[-1]["name"], "updated_at": datetime.now(timezone.utc).isoformat(),
              "sets": sets, "emotes": list(names.values()), "count": len(names), "truncated": truncated,
              "message": "7TV metadata loaded. Speech and image choices are saved separately in Donation analysis."}
    if len(json.dumps(result, ensure_ascii=False).encode("utf-8")) > MAX_CACHE:
        raise ValueError("This 7TV set exceeds the saved metadata limit. The previous set is kept.")
    return result


@router.get("")
async def get_cache(request: Request):
    return cached_snapshot(request.app.state.store)


@router.post("/sync")
async def synchronize(payload: SyncRequest, request: Request):
    store = request.app.state.store
    with store.lock:
        if not hasattr(store, "_seven_tv_sync_lock"):
            store._seven_tv_sync_lock = threading.Lock()
        lock = store._seven_tv_sync_lock
    if not lock.acquire(blocking=False):
        raise HTTPException(409, "A 7TV emote set is already loading. Wait for it to finish.")
    cancelled, worker = threading.Event(), None
    try:
        worker = asyncio.create_task(asyncio.to_thread(inspect_sets, payload, cancelled))
        result = await asyncio.shield(worker)
        with store.lock:
            previous, existed = store.data.get(KEY), KEY in store.data
            try:
                store.data[KEY] = result
                store.save()
            except BaseException:
                if existed:
                    store.data[KEY] = previous
                else:
                    store.data.pop(KEY, None)
                raise
        await asyncio.to_thread(warm_reading_index, store)
        return result
    except asyncio.CancelledError:
        cancelled.set()
        if worker:
            while not worker.done():
                try:
                    await asyncio.shield(worker)
                except asyncio.CancelledError:
                    continue
                except Exception:
                    break
            try:
                worker.result()
            except Exception:
                pass
        raise
    except HTTPError as error:
        raise HTTPException(502, f"7TV returned HTTP {error.code}. Check the public set link or retry; cached emotes are kept.") from error
    except (OSError, URLError, TimeoutError) as error:
        raise HTTPException(503, "7TV could not be reached or saved. Cached emotes are kept; check your connection or workspace storage and retry.") from error
    except (ValueError, TypeError, RecursionError) as error:
        raise HTTPException(422, str(error) if isinstance(error, ValueError) else "7TV returned incomplete metadata. Cached emotes are kept.") from error
    finally:
        lock.release()

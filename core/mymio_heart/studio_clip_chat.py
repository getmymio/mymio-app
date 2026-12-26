"""Per-recording chat snapshots for Clip Farm review and rendering."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
import csv
from datetime import datetime
import io
import json
import math
from pathlib import Path
import re
import tempfile
import threading
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from . import studio_video as video
from .request_receipts import fingerprint, owned_thread
from .voice_import_files import atomic_json
from .voice_import_runtime import downloader_python
from .voice_import_source import MediaToolError, _ytdlp, run_process, youtube_url


router = APIRouter(prefix=video.BASE, tags=["Studio Clip Farm"])
ROOT = "/sources/{identifier}/clip-chat"
VERSION = r"^[a-f0-9]{32}$"
MAX_FILE = 16 * 1024**2
MAX_STORAGE = 128 * 1024**2
MAX_MESSAGES = 50_000
_LOCK = threading.RLock()
_PULL = threading.Lock()
Platform = Literal["twitch", "youtube", "kick", "x", "instagram", "tiktok"]
_PLATFORM = {"twitter": "x", "yt": "youtube", "ig": "instagram", "twitch": "twitch",
             "youtube": "youtube", "kick": "kick", "x": "x", "instagram": "instagram", "tiktok": "tiktok"}


class ChatImport(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)
    kind: Literal["file", "recent", "replay"]
    platform: Platform = "twitch"
    twitch_only: bool = False
    seven_tv: bool = False
    content: str = ""
    url: str = Field(default="", max_length=2048)
    start_time: str = Field(default="", max_length=56)
    offset: float = Field(default=0, ge=-86400, le=86400)


def _dir(folder: Path):
    return folder / "clip-farm" / "chat"


def _empty():
    return {"version": "", "entries": [], "origin": "", "skipped": 0, "notice": ""}


def has_chat(folder: Path, version: str) -> bool:
    """Check immutable references without parsing a multi-hour replay on each edit."""
    return bool(re.fullmatch(VERSION, version)) and (_dir(folder) / f"{version}.json").is_file()


def read_chat(folder: Path, version: str | None = None):
    """A rendered clip must use its reviewed version, never a newer snapshot."""
    base = _dir(folder)
    with _LOCK:
        if version is None:
            try:
                version = json.loads((base / "current.json").read_text("utf-8"))
            except FileNotFoundError:
                return _empty()
        if not isinstance(version, str) or not re.fullmatch(VERSION, version):
            raise ValueError("Select a saved chat version for this recording.")
        try:
            snapshot = json.loads((base / f"{version}.json").read_text("utf-8"))
        except (OSError, ValueError) as error:
            raise ValueError("This chat version is unavailable. Import chat again or turn off the overlay.") from error
    if not isinstance(snapshot, dict) or snapshot.get("version") != version:
        raise ValueError("The saved chat is damaged. Import chat again.")
    return snapshot


def _save(folder, snapshot):
    base = _dir(folder)
    version = fingerprint(snapshot)[:32]
    snapshot = {**snapshot, "version": version}
    destination = base / f"{version}.json"
    with _LOCK:
        if not (folder / "source.media").is_file():
            raise HTTPException(404, "This recording is no longer in Studio.")
        if not destination.exists():
            used = sum(item.stat().st_size for item in base.glob("*.json"))
            if used + len(json.dumps(snapshot, ensure_ascii=False).encode()) > MAX_STORAGE:
                raise HTTPException(507, "Saved chats for this recording are full. Clear old chats before importing more.")
            atomic_json(destination, snapshot, indent=None)
        atomic_json(base / "current.json", version, indent=None)
    return snapshot


def _rows(content, metadata=None):
    content = content.lstrip("\ufeff \t\r\n")
    if not content:
        raise ValueError("Select a chat file with timestamps.")
    # [hh:mm:ss] name: text, mm:ss <name> text
    if re.match(r"\[?\d{1,4}:\d{2}", content):
        for line in io.StringIO(content):
            match = re.match(r"^\[?([\d:.,]+)\]?\s+(?:<([^>]{1,80})>|([^:]{1,80}):)\s*(.*)", line)
            yield {"time": match[1], "author": match[2] or match[3], "text": match[4]} if match else None
    elif content[0] in "[{":
        try:
            data = json.loads(content)
        except json.JSONDecodeError:
            for line in io.StringIO(content):
                if line.strip():
                    try:
                        yield json.loads(line)
                    except json.JSONDecodeError:
                        yield None
            return
        if isinstance(data, dict):
            if metadata is not None:
                for key in ("embeddedData", "streamer", "twitchChannelId"):
                    if key in data:
                        metadata[key] = data[key]
            data = next((data[key] for key in ("comments", "messages", "entries", "data")
                         if isinstance(data.get(key), list)), [data])
        yield from data
    else:
        header = content.partition("\n")[0]
        delimiter = next((s for s in ("\t", ";", ",") if s in header), ",")
        reader = csv.DictReader(io.StringIO(content), delimiter=delimiter)
        for row in reader:
            yield {key.strip().lower(): value for key, value in row.items() if key}


def _youtube_actions(row):
    replay = row["replayChatItemAction"]
    stamp = replay.get("videoOffsetTimeMsec", row.get("videoOffsetTimeMsec"))
    for action in replay.get("actions", []):
        removed = action.get("markChatItemAsDeletedAction") or action.get("removeChatItemAction")
        if removed:
            yield {"platform": "youtube", "deleted": True, "id": removed.get("targetItemId")}
            continue
        item = action.get("addChatItemAction", {}).get("item", {})
        message = item.get("liveChatTextMessageRenderer") or item.get("liveChatPaidMessageRenderer")
        if not message:
            continue
        runs = message.get("message", {}).get("runs", [])
        text = "".join(run.get("text") or next(iter(run.get("emoji", {}).get("shortcuts", [])), "")
                       for run in runs)
        yield {"platform": "youtube", "time": float(stamp) / 1000, "id": message.get("id"),
               "author": message.get("authorName", {}).get("simpleText"), "text": text}


def _time(value):
    """Return source seconds or epoch seconds. ISO timestamps should include a timezone."""
    if isinstance(value, bool):
        raise ValueError()
    if isinstance(value, str):
        value = value.strip()
        if re.fullmatch(r"-?(?:\d{1,3}:)?\d{1,4}:[0-5]\d(?:[.,]\d+)?", value):
            total = 0.
            for part in value.lstrip("-").replace(",", ".").split(":"):
                total = total * 60 + float(part)
            return -total if value.startswith("-") else total
        if "T" in value or " " in value:
            return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    number = float(value)
    if not math.isfinite(number):
        raise ValueError()
    if number >= 1e14:
        return number / 1e6
    return number / 1e3 if number >= 1e11 else number


def _clean(value, limit):
    if not isinstance(value, str):
        return ""
    value = re.sub(r"[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]", " ", value)
    return " ".join(value.split())[:limit]


def _flag(value):
    # CSV and TSV encode booleans as text. Treat unknown flags conservatively.
    if isinstance(value, str):
        return value.strip().casefold() not in ("", "0", "false")
    return bool(value)


def _entry(row, platform):
    if any(_flag(row.get(field)) for field in ("deleted", "is_deleted", "is_private", "isDeleted", "isPrivate")):
        return None
    raw_time = next((row[key] for key in ("content_offset_seconds", "contentOffsetSeconds", "time_in_seconds",
                                         "time", "timestamp", "created_at", "createdAt", "createTime",
                                         "time_text", "seconds", "offset")
                     if row.get(key) is not None), None)
    when = _time(raw_time)
    comment = row.get("message") or row.get("text") or row.get("content") or row.get("comment")
    color = row.get("color")
    if isinstance(comment, dict):
        color = comment.get("user_color") or comment.get("userColor") or color
        fragments = comment.get("fragments")
        comment = comment.get("body") or comment.get("text")
        if not comment and isinstance(fragments, list):
            # Twitch fragments include their own spaces and emote text.
            comment = "".join(part["text"] for part in fragments
                              if isinstance(part, dict) and isinstance(part.get("text"), str))
    author = (row.get("author") or row.get("commenter") or row.get("user") or row.get("sender")
              or row.get("username") or row.get("uniqueId") or row.get("name"))
    if isinstance(author, dict):
        color = author.get("color") or (author.get("identity") or {}).get("color") or color
        author = (author.get("display_name") or author.get("displayName") or author.get("name") or author.get("username")
                  or author.get("login") or author.get("nickname") or author.get("uniqueId"))
    name, body = _clean(author, 80), _clean(comment, 500)
    if not name or not body:
        return None
    provider = _PLATFORM.get(str(row.get("platform") or row.get("provider")).strip().lower(), platform)
    entry = {"time": when, "author": name, "text": body, "platform": provider}
    if isinstance(color, str) and re.fullmatch("#[0-9a-fA-F]{6}", color):
        entry["color"] = color
    return entry


def _normalize(rows, spec, duration):
    anchor = _time(spec.start_time) if spec.start_time else None
    if anchor is not None and anchor < 1e8:
        raise ValueError("Use the recording start date and time to line up chat.")
    platform = "youtube" if spec.kind == "replay" else spec.platform
    messages, seen, deleted = [], set(), set()
    skipped = 0
    for row in rows:
        try:
            items = _youtube_actions(row) if isinstance(row, dict) and "replayChatItemAction" in row else (row,)
            for item in items:
                # Exclude other chats before anchoring wall-clock timestamps to
                # the first message. Untagged Twitch exports inherit the source.
                if spec.twitch_only and str(item.get("platform") or item.get("provider") or platform).strip().lower() != "twitch":
                    skipped += 1
                    continue
                identifier = item.get("_id") or item.get("id")
                if identifier and _flag(item.get("deleted")) and item.get("platform") == "youtube":
                    deleted.add(str(identifier))
                    continue
                entry = _entry(item, platform)
                if not entry:
                    skipped += 1
                    continue
                if identifier:
                    key = entry["platform"], str(identifier)
                    if key in seen:
                        skipped += 1
                        continue
                    seen.add(key)
                    if entry["platform"] == "youtube":
                        entry["_id"] = str(identifier)
                messages.append(entry)
        except (ValueError, TypeError, AttributeError, OverflowError, OSError):
            skipped += 1
        if len(messages) > MAX_MESSAGES or len(deleted) > MAX_MESSAGES:
            raise HTTPException(413, "Use a chat export with up to 50,000 messages.")
    visible = [message for message in messages if message.pop("_id", None) not in deleted]
    skipped += len(messages) - len(visible)
    messages = visible
    notice = ""
    if anchor is None:
        anchor = min((m["time"] for m in messages if m["time"] >= 1e8), default=None)
        if anchor is not None:
            notice = "Clock times start at the first chat message. Set the recording start time for exact sync."
    entries = []
    for entry in messages:
        original = entry["time"]
        entry["time"] = round((original - anchor if original >= 1e8 else original) + spec.offset, 3)
        if 0 <= entry["time"] < duration:
            entries.append(entry)
        else:
            skipped += 1
    if not entries:
        if messages:
            raise ValueError("No chat messages fall inside this recording. Check the start time and offset.")
        if spec.twitch_only:
            raise ValueError("No timed Twitch messages found. Import a Twitch chat export for this recording.")
        raise ValueError("No timed chat found. Try a file with time, author and text columns.")
    entries.sort(key=lambda row: row["time"])
    return {"origin": spec.kind, "entries": entries, "skipped": skipped, "notice": notice}


def _replay(store, url):
    canonical, _ = youtube_url(url)
    try:
        python = downloader_python(store)
    except ValueError as error:
        raise ValueError("Install the YouTube tools in My Voices first, or import a chat file.") from error
    if not _PULL.acquire(blocking=False):
        raise HTTPException(409, "Another chat replay is loading. Try again when it finishes.")
    try:
        with tempfile.TemporaryDirectory(prefix="clip-chat-") as temp:
            work = Path(temp)

            def check_size():
                for path in work.glob("chat*"):
                    try:
                        if path.stat().st_size > MAX_FILE:
                            raise HTTPException(413, "This replay is too large. Import a smaller chat file.")
                    except FileNotFoundError:
                        continue  # The downloader renames completed fragments.

            command = [*_ytdlp(python), "--no-cache-dir", "--skip-download", "--write-subs",
                       "--sub-langs", "live_chat", "--match-filter", "live_status = was_live",
                       "--abort-on-unavailable-fragments", "-o", "chat.%(ext)s", "--", canonical]
            run_process(command, cwd=work, timeout=180, check_running=check_size)
            result = work / "chat.live_chat.json"
            if not result.is_file():
                raise ValueError("No public chat replay was available. Check the YouTube link or import a chat file.")
            if result.stat().st_size > MAX_FILE:
                raise HTTPException(413, "This replay exceeds 16 MiB. Import a smaller chat file.")
            return result.read_text("utf-8")
    except (MediaToolError, TimeoutError) as error:
        raise ValueError("Could not fetch the YouTube chat replay. Try a public completed stream or import a chat file.") from error
    finally:
        _PULL.release()


def _import(store, folder, duration, raw, recent):
    try:
        spec = ChatImport.model_validate_json(raw)
    except ValidationError as error:
        raise HTTPException(422, "Check the chat source, platform and timing.") from error
    try:
        metadata = {}
        if spec.kind == "recent":
            if not recent:
                raise ValueError("No recent messages. Connect a live chat or import a chat file.")
            rows = recent
        else:
            text = _replay(store, spec.url) if spec.kind == "replay" else spec.content
            if len(text.encode("utf-8")) > MAX_FILE:
                raise HTTPException(413, "Use a chat export up to 16 MiB.")
            rows = _rows(text, metadata)
        snapshot = _normalize(rows, spec, duration)
        if spec.kind == "file" and (spec.seven_tv or "embeddedData" in metadata):
            from .studio_clip_emotes import embedded, enrich
            snapshot = embedded(snapshot, metadata)
            if spec.seven_tv:
                streamer = metadata.get("streamer")
                owner = streamer.get("id") if isinstance(streamer, dict) else None
                snapshot = enrich(snapshot, metadata.get("twitchChannelId") or owner, threading.Event())
        return _save(folder, snapshot)
    except (RecursionError, csv.Error, UnicodeError, OverflowError) as error:
        raise HTTPException(400, "Choose a readable UTF-8 chat export.") from error
    except ValueError as error:
        raise HTTPException(400, str(error) or "Check the chat timestamps.") from error
    except OSError as error:
        raise HTTPException(507, "Unable to save the chat. Check your disk space.") from error


def _result(snapshot, request, response):
    response.headers["Cache-Control"] = "private, no-store"
    recent = request.app.state.integrations.launchpad_feed.chat
    return {**snapshot, "recent_count": len(recent),
            "recent_twitch_count": sum(m.get("platform") == "twitch" for m in recent.values())}


@contextmanager
def _editing(state, identifier):
    # Keep imports, source deletion and chat clearing from racing each other.
    controls = video.controls(state)
    if any(source == identifier for source, _ in controls.values()):
        raise HTTPException(409, "Wait for this recording's current task before changing its chat.")
    key = f"chat-{identifier}"
    controls[key] = (identifier, threading.Event())
    try:
        yield
    finally:
        controls.pop(key, None)


@router.get(ROOT)
async def get_chat(identifier: str, request: Request, response: Response,
                   version: str | None = Query(None, pattern=VERSION)):
    folder, _ = video.get_source(request.app.state.store, identifier)
    try:
        return _result(await asyncio.to_thread(read_chat, folder, version), request, response)
    except ValueError as error:
        raise HTTPException(404, str(error)) from error


@router.post(ROOT)
async def import_chat(identifier: str, request: Request, response: Response):
    state = request.app.state
    folder, meta = video.get_source(state.store, identifier)
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > 2 * MAX_FILE + 8192:  # Allow escaping within the JSON envelope.
            raise HTTPException(413, "Use a chat export up to 16 MiB.")
        raw.extend(chunk)
    recent = list(state.integrations.launchpad_feed.chat.values())
    with _editing(state, identifier):
        snapshot = await owned_thread(_import, state.store, folder, meta["duration"], raw, recent)
    return _result(snapshot, request, response)


@router.delete(ROOT)
async def clear_chat(identifier: str, request: Request, response: Response):
    folder, _ = video.get_source(request.app.state.store, identifier)

    def clear():
        with _LOCK:
            for path in _dir(folder).glob("*.json"):
                if path.stem == "current" or re.fullmatch(VERSION, path.stem):
                    path.unlink(missing_ok=True)

    with _editing(request.app.state, identifier):
        await owned_thread(clear)
    return _result(_empty(), request, response)

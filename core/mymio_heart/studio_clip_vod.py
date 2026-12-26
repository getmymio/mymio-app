"""Bring public Twitch recordings into the same source and chat stores as local uploads."""
from __future__ import annotations

from datetime import datetime, timezone
from http.client import HTTPException as TransportError
import json
from pathlib import Path
import re
import shutil
import tempfile
import time
from typing import Literal
from urllib.request import HTTPRedirectHandler, Request as URLRequest, build_opener

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from . import studio_clip_chat as replay, studio_video as video
from .storage import new_id
from .studio_clip_emotes import enrich
from .studio_clip_render import ClipError
from .studio_twitch_runtime import ensure_cli
from .studio_video_media import inspect_source
from .voice_import_files import atomic_json
from .voice_import_source import ImportCancelled, ffmpeg_tool, run_process

router = APIRouter(prefix=video.BASE, tags=["Studio Clip Farm"])
MAX_SPAN = 14390  # Leave headroom for container rounding at Studio's four-hour limit.
CHAT_WINDOW = 900  # TwitchDownloader holds a complete chat request in memory before writing.
_CHAT_LIMIT = 64 * 1024**2
_VOD = re.compile(r"(?:(?:https?://)?(?:(?:www|m|go)\.)?twitch\.tv/(?:videos|[a-z0-9_]+/video)/)?"
                  r"([1-9][0-9]{0,18})/?(?:[?#][^\s]*)?", re.I | re.ASCII)


class TwitchImport(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    url: str = Field(max_length=2048)
    quality: Literal["source", "1080p60", "720p60", "720p", "480p", "360p", "160p"] = "source"
    start: int = Field(default=0, ge=0, lt=172800)
    end: int | None = Field(default=None, gt=0, le=172800)
    chat: bool = True
    seven_tv: bool = True
    prepare: bool = False

    @field_validator("url")
    @classmethod
    def public_video(cls, value):
        match = _VOD.fullmatch(value)
        if not match:
            raise ValueError("Paste a Twitch recording link such as twitch.tv/videos/123456.")
        return match[1]  # Never forward pasted links, query strings or credentials.

    @model_validator(mode="after")
    def ordered(self):
        if self.end is not None and self.end <= self.start:
            raise ValueError("The end time must be after the start time.")
        return self


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _metadata(key):
    # TwitchDownloader needs absolute start and end times. No browser login or user token.
    query = "query ClipFarm($id:ID!){video(id:$id){title lengthSeconds owner{id} status}}"
    body = json.dumps({"query": query, "variables": {"id": key}}).encode()
    request = URLRequest("https://gql.twitch.tv/gql", data=body, headers={
        "Client-ID": "kimne78kx3ncx6brgo4mv6wki5h1ko", "Content-Type": "text/plain"})
    try:
        with build_opener(_NoRedirect()).open(request, timeout=12) as response:
            payload = json.loads(response.read(65536))
        item = payload["data"]["video"]
    except (TransportError, OSError, ValueError, KeyError, TypeError) as exc:
        raise ClipError("Twitch could not confirm the video length. Check your connection or upload the recording.") from exc
    if not item:
        raise ClipError("Twitch could not find that public recording. Check the link and whether the VOD has expired.")
    if item.get("status") != "RECORDED" or not isinstance(item.get("lengthSeconds"), int):
        raise ClipError("Use a finished Twitch recording. Live streams are still changing.")
    return item


class _BusyChat(Exception):
    """Try a shorter part so the replay stays within the local memory budget."""


def _download(cli, cfg, start, end, output, report, stop):
    chat = output.suffix == ".json"
    command = [cli, "chatdownload" if chat else "videodownload", "-u", cfg.url, "-o", output,
               "-b", f"{start}s", "-e", f"{end}s", "--temp-path", output.parent, "--collision", "Exit",
               "--banner=false", "-t", "2" if chat else "4"]
    if not chat:
        command.extend(["--trim-mode", "Exact", "--ffmpeg-path", ffmpeg_tool("ffmpeg")])
        if cfg.quality != "source":
            command.extend(["-q", cfg.quality])
    stage = "Downloading Twitch chat." if chat else "Downloading Twitch video."
    report(0, stage)

    def status(line):
        if match := re.search(rb"Downloading.*?(\d{1,3})(?:\.\d+)?%", line, re.I):
            report(min(int(match[1]), 96), stage)

    last_check = 0.
    def check_size():
        nonlocal last_check
        if time.monotonic() - last_check < 1:
            return
        last_check = time.monotonic()
        if shutil.disk_usage(output.parent).free < 256 * 1024**2:
            raise ClipError("Studio needs more disk space. Free space or choose a shorter range and lower quality.")
        if chat and output.exists() and output.stat().st_size > _CHAT_LIMIT:
            raise _BusyChat()

    check_size()
    run_process(command, cwd=output.parent, cancel=stop, check_running=check_size, status_line=status,
                timeout=max(300, (end-start) * (1 if chat else 3)), max_output=16 * 1024**2)
    if not output.is_file() or not output.stat().st_size:
        raise ValueError("Missing output")


def _chat_window(cli, cfg, start, end, folder, report, stop):
    path = folder / "chat.json"
    try:
        _download(cli, cfg, start, end, path, report, stop)
        if path.stat().st_size > _CHAT_LIMIT:
            raise _BusyChat()
        with path.open(encoding="utf-8-sig") as fp:
            rows = json.load(fp)["comments"]
        if not isinstance(rows, list):
            raise ValueError("Invalid chat")
        if len(rows) > replay.MAX_MESSAGES:
            raise _BusyChat()
        # TwitchDownloader preserves VOD time, including in a trimmed export.
        # Filter half-open ranges so a boundary message appears in exactly one part.
        local = []
        for row in rows:
            if isinstance(row, dict):
                try:
                    stamp = replay._time(row.get("content_offset_seconds"))
                except (ValueError, TypeError, OSError, OverflowError):
                    continue
                if start <= stamp < end:
                    row["content_offset_seconds"] = stamp - start
                    local.append(row)
        if not local:
            return None, ""
        spec = replay.ChatImport(kind="file", twitch_only=True)
        return replay._normalize(local, spec, end-start), ""
    except ClipError:
        raise
    except _BusyChat:
        if end - start > 1:
            raise
        return None, "This chat exceeded Studio’s message limit. Attach a smaller chat export."
    except (ValueError, OSError, TimeoutError, KeyError, TypeError, RecursionError):
        return None, "Chat replay was unavailable. You can attach a chat file to this recording."
    finally:
        path.unlink(missing_ok=True)


def _chat(cli, cfg, start, end, folder, report, stop):
    if not cfg.chat:
        return None, "", end
    snapshot = {"origin": "file", "entries": [], "skipped": 0, "notice": ""}
    cursor, warning = start, ""
    while cursor < end:
        limit = min(end, cursor + CHAT_WINDOW)

        def step(percent, message):
            report((100*(cursor-start) + percent*(limit-cursor))/(end-start), message)

        try:
            window, notice = _chat_window(cli, cfg, cursor, limit, folder, step, stop)
        except _BusyChat:
            if cursor == start:
                raise
            break
        if notice:
            warning = notice
        if window:
            if len(snapshot["entries"]) + len(window["entries"]) > replay.MAX_MESSAGES:
                break
            for item in window["entries"]:
                item["time"] = round(item["time"] + cursor - start, 3)
            snapshot["entries"].extend(window["entries"])
            snapshot["skipped"] += window["skipped"]
        cursor = limit
    if not snapshot["entries"]:
        return None, warning or "Twitch returned no chat for this part.", cursor
    if warning:
        snapshot["notice"] = "Part of the Twitch replay was unavailable. Check the chat before exporting."
    return snapshot, "", cursor


def import_vod(store, source_id, cfg, stop, report):
    report(1, "Checking the Twitch recording.")
    meta = _metadata(cfg.url)
    end = cfg.end if cfg.end is not None else meta["lengthSeconds"]
    if not cfg.start < end <= meta["lengthSeconds"]:
        raise ClipError(f"Choose a range within this {meta['lengthSeconds']}-second recording.")
    try:
        ffmpeg_tool("ffmpeg")
    except (OSError, ValueError) as exc:
        raise ClipError("Install FFmpeg in Setup before importing Twitch recordings.") from exc
    try:
        cli = ensure_cli(stop, lambda percent, text: report(2 + .06*percent, text))
    except RuntimeError as exc:
        raise ClipError(str(exc)) from exc
    channel = str((meta.get("owner") or {}).get("id", ""))
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', " ", str(meta.get("title") or "")).strip()[:120] or "Twitch VOD"
    base = video.directory(store, "sources", source_id).parent
    base.mkdir(parents=True, exist_ok=True)
    start = cfg.start
    span = MAX_SPAN
    saved = []
    total = 0
    while start < end:
        finish = min(start + span, end)
        if span >= 10 and 0 < end - finish < 10:
            finish = start + (end-start)//2
        key = new_id() if saved else source_id
        part = f"Part {len(saved)+1} · " if start != cfg.start or finish != end else ""

        def progress(low, high):
            def update(percent, message):
                fraction = (low + (high-low)*percent/100) / 100
                done = start-cfg.start + fraction*(finish-start)
                report(8 + 91*done/(end-cfg.start), part + message)
            return update

        with tempfile.TemporaryDirectory(dir=base, prefix=".twitch-") as directory:
            work = Path(directory).resolve()
            try:
                chat, notice, finish = _chat(cli, cfg, start, finish, work, progress(0, 15), stop)
            except _BusyChat:
                span = max(1, min(CHAT_WINDOW, finish-start)//2)
                report(8, "Splitting a busy chat into smaller recordings.")
                continue
            if finish != end and not part:
                part = "Part 1 · "
            target = work / "recording.mp4"
            try:
                _download(cli, cfg, start, finish, target, progress(15, 88), stop)
                progress(88, 92)(0, "Checking video and sound.")
                info = inspect_source(target)
                if abs(info["duration"] - (finish-start)) > min(3, (finish-start)*.15):
                    raise ClipError("The downloaded length differs from the selected range. Retry a shorter part for accurate chat sync.")
            except ClipError:
                raise
            except (OSError, ValueError, TimeoutError) as exc:
                raise ClipError("TwitchDownloader could not save this video. Check public access, try Source quality or upload a local copy.") from exc
            stage = work / "ready"
            stage.mkdir()
            target.rename(stage / "source.media")
            if chat:
                chat["entries"] = [entry for entry in chat["entries"] if entry["time"] < info["duration"]]
                if not chat["entries"]:
                    chat, notice = None, "Twitch returned no chat within this recording."
            if chat and cfg.seven_tv:
                chat = enrich(chat, channel, stop, progress(92, 99))
            if chat:
                chat = replay._save(stage, chat)
            progress(99, 100)(0, "Saving recording and replay.")
            count = len((chat or {}).get("entries", ()))
            if cfg.quality != "source" and info.get("height") and info["height"] != int(cfg.quality.split("p")[0]):
                notice = f"Twitch supplied {info['height']}p instead of {cfg.quality}. {notice}".strip()
            twitch = dict(vod_id=cfg.url, start=start, end=finish, group=source_id,
                          chat_version=(chat or {}).get("version", ""), message_count=count,
                          emote_count=len((chat or {}).get("emotes", {})), notice=notice)
            data = dict(info, id=key, name=f"{part}{name} [{cfg.url}].mp4", twitch=twitch,
                        size_bytes=(stage / "source.media").stat().st_size,
                        created_at=datetime.now(timezone.utc).isoformat(),
                        media_url=f"{video.BASE}/sources/{key}/media")
            atomic_json(stage / "source.json", data)
            if stop.is_set():
                raise ImportCancelled()
            stage.rename(video.directory(store, "sources", key))
            saved.append(key)
            total += count
        start = finish
        if count < replay.MAX_MESSAGES // 4:
            span = min(MAX_SPAN, 2*span)
    message = "Twitch recording ready." if len(saved) == 1 else f"Saved {len(saved)} parts in Studio."
    if cfg.chat:
        message += f" {total:,} chat messages." if total else " No chat messages were available."
    return {"source_id": source_id, "source_ids": saved, "message": message}


@router.post("/clip-twitch", status_code=202)
async def download_vod(cfg: TwitchImport, request: Request, receipt=Depends(video.reserve_submission)):
    signature = video.submission_fingerprint(receipt, cfg.url, "twitch", cfg)
    if previous := receipt.replay(signature):
        return previous
    state = request.app.state
    key = new_id()

    def run(job, stop, report):
        if not cfg.prepare:
            return import_vod(state.store, key, cfg, stop, report)
        from .studio_clip_week import prepare_source
        from .studio_clip_farm import span
        result = import_vod(state.store, key, cfg, stop, span(report, 0, 35, 'Importing'))
        keys = result['source_ids']
        width = 65 / len(keys)
        parts = [prepare_source(state.store, part, stop, span(report, 35+i*width, width,
                 f'Recording {i+1} of {len(keys)}')) for i, part in enumerate(keys)]
        result['prepared'] = sum(p['prepared'] for p in parts)
        result['message'] += ' ' + ' '.join(p['message'] for p in parts)
        return result

    return video.submit(state, key, "studio_video_twitch", run, receipt, signature)

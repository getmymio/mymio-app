"""Import a finished public YouTube recording into Clip Farm's local library."""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import shutil
import tempfile
from typing import Literal
from urllib.parse import parse_qs, urlsplit

from fastapi import APIRouter, Depends, Request
from pydantic import Field, field_validator, model_validator

from . import studio_clip_farm as farm, studio_video as video
from .storage import new_id
from .studio_clip_render import ClipError
from .studio_video_media import inspect_source
from .voice_import_files import atomic_json
from .voice_import_runtime import downloader_python, ensure_downloader
from .voice_import_source import (ImportCancelled, MediaToolError, _ytdlp, ffmpeg_tool,
                                  inspect_youtube, run_process, youtube_url)

router = APIRouter(prefix=video.BASE, tags=["Studio Clip Farm"])
_MAX_SECONDS = 14400
_RESERVE = 128 * 1024**2


class YouTubeImport(farm.Schema):
    url: str = Field(max_length=2048)
    quality: Literal["source", "1080p60", "720p60", "720p", "480p", "360p", "160p"] = "source"
    start: int = Field(default=0, ge=0, lt=172800)
    end: int | None = Field(default=None, gt=0, le=172800)
    prepare: bool = False

    @field_validator("url")
    @classmethod
    def public_video(cls, value):
        link = value if "://" in value else "https://" + value
        if re.search(r"[\s\\]", link) or len(parse_qs(urlsplit(link).query, keep_blank_values=True).get("v", [])) > 1:
            raise ValueError("Paste one YouTube video or Short.")
        # Never forward tracking parameters, playlist IDs or link timestamps.
        return youtube_url(link)[0]

    @model_validator(mode="after")
    def ordered(self):
        if self.end is not None:
            if self.end <= self.start:
                raise ValueError("The end time must be after the start time.")
            if self.end - self.start > _MAX_SECONDS:
                raise ValueError("Select up to four hours of this recording.")
        return self

    def selection(self):
        return {"video_id": self.url.split("=")[-1], "start": self.start, "quality": self.quality}


def _saved_source(store, cfg):
    # Use the same immutable recording for repeated scans. A fresh edit or a
    # different quality must not accidentally reuse a shorter excerpt.
    selection = cfg.selection()
    for receipt in (store.root / "studio-video" / "sources").glob("*/source.json"):
        if not re.fullmatch("[0-9a-f]{32}", receipt.parent.name):
            continue
        try:
            meta = json.loads(receipt.read_text("utf-8"))
            source = meta.get("youtube") or {}
            if not all(source.get(k) == v for k, v in selection.items()):
                continue
            end = cfg.end if cfg.end is not None else source.get("duration")
            if (source.get("end") == end and meta.get("id") == receipt.parent.name
                    and (receipt.parent / "source.media").stat().st_size == meta.get("size_bytes")):
                return receipt.parent.name
        except (ValueError, AttributeError, OSError):
            continue
    return None


def _runtime(store, stop, report):
    try:
        ffmpeg_tool("ffmpeg")
    except (OSError, ValueError) as exc:
        raise ClipError("Install FFmpeg in Setup before importing a YouTube recording.") from exc
    try:
        return downloader_python(store)
    except ValueError:
        pass
    # First import needs only the small, hash-verified downloader pack. No
    # transcription models are installed by the download step.
    try:
        asyncio.run(ensure_downloader(store, {"cancel": stop}, lambda stage, _: report(2, stage)))
        return downloader_python(store)
    except InterruptedError as exc:
        raise ImportCancelled() from exc
    except (ValueError, OSError, RuntimeError) as exc:
        raise ClipError("Could not install the YouTube downloader. Check your connection or update the tools in My Voices.") from exc


def _download(python, cfg, work, duration, end, stop, report):
    section = cfg.start > 0 or end < duration
    height, _, fps = cfg.quality.partition("p")
    sort = "res,fps" if cfg.quality == "source" else f"res:{height},fps:{fps or '30'}"
    command = [*_ytdlp(python), "--no-cache-dir", "--no-simulate", "--abort-on-unavailable-fragments",
               "--match-filters", "live_status = was_live", "--match-filters", "live_status = not_live",
               "-f", "bv+ba/b", "-S", f"lang,{sort},vcodec:h264,acodec:aac",
               "--merge-output-format", "mp4", "--remux-video", "mp4",
               "--progress", "--newline", "--progress-delta", "1",
               "--progress-template", "download:clip-progress:%(info.vcodec)s:%(info.acodec)s:%(progress._percent_str)s",
               "--print", "after_move:clip-id:%(id)s", "-o", "recording.%(ext)s"]
    if section:
        # Stream-copy cuts can start at a preceding keyframe, shifting the
        # transcript and chat. Only re-encode when a range was requested.
        command += ["--download-sections", f"*{cfg.start}-{end}", "--force-keyframes-at-cuts",
                    "--downloader-args", "ffmpeg_o:-c:v libx264 -preset veryfast -crf 18 -pix_fmt yuv420p "
                    f"-threads 2 -c:a aac -b:a 192k -fs {farm.LIMIT} -progress pipe:1 -f mp4"]
    else:
        command += ["--max-filesize", str(farm.LIMIT)]

    def check_space():
        used = 0
        for partial in work.glob("recording*"):
            try:
                size = partial.stat().st_size
            except FileNotFoundError:
                continue  # Temporary files are renamed while merging.
            used += size
            if size > farm.LIMIT or used > 2 * farm.LIMIT:
                raise ClipError("The recording exceeds 32 GiB. Try a shorter range or lower quality.")
        if shutil.disk_usage(work).free < _RESERVE:
            raise ClipError("Not enough space for this recording. Free disk space or choose a shorter range.")

    def status(line):
        match = re.match(rb"clip-progress:([^:]+):([^:]+):\s*([\d.]+)%", line)
        if match:
            fraction = float(match[3]) / 100
            if match[2] == b"none":
                fraction *= .85
            elif match[1] == b"none":
                fraction = .85 + .15 * fraction
            report(8 + 85 * fraction, "Downloading the YouTube recording.")

    check_space()
    report(8, "Downloading the YouTube recording.")
    output = run_process([*command, "--", cfg.url], cwd=work, cancel=stop, timeout=14400,
                         check_running=check_space, status_line=status,
                         ffmpeg_elapsed=lambda t: report(8 + 85 * min(1, t/(end-cfg.start)), "Cutting the selected range."))
    media = work / "recording.mp4"
    if f"clip-id:{cfg.selection()['video_id']}" not in output.splitlines() or not media.is_file() or not 0 < media.stat().st_size <= farm.LIMIT:
        raise ClipError("YouTube did not return a complete video. Try a shorter range or upload a local recording.")
    return media


def _save(store, folder, cfg, stop, report):
    report(1, "Checking the YouTube tools.")
    python = _runtime(store, stop, report)
    report(4, "Checking the public recording.")
    metadata = inspect_youtube(python, cfg.url, cancel=stop)
    duration = metadata["duration"]
    end = cfg.end if cfg.end is not None else duration
    if not cfg.start < end <= duration:
        raise ClipError(f"Choose a range within this {duration:g}-second recording.")
    if end - cfg.start > _MAX_SECONDS:
        raise ClipError("Select up to four hours of this recording using the start and end times.")
    folder.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=folder.parent, prefix=".youtube-") as directory:
        work = Path(directory).resolve()
        media = _download(python, cfg, work, duration, end, stop, report)
        report(94, "Checking video, sound and duration.")
        info = inspect_source(media)
        if not info["has_audio"] or abs(info["duration"] - (end - cfg.start)) > min(2, (end-cfg.start)*.15):
            raise ClipError("The recording has missing audio or a different length. Retry with a shorter range or a local file.")
        name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', " ", metadata["title"]).strip()[:120] or "YouTube"
        part = f" {cfg.start}–{end:g}s" if cfg.start or end != duration else ""
        youtube = dict(cfg.selection(), duration=duration, end=end)
        data = dict(info, id=folder.name, name=f"{name} [{youtube['video_id']}]{part}.mp4", youtube=youtube,
                    size_bytes=media.stat().st_size, created_at=datetime.now(timezone.utc).isoformat(),
                    media_url=f"{video.BASE}/sources/{folder.name}/media")
        stage = work / "ready"
        stage.mkdir()
        media.rename(stage / "source.media")
        atomic_json(stage / "source.json", data)
        if stop.is_set():
            raise ImportCancelled()
        stage.rename(folder)


def import_youtube(store, source_id, cfg, stop, report):
    folder = video.directory(store, "sources", source_id)
    if stop.is_set():
        raise ImportCancelled()
    reused = (folder / "source.json").is_file() and (folder / "source.media").is_file()
    if not reused:
        try:
            _save(store, folder, cfg, stop, farm.span(report, 0, 35 if cfg.prepare else 100, "YouTube"))
        except ClipError:
            raise
        except MediaToolError as exc:
            if exc.reason_code in ("source_access_required", "youtube_media_denied"):
                raise ClipError("YouTube refused access. Choose a public recording or upload a local copy.") from exc
            raise ClipError("Could not download the recording. Update the YouTube tools in My Voices or upload a local copy.") from exc
        except TimeoutError as exc:
            raise ClipError("YouTube took too long. Check the connection or try a shorter range.") from exc
        except ValueError as exc:
            raise ClipError("Choose a finished, public YouTube video or Short with sound, or upload a local recording.") from exc
    result = dict(source_id=source_id, source_ids=[source_id], reused=reused,
                  message="Opened the saved YouTube recording." if reused else "YouTube recording ready.")
    if cfg.prepare:
        from .studio_clip_week import prepare_source
        result.update(prepare_source(store, source_id, stop, farm.span(report, 35, 65, "Clip Farm")))
    return result


@router.post("/clip-youtube", status_code=202)
async def download_youtube(cfg: YouTubeImport, request: Request, receipt=Depends(video.reserve_submission)):
    signature = video.submission_fingerprint(receipt, cfg.url, "youtube", cfg)
    if previous := receipt.replay(signature):
        return previous
    state = request.app.state
    key = await asyncio.to_thread(_saved_source, state.store, cfg) or new_id()
    return video.submit(state, key, "studio_video_youtube",
                        lambda job, stop, report: import_youtube(state.store, key, cfg, stop, report),
                        receipt, signature)

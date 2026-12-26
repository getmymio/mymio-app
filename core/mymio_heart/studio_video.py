"""Studio source library, local transcription and non-destructive video exports."""
import asyncio
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager, suppress
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, File, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .audio_hardware import threads_for
from .owned_native_process import spawn_owned
from .request_receipts import RequestReceipt, fingerprint, owned_thread, request_identifier
from .storage import new_id
from .studio import join_owned, saved_export_receipt
from .studio_auto_edit import plan_auto_edit
from .studio_episode_media import EpisodeEdit, render_episode, resolve_tracks
from .studio_highlights import plan_clips, scan
from .studio_room_tone import ToneUnavailable, preview_tone
from .studio_video_media import AUDIO_CLOCK, CONTAINERS, LOCAL_INPUT, inspect_source, make_srt, render, suggestions
from .voice_import_files import atomic_json
from .voice_import_models import MODELS, import_language, model_directory, model_ready
from .voice_import_runtime import runtime_installed, runtime_python
from .voice_import_source import ImportCancelled, MediaToolError, ffmpeg_tool, run_process

router = APIRouter(prefix="/api/studio/video", tags=["studio"])
MAX_BYTES = 2 * 1024 ** 3
MAX_WINDOW = 600
BASE = "/api/studio/video"
TRACK_AUDIO = {".mka": "audio/x-matroska", ".webm": "audio/webm", ".wav": "audio/wav", ".ogg": "audio/ogg"}


class Interval(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    start: float = Field(ge=0)
    end: float = Field(gt=0)

    @model_validator(mode="after")
    def ordered(self):
        if self.end <= self.start:
            raise ValueError("The end must be after the start.")
        return self


class CaptionWord(Interval):
    text: str = Field(min_length=1, max_length=500)


class Caption(CaptionWord):
    words: list[CaptionWord] = Field(default_factory=list, max_length=500)
    whole_line_only: bool = False

    @model_validator(mode="after")
    def aligned_words(self):
        previous = self.start
        for word in self.words:
            if word.start < previous or word.end > self.end:
                raise ValueError("Caption word times must be ordered within their line.")
            previous = word.start
        if self.words and "".join(word.text for word in self.words).strip() != self.text.strip():
            raise ValueError("The word timings belong to different caption text.")
        return self


class RoomTone(Interval):
    cut: int = Field(ge=0, le=179, strict=True)


class VideoEdit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    audio_track: int = Field(default=0, ge=0, strict=True)
    ranges: list[Interval] = Field(min_length=1, max_length=180)
    format: Literal["source", "vertical", "square", "landscape", "channel_pair"] = "source"
    framing: Literal["fit", "fill"] = "fit"
    focus: Literal["left", "center", "right", "top", "bottom"] = "center"
    captions: list[Caption] = Field(default_factory=list, max_length=6000)
    episode: EpisodeEdit | None = None
    room_tone: list[RoomTone] = Field(default_factory=list, max_length=128)

    @model_validator(mode='after')
    def check_tone(self):
        if self.episode and self.room_tone:
            raise ValueError('Use a single recording to replace speech with room tone. Guest mixes use separate tracks.')
        previous = {}
        for span in sorted(self.room_tone, key=lambda s: s.start):
            if span.cut >= len(self.ranges):
                raise ValueError('Room tone refers to a cut that no longer exists.')
            cut = self.ranges[span.cut]
            if not (cut.start <= span.start < span.end <= cut.end and .00099 <= span.end-span.start <= 4.00001):
                raise ValueError('Keep each room-tone selection inside its cut and under four seconds.')
            if previous.get(span.cut, 0) > span.start:
                raise ValueError('Room-tone selections must not overlap within a cut.')
            previous[span.cut] = span.end
        return self


class Analysis(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    audio_track: int = Field(default=0, ge=0, strict=True)
    language: str | None = Field(default=None, max_length=32)
    start: float = Field(default=0, ge=0)
    end: float | None = Field(default=None, gt=0)


class CaptionAnalysis(Analysis):
    suggest_portrait_focus: bool = False


class HighlightScan(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    audio_track: int = Field(default=0, ge=0, strict=True)
    start: float = Field(default=0, ge=0)
    end: float | None = Field(default=None, gt=0)
    reactions: bool = True


class AutoEdit(Analysis):
    mode: Literal["highlights", "speech"] = "highlights"
    target: Literal[15, 30, 60] = 30
    count: int = Field(default=3, ge=1, le=3, strict=True)
    brief: str = Field(default="", max_length=320)


def directory(store, group, identifier):
    if not re.fullmatch(r"[0-9a-f]{32}", identifier):
        raise HTTPException(404, "This Studio file could not be found.")
    return store.root / "studio-video" / group / identifier


def get_source(store, identifier, *, include_tracks=False):
    folder = directory(store, "sources", identifier)
    try:
        meta = json.loads((folder / "source.json").read_text("utf-8"))
        if not (folder / "source.media").is_file():
            raise FileNotFoundError()
        if include_tracks and ("video_codec" not in meta or (meta.get("has_audio") and "audio_tracks" not in meta)):
            try:
                meta = {**meta, **legacy_stream_info(folder)}
            except (OSError, MediaToolError, TimeoutError, ValueError):
                pass  # Opening remains possible while media tools are unavailable.
        return folder, meta
    except FileNotFoundError:
        raise HTTPException(404, "This recording is no longer in Studio. Add the source file again.")


@contextmanager
def recording_output(media, name):
    """Write a seekable recording once, including large Clip Farm uploads."""
    if Path(name).suffix.lower() != ".ts":
        with media.open("wb") as output:
            yield output
        return

    # Seeking an unindexed TS can skip the preceding keyframe and leave a short
    # cut completely blank. Build the index while copying the original streams.
    command = [ffmpeg_tool("ffmpeg"), "-hide_banner", "-nostdin", "-v", "error",
               "-protocol_whitelist", "pipe", "-format_whitelist", "mpegts",
               "-fflags", "+genpts", "-i", "pipe:0", "-map", "0:V:0", "-map", "0:a?",
               "-c", "copy", "-abort_on", "empty_output_stream", "-f", "mp4", str(media)]
    process, job = spawn_owned(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL)
    try:
        yield process.stdin
        process.stdin.close()
        if process.wait(timeout=60):
            raise BrokenPipeError()
    except (BrokenPipeError, subprocess.TimeoutExpired) as error:
        raise HTTPException(400, "Could not index this TS recording. Choose a finished MPEG transport stream "
                                 "with video, or convert it to H.264/AAC MP4 and try again.") from error
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
        if job is not None:
            job.close()
        # On Windows flushing a pipe after killing FFmpeg can also raise EINVAL.
        with suppress(OSError):
            process.stdin.close()


def import_source(store, upload, name, *, origin=None):
    extension = Path(name).suffix.lower()
    if extension not in CONTAINERS:
        raise HTTPException(400, "Choose an MP4, M4V, MOV, MKV, WebM or TS recording.")
    identifier = new_id()
    folder = directory(store, "sources", identifier)
    folder.mkdir(parents=True)
    try:
        upload.seek(0, 2)
        total = upload.tell()
        upload.seek(0)
        if total > MAX_BYTES:
            raise HTTPException(413, "This recording exceeds 2 GB. Export a smaller excerpt and try again.")
        if not total:
            raise HTTPException(400, "This recording is empty. Choose a video file.")
        if shutil.disk_usage(folder).free < total + 32 * 1024 ** 2:
            raise HTTPException(507, "Studio needs more local disk space to keep this recording.")
        media = folder / "source.media"
        with recording_output(media, name) as output:
            remaining = total
            while remaining:
                chunk = upload.read(min(remaining, 1024 * 1024))
                if not chunk:
                    break
                output.write(chunk)
                remaining -= len(chunk)
            if remaining or upload.read(1):
                raise HTTPException(409, "The recording changed during import. Wait until your recorder has finished saving, then try again.")
        try:
            data = inspect_source(media)
        except (MediaToolError, TimeoutError):
            raise HTTPException(400, "Studio could not read this recording. Try an MP4 or WebM exported by your recorder.")
        meta = {"id": identifier, "name": name, **data, "size_bytes": media.stat().st_size,
                "created_at": datetime.now(timezone.utc).isoformat(), "media_url": f"{BASE}/sources/{identifier}/media"}
        if origin:
            meta["origin"] = origin
        atomic_json(folder / "source.json", meta)
        return meta
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise


@router.post("/sources", status_code=201)
async def upload_source(request: Request, file: UploadFile = File(...)):
    name = (file.filename or "").replace("\\", "/").split("/")[-1]
    try:
        if not name or len(name) > 250 or any(ord(c) < 32 for c in name):
            raise HTTPException(400, "Choose a recording with a readable filename.")
        return await owned_thread(import_source, request.app.state.store, file.file, name)
    finally:
        await file.close()


@router.get("/sources")
def list_sources(request: Request):
    store = request.app.state.store
    recordings = []
    for info in (store.root / "studio-video" / "sources").glob("*/source.json"):
        if re.fullmatch(r"[0-9a-f]{32}", info.parent.name):
            try:
                _, meta = get_source(store, info.parent.name)
            except (HTTPException, OSError, ValueError):
                continue  # A concurrently removed or incomplete import does not hide other sources.
            if meta.get("origin") != "episode_track":
                recordings.append(meta)
    return {"sources": sorted(recordings, key=lambda s: s.get("created_at", ""), reverse=True)}


@router.get("/sources/{identifier}")
def source_metadata(identifier: str, request: Request):
    return get_source(request.app.state.store, identifier, include_tracks=True)[1]


@lru_cache(maxsize=64)
def legacy_stream_info(folder):
    # The managed source ID is immutable. Opening an old recording inspects just
    # that file and never rewrites a user's import or probes the whole library.
    info = inspect_source(folder / "source.media")
    return {key: info[key] for key in ("audio_tracks", "video_codec", "timing_warning") if key in info}


async def validate_audio_track(folder, meta, track):
    if track == 0:
        return  # Works with silent video and with every version of the source metadata.
    tracks = meta.get("audio_tracks")
    if tracks is None:
        try:
            tracks = (await asyncio.to_thread(legacy_stream_info, folder)).get("audio_tracks", [])
        except (OSError, MediaToolError, TimeoutError, ValueError):
            raise HTTPException(409, "Studio could not check the audio tracks. Reopen the recording or choose track 1.")
    if not any(t["index"] == track for t in tracks):
        raise HTTPException(400, "This audio track is unavailable. Choose a track from this recording.")


@router.get("/sources/{identifier}/audio-preview")
async def audio_preview(identifier: str, request: Request, track: int = Query(ge=0), start: float = Query(default=0, ge=0, allow_inf_nan=False)):
    state = request.app.state
    folder, meta = get_source(state.store, identifier)
    if not meta["has_audio"] or start >= meta["duration"]:
        raise HTTPException(400, "Choose a point with audio inside this recording.")
    await validate_audio_track(folder, meta, track)
    if getattr(state, "studio_audio_preview_active", False):
        raise HTTPException(409, "Another audio preview is loading. Try again in a moment.")

    def sample():
        with tempfile.TemporaryDirectory(prefix="mymio-track-") as scratch:
            wav = Path(scratch) / "preview.wav"
            run_process([ffmpeg_tool("ffmpeg"), "-hide_banner", "-v", "error", "-nostdin", *LOCAL_INPUT,
                         "-ss", str(start), "-threads", "1", "-i", folder / "source.media", "-map", f"0:a:{track}",
                         "-t", "6", "-af", AUDIO_CLOCK, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav], timeout=15)
            return wav.read_bytes()

    state.studio_audio_preview_active = True
    try:
        pcm = await owned_thread(sample)
        return Response(pcm, media_type="audio/wav", headers={"Cache-Control": "private, max-age=300"})
    except (OSError, MediaToolError, TimeoutError):
        raise HTTPException(422, "Studio could not preview this track. Try another point in the recording.")
    finally:
        state.studio_audio_preview_active = False


@router.get("/sources/{identifier}/room-tone")
async def room_tone_preview(identifier: str, request: Request, track: int = Query(ge=0),
                            start: float = Query(ge=0, allow_inf_nan=False), end: float = Query(gt=0, allow_inf_nan=False),
                            cut_start: float = Query(default=0, ge=0, allow_inf_nan=False),
                            cut_end: float | None = Query(default=None, gt=0, allow_inf_nan=False), original: bool = False):
    state = request.app.state
    folder, meta = get_source(state.store, identifier)
    limit = min(cut_end or meta['duration'], meta['duration'])
    if not meta['has_audio'] or not (cut_start <= start < end <= limit and .00099 <= end-start <= 4.00001):
        raise HTTPException(400, 'Select up to four seconds of speech inside this cut.')
    await validate_audio_track(folder, meta, track)
    if getattr(state, 'studio_audio_preview_active', False):
        raise HTTPException(409, 'Another audio preview is loading. Try again in a moment.')

    def sample():
        with tempfile.TemporaryDirectory(prefix='studio-tone-') as scratch:
            return preview_tone(folder / 'source.media', LOCAL_INPUT, track, Interval(start=start, end=end),
                                meta['duration'], Path(scratch) / 'audio.pcm', cut_start, limit, original)

    state.studio_audio_preview_active = True
    try:
        pcm = await owned_thread(sample)
        return Response(pcm, media_type='audio/wav', headers={'Cache-Control': 'no-store'})
    except ToneUnavailable as error:
        raise HTTPException(422, str(error)) from None
    except (OSError, MediaToolError, TimeoutError):
        raise HTTPException(422, 'Could not prepare the room-tone preview. Check this recording and try again.') from None
    finally:
        state.studio_audio_preview_active = False


@router.get("/sources/{identifier}/media")
def source_playback(identifier: str, request: Request):
    folder, meta = get_source(request.app.state.store, identifier)
    extension = Path(meta["name"]).suffix.lower()
    media_type = TRACK_AUDIO.get(extension) if meta.get("has_video") is False else CONTAINERS.get(extension)
    if not media_type:
        raise HTTPException(415, "This recording cannot be played in Studio. Prepare it again from Guest Room.")
    return FileResponse(folder / "source.media", media_type=media_type,
                        headers={"X-Content-Type-Options": "nosniff"})


def controls(state):
    if not hasattr(state, "studio_video_jobs"):
        state.studio_video_jobs = {}
    return state.studio_video_jobs


@router.delete("/sources/{identifier}")
async def delete_source(identifier: str, request: Request):
    state = request.app.state
    folder, _ = get_source(state.store, identifier)
    if any(source == identifier for source, _ in controls(state).values()):
        raise HTTPException(409, "Wait for the current Studio job or stop it before removing this recording.")
    if (folder / 'clip-farm').is_dir():
        from .studio_clip_archive import recover_legacy
        try:
            await owned_thread(recover_legacy, state.store, identifier)
        except OSError as exc:
            raise HTTPException(409, 'Could not preserve your exported clips. Check free space and retry.') from exc
        if any(source == identifier for source, _ in controls(state).values()):
            raise HTTPException(409, "Wait for the current Studio job or stop it before removing this recording.")
    # Invalidate the public ID before an asynchronous filesystem operation can race a new edit.
    trash = folder.with_name(".remove-" + new_id())
    try:
        folder.rename(trash)
    except OSError:
        raise HTTPException(409, "This recording is in use. Close its player and try again.")
    try:
        await owned_thread(shutil.rmtree, trash)
    except OSError:
        if (trash / "source.media").exists():
            trash.rename(folder)
        raise HTTPException(409, "Studio could not release the recording. Close its player and try again.")
    return {"removed": True}


def recognize_model(store):
    if runtime_installed(store):
        for candidate in ("whisper-large-v3", "whisper-large-v3-turbo", "whisper-small", "whisper-base", "whisper-tiny"):
            if model_ready(store.root, candidate, verify_hash=True):
                return candidate
    raise HTTPException(409, detail={"code": "studio_whisper_setup", "message": "Speech recognition needs a local Whisper model and the shared media tools. Choose Set up speech analysis in Studio. Your manual cuts and exports are available."})


def analyze(store, folder, model, start, end, language, cancel, report, audio_track=0, clip_farm=False):
    key = [5, model, start, end, language, audio_track, clip_farm]
    cache = folder / ("analysis-" + fingerprint(key) + ".json")
    for path in (cache, folder / "analysis.json"):
        try:
            saved = json.loads(path.read_text("utf-8"))
            if saved.get("key") == key:
                return saved["result"]
        except (OSError, ValueError, KeyError, AttributeError):
            continue
    with tempfile.TemporaryDirectory(dir=folder, prefix="transcript-") as scratch:
        wav = Path(scratch) / "speech.wav"
        report(3, "Preparing audio from the selected part of the recording.")
        run_process([ffmpeg_tool("ffmpeg"), "-hide_banner", "-loglevel", "error", "-nostdin", *LOCAL_INPUT,
                     "-ss", str(start), "-i", folder / "source.media", "-t", str(end-start), "-map", f"0:a:{audio_track}",
                     "-vn", "-ar", "16000", "-ac", "1", "-af", AUDIO_CLOCK, "-c:a", "pcm_s16le", wav],
                    cancel=cancel, timeout=max(60, end-start))
        label = MODELS.get(model, {}).get("name", "Whisper")
        report(10, f"Listening for speech with {label}.")
        result_file = Path(scratch) / "captions.json"
        budget = max(600, (end-start) * 16) if model.startswith("whisper-large-") else max(240, (end-start) * 8)
        run_process([runtime_python(store), "-I", "-u", Path(__file__).with_name("studio_video_asr.py"),
                     model_directory(store.root, model), wav, result_file, language or "", str(threads_for(store)),
                     str(start), str(end-start), *(["clip-farm"] if clip_farm else [])],
                    cancel=cancel, timeout=budget,
                    progress=lambda p: report(10 + .85 * p["percent"], "Checking for missed speech."
                                              if p.get("recovery") else f"Transcribing with {label}."))
        result = json.loads(result_file.read_text("utf-8"))
    result.update(start=start, end=end, suggestions=suggestions(result["cues"]))
    if result.get("gap_check_failed"):
        return result
    try:
        atomic_json(cache, {"key": key, "result": result})
        previous = sorted(folder.glob("analysis-*.json"), key=lambda path: path.stat().st_mtime, reverse=True)
        for stale in previous[15:]:
            stale.unlink(missing_ok=True)
    except OSError:
        pass
    return result


def reuse_video(store, cache, key, destination, files, stop):
    # Captions are a sidecar. A text correction should not re-encode the same pictures.
    try:
        cached = json.loads(cache.read_text("utf-8"))
        if cached.get("key") != key or not re.fullmatch(r"[a-f0-9]{32}", str(cached.get("id", ""))):
            return False
        previous = directory(store, "exports", cached["id"])
        job = store.find("jobs", cached["id"])
        if not job or job.get("status") != "complete" or not all((previous / name).is_file() for name in files):
            return False
    except (OSError, ValueError):
        return False
    for name in files:
        try:
            os.link(previous / name, destination / name)
        except OSError:
            # Portable filesystems may not support hard links. Keep copying cancellable.
            with (previous / name).open("rb") as src, (destination / name).open("wb") as dst:
                while chunk := src.read(1024 * 1024):
                    if stop.is_set():
                        raise ImportCancelled()
                    dst.write(chunk)
    return True


async def reserve_submission(request: Request):
    store = request.app.state.store
    receipt = RequestReceipt(store, "studio_video_job", request.headers.get("x-mymio-request-id"))
    if receipt.key and receipt.key in getattr(store, "_pending_request_receipts", set()):
        raise HTTPException(409, detail={"code": "studio_submission_pending", "message": "Studio is already accepting this task."})
    with receipt:
        yield receipt


@router.get("/requests/{request_id}")
def submission_status(request_id: str, request: Request, response: Response):
    request_identifier(request_id)
    response.headers["Cache-Control"] = "no-store"
    store = request.app.state.store
    key = f"studio_video_job:{request_id}"
    with store.lock:
        saved = saved_export_receipt(store, key)
        if saved is None:
            state = "pending" if key in getattr(store, "_pending_request_receipts", set()) else "not_found"
            return {"request_id": request_id, "state": state}
        job = store.find("jobs", saved["resource_id"])
        if not job:
            return {"request_id": request_id, "state": "unavailable"}
        return {"request_id": request_id, "state": "accepted", "job_id": job["id"],
                "kind": job["kind"], "source_id": job["source_id"]}


def submission_fingerprint(receipt, source, kind, payload):
    if not receipt.key:
        return None
    data = payload.model_dump()
    if data.get('room_tone') == []:
        del data['room_tone']
    return fingerprint([source, kind, data])


def submit(state, source_id, kind, operation, receipt, signature):
    if controls(state):
        raise HTTPException(409, "Studio is already processing a video. Let it finish or stop that job first.")
    stop = threading.Event()
    identifier = new_id()
    job = receipt.append("jobs", {"id": identifier, "source_id": source_id, "kind": kind, "status": "queued",
        "message": "Studio is preparing your job.", "progress": 0, "eta_seconds": None, "result": None,
        "created_at": datetime.now(timezone.utc).isoformat()}, signature, "Studio could not save this task. Check its status and retry.")
    controls(state)[identifier] = (source_id, stop)

    def update(**changes):
        with state.store.lock:
            job.update(changes)
            state.store.save()
        state.activity.record_job(job)

    started = time.monotonic()
    last_write = 0.
    def report(percent, message):
        nonlocal last_write
        now = time.monotonic()
        if stop.is_set():
            raise ImportCancelled()
        percent = max(job["progress"], min(percent, 99))
        if message != job["message"] or int(percent) > job["progress"] and now - last_write >= 1.5:
            elapsed = now - started
            eta = round(elapsed * (100-percent) / percent) if percent > 10 and elapsed >= 5 else None
            update(status="running", progress=int(percent), message=message, eta_seconds=eta)
            last_write = now

    stopped = ("Import stopped. Completed recordings and drafts are still available."
               if kind in ("studio_video_twitch", "studio_video_youtube", "studio_video_watch")
               else "Studio stopped this job. Your recording is still available.")

    async def work():
        worker = asyncio.create_task(asyncio.to_thread(operation, identifier, stop, report))
        try:
            result = await asyncio.shield(worker)
            # A cancellation that arrived after the worker committed a valid export cannot erase it.
            if kind == "studio_video_scout":
                message = "Highlight scan complete. Review the detected moments." if result["moments"] else "Scan complete. No distinctive picture or sound changes were found."
            elif kind == "studio_video_transcription":
                message = "Your transcript and suggested cuts are ready." if result["cues"] else "No speech was found in this passage. Try another range or make a manual cut."
            elif kind == "studio_video_prepare":
                message = "Review your suggested cuts and captions." if result["clips"] else "No suitable cuts were found in this range."
            elif kind in ("studio_video_farm", "studio_video_twitch", "studio_video_youtube",
                          "studio_video_week", "studio_video_watch"):
                message = result["message"]
            elif kind == "studio_episode_package":
                message = "Your episode package is ready to download."
            elif kind == "studio_video_finish":
                message = "Your finished copy is ready for comparison."
            else:
                message = "Your edit is ready."
            update(status="complete", progress=100, eta_seconds=None, message=message, result=result)
        except asyncio.CancelledError:
            stop.set()
            try:
                await join_owned(worker)
            except Exception:
                pass
            update(status="cancelled", eta_seconds=None, message=stopped)
            raise
        except ImportCancelled:
            update(status="cancelled", eta_seconds=None, message=stopped)
        except (ValueError, OSError, TimeoutError, RuntimeError) as error:
            if isinstance(error, OSError) and error.errno == 28:
                message = "The disk is full. Free space and retry this edit."
            elif kind == "studio_video_youtube":
                message = (str(error) if getattr(error, 'public_clip_error', False) else
                           "YouTube import stopped. Check the link and available storage, then retry.")
            elif kind in ("studio_video_twitch", "studio_video_watch"):
                message = (str(error) if getattr(error, 'public_clip_error', False) else
                           "Twitch import stopped. Check your connection and disk space, then retry a shorter range.")
            elif kind in ("studio_video_farm", "studio_video_week"):
                message = job['message'].rstrip('.') + ' stopped. ' + (
                    str(error) if getattr(error, 'public_clip_error', False) else
                    'Check the recording and retry. Completed passes and saved decisions are kept.')
            elif isinstance(error, TimeoutError):
                message = "This pass took too long. Select a shorter part of the recording and retry."
            elif kind == "studio_video_finish":
                message = str(error) if getattr(error, "public_finish_error", False) else "Studio could not finish this copy. Try a shorter range or disable stabilization. Your original is safe."
            elif isinstance(error, ToneUnavailable):
                message = str(error)
            elif kind == "studio_video_export":
                message = "Studio could not encode this selection. Try a shorter cut or a standard H.264 recording."
            elif kind == "studio_video_scout":
                message = "Studio could not scan this recording. Try a shorter range or a standard MP4. You can still select cuts in the source monitor."
            elif kind == "studio_video_prepare":
                message = "Studio could not finish this draft. Try a shorter range or make cuts from the source monitor."
            elif kind == "studio_episode_package":
                message = "Studio could not build the episode package. Check that the media tools are installed and there is enough disk space."
            else:
                message = "The local recognizer could not read this passage. Try another range or repair the media tools in My Voices."
            update(status="failed", eta_seconds=None, message=message)
        finally:
            controls(state).pop(identifier, None)

    task = asyncio.create_task(work())
    state.tasks.add(task)
    def done(finished):
        state.tasks.discard(finished)
        if finished.cancelled() and controls(state).pop(identifier, None) is not None:
            update(status="cancelled", message="Studio closed before this job started. You can retry.")
        elif not finished.cancelled() and finished.exception():
            update(status="failed", eta_seconds=None, message="Studio could not finish this job. Your recording is still available.")
    task.add_done_callback(done)
    return job


@router.post("/sources/{identifier}/scout", status_code=202)
async def scout_source(identifier: str, payload: HighlightScan, request: Request, receipt=Depends(reserve_submission)):
    state = request.app.state
    signature = submission_fingerprint(receipt, identifier, "scout", payload)
    if previous := receipt.replay(signature):
        return previous
    folder, meta = get_source(state.store, identifier)
    end = payload.end if payload.end is not None else min(meta["duration"], payload.start + MAX_WINDOW)
    if not payload.start < end <= meta["duration"] or end - payload.start > MAX_WINDOW:
        raise HTTPException(400, "Choose up to ten minutes inside this recording for each highlight scan.")
    await validate_audio_track(folder, meta, payload.audio_track)
    return submit(state, identifier, "studio_video_scout", lambda _, stop, report:
                  scan(state.store, folder, meta, payload.start, end, payload.reactions, stop, report, payload.audio_track), receipt, signature)


@router.post("/sources/{identifier}/analyze", status_code=202)
async def analyze_source(identifier: str, payload: CaptionAnalysis, request: Request, receipt=Depends(reserve_submission)):
    state = request.app.state
    # Keep the fingerprint for existing submissions without portrait analysis.
    recipe = payload if payload.suggest_portrait_focus else Analysis.model_validate(payload.model_dump(exclude={'suggest_portrait_focus'}))
    signature = submission_fingerprint(receipt, identifier, "analyze", recipe)
    if previous := receipt.replay(signature):
        return previous
    folder, meta = get_source(state.store, identifier)
    end = payload.end if payload.end is not None else min(meta["duration"], payload.start + MAX_WINDOW)
    if not payload.start < end <= meta["duration"] or end - payload.start > MAX_WINDOW:
        raise HTTPException(400, "Choose a passage within the recording, up to 10 minutes per transcription.")
    if not meta["has_audio"]:
        raise HTTPException(400, "This recording has no audio track. Make a manual cut or choose another video for captions.")
    await validate_audio_track(folder, meta, payload.audio_track)
    language = import_language(payload.language or "auto")
    model = await asyncio.to_thread(recognize_model, state.store)
    get_source(state.store, identifier)
    def run(_, stop, report):
        result = analyze(state.store, folder, model, payload.start, end, None if language == "auto" else language,
                         stop, report, payload.audio_track)
        if not payload.suggest_portrait_focus:
            return result
        report(96, "Checking whether the speaker fits a portrait crop.")
        from .show_highlights import suggest_portrait_focus
        return {**result, "portrait_focus": suggest_portrait_focus(state.store, folder, meta, result["cues"],
                                                                   stop, payload.audio_track)}

    return submit(state, identifier, "studio_video_transcription", run, receipt, signature)


@router.post("/sources/{identifier}/prepare", status_code=202)
async def prepare_edit(identifier: str, payload: AutoEdit, request: Request, receipt=Depends(reserve_submission)):
    state = request.app.state
    signature = submission_fingerprint(receipt, identifier, "prepare", payload)
    if previous := receipt.replay(signature):
        return previous
    folder, meta = get_source(state.store, identifier)
    end = payload.end if payload.end is not None else min(meta["duration"], payload.start + MAX_WINDOW)
    if not payload.start < end <= meta["duration"] or end - payload.start > MAX_WINDOW:
        raise HTTPException(400, "Choose a range of up to ten minutes to make a draft.")
    if payload.mode == "speech" and not meta["has_audio"]:
        raise HTTPException(400, "This recording has no audio track. Try Find highlights for picture-based suggestions.")
    await validate_audio_track(folder, meta, payload.audio_track)
    try:
        language = import_language(payload.language or "auto")
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    if payload.mode == "speech":
        model = await asyncio.to_thread(recognize_model, state.store)
        def recognition(_):
            return model
    else:
        recognition = recognize_model
    get_source(state.store, identifier)
    loop = asyncio.get_running_loop()
    brief = payload.brief.strip()
    options = payload.model_copy(update={"language": language, "brief": brief if len(brief) >= 3 else ""})

    def prepare(_, stop, report):
        return plan_auto_edit(loop, state.store, folder, meta, options, payload.start, end,
                              recognition, scan, analyze, plan_clips, stop, report)

    return submit(state, identifier, "studio_video_prepare", prepare, receipt, signature)


@router.post("/sources/{identifier}/export", status_code=202)
async def export_video(identifier: str, payload: VideoEdit, request: Request, receipt=Depends(reserve_submission)):
    state = request.app.state
    signature = submission_fingerprint(receipt, identifier, "export", payload)
    if previous := receipt.replay(signature):
        return previous
    folder, meta = get_source(state.store, identifier)
    if any(r.end > meta["duration"] + .001 or r.end - r.start < .099999 for r in payload.ranges):
        raise HTTPException(400, "Keep every cut inside the source and at least 0.1 seconds long.")
    max_minutes = 120 if meta.get('episode_id') else 30
    if sum(r.end-r.start for r in payload.ranges) > max_minutes*60:
        raise HTTPException(400, f"Keep the combined cut under {max_minutes} minutes per export.")
    if any(c.end > meta["duration"] + .001 for c in payload.captions):
        raise HTTPException(400, "A caption is outside this recording. Check its times before exporting.")
    if payload.room_tone and not meta['has_audio']:
        raise HTTPException(400, 'This recording does not have sound for room-tone replacement.')
    episode = None
    if payload.episode is not None:
        try:
            episode = await asyncio.to_thread(resolve_tracks,meta,payload.episode,
                lambda source_id:get_source(state.store,source_id),state.store.root/'studio-video'/'sources',folder/'source.media')
        except ValueError as error:
            raise HTTPException(422,str(error)) from None
    else:
        await validate_audio_track(folder, meta, payload.audio_track)

    def encode(job_id, stop, report):
        output = directory(state.store, "exports", job_id)
        output.mkdir(parents=True)
        try:
            with tempfile.TemporaryDirectory(dir=output, prefix="encoding-") as scratch:
                work = Path(scratch)
                settings = {"renderer": 2, "format": payload.format, "ranges": [r.model_dump() for r in payload.ranges]}
                if payload.audio_track:
                    settings["audio_track"] = payload.audio_track
                if payload.room_tone:
                    settings['room_tone'] = [s.model_dump() for s in payload.room_tone]
                if payload.format != "source" and payload.framing == "fill":
                    settings.update(framing="fill", focus=payload.focus)
                if episode is not None:
                    settings['episode'] = {'edit':payload.episode.model_dump(),
                                           'tracks':[(t.source_id,t.offset,t.duration) for t in episode[0]]}
                video_key = fingerprint(settings)
                pair = payload.format == "channel_pair"
                files = ("edit.mp4", "vertical.mp4") if pair else ("edit.mp4",)
                cache = folder / ("last-channel-pair.json" if pair else "last-video.json")
                report(2, "Checking for reusable video from your last export.")
                reused = reuse_video(state.store, cache, video_key, work, files, stop)
                if reused:
                    duration = sum(r.end-r.start for r in payload.ranges)
                    report(96, "Reusing the finished video and updating your captions.")
                elif episode is not None:
                    duration = render_episode(meta, work, payload, *episode, threads_for(state.store), stop, report)
                else:
                    duration = render(folder / "source.media", meta, work, payload, threads_for(state.store), stop, report)
                srt = make_srt(payload.ranges, payload.captions, payload.room_tone)
                if srt:
                    (output / "captions.srt").write_text(srt, encoding="utf-8")
                for name in files:
                    (work / name).replace(output / name)
            if not reused:
                try:
                    atomic_json(cache, {"id":job_id, "key":video_key})
                except OSError:
                    pass  # Cache bookkeeping cannot invalidate a completed downloadable edit.
            return {"duration": duration, "format":payload.format, "source_name":meta["name"], "source_id":identifier,
                    "ranges":[r.model_dump() for r in payload.ranges], "audio_track":payload.audio_track,
                    **({'room_tone':settings['room_tone']} if payload.room_tone else {}),
                    **({"episode":payload.episode.model_dump()} if episode is not None else {}),
                    "reused_video":reused, "video_url": f"{BASE}/exports/{job_id}/video",
                    **({"vertical_url": f"{BASE}/exports/{job_id}/vertical"} if pair else {}),
                    "srt_url": f"{BASE}/exports/{job_id}/captions" if srt else None}
        except BaseException:
            shutil.rmtree(output, ignore_errors=True)
            raise
    return submit(state, identifier, "studio_video_export", encode, receipt, signature)


@router.post("/jobs/{identifier}/cancel")
async def cancel_job(identifier: str, request: Request):
    state = request.app.state
    job = state.store.find("jobs", identifier)
    if not job or job.get("kind") not in ("studio_video_export", "studio_video_transcription", "studio_video_scout", "studio_video_prepare", "studio_video_finish", "studio_video_farm", "studio_video_twitch", "studio_video_week", "studio_video_youtube", "studio_video_watch"):
        raise HTTPException(404, "Studio job not found.")
    if entry := controls(state).get(identifier):
        entry[1].set()
    return job


@router.get("/exports/{identifier}/{asset}")
def download(identifier: str, asset: Literal["video", "vertical", "captions"], request: Request):
    store = request.app.state.store
    folder = directory(store, "exports", identifier)
    job = store.find("jobs", identifier)
    name, mime = {"video": ("edit.mp4", "video/mp4"), "vertical": ("vertical.mp4", "video/mp4"),
                  "captions": ("captions.srt", "application/x-subrip")}[asset]
    if not job or job.get("kind") != "studio_video_export" or job.get("status") != "complete" or not (folder / name).is_file():
        raise HTTPException(404, "This export is not available. Wait for Studio to finish or export it again.")
    variant = (job.get("result") or {}).get("format")
    if asset == "video" and variant in ("landscape", "channel_pair", "vertical", "square"):
        name_on_disk = ("landscape" if variant == "channel_pair" else variant) + ".mp4"
    else:
        name_on_disk = name
    source_name = (job.get("result") or {}).get("source_name", "")
    stem = re.sub(r'[^\w. -]+', "-", Path(source_name).stem).strip(". -")[:80]
    filename = (stem + "-" if stem else "mymio-") + name_on_disk
    return FileResponse(folder / name, media_type=mime, filename=filename)

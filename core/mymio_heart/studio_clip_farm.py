"""Clip Farm sessions live beside the immutable source, outside the global job log."""
from __future__ import annotations

import asyncio
from collections import Counter
from contextlib import ExitStack
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import re
import shutil
import sys
import threading
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from . import studio_video as video
from . import studio_clip_brain as brain
from . import studio_clip_eyes as eyes
from .studio_clip_render import DIMENSIONS, ClipError, ClipRender, Panel, render_clip
from .studio_clip_schema import TITLE_LIMIT
from .studio_clip_screens import MAX_IMAGE_BYTES, ClipScreen, check_image, save_image, screen_png
from .studio_clip_subtitles import edited_cues
from .studio_clip_overlay import Replay
from . import studio_clip_chat as replay
from . import studio_clip_chat_scan as twitch
from .request_receipts import fingerprint, owned_thread, request_identifier
from .storage import new_id
from .studio_video_media import CONTAINERS, inspect_source, make_srt
from .voice_import_files import atomic_json
from .voice_import_models import MODELS
from .voice_import_source import ImportCancelled, MediaToolError

router = APIRouter(prefix=video.BASE, tags=["Studio Clip Farm"])
ROOT = '/sources/{identifier}/clip-farm'
LIMIT = 32 * 1024**3
SESSION_LOCK = threading.RLock()


class Schema(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, strict=True, str_strip_whitespace=True)


class TimelineWord(Schema):
    # Keep leading spaces, which carry word boundaries in Whisper transcripts.
    model_config = ConfigDict(str_strip_whitespace=False)
    start: float = Field(ge=0)
    end: float = Field(ge=0)
    text: str = Field(min_length=1, max_length=500)


class Line(Schema):
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    text: str = Field(min_length=1, max_length=500)
    words: list[TimelineWord] = Field(default_factory=list, max_length=500)

    @model_validator(mode="after")
    def check_words(self):
        previous = self.start - .001
        for word in self.words:
            if not word.text.strip() or word.start < previous or word.end < word.start or word.end > self.end + .001:
                raise ValueError("Keep word timestamps in order and inside their caption.")
            previous = word.start
        if self.words and "".join("".join(w.text for w in self.words).split()) != "".join(self.text.split()):
            raise ValueError("These word timings belong to different caption text.")
        return self


class Discover(Schema):
    chat: Replay | None = None
    chat_scan: twitch.ChatScan | None = None
    audio_track: int = Field(default=0, ge=0)
    language: str = Field(default="auto", min_length=2, max_length=32)
    min_seconds: float = Field(default=15, ge=1, le=300)
    max_seconds: float = Field(default=45, ge=1, le=300)
    threshold: int = Field(default=65, ge=0, le=100)
    limit: int = Field(default=12, ge=1, le=60)
    categories: list[str] = Field(default_factory=list, max_length=19)
    triggers: list[str] = Field(default_factory=list, max_length=60)
    captions: list[Line] = Field(default_factory=list, max_length=30000)
    transcribe: bool = True
    reuse_captions: str | None = Field(default=None, pattern='^[0-9a-f]{32}$')
    use_ai: bool = True
    reactions: bool = True
    detect_regions: bool = True
    format: Literal['vertical','landscape','square'] = 'vertical'
    layout: Literal['auto', 'center', 'fit', 'duo', 'guests', 'play', 'read', 'side', 'pip',
                    'trio', 'follow', 'host', 'caster', 'interview'] = 'auto'
    custom_panels: list[Panel] | None = Field(default=None, min_length=1, max_length=6)

    @model_validator(mode='after')
    def check(self):
        if self.min_seconds > self.max_seconds:
            raise ValueError("Choose a maximum at least as long as the minimum.")
        if self.reuse_captions and self.captions:
            raise ValueError("Choose either saved or uploaded captions.")
        if set(self.categories) - brain.CATEGORY_LABELS.keys():
            raise ValueError("Choose a listed type of moment.")
        if not self.categories and not self.chat_scan:
            raise ValueError("Choose a type of moment or scan Twitch chat.")
        if self.chat_scan and (self.chat_scan.mode == "only" or not self.categories):
            # Keep supplied captions for subtitles without using them to choose moments.
            self.chat_scan.mode = "only"
            self.categories = []
            self.transcribe = self.use_ai = self.reactions = False
        if any(not t or len(t) > 100 for t in self.triggers):
            raise ValueError("Use trigger phrases between 1 and 100 characters.")
        if self.categories == ["trigger"] and not self.triggers:
            raise ValueError("Enter a phrase to listen for.")
        if any(c.start >= c.end for c in self.captions) or any(
                a.start > b.start for a, b in zip(self.captions, self.captions[1:])):
            raise ValueError("Check caption times and keep the lines in chronological order.")
        if sum(len(c.text) for c in self.captions) > 2_000_000:
            raise ValueError("Use a shorter subtitle file.")
        video.import_language(self.language)
        return self


class Decision(Schema):
    revision: int = Field(ge=0)
    status: Literal['accepted', 'rejected', 'pending']
    spec: ClipRender
    title: str | None = Field(default=None, min_length=1, max_length=TITLE_LIMIT)

    @field_validator('title', mode='before')
    @classmethod
    def clean_title(cls, value):
        if not isinstance(value, str):
            return value
        text = ' '.join(value.split())
        if re.search(r'[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]', text):
            raise ValueError('Remove hidden control characters from the title.')
        return text


class ScreenPreview(Schema):
    screen: ClipScreen
    format: Literal['vertical', 'landscape', 'square']


class Target(Schema):
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)
    w: float = Field(gt=0, le=1)
    h: float = Field(gt=0, le=1)


class Reframe(Schema):
    revision: int = Field(ge=0)
    target: Target | None = None
    channel: Literal['object', 'camera', 'camera2'] = 'object'
    scene_index: int | None = Field(default=None, ge=0, lt=48)
    smoothing: float | None = Field(default=None, ge=0, le=1)

    @model_validator(mode="after")
    def check(self):
        r = self.target
        if r and (min(r.w, r.h) < .001 or r.x + r.w > 1.00001 or r.y + r.h > 1.00001):
            raise ValueError("Draw a larger box inside the picture.")
        if not r and (self.scene_index is not None or self.channel != 'object'):
            raise ValueError("Draw the subject to track before choosing a camera or scene.")
        if self.smoothing is not None and self.channel == 'object':
            raise ValueError("Smoothing is only available for camera tracking.")
        return self


class Selection(Schema):
    revisions: dict[str, int] = Field(min_length=1, max_length=60)


@router.post("/clip-recordings", status_code=201)
async def import_stream(request: Request, name: str):
    """Stream to the source volume once. Avoid spooling multi-GB files twice."""
    if (not name or len(name) > 250 or any(ord(c) < 32 for c in name) or '/' in name or '\\' in name
            or Path(name).suffix.lower() not in CONTAINERS):
        raise HTTPException(400, "Choose an MP4, M4V, MOV, MKV, WebM or TS recording.")
    length = request.headers.get("content-length", "")
    if not length.isdigit() or not 0 < int(length) <= LIMIT:
        raise HTTPException(413, "Choose a non-empty recording up to 32 GiB.")
    total = int(length)
    key = new_id()
    folder = video.directory(request.app.state.store, 'sources', key)
    staging = folder.with_name('.upload-' + key)
    staging.mkdir(parents=True)
    try:
        if shutil.disk_usage(staging).free < total + 128 * 1024**2:
            raise HTTPException(507, "Free some disk space to store this recording.")
        destination = staging / 'source.media'
        written = 0
        # Register the writer in the worker that opens it. Cancellation during
        # either startup or upload must close FFmpeg before removing staging.
        writer = ExitStack()
        try:
            output = await owned_thread(writer.enter_context, video.recording_output(destination, name))
            async for packet in request.stream():
                if written + len(packet) > total:
                    raise HTTPException(413, "The size changed during upload. Finish recording and try again.")
                written += await owned_thread(output.write, packet)
            if written != total:
                raise HTTPException(400, "The recording did not finish uploading.")
        finally:
            await owned_thread(writer.__exit__, *sys.exc_info())
        info = await owned_thread(inspect_source, destination)
        meta = dict(info, id=key, name=name, size_bytes=destination.stat().st_size, created_at=datetime.now(timezone.utc).isoformat(),
                    media_url=f"{video.BASE}/sources/{key}/media")
        atomic_json(staging/'source.json', meta)
        staging.rename(folder)
        return meta
    except (MediaToolError, TimeoutError, ValueError):
        raise HTTPException(400, "Choose a playable recording up to four hours long and up to 8K resolution.")
    except OSError:
        raise HTTPException(507, "Studio could not store this recording. Check your disk space.")
    finally:
        if staging.exists():
            await owned_thread(shutil.rmtree, staging, ignore_errors=True)


def load(path: Path, default=None):
    try:
        return json.loads(path.read_text('utf-8'))
    except FileNotFoundError:
        return default


def batch_path(folder, key):
    return folder/'clip-farm'/request_identifier(key)/'review.json'


def read_batch(folder, key):
    data = load(batch_path(folder, key))
    if data is None:
        raise HTTPException(404, "This review is no longer available.")
    # Reviews saved before editable titles only stored the initial suggestion.
    for index, clip in enumerate(data["clips"], 1):
        clip.setdefault("title", f"Clip {index}")
        clip.setdefault("suggested_title", clip["title"])
    return data


def get_clip(batch, key, revision):
    for clip in batch["clips"]:
        if key == clip['id'] and clip['revision'] == revision:
            return clip
    raise HTTPException(409, "This clip changed in another window. Reopen Clip Farm to load the saved version.")


def idle(state, identifier):
    if any(key == identifier for key, _ in video.controls(state).values()):
        raise HTTPException(409, "Wait for the current video task to finish before editing this review.")


def check_replay(folder, chat):
    if chat and not replay.has_chat(folder, chat.version):
        raise HTTPException(409, "This chat is no longer available. Attach it again or turn off chat replay.")


def twitch_messages(folder, scan, duration):
    try:
        entries = replay.read_chat(folder, scan.version)["entries"]
    except (KeyError, ValueError) as error:
        raise HTTPException(409, "Import Twitch chat again for this recording before scanning.") from error
    if not any(row["platform"] == "twitch" for row in entries):
        raise HTTPException(400, "This chat contains no Twitch messages. Import a Twitch chat export.")
    if not any(row["platform"] == "twitch" and 0 <= row["time"] + scan.offset < duration for row in entries):
        raise HTTPException(400, "The chat offset puts every Twitch message outside this recording.")
    # Release the snapshot when scoring finishes, before any lengthy audio analysis.
    return iter(entries)


def check_assets(folder, spec):
    check_replay(folder, spec.chat)
    try:
        check_image(folder, spec.intro)
        check_image(folder, spec.outro)
    except ValueError as error:
        raise HTTPException(409, str(error)) from error


@router.post(ROOT + "/screen-image")
async def upload_screen_image(identifier: str, request: Request):
    folder, _ = await owned_thread(video.get_source, request.app.state.store, identifier)
    limit = "Choose a screen image up to 8 MiB."
    length = request.headers.get("content-length")
    if length is not None and (not length.isdecimal() or len(length) > 10 or int(length) > MAX_IMAGE_BYTES):
        raise HTTPException(413, limit)
    data = bytearray()
    async for packet in request.stream():
        if len(data) + len(packet) > MAX_IMAGE_BYTES:
            raise HTTPException(413, limit)
        data.extend(packet)
    if length is not None and len(data) != int(length):
        raise HTTPException(400, "The image upload was incomplete. Choose the file again.")
    return {"image": await owned_thread(save_image, folder, bytes(data))}


@router.post(ROOT + "/screen-preview", response_class=Response)
def preview_screen(identifier: str, body: ScreenPreview, request: Request):
    folder, _ = video.get_source(request.app.state.store, identifier)
    png = screen_png(folder, body.screen, *DIMENSIONS[body.format])
    return Response(png, media_type="image/png",
                    headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


@router.get(ROOT)
def sessions(identifier: str, request: Request, batch: str | None = None):
    state = request.app.state
    folder, _ = video.get_source(state.store, identifier)
    sessions = []
    for index in (folder/'clip-farm').glob('*/summary.json'):
        entry = load(index)
        if entry:
            sessions.append(entry)
    sessions.sort(key=lambda b: b['created_at'], reverse=True)
    if not batch and sessions:
        batch = sessions[0]['id']
    # Include the last attempt even when a page refresh happened before a job ID was returned.
    with state.store.lock:
        jobs = [j for j in state.store.data['jobs'] if j.get('source_id') == identifier
                and j.get('kind') == 'studio_video_farm']
        last = max(jobs, key=lambda j: j['created_at'], default=None)
    current = read_batch(folder, batch) if batch else None
    if current and current["cue_count"]:
        current['cues'] = load(batch_path(folder, batch).with_name('transcript.json'), [])
    return {'history': sessions, 'batch': current, 'last': last}


def span(report, start, width, label):
    return lambda n, message: report(start + width * min(1, max(0, n / 100)), f"{label} · {message}")


def entire_recording(store, folder, meta, cfg, model, stop, report):
    duration = meta['duration']
    # Same windows on every retry, with absolute timestamps. Retain all windows for long streams
    # even when the short editor's LRU cache has already evicted the first ones.
    count = max(1, math.ceil(duration / 480))
    step = duration / count
    cues = [c.model_dump(exclude_defaults=True) for c in cfg.captions]
    if cfg.reuse_captions:
        cues = load(batch_path(folder, cfg.reuse_captions).with_name('transcript.json'), [])
    languages = Counter()
    notes, methods, moments = [], set(), []
    language = video.import_language(cfg.language)
    if cfg.reuse_captions and language == 'auto':
        language = read_batch(folder, cfg.reuse_captions)['language']
    if cfg.chat_scan and cfg.chat_scan.mode == "only":
        return cues, [], language, notes, []
    if model:
        methods.add(MODELS[model]['name'])
    for i in range(count):
        start, end = i * step, min(duration, (i + 1) * step)
        part = f"Part {i+1} of {count}"
        base, width = 1 + 48*i/count, 48/count
        report(base, f"{part} · Checking saved analysis.")
        if stop.is_set():
            raise ImportCancelled()
        if model:
            key = fingerprint([3, model, start, end, language, cfg.audio_track])
            cache = folder/'clip-farm'/('words-' + key + '.json')
            data = load(cache)
            if data is None:
                response = video.analyze(store, folder, model, start, end, None if language == 'auto' else language,
                                         stop, span(report, base, width*.68, part), cfg.audio_track, True)
                data = {'language': response.get('language'), 'cues': [
                    {k: c[k] for k in ('start', 'end', 'text', 'words') if k in c}
                    for c in response['cues']]}
                if response.get('gap_check_failed'):
                    notes.append(f"{part} kept the initial transcript. Scan again to retry checking for missed speech.")
                else:
                    atomic_json(cache, data, indent=None)
            if data.get('language'):
                languages[data['language']] += len(data['cues'])
            cues.extend(data['cues'])
        skip = .68 if model else 0
        scan = video.scan(store, folder, meta, start, end, cfg.reactions, stop,
                          span(report, base+width*skip, width*(1-skip), part), cfg.audio_track, full=True)
        methods.update(scan['methods'])
        if scan['notice'] and scan['notice'] not in notes:
            notes.append(scan['notice'])
        moments.extend(scan['moments'])
    if languages and language == 'auto':
        language = languages.most_common(1)[0][0]
    if model and language == 'pl' and not model.startswith('whisper-large-'):
        notes.append(f"Polish captions used {MODELS[model]['name']}. Install Whisper Large v3 or Turbo "
                     "in speech setup and scan the recording again for higher accuracy.")
    if not cues and cfg.chat_scan:
        if cfg.transcribe and meta["has_audio"] and not model:
            notes.append("Speech recognition is not installed. This pass used Twitch chat and recording signals. "
                         "Install speech recognition or supply captions to include spoken moments.")
        else:
            notes.append("No captions were available. This pass used Twitch chat and recording signals.")
    elif not cues:
        notes.append('No caption lines. Only picture and sound can inform this review.')
    return cues, sorted(moments, key=lambda m: m['time']), language, notes, sorted(methods)


def scene_data(detection):
    fields = ('start', 'end', 'regions', 'track', 'camera_tracks')
    return [{k: s[k] for k in fields if k in s} for s in detection['scenes']]


def _between(before, after, time):
    span = after['time'] - before['time']
    ratio = (time - before['time']) / span if span else 0
    return dict(time=time, **{k: before[k] + ratio * (after[k] - before[k]) for k in 'xywh'})


def _slice_track(points, start, end):
    if not points or start <= points[0]['time'] and points[-1]['time'] <= end:
        return points
    kept = [p for p in points if start <= p['time'] <= end]
    # When a manual cut falls between two motion samples, include the
    # interpolated pose on both sides so the subject doesn't jump.
    for t in (start, end):
        if any(p['time'] == t for p in kept):
            continue
        before = next((p for p in reversed(points) if p['time'] < t), points[0])
        after = next((p for p in points if p['time'] > t), points[-1])
        kept.append(_between(before, after, t))
    return sorted(kept, key=lambda p: p['time'])


def _smooth_camera(points, strength):
    """Reduce jitter without introducing frame lag or moving a constant-speed pan."""
    if not strength or len(points) < 3:
        return points
    filtered = [points[0]]
    for prev, point, following in zip(points, points[1:], points[2:]):
        expected = _between(prev, following, point['time'])
        filtered.append(dict(time=point['time'], **{
            k: point[k] + .5 * strength * (expected[k] - point[k]) for k in 'xywh'
        }))
    return [*filtered, points[-1]]


def apply_object_track(scenes, detected, *, channel='object', scene_index=None, smoothing=.4):
    """Keep existing framing on both sides of every user cut and every tracker cut."""
    merged = []
    last_box = None
    if channel != 'object':
        # Smooth before splitting, so both sides of a cut agree on the boundary.
        detected = [dict(s, track=_smooth_camera(s.get('track', []), smoothing)) for s in detected]
    for i, scene in enumerate(scenes):
        if scene_index is not None and scene_index != i:
            merged.append(scene)
            continue
        for path in detected:
            start, end = max(scene['start'], path['start']), min(scene['end'], path['end'])
            if end <= start:
                continue
            regions = dict(scene['regions'])
            cameras = {k: _slice_track(v, start, end) for k, v in (scene.get('camera_tracks') or {}).items()}
            motion = _slice_track(scene.get('track', []), start, end)
            picked = _slice_track(path.get('track', []), start, end)
            box = path['regions'].get('object')
            if channel == 'object':
                motion = picked
                regions.pop('object', None)
                if box:
                    regions['object'] = box
            elif box:
                regions[channel] = box
                last_box = {k: picked[-1][k] for k in 'xywh'} if picked else box
                if picked:
                    cameras[channel] = picked
                else:
                    cameras.pop(channel, None)
            elif last_box:
                # Lost the subject. Prefer an existing framing over a frozen pose.
                regions.setdefault(channel, last_box)
            part = dict(start=start, end=end, regions=regions, track=motion)
            if cameras:
                part['camera_tracks'] = cameras
            merged.append(part)
    if (len(merged) > 48 or sum(len(s.get('track', [])) for s in merged) > 1200
            or any(sum(len((s.get('camera_tracks') or {}).get(key, [])) for s in merged) > 1200
                   for key in ('camera', 'camera2'))):
        raise ClipError('Too many scene changes for this track. Try a shorter cut or merge nearby scenes.')
    return merged


def create_batch(store, folder, meta, cfg, model, batch, stop, report, entries=None):
    peaks = []
    if cfg.chat_scan:
        report(1, "Finding moments in Twitch chat.")
        peaks = twitch.analyze(entries, cfg.chat_scan, meta["duration"], stop)
    cues, moments, language, notes, methods = entire_recording(store, folder, meta, cfg, model, stop, report)
    if cfg.chat_scan:
        methods.append("Twitch chat")
        if not peaks:
            notes.append("No Twitch chat moments matched. Try fewer required viewers or more reaction types.")
    result = brain.discover(store, cues, moments, meta['duration'], categories=cfg.categories,
                            triggers=cfg.triggers, min_seconds=cfg.min_seconds, max_seconds=cfg.max_seconds,
                            threshold=cfg.threshold, limit=cfg.limit, language=language, use_ai=cfg.use_ai and bool(cues),
                            stop=stop, report=span(report, 49, 25, 'Finding clips'),
                            cache_dir=folder/'clip-farm'/'picks', chat_peaks=peaks)
    clips = result.pop('clips')
    for i, clip in enumerate(clips):
        if stop.is_set():
            raise ImportCancelled()
        start, end = clip['start'], clip['end']
        label = f"Framing clip {i+1} of {len(clips)}"
        detection = {'scenes': [{'start': start, 'end': end, 'regions': {}}]}
        if cfg.detect_regions:
            try:
                detection = eyes.detect(store, folder, meta, start, end, stop,
                                        span(report, 74+24*i/len(clips), 24/len(clips), label))
            except ImportCancelled:
                raise
            except (OSError, RuntimeError, TimeoutError, ValueError):
                detection['warnings'] = ['Automatic framing failed for this clip. Draw the camera and chat boxes in Regions.']
        clip.update(id=new_id(), revision=0, status='pending', scenes=scene_data(detection),
                    warnings=detection.get('warnings', []), spec=None, files=None)
    settings = cfg.model_dump(exclude={'captions', 'reuse_captions', 'custom_panels'})
    if cfg.custom_panels:
        settings['custom_panels'] = [panel.model_dump(exclude_none=True) for panel in cfg.custom_panels]
    record = dict(result, id=batch, clips=clips, warnings=list(dict.fromkeys(notes + result['warnings'])),
                  settings=settings, language=language, cue_count=len(cues),
                  methods=methods, chat_peak_count=len(peaks), created_at=datetime.now(timezone.utc).isoformat())
    report(99, 'Saving the review queue.')
    path = batch_path(folder, batch)
    atomic_json(path.with_name('transcript.json'), cues, indent=None)
    atomic_json(path, record, indent=None)
    atomic_json(path.with_name('summary.json'), dict(id=batch, created_at=record['created_at'], count=len(clips)))
    message = 'Clips are ready for review.'
    if not clips:
        message = ('No Twitch chat clips matched. Try a lower score or fewer required viewers.'
                   if cfg.chat_scan and cfg.chat_scan.mode == "only" else
                   'No clips matched. Try a lower score or more categories.')
    return {'batch_id': batch, 'count': len(clips), 'message': message}


def dispatch(request, source_id, receipt, signature, operation):
    state = request.app.state
    video.get_source(state.store, source_id)
    return video.submit(state, source_id, 'studio_video_farm', operation, receipt, signature)


@router.post(ROOT, status_code=202)
async def find(identifier: str, cfg: Discover, request: Request, receipt=Depends(video.reserve_submission)):
    sig = video.submission_fingerprint(receipt, identifier, 'clip-farm', cfg)
    if previous := receipt.replay(sig):
        return previous
    store = request.app.state.store
    folder, meta = video.get_source(store, identifier)
    duration = meta['duration']
    if cfg.min_seconds > duration:
        raise HTTPException(400, "The minimum clip length exceeds the recording duration.")
    if any(c.end > duration + .05 for c in cfg.captions):
        raise HTTPException(400, "These subtitles extend beyond this recording. Check the timestamps.")
    await video.validate_audio_track(folder, meta, cfg.audio_track)
    await owned_thread(check_replay, folder, cfg.chat)
    entries = await owned_thread(twitch_messages, folder, cfg.chat_scan, duration) if cfg.chat_scan else None
    if not cfg.chat_scan and set(cfg.categories) == {"happiness"}:
        from .studio_highlights import voice_emotion_ready
        if not cfg.reactions or not meta["has_audio"] or not await owned_thread(voice_emotion_ready, store):
            raise HTTPException(400, "Happiness detection needs audio. Enable reactions and install voice emotions in Clip Farm.")
    model = None
    if cfg.reuse_captions:
        prior = read_batch(folder, cfg.reuse_captions)
        if not prior['cue_count'] or prior['settings']['audio_track'] != cfg.audio_track:
            raise HTTPException(400, 'Use the same audio track to reuse these subtitles.')
    elif cfg.transcribe and not cfg.captions and meta['has_audio']:
        try:
            model = await asyncio.to_thread(video.recognize_model, store)
        except HTTPException as error:
            if not cfg.chat_scan or not isinstance(error.detail, dict) or error.detail.get("code") != "studio_whisper_setup":
                raise
    if not cfg.chat_scan and not cfg.reuse_captions and not cfg.captions and not model and set(cfg.categories) == {'trigger'}:
        raise HTTPException(400, 'Trigger phrases need a transcript. Add subtitles or enable speech recognition.')
    return dispatch(request, identifier, receipt, sig, lambda key, stop, report:
                    create_batch(store, folder, meta, cfg, model, key, stop, report, entries))


@router.post(ROOT + "/{batch}/clips/{key}")
def review(identifier: str, batch: str, key: str, change: Decision, request: Request):
    state = request.app.state
    with SESSION_LOCK:
        folder, meta = video.get_source(state.store, identifier)
        idle(state, identifier)
        data = read_batch(folder, batch)
        clip = get_clip(data, key, change.revision)
        spec, config = change.spec, data['settings']
        if spec.end > meta['duration'] + .001 or not (
                config['min_seconds']-.001 <= spec.end-spec.start <= config['max_seconds']+.001):
            raise HTTPException(400, "Keep the cut inside your recording and the selected length limits.")
        if spec.audio_track and not any(t['index'] == spec.audio_track for t in meta.get('audio_tracks') or []):
            raise HTTPException(400, 'Choose an available audio track from this recording.')
        content = spec.model_dump(exclude_none=True)
        # A rename can target an older render whose settings omit newer defaults.
        same_render = False
        if change.title is not None and clip['spec'] is not None and change.status == clip['status']:
            try:
                same_render = content == clip['spec'] or spec == ClipRender.model_validate(clip['spec'])
            except ValueError:
                pass  # Obsolete settings can be replaced by a validated new cut.
        if not same_render:
            check_assets(folder, spec)
            if content != clip['spec']:
                clip['files'] = None
        if change.title is not None:
            clip['title'] = change.title
        clip.update(status=change.status, spec=content, revision=clip['revision']+1)
        atomic_json(batch_path(folder, batch), data, indent=None)
        return clip


@router.post(ROOT + "/{batch}/clips/{key}/frame", status_code=202)
async def frame(identifier: str, batch: str, key: str, body: Reframe, request: Request,
                receipt=Depends(video.reserve_submission)):
    sig = video.submission_fingerprint(receipt, identifier, f'frame-{batch}-{key}', body)
    if previous := receipt.replay(sig):
        return previous
    store = request.app.state.store
    folder, meta = video.get_source(store, identifier)
    clip = get_clip(read_batch(folder, batch), key, body.revision)
    spec = clip['spec']
    if not spec:
        raise HTTPException(409, 'Save the cut before tracking it.')
    span = spec
    if body.scene_index is not None:
        if body.scene_index >= len(spec['scenes']):
            raise HTTPException(400, 'Choose a scene in this clip.')
        span = spec['scenes'][body.scene_index]
        if span['end'] - span['start'] < .499999:
            raise HTTPException(400, 'Track a scene at least half a second long or draw a fixed camera box.')

    def run(_, stop, report):
        detection = eyes.detect(store, folder, meta, span['start'], span['end'], stop, report,
                                target=body.target.model_dump() if body.target else None)
        scenes = scene_data(detection)
        warnings = list(detection.get('warnings', []))
        if body.target:
            if body.channel != 'object' and any('object' not in scene['regions'] for scene in scenes):
                warnings.append('Camera tracking lost the subject. Check the previous framing or last known position in Regions.')
            scenes = apply_object_track(spec['scenes'], scenes, channel=body.channel, scene_index=body.scene_index,
                                        smoothing=body.smoothing if body.smoothing is not None else .4)
        updated = ClipRender.model_validate({**spec, 'scenes': scenes})
        with SESSION_LOCK:
            data = read_batch(folder, batch)
            item = get_clip(data, key, body.revision)
            if stop.is_set():
                raise ImportCancelled()
            item.update(spec=updated.model_dump(exclude_none=True), status='pending', revision=item['revision']+1,
                        warnings=warnings, files=None)
            atomic_json(batch_path(folder, batch), data, indent=None)
        return {'batch_id': batch, 'clip_id': key, 'message': 'Check the updated framing before accepting.'}
    return dispatch(request, identifier, receipt, sig, run)


def subtitles(spec, cues):
    if spec.subtitles is not None:
        cues = edited_cues(spec)
    # Keep trimming on the source clock. Only the final SRT starts after the intro.
    return make_srt([spec], [video.Caption.model_construct(
        start=c['start'], end=c['end'], text=c['text'],
        words=[video.CaptionWord.model_construct(**w) for w in c.get('words', [])])
        for c in cues if c['end'] > spec.start and c['start'] < spec.end], offset=spec.intro_duration)


def export_selection(folder, batch, revisions):
    data = read_batch(folder, batch)
    selected = []
    for key, revision in revisions.items():
        clip = get_clip(data, key, revision)
        if clip['status'] != 'accepted' or not clip['spec']:
            raise HTTPException(409, "Accept each clip before exporting it.")
        spec = ClipRender.model_validate(clip['spec'])
        check_assets(folder, spec)
        selected.append((key, revision, spec))
    return selected


def encode(store, folder, meta, batch, selected, job, stop, report):
    from .studio_clip_archive import save_export

    path = batch_path(folder, batch)
    cues = load(path.with_name('transcript.json'), [])
    output = path.parent / job
    output.mkdir()
    count = len(selected)
    for i, (key, revision, spec) in enumerate(selected):
        if stop.is_set():
            raise ImportCancelled()
        title = f"Exporting clip {i+1} of {count}"
        report(100*i/count, title)
        if shutil.disk_usage(output).free < 64*1024**2 + 1_500_000 * spec.total_duration:
            raise ClipError('Free space for the next MP4, then export the remaining clips.')
        destination = output/(key+'.mp4')
        render_clip(folder/'source.media', meta, destination, spec, video.threads_for(store), stop,
                    span(report, 100*i/count, 100/count, title))
        lines = subtitles(spec, cues)
        if lines:
            destination.with_suffix('.srt').write_text(lines, encoding='utf-8')
        with SESSION_LOCK:
            data = read_batch(folder, batch)
            item = get_clip(data, key, revision)
            try:
                save_export(store, destination, meta, item['title'], spec.format, spec.total_duration,
                            interval=(spec.start, spec.end))
            except OSError as error:
                raise ClipError('Could not save the clip to Exports. Check free space and folder permissions.') from error
            item['files'] = {'job': job, 'srt': bool(lines)}
            atomic_json(path, data, indent=None)
    return {'batch_id': batch, 'count': count, 'message': 'Your accepted clips are ready to download.'}


@router.post(ROOT + "/{batch}/export", status_code=202)
async def export(identifier: str, batch: str, selection: Selection, request: Request,
                 receipt=Depends(video.reserve_submission)):
    sig = video.submission_fingerprint(receipt, identifier, 'render-'+batch, selection)
    if previous := receipt.replay(sig):
        return previous
    store = request.app.state.store
    folder, meta = await owned_thread(video.get_source, store, identifier, include_tracks=True)
    selected = await owned_thread(export_selection, folder, batch, selection.revisions)
    return dispatch(request, identifier, receipt, sig, lambda job, stop, report:
                    encode(store, folder, meta, batch, selected, job, stop, report))


@router.get(ROOT + "/{batch}/files/{key}/{ext}")
def download(identifier: str, batch: str, key: str, ext: Literal['mp4', 'srt'], request: Request):
    folder, _ = video.get_source(request.app.state.store, identifier)
    clips = read_batch(folder, batch)['clips']
    for i, clip in enumerate(clips):
        if clip['id'] == key and clip['files'] and clip['status'] == 'accepted':
            asset = batch_path(folder, batch).parent / clip['files']['job'] / (key+'.'+ext)
            if asset.is_file():
                title = re.sub(r'[^\w. -]+', '-', clip['title']).strip(' .-')[:70] or 'Moment'
                return FileResponse(asset, media_type='video/mp4' if ext == 'mp4' else 'application/x-subrip',
                                    filename=f"{i+1:02d}-{title}-{clip['spec']['format']}.{ext}",
                                    headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})
    raise HTTPException(404, "Export the accepted clip before downloading it.")

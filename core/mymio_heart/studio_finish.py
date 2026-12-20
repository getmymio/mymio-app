"""Source-level finishing. Work stays private until the checked copy is committed."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import math
import re
import shutil
import tempfile
import wave
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, model_validator

from . import studio_video as video
from .audio_hardware import threads_for
from .storage import new_id
from .studio_video_media import LOCAL_INPUT, inspect_source
from .voice_import_files import atomic_json
from .voice_import_source import ImportCancelled, MediaToolError, ffmpeg_tool, run_process

router = APIRouter(prefix=video.BASE, tags=["studio"])
MAX_SECONDS = 1800
MAX_RESTORE = 360


class FinishError(ValueError):
    public_finish_error = True


class Face(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, strict=True)
    x: float = Field(ge=0, lt=1)
    y: float = Field(ge=0, lt=1)
    width: float = Field(gt=0, le=1)
    height: float = Field(gt=0, le=1)


class EyeLine(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, strict=True)
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)
    zoom: int = Field(ge=4, le=32)


class Pickup(BaseModel):
    """One explicitly reviewed replacement line. Only its hash enters the saved edit."""
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, strict=True, str_strip_whitespace=True)
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    words: str = Field(min_length=1, max_length=500)
    approved: bool
    face: Face | None = None
    wav: str = Field(min_length=60, max_length=5600000, repr=False, exclude=True)

    @property
    def digest(self):
        return hashlib.sha256(self.wav.encode("utf-8")).hexdigest()

    def decode(self, destination=None):
        # Rebuild canonical PCM instead of passing arbitrary file metadata to the decoder.
        try:
            with wave.open(io.BytesIO(base64.b64decode(self.wav, validate=True)), "rb") as source:
                n, rate = source.getnframes(), source.getframerate()
                length = n/rate
                if not .4 <= length <= 8 or not 8000 <= rate <= 96000:
                    raise ValueError()
                if source.getsampwidth() not in {2, 3, 4} or source.getnchannels() not in {1, 2}:
                    raise ValueError()
                raw = source.readframes(n)
                if len(raw) != n*source.getsampwidth()*source.getnchannels() or not any(raw):
                    raise ValueError()
                if destination:
                    with wave.open(str(destination), "wb") as target:
                        target.setparams(source.getparams())
                        target.writeframes(raw)
        except (EOFError, ValueError, wave.Error, ZeroDivisionError, OverflowError) as exc:
            raise ValueError("Choose an audible PCM WAV line between 0.4 and 8 seconds.") from exc
        return length

    @model_validator(mode="after")
    def check(self):
        if not self.approved:
            raise ValueError("Listen to the pickup and approve this dialogue change first.")
        if not .4-1e-7 <= self.end-self.start <= 8+1e-7:
            raise ValueError("Mark a phrase between 0.4 and 8 seconds.")
        if not .80 <= self.decode()/(self.end-self.start) <= 1.25:
            raise ValueError("The new line is too different in length. Use a closer take or adjust the marked range.")
        if self.face and (self.face.x+self.face.width > 1 or self.face.y+self.face.height > 1):
            raise ValueError("Keep the face selection inside the picture.")
        return self


class Region(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, strict=True)
    kind: Literal["cover", "soften", "patch"]
    x: float = Field(ge=0, lt=1)
    y: float = Field(ge=0, lt=1)
    width: float = Field(ge=.02, le=1)
    height: float = Field(ge=.02, le=1)
    sample_x: float | None = Field(default=None, ge=0, lt=1)
    sample_y: float | None = Field(default=None, ge=0, lt=1)

    @model_validator(mode="after")
    def validate_box(self):
        if self.x+self.width > 1.000001 or self.y+self.height > 1.000001:
            raise ValueError("Keep the selected area inside the picture.")
        if self.kind == "patch":
            if (self.sample_x is None or self.sample_y is None or
                    self.sample_x+self.width > 1.000001 or self.sample_y+self.height > 1.000001):
                raise ValueError("Choose a patch source inside the same picture.")
        return self


class Finish(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, strict=True)
    start: float = Field(default=0, ge=0)
    end: float = Field(gt=0)
    audio_track: int = Field(default=0, ge=0)
    steady: Literal["off", "gentle", "steady", "locked"] = "off"
    zoom: int = Field(default=6, ge=0, le=20)
    light: int = Field(default=0, ge=-50, le=50)
    contrast: int = Field(default=0, ge=-50, le=50)
    warmth: int = Field(default=0, ge=-50, le=50)
    saturation: int = Field(default=0, ge=-100, le=50)
    regions: list[Region] = Field(default_factory=list, max_length=6)
    sound: Literal["original", "light", "indoor", "wind", "restore"] = "original"
    level: bool = False
    target: int = Field(default=-16, ge=-24, le=-14)
    strength: int = Field(default=70, ge=1, le=100)
    dereverb: bool = False
    detail: bool = False
    pickup: Pickup | None = None
    eye_line: EyeLine | None = None

    @property
    def length(self):
        return self.end-self.start

    @model_validator(mode="after")
    def validate_finish(self):
        if not .1 <= self.length+1e-7 <= MAX_SECONDS+.00001:
            raise ValueError("Choose between 0.1 seconds and 30 minutes of footage.")
        if self.steady != "off" and self.length < 1:
            raise ValueError("Select at least one second to measure camera movement.")
        if self.sound == "restore" and not 1 <= self.length <= MAX_RESTORE:
            raise ValueError("Choose between one second and six minutes for local voice restoration.")
        if self.sound != "restore" and (self.detail or self.dereverb):
            raise ValueError("Select voice restoration to use these sound controls.")
        if self.pickup:
            if self.start > self.pickup.start or self.end < self.pickup.end:
                raise ValueError("Keep the whole replacement line inside the range being processed.")
            if self.pickup.face and (self.regions or self.steady != "off" or self.eye_line):
                raise ValueError("Finish camera movement and cleanup first. Then match the mouth on that copy.")
        if not any((self.eye_line, self.pickup, self.steady != "off", self.light, self.contrast, self.warmth, self.saturation,
                    self.regions, self.sound != "original", self.level)):
            raise ValueError("Choose a picture or sound adjustment.")
        return self


def _capabilities(state):
    from . import revoice_lipsync
    from .revoice_timeline_audio_tools import _installed_assets, DENOISER, DEREVERBER, DETAIL
    extension = getattr(state, "akustia", None)
    active = (getattr(state, "revoice", None) and extension and not extension.restart_required
              and (extension.runtime or state.extensions.site("akustia")))
    available = _installed_assets(extension) if active else set()
    tool = ffmpeg_tool("ffmpeg", required=False)
    filters = ""
    if tool:
        try:
            filters = run_process([tool, "-hide_banner", "-filters"], timeout=8)
        except (OSError, ValueError, TimeoutError):
            pass
    return {"stabilization": "vidstabdetect" in filters and "vidstabtransform" in filters,
            "face_scan": revoice_lipsync.proposal_available(state.store),
            "lipsync": bool(getattr(state, "revoice", None) and revoice_lipsync.available(state.store)),
            "restore": DENOISER in available, "dereverb": DEREVERBER in available,
            "detail": any(item in available for item in DETAIL)}


@router.get("/finish-options")
def finish_options(request: Request):
    return _capabilities(request.app.state)


class Scan(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, strict=True)
    start: float = Field(ge=0)
    end: float = Field(gt=0)


@router.post("/sources/{identifier}/eye-line")
async def find_eye_line(identifier: str, payload: Scan, request: Request):
    from . import revoice_lipsync
    from .voice_import_runtime import runtime_python
    state = request.app.state
    folder, meta = video.get_source(state.store, identifier)
    if not .4 <= payload.end-payload.start <= 30 or payload.end > meta["duration"]+.0001:
        raise HTTPException(400, "Choose one shot from 0.4 to 30 seconds.")
    if not await asyncio.to_thread(revoice_lipsync.proposal_available, state.store):
        raise HTTPException(409, "Face checks need the local import tools. You can place the eye line manually.")
    if getattr(state, "studio_eye_line_busy", False) or video.controls(state):
        raise HTTPException(409, "Wait for the current video task to finish.")
    state.studio_eye_line_busy = True
    try:
        output = await video.owned_thread(run_process, [
            runtime_python(state.store), "-X", "utf8", "-m", "mymio_heart.studio_finish_face",
            ffmpeg_tool("ffmpeg"), folder/"source.media", str(payload.start), str(payload.end)
        ], timeout=25, max_output=4096)
        result = json.loads(output)
        if result.get("issue"):
            raise HTTPException(422, result["issue"])
        return result
    except (TimeoutError, ValueError, OSError, MediaToolError) as exc:
        raise HTTPException(422, "This shot could not be checked. Place the eye line manually.") from exc
    finally:
        state.studio_eye_line_busy = False


def _picture(payload: Finish):
    """Work in display space. Apply covers before sampling and before camera moves."""
    graph = []
    # Padding prevents chroma subsampling from exposing an edge of a covered area.
    covers = [f"drawbox=x=iw*{r.x}-3:y=ih*{r.y}-3:w=iw*{r.width}+6:h=ih*{r.height}+6:c=black:t=fill"
              for r in payload.regions if r.kind == "cover"]
    graph.append("[0:V:0]" + ",".join(["pad=ceil(iw/2)*2:ceil(ih/2)*2", "format=yuv420p", *covers]) + "[layer0]")
    count = 0
    for r in payload.regions:
        if r.kind == "cover":
            continue
        x, y = (r.sample_x, r.sample_y) if r.kind == "patch" else (r.x, r.y)
        graph.append(f"[layer{count}]split=2[p{count}][sample{count}]")
        crop = (f"[sample{count}]crop=w=max(2\\,2*floor(iw*{r.width}/2)):"
                f"h=max(2\\,2*floor(ih*{r.height}/2)):x=iw*{x}:y=ih*{y}")
        if r.kind == "soften":
            crop += ",gblur=sigma=14"
        graph.append(crop + f"[part{count}]")
        graph.append(f"[p{count}][part{count}]overlay=x=W*{r.x}:y=H*{r.y}:shortest=1[layer{count+1}]")
        count += 1
    finish = []
    if payload.warmth:
        temp = payload.warmth / 500
        finish.append(f"colorbalance=rm={temp:.4f}:bm={-temp:.4f}:pl=1")
    if any((payload.contrast, payload.light, payload.saturation)):
        finish.append(f"eq=contrast={1+payload.contrast/100}:brightness={payload.light/250}:"
                      f"saturation={1+payload.saturation/100}")
    finish.extend(covers)
    if payload.steady != "off":
        smoothing = {"gentle": 5, "steady": 12, "locked": 24}[payload.steady]
        finish.append(f"vidstabtransform=input=motion.trf:smoothing={smoothing}:optzoom=0:"
                      f"zoom={payload.zoom}:crop=black:interpol=bicubic")
    if line := payload.eye_line:
        factor = 1+line.zoom/100
        finish.append(f"scale=w=2*ceil(iw*{factor}/2):h=2*ceil(ih*{factor}/2):flags=lanczos,"
                      f"crop=w=2*floor(iw/{factor}/2+0.0001):h=2*floor(ih/{factor}/2+0.0001):"
                      f"x=iw*{line.x}-ow/2:y=ih*{line.y}-oh*0.36,setsar=1")
    graph.append(f"[layer{count}]" + ",".join([*finish, "format=yuv420p"]) + "[out]")
    return ";".join(graph)


def _sound(payload: Finish):
    if payload.sound in ("original", "restore"):
        return []
    cutoff, reduction, floor = {"light": (70, 5, -50), "indoor": (85, 9, -46),
                                 "wind": (145, 8, -43)}[payload.sound]
    return [f"highpass=f={cutoff}", f"afftdn=nr={reduction}:nf={floor}:tn=1",
            "acompressor=threshold=.22:ratio=2:attack=17:release=180:makeup=1.15"]


def _meter(log):
    for block in reversed(re.findall(r'\{[^{}]+\}', log)):
        try:
            row = json.loads(block)
            lufs, peak = float(row["input_i"]), float(row["input_tp"])
            if math.isfinite(lufs) and math.isfinite(peak):
                return {"lufs": round(lufs, 2), "true_peak": round(peak, 2)}
        except (ValueError, TypeError, KeyError):
            continue
    return None


def _level_gain(payload, meter):
    if not payload.level or not meter:
        return 0.
    # Only very brief peaks should need limiting. Avoid lifting a near-silent room.
    return round(max(-24, min(12, payload.target-meter["lufs"], -meter["true_peak"])), 2)


async def _restore(service, payload, work, stop, report):
    from .revoice_timeline_audio_tools import AudioSelection, RATE, restore
    selection = AudioSelection(revision=0, start=0., end=payload.length, mode="restore",
                               strength=payload.strength, denoise=True, dereverb=payload.dereverb,
                               detail=payload.detail, low_cut=True)

    def update(*, stage, progress, message):
        report(20 + progress*.26, stage + ".")

    def model_report(name, offset, scale):
        def update_model(_phase, percent, _message=None):
            report(20 + (offset + scale * (percent or 0) / 100) * .26, name + ".")
        return update_model

    if service.slot.locked():
        raise FinishError("A voice job is already running. Let it finish or choose light cleanup.")
    async with service.slot:
        if stop.is_set():
            raise ImportCancelled()
        output, notes = await restore(service, selection, work/"dialogue.wav", round(payload.length*RATE),
                                      work, stop, update, model_report)
        if "Denoising model." not in notes:
            raise FinishError("Local voice restoration is unavailable. Choose light cleanup or repair the audio tools.")
        return output


def _pickup_audio(stage, payload, work, original, track):
    """Replace a source-time span. Short ramps surround the edit, without shifting later words."""
    line = payload.pickup
    length = line.decode(work/"pickup.wav")
    start, end = (round((t-payload.start)*48000) for t in (line.start, line.end))
    total = round(payload.length*48000)
    count = end-start
    # Preserve both channels, even when the replacement is a mono recording.
    audio = "aresample=48000:async=1:first_pts=0,aformat=channel_layouts=stereo"
    graph = [f"[1:a:0]{audio},atempo={length*48000/count:.9f},apad=whole_len={count},atrim=end_sample={count},"
             f"afade=t=in:ss=0:ns=480,afade=t=out:ss={count-480}:ns=480[pickup]"]
    pieces = ["[pickup]"]
    if start or end < total:
        out = "asplit=2[left][right]" if start and end < total else "anull[left]" if start else "anull[right]"
        graph.append(f"[{track}]{audio},apad=whole_len={total},atrim=end_sample={total},{out}")
        if start:
            graph.append(f"[left]atrim=end_sample={start},afade=t=out:ss={max(0,start-480)}:ns={min(480,start)}[pre]")
            pieces.insert(0, "[pre]")
        if end < total:
            graph.append(f"[right]atrim=start_sample={end},asetpts=PTS-STARTPTS,afade=t=in:ss=0:ns=480[post]")
            pieces.append("[post]")
    graph.append("".join(pieces)+f"concat=n={len(pieces)}:v=0:a=1[dialogue]")
    output = work/"replaced.wav"
    stage(46, 49, "Fitting the approved line to its original timing.",
          [*original, "-i", "pickup.wav", "-filter_complex", ";".join(graph), "-map", "[dialogue]",
           "-c:a", "pcm_s24le", output])
    return ["-i", output]


def _face_mask(payload):
    line = payload.pickup
    return {**line.face.model_dump(), "start": line.start-payload.start, "end": line.end-payload.start}


async def _sync_face(service, result, output, payload, stop, report):
    from . import revoice_lipsync
    if service.slot.locked():
        raise FinishError("Another dialogue job is running. Retry once it finishes or turn off lip matching.")
    async with service.slot:
        def update(_stage, progress, message=None):
            report(65+.31*progress, message or "Matching the approved line.")

        return await asyncio.to_thread(revoice_lipsync.render, service.store, result, result, output,
                                       _face_mask(payload), stop, update, output_audio=result)


def _render(state, loop, source, meta, payload, work, stop, report):
    sync = payload.pickup and payload.pickup.face
    final_report = report
    if sync:
        report = lambda progress, label: final_report(.65*progress, label)
    threads = str(min(6, max(1, threads_for(state.store))))
    tool = ffmpeg_tool("ffmpeg")
    seconds = payload.length
    begin = f"{payload.start:.8f}"
    span = f"{seconds:.8f}"
    original = [*LOCAL_INPUT, "-threads", threads, "-ss", begin, "-t", span, "-i", source]
    track = f"0:a:{payload.audio_track}"
    warnings = []
    result = work/"finish.mp4"

    def budget():
        if ((result.exists() and result.stat().st_size > video.MAX_BYTES)
                or shutil.disk_usage(work).free < 64 * 1024**2):
            raise FinishError("There is not enough room for this copy. Try a shorter selection or free disk space.")

    def stage(start, end, label, args, *, meter=False):
        budget()
        report(start, label)
        return run_process([tool, "-hide_banner", "-v", "info" if meter else "error", "-nostdin", "-y",
                            "-filter_threads", threads, "-filter_complex_threads", threads,
                            "-progress", "pipe:1", "-nostats", *args], cwd=work, cancel=stop, check_running=budget,
                           timeout=max(300, round(seconds*16)), capture_stderr=meter,
                           ffmpeg_elapsed=lambda t: report(start+(end-start)*min(1, t/seconds), label))

    if payload.steady != "off":
        # Detect and render with exactly the same trim, frame geometry and orientation.
        stage(2, 19, "Measuring camera movement.", [*original, "-map", "0:V:0", "-an", "-vf",
              "pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p,vidstabdetect=shakiness=6:accuracy=12:result=motion.trf",
              "-f", "null", "-"])
        if not (work/"motion.trf").is_file():
            raise FinishError("Camera motion could not be measured. Turn off stabilization or choose a different shot.")
        warnings.append("Check the borders, camera pans and any sharp changes before using this copy.")

    def measure(args, stream, filters, start, end, label):
        chain = ",".join([*filters, "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json"])
        log = stage(start, end, label, [*args, "-map", stream, "-vn", "-af", chain, "-f", "null", "-"], meter=True)
        return _meter(log)

    filters = _sound(payload)
    has_audio = meta["has_audio"]
    audio_file = []
    before = after = None
    gain = 0.
    if has_audio and payload.sound == "restore":
        if shutil.disk_usage(work).free < round(seconds*48000*4*10) + 128*1024**2:
            raise FinishError("Voice restoration needs temporary disk space. Shorten the selection or use light cleanup.")
        stage(19, 20, "Preparing the selected microphone.", [*original, "-map", track, "-vn",
              "-af", f"aresample=48000:async=1:first_pts=0,apad=whole_dur={span},atrim=duration={span}",
              "-ac", "2", "-c:a", "pcm_s16le", "dialogue.wav"])
        try:
            future = asyncio.run_coroutine_threadsafe(_restore(state.revoice, payload, work, stop, report), loop)
            restored = future.result()
        except (ImportCancelled, FinishError):
            raise
        except Exception as exc:
            if stop.is_set():
                raise ImportCancelled() from exc
            raise FinishError("Voice restoration could not finish. Try light cleanup or a shorter recording.") from exc
        audio_file = ["-i", restored]

    if payload.pickup:
        if shutil.disk_usage(work).free < round(seconds*48000*6)+128*1024**2:
            raise FinishError("There is too little space to prepare this dialogue. Select a shorter section.")
        audio_file = _pickup_audio(stage, payload, work, audio_file or original, "0:a:0" if audio_file else track)
        warnings.append("Check the new line and its caption. This replaces every sound in the selected interval.")

    if has_audio and (payload.level or payload.sound != "original" or payload.pickup):
        before = measure(original, track, [], 49 if payload.pickup else 46 if audio_file else 19 if payload.steady != "off" else 2,
                         50 if audio_file else 28, "Measuring original loudness and peaks.")
        if payload.level:
            meter = measure(audio_file or original, "0:a:0" if audio_file else track, filters, 50 if audio_file else 28, 55,
                            "Checking the cleaned voice level.") if filters or audio_file else before
            gain = _level_gain(payload, meter)
            if not meter:
                warnings.append("There was too little measurable sound to match loudness. Gain was left unchanged.")
            elif abs(meter["lufs"]+gain-payload.target) > 1:
                warnings.append("Gain was limited to protect the loudest peaks. The result may be quieter than the target.")
            filters.append(f"volume={gain:.2f}dB")
        filters.append("alimiter=limit=.84:attack=4:release=55:level=0:latency=1")

    audio_args = ["-an"]
    if has_audio:
        audio_args = ["-map", "1:a:0" if audio_file else track, "-c:a", "aac", "-b:a", "192k", "-ar", "48000"]
        if filters:
            audio_args.extend(["-af", ",".join(filters)])
    stage(55 if filters else 19 if payload.steady != "off" else 3, 88 if filters else 95,
          "Creating the finished picture and sound.", [*original, *audio_file, "-filter_complex", _picture(payload),
          "-map", "[out]", "-fps_mode:v", "vfr", "-threads:v", threads, "-c:v", "libx264", "-preset", "veryfast",
          "-crf", "17", "-pix_fmt", "yuv420p", *audio_args, "-t", span, "-map_metadata", "-1", "-map_chapters", "-1",
          "-movflags", "+faststart", result])
    budget()
    if filters:
        after = measure([*LOCAL_INPUT, "-i", result], "0:a:0", [], 88, 96, "Checking encoded loudness and peaks.")
        if after and after["true_peak"] > -1:
            warnings.append("The encoded audio is close to its peak limit. Check loud passages before publishing.")
    sync_result = None
    if sync:
        matched = work/"matched.mp4"
        final_report(65, "Preparing the selected face.")
        try:
            future = asyncio.run_coroutine_threadsafe(
                _sync_face(state.revoice, result, matched, payload, stop, final_report), loop)
            sync_result = future.result()
        except (ImportCancelled, FinishError):
            raise
        except Exception as exc:
            if stop.is_set():
                raise ImportCancelled() from exc
            raise FinishError("Mouth matching failed. Check the face box, free memory or try the audio change alone.") from exc
        matched.replace(result)
        budget()
        warnings.append("Check mouth movement at both edges of the new line, especially during head turns.")
    final_report(97, "Checking playback and timing.")
    checked = inspect_source(result)
    if abs(checked["duration"]-seconds) > .15 or checked["has_audio"] != has_audio:
        raise FinishError("The finished copy changed duration or lost audio. Try a different range.")
    if payload.regions:
        warnings.append("The selected areas stay in place. Check that moving details stay covered throughout.")
    return result, checked, {"before": before, "after": after, "gain_db": gain, "warnings": warnings,
                             "mouth_match": sync_result, "line_digest": payload.pickup.digest if payload.pickup else None}


def _finish(state, loop, folder, meta, payload, stop, report):
    sources = folder.parent
    identifier = new_id()
    target = sources/identifier
    try:
        with tempfile.TemporaryDirectory(prefix="finish-", dir=sources) as scratch:
            work = Path(scratch)
            result, checked, delivery = _render(state, loop, folder/"source.media", meta, payload, work, stop, report)
            tmp = work/"checked"
            tmp.mkdir()
            name = Path(meta["name"]).stem[:198] + " - Finished.mp4"
            record = {"id": identifier, "name": name, **checked, "size_bytes": result.stat().st_size,
                      "created_at": datetime.now(timezone.utc).isoformat(), "origin": "studio_finish",
                      "media_url": f"{video.BASE}/sources/{identifier}/media",
                      "finish": {"source_id": meta["id"], "controls": payload.model_dump(), **delivery}}
            result.replace(tmp/"source.media")
            atomic_json(tmp/"source.json", record)
            report(99, "Saving the new recording.")
            if stop.is_set():
                raise ImportCancelled()
            tmp.replace(target)
            return {"source": record}
    except (FinishError, ImportCancelled):
        raise
    except (MediaToolError, ValueError, HTTPException) as exc:
        raise FinishError("The recording could not be processed. Try a shorter range with fewer adjustments.") from exc


@router.post("/sources/{identifier}/finish", status_code=202)
async def finish_source(identifier: str, payload: Finish, request: Request, receipt=Depends(video.reserve_submission)):
    state = request.app.state
    kind = "finish:"+payload.pickup.digest if payload.pickup else "finish"
    signature = video.submission_fingerprint(receipt, identifier, kind, payload)
    if previous := receipt.replay(signature):
        return previous
    folder, meta = video.get_source(state.store, identifier)
    if payload.end > meta["duration"] + .0001:
        raise HTTPException(400, "Keep this range inside the recording.")
    if not meta.get("width") or not meta.get("height"):
        raise HTTPException(400, "Choose a recording with a video track.")
    if not meta["has_audio"] and (payload.sound != "original" or payload.level or payload.pickup):
        raise HTTPException(400, "This recording has no sound to improve.")
    await video.validate_audio_track(folder, meta, payload.audio_track)
    sync = payload.pickup and payload.pickup.face
    if payload.steady != "off" or payload.sound == "restore" or sync:
        caps = await asyncio.to_thread(_capabilities, state)
        if sync:
            from . import revoice_lipsync
            if not caps["lipsync"]:
                raise HTTPException(409, "Mouth matching is unavailable. Turn it off or install the local lip-sync tools.")
            try:
                revoice_lipsync._window(_face_mask(payload), meta["width"], meta["height"], payload.length)
            except ValueError as exc:
                raise HTTPException(400, str(exc)) from exc
        if payload.steady != "off" and not caps["stabilization"]:
            raise HTTPException(409, "Camera stabilization is unavailable. Repair the local media tools or turn it off.")
        if payload.sound == "restore" and (not caps["restore"] or (payload.dereverb and not caps["dereverb"])
                                          or (payload.detail and not caps["detail"])):
            raise HTTPException(409, "The selected voice tools are unavailable. Choose light cleanup or install the audio tools.")
    loop = asyncio.get_running_loop()
    return video.submit(state, identifier, "studio_video_finish",
                        lambda _, stop, report: _finish(state, loop, folder, meta, payload, stop, report),
                        receipt, signature)

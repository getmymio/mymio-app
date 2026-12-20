"""Small, seekable review copies for unsupported recordings and alternate audio tracks."""
from __future__ import annotations

from pathlib import Path
import re
import shutil
import tempfile

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, model_validator

from . import studio_video as video
from .request_receipts import fingerprint
from .studio_clip_farm import ClipError, dispatch
from .studio_video_media import LOCAL_INPUT
from .voice_import_source import ImportCancelled, MediaToolError, ffmpeg_tool, run_process


router = APIRouter(prefix=video.BASE, tags=["Studio Clip Farm"])
ROOT = "/sources/{identifier}/clip-preview"
MAX_PREVIEWS = 8
MAX_BYTES = 256 * 1024**2


class Preview(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    audio_track: int = Field(default=0, ge=0)

    @model_validator(mode="after")
    def duration(self):
        if not 0.099999 <= self.end - self.start <= 360.000001:
            raise ValueError("Choose a preview between a tenth of a second and six minutes.")
        return self


def _prune(folder: Path, keep: Path):
    """Keep recently requested previews. Removal of open files can fail on Windows."""
    try:
        size = keep.stat().st_size
        others = (f for f in folder.glob("*.mp4") if f != keep)
        for index, path in enumerate(sorted(others, key=lambda f: f.stat().st_mtime_ns, reverse=True), start=1):
            size += path.stat().st_size
            if index >= MAX_PREVIEWS or size > MAX_BYTES:
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    pass
    except OSError:
        pass  # Housekeeping must not invalidate a completed review copy.


def _encode(folder, path, spec, audio, threads, stop, report):
    duration = spec.end - spec.start
    seconds = f"{duration:.6f}"
    if shutil.disk_usage(folder).free < 32 * 1024**2 + duration * 350_000:
        raise ClipError("Free some space for this preview or try a shorter cut.")
    # Use display-space dimensions even for rotated recordings and non-square pixels.
    scale = ("fps=30:start_time=0,"
             "scale=w='max(2,trunc(min(iw*sar,min(1280,720*dar))/2)*2)':"
             "h='max(2,trunc(min(ih,min(720,1280/dar))/2)*2)',setsar=1")
    command = [ffmpeg_tool("ffmpeg"), "-hide_banner", "-loglevel", "error", "-nostdin",
               "-abort_on", "empty_output_stream", "-filter_threads", str(threads),
               *LOCAL_INPUT, "-threads", str(threads), "-ss", f"{spec.start:.6f}", "-t", seconds,
               "-i", (folder / "source.media").resolve(), "-map", "0:V:0", "-vf", scale,
               "-c:v", "libx264", "-threads:v", str(threads), "-preset", "veryfast", "-crf", "22",
               "-pix_fmt", "yuv420p", "-maxrate", "2500k", "-bufsize", "5M", "-g", "30"]
    if audio:
        command += ["-map", f"0:a:{spec.audio_track}", "-af", "aresample=async=1:first_pts=0,apad",
                    "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2"]
    command += ["-map_metadata", "-1", "-map_chapters", "-1", "-movflags", "+faststart",
                "-stats_period", "1", "-progress", "pipe:1", "-t", seconds, "preview.mp4"]

    def progress(elapsed):
        report(3 + 95 * min(1, elapsed / duration), "Preparing a playable preview of this clip.")

    progress(0)
    with tempfile.TemporaryDirectory(dir=path.parent, prefix="preview-") as scratch:
        try:
            run_process(command, cwd=scratch, cancel=stop, timeout=max(90, duration * 6), ffmpeg_elapsed=progress)
        except (MediaToolError, TimeoutError) as error:
            raise ClipError("Try a shorter clip or a different audio track. Your saved review is safe.") from error
        if stop.is_set():
            raise ImportCancelled()
        (Path(scratch) / "preview.mp4").replace(path)


@router.post(ROOT, status_code=202)
async def prepare(identifier: str, spec: Preview, request: Request, receipt=Depends(video.reserve_submission)):
    signature = video.submission_fingerprint(receipt, identifier, "clip-preview", spec)
    if previous := receipt.replay(signature):
        return previous
    store = request.app.state.store
    folder, meta = video.get_source(store, identifier)
    if meta.get("has_video") is False or spec.end > meta["duration"] + 0.001:
        raise HTTPException(400, "Choose a preview inside this video recording.")
    await video.validate_audio_track(folder, meta, spec.audio_track)
    key = fingerprint([1, spec.model_dump()])[:32]
    path = folder / "clip-farm" / "previews" / (key + ".mp4")

    def run(_, stop, report):
        report(1, "Checking saved clip previews.")
        if path.is_file() and path.stat().st_size:
            path.touch()
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            _encode(folder, path, spec, meta["has_audio"], video.threads_for(store), stop, report)
            _prune(path.parent, path)
        return {"message": "Your clip is ready to preview.", "offset": spec.start,
                "preview_url": f"{video.BASE}/sources/{identifier}/clip-preview/{key}"}

    return dispatch(request, identifier, receipt, signature, run)


@router.get(ROOT + "/{key}")
def play(identifier: str, key: str, request: Request):
    folder, _ = video.get_source(request.app.state.store, identifier)
    if re.fullmatch("[a-f0-9]{32}", key):
        path = folder / "clip-farm" / "previews" / (key + ".mp4")
        if path.is_file():
            return FileResponse(path, media_type="video/mp4",
                                headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})
    raise HTTPException(404, "This preview expired. Prepare a new preview for this clip.")

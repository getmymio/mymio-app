"""Local video cuts and voiceover export, without uploading media to a service."""
import asyncio
import math
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse

from .request_receipts import RequestReceipt, fingerprint, request_identifier, upload_digest
from .storage import new_id, safe_id
from .voice_import_source import ffmpeg_tool

router = APIRouter(prefix="/api/studio", tags=["studio"])
MAX_VIDEO_BYTES = 250 * 1024 * 1024


async def join_owned(task):
    """Wait for an owned OS operation even when shutdown cancels repeatedly."""
    while True:
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            if task.done():
                return task.result()


async def stop_export(process):
    if process.returncode is not None:
        return
    try:
        process.terminate()
    except ProcessLookupError:
        pass
    try:
        await asyncio.wait_for(process.wait(), timeout=5)
    except asyncio.TimeoutError:
        try:
            process.kill()
        except ProcessLookupError:
            pass
        await process.wait()


def remove_sources(folder, *, failed=False):
    (folder / "source.media").unlink(missing_ok=True)
    (folder / "captions.srt").unlink(missing_ok=True)
    if failed:
        (folder / "export.mp4").unlink(missing_ok=True)


def export_parameters(audio_id, trim_start, trim_end, original_volume):
    """Validate immutable inputs before constructing a receipt fingerprint."""
    try:
        safe_id(audio_id)
    except ValueError:
        raise HTTPException(400, "Choose a generated voiceover before exporting.")
    if not math.isfinite(trim_start) or not 0 <= trim_start < 7200:
        raise HTTPException(400, "Video start must be between 0 and 7200 seconds.")
    if trim_end is not None and (not math.isfinite(trim_end) or not trim_start < trim_end <= 7200):
        raise HTTPException(400, "Video end must be after its start and at most 7200 seconds.")
    if not math.isfinite(original_volume) or not 0 <= original_volume <= 1:
        raise HTTPException(400, "Original audio volume must be between 0 and 1.")


def public_export_job(job, request_id):
    """Only expose the public export-job contract, never receipt internals."""
    if (not isinstance(job, dict) or job.get("kind") != "video_export"
            or job.get("request_id") != request_id
            or job.get("status") not in ("queued", "running", "complete", "failed", "cancelled")
            or not isinstance(job.get("message"), str)):
        raise HTTPException(503, "The saved export submission needs attention. Your existing exports are kept.")
    try:
        safe_id(job.get("id", ""))
    except (ValueError, TypeError):
        raise HTTPException(503, "The saved export submission needs attention. Your existing exports are kept.")
    for field in ("progress", "eta_seconds"):
        value = job.get(field)
        if value is not None and (type(value) not in (int, float) or not math.isfinite(value) or value < 0
                                  or field == "progress" and value > 100):
            raise HTTPException(503, "The saved export submission needs attention. Your existing exports are kept.")
    result = {key: job.get(key) for key in ("id", "kind", "status", "progress", "message", "eta_seconds")}
    result["request_id"] = request_id
    result["result"] = {"video_url": f"/api/studio/exports/{job['id']}"} if job.get("status") == "complete" else None
    return result


def saved_export_receipt(store, key):
    """Validate an existing record; corrupt data must never mean safe to retry."""
    receipts = store.data.get("_request_receipts", {})
    if not isinstance(receipts, dict):
        raise HTTPException(503, "Saved export submissions need attention. Your existing exports are kept.")
    if key not in receipts:
        return None
    receipt = receipts[key]
    if (not isinstance(receipt, dict) or receipt.get("collection") != "jobs"
            or not isinstance(receipt.get("fingerprint"), str)
            or re.fullmatch(r"[a-f0-9]{64}", receipt["fingerprint"]) is None
            or not isinstance(receipt.get("resource_id"), str)):
        raise HTTPException(503, "The saved export submission needs attention. Your existing exports are kept.")
    try:
        safe_id(receipt["resource_id"])
    except ValueError:
        raise HTTPException(503, "The saved export submission needs attention. Your existing exports are kept.")
    return receipt


@router.get("/export-requests/{request_id}")
async def export_request_status(request_id: str, request: Request):
    """Read a submission without resending media or creating an export."""
    request_identifier(request_id)
    store = request.app.state.store
    key = f"video_export:{request_id}"
    with store.lock:
        receipt = saved_export_receipt(store, key)
        if receipt is not None:
            jobs = store.data.get("jobs", [])
            if not isinstance(jobs, list):
                raise HTTPException(503, "The saved export submission needs attention. Your existing exports are kept.")
            job = next((item for item in jobs if isinstance(item, dict) and item.get("id") == receipt["resource_id"]), None)
            if job is None:
                return {"request_id": request_id, "state": "unavailable", "job": None}
            return {"request_id": request_id, "state": "accepted", "job": public_export_job(job, request_id)}
        pending = key in getattr(store, "_pending_request_receipts", set())
        return {"request_id": request_id, "state": "pending" if pending else "not_found", "job": None}


@router.post("/export", status_code=202)
async def export_video(
    request: Request,
    video: Annotated[UploadFile, File()],
    audio_id: Annotated[str, Form()],
    trim_start: Annotated[float, Form()] = 0,
    trim_end: Annotated[float | None, Form()] = None,
    original_volume: Annotated[float, Form()] = 0,
    burn_captions: Annotated[bool, Form()] = False,
    request_id: Annotated[str | None, Form(pattern=r"^[a-f0-9]{32}$")] = None,
):
    # FastAPI treats an empty optional form value as None. Preserve explicit
    # empty IDs so they cannot silently fall back to a non-idempotent request.
    raw_id = request_id
    try:
        if raw_id is None and request.scope.get("headers") and request.headers.get("content-type", "").startswith("multipart/form-data"):
            raw_id = (await request.form()).get("request_id")
        export_parameters(audio_id, trim_start, trim_end, original_volume)
        with RequestReceipt(request.app.state.store, "video_export", raw_id) as receipt:
            content = None
            if raw_id is not None:
                with request.app.state.store.lock:
                    saved_export_receipt(request.app.state.store, receipt.key)
                digest = await upload_digest(video, MAX_VIDEO_BYTES, "Video")
                content = fingerprint({"version": 1, "video_sha256": digest, "audio_id": audio_id,
                                       "trim_start": float(trim_start), "trim_end": None if trim_end is None else float(trim_end),
                                       "original_volume": float(original_volume), "burn_captions": bool(burn_captions)})
                replay = receipt.replay(content)
                if replay is not None:
                    return public_export_job(replay, raw_id)
            return await start_export(request, video, audio_id, trim_start, trim_end, original_volume,
                                      burn_captions, receipt, content)
    finally:
        await video.close()


async def start_export(request, video, audio_id, trim_start, trim_end, original_volume, burn_captions, receipt, content_fingerprint):
    store = request.app.state.store
    audio = store.file("audio", audio_id, "wav")
    captions = store.file("audio", audio_id, "srt")
    if not audio.is_file():
        raise HTTPException(404, "The generated voiceover is no longer available. Generate it again.")
    if burn_captions and not captions.is_file():
        raise HTTPException(400, "Compile the timeline before adding captions to the video.")
    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        raise HTTPException(503, "Video export needs FFmpeg. Open Yap! Setup / repair to install audio and video tools.")
    if getattr(request.app.state, "video_export_active", False) or any(job["kind"] == "video_export" and job["status"] in ("queued", "running") for job in store.data["jobs"]):
        raise HTTPException(409, "A video is already exporting. Wait for it to finish.")
    # Reserve admission before the first upload await. The queued job takes over
    # this reservation before the flag is released.
    request.app.state.video_uploading = True
    request.app.state.video_export_active = True
    identifier = new_id()
    folder = store.root / "video" / identifier
    source = folder / "source.media"
    try:
        folder.mkdir(parents=True)
        try:
            total = 0
            with source.open("wb") as output:
                while chunk := await video.read(1024 * 1024):
                    total += len(chunk)
                    if total > MAX_VIDEO_BYTES:
                        raise HTTPException(413, "Choose a video smaller than 250 MB.")
                    output.write(chunk)
            if not total:
                raise HTTPException(400, "Choose a video file to export.")
            if burn_captions:
                shutil.copyfile(captions, folder / "captions.srt")
        finally:
            await video.close()
        job = {"id": identifier, "kind": "video_export", "status": "queued", "progress": None,
               "message": "Preparing your video and voiceover.", "eta_seconds": None, "result": None}
        job = receipt.append("jobs", job, content_fingerprint,
                             "The export submission could not be saved. Check its status before retrying.",
                             translate_errors=receipt.key is not None)
    except BaseException:
        try:
            remove_sources(folder, failed=True)
            try:
                folder.rmdir()
            except OSError:
                pass
        finally:
            request.app.state.video_export_active = False
        raise
    finally:
        request.app.state.video_uploading = False

    async def render():
        process = None
        launch = None
        diagnostics = None
        try:
            job.update(status="running", message="Encoding your video. Longer videos take more time.")
            store.save()
            command = [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-ss", str(trim_start)]
            if trim_end is not None:
                command += ["-t", str(trim_end - trim_start)]
            command += ["-i", str(source), "-i", str(audio)]
            if original_volume:
                command += ["-filter_complex", f"[0:a]volume={original_volume}[original];[original][1:a]amix=inputs=2:duration=longest:normalize=0[mixed]", "-map", "0:v:0", "-map", "[mixed]"]
            else:
                command += ["-map", "0:v:0", "-map", "1:a:0"]
            if burn_captions:
                command += ["-vf", "subtitles=captions.srt"]
            command += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-t", str(trim_end-trim_start if trim_end is not None else 7200), str(folder / "export.mp4")]
            # Keep diagnostics on disk: cancelling communicate() must not leave
            # an unread stderr pipe that prevents the owned child from exiting.
            diagnostics = (folder / "export.log").open("wb")
            launch = asyncio.create_task(asyncio.create_subprocess_exec(*command, cwd=folder, stdout=asyncio.subprocess.DEVNULL, stderr=diagnostics,
                                                                       creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0))
            process = await asyncio.shield(launch)
            request.app.state.processes.add(process)
            await asyncio.wait_for(process.communicate(), timeout=900)
            if process.returncode:
                # FFmpeg filenames/logs stay in local diagnostics, not product UI.
                if original_volume:
                    raise RuntimeError("Video export failed. If this video has no audio track, set Original audio to 0% and retry.")
                raise RuntimeError("This video could not be exported. Try a standard MP4 or WebM file; caption export also needs an FFmpeg build with subtitle support.")
            job.update(status="complete", progress=100, message="Your voiceover video is ready.", result={"video_url": f"/api/studio/exports/{identifier}"})
        except asyncio.CancelledError:
            job.update(status="failed", message="Mymio stopped before this video finished. Export again when ready.")
            if process is None and launch is not None:
                try:
                    process = await join_owned(launch)
                    request.app.state.processes.add(process)
                except Exception:
                    pass
            raise
        except (Exception, asyncio.TimeoutError) as error:
            job.update(status="failed", message=str(error) or "Video export timed out. Try a shorter clip.")
        finally:
            try:
                if process is not None:
                    if process.returncode is None:
                        await join_owned(asyncio.create_task(stop_export(process)))
                    request.app.state.processes.discard(process)
                remove_sources(folder, failed=job["status"] != "complete")
                store.save()
            finally:
                if diagnostics is not None:
                    diagnostics.close()
                request.app.state.video_export_active = False

    task = asyncio.create_task(render())
    request.app.state.tasks.add(task)

    def finished(completed):
        request.app.state.tasks.discard(completed)
        if completed.cancelled() and job["status"] == "queued":
            job.update(status="failed", message="Mymio stopped before this video started. Export again when ready.")
            try:
                remove_sources(folder, failed=True)
                store.save()
            finally:
                request.app.state.video_export_active = False
        elif not completed.cancelled():
            completed.exception()  # Retrieve unexpected cleanup failures.

    task.add_done_callback(finished)
    return job


@router.get("/exports/{identifier}")
async def get_export(identifier: str, request: Request):
    try:
        safe_id(identifier)
    except ValueError:
        raise HTTPException(404, "Video export not found.")
    path = request.app.state.store.root / "video" / identifier / "export.mp4"
    job = request.app.state.store.find("jobs", identifier)
    if not path.is_file() or not job or job["kind"] != "video_export" or job["status"] != "complete":
        raise HTTPException(404, "This video export is not ready.")
    return FileResponse(path, media_type="video/mp4", filename="mymio-studio.mp4")

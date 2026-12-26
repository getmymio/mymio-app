"""Desktop Studio capture. OBS supplies both paths; the HTTP client supplies neither."""
import asyncio
import errno
import hashlib
import json
import os
import sqlite3
import stat
from collections import deque
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from pydantic import StrictBool

from .launchpad_network import desktop_request
from .obs import OBSRequestRejected
from .observability import observe, operation
from .request_receipts import owned_thread
from .show_highlights import bind_show_recording
from .guest_iso import bind_program_recording
from .storage import new_id
from .stream_intelligence import Strict, commit
from .studio_video import get_source, import_source
from .studio_video_media import CONTAINERS
from .voice_import_files import atomic_json


router = APIRouter(prefix="/api/studio/obs", tags=["Studio OBS capture"])
PICK_FILE = "Open the replay from OBS's recording folder using Import recording in the video editor."
PICK_RECORDING = "Choose the finished file from the OBS recording folder to open it in Studio."
MAX_PENDING_RECORDINGS = 32


def local_path(value, recovery=PICK_FILE):
    if not isinstance(value, str) or not value or any(ord(c) < 32 for c in value):
        raise HTTPException(409, recovery)
    path = Path(value)
    if not path.is_absolute() or value.startswith(("//", "\\\\")):
        raise HTTPException(409, recovery)
    if os.name == "nt" and any(":" in part for part in path.parts[1:]):
        raise HTTPException(409, recovery)
    try:
        resolved = path.resolve(strict=True)
    except RuntimeError:  # Path.resolve can fail on symlink cycles.
        raise HTTPException(409, recovery) from None
    if resolved.as_posix().startswith("//"):
        raise HTTPException(409, recovery)
    return resolved


def validate_obs_media(directory, filename, recovery):
    root = local_path(directory, recovery)
    path = local_path(filename, recovery)
    if not root.is_dir() or not path.is_relative_to(root) or path.suffix.lower() not in CONTAINERS:
        raise HTTPException(409, "Studio supports MP4, M4V, MOV, MKV, WebM and TS from the local OBS recording folder. " + recovery)
    return path


def media_identity(path, info):
    return os.path.normcase(str(path)), info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size


def identify_recording(directory, filename):
    try:
        path = validate_obs_media(directory, filename, PICK_RECORDING)
        info = path.stat()
        if not stat.S_ISREG(info.st_mode):
            raise HTTPException(409, PICK_RECORDING)
        return media_identity(path, info)
    except OSError:
        raise HTTPException(409, "Studio could not find the finished OBS recording. " + PICK_RECORDING) from None


def import_obs_media(store, directory, filename, *, recording_identity=None):
    recording = recording_identity is not None
    recovery = PICK_RECORDING if recording else PICK_FILE
    origin = "obs_recording" if recording else "obs_replay"
    name = "recording" if recording else "replay"
    try:
        path = validate_obs_media(directory, filename, recovery)
        if not path.is_file():
            raise HTTPException(409, recovery)
        with path.open("rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise HTTPException(409, recovery)
            # A repeated import of the same hotkey capture reopens the same edit. An OBS
            # profile that reuses filenames still gets fresh media when the file changes.
            identity = media_identity(path, info)
            if recording and identity != recording_identity:
                raise HTTPException(409, "This file changed since OBS finished saving it. " + recovery)
            # Retain the previous replay receipt schema for existing local imports.
            if not recording:
                identity = (identity[0], *identity[2:])
            stamp = hashlib.sha256(json.dumps(identity).encode()).hexdigest()
            receipt = store.root / "studio-video" / f"last-obs-{name}.json"
            saved_recordings = {}
            try:
                prior = json.loads(receipt.read_text("utf-8"))
                if isinstance(prior, dict):
                    if recording:
                        saved_recordings = prior
                        previous_id = prior.get(stamp)
                    else:
                        previous_id = prior.get("id") if prior.get("stamp") == stamp else None
                    if isinstance(previous_id, str):
                        return get_source(store, previous_id, include_tracks=True)[1]
            except (OSError, ValueError, HTTPException):
                pass
            meta = import_source(store, stream, path.name, origin=origin)
            try:
                if recording:
                    saved_recordings.pop(stamp, None)
                    saved_recordings[stamp] = meta["id"]
                    atomic_json(receipt, dict(list(saved_recordings.items())[-128:]))
                else:
                    atomic_json(receipt, {"stamp": stamp, "id": meta["id"]})
            except OSError:
                pass  # The source and its metadata were already saved.
            return meta
    except OSError as exc:
        if exc.errno == errno.ENOSPC:
            raise HTTPException(507, f"Studio needs more disk space to keep this {name}. Free up some space and try the import again.") from None
        raise HTTPException(409, f"Studio could not access the saved OBS {name}. " + recovery) from None


def import_replay(store, directory, filename):
    return import_obs_media(store, directory, filename)


class RecordingPreference(Strict):
    enabled: StrictBool


class StudioOBSRecordings:
    """Receive finalized recording paths from the authenticated OBS session."""

    def __init__(self, state):
        self.state = state
        self.pending = deque()
        self.task = None
        self.latest = None
        self.recording_socket = None
        self.capture_key = None
        self.segments = deque(maxlen=MAX_PENDING_RECORDINGS)
        self.split_seen = False
        self.status = "idle"
        self.message = "Finish a recording in OBS while it is connected to Mymio."

    @property
    def enabled(self):
        return self.state.store.data.get("studio_obs_recording_auto_import") is True

    def snapshot(self):
        return {"enabled": self.enabled, "status": self.status, "message": self.message,
                "can_import": self.latest is not None and self.status not in {"checking", "importing"}}

    async def change(self, status, message):
        self.status, self.message = status, message
        await self.state.events.publish({"type": "studio_recordings_changed", "library_updated": status == "ready"})

    def start(self, coroutine):
        task = asyncio.create_task(coroutine)
        self.state.tasks.add(task)

        def finished(task):
            self.state.tasks.discard(task)
            if not task.cancelled():
                task.exception()
                if self.task is task and self.pending:
                    self.start(self.process_events())
        task.add_done_callback(finished)
        self.task = task
        return task

    def observe_event(self, socket, event, data):
        if self.recording_socket is not socket:
            self.recording_socket = socket
            self.capture_key = None
            self.segments.clear()
            self.split_seen = False
        if event == "RecordFileChanged":
            if self.remember_segment(data.get("newOutputPath")):
                self.split_seen = True
            return
        phase = data.get("outputState")
        recap = getattr(self.state, "show_recap", None)
        if phase == "OBS_WEBSOCKET_OUTPUT_STARTED":
            self.capture_key = new_id()
            if recap:
                recap.recording_event(self.capture_key, phase)
            if source_records := getattr(self.state, "source_records", None):
                source_records.observe(socket, data, self.capture_key)
            self.segments.clear()
            self.split_seen = False
            self.remember_segment(data.get("outputPath"))
            return
        if recap:
            recap.recording_event(self.capture_key, phase)
        if phase != "OBS_WEBSOCKET_OUTPUT_STOPPED" or data.get("outputActive") is not False:
            return
        if source_records := getattr(self.state, "source_records", None):
            source_records.observe(socket, data, self.capture_key)
        # OBS v5.5+ reports each file's path when it splits. The STOPPED event can
        # still name the original output, so prefer the final split we observed.
        if not self.split_seen:
            self.remember_segment(data.get("outputPath"))
        key = None if self.split_seen else self.capture_key
        self.capture_key = None
        automatic = self.enabled
        paths = list(self.segments)
        self.segments.clear()
        self.split_seen = False
        if not paths:
            return
        if not automatic:
            paths = paths[-1:]
        room = MAX_PENDING_RECORDINGS - len(self.pending)
        if len(paths) > room:
            observe(self.state.store, category="studio", level="warning", event="obs_recording_queue_full",
                    message="Some recordings could not be queued. Their originals are still in OBS’s recording folder.")
        if room <= 0:
            return
        self.pending.extend((socket, path, automatic, key) for path in paths[-room:])
        if self.task is None or self.task.done():
            self.start(self.process_events())

    def marker_key(self, socket):
        # Split outputs report a continuous time which cannot be mapped to their last file.
        if self.recording_socket is socket and not self.split_seen:
            return self.capture_key
        return None

    def remember_segment(self, path):
        if isinstance(path, str) and path and len(path) <= 32767 and path not in self.segments:
            self.segments.append(path)
            return True
        return False

    async def process_events(self):
        while self.pending:
            socket, path, automatic, key = self.pending.popleft()
            self.latest = None
            await self.change("checking", "Checking the recording OBS just saved…")
            try:
                obs = self.state.obs
                reply = await obs._request(socket, "GetRecordDirectory", {}, PICK_RECORDING)
                directory = reply.get("recordDirectory")
                identity = await asyncio.to_thread(identify_recording, directory, path)
                self.latest = (directory, path, identity, key)
                if automatic and self.enabled:
                    await self.import_latest()
                else:
                    await self.change("detected", "OBS finished a recording. Import it when you’re ready to edit.")
            except HTTPException as error:
                await self.change("failed", str(error.detail))
                observe(self.state.store, category="studio", level="warning", event="obs_recording_import_failed",
                        message=str(error.detail))
            except Exception:
                await self.change("failed", "Studio could not prepare this recording. " + PICK_RECORDING)

    async def import_latest(self):
        directory, path, identity, key = self.latest
        await self.change("importing", "Copying the finished recording into Studio…")
        try:
            with operation(self.state.store, "studio_obs_recording", "Bring finished OBS recording into Studio"):
                source = await owned_thread(import_obs_media, self.state.store, directory, path,
                                            recording_identity=identity)
            try:
                bind_show_recording(self.state.store, key, source)
            except OSError:
                observe(self.state.store, category="studio", level="warning", event="studio_highlight_link_failed",
                        message="The recording is ready. Its saved highlights need to be aligned manually.")
            if recap := getattr(self.state, "show_recap", None):
                try:
                    await asyncio.to_thread(recap.bind, source["id"], key)
                except (OSError, sqlite3.Error):
                    observe(self.state.store, category="studio", level="warning", event="studio_recap_link_failed",
                            message="The recording is ready. Match its clock in the show recap.")
            try:
                bind_program_recording(self.state.store, key, source)
            except OSError:
                observe(self.state.store, category="studio", level="warning", event="studio_guest_recording_link_failed",
                        message="The recording is ready. Separate guest tracks need to be aligned manually.")
            if source_records := getattr(self.state, "source_records", None):
                try:
                    source_records.bind_program(key, source)
                except OSError:
                    observe(self.state.store, category="studio", level="warning", event="studio_source_record_link_failed",
                            message="The program recording is ready. Separate OBS angles need to be aligned manually.")
            await self.change("ready", "Recording ready in Studio’s Recent recordings.")
            return source
        except HTTPException as error:
            await self.change("failed", str(error.detail))
            raise
        except Exception:
            message = "Studio could not import the finished recording. " + PICK_RECORDING
            await self.change("failed", message)
            raise HTTPException(500, message) from None

    async def manual_import(self):
        if self.task and not self.task.done():
            raise HTTPException(409, "Studio is already preparing an OBS recording. Wait for it to finish.")
        if self.latest is None:
            raise HTTPException(409, "Studio has not seen a finished OBS recording on this connection. " + PICK_RECORDING)

        # Closing the browser after clicking Import leaves the copy and receipt owned by Heart.
        return await asyncio.shield(self.start(self.import_latest()))


@router.get("/recordings")
async def recording_status(request: Request):
    desktop_request(request)
    return request.app.state.obs.studio_recordings.snapshot()


@router.put("/recordings")
async def recording_preference(payload: RecordingPreference, request: Request):
    desktop_request(request, changing=True)
    state = request.app.state
    with state.store.lock:
        commit(state.store, studio_obs_recording_auto_import=payload.enabled)
    await state.events.publish({"type": "studio_recordings_changed", "library_updated": False})
    return state.obs.studio_recordings.snapshot()


@router.post("/recordings/last", status_code=201)
async def import_last_recording(request: Request):
    desktop_request(request, changing=True)
    return await request.app.state.obs.studio_recordings.manual_import()


@router.get("/replay")
async def replay_status(request: Request):
    desktop_request(request)
    return await request.app.state.obs.replay.status()


@router.post("/replay/start")
async def start_replay(request: Request):
    desktop_request(request, changing=True)
    state = request.app.state
    replay = state.obs.replay
    async with replay.action() as socket:
        with operation(state.store, "studio_obs_replay", "Start OBS replay buffer"):
            return await replay.start(socket)


async def open_replay(state, *, save, on_accepted=None):
    replay = state.obs.replay
    async with replay.action() as socket:
        with operation(state.store, "studio_obs_replay", "Capture OBS replay" if save else "Import last OBS replay"):
            path = await replay.save(socket, on_accepted) if save else await replay.last_path(socket)
            if not path:
                raise HTTPException(409, "OBS has not saved a replay yet. Capture a moment after the buffer has collected footage.")
            directory = await replay.recording_directory(socket)
            observe(state.store, category="studio", event="obs_replay_import",
                    message="OBS identified the saved replay. Studio is checking and importing the video.")
            source = await owned_thread(import_replay, state.store, directory, path)
            await state.events.publish({"type": "studio_replays_changed"})
            return source


def _begin_replay_capture(state, accepted=None):
    """Reserve one capture before yielding; Heart owns it through OBS save and import."""
    current = getattr(state, "studio_replay_activity", {})
    if current.get("status") == "saving" or state.obs.replay.lock.locked():
        raise HTTPException(409, "Studio is already handling an OBS replay. Wait for it to finish.")

    def publish(status, message):
        state.studio_replay_activity = {"status": status, "message": message}
        state.launchpad_connection.notify()

    def mark_accepted():
        if accepted is not None and not accepted.done():
            accepted.set_result(None)

    async def capture():
        try:
            source = await open_replay(state, save=True, on_accepted=mark_accepted)
            publish("ready", "Replay ready in Studio → Recent recordings.")
            return source
        except asyncio.CancelledError:
            publish("failed", "Mymio stopped during capture. Check Recent recordings or import the last OBS replay.")
            raise
        except Exception as error:
            failure = error if isinstance(error, HTTPException) else HTTPException(500,
                "Studio could not open the replay. Check the OBS recording, then import it in Studio.")
            publish("failed", str(failure.detail))
            if accepted is not None and not accepted.done():
                accepted.set_result(failure)
            raise failure
        finally:
            if accepted is not None and not accepted.done():
                accepted.set_result(HTTPException(503, "Mymio stopped before OBS confirmed the capture."))

    publish("saving", "Capturing replay for Studio…")
    task = asyncio.create_task(capture())
    state.tasks.add(task)

    def release(finished):
        state.tasks.discard(finished)
        # The board returns on acceptance; a voice listener may have disconnected.
        # Failures have already been published and are still available to awaiters.
        if not finished.cancelled():
            finished.exception()

    task.add_done_callback(release)
    return task


def start_voice_replay(state) -> asyncio.Task:
    """Start a confirmed voice-command save; await its shielded task for the imported source."""
    return _begin_replay_capture(state)


async def start_voice_recording(state) -> bool:
    """Start OBS's normal recording output once. The user ends the recording in OBS."""
    obs = state.obs
    async with obs.record_start_lock:
        if obs.status != "connected" or obs.socket is None:
            raise HTTPException(409, "Open OBS and connect it in Streamer → Connections, then arm the microphone again.")
        socket = obs._connected_socket()

        async def active():
            result = await obs._request(socket, "GetRecordStatus", {}, "Check the recording controls in OBS and try again.")
            if not isinstance(result.get("outputActive"), bool):
                raise HTTPException(502, "OBS did not report whether it is recording. Check the recording indicator in OBS.")
            return result["outputActive"]

        with operation(state.store, "studio_obs_record", "Start OBS recording by voice"):
            if await active():
                return False
            try:
                await obs._request(socket, "StartRecord", {}, "OBS could not start recording. Check the recording path, free space and encoder settings in OBS.")
            except OBSRequestRejected:
                # A streamer or another controller can start the same output between requests.
                if await active():
                    return False
                raise
            except HTTPException as error:
                # A lost acknowledgement can follow a successful start. Read once on the
                # original connection; never issue a second StartRecord to settle uncertainty.
                if error.status_code == 504 and await active():
                    return True
                raise
            for delay in (0, .2, .4, .8, 1.2, 2):
                await asyncio.sleep(delay)
                if await active():
                    return True
            raise HTTPException(504, "OBS accepted the start request but has not confirmed recording. Check OBS’s recording indicator.")


async def clip_from_board(state):
    """Free the macro runner when OBS accepts the save; report import completion on the tile."""
    accepted = asyncio.get_running_loop().create_future()
    _begin_replay_capture(state, accepted)
    failure = await asyncio.shield(accepted)
    if failure:
        raise failure
    return {"message": "OBS accepted the capture. The button will show when the replay is ready in Studio."}


@router.post("/replay/capture", status_code=201)
async def capture_replay(request: Request):
    desktop_request(request, changing=True)
    return await open_replay(request.app.state, save=True)


@router.post("/replay/last", status_code=201)
async def import_last_replay(request: Request):
    desktop_request(request, changing=True)
    return await open_replay(request.app.state, save=False)

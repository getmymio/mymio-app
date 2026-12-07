"""Relay the camera tab's derived pose to OBS on this computer."""

import asyncio
from contextlib import suppress
import time
from typing import Annotated, Literal

import anyio
from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .avatar_interactions import FacecastInteractionPreferences
from .launchpad_network import desktop

router = APIRouter()
MAX_FRAME_BYTES = 6 * 1024
MAX_OUTPUTS = 8
MAX_INPUT_RATE = 120
POSE_INTERVAL = 1 / 40

Unit = Annotated[float, Field(ge=0, le=1)]
Signed = Annotated[float, Field(ge=-1, le=1)]
Offset = Annotated[float, Field(ge=-4, le=4)]


class Hand(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, allow_inf_nan=False)

    side: Literal['left', 'right']
    x: Offset
    y: Offset
    angle: Offset
    openness: Unit
    pinch: Unit
    opacity: Unit
    thumbRight: bool
    tracked: bool
    observedPinch: Unit
    fingers: tuple[Unit, Unit, Unit, Unit, Unit]


class Pose(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, allow_inf_nan=False)

    eyes: tuple[Unit, Unit]
    brows: tuple[Signed, Signed]
    jaw: Unit
    lean: Annotated[float, Field(ge=-.5, le=.5)]
    turn: Signed
    nod: Signed
    smile: Signed
    pucker: Unit
    tongue: Unit
    duck: Unit
    face: bool
    pitch: Offset
    handsEnabled: bool
    hands: list[Hand] = Field(max_length=2)
    interaction: FacecastInteractionPreferences | None = None


class PoseFrame(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)

    type: Literal['pose']
    pose: Pose


class V2Hand(Hand):
    """Optional palm-relative motion, ordered from thumb to pinky."""

    curl: tuple[Unit, Unit, Unit, Unit, Unit] | None = None
    spread: tuple[Signed, Signed, Signed, Signed, Signed] | None = None
    palmWidth: Annotated[float, Field(ge=.34, le=1)] | None = None


class V2Pose(Pose):
    hands: list[V2Hand] = Field(max_length=2)
    gazeX: Signed | None = None
    gazeY: Signed | None = None
    mouthWide: Unit | None = None
    lipPress: Unit | None = None


class V2PoseFrame(PoseFrame):
    pose: V2Pose


def _status(active):
    return {'type': 'tracking_status', 'active': active}


def _authorized(websocket):
    if not desktop(websocket):
        return False
    scheme = 'https' if websocket.url.scheme == 'wss' else 'http'
    origin = websocket.headers.get('origin')
    return origin is None or origin == f'{scheme}://{websocket.url.netloc}'


class FacecastTrackingRelay:
    def __init__(self):
        self.sender = None
        self.generation = 0
        self.latest = None
        self.outputs: set[asyncio.Event] = set()

    def _changed(self):
        for wake in self.outputs:
            wake.set()

    async def serve_sender(self, socket, frame_type: type[PoseFrame]):
        if self.sender is not None:
            await socket.accept()
            await socket.close(code=1008, reason='Another Facecast window is already sharing tracking.')
            return
        self.sender = socket
        self.generation += 1
        self._changed()
        interval_start = next_pose_at = time.monotonic()
        received = 0
        try:
            await socket.accept()
            status = _status(True)
            if frame_type is V2PoseFrame:
                status.update(gaze=True, mouth=True, handDetail=True, palmWidth=True)
            await socket.send_json(status)
            while True:
                message = await socket.receive()
                if message['type'] == 'websocket.disconnect':
                    return
                raw = message.get('text')
                if raw is None:
                    await socket.close(code=1003, reason='Facecast tracking uses JSON pose frames.')
                    return
                if len(raw) > MAX_FRAME_BYTES or len(raw.encode('utf-8')) > MAX_FRAME_BYTES:
                    await socket.close(code=1009, reason='The Facecast pose frame is too large.')
                    return
                moment = time.monotonic()
                if moment - interval_start >= 1:
                    received, interval_start = 0, moment
                received += 1
                if received > MAX_INPUT_RATE:
                    await socket.close(code=1008, reason='Facecast tracking updates arrived too quickly.')
                    return
                if moment < next_pose_at:
                    continue
                try:
                    pose = frame_type.model_validate_json(raw)
                except ValidationError:
                    await socket.close(code=1008, reason='The Facecast pose frame is invalid.')
                    return
                self.latest = pose.model_dump(mode='json', exclude_none=True)
                next_pose_at = moment + POSE_INTERVAL
                self._changed()
        finally:
            self.sender = self.latest = None
            self._changed()

    async def _send_updates(self, socket, wake):
        previous_generation = previous_active = sent_pose = None
        while True:
            await wake.wait()
            wake.clear()
            active, generation, pose = self.sender is not None, self.generation, self.latest
            async with asyncio.timeout(3):
                if active and previous_active and generation != previous_generation:
                    # The old sender could have disconnected and its replacement
                    # joined before a slower output consumed the notification.
                    await socket.send_json(_status(False))
                    previous_active = False
                if active != previous_active:
                    await socket.send_json(_status(active))
                if pose is not None and pose is not sent_pose:
                    await socket.send_json(pose)
                previous_active, previous_generation, sent_pose = active, generation, pose

    async def serve_output(self, socket):
        if len(self.outputs) >= MAX_OUTPUTS:
            await socket.close(code=1013)
            return
        wake = asyncio.Event()
        wake.set()
        self.outputs.add(wake)
        tasks = []
        try:
            await socket.accept()
            reader = asyncio.create_task(socket.receive())
            writer = asyncio.create_task(self._send_updates(socket, wake))
            tasks = [reader, writer]
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            if reader in done and reader.result()['type'] != 'websocket.disconnect':
                await socket.close(code=1008, reason='Facecast outputs only receive tracking.')
            if writer in done:
                writer.result()
        except TimeoutError:
            with suppress(TimeoutError):
                await asyncio.wait_for(socket.close(code=1013, reason='Facecast output could not keep up.'), timeout=1)
        finally:
            self.outputs.discard(wake)
            for task in tasks:
                task.cancel()
            # Disconnect and ASGI cancellation can arrive in the same event-loop
            # turn. Join the cancelled reader and writer under either shutdown.
            with anyio.CancelScope(shield=True):
                await asyncio.gather(*tasks, return_exceptions=True)


@router.websocket('/ws/facecast/tracking')
@router.websocket('/ws/facecast/v2/tracking')
async def tracking_stream(socket: WebSocket):
    role = socket.query_params.get('role')
    if not _authorized(socket) or role not in ('sender', 'output'):
        await socket.close(code=1008)
        return
    is_v2 = socket.url.path.endswith('/v2/tracking')
    relay = socket.app.state.facecast_v2_tracking if is_v2 else socket.app.state.facecast_tracking
    try:
        if role == 'sender':
            await relay.serve_sender(socket, V2PoseFrame if is_v2 else PoseFrame)
        else:
            await relay.serve_output(socket)
    except (WebSocketDisconnect, RuntimeError):
        pass

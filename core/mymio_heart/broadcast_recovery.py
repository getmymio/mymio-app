"""Watch the OBS encoder and keep scene switches scoped to one armed session."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from time import monotonic
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field

from .obs_production import Holding, Program
from .observability import observe
from .production_readiness import workstation
from .stream_intelligence import Strict


router = APIRouter(prefix='/api/production/recovery', tags=['Broadcast recovery'])


class Watch(Strict):
    collection: str = Field(min_length=1, max_length=256)
    scene: str = Field(min_length=1, max_length=256)
    delay: int = Field(default=8, ge=4, le=30)
    automatic: bool = False


class Move(Strict):
    action: Literal['hold', 'restore']
    program: str = Field(min_length=1, max_length=256)


@dataclass
class Recovery:
    socket: object
    options: Watch
    had_output: bool
    since: float | None = None
    stable: float | None = None
    attempted: bool = False


class BroadcastRecovery:
    def __init__(self, state):
        self.state = state
        self.options: Recovery | None = None
        self.task = None
        self.lock = asyncio.Lock()
        self.phase = 'idle'
        self.signal = 'unknown'
        self.message = 'Choose the OBS scene you want viewers to see during an interruption.'

    @property
    def production(self):
        return self.state.obs_production

    def update(self, phase, message):
        if (phase, message) == (self.phase, self.message):
            return
        self.phase, self.message = phase, message
        observe(self.state.store, category='stream', event='broadcast_recovery_'+phase, message=message,
                level='warning' if phase in ('unstable', 'lost', 'error') else 'info')

    async def output(self, socket):
        async with asyncio.timeout(4):
            value = await self.state.obs._request(socket, 'GetStreamStatus', {}, 'OBS could not confirm the encoder status.')
        if value.get('outputReconnecting') is True:
            return 'reconnecting'
        if value.get('outputActive') is True and value.get('outputReconnecting') is False:
            return 'sending'
        return 'offline' if value.get('outputActive') is False else 'unknown'

    async def snapshot(self):
        try:
            async with asyncio.timeout(5):
                obs = await self.production.snapshot()
        except (HTTPException, TimeoutError):
            obs = {'connected': False, 'collection': None, 'program': None, 'scenes': [], 'holding': None, 'return_scene': None}
        return {**{key: obs[key] for key in ('connected', 'collection', 'scenes', 'program', 'holding', 'return_scene')},
                'armed': self.options is not None, 'phase': self.phase, 'signal': self.signal, 'message': self.message}

    async def preview(self, scene, collection):
        async with asyncio.timeout(8):
            socket = self.state.obs._connected_socket()
            obs = await self.production.snapshot()
            if obs['collection'] != collection or scene not in obs['scenes']:
                raise HTTPException(409, 'Refresh the OBS scene list before previewing.')
            image = await self.state.obs.scene_image(socket, scene)
        return {'image': image, 'scene': scene}

    async def arm(self, value):
        async with self.lock:
            socket = self.state.obs._connected_socket()
            obs = await self.production.snapshot()
            if obs['collection'] != value.collection or value.scene not in obs['scenes']:
                raise HTTPException(409, 'The selected scene changed in OBS. Check the scene list and try again.')
            status = await self.output(socket)
            if status == 'unknown':
                raise HTTPException(409, 'OBS did not confirm whether it is streaming. Try again when the encoder is ready.')
            if obs['holding'] != value.scene:
                await self.production.save_holding(Holding(collection=value.collection, scene=value.scene))
            self.signal = status
            self.options = Recovery(socket,value,status in ('sending','reconnecting'))
            self.update('watching','Monitoring the OBS encoder.' if self.options.had_output else 'Armed for the next broadcast from this OBS session.')
            if self.task is None or self.task.done():
                self.task = asyncio.create_task(self.watch(), name='mymio-broadcast-recovery')
        return await self.snapshot()

    async def disarm(self):
        async with self.lock:
            self.options = None
            self.update('idle', 'Automatic recovery is disarmed. You can still switch to the holding scene manually.')
        return await self.snapshot()

    async def close(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task,return_exceptions=True)

    async def check(self):
        async with self.lock:
            current = self.options
            if current is None:
                return False
            now = monotonic()
            try:
                socket = self.state.obs._connected_socket()
                if socket is not current.socket:
                    raise HTTPException(409,'The OBS session changed. Review recovery and arm it again.')
                self.signal = await self.output(socket)
            except (HTTPException, TimeoutError):
                self.signal = 'unknown'
                self.options = None
                self.update('lost','The OBS control connection was lost. Reconnect before arming recovery again.')
                return False
            if self.signal == 'sending':
                current.had_output = True
                if current.since is not None:
                    current.stable = now if current.stable is None else current.stable
                    if now-current.stable >= 4 and self.phase != 'recovered':
                        self.update('recovered','OBS is sending again. Check the destination status, then return to your show when ready.')
                return True
            if self.signal == 'offline' and current.had_output:
                self.options = None
                self.update('idle','The OBS output ended. Recovery is disarmed for this broadcast.')
                return False
            if self.signal != 'reconnecting':
                return True
            current.had_output = True
            if current.since is None or self.phase == 'recovered':
                current.since = now
                self.update('unstable','OBS is reconnecting. Check the destination status and the holding scene.')
            current.stable = None
            if current.options.automatic and not current.attempted and now-current.since >= current.options.delay:
                current.attempted = True
                try:
                    obs = await self.production.snapshot()
                    if obs['program'] != current.options.scene:
                        await self.production.hold(Program(program=obs['program']), expected_collection=current.options.collection,
                                                   expected_holding=current.options.scene, expected_socket=current.socket)
                    self.update('holding','OBS switched to the holding scene. Viewers will see it when the output reaches the destination.')
                except (HTTPException, ValueError, TimeoutError):
                    self.update('error','OBS did not confirm the holding scene. Check its program before switching manually.')
            return True

    async def watch(self):
        while await self.check():
            await asyncio.sleep(2)

    async def move(self, value):
        async with self.lock:
            if value.action == 'restore':
                await self.production.restore(Program(program=value.program))
                current = self.options
                if current:
                    current.since = current.stable = None
                    current.attempted = False
                self.update('watching' if current else 'idle', 'Returned to the previous OBS program scene.')
            else:
                await self.production.hold(Program(program=value.program))
                if self.options:
                    self.options.attempted = True
                self.update('holding','The holding scene is now the OBS program.')
        return await self.snapshot()


@router.get('')
async def status(request: Request):
    return await workstation(request).broadcast_recovery.snapshot()


@router.get('/preview')
async def preview(request: Request, scene: str, collection: str):
    try:
        return await workstation(request).broadcast_recovery.preview(scene, collection)
    except TimeoutError:
        raise HTTPException(504, 'OBS did not send a preview in time. Check OBS and try again.') from None


@router.post('/arm')
async def arm(value: Watch, request: Request):
    try:
        return await workstation(request, True).broadcast_recovery.arm(value)
    except TimeoutError:
        raise HTTPException(504, 'OBS did not reply in time. Check OBS before arming.') from None


@router.post('/disarm')
async def disarm(request: Request):
    return await workstation(request, True).broadcast_recovery.disarm()


@router.post('/program')
async def program(value: Move, request: Request):
    return await workstation(request, True).broadcast_recovery.move(value)

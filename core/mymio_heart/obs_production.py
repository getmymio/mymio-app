"""Private OBS preview and explicit production actions for a local operator."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import StringConstraints

from .launchpad_network import desktop
from .stream_intelligence import Strict, commit

OBS_STATE = 'OBS did not confirm the current scenes. Refresh OBS and check the program before trying again.'
MediaName = Annotated[str, StringConstraints(min_length=1, max_length=256)]


async def _prevent_caching(response: Response):
    response.headers['Cache-Control'] = 'private, no-store'


router = APIRouter(prefix='/api/obs-production', tags=['OBS production'], dependencies=[Depends(_prevent_caching)])


class Preview(Strict):
    scene: MediaName


class Program(Strict):
    program: MediaName


class Take(Program, Preview):
    pass


class Holding(Strict):
    collection: MediaName
    scene: MediaName | None


class MediaCue(Program):
    source: MediaName
    next_scene: MediaName


@dataclass
class HoldingReturn:
    socket: object
    collection: str
    holding: str
    previous: str


@dataclass
class Playback:
    socket: object
    program: str
    source: str
    next_scene: str
    uuid: str | None
    item_id: int
    started: asyncio.Event = field(default_factory=asyncio.Event)
    ended: asyncio.Event = field(default_factory=asyncio.Event)


class ObsProduction:
    def __init__(self, state):
        self.state = state
        self.return_scene: HoldingReturn | None = None
        self.playback: Playback | None = None
        self.media_message = ''
        self.worker: asyncio.Task | None = None

    @property
    def obs(self):
        return self.state.obs

    def _holding(self, collection):
        return self.state.store.data.get('obs_production_holding', {}).get(collection)

    async def _scenes(self, socket):
        result = await self.obs._request(socket, 'GetSceneList', {}, OBS_STATE)
        rows = result.get('scenes')
        program, preview = result.get('currentProgramSceneName'), result.get('currentPreviewSceneName')
        if not isinstance(rows, list) or not isinstance(program, str):
            raise HTTPException(502, OBS_STATE)
        scenes = [row['sceneName'] for row in rows[:200] if isinstance(row, dict) and isinstance(row.get('sceneName'), str)]
        return program, preview if isinstance(preview, str) and preview else None, scenes

    async def _studio_mode(self, socket):
        mode = await self.obs._request(socket, 'GetStudioModeEnabled', {}, OBS_STATE)
        if not isinstance(mode.get('studioModeEnabled'), bool):
            raise HTTPException(502, OBS_STATE)
        return mode['studioModeEnabled']

    async def _collection(self, socket):
        result = await self.obs._request(socket, 'GetSceneCollectionList', {}, OBS_STATE)
        collection = result.get('currentSceneCollectionName')
        if not isinstance(collection, str) or not collection:
            raise HTTPException(502, OBS_STATE)
        return collection

    async def snapshot(self):
        current = self.playback
        snapshot = {
            'connected': self.obs.status == 'connected' and self.obs.socket is not None,
            'studio_mode': False, 'program': None, 'preview': None, 'scenes': [], 'collection': None,
            'holding': None, 'return_scene': None, 'media_message': self.media_message,
            'automation': {'source': current.source, 'next_scene': current.next_scene} if current else None,
        }
        if not snapshot['connected']:
            return snapshot
        socket = self.obs._connected_socket()
        studio_mode, (program, preview, scenes), collection = await asyncio.gather(
            self._studio_mode(socket), self._scenes(socket), self._collection(socket))
        holding = self._holding(collection)
        returning = self.return_scene
        snapshot.update(studio_mode=studio_mode, program=program, preview=preview if studio_mode else None,
                        scenes=scenes, collection=collection, holding=holding,
                        return_scene=returning.previous if returning and returning.socket is socket
                        and returning.collection == collection and returning.holding == program else None)
        return snapshot

    async def frames(self):
        socket = self.obs._connected_socket()
        program, preview, _ = await self._scenes(socket)
        epoch = self.obs.scene_revision
        names = dict.fromkeys([program, preview] if preview else [program])
        pictures = await asyncio.gather(*(self.obs.scene_image(socket, name) for name in names), return_exceptions=True)
        if self.obs.scene_revision != epoch or self.obs._connected_socket() is not socket:
            raise HTTPException(409, 'The program scene changed during these previews. Refresh the frames.')
        images = {name: picture if isinstance(picture, str) else None for name, picture in zip(names, pictures)}
        return {'program': {'name': program, 'image': images[program]},
                'preview': {'name': preview, 'image': images[preview]} if preview else None}

    def _ensure_expected(self, current, expected):
        if current != expected:
            raise HTTPException(409, 'The live scene changed in OBS. Check what is on air before trying again.')

    def _known_scene(self, scene, scenes):
        if scene not in scenes:
            raise HTTPException(409, 'That OBS scene is unavailable. Choose another scene from this collection.')

    async def enable_studio_mode(self):
        socket = self.obs._connected_socket()
        async with self.obs._action_lock:
            if not await self._studio_mode(socket):
                await self.obs._request(socket, 'SetStudioModeEnabled', {'studioModeEnabled': True},
                                        'OBS could not enable Studio Mode. Use the Studio Mode button in OBS.')

    async def prepare(self, scene):
        socket = self.obs._connected_socket()
        async with self.obs._action_lock:
            if not await self._studio_mode(socket):
                raise HTTPException(409, 'Enable Studio Mode in OBS first.')
            _, _, scenes = await self._scenes(socket)
            self._known_scene(scene, scenes)
            await self.obs._request(socket, 'SetCurrentPreviewScene', {'sceneName': scene},
                                    'OBS could not put the selected scene in preview.')

    async def take(self, body):
        socket = self.obs._connected_socket()
        async with self.obs._action_lock:
            if not await self._studio_mode(socket):
                raise HTTPException(409, 'Enable Studio Mode in OBS first.')
            program, preview, _ = await self._scenes(socket)
            self._ensure_expected(program, body.program)
            if not preview or body.scene != preview or preview == program:
                raise HTTPException(409, 'The preview changed or is already live. Check both scenes before taking it live.')
            self._finish_media('Auto-switch canceled because you took another scene live.')
            await self.obs._request(socket, 'TriggerStudioModeTransition', {},
                                    'OBS did not take the preview live. Check its program before trying again.')

    async def save_holding(self, body):
        socket = self.obs._connected_socket()
        async with self.obs._action_lock:
            collection = await self._collection(socket)
            if body.collection != collection:
                raise HTTPException(409, 'The OBS scene collection changed. Check the holding-scene setting again.')
            if body.scene is not None:
                self._known_scene(body.scene, (await self._scenes(socket))[2])
            with self.state.store.lock:
                settings = {**self.state.store.data.get('obs_production_holding', {})}
                settings.pop(collection, None)
                if body.scene is not None:
                    settings[collection] = body.scene
                commit(self.state.store, obs_production_holding=dict(list(settings.items())[-30:]))

    async def _switch(self, socket, scene):
        await self.obs._request(socket, 'SetCurrentProgramScene', {'sceneName': scene},
                                'OBS did not confirm the scene switch. Check what is on air.')

    async def hold(self, body, *, expected_collection=None, expected_holding=None, expected_socket=None):
        socket = self.obs._connected_socket()
        async with self.obs._action_lock:
            if expected_socket is not None and socket is not expected_socket:
                raise HTTPException(409, 'The OBS session changed. Review recovery before switching scenes.')
            collection = await self._collection(socket)
            holding = self._holding(collection)
            program, _, scenes = await self._scenes(socket)
            self._ensure_expected(program, body.program)
            if expected_collection is not None and (collection != expected_collection or holding != expected_holding):
                raise HTTPException(409, 'The OBS scene collection or holding scene changed. Review recovery before switching scenes.')
            if holding is None:
                raise HTTPException(409, 'Choose a holding scene first.')
            self._known_scene(holding, scenes)
            if holding == program:
                raise HTTPException(409, 'The holding scene is already live.')
            self._finish_media('Auto-switch canceled while the holding scene is on air.')
            await self._switch(socket, holding)
            self.return_scene = HoldingReturn(socket, collection, holding, program)

    async def restore(self, body):
        socket = self.obs._connected_socket()
        async with self.obs._action_lock:
            saved = self.return_scene
            collection = await self._collection(socket)
            program, _, scenes = await self._scenes(socket)
            self._ensure_expected(program, body.program)
            if (not saved or saved.socket is not socket or saved.collection != collection or saved.holding != program):
                raise HTTPException(409, 'The holding scene is no longer live. Use Preview to choose the next scene.')
            self._known_scene(saved.previous, scenes)
            self._finish_media('Auto-switch canceled because you restored the previous scene.')
            await self._switch(socket, saved.previous)
            self.return_scene = None

    async def play_then(self, body):
        socket = self.obs._connected_socket()
        async with self.obs._action_lock:
            program, _, scenes = await self._scenes(socket)
            self._ensure_expected(program, body.program)
            self._known_scene(body.next_scene, scenes)
            if body.next_scene == program:
                raise HTTPException(422, 'Choose a different scene to follow the clip.')
            settings = await self.obs._request(socket, 'GetInputSettings', {'inputName': body.source},
                                               'OBS could not read this media source.')
            values = settings.get('inputSettings')
            if (settings.get('inputKind') != 'ffmpeg_source' or not isinstance(values, dict)
                    or values.get('is_local_file') is False or values.get('looping') is True):
                raise HTTPException(422, 'Choose a local OBS Media Source with Loop turned off.')
            items = [row for row in await self.obs._scene_items(socket, program) if row.get('sourceName') == body.source]
            if len(items) != 1 or type(items[0].get('sceneItemId')) is not int:
                raise HTTPException(409, 'Add one copy of this Media Source directly to the live scene.')
            identifier = items[0].get('sourceUuid')
            if self.playback is not None:
                raise HTTPException(409, 'Cancel the current auto-switch before playing another clip.')
            run = Playback(socket, program, body.source, body.next_scene, identifier if isinstance(identifier, str) else None,
                           items[0]['sceneItemId'])
            self.playback = run
            self.media_message = ''
            try:
                await self.obs._media(socket, body.source, program, True)
            except BaseException:
                self._finish_media('OBS did not confirm playback. Check the Media Source and live scene.')
                raise
            if self.playback is run:
                self.worker = asyncio.create_task(self._watch_media(run))

    async def _watch_media(self, run):
        try:
            status = await self._media_status(run)
            if status == 'OBS_MEDIA_STATE_PLAYING':
                run.started.set()
            async with asyncio.timeout(10):
                await run.started.wait()
            async with asyncio.timeout(7200):
                await run.ended.wait()
            async with self.obs._action_lock:
                if self.playback is not run or self.obs._connected_socket() is not run.socket:
                    return
                status = await self._media_status(run)
                program, _, scenes = await self._scenes(run.socket)
                item_id, visible = await self.obs._scene_source(run.socket, run.program, run.source)
                if self.playback is not run:
                    return
                if (status != 'OBS_MEDIA_STATE_ENDED' or program != run.program or run.next_scene not in scenes
                        or item_id != run.item_id or not visible):
                    self._finish_media('OBS could not confirm a clean end on the original scene. Auto-switch stopped.')
                    return
                self._finish_media(f'“{run.source}” finished. Switching to “{run.next_scene}”.')
                await self._switch(run.socket, run.next_scene)
                self.media_message = f'“{run.source}” finished and OBS accepted “{run.next_scene}”.'
        except TimeoutError:
            if self.playback is run:
                self._finish_media('OBS did not confirm that the clip played to the end. Auto-switch stopped.')
        except HTTPException:
            if self.playback is run:
                self._finish_media('OBS could not verify the clip or next scene. Auto-switch stopped.')
            elif self.playback is None:
                self.media_message = 'OBS could not confirm the next scene. Check what is on air.'
        finally:
            if self.worker is asyncio.current_task():
                self.worker = None

    async def _media_status(self, run):
        response = await self.obs._request(run.socket, 'GetMediaInputStatus', {'inputName': run.source},
                                           'OBS did not confirm the clip’s playback state.')
        return response.get('mediaState')

    def _finish_media(self, message):
        if self.playback is None:
            return
        self.playback = None
        self.media_message = message
        if self.worker is not None and self.worker is not asyncio.current_task():
            self.worker.cancel()

    async def close(self):
        self.connection_lost()
        if self.worker:
            await asyncio.gather(self.worker, return_exceptions=True)

    def connection_lost(self):
        self.return_scene = None
        self._finish_media('Auto-switch canceled when the OBS connection or scene collection changed.')

    def observe_event(self, socket, event, data):
        if event == 'CurrentProgramSceneChanged':
            scene = data.get('sceneName')
            if self.return_scene and self.return_scene.holding != scene:
                self.return_scene = None
            if self.playback and self.playback.program != scene:
                self._finish_media('Auto-switch canceled because the live scene changed.')
            return
        run = self.playback
        if not run or run.socket is not socket:
            return
        if event in {'SceneItemRemoved', 'SceneItemEnableStateChanged'} and data.get('sceneName') == run.program:
            if data.get('sceneItemId') == run.item_id and (event == 'SceneItemRemoved' or data.get('sceneItemEnabled') is False):
                self._finish_media('Auto-switch canceled because the media was removed or hidden.')
            return
        source = data.get('oldInputName' if event == 'InputNameChanged' else 'inputName')
        identity = data.get('inputUuid')
        if source != run.source or (run.uuid and identity and identity != run.uuid):
            return
        if event == 'MediaInputPlaybackStarted':
            run.started.set()
        elif event == 'MediaInputPlaybackEnded' and run.started.is_set():
            run.ended.set()
        elif (event in {'InputRemoved', 'InputNameChanged', 'InputSettingsChanged'}
              or event == 'MediaInputActionTriggered' and data.get('mediaAction') == 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_STOP'):
            self._finish_media('Auto-switch canceled because the Media Source was changed or stopped.')


def _service(request, write=False):
    if not desktop(request) or write and request.headers.get('x-mymio-obs-production') != '1':
        raise HTTPException(403, 'Open OBS production on the Mymio computer.')
    return request.app.state.obs_production


@router.get('')
async def status(request: Request):
    return await _service(request).snapshot()


@router.get('/frames')
async def frames(request: Request):
    return await _service(request).frames()


@router.get('/media-options')
async def media_options(request: Request):
    service = _service(request)
    socket = service.obs._connected_socket()
    scene = await service.obs._program_scene(socket)
    inputs, items = await asyncio.gather(
        service.obs._request(socket, 'GetInputList', {'inputKind': 'ffmpeg_source'},
                             'OBS could not list its Media Sources.'), service.obs._scene_items(socket, scene))
    names = {row.get('inputName') for row in inputs.get('inputs', []) if isinstance(row, dict)}
    return {'scene': scene, 'media': list(dict.fromkeys(row['sourceName'] for row in items if row.get('sourceName') in names))}


@router.post('/mode')
async def studio_mode(request: Request):
    service = _service(request, True)
    await service.enable_studio_mode()
    return await service.snapshot()


@router.post('/preview')
async def preview(body: Preview, request: Request):
    service = _service(request, True)
    await service.prepare(body.scene)
    return await service.snapshot()


@router.post('/take')
async def take(body: Take, request: Request):
    service = _service(request, True)
    await service.take(body)
    return await service.snapshot()


@router.put('/holding')
async def save_holding(body: Holding, request: Request):
    service = _service(request, True)
    await service.save_holding(body)
    return await service.snapshot()


@router.post('/hold')
async def hold(body: Program, request: Request):
    service = _service(request, True)
    await service.hold(body)
    return await service.snapshot()


@router.post('/restore')
async def restore(body: Program, request: Request):
    service = _service(request, True)
    await service.restore(body)
    return await service.snapshot()


@router.post('/media')
async def play_media(body: MediaCue, request: Request):
    service = _service(request, True)
    await service.play_then(body)
    return await service.snapshot()


@router.post('/media/cancel')
async def cancel_media(request: Request):
    service = _service(request, True)
    service._finish_media('Auto-switch canceled. The current scene and clip are unchanged.')
    return await service.snapshot()

"""Manual, trim-aware media cues for an OBS show."""
from __future__ import annotations

import asyncio
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path
from time import monotonic
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import APIRouter, File, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse
from pydantic import Field, StringConstraints

from .broadcast_playlist import available_videos, local_obs, managed_video, program, request as obs_request
from .observability import observe
from .production_readiness import workstation
from .request_receipts import owned_thread
from .stream_intelligence import Strict, commit
from .studio_video import import_source

router = APIRouter(prefix='/api/production/media-playlist', tags=['On-air media playlist'])
KEY = 'production_media_playlists'
ImageId = Annotated[str, StringConstraints(pattern=r'^[a-f0-9]{32}$')]
Kind = Literal['recording', 'export', 'vertical', 'image']
MAX_MS = 14_400_000


class Item(Strict):
    id: ImageId
    kind: Kind
    in_ms: int = Field(0, ge=0, le=MAX_MS)
    out_ms: int | None = Field(None, ge=300, le=MAX_MS)
    cue: Literal['auto', 'manual'] = 'auto'
    still_ms: int = Field(5000, ge=500, le=120_000)


class Playlist(Strict):
    name: str = Field(min_length=1, max_length=100)
    collection: str = Field(min_length=1, max_length=256)
    scene: str = Field(min_length=1, max_length=256)
    volume: int = Field(100, ge=0, le=100)
    passes: int = Field(1, ge=1, le=20)
    finish: Literal['return', 'clear', 'hold'] = 'return'
    clips: list[Item] = Field(min_length=1, max_length=30)


class Start(Strict):
    identifier: ImageId
    expected_program: str = Field(min_length=1, max_length=256)
    index: int = Field(0, ge=0, le=29)


def image_path(store, identifier):
    root = store.root / 'production-slides'
    path = root / f'{identifier}.png'
    if path.is_symlink() or not path.is_file() or not path.resolve().is_relative_to(root.resolve()):
        raise HTTPException(404, 'A playlist image is unavailable. Add it again.')
    return path.resolve()


def save_slide(store, upload):
    from PIL import Image, ImageOps, UnidentifiedImageError

    upload.seek(0, 2)
    if not 0 < upload.tell() <= 10 * 1024 * 1024:
        raise HTTPException(413, 'Choose a PNG, JPEG or WebP under 10 MB.')
    upload.seek(0)
    root = store.root / 'production-slides'
    root.mkdir(parents=True, exist_ok=True)
    identifier = uuid4().hex
    path = root / f'{identifier}.png'
    try:
        with Image.open(upload) as opened:
            if opened.format not in {'PNG', 'JPEG', 'WEBP'} or opened.width * opened.height > 16_000_000 or getattr(opened, 'n_frames', 1) > 1:
                raise HTTPException(422, 'Use a still PNG, JPEG or WebP up to 16 megapixels. For an animation, add a video.')
            slide = ImageOps.exif_transpose(opened).convert('RGBA')
            slide.thumbnail((3840, 2160), Image.Resampling.LANCZOS)
            with path.open('xb') as output:
                slide.save(output, format='PNG')
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError) as error:
        path.unlink(missing_ok=True)
        raise HTTPException(422, 'Mymio could not read or save this image. Check the file and available disk space.') from error
    return identifier


def resolve_assets(store, clips):
    rows = []
    slides = store.data.get('production_media_slides', {})
    for clip in clips:
        if clip.kind == 'image':
            rows.append({'path': image_path(store, clip.id), 'title': slides.get(clip.id, 'Image slide'),
                         'still': True, 'start': 0, 'end': clip.still_ms, 'cue': clip.cue})
            continue
        video = managed_video(store, clip.model_dump())
        duration = round(video['duration'] * 1000)
        end = clip.out_ms if clip.out_ms is not None else duration
        if end > duration or end - clip.in_ms < 300:
            raise HTTPException(422, f'Check the trim for {video["title"]}. Leave at least 0.3 seconds inside the clip.')
        rows.append({**video, 'still': False, 'start': clip.in_ms, 'end': end, 'cue': clip.cue})
    return rows


@dataclass
class Layer:
    name: str
    still: bool
    identifier: str | None = None
    item: int | None = None

    def selector(self):
        return {'inputUuid': self.identifier} if self.identifier else {'inputName': self.name}


@dataclass
class Playback:
    socket: object
    collection: str
    previous: str
    target: str
    identifier: str
    clips: int
    stop: bool = False
    skip: bool = False
    paused: bool = False
    phase: str = 'Preparing first clip'
    title: str = ''
    index: int = 0
    elapsed: int = 0
    length: int = 0
    pass_number: int = 1
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    visible: bool = False


class Stopped(Exception):
    pass


class ProductionMedia:
    def __init__(self, state):
        self.state = state
        self.active: Playback | None = None
        self.worker: asyncio.Task | None = None
        self.message = ''

    @property
    def obs(self):
        return self.state.obs

    @property
    def store(self):
        return self.state.store

    @property
    def lists(self):
        return self.store.data.get(KEY, {})

    def status(self):
        run = self.active
        keys = ('identifier', 'target', 'index', 'clips', 'title', 'phase', 'paused', 'elapsed', 'length', 'pass_number')
        return {'playlists': [{'id': key, **saved} for key, saved in self.lists.items()],
                'active': {key: getattr(run, key) for key in keys} if run else None, 'message': self.message}

    async def current_scope(self, run, *, allow_stopped=False):
        if run.stop and not allow_stopped:
            raise Stopped()
        if self.obs._connected_socket() is not run.socket or await self.state.obs_production._collection(run.socket) != run.collection:
            raise HTTPException(409, 'OBS changed its connection or collection. The playlist stopped.')
        current = await program(self.obs, run.socket)
        if current != (run.target if run.visible else run.previous):
            raise HTTPException(409, 'The program scene changed. The playlist stopped and left your new scene on screen.')

    async def start(self, value):
        saved = self.lists.get(value.identifier)
        if saved is None:
            raise HTTPException(404, 'Save this playlist first.')
        if not local_obs(self.obs):
            raise HTTPException(409, 'Connect to OBS on this computer to use local media files.')
        playlist = Playlist.model_validate(saved)
        assets = await asyncio.to_thread(resolve_assets, self.store, playlist.clips)
        if value.index >= len(assets):
            raise HTTPException(422, 'Choose a clip from the playlist.')
        async with self.obs.commands:
            if self.active:
                raise HTTPException(409, 'Stop the current playlist before playing another.')
            socket = self.obs._connected_socket()
            collection = await self.state.obs_production._collection(socket)
            current, _, scenes = await self.state.obs_production._scenes(socket)
            if collection != playlist.collection or current != value.expected_program or playlist.scene not in scenes:
                raise HTTPException(409, 'OBS changed. Refresh the program and check the playlist scene.')
            run = Playback(socket, collection, current, playlist.scene, value.identifier, len(assets), index=value.index)
            self.active = run
            self.message = ''
            self.worker = asyncio.create_task(self.play(run, playlist, assets), name='mymio-media-playlist')
            observe(self.store, category='streamer', event='production_media_started', message='Preparing a media playlist.',
                    details={'playlist': run.identifier, 'clip': run.index + 1})
        return self.status()

    async def rpc(self, run, command, payload=None):
        return await obs_request(self.obs, run.socket, command, payload)

    async def media_action(self, run, layer, action):
        return await self.rpc(run, 'TriggerMediaInputAction', {**layer.selector(),
                              'mediaAction': f'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_{action}'})

    async def enabled(self, run, layer, enabled):
        await self.rpc(run, 'SetSceneItemEnabled', {'sceneName': run.target, 'sceneItemId': layer.item, 'sceneItemEnabled': enabled})

    async def prepare(self, run, layer, asset, volume):
        async with self.obs.commands:
            await self.current_scope(run)
            config = {'file': str(asset['path'])} if layer.still else {'local_file': str(asset['path']),
                      'is_local_file': True, 'restart_on_activate': False, 'close_when_inactive': False,
                      'looping': False, 'clear_on_media_end': False}
            frame = await self.rpc(run, 'GetVideoSettings')
            width, height = frame.get('baseWidth'), frame.get('baseHeight')
            if any(type(value) is not int or value <= 0 for value in (width, height)):
                raise HTTPException(502, 'OBS did not confirm the canvas size.')
            created = await self.rpc(run, 'CreateInput', {'sceneName': run.target, 'inputName': layer.name,
                'inputKind': 'image_source' if layer.still else 'ffmpeg_source', 'sceneItemEnabled': False, 'inputSettings': config})
            layer.item, layer.identifier = created.get('sceneItemId'), created.get('inputUuid')
            if type(layer.item) is not int:
                raise HTTPException(502, 'OBS did not confirm the new playlist layer.')
            await self.rpc(run, 'SetSceneItemTransform', {'sceneName': run.target, 'sceneItemId': layer.item,
                'sceneItemTransform': {'boundsType': 'OBS_BOUNDS_SCALE_INNER', 'boundsWidth': width,
                                       'boundsHeight': height, 'boundsAlignment': 0}})
            if layer.still:
                return
            await self.rpc(run, 'SetInputMute', {**layer.selector(), 'inputMuted': True})
            await self.rpc(run, 'SetInputVolume', {**layer.selector(), 'inputVolumeMul': volume / 100})
            # OBS starts decoding this hidden media source with restart_on_activate disabled.
        deadline = monotonic() + 8
        while monotonic() < deadline:
            await self.current_scope(run)
            status = await self.rpc(run, 'GetMediaInputStatus', layer.selector())
            if status.get('mediaState') in ('OBS_MEDIA_STATE_PLAYING', 'OBS_MEDIA_STATE_PAUSED') and type(status.get('mediaCursor')) is int:
                async with self.obs.commands:
                    await self.current_scope(run)
                    await self.media_action(run, layer, 'PAUSE')
                    await self.rpc(run, 'SetMediaInputCursor', {**layer.selector(), 'mediaCursor': asset['start']})
                await asyncio.sleep(.1)
                check = await self.rpc(run, 'GetMediaInputStatus', layer.selector())
                cursor = check.get('mediaCursor')
                if type(cursor) is int and abs(cursor - asset['start']) <= 300:
                    return
            if status.get('mediaState') == 'OBS_MEDIA_STATE_ERROR':
                break
            await asyncio.sleep(.15)
        raise HTTPException(409, 'OBS could not prepare this clip at the selected trim point. Preview it or try another trim.')

    async def remove(self, run, layer):
        if (layer.item is not None or layer.identifier) and self.obs._connected_socket() is run.socket:
            if await self.state.obs_production._collection(run.socket) == run.collection:
                await self.rpc(run, 'RemoveInput', layer.selector())
            layer.item, layer.identifier = None, None

    async def play_item(self, run, layer, asset):
        last = monotonic()
        deadline = last + 12
        actual_paused = False
        while not run.skip:
            await self.current_scope(run)
            now = monotonic()
            if layer.still and not actual_paused:
                run.elapsed += round((now - last) * 1000)
            if run.paused != actual_paused:
                if not layer.still:
                    await self.media_action(run, layer, 'PAUSE' if run.paused else 'PLAY')
                actual_paused = run.paused
                run.phase = 'Paused' if actual_paused else 'Playing'
            if not layer.still and not actual_paused:
                status = await self.rpc(run, 'GetMediaInputStatus', layer.selector())
                media, cursor = status.get('mediaState'), status.get('mediaCursor')
                if media in ('OBS_MEDIA_STATE_ERROR', 'OBS_MEDIA_STATE_STOPPED'):
                    raise HTTPException(409, 'OBS stopped decoding the active clip. Check the media file before trying again.')
                if media == 'OBS_MEDIA_STATE_ENDED':
                    run.elapsed = run.length
                elif type(cursor) is int:
                    elapsed = max(0, cursor - asset['start'])
                    if elapsed > run.elapsed:
                        deadline = now + 12
                    run.elapsed = elapsed
                if now > deadline:
                    raise HTTPException(409, 'The active clip stopped advancing. Check the media file in OBS.')
            elif actual_paused:
                deadline = now + 12
            last = now
            if run.elapsed >= run.length:
                if not layer.still and run.length + asset['start'] < round(asset['duration'] * 1000):
                    await self.media_action(run, layer, 'PAUSE')
                return
            remaining = run.length - run.elapsed
            await self.wait(run, min(.3, max(.05, remaining / 2000)))
        if not layer.still:
            await self.media_action(run, layer, 'PAUSE')

    async def wait(self, run, delay):
        with suppress(TimeoutError):
            await asyncio.wait_for(run.changed.wait(), delay)
        run.changed.clear()

    async def hold(self, run, phase):
        run.phase = phase
        run.skip = False
        while not run.skip:
            await self.current_scope(run)
            await self.wait(run, .5)

    async def play(self, run, playlist, assets):
        last = pending = None
        message = 'Playlist finished.'
        try:
            for attempt in range(playlist.passes):
                run.pass_number = attempt + 1
                start = run.index if attempt == 0 else 0
                for index, asset in enumerate(assets[start:], start=start):
                    await self.current_scope(run)
                    run.index, run.title = index, asset['title']
                    run.elapsed, run.length = 0, asset['end'] - asset['start']
                    run.phase, run.skip = 'Preparing clip', False
                    pending = Layer('Mymio Cue ' + uuid4().hex[:14], asset['still'])
                    await self.prepare(run, pending, asset, playlist.volume)
                    if last is not None and asset['cue'] == 'manual':
                        await self.hold(run, 'Next clip ready')
                    run.phase, run.skip = 'Starting clip', False
                    async with self.obs.commands:
                        await self.current_scope(run)
                        await self.enabled(run, pending, True)
                        if not run.visible:
                            if run.target != run.previous:
                                await self.rpc(run, 'SetCurrentProgramScene', {'sceneName': run.target})
                            run.visible = True
                        if last is not None:
                            await self.remove(run, last)
                        last, pending = pending, None
                        if not last.still:
                            await self.rpc(run, 'SetInputMute', {**last.selector(), 'inputMuted': False})
                            if not run.paused:
                                await self.media_action(run, last, 'PLAY')
                    run.phase = 'Playing'
                    await self.play_item(run, last, asset)
            if playlist.finish == 'hold':
                await self.hold(run, 'Last frame held')
        except Stopped:
            message = 'Playlist stopped.'
        except (HTTPException, OSError, RuntimeError) as error:
            message = error.detail if isinstance(error, HTTPException) else 'The playlist stopped. Check OBS and the media files.'
        finally:
            async with self.obs.commands:
                if run.visible and run.target != run.previous and playlist.finish in {'return', 'hold'}:
                    with suppress(HTTPException):
                        await self.current_scope(run, allow_stopped=True)
                        await self.rpc(run, 'SetCurrentProgramScene', {'sceneName': run.previous})
                for layer in (pending, last):
                    if layer:
                        try:
                            await self.remove(run, layer)
                        except (HTTPException, OSError, RuntimeError):
                            message += ' Check OBS for a remaining Mymio Cue source.'
            self.active = None
            self.worker = None
            self.message = message
            observe(self.store, category='streamer', event='production_media_finished', message=message,
                    details={'playlist': run.identifier, 'clip': run.index + 1})

    def control(self, action):
        run = self.active
        if run is None:
            raise HTTPException(409, 'No playlist is active.')
        if action in ('pause', 'resume') and run.phase not in ('Playing', 'Paused'):
            raise HTTPException(409, 'Playback must be running to pause or resume it.')
        if action == 'next' and run.phase not in ('Playing', 'Paused', 'Next clip ready', 'Last frame held'):
            raise HTTPException(409, 'Wait for OBS to prepare this clip.')
        if action == 'stop':
            run.stop = True
            run.phase = 'Stopping'
        elif action == 'next':
            run.skip, run.paused = True, False
        else:
            run.paused = action == 'pause'
        run.changed.set()
        return self.status()

    async def close(self):
        if self.active and self.worker:
            worker = self.worker
            self.control('stop')
            await asyncio.gather(worker, return_exceptions=True)


@router.get('')
async def status(request: Request, response: Response):
    response.headers['Cache-Control'] = 'private, no-store'
    return workstation(request).production_media.status()


@router.get('/assets')
async def assets(request: Request):
    state = workstation(request)
    videos = await asyncio.to_thread(available_videos, state.store)
    return videos + [{'id': key, 'kind': 'image', 'title': title, 'duration': None}
                     for key, title in state.store.data.get('production_media_slides', {}).items()]


@router.post('/assets')
async def upload(request: Request, file: UploadFile = File(...)):
    state = workstation(request, True)
    name = (file.filename or '').replace('\\', '/').split('/')[-1]
    try:
        if not name or len(name) > 250 or any(ord(char) < 32 for char in name):
            raise HTTPException(422, 'Choose a media file with a readable name.')
        if Path(name).suffix.lower() in ('.png', '.jpg', '.jpeg', '.webp'):
            identifier = await owned_thread(save_slide, state.store, file.file)
            with state.store.lock:
                try:
                    commit(state.store, production_media_slides={**state.store.data.get('production_media_slides', {}), identifier: name})
                except OSError:
                    image_path(state.store, identifier).unlink(missing_ok=True)
                    raise HTTPException(507, 'Could not save the slide. Check available disk space.') from None
            return {'id': identifier, 'kind': 'image', 'title': name, 'duration': None}
        data = await owned_thread(import_source, state.store, file.file, name)
        return {'id': data['id'], 'kind': 'recording', 'title': name, 'duration': data['duration']}
    finally:
        await file.close()


@router.get('/preview/{kind}/{identifier}')
async def preview(kind: Kind, identifier: ImageId, request: Request):
    state = workstation(request)
    if kind == 'image':
        path, mime = image_path(state.store, identifier), 'image/png'
    else:
        source = managed_video(state.store, {'id': identifier, 'kind': kind})
        path = source['path']
        mime = {'.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska'}.get(Path(source['title']).suffix.lower(), 'video/mp4')
    return FileResponse(path, media_type=mime, headers={'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'})


@router.post('/lists')
@router.put('/lists/{identifier}')
async def save(value: Playlist, request: Request, identifier: ImageId | None = None):
    service = workstation(request, True).production_media
    if identifier is not None and identifier not in service.lists:
        raise HTTPException(404, 'This playlist was removed. Save a new copy.')
    identifier = identifier or uuid4().hex
    await asyncio.to_thread(resolve_assets, service.store, value.clips)
    name = value.name.strip()
    if not name or any(ord(char) < 32 for char in name):
        raise HTTPException(422, 'Enter a readable playlist name.')
    with service.store.lock:
        if identifier not in service.lists and len(service.lists) >= 30:
            raise HTTPException(409, 'Remove an unused playlist before adding another.')
        commit(service.store, **{KEY: {**service.lists, identifier: {**value.model_dump(), 'name': name}}})
    return {'id': identifier, **service.status()}


@router.delete('/lists/{identifier}')
async def remove(identifier: ImageId, request: Request):
    service = workstation(request, True).production_media
    if service.active and service.active.identifier == identifier:
        raise HTTPException(409, 'Stop this playlist before removing it.')
    with service.store.lock:
        commit(service.store, **{KEY: {key: value for key, value in service.lists.items() if key != identifier}})
    return service.status()


@router.post('/play')
async def play(value: Start, request: Request):
    return await workstation(request, True).production_media.start(value)


@router.post('/control/{action}')
async def control(action: Literal['pause', 'resume', 'next', 'stop'], request: Request):
    return workstation(request, True).production_media.control(action)

"""Queue clips from the OBS buffer, review privately, then explicitly play on air."""
from __future__ import annotations

import asyncio
import math
from pathlib import Path
from threading import Event
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import Field, StringConstraints

from .launchpad_network import desktop
from .request_receipts import owned_thread
from .studio_obs import open_replay
from .studio_video import get_source
from .stream_intelligence import Strict
from .voice_import_source import ImportCancelled, ffmpeg_tool, run_process


router = APIRouter(prefix='/api/production/replay', tags=['Production replay'])
MAX_QUEUE = 8
MAX_OVERLAY_LOOP_SECONDS = 180
MANUAL_SWITCH = 'Scene changed. Automatic return was cancelled.'
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)]


class Play(Strict):
    id: str = Field(pattern=r'^[a-f0-9]{32}$')
    scene: Name
    expected_program: Name
    return_to_program: bool = True


class ReplayRange(Strict):
    id: str = Field(pattern=r'^[a-f0-9]{32}$')
    start_ms: int = Field(ge=0, le=600_000)
    end_ms: int = Field(gt=0, le=600_000)


class OverlayPlay(ReplayRange):
    expected_program: Name
    position: Literal['top_left','top_right','bottom_left','bottom_right'] = 'bottom_right'
    size: Literal[25,35,45] = 35
    speed: Literal[50,75,100,125,150] = 100
    loop: bool = False
    volume: int = Field(default=0, ge=0, le=100)


class OverlayControl(Strict):
    action: Literal['pause','play','restart','seek','volume']
    value: int = Field(default=0, ge=0, le=120_000)


def encode_selection(source, target, start_ms, end_ms, cancel):
    partial = target.with_name(f'.{target.stem}-{uuid4().hex}.mp4')
    try:
        run_process([ffmpeg_tool('ffmpeg'), '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
            '-ss', str(start_ms / 1000), '-threads', '2', '-protocol_whitelist', 'file,pipe', '-i', str(source),
            '-t', str((end_ms - start_ms) / 1000), '-map', '0:v:0', '-map', '0:a:0?',
            '-vf', "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-threads', '2',
            '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', str(partial)],
            timeout=130, cancel=cancel)
        partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)


class ReplayDesk:
    def __init__(self, state):
        self.state = state
        self.queue = []
        self.active = None
        self.capture = None
        self.monitor = None
        self.notice = None
        self.lock = asyncio.Lock()
        self.preparation = None
        self.preparing = None
        self.prepared = {}
        self.stop_prepare = Event()

    def snapshot(self):
        obs = self.state.obs
        active = {key:self.active[key] for key in ('id', 'scene', 'previous')} if self.active else None
        if active and self.active.get('overlay'):
            active.update({key:self.active[key] for key in ('overlay','duration_ms','cursor_ms','paused','volume','loop')})
        return {'queue':self.queue, 'active':active, 'capturing':self.capture is not None and not self.capture.done(),
                'message':self.notice, 'program':obs.scene, 'scenes':list(obs.scenes), 'connected':obs.status == 'connected',
                'preparing':self.preparing, 'prepared':{key:{k:v for k,v in row.items() if k!='path'} for key,row in self.prepared.items()}}

    async def queue_capture(self):
        async with self.lock:
            if self.capture and not self.capture.done():
                raise HTTPException(409, 'OBS is already saving a replay.')
            if len(self.queue) >= MAX_QUEUE:
                raise HTTPException(409, 'Remove a replay from this queue to capture another one.')
            self.notice = 'Saving the OBS replay…'
            self.capture = asyncio.create_task(self._capture(), name='mymio-production-replay-capture')
            return self.snapshot()

    async def _capture(self):
        try:
            row = await open_replay(self.state, save=True)
            self.queue = [*self.queue, {'id':row['id'], 'name':row['name'], 'duration':row['duration'],
                                      'preview':row['media_url']}]
            self.notice = 'Replay saved. Preview it before taking it on air.'
        except HTTPException as error:
            self.notice = str(error.detail)
        except (OSError, RuntimeError, KeyError):
            self.notice = 'The replay could not be saved. Check the replay buffer and free disk space.'

    async def _program(self, obs, socket):
        result = await obs._request(socket, 'GetCurrentProgramScene', {}, 'OBS did not report the current scene.')
        return result.get('currentProgramSceneName')

    def _replay_file(self, identifier):
        folder, _ = get_source(self.state.store, identifier)
        path = folder / 'source.media'
        if not path.resolve().is_relative_to((Path(self.state.store.root) / 'studio-video' / 'sources').resolve()):
            raise HTTPException(404, 'That replay file is unavailable.')
        return path

    def _selection(self, body):
        row = next((row for row in self.queue if row['id'] == body.id), None)
        if not row:
            raise HTTPException(404, 'That replay has left the queue.')
        if (not math.isfinite(row['duration']) or body.end_ms > round(row['duration'] * 1000) + 50
                or not 500 <= body.end_ms - body.start_ms <= 120_000):
            raise HTTPException(422, 'Choose a replay range from half a second to two minutes, within the clip.')
        return row

    async def prepare_selection(self, body):
        async with self.lock:
            self._selection(body)
            if self.preparing:
                raise HTTPException(409, 'A replay selection is already being prepared.')
            if self.active and self.active['id'] == body.id:
                raise HTTPException(409, 'Dismiss this replay before preparing a new selection.')
            source = self._replay_file(body.id)
            target = source.parent / 'replay-pip.mp4'
            self.preparing = body.id
            self.notice = 'Preparing the private replay selection…'
            self.stop_prepare.clear()
            self.preparation = asyncio.create_task(self._prepare_selection(body, source, target), name='mymio-pip-prepare')
            return self.snapshot()

    async def _prepare_selection(self, body, source, target):
        try:
            await owned_thread(encode_selection, source, target, body.start_ms, body.end_ms, self.stop_prepare)
            self.prepared[body.id] = {'start_ms':body.start_ms,'end_ms':body.end_ms,'path':target,
                'preview':f'/api/production/replay/overlay/preview/{body.id}?v={uuid4().hex}'}
            self.notice = 'Selection ready. Preview it privately, then take it live when ready.'
        except ImportCancelled:
            return
        except (OSError, RuntimeError, ValueError):
            self.notice = 'The replay selection could not be prepared. Check FFmpeg, available storage, or try a shorter range.'
        finally:
            self.preparing = None

    async def play_overlay(self, body):
        async with self.lock:
            self._selection(body)
            selection = self.prepared.get(body.id)
            if (self.preparing == body.id or not selection or selection['start_ms'] != body.start_ms
                    or selection['end_ms'] != body.end_ms or not selection['path'].is_file()):
                raise HTTPException(409, 'Prepare and preview this clip selection first.')
            if self.active:
                raise HTTPException(409, 'Finish the current replay before playing another.')
            obs = self.state.obs
            async with obs.commands:
                socket = obs._connected_socket()
                live = await self._program(obs, socket)
                if not live or live != body.expected_program:
                    raise HTTPException(409, 'The OBS program scene changed. Check the current scene before airing the replay.')
                canvas = await obs._request(socket,'GetVideoSettings',{},'OBS could not report the canvas size.')
                width, height = canvas.get('baseWidth'), canvas.get('baseHeight')
                if type(width) is not int or type(height) is not int or min(width,height)<1:
                    raise HTTPException(409,'OBS did not report the canvas size.')
                source = 'Mymio Replay PIP ' + uuid4().hex[:10]
                current = {'id':body.id,'scene':live,'previous':live,'source':source,'socket':socket,
                    'interrupted':False,'overlay':True,'duration_ms':body.end_ms-body.start_ms,
                    'cursor_ms':0,'paused':False,'loop':body.loop,'volume':body.volume}
                try:
                    result = await obs._request(socket,'CreateInput',{'sceneName':live,'inputName':source,
                        'inputKind':'ffmpeg_source','sceneItemEnabled':False,'inputSettings':{
                        'local_file':str(selection['path']),'is_local_file':True,'looping':body.loop,
                        'speed_percent':body.speed,'restart_on_activate':True,'close_when_inactive':True,
                        'clear_on_media_end':True}},'OBS could not prepare the replay overlay.')
                    item = result.get('sceneItemId')
                    if type(item) is not int:
                        raise HTTPException(502,'OBS did not identify the replay layer.')
                    box_width, box_height = width * body.size / 100, height * body.size / 100
                    x = width - box_width - width * .04 if body.position.endswith('right') else width * .04
                    y = height - box_height - height * .04 if body.position.startswith('bottom') else height * .04
                    await obs._request(socket,'SetSceneItemTransform',{'sceneName':live,'sceneItemId':item,
                        'sceneItemTransform':{'positionX':x,'positionY':y,'alignment':5,'boundsAlignment':0,
                            'boundsType':'OBS_BOUNDS_SCALE_INNER','boundsWidth':box_width,'boundsHeight':box_height}},
                        'OBS could not position the replay overlay.')
                    await self._overlay_volume(obs, socket, source, body.volume)
                    self.active = current
                    if await self._program(obs, socket) != live or current['interrupted']:
                        raise HTTPException(409, 'The program scene changed while preparing the replay. Check the scene again.')
                    await obs._request(socket,'SetSceneItemEnabled',{'sceneName':live,'sceneItemId':item,
                        'sceneItemEnabled':True},'OBS could not put the replay overlay on screen.')
                except (HTTPException, asyncio.CancelledError):
                    self.active = None
                    await self._remove(obs, socket, source)
                    raise
                self.notice = 'Picture-in-picture replay is on screen.'
                playback_seconds = (body.end_ms-body.start_ms) / (10*body.speed)
                self.monitor = asyncio.create_task(self._watch(current, playback_seconds, True), name='mymio-pip-replay')
                return self.snapshot()

    async def _overlay_volume(self, obs, socket, source, volume):
        if volume:
            await obs._request(socket,'SetInputVolume',{'inputName':source,'inputVolumeMul':volume/100},
                               'OBS could not adjust replay volume.')
        await obs._request(socket,'SetInputMute',{'inputName':source,'inputMuted':volume==0},'OBS could not update replay mute.')

    async def control_overlay(self, body):
        async with self.lock:
            current = self.active
            if not current or not current.get('overlay') or current['interrupted']:
                raise HTTPException(409,'There is no replay overlay on the current program scene.')
            obs = self.state.obs
            async with obs.commands:
                socket = obs._connected_socket()
                if socket is not current['socket'] or await self._program(obs,socket) != current['scene']:
                    raise HTTPException(409,'The current OBS scene changed.')
                source = current['source']
                if body.action == 'volume':
                    if body.value > 100:
                        raise HTTPException(422,'Choose replay volume from zero to 100 percent.')
                    await self._overlay_volume(obs,socket,source,body.value)
                    current['volume'] = body.value
                elif body.action == 'seek':
                    if body.value >= current['duration_ms']:
                        raise HTTPException(422,'Choose a time within this replay selection.')
                    await obs._request(socket,'SetMediaInputCursor',{'inputName':source,'mediaCursor':body.value},
                                       'OBS could not move the replay cursor.')
                    current['cursor_ms'] = body.value
                else:
                    await obs._request(socket,'TriggerMediaInputAction',{'inputName':source,
                        'mediaAction':'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_'+body.action.upper()},'OBS could not update replay playback.')
                    current['paused'] = body.action == 'pause'
            return self.snapshot()

    async def play(self, body):
        async with self.lock:
            if self.active:
                raise HTTPException(409, 'Finish the current replay before playing another.')
            replay = next((row for row in self.queue if row['id'] == body.id), None)
            if not replay:
                raise HTTPException(404, 'That replay has left the queue.')
            folder, _ = get_source(self.state.store, body.id)
            source_media = folder / 'source.media'
            if not source_media.resolve().is_relative_to((Path(self.state.store.root) / 'studio-video' / 'sources').resolve()):
                raise HTTPException(404, 'That replay file is unavailable.')
            obs = self.state.obs
            async with obs.commands:
                socket = obs._connected_socket()
                live = await self._program(obs, socket)
                if not live or live != body.expected_program or body.scene == live or body.scene not in obs.scenes:
                    raise HTTPException(409, 'Choose a separate replay scene and confirm the current program scene again.')
                source = 'Mymio Replay ' + uuid4().hex[:10]
                result = await obs._request(socket, 'CreateInput', {
                    'sceneName':body.scene, 'inputName':source, 'inputKind':'ffmpeg_source', 'sceneItemEnabled':True,
                    'inputSettings':{'is_local_file':True, 'local_file':str(source_media), 'looping':False,
                                     'restart_on_activate':True, 'close_when_inactive':True},
                }, 'OBS could not create the replay media source.')
                current = {'id':body.id,'scene':body.scene,'previous':live,'source':source,'socket':socket,
                           'interrupted':False}
                try:
                    # Match the replay to the canvas without stretching it. This also works
                    # for a replay that has different dimensions from the current stream.
                    canvas = await obs._request(socket, 'GetVideoSettings', {}, 'OBS could not report canvas size.')
                    width, height, item = canvas.get('baseWidth'), canvas.get('baseHeight'), result.get('sceneItemId')
                    if type(width) is int and type(height) is int and type(item) is int:
                        await obs._request(socket, 'SetSceneItemTransform', {'sceneName':body.scene, 'sceneItemId':item,
                            'sceneItemTransform':{'boundsType':'OBS_BOUNDS_SCALE_INNER','boundsWidth':width,'boundsHeight':height}},
                            'OBS could not fit the replay to the canvas.')
                    if await self._program(obs, socket) != live:
                        raise HTTPException(409, 'The program scene changed while preparing the clip. Review it and try again.')
                    # Register before sending the take so OBS events can arrive before its response.
                    self.active = current
                    await obs._request(socket, 'SetCurrentProgramScene', {'sceneName':body.scene},
                                       'OBS could not take the replay scene live.')
                except HTTPException:
                    # Resolve uncertain acknowledgements without overwriting a newer scene.
                    try:
                        if self.active is current:
                            await self._recover_failed_take(obs, current)
                        else:
                            await self._remove(obs, socket, source)
                    finally:
                        self.active = None
                    raise
                self.notice = MANUAL_SWITCH if current['interrupted'] else 'Replay is on screen.'
                self.monitor = asyncio.create_task(self._watch(current, replay['duration'], body.return_to_program),
                                                   name='mymio-production-replay-end')
                return self.snapshot()

    def observe_event(self, socket, event, data):
        active = self.active
        if not active or socket is not active['socket']:
            return
        scene = data.get('sceneName')
        if (event == 'CurrentProgramSceneChanged' and isinstance(scene, str) and scene != active['scene']
                or event == 'CurrentSceneCollectionChanging'):
            active['interrupted'] = True
            self.notice = MANUAL_SWITCH

    async def _remove(self, obs, socket, name):
        try:
            await obs._request(socket, 'RemoveInput', {'inputName':name}, 'Remove the finished replay source in OBS.')
        except HTTPException:
            return False
        return True

    async def _recover_failed_take(self, obs, current):
        socket = current['socket']
        try:
            if await self._program(obs, socket) == current['scene'] and not current['interrupted']:
                await obs._request(socket, 'SetCurrentProgramScene', {'sceneName':current['previous']},
                                   'Check which scene is on screen in OBS.')
        except HTTPException:
            self.notice = 'OBS no longer confirms the program scene. Check it before playing another replay.'
            return
        await self._remove(obs, socket, current['source'])

    async def _watch(self, current, duration, auto_return):
        obs = self.state.obs
        socket = current['socket']
        try:
            timeout = MAX_OVERLAY_LOOP_SECONDS if current.get('loop') else max(15,min(float(duration or 30)+18,650))
            async with asyncio.timeout(timeout):
                playing = False
                while self.active is current:
                    await asyncio.sleep(.7)
                    if self.active is not current:
                        return
                    if await self._program(obs, socket) != current['scene']:
                        await self.finish(MANUAL_SWITCH, restore=False, expected=current)
                        return
                    media = await obs._request(socket, 'GetMediaInputStatus', {'inputName':current['source']},
                                               'OBS could not check the replay.')
                    phase = media.get('mediaState')
                    if current.get('overlay'):
                        cursor = media.get('mediaCursor')
                        if type(cursor) in (int,float):
                            current['cursor_ms'] = max(0, min(current['duration_ms']-1,int(cursor)))
                        current['paused'] = phase == 'OBS_MEDIA_STATE_PAUSED'
                        if current['interrupted']:
                            await self.finish('Scene changed. The replay overlay was dismissed.', restore=False, expected=current)
                            return
                    playing |= phase == 'OBS_MEDIA_STATE_PLAYING'
                    ended = phase == 'OBS_MEDIA_STATE_ENDED' or playing and phase == 'OBS_MEDIA_STATE_STOPPED'
                    if ended or phase == 'OBS_MEDIA_STATE_ERROR':
                        if current['interrupted']:
                            await self.finish(MANUAL_SWITCH, restore=False, expected=current)
                        elif auto_return or phase == 'OBS_MEDIA_STATE_ERROR':
                            await self.finish('Replay finished.' if ended else 'Replay could not play in OBS.', expected=current)
                        elif self.active is current:
                            self.notice = 'Replay finished. Choose Return to program.'
                        return
        except TimeoutError:
            message = 'Replay loop reached its three-minute limit.' if current.get('loop') else 'Replay timed out. Check the recording before replaying it.'
            await self.finish(message, restore=auto_return, expected=current)
        except HTTPException:
            if self.active is current:
                self.notice = 'OBS stopped reporting the replay. Check the program scene in OBS.'

    async def finish(self, notice='Returned to the previous scene.', *, restore=True, expected=None):
        async with self.lock:
            active = self.active
            if not active or expected is not None and active is not expected:
                return self.snapshot()
            obs = self.state.obs
            async with obs.commands:
                socket = obs._connected_socket()
                if socket is not active['socket']:
                    self.active = None
                    self.notice = 'OBS reconnected. Check the replay source and program scene there.'
                    return self.snapshot()
                if restore and not active.get('overlay'):
                    program = await self._program(obs, socket)
                    if expected is not None and (active['interrupted'] or program != active['scene']):
                        notice = MANUAL_SWITCH
                    elif program == active['scene']:
                        await obs._request(socket, 'SetCurrentProgramScene', {'sceneName':active['previous']},
                                           'OBS could not restore the previous scene.')
                removed = await self._remove(obs, socket, active['source'])
                self.active = None
                self.notice = notice if removed else notice + ' Remove the temporary replay source in OBS.'
            return self.snapshot()

    async def close(self):
        if self.preparation and not self.preparation.done():
            self.stop_prepare.set()
            await asyncio.gather(self.preparation, return_exceptions=True)
        if self.active and self.active.get('overlay'):
            try:
                await self.finish('Replay overlay dismissed.', restore=False)
            except HTTPException:
                pass
        work = [task for task in (self.capture, self.monitor) if task and not task.done()]
        for task in work:
            task.cancel()
        await asyncio.gather(*work, return_exceptions=True)
        retained=self.active['id'] if self.active else None
        for identifier, selection in self.prepared.items():
            if identifier != retained:
                try:
                    selection['path'].unlink(missing_ok=True)
                except OSError:
                    pass  # OBS can still hold the local file during shutdown.


def service(request, change=False):
    if not desktop(request) or change and request.headers.get('x-mymio-production-tools') != '1':
        raise HTTPException(403, 'Open the replay controls on the Mymio computer.')
    return request.app.state.production_replay


@router.get('')
async def replay_desk(request: Request):
    return service(request).snapshot()


@router.post('/capture')
async def capture_on_air_replay(request: Request):
    return await service(request, True).queue_capture()


@router.post('/play')
async def play_on_air_replay(body: Play, request: Request):
    return await service(request, True).play(body)


@router.post('/return')
async def return_from_replay(request: Request):
    desk = service(request, True)
    if desk.active and desk.active.get('overlay'):
        return await desk.finish('Replay overlay dismissed.', restore=False)
    return await desk.finish()


@router.post('/overlay/prepare')
async def prepare_overlay(body: ReplayRange, request: Request):
    return await service(request,True).prepare_selection(body)


@router.get('/overlay/preview/{identifier}')
async def replay_overlay_preview(identifier: str, request: Request):
    selection = service(request).prepared.get(identifier)
    if not selection or not selection['path'].is_file():
        raise HTTPException(404, 'This replay selection is unavailable.')
    return FileResponse(selection['path'],media_type='video/mp4',headers={'Cache-Control':'no-store'})


@router.post('/overlay/take')
async def take_overlay(body: OverlayPlay, request: Request):
    return await service(request,True).play_overlay(body)


@router.post('/overlay/control')
async def overlay_options(body: OverlayControl, request: Request):
    return await service(request,True).control_overlay(body)


@router.delete('/queue/{identifier}')
async def remove_queued_replay(identifier: str, request: Request):
    desk = service(request, True)
    async with desk.lock:
        if desk.active and desk.active['id'] == identifier:
            raise HTTPException(409, 'Return to program before removing this replay.')
        if desk.preparing == identifier:
            raise HTTPException(409, 'Wait until the selection is ready before removing the replay.')
        prepared = desk.prepared.pop(identifier,None)
        if prepared:
            try:
                prepared['path'].unlink(missing_ok=True)
            except OSError:
                pass
        desk.queue = [row for row in desk.queue if row['id'] != identifier]
        return desk.snapshot()

"""A local playlist played by an OBS Media Source."""
from __future__ import annotations

import asyncio
from contextlib import suppress
from pathlib import Path
import re
import shutil

from fastapi import HTTPException

from .request_receipts import owned_thread
from .storage import new_id
from .voice_import_source import MediaToolError, ffmpeg_tool, run_process

MUSIC_SOURCE = 'Mymio · Music queue'
FORMATS = {'.wav':'audio/wav', '.mp3':'audio/mpeg', '.m4a':'audio/mp4', '.flac':'audio/flac', '.ogg':'audio/ogg'}
MAX_FILE = 64*1024**2
MAX_QUEUE = 384*1024**2
NAME = re.compile(r'^[a-f0-9]{32}$')


def probe_audio(path):
    text = run_process([ffmpeg_tool('ffmpeg'), '-hide_banner', '-nostdin', '-protocol_whitelist', 'file,pipe',
                        '-format_whitelist', 'wav,mp3,mov,flac,ogg', '-i', path, '-map','0:a:0','-t','0','-f','null','-'],
                       timeout=20, capture_stderr=True, accept_codes=(0,1))
    timing = re.search(r'^\s*Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)', text, re.M)
    if not timing or not re.search(r'^\s*Stream #0:\d+.*?: Audio:', text.split('Stream mapping:')[0], re.M):
        raise ValueError('Choose a file with a readable audio track.')
    seconds = int(timing[1])*3600+int(timing[2])*60+float(timing[3])
    if not 0 < seconds <= 1800:
        raise ValueError('Choose a track up to 30 minutes long.')
    return seconds


class OnAirMusic:
    def __init__(self, tools):
        self.tools = tools
        self.root = tools.state.store.root / 'on-air-music'
        self.active = None
        self.last_track = None
        self.phase = 'stopped'
        self.error = None
        self.socket = None
        self.placements = {}
        self.epoch = 0
        self.task = None
        self.upload = asyncio.Lock()

    @property
    def obs(self):
        return self.tools.state.obs

    def rows(self):
        return self.tools.saved.get('tracks', [])

    def find(self, identifier):
        row = next((item for item in self.rows() if item['id']==identifier),None)
        if row is None:
            raise HTTPException(404,'This track is no longer in the queue.')
        return row

    def path(self, row):
        if not NAME.fullmatch(row['id']) or row['extension'] not in FORMATS:
            raise HTTPException(404,'This track is unavailable.')
        return self.root / (row['id']+row['extension'])

    def snapshot(self):
        connected = self.obs.status == 'connected'
        active = self.active if connected and self.obs.socket is self.socket else None
        return {'tracks':self.rows(),'source':MUSIC_SOURCE,'connected':connected,'scene':self.obs.scene if connected else None,
                'active':active,'phase':self.phase if active else 'stopped','last_track':self.last_track,'error':self.error,
                'auto_next':self.tools.saved.get('auto_next',True)}

    def output(self):
        placement = self.placements.get(self.obs.scene)
        if (not self.active or self.phase not in ('playing','paused') or self.obs.status!='connected'
                or self.obs.socket is not self.socket or not placement or not placement[1]
                or self.tools.state.obs_audio_mixer.privacy_active):
            return None
        return next(({'title':row['title'],'phase':self.phase} for row in self.rows() if row['id']==self.active),None)

    async def add(self, file):
        name = str(file.filename or '').replace('\\','/').split('/')[-1]
        suffix = Path(name).suffix.lower()
        if suffix not in FORMATS:
            raise HTTPException(422,'Choose WAV, MP3, M4A, FLAC or Ogg audio.')
        async with self.upload:
            entries = self.rows()
            if len(entries) >= 40:
                raise HTTPException(409,'Remove a track before adding more music.')
            self.root.mkdir(parents=True, exist_ok=True)
            limit = min(MAX_FILE, MAX_QUEUE - sum(row['bytes'] for row in entries), shutil.disk_usage(self.root).free-128*1024**2)
            if limit < 4096:
                raise HTTPException(507,'Free some space or remove music from the queue.')
            identifier = new_id()
            target = self.root / (identifier+suffix)
            try:
                received = 0
                with target.open('xb') as output:
                    while block := await file.read(256*1024):
                        received += len(block)
                        if received > limit:
                            raise HTTPException(413,'Choose an audio file under 64 MB or free space in the music queue.')
                        output.write(block)
                seconds = await owned_thread(probe_audio,target)
                title = ' '.join(''.join(char if char.isprintable() else ' ' for char in Path(name).stem).split())[:100] or 'Untitled track'
                row = {'id':identifier,'title':title,'seconds':seconds,'extension':suffix,'bytes':received}
                self.tools.save(tracks=[*self.rows(),row])
                return self.snapshot()
            except (MediaToolError, ValueError, TimeoutError) as failure:
                target.unlink(missing_ok=True)
                explanation = str(failure) if isinstance(failure, ValueError) else 'Mymio could not read the audio. Check the installed media tools or export it again.'
                raise HTTPException(422,explanation) from None
            except BaseException:
                target.unlink(missing_ok=True)
                raise

    async def rpc(self, socket, method, args, problem='OBS could not control the music source.'):
        return await self.obs._request(socket,method,args,problem)

    async def managed(self, socket):
        response = await self.rpc(socket,'GetInputList',{})
        if not any(row.get('inputName')==MUSIC_SOURCE for row in response.get('inputs',[]) if isinstance(row,dict)):
            return False
        result = await self.rpc(socket,'GetInputSettings',{'inputName':MUSIC_SOURCE})
        settings = result.get('inputSettings') or {}
        try:
            path = Path(settings.get('local_file','')).resolve()
            safe = path.parent==self.root.resolve() and NAME.fullmatch(path.stem) and path.suffix.lower() in FORMATS
        except (OSError, RuntimeError, TypeError, ValueError):
            safe = False
        if result.get('inputKind')!='ffmpeg_source' or settings.get('is_local_file') is not True or not safe:
            raise HTTPException(409,'An unrelated OBS input is using the Mymio music name. Rename that input in OBS.')
        return True

    async def attach(self):
        if not self.rows():
            raise HTTPException(409,'Add a local track before creating the music source.')
        async with self.obs._action_lock:
            socket = self.obs._connected_socket()
            scene = await self.obs._program_scene(socket)
            if not await self.managed(socket):
                await self.rpc(socket,'CreateInput',{'sceneName':scene,'inputName':MUSIC_SOURCE,'inputKind':'ffmpeg_source',
                               'sceneItemEnabled':False,'inputSettings':self.settings(self.rows()[0])})
            elif not any(row.get('sourceName')==MUSIC_SOURCE for row in await self.obs._scene_items(socket,scene)):
                await self.rpc(socket,'CreateSceneItem',{'sceneName':scene,'sourceName':MUSIC_SOURCE,'sceneItemEnabled':False})
            self.placements[scene] = await self.obs._scene_source(socket,scene,MUSIC_SOURCE)
        return self.snapshot()

    def settings(self, row):
        return {'is_local_file':True,'local_file':str(self.path(row).resolve()),'looping':False,
                'restart_on_activate':False,'close_when_inactive':False}

    async def ducking(self, reduction):
        mixer = self.tools.state.obs_audio_mixer
        async with self.obs.commands:
            socket = self.obs._connected_socket()
            if not await self.managed(socket):
                raise HTTPException(409,'Add the music source to OBS before setting ducking.')
            collection = await mixer._collection(socket)
            if mixer.duck:
                raise HTTPException(409,'Wait for the current alert to finish before changing ducking.')
            existing = mixer._settings(collection).get('duck', {})
            if reduction is not None and existing.get('source') not in (None,'',MUSIC_SOURCE):
                raise HTTPException(409,'The audio mixer already lowers another source. Change the source in the audio mixer first.')
            if reduction is not None or existing.get('source')==MUSIC_SOURCE:
                mixer._save(collection,duck={'source':MUSIC_SOURCE if reduction is not None else None,'db':reduction or 12.})
        return self.snapshot()

    def next_track(self):
        rows = self.rows()
        anchor = self.active or self.last_track
        index = next((index for index,row in enumerate(rows) if row['id']==anchor),-1)+1
        return rows[index] if index < len(rows) else None

    async def action(self, action, identifier=None, expected=None):
        async with self.obs._action_lock:
            if expected is not None and (expected != self.epoch or self.phase!='playing'):
                return self.snapshot()
            socket = self.obs._connected_socket()
            if not await self.managed(socket):
                raise HTTPException(409,'Add the music source to the current OBS scene.')
            if expected is not None:
                state = await self.rpc(socket,'GetMediaInputStatus',{'inputName':MUSIC_SOURCE})
                if self.socket is not socket or state.get('mediaState')!='OBS_MEDIA_STATE_ENDED':
                    return self.snapshot()
            self.error = None
            self.epoch += 1
            if action in ('play','next'):
                row = self.find(identifier) if identifier else self.next_track()
                if not row:
                    if action == 'play':
                        raise HTTPException(409,'Choose a track to play.')
                    if expected is None:
                        raise HTTPException(409,'The last track is already selected. Choose a track from the queue.')
                    self.active = None
                    self.phase = 'stopped'
                    return self.snapshot()
                path = self.path(row)
                if not path.is_file() or path.is_symlink() or not path.resolve().is_relative_to(self.root.resolve()):
                    raise HTTPException(404,'This audio file is missing. Import it again.')
                scene = await self.obs._program_scene(socket)
                item, visible = await self.obs._scene_source(socket,scene,MUSIC_SOURCE)
                if self.tools.state.obs_audio_mixer.privacy_active:
                    raise HTTPException(409,'Turn off Privacy Shield before playing music.')
                self.active = None
                self.phase = 'stopped'
                try:
                    await self.rpc(socket,'SetInputSettings',{'inputName':MUSIC_SOURCE,'inputSettings':self.settings(row),'overlay':True})
                    if not visible:
                        await self.obs._set_visible(socket,scene,item,True)
                    await self.trigger(socket,'RESTART')
                except BaseException:
                    if not visible:
                        with suppress(HTTPException,OSError,RuntimeError):
                            await self.obs._set_visible(socket,scene,item,False)
                    raise
                self.active = self.last_track = row['id']
                self.socket = socket
                self.placements[scene] = (item,True)
                self.phase = 'playing'
            else:
                if self.active is None or self.socket is not socket:
                    raise HTTPException(409,'Play a track before using this control.')
                if action == 'resume' and self.tools.state.obs_audio_mixer.privacy_active:
                    raise HTTPException(409,'Turn off Privacy Shield before resuming music.')
                await self.trigger(socket,{'pause':'PAUSE','resume':'PLAY','stop':'STOP'}[action])
                self.phase = {'pause':'paused','resume':'playing','stop':'stopped'}[action]
                if action == 'stop':
                    self.active = None
            return self.snapshot()

    async def trigger(self, socket, action):
        await self.rpc(socket,'TriggerMediaInputAction',{'inputName':MUSIC_SOURCE,
                       'mediaAction':f'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_{action}'})

    async def remove(self, identifier):
        # Take the same action lock as Play, so a pending play cannot race deletion.
        async with self.obs._action_lock:
            if identifier == self.active and self.obs.socket is self.socket:
                raise HTTPException(409,'Stop or change the current track before removing it.')
            row = self.find(identifier)
            self.tools.save(tracks=[item for item in self.rows() if item['id']!=identifier])
            self.path(row).unlink(missing_ok=True)
        return self.snapshot()

    def observe(self, socket, event, data):
        if event == 'CurrentSceneCollectionChanging':
            self.placements.clear()
            self.active = None
            self.phase = 'stopped'
            self.epoch += 1
            return
        if event in ('SceneItemRemoved','SceneItemEnableStateChanged'):
            scene = data.get('sceneName')
            placement = self.placements.get(scene)
            if placement and placement[0]==data.get('sceneItemId'):
                if event=='SceneItemRemoved':
                    self.placements.pop(scene,None)
                elif isinstance(data.get('sceneItemEnabled'),bool):
                    self.placements[scene] = (placement[0],data['sceneItemEnabled'])
            return
        if self.socket is not socket or data.get('oldInputName',data.get('inputName'))!=MUSIC_SOURCE:
            return
        if event in ('InputRemoved','InputNameChanged'):
            self.placements.clear()
            self.active = None
            self.phase = 'stopped'
            self.epoch += 1
            return
        if event=='MediaInputActionTriggered' and self.active:
            observed = data.get('mediaAction')
            if observed == 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_STOP':
                self.active = None
                self.phase = 'stopped'
                self.epoch += 1
            elif observed == 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PAUSE':
                self.phase = 'paused'
            elif observed in ('OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY','OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART'):
                self.phase = 'playing'
            return
        if (event != 'MediaInputPlaybackEnded'
                or self.phase!='playing' or self.task and not self.task.done()):
            return
        epoch = self.epoch

        async def next_or_stop():
            try:
                await asyncio.sleep(.18)
                if epoch != self.epoch:
                    return
                if self.tools.saved.get('auto_next',True):
                    await self.action('next',expected=epoch)
                else:
                    async with self.obs._action_lock:
                        if epoch==self.epoch and self.socket is socket:
                            status = await self.rpc(socket,'GetMediaInputStatus',{'inputName':MUSIC_SOURCE})
                            if status.get('mediaState')=='OBS_MEDIA_STATE_ENDED':
                                self.active = None
                                self.phase = 'stopped'
            except (HTTPException,OSError,RuntimeError) as failure:
                if epoch in (self.epoch,self.epoch-1):
                    self.active = None
                    self.phase = 'stopped'
                    self.error = str(failure.detail) if isinstance(failure,HTTPException) else 'OBS could not continue the queue.'

        self.task = asyncio.create_task(next_or_stop(),name='mymio-music-next')

    async def close(self):
        if self.task and not self.task.done():
            self.task.cancel()
            await asyncio.gather(self.task,return_exceptions=True)

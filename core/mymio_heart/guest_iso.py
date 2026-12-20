"""Opt-in browser capture and OBS alignment for separate guest recordings."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import json
from math import isfinite
from pathlib import Path
import re
import shutil
from tempfile import TemporaryDirectory
from threading import Event
import time
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import Field, StrictBool

from .launchpad_network import desktop
from .observability import observe
from .stream_intelligence import Strict, commit


router = APIRouter(prefix='/iso', tags=['Separate guest recordings'])
PROGRAM_KEY = 'guest_iso_program_sources'
TRACK_KEY = 'guest_room_recordings'
MIN_STORAGE = 64 * 1024 ** 2
MAX_TAKES = 64
MAX_BYTES = 2 * 1024 ** 3
MAX_ALIGNED_TRACKS = 12
ASSEMBLY_KEY = 'guest_iso_studio_assemblies'
CaptureState = Literal['off', 'checking', 'ready', 'recording', 'saved', 'uploading', 'uploaded', 'needs_attention']
Mode = Literal['audio', 'video']


class Arm(Strict):
    enabled: StrictBool


class Report(Strict):
    state: CaptureState
    mode: Mode | None = None
    take: str | None = Field(default=None, pattern=r'^[0-9a-f]{32}$')
    local_bytes: int = Field(default=0, ge=0, le=MAX_BYTES)
    sent_bytes: int = Field(default=0, ge=0, le=MAX_BYTES)
    free_mb: int | None = Field(default=None, ge=0, le=4_000_000)
    note: Literal['denied', 'storage', 'unsupported', 'device', 'connection', 'server', 'ended'] | None = None


class Begin(Strict):
    take: str = Field(pattern=r'^[0-9a-f]{32}$')
    mode: Mode
    age_ms: float = Field(default=0., ge=0, le=30000, allow_inf_nan=False)
    roundtrip_ms: float = Field(default=0., ge=0, le=15000, allow_inf_nan=False)


@dataclass
class Take:
    slot: str
    mode: Mode
    start: float
    episode: str
    show_id: str | None
    key: str | None = None
    seconds: float | None = None
    accuracy: float | None = None
    received: bool = False


class GuestISO:
    def __init__(self, service):
        self.service = service
        self.episode: str | None = None
        self.reports: dict[str, Report] = {}
        self.takes: dict[str, Take] = {}
        self.starting: set[str] = set()
        self.assemblies = {}

    @property
    def store(self):
        return self.service.state.store

    def reset(self):
        self.episode = None
        self.reports.clear()
        self.takes.clear()
        self.starting.clear()

    def free_space(self):
        try:
            return shutil.disk_usage(self.store.root).free
        except OSError:
            return 0

    def snapshot(self):
        return {'armed': bool(self.episode), 'guests': {slot: report.model_dump()
                                                          for slot, report in self.reports.items()}}

    def guest_state(self, room):
        return {'slot': room.id, 'armed': bool(self.episode),
                'desired': bool(self.episode and room.stage and room.connected)}

    def arm(self, enabled):
        if enabled and not self.service.active():
            raise HTTPException(409, 'Open Guest Room before arming separate recordings.')
        if enabled and not self.episode:
            if self.free_space() < MIN_STORAGE:
                raise HTTPException(507, 'The host computer needs more storage before recording guests.')
            self.episode = uuid4().hex
        if not enabled:
            self.episode = None
        return self.service.snapshot()

    async def capture_start(self, room, body):
        previous = self.takes.get(body.take)
        if previous:
            self.check_upload(room, body.take)
            if previous.mode != body.mode:
                raise HTTPException(409, 'This take was registered with different capture settings.')
            return
        if not self.guest_state(room)['desired']:
            raise HTTPException(409, 'Wait for the host to bring you on screen and arm separate recording.')
        if body.take in self.starting:
            raise HTTPException(409, 'Mymio is registering this take. Try again in a moment.')
        if len(self.takes) + len(self.starting) >= MAX_TAKES:
            raise HTTPException(409, 'This room has reached its recording limit. Finish saved transfers before opening another room.')
        if self.free_space() < MIN_STORAGE:
            raise HTTPException(507, 'The host computer needs more storage before recording guests.')
        started = time.monotonic()
        travel = min(body.roundtrip_ms / 2000, 2.)
        age = body.age_ms / 1000
        take = Take(room.id, body.mode, time.time() - age - travel, self.episode,
                    self.store.data.get('studio_show_highlights', {}).get('active'))
        self.starting.add(body.take)
        try:
            key, duration = await self.obs_position()
            if self.service.active(room.id) is not room:
                raise HTTPException(409, 'The room was closed before Mymio could register the recording.')
            if duration is not None:
                processing = (time.monotonic() - started) / 2
                take.key = key
                take.seconds = round(max(0., duration - processing - age - travel), 3)
                take.accuracy = round(max(.05, processing + travel), 3)
            elif room.stage_at is not None:
                take.seconds = round(take.start - room.stage_at, 3)
            self.takes[body.take] = take
            self.reports[room.id] = Report(state='recording', take=body.take, mode=body.mode)
        finally:
            self.starting.discard(body.take)

    async def obs_position(self):
        obs = getattr(self.service.state, 'obs', None)
        if obs is None:
            return None, None
        try:
            async with asyncio.timeout(2):
                socket = obs._connected_socket()
                recordings = getattr(obs, 'studio_recordings', None)
                key = recordings.marker_key(socket) if recordings is not None else None
                row = await obs._request(socket, 'GetRecordStatus', {}, 'The OBS recording clock is unavailable.')
                if obs._connected_socket() is not socket or (recordings is not None and key != recordings.marker_key(socket)):
                    return None, None
        except (HTTPException, AttributeError, OSError, TimeoutError):
            return None, None
        duration = row.get('outputDuration')
        if row.get('outputActive') is True and row.get('outputPaused') is False and type(duration) in (int, float) and isfinite(duration) and 0 <= duration <= 86_400_000:
            return key, duration / 1000
        return None, None

    def check_upload(self, room, take_id):
        if take_id is not None:
            take = self.takes.get(take_id)
            if not take or take.slot != room.id:
                raise HTTPException(404, 'This recording is not registered for your guest link.')

    def recording_metadata(self, room, take_id):
        if take_id is None:
            return {}
        self.check_upload(room, take_id)
        take = self.takes[take_id]
        program = program_for_key(self.store, take.key, take.seconds)
        return {'iso_take': take_id, 'iso_slot': take.slot, 'iso_group': take.episode,
                'show_id': take.show_id, 'mode': take.mode, 'capture_started_at': take.start,
                'obs_recording_key': take.key, 'program_source_id': program,
                'offset_seconds': take.seconds, 'offset_uncertainty_seconds': take.accuracy,
                'offset_basis': 'obs' if take.accuracy is not None else 'stage' if take.seconds is not None else None}

    def received(self, room, take_id):
        if take_id is None:
            return
        self.takes[take_id].received = True
        report = self.reports.get(room.id)
        if report and report.take == take_id:
            self.reports[room.id] = report.model_copy(update={'state': 'uploaded', 'sent_bytes': report.local_bytes})

    def already_received(self, room, take_id, size):
        self.check_upload(room, take_id)
        if not self.takes[take_id].received:
            return False
        existing = next((row for row in self.store.data.get(TRACK_KEY, []) if row.get('iso_take') == take_id), None)
        if existing and existing['size'] == size:
            return True
        raise HTTPException(409, 'Mymio already saved this take with a different size.')

    @contextmanager
    def prepared_media(self, row, file):
        """Finalize browser WebM segments before editor import, retaining the original."""
        if not row.get('iso_take') or row.get('extension') != '.webm':
            yield file
            return
        from .revoice_media import ffmpeg
        from .studio_video_media import inspect_source
        from .voice_import_source import inspect_media

        try:
            (inspect_media if row.get('mode')=='audio' else inspect_source)(file)
        except (ValueError, RuntimeError, TimeoutError):
            pass
        else:
            yield file
            return
        if self.free_space() < file.stat().st_size + MIN_STORAGE:
            raise HTTPException(507, 'Free more host disk space before preparing this guest recording.')
        with TemporaryDirectory(prefix='guest-media-',dir=file.parent) as directory:
            ready = Path(directory) / ('guest.mka' if row.get('mode') == 'audio' else 'guest.mkv')
            ffmpeg(['-protocol_whitelist','file,pipe','-format_whitelist','matroska,webm','-i',file,
                    '-map','0:v:0?','-map','0:a:0','-c','copy',ready], timeout=600)
            yield ready

    def mount_guest(self, app):
        @app.post('/guest-api/iso/start')
        async def start_take(body: Begin, request: Request):
            room = self.service.authorize(request)
            await self.capture_start(room, body)
            return {'accepted': True}

        @app.post('/guest-api/iso/status')
        async def report_status(body: Report, request: Request):
            room = self.service.authorize(request)
            if body.take is not None:
                self.check_upload(room, body.take)
            if body.sent_bytes > body.local_bytes:
                raise HTTPException(422, 'The uploaded size exceeds the captured recording.')
            if body.state == 'uploaded' and (body.take is None or not self.takes[body.take].received):
                raise HTTPException(409, 'The host has not finished saving this recording.')
            self.reports[room.id] = body
            return {'accepted': True}


def program_for_key(store, key, seconds):
    if not key or seconds is None:
        return None
    item = store.data.get(PROGRAM_KEY, {}).get(key)
    return item['id'] if item and 0 <= seconds <= item['duration'] + .25 else None


def bind_program_recording(store, key, source):
    """Pair recordings in either arrival order, regardless of stream-end upload latency."""
    if not key:
        return
    with store.lock:
        programs = {**store.data.get(PROGRAM_KEY, {})}
        programs.pop(key, None)
        programs[key] = {'id': source['id'], 'duration': source['duration']}
        tracks = [{**row, 'program_source_id': source['id']}
                  if row.get('obs_recording_key') == key and 0 <= (row.get('offset_seconds') or 0.) <= source['duration'] + .25
                  else row for row in store.data.get(TRACK_KEY, ())]
        commit(store, **{PROGRAM_KEY: dict(list(programs.items())[-48:]), TRACK_KEY: tracks})


def local_room(request, *, changing=False):
    if not desktop(request) or (changing and request.headers.get('x-mymio-guest-room') != '1'):
        raise HTTPException(403, 'Open Guest Room on the Mymio computer to do this.')
    return request.app.state.guest_room


@router.put('/arm')
async def arm_capture(body: Arm, request: Request):
    room = local_room(request, changing=True)
    async with room.lock:
        return room.iso.arm(body.enabled)


@router.get('/shows')
def saved_shows(request: Request):
    room = local_room(request)
    return JSONResponse({'shows': show_groups(room.state.store)},
                        headers={'Cache-Control': 'no-store'})


def show_groups(store):
    from .studio_video import get_source

    programs = {}
    items = store.data.get(TRACK_KEY, [])
    for row in items:
        program = row.get('program_source_id')
        if not program:
            continue
        programs.setdefault(program, []).append({key: row.get(key) for key in (
            'id', 'name', 'offset_seconds', 'offset_uncertainty_seconds', 'studio_source_id', 'mode', 'show_id'
        )})
    result = []
    for program, tracks in list(programs.items())[:20]:
        try:
            _, source = get_source(store, program)
        except HTTPException:
            continue
        markers = store.data.get('studio_show_highlights', {}).get('markers', [])
        result.append({'program': source, 'tracks': tracks, 'markers': [
            {key: marker.get(key) for key in ('id', 'title', 'recording_seconds')}
            for marker in markers if marker.get('source_id') == program
        ]})
    return result


def _find_group(store, program):
    if not re.fullmatch(r'[a-f0-9]{32}', program):
        raise HTTPException(404, 'This show recording could not be found.')
    row = next((item for item in show_groups(store) if item['program']['id'] == program), None)
    if not row:
        raise HTTPException(404, 'No separate guest tracks have been matched to this recording.')
    return row


def build_aligned_source(service, program, tracks, stop=None):
    from .revoice_media import ffmpeg
    from .studio_video import get_source, import_source

    store = service.state.store
    folder, source = get_source(store, program, include_tracks=True)
    duration = source['duration']
    inputs = ['-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm','-i',folder/'source.media']
    maps = ['-map','0:v:0','-map','0:a?','-c','copy']
    filters = []
    count = len(source.get('audio_tracks', ()))
    for index, track in enumerate(tracks,1):
        _, media = service.recording(track['id'])
        offset = track.get('offset_seconds')
        if type(offset) not in (float,int) or not isfinite(offset) or not 0 <= offset < duration:
            raise HTTPException(409, 'Check the alignment of the selected guest track.')
        inputs.extend(['-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm,ogg,wav','-i',media])
        filters.append(f'[{index}:a:0]asetpts=PTS-STARTPTS,adelay={round(offset*1000)}:all=1,apad[guest{index}]')
        stream = count+index-1
        maps.extend(['-map',f'[guest{index}]',f'-c:a:{stream}','aac',f'-b:a:{stream}','160k',
                     f'-metadata:s:a:{stream}','title='+str(track['name'])[:90]+f' · Guest take {index}'])
    # The next step imports the remux into Studio's own local media library.
    # Budget room for both files without changing the original OBS recording.
    minimum = 2 * (int(source.get('size_bytes',0)) + round(duration*20000*len(tracks))) + MIN_STORAGE
    if service.iso.free_space() < minimum:
        raise HTTPException(507, 'Free space for the aligned Studio copy and try again.')
    with TemporaryDirectory(prefix='aligned-show-',dir=store.root) as temporary:
        output = Path(temporary) / 'aligned.mkv'
        ffmpeg([*inputs,'-filter_complex',';'.join(filters),*maps,'-t',str(duration),output],
               stop, timeout=max(180,min(5400,duration*2+120)))
        if stop is not None and stop.is_set():
            raise HTTPException(409, 'The aligned render was cancelled.')
        with output.open('rb') as stream:
            return import_source(store,stream,Path(source['name']).stem[:100]+' · aligned guest tracks.mkv',
                                 origin='guest_iso')


def _public_assembly(row):
    return {key:value for key,value in row.items() if key not in ('stop','task','signature')}


async def _assemble(worker, program, tracks, row):
    from .voice_import_source import ImportCancelled

    try:
        output=await asyncio.to_thread(build_aligned_source,worker.service,program,tracks,row['stop'])
        with worker.store.lock:
            saved={**worker.store.data.get(ASSEMBLY_KEY,{})}
            saved.pop(row['signature'],None)
            saved[row['signature']]=output['id']
            commit(worker.store,**{ASSEMBLY_KEY:dict(list(saved.items())[-64:])})
        row.update(status='complete',source_id=output['id'],message='Aligned recording is ready in Studio.')
    except (HTTPException, ImportCancelled, ValueError, RuntimeError, OSError, TimeoutError) as error:
        if row['stop'].is_set():
            row.update(status='cancelled',message='The aligned render was cancelled.')
        else:
            message=error.detail if isinstance(error,HTTPException) else 'Studio could not align these recordings. The originals are available.'
            row.update(status='failed',message=message)
            observe(worker.store,category='studio',event='guest_assembly_failed',level='warning',message=message)


@router.post('/shows/{program}/assemble',status_code=202)
async def assemble_show(program: str, request: Request):
    from .studio_video import get_source

    service=local_room(request,changing=True)
    worker=service.iso
    group=_find_group(worker.store,program)
    tracks=sorted(group['tracks'],key=lambda item:(item.get('offset_seconds') or 0,item['id']))
    tracks=[item for item in tracks if item.get('offset_seconds') is not None and
            0 <= item['offset_seconds'] < group['program']['duration']]
    if not tracks:
        raise HTTPException(409,'There are no guest audio tracks with usable OBS timing.')
    if len(tracks)>MAX_ALIGNED_TRACKS:
        raise HTTPException(409,'This show has too many takes to combine in one Studio file. Download the separate takes to edit individually.')
    signature=hashlib.sha256(json.dumps([program,[(row['id'],row['name'],row['offset_seconds']) for row in tracks]],
                                      ensure_ascii=False).encode()).hexdigest()
    cached=worker.store.data.get(ASSEMBLY_KEY,{}).get(signature)
    if cached:
        try:
            get_source(worker.store,cached)
        except HTTPException:
            pass
        else:
            return {'status':'complete','source_id':cached,'message':'Aligned recording is ready in Studio.'}
    if active:=worker.assemblies.get(program):
        if active['status']=='working':
            return _public_assembly(active)
    if any(row['status']=='working' for row in worker.assemblies.values()):
        raise HTTPException(409,'Studio is already aligning another show. Wait for it to finish.')
    if len(worker.assemblies)>=20:
        worker.assemblies.pop(next(iter(worker.assemblies)))
    row={'status':'working','message':'Adding separate guest audio tracks to the OBS recording…',
         'signature':signature,'source_id':None,'stop':Event()}
    worker.assemblies[program]=row
    task=asyncio.create_task(_assemble(worker,program,tracks,row))
    row['task']=task
    tasks=getattr(service.state,'tasks',None)
    if tasks is not None:
        tasks.add(task)
        task.add_done_callback(tasks.discard)
    return _public_assembly(row)


@router.get('/shows/{program}/assemble')
def assembly_status(program: str, request: Request):
    service=local_room(request)
    row=service.iso.assemblies.get(program)
    return _public_assembly(row) if row else {'status':'idle','source_id':None,'message':''}


@router.get('/shows/{program}/alignment')
def alignment_manifest(program: str, request: Request):
    service=local_room(request)
    group=_find_group(service.state.store,program)
    return JSONResponse({
        'schema':1,
        'program':{key:group['program'][key] for key in ('id','name','duration','media_url')},
        'tracks':[{**row,'media_url':'/api/guest-room/recordings/'+row['id']} for row in group['tracks']],
        'markers':group['markers'],
    }, headers={'Content-Disposition':'attachment; filename="mymio-show-alignment.json"','Cache-Control':'no-store'})


@router.post('/shows/{program}/cancel')
def cancel_assembly(program: str, request: Request):
    service=local_room(request,changing=True)
    row=service.iso.assemblies.get(program)
    if row and row['status']=='working':
        row['stop'].set()
        row['message']='Stopping the aligned render…'
    return _public_assembly(row) if row else {'status':'idle','source_id':None,'message':''}

"""Independent local episode recording and scoped remote take requests."""
from __future__ import annotations

import asyncio
import hashlib
import re
import secrets
import shutil
import time
from pathlib import Path
from threading import Event
from typing import Literal
from uuid import NAMESPACE_URL, uuid4, uuid5

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import Field, model_validator

from .donation_webhook_service import read_body
from .guest_iso import local_room
from .observability import observe
from .request_receipts import owned_thread
from .stream_intelligence import Strict, commit

router = APIRouter(prefix='/api/production/episodes', tags=['Episode recordings'])
ASSETS = Path(__file__).parent / 'guest_assets'
KEY = 'episode_capture_v1'
MAX_BYTES = 2 * 1024 ** 3
CHUNK = 512 * 1024
HEADROOM = 64 * 1024 ** 2
IDENTIFIER = r'^[a-f0-9]{32}$'
TOKEN = re.compile(r'^[A-Za-z0-9_-]{32}$')
Kind = Literal['audio', 'camera', 'screen']
Mode = Literal['live', 'later', 'pickup']


class EpisodeNew(Strict):
    title: str = Field(min_length=1, max_length=100)


class InviteNew(Strict):
    name: str = Field(min_length=1, max_length=60)
    mode: Mode = 'later'
    prompt: str = Field(default='', max_length=5000)
    hours: int = Field(default=24, ge=1, le=168)
    start: float | None = Field(default=None, ge=0, le=14400, allow_inf_nan=False)
    end: float | None = Field(default=None, ge=0, le=14400, allow_inf_nan=False)

    @model_validator(mode='after')
    def valid_range(self):
        if self.mode == 'pickup':
            if self.start is None or self.end is None or not .2 <= self.end - self.start <= 600:
                raise ValueError('Choose a pickup start and end, between 0.2 seconds and 10 minutes apart.')
        elif self.start is not None or self.end is not None:
            raise ValueError('Only pickup requests have a source time range.')
        return self


class RawTrack(Strict):
    id: str = Field(pattern=IDENTIFIER)
    kind: Kind
    container: Literal['webm', 'mp4', 'ogg', 'wav']
    delay_ms: float = Field(default=0, ge=0, le=15000, allow_inf_nan=False)


class BeginTake(Strict):
    id: str = Field(pattern=IDENTIFIER)
    # Browser monotonic elapsed time and a recently observed connection RTT.
    age_ms: float = Field(default=0, ge=0, le=30000, allow_inf_nan=False)
    roundtrip_ms: float = Field(default=0, ge=0, le=15000, allow_inf_nan=False)
    capture_time: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    tracks: list[RawTrack] = Field(min_length=1, max_length=3)

    @model_validator(mode='after')
    def unique_tracks(self):
        if len({track.id for track in self.tracks}) != len(self.tracks) or len({track.kind for track in self.tracks}) != len(self.tracks):
            raise ValueError('Choose each capture source only once.')
        return self


class PartSize(Strict):
    id: str = Field(pattern=IDENTIFIER)
    bytes: int = Field(gt=0, le=MAX_BYTES)


class CompleteTake(Strict):
    tracks: list[PartSize] = Field(min_length=1, max_length=3)
    duration: float = Field(gt=0, le=14500, allow_inf_nan=False)


class SelectTake(Strict):
    approved: bool
    position: float | None = Field(default=None, ge=0, le=14400, allow_inf_nan=False)


class PublicAddress(Strict):
    address: str = Field(max_length=512)


def token_hash(value):
    return hashlib.sha256(value.encode('ascii')).hexdigest()


def clean(value, description):
    value = ' '.join(value.split())
    if not value:
        raise HTTPException(422, f'Enter {description}.')
    return value


def service(request, write=False):
    local_room(request, changing=write)
    return request.app.state.episode_capture


class EpisodeCapture:
    def __init__(self, state):
        self.state = state
        self.lock = asyncio.Lock()
        self.preparing = {}
        self.preparation_errors = {}

    @property
    def store(self):
        return self.state.store

    @property
    def room(self):
        return self.state.guest_room

    @property
    def home(self):
        return self.store.root / 'episode-capture'

    def records(self):
        return self.store.data.get(KEY, {})

    def save(self, episode):
        with self.store.lock:
            commit(self.store, **{KEY: {**self.records(), episode['id']: episode}})

    def episode(self, identifier):
        row = self.records().get(identifier)
        if not row:
            raise HTTPException(404, 'This episode was not found.')
        return row

    def take(self, episode, identifier):
        return episode['takes'].get(identifier)

    def has_active_links(self):
        now = time.time()
        return any(invite['expires'] > now and not invite['revoked']
                   for episode in self.records().values() for invite in episode['invites'].values())

    async def resume_receiver(self):
        if not self.has_active_links():
            return
        try:
            await self.room.ensure_capture_receiver()
            named = self.store.data.get('episode_capture_public_address')
            if named:
                await self.room.set_address(named,allow_empty=True)
        except HTTPException as error:
            observe(self.store,category='streamer',level='warning',event='episode_receiver_unavailable',
                    message=str(error.detail))

    async def close(self):
        for stop in self.preparing.values():
            stop.set()

    def readiness(self):
        snapshot = self.room.snapshot()
        return {key: snapshot[key] for key in ('local_address', 'public_address', 'tunnel', 'message', 'cloudflared_installable', 'cloudflared')}

    def public_episode(self, episode, include=False):
        row = {key: episode[key] for key in ('id','title','created','start','stop','studio')}
        row['preparing'] = episode['id'] in self.preparing
        row['prepare_error'] = self.preparation_errors.get(episode['id'])
        row['has_pending_links'] = any(i['expires']>time.time() and not i['revoked'] for i in episode['invites'].values())
        row['takes_count'] = len(episode['takes'])
        if row['studio']:
            from .episode_capture_media import manifest_signature
            row['studio']={**row['studio'],'stale':row['studio']['signature']!=manifest_signature(episode)}
        if include:
            row['invites'] = [{key:value for key,value in invite.items() if key!='fingerprint'}
                              for invite in episode['invites'].values()]
            row['takes'] = [{
                **{k:v for k,v in take.items() if k!='tracks'},
                'tracks':[{**track,'bytes':self.ready_size(episode,take,track)}
                          for track in take['tracks']],
            } for take in episode['takes'].values()]
        return row

    def locate(self, request):
        supplied = request.headers.get('x-mymio-episode-ticket', '')
        if not TOKEN.fullmatch(supplied):
            raise HTTPException(404, 'This recording link is missing, expired, or revoked.')
        if request.headers.get('sec-fetch-site') not in (None,'same-origin'):
            raise HTTPException(403, 'Open this recording invitation in its own tab.')
        target = token_hash(supplied)
        now = time.time()
        for episode in self.records().values():
            for invite in episode['invites'].values():
                if invite['expires'] > now and not invite['revoked'] and secrets.compare_digest(invite['fingerprint'],target):
                    return episode, invite
        raise HTTPException(404, 'This recording link is missing, expired, or revoked.')

    def own_take(self, request, identifier):
        episode, invite = self.locate(request)
        take = self.take(episode, identifier)
        if not take or take['invite'] != invite['id']:
            raise HTTPException(404, 'This take is not registered for your link.')
        return episode, take

    def capture_folder(self, episode, take):
        # All path pieces are service-generated UUIDs or validated client UUIDs.
        return self.home / episode['id'] / take['id']

    def track_path(self, episode, take, track):
        if track.get('guest_recording'):
            return self.room.recording(track['guest_recording'])[1]
        return self.capture_folder(episode,take) / f"{track['id']}.{track['container']}"

    def finished_track_path(self, episode, take, track):
        target = self.track_path(episode,take,track)
        base = self.room.storage if track.get('guest_recording') else self.home
        if target.is_symlink() or not target.is_file() or not target.resolve().is_relative_to(base.resolve()):
            raise HTTPException(404,'This recording was moved or removed.')
        return target

    def ready_size(self, episode, take, track):
        try:
            path = self.track_path(episode,take,track)
            return path.stat().st_size
        except (FileNotFoundError,HTTPException):
            return 0

    def public_invite(self, episode, invite):
        active = episode['start'] is not None and episode['stop'] is None
        return {'id':invite['id'],'title':episode['title'],'name':invite['name'],'mode':invite['mode'],
                'prompt':invite['prompt'],'start':invite['start'],'end':invite['end'],'expires':invite['expires'],
                'ready':invite['mode'] != 'live' or active,'session_stopped':episode['stop'] is not None,
                'maximum_seconds':14400 if invite['mode']=='live' else 600 if invite['mode']=='pickup' else 1800,
                'server_time':time.time()}

    def new_invite_link(self, episode, invite):
        raw = secrets.token_urlsafe(24)
        invite = {**invite, 'fingerprint':token_hash(raw), 'revoked':False}
        self.save({**episode,'invites':{**episode['invites'],invite['id']:invite}})
        base = self.room.public_address or f'http://127.0.0.1:{self.room.port}'
        return {'invite':self.public_invite(episode,invite),'url':f'{base}/record/#{raw}'}

    def take_response(self, episode,take):
        return {'id':take['id'],'complete':take['complete'],'chunk_size':CHUNK,
                'tracks':[{'id':track['id'],'offset':self.ready_size(episode,take,track)} for track in take['tracks']]}

    def mount_guest(self, app):
        @app.get('/record/')
        async def recorder():
            return FileResponse(ASSETS / 'episode-record.html')

        @app.get('/record/{asset}')
        async def recorder_asset(asset: Literal['episode-record.js','episode-record.css']):
            return FileResponse(ASSETS / asset)

        @app.get('/record-api/invitation')
        async def invitation(request: Request):
            return self.public_invite(*self.locate(request))

        @app.post('/record-api/takes')
        async def begin(value: BeginTake, request: Request):
            async with self.lock:
                episode, invite = self.locate(request)
                old = self.take(episode,value.id)
                if old is not None:
                    if old['invite'] != invite['id'] or old['tracks'] != [track.model_dump() for track in value.tracks]:
                        raise HTTPException(409, 'The track list for this recording changed.')
                    return self.take_response(episode,old)
                now = time.time()
                from_live = (invite['mode']=='live' and value.capture_time is not None and episode['start'] is not None
                             and episode['start']-2 <= value.capture_time <= min(now+2.,(episode['stop'] or now)+2.))
                if not self.public_invite(episode,invite)['ready'] and not from_live:
                    raise HTTPException(409, 'Wait for the host to start the episode recording.')
                if len(episode['takes'])>=64 or sum(t['invite']==invite['id'] for t in episode['takes'].values())>=10:
                    raise HTTPException(409, 'This link has reached its take limit. Ask the host for a new link.')
                if shutil.disk_usage(self.store.root).free<HEADROOM:
                    raise HTTPException(507, 'The host needs more free disk space.')
                travel = min(value.roundtrip_ms / 2000, 3.)
                captured_at = value.capture_time if from_live else now-min(value.age_ms/1000,5.)-travel
                offset = (max(0.,captured_at-episode['start']) if invite['mode']=='live' else invite['start'])
                take = {'id':value.id,'invite':invite['id'],'name':invite['name'],'mode':invite['mode'],
                        'time':now,'offset':offset,'accuracy_seconds':round(max(.05,travel),3) if invite['mode']=='live' else None,
                        'complete':False,'approved':False,'duration':None,'position':None,'tracks':[track.model_dump() for track in value.tracks]}
                self.capture_folder(episode,take).mkdir(parents=True,exist_ok=True)
                self.save({**episode,'takes':{**episode['takes'],take['id']:take}})
                return self.take_response(episode,take)

        @app.put('/record-api/takes/{identifier}/tracks/{track_id}/{offset}')
        async def send_part(identifier: str, track_id: str, offset: int,request: Request):
            chunk = await read_body(request,CHUNK)
            if not chunk or offset<0 or offset+len(chunk)>MAX_BYTES:
                raise HTTPException(422,'This recording part is empty or exceeds the 2 GB track limit.')
            async with self.lock:
                episode,take = self.own_take(request,identifier)
                track = next((row for row in take['tracks'] if row['id']==track_id),None)
                if not track:
                    raise HTTPException(404,'This track does not belong to the take.')
                current = self.ready_size(episode,take,track)
                if current!=offset or take['complete']:
                    return {'offset':current}
                if shutil.disk_usage(self.store.root).free<HEADROOM+len(chunk):
                    raise HTTPException(507,'The host needs more free disk space. Keep this tab open and retry.')
                target = self.track_path(episode,take,track)
                try:
                    with target.open('ab') as stream:
                        stream.write(chunk)
                except OSError:
                    if target.is_file():
                        with target.open('r+b') as stream:
                            stream.truncate(current)
                    raise HTTPException(503,'Mymio could not save this part. Keep the local take and retry.') from None
                return {'offset':offset+len(chunk)}

        @app.post('/record-api/takes/{identifier}/complete')
        async def finish(identifier: str,value: CompleteTake,request: Request):
            async with self.lock:
                episode,take = self.own_take(request,identifier)
                if take['complete']:
                    return self.take_response(episode,take)
                expected = {part.id:part.bytes for part in value.tracks}
                actual = {track['id']:self.ready_size(episode,take,track) for track in take['tracks']}
                if value.duration > (14400 if take['mode']=='live' else 600 if take['mode']=='pickup' else 1800)+2 or expected!=actual:
                    raise HTTPException(409,'The recorded size or length does not match. Retry sending the local take.')
                saved = {**take,'complete':True,'duration':value.duration}
                self.save({**episode,'takes':{**episode['takes'],identifier:saved}})
                return self.take_response(episode,saved)


@router.get('')
async def list_episodes(request: Request):
    capture = service(request)
    return {**capture.readiness(),'episodes':[capture.public_episode(row) for row in reversed(list(capture.records().values()))]}


@router.post('')
async def create_episode(value: EpisodeNew,request: Request):
    capture = service(request,True)
    async with capture.lock:
        if len(capture.records())>=128:
            raise HTTPException(409,'The episode library has reached its capacity.')
        episode = {'id':uuid4().hex,'title':clean(value.title,'an episode name'),'created':time.time(),
                   'start':None,'stop':None,'studio':None,'invites':{},'takes':{}}
        capture.save(episode)
    return capture.public_episode(episode,True)


@router.post('/receiver/quick')
async def create_quick_tunnel(request: Request):
    capture = service(request,True)
    await capture.room.ensure_capture_receiver()
    await capture.room.quick(allow_empty=True)
    return capture.readiness()


@router.put('/receiver/address')
async def configure_tunnel(value: PublicAddress,request: Request):
    capture = service(request,True)
    await capture.room.ensure_capture_receiver()
    await capture.room.set_address(value.address,allow_empty=True)
    with capture.store.lock:
        commit(capture.store,episode_capture_public_address=capture.room.public_address)
    return capture.readiness()


@router.get('/{identifier}')
async def get_episode(identifier: str,request: Request):
    capture = service(request)
    return capture.public_episode(capture.episode(identifier),True)


@router.post('/{identifier}/clock/{action}')
async def episode_clock(identifier: str,action: Literal['start','stop'],request: Request):
    capture = service(request,True)
    async with capture.lock:
        episode = capture.episode(identifier)
        if action=='start' and episode['start'] is not None:
            raise HTTPException(409,'This episode clock has already started. Create a new episode for a fresh session.')
        if action=='stop' and (episode['start'] is None or episode['stop'] is not None):
            raise HTTPException(409,'The episode clock is not recording.')
        if action=='start' and any(row['start'] is not None and row['stop'] is None for row in capture.records().values()):
            raise HTTPException(409,'Stop the other active episode before starting this one.')
        row = {**episode,action:time.time()}
        capture.save(row)
    return capture.public_episode(row,True)


@router.post('/{identifier}/invites')
async def make_invite(identifier: str,value: InviteNew,request: Request):
    capture = service(request,True)
    await capture.room.ensure_capture_receiver()
    async with capture.lock:
        episode = capture.episode(identifier)
        if len(episode['invites'])>=32:
            raise HTTPException(409,'This episode has reached its invitation limit.')
        row = {**value.model_dump(),'name':clean(value.name,'the guest’s name'),'id':uuid4().hex,
               'expires':time.time()+3600*value.hours,'revoked':False}
        return capture.new_invite_link(episode,row)


@router.post('/{identifier}/invites/{invite_id}/{action}')
async def change_invite(identifier: str,invite_id: str,action: Literal['rotate','revoke'],request: Request):
    capture = service(request,True)
    if action=='rotate':
        await capture.room.ensure_capture_receiver()
    async with capture.lock:
        episode = capture.episode(identifier)
        row = episode['invites'].get(invite_id)
        if not row:
            raise HTTPException(404,'This invitation was not found.')
        if action=='rotate':
            return capture.new_invite_link(episode,{**row,'expires':time.time()+3600*row['hours']})
        capture.save({**episode,'invites':{**episode['invites'],invite_id:{**row,'revoked':True}}})
        return {'revoked':True}


@router.put('/{identifier}/takes/{take_id}')
async def approve_take(identifier: str,take_id: str,value: SelectTake,request: Request):
    capture = service(request,True)
    async with capture.lock:
        episode = capture.episode(identifier)
        take = episode['takes'].get(take_id)
        if not take or not take['complete']:
            raise HTTPException(409,'Wait for the complete take before changing its selection.')
        if identifier in capture.preparing:
            raise HTTPException(409,'Wait for the Studio handoff before changing its tracks.')
        row = {**episode,'takes':{**episode['takes'],take_id:{**take,'approved':value.approved,'position':value.position}}}
        capture.save(row)
        return capture.public_episode(row,True)


@router.post('/{identifier}/guest-takes/{recording_id}')
async def use_guest_recording(identifier: str,recording_id: str,request: Request):
    capture = service(request,True)
    room_take,path = capture.room.recording(recording_id)
    if room_take.get('mode') not in ('audio','video') or not path.is_file():
        raise HTTPException(422,'Choose a finished separate Guest Room take.')
    async with capture.lock:
        episode = capture.episode(identifier)
        if any(take.get('guest_recording')==recording_id for take in episode['takes'].values()):
            return capture.public_episode(episode,True)
        if len(episode['takes'])>=64:
            raise HTTPException(409,'This episode has reached its take limit.')
        recorded_at = room_take.get('capture_started_at')
        start = episode['start']
        stop = episode['stop'] or time.time()
        offset = round(recorded_at-start,3) if type(recorded_at) in (float,int) and start is not None and start<=recorded_at<=stop else None
        take = {'id':uuid4().hex,'invite':room_take.get('iso_slot') or recording_id,'name':room_take['name'],
                'mode':'live' if offset is not None else 'later','time':room_take['at'],'duration':None,
                'offset':offset,'accuracy_seconds':room_take.get('offset_uncertainty_seconds') if offset is not None else None,
                'complete':True,'approved':False,'position':None,'guest_recording':recording_id,
                'tracks':[{'id':uuid4().hex,'kind':'audio' if room_take['mode']=='audio' else 'camera',
                           'container':path.suffix.lower().lstrip('.'),'delay_ms':0,'guest_recording':recording_id}]}
        row = {**episode,'takes':{**episode['takes'],take['id']:take}}
        capture.save(row)
        return capture.public_episode(row,True)


@router.get('/{identifier}/takes/{take_id}/tracks/{track_id}')
async def preview_take(identifier: str,take_id: str,track_id: str,request: Request):
    capture = service(request)
    episode,take,track = completed_track(capture,identifier,take_id,track_id)
    target = capture.finished_track_path(episode,take,track)
    mime = ('audio' if track['kind']=='audio' else 'video')+'/'+track['container']
    return FileResponse(target,media_type=mime,headers={'Cache-Control':'private, no-store'})


def completed_track(capture,identifier,take_id,track_id):
    episode = capture.episode(identifier)
    take = episode['takes'].get(take_id)
    track = next((item for item in take['tracks'] if item['id']==track_id),None) if take and take['complete'] else None
    if not track:
        raise HTTPException(404,'This finished track was not found.')
    return episode,take,track


@router.post('/{identifier}/takes/{take_id}/tracks/{track_id}/revoice',status_code=201)
async def prepare_revoice(identifier: str,take_id: str,track_id: str,request: Request):
    from .episode_capture_media import prepare_revoice_upload
    from .revoice_extension import host as revoice_host, public_upload

    capture = service(request,True)
    revoice = revoice_host(request,changing=True)
    episode,take,track = completed_track(capture,identifier,take_id,track_id)
    upload_id = uuid5(NAMESPACE_URL,f'mymio:revoice:episode:{identifier}:{take_id}:{track_id}').hex
    async with revoice.guest_upload_lock:
        try:
            return public_upload(revoice.upload(upload_id))
        except HTTPException as error:
            if error.status_code!=404:
                raise
        return await owned_thread(prepare_revoice_upload,capture,revoice,episode,take,track,upload_id)


@router.post('/{identifier}/studio')
async def prepare_studio(identifier: str,request: Request):
    capture = service(request,True)
    from .episode_capture_media import assemble_episode, manifest_signature
    from .studio_video import get_source

    async with capture.lock:
        episode = capture.episode(identifier)
        if episode['start'] is not None and episode['stop'] is None:
            raise HTTPException(409,'Stop the episode recording before preparing Studio.')
        if identifier in capture.preparing:
            return {'preparing':True}
        if not any(row['complete'] and row['approved'] for row in episode['takes'].values()):
            raise HTTPException(409,'Approve one or more complete takes before opening Studio.')
        signature = manifest_signature(episode)
        existing = episode.get('studio')
        if existing and existing.get('signature')==signature:
            try:
                _,source = get_source(capture.store,existing['id'])
                return {'source':source}
            except HTTPException:
                pass
        stop = Event()
        capture.preparing[identifier] = stop
        capture.preparation_errors.pop(identifier,None)

    async def run():
        try:
            source = await owned_thread(assemble_episode,capture,episode,stop)
            async with capture.lock:
                row = capture.episode(identifier)
                capture.save({**row,'studio':{'id':source['id'],'signature':signature}})
        except HTTPException as error:
            capture.preparation_errors[identifier] = str(error.detail)
        except (RuntimeError,OSError,ValueError,TimeoutError):
            capture.preparation_errors[identifier] = 'Studio preparation stopped.' if stop.is_set() else 'Studio could not finish this episode. Check storage and retry.'
        finally:
            capture.preparing.pop(identifier,None)

    task = asyncio.create_task(run(),name='mymio-prepare-episode-'+identifier)
    tasks = getattr(capture.state,'tasks',None)
    if tasks is not None:
        tasks.add(task)
        task.add_done_callback(tasks.discard)
    return {'preparing':True}


@router.post('/{identifier}/studio/cancel')
async def cancel_studio(identifier: str,request: Request):
    capture = service(request,True)
    stop = capture.preparing.get(identifier)
    if stop is not None:
        stop.set()
    return {'preparing':stop is not None}

"""Pair a phone to a dedicated, normally blank OBS Browser Source."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
import hashlib
import secrets
import time
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from pydantic import Field

from .guest_room import ASSETS, TOKEN, desktop_only, token, vdo_url
from .stream_intelligence import Strict


router = APIRouter(prefix='/api/phone-camera', tags=['Second camera'])
SOURCE = 'Mymio Phone Camera'
OUTPUT = '/api/phone-camera/output'
SOURCE_URL = 'http://127.0.0.1:8765' + OUTPUT
PAIR_SECONDS = 10 * 60
SESSION_SECONDS = 8 * 60 * 60
PHONE_TIMEOUT = 18
PREVIEW_TIMEOUT = 15
COOKIE = 'mymio_second_camera'


class Presentation(Strict):
    framing: Literal['auto','landscape','portrait'] = 'auto'
    rotation: Literal[-90,0,90,180] = 0
    fallback: Literal['blank','card'] = 'blank'


class Pair(Presentation):
    facing: Literal['rear','front'] = 'rear'
    microphone: bool = Field(default=False, strict=True)


class Address(Strict):
    url: str = Field(min_length=1, max_length=512)


class Presence(Strict):
    action: Literal['start','pulse','stop']


class FeedHealth(Strict):
    identifier: str = Field(pattern=r'^[0-9a-f]{32}$')
    mode: Literal['preview','program']
    has_frame: bool = Field(strict=True)
    take: int = Field(default=0, ge=0, strict=True)


class Take(Strict):
    identifier: str = Field(pattern=r'^[0-9a-f]{32}$')


class SyncOffset(Strict):
    milliseconds: int = Field(ge=-950, le=2000, strict=True)


@dataclass
class Camera:
    identifier: str
    stream: str
    password: str
    invite: str | None
    invite_until: float
    expires: float
    setup: Pair
    participant: str | None = None
    started: bool = False
    seen: float = 0
    preview_at: float = 0
    on_air: bool = False
    lost: bool = False
    take_number: int = 0
    offset: int | None = None
    obs_scene: str | None = None


def digest(secret):
    return hashlib.sha256(secret.encode()).hexdigest()


def action_page(file):
    return FileResponse(ASSETS / file, headers={'Cache-Control':'no-store','Referrer-Policy':'no-referrer'})


def check_same_site(request):
    if request.headers.get('sec-fetch-site') not in (None, 'same-origin'):
        raise HTTPException(403, 'Open the phone invitation in its own browser tab.')


class PhoneCamera:
    def __init__(self, state):
        self.state = state
        self.camera: Camera | None = None
        self.lock = asyncio.Lock()

    @property
    def room(self):
        return self.state.guest_room

    def active(self):
        camera = self.camera
        if not camera or time.time() >= camera.expires or (not camera.participant and time.time() >= camera.invite_until):
            self.camera = None
            return None
        if camera.started and time.monotonic() - camera.seen > PHONE_TIMEOUT:
            self.drop(camera)
            camera.started = False
        return camera

    def has_active_links(self):
        return self.active() is not None

    def drop(self, camera):
        camera.lost = camera.lost or camera.on_air
        camera.on_air = False
        camera.preview_at = 0

    def turn_off(self, camera):
        self.drop(camera)
        camera.lost = False

    def required(self):
        if camera := self.active():
            return camera
        raise HTTPException(404, 'Create a new phone camera invitation.')

    def window_ready(self, camera):
        return bool(camera.started and camera.preview_at and time.monotonic() - camera.preview_at <= PREVIEW_TIMEOUT)

    def host(self):
        camera = self.active()
        settings = self.room.snapshot()
        return {'connection':{key:settings[key] for key in ('public_address','tunnel','cloudflared','cloudflared_installable','message','port')},
                'obs_commit':getattr(self.state.obs,'status',None)=='connected',
                'output_path':OUTPUT,'output_url':SOURCE_URL,
                'camera':{'id':camera.identifier,'paired':bool(camera.participant),'active':camera.started,
                    'ready':self.window_ready(camera),'on_air':camera.on_air,'lost':camera.lost,
                    'expires':camera.invite_until if not camera.participant else camera.expires,
                    'facing':camera.setup.facing,'microphone':camera.setup.microphone,
                    'framing':camera.setup.framing,'rotation':camera.setup.rotation,'fallback':camera.setup.fallback,
                    'offset':camera.offset,'obs_scene':camera.obs_scene} if camera else None}

    def publish_url(self, camera):
        settings = {'push':camera.stream,'webcam':'','facing':camera.setup.facing,'autostart':'','autohide':'',
                    'width':1280,'height':720,'fps':30,'maxvideobitrate':2500}
        if not camera.setup.microphone:
            settings['audiodevice'] = 0
        return vdo_url(camera.password, **settings)

    def output(self, preview):
        camera = self.active()
        staged = bool(camera and camera.started and (preview or camera.on_air))
        params = {'cleanoutput':'','transparent':'','videobitrate':900 if preview else 2000}
        if camera and (preview or not camera.setup.microphone):
            params['noaudio'] = ''
        return {'id':camera.identifier if camera else None,'stream':camera.stream if staged else None,
                'take':camera.take_number if camera else 0,
                'source':vdo_url(camera.password,view=camera.stream,**params) if staged else None,
                'framing':camera.setup.framing if camera else 'auto','rotation':camera.setup.rotation if camera else 0,
                'fallback':camera.setup.fallback if camera and camera.lost and not preview else 'blank',
                'paired':bool(camera and camera.participant),'active':bool(camera and camera.started)}

    async def invite(self, setup):
        async with self.lock:
            if (current := self.active()) and current.participant:
                raise HTTPException(409, 'Disconnect the paired phone before creating a new invitation.')
            if not (base := self.room.public_address) or not base.startswith('https://'):
                raise HTTPException(409, 'Set up a secure phone link first.')
            await self.room.ensure_capture_receiver()
            if base != self.room.public_address:
                raise HTTPException(409, 'The guest address changed. Wait for the connection to finish.')
            invitation = token()
            now = time.time()
            self.camera = Camera(secrets.token_hex(16),secrets.token_hex(16),token(),digest(invitation),now+PAIR_SECONDS,
                                 now+SESSION_SECONDS,setup)
            return {**self.host(),'invite_url':f'{base}/phone-camera/#{invitation}'}

    def authorize(self, request, join=False):
        check_same_site(request)
        camera = self.active()
        given = request.headers.get('x-mymio-phone-invite','') if join else request.cookies.get(COOKIE,'')
        expected = (camera.invite if join else camera.participant) if camera else None
        if not expected or not TOKEN.fullmatch(given) or not secrets.compare_digest(expected,digest(given)):
            raise HTTPException(404, 'This phone invitation expired or was used. Ask the host for a new code.')
        return camera

    async def pair(self, request, response):
        async with self.lock:
            camera = self.authorize(request,join=True)
            participant = token()
            camera.participant, camera.invite = digest(participant), None
            response.set_cookie(COOKIE,participant,max_age=SESSION_SECONDS,path='/phone-camera-api',httponly=True,samesite='strict',secure=True)
            return {'paired':True,'microphone':camera.setup.microphone}

    async def presence(self, request, action):
        async with self.lock:
            camera = self.authorize(request)
            if action == 'stop':
                self.turn_off(camera)
                camera.started = False
                return {'active':False}
            if action == 'start':
                if not camera.started:
                    camera.preview_at = 0
                camera.started = True
            elif not camera.started:
                return {'active':False}
            camera.seen = time.monotonic()
            return {'active':True,'on_air':camera.on_air,'publisher':self.publish_url(camera) if action == 'start' else None}

    def feed_health(self, value):
        camera = self.active()
        if not camera or camera.identifier != value.identifier or not camera.started:
            return
        if value.mode == 'preview':
            camera.preview_at = time.monotonic() if value.has_frame else 0
        elif not value.has_frame and camera.on_air and value.take == camera.take_number:
            self.drop(camera)

    async def set_stage(self, identifier, active):
        async with self.lock:
            camera = self.required()
            if camera.identifier != identifier:
                raise HTTPException(409, 'The paired device changed. Check its preview first.')
            if active and not self.window_ready(camera):
                raise HTTPException(409, 'Open the private preview and wait for a picture before taking the camera live.')
            if active:
                if not camera.on_air:
                    camera.take_number += 1
                camera.lost = False
                camera.on_air = True
            else:
                camera.on_air = camera.lost = False
            return self.host()

    async def close(self):
        async with self.lock:
            self.camera = None

    async def add_obs_source(self):
        camera = self.required()
        if camera.on_air:
            raise HTTPException(409, 'Take the phone camera off screen before changing its OBS placement.')
        obs = self.state.obs
        async with obs.commands:
            socket = obs._connected_socket()
            scene = (await obs._request(socket,'GetCurrentProgramScene',{},'Choose the phone camera scene in OBS.')).get('currentProgramSceneName')
            if not isinstance(scene,str) or not scene:
                raise HTTPException(409, 'Choose the scene where the phone camera belongs.')
            inputs = (await obs._request(socket,'GetInputList',{},'OBS could not check existing sources.')).get('inputs',[])
            existing = next((row for row in inputs if row.get('inputName') == SOURCE),None)
            if existing:
                await self.source_settings(obs,socket)
                items = (await obs._request(socket,'GetSceneItemList',{'sceneName':scene},'OBS could not check this scene.')).get('sceneItems',[])
                if not any(row.get('sourceName') == SOURCE for row in items):
                    await obs._request(socket,'CreateSceneItem',{'sceneName':scene,'sourceName':SOURCE,'sceneItemEnabled':True},
                                       'OBS could not add the phone camera to this scene.')
            else:
                await obs._request(socket,'CreateInput',{'sceneName':scene,'inputName':SOURCE,'inputKind':'browser_source',
                    'sceneItemEnabled':True,'inputSettings':{'url':SOURCE_URL,'width':1280,'height':720,'reroute_audio':True}},
                    'OBS could not create the phone camera Browser Source.')
            camera.obs_scene = scene
            if camera.setup.microphone:
                try:
                    settings = await self.source_settings(obs,socket)
                    if settings.get('reroute_audio'):
                        offset = await obs._request(socket,'GetInputAudioSyncOffset',{'inputName':SOURCE},'OBS could not read the phone’s audio sync offset.')
                        if type(offset.get('inputAudioSyncOffset')) is int:
                            camera.offset = offset['inputAudioSyncOffset']
                except HTTPException:
                    pass
        return self.host()

    async def source_settings(self, obs, socket):
        got = await obs._request(socket,'GetInputSettings',{'inputName':SOURCE},'OBS could not verify the phone camera source.')
        settings = got.get('inputSettings') or {}
        if got.get('inputKind','browser_source') != 'browser_source' or settings.get('url') != SOURCE_URL:
            raise HTTPException(409, 'Another OBS source uses this name. Rename it in OBS or add the phone Browser Source manually.')
        return settings

    async def sync_offset(self, milliseconds):
        camera = self.required()
        if not camera.setup.microphone or camera.offset is None:
            raise HTTPException(409, 'Add the camera with its phone microphone enabled to adjust audio sync.')
        obs = self.state.obs
        async with obs.commands:
            socket = obs._connected_socket()
            if not (await self.source_settings(obs,socket)).get('reroute_audio'):
                raise HTTPException(409, 'Enable Control audio via OBS on the phone Browser Source.')
            await obs._request(socket,'SetInputAudioSyncOffset',{'inputName':SOURCE,'inputAudioSyncOffset':milliseconds},
                               'OBS rejected the requested audio sync offset.')
            verified = await obs._request(socket,'GetInputAudioSyncOffset',{'inputName':SOURCE},'OBS could not confirm the audio sync offset.')
            if verified.get('inputAudioSyncOffset') != milliseconds:
                raise HTTPException(409, 'OBS did not confirm the audio sync offset. Refresh and check its audio properties.')
            camera.offset = milliseconds
        return self.host()


def service(request, write=False):
    desktop_only(request)
    if write and request.headers.get('x-mymio-phone-camera') != '1':
        raise HTTPException(403, 'Open Phone camera on the Mymio computer to do this.')
    return request.app.state.phone_camera


@router.get('')
async def snapshot(request: Request):
    return service(request).host()


@router.post('/invite')
async def invite(value: Pair, request: Request):
    return await service(request,True).invite(value)


@router.post('/tunnel')
async def tunnel(request: Request):
    phone = service(request,True)
    await phone.room.quick(allow_empty=True)
    return phone.host()


@router.put('/address')
async def address(value: Address, request: Request):
    phone = service(request,True)
    if phone.has_active_links() or phone.room.active():
        raise HTTPException(409, 'The guest listener is in use. Keep its current address or end the active session first.')
    await phone.room.set_address(value.url,allow_empty=True)
    return phone.host()


@router.delete('/pair')
async def close(request: Request):
    phone = service(request,True)
    await phone.close()
    return phone.host()


@router.put('/presentation')
async def presentation(value: Presentation, request: Request):
    phone = service(request,True)
    camera = phone.required()
    if camera.on_air:
        raise HTTPException(409, 'Take the phone camera off air before changing its framing.')
    camera.setup = camera.setup.model_copy(update=value.model_dump())
    return phone.host()


@router.post('/stage/{action}')
async def stage(action: Literal['take','off'], value: Take, request: Request):
    return await service(request,True).set_stage(value.identifier, action == 'take')


@router.post('/obs-source')
async def add_obs(request: Request):
    return await service(request,True).add_obs_source()


@router.put('/sync')
async def sync(value: SyncOffset, request: Request):
    return await service(request,True).sync_offset(value.milliseconds)


@router.get('/output')
async def output(request: Request):
    service(request)
    return action_page('phone-video.html')


@router.get('/output/assets/{asset}')
async def asset(asset: Literal['phone-video.js','phone-video.css'],request: Request):
    service(request)
    return action_page(asset)


@router.get('/output/state')
async def feed_state(request:Request, mode:Literal['preview','program']='program'):
    return JSONResponse(service(request).output(mode == 'preview'),headers={'Cache-Control':'no-store'})


@router.post('/output/health',status_code=204)
async def feed_health(value: FeedHealth, request: Request):
    service(request,True).feed_health(value)


def mount_guest(app, phone):
    @app.get('/phone-camera/')
    async def phone_page():
        return action_page('phone-camera.html')

    @app.get('/phone-camera/{asset}')
    async def phone_asset(asset: Literal['phone-camera.js','phone-camera.css']):
        return action_page(asset)

    @app.post('/phone-camera-api/join')
    async def join(request: Request, response: Response):
        return await phone.pair(request,response)

    @app.get('/phone-camera-api/state')
    async def current(request: Request):
        camera = phone.authorize(request)
        return {'paired':True,'microphone':camera.setup.microphone,'active':camera.started}

    @app.post('/phone-camera-api/presence')
    async def presence(value: Presence, request: Request):
        return await phone.presence(request,value.action)

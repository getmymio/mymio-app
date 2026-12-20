"""Guest panel and isolated invitation listener for an OBS show."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import json
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import time
from typing import Literal
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, build_opener

from fastapi import APIRouter, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import Field
import uvicorn

from .donation_webhook_service import public_origin, read_body
from . import guest_tunnel_binary
from .guest_costream import mount_guest as mount_costream_guest, mount_host as mount_costream_host, project as costream_state
from .guest_iso import GuestISO, router as iso_router
from .launchpad_network import PadServer, desktop
from .observability import observe
from .stream_intelligence import Strict, commit


router = APIRouter(prefix='/api/guest-room', tags=['Guest Room'])
router.include_router(iso_router)
ASSETS = Path(__file__).with_name('guest_assets')
LOCAL = '127.0.0.1'
PORT = 8773
VDO = 'https://vdo.ninja'
QUICK_HOST = re.compile(rb'https://[a-z0-9-]+\.trycloudflare\.com(?=[\s|]|$)')
TOKEN = re.compile(r'[A-Za-z0-9_-]{32}')
ROOM_SECONDS = 8 * 60 * 60
HEARTBEAT_SECONDS = 35
MAX_GUESTS = 4
RECORD_LIMIT = 2 * 1024 ** 3
CHUNK_BYTES = 512 * 1024
OBS_GUEST_SOURCE = 'Mymio Guest Room'
OBS_GUEST_URL = 'http://127.0.0.1:8765/api/guest-room/output/program'
RECORD_TYPES = {'.webm': 'video/webm', '.mp4': 'video/mp4', '.mkv': 'video/x-matroska',
                '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg'}


def token():
    return secrets.token_urlsafe(24)


def desktop_only(request: Request, change=False):
    if not desktop(request) or (change and request.headers.get('x-mymio-guest-room') != '1'):
        raise HTTPException(403, 'Open Guest Room on the Mymio computer to do this.')


mount_costream_host(router, desktop_only)


def vdo_url(password, **params):
    return f'{VDO}/?{urlencode({"password": password, "api": "", **params})}'


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def quick_health(public_address):
    try:
        with build_opener(NoRedirect).open(public_address + '/guest-health', timeout=4) as result:
            return json.loads(result.read(256)) == {'service': 'Mymio Guest Room'}
    except (OSError, ValueError):
        return False


class OpenRoom(Strict):
    name: str = Field(min_length=1, max_length=60)
    public_address: str | None = Field(default=None, max_length=512)
    title: str = Field(default='', max_length=80)


class GuestDetails(Strict):
    name: str = Field(min_length=1, max_length=60)
    title: str = Field(default='', max_length=80)
    volume: int = Field(default=100, ge=0, le=100)
    muted: bool = False


class Participate(Strict):
    state: Literal['waiting', 'ready', 'leave', 'recording', 'recorded', 'screen_ready', 'screen_stopped']


class ProgramLayout(Strict):
    layout: Literal['grid', 'solo', 'screen']
    guest_id: str | None = Field(default=None, pattern=r'^[A-Za-z0-9_-]{32}$')


class GuestMessage(Strict):
    text: str = Field(min_length=1, max_length=300)


class RecordingStart(Strict):
    filename: str = Field(min_length=1, max_length=180)
    size: int = Field(gt=0, le=RECORD_LIMIT)
    fingerprint: str | None = Field(default=None, pattern=r'^[0-9a-f]{64}$')
    iso_take: str | None = Field(default=None, pattern=r'^[0-9a-f]{32}$')


class RecordingOffset(Strict):
    seconds: float = Field(ge=-86400, le=86400, allow_inf_nan=False)


@dataclass
class RecordingUpload:
    id: str
    extension: str
    total: int
    path: Path
    fingerprint: str
    received: int = 0
    iso_take: str | None = None


@dataclass
class Session:
    id: str
    name: str
    title: str = ''
    slot: int = 1
    invite: str = field(default_factory=token, repr=False)
    participant: str | None = field(default=None, repr=False)
    guest_stream: str = field(default_factory=lambda: secrets.token_hex(16))
    screen_stream: str = field(default_factory=lambda: secrets.token_hex(16))
    expires: float = field(default_factory=lambda: time.time() + ROOM_SECONDS)
    last_seen: float = 0
    ready: bool = False
    stage: bool = False
    screen_ready: bool = False
    screen_stage: bool = False
    volume: int = 100
    muted: bool = False
    recording_started: float | None = None
    recording_offset: float | None = None
    stage_at: float | None = None
    upload: RecordingUpload | None = field(default=None, repr=False)
    last_upload: tuple[str, int] | None = field(default=None, repr=False)
    messages: list = field(default_factory=list)
    costream: dict | None = field(default=None, repr=False)

    @property
    def connected(self):
        return time.monotonic() - self.last_seen < HEARTBEAT_SECONDS and self.last_seen > 0


class GuestRoom:
    def __init__(self, state, port=PORT):
        self.state = state
        self.port = port
        self.sessions: dict[str, Session] = {}
        self.call_room: str | None = None
        self.call_password: str | None = None
        self.host_stream: str | None = None
        self.layout = 'grid'
        self.layout_guest: str | None = None
        self.public_address: str | None = None
        self.server: PadServer | None = None
        self.listener: asyncio.Task | None = None
        self.tunnel: asyncio.Task | None = None
        self.tunnel_state = 'off'
        self.message: str | None = None
        self.lock = asyncio.Lock()
        self.storage = state.store.root / 'guest-recordings'
        self.iso = GuestISO(self)

    def guests(self):
        now = time.time()
        return sorted((guest for guest in self.sessions.values() if guest.expires > now),
                      key=lambda guest: guest.slot)

    def active(self, guest_id=None):
        if guest_id is not None:
            guest = self.sessions.get(guest_id)
            return guest if guest and guest.expires > time.time() else None
        return next(iter(self.guests()), None)

    def guest_required(self, guest_id=None):
        guest = self.active(guest_id)
        if guest is None:
            raise HTTPException(409, 'Choose an active guest first.')
        return guest

    def transport_url(self, **params):
        return vdo_url(self.call_password, room=self.call_room, **params)

    def call_url(self, guest):
        return self.transport_url(push=guest.guest_stream, label=guest.name, webcam2='')

    def screen_url(self, guest):
        # A distinct screen publisher leaves the guest's camera and microphone online.
        return self.transport_url(push=guest.screen_stream, screenshare2='', label=f'{guest.name} screen',
                                  audiodevice='0', screensharevideoonly='', noaudio='', view='')

    def staged(self, guest, kind):
        return guest.connected and guest.stage and (kind == 'camera' or guest.screen_stage)

    def clear_spotlight(self, guest, screen_only=False):
        if self.layout_guest == guest.id and (not screen_only or self.layout == 'screen'):
            self.layout, self.layout_guest = 'grid', None

    def output_feed(self, guest, kind):
        screen = kind == 'screen'
        params = {'view': guest.screen_stream if screen else guest.guest_stream, 'solo': '', 'autostart': '',
                  'cleanoutput': '', 'transparent': ''}
        if screen:
            params['noaudio'] = ''
        else:
            params['noscreenshare'] = ''
        return {'id': f'{guest.id}/{kind}', 'kind': kind, 'source': self.transport_url(**params),
                'name': guest.name, 'title': guest.title, 'volume': 0 if screen or guest.muted else guest.volume}

    def output_state(self, identifier):
        guests = self.guests()
        if identifier == 'program':
            if self.layout in ('solo', 'screen'):
                focused = next((g for g in guests if g.id == self.layout_guest), None)
                feed_type = 'screen' if self.layout == 'screen' else 'camera'
                if focused and self.staged(focused, feed_type):
                    feeds = [self.output_feed(focused, feed_type)]
                    if feed_type == 'screen':
                        feeds.extend(self.output_feed(g, 'camera') for g in guests if self.staged(g, 'camera'))
                    else:
                        feeds.extend({**self.output_feed(g, 'camera'), 'visible': False}
                                     for g in guests if g.id != focused.id and self.staged(g, 'camera'))
                    return feeds, self.layout
            feeds = [self.output_feed(g, 'camera') for g in guests if self.staged(g, 'camera')]
            return feeds, 'grid'
        match = re.fullmatch(r'(guest|screen)-([1-4])', identifier)
        if match:
            guest = next((g for g in guests if g.slot == int(match[2])), None)
            kind = 'screen' if match[1] == 'screen' else 'camera'
        else:
            guest = self.active(identifier)
            kind = 'camera'
        return ([self.output_feed(guest, kind)], 'solo') if guest and self.staged(guest, kind) else ([], 'grid')

    def host_guest(self, guest, base):
        return {
            'id': guest.id, 'name': guest.name, 'title': guest.title, 'slot': guest.slot, 'expires_at': guest.expires,
            'status': 'on_air' if guest.stage and guest.connected else 'ready' if guest.ready and guest.connected
            else 'backstage' if guest.connected else 'disconnected' if guest.participant else 'waiting',
            'invite_taken': bool(guest.participant), 'invite_url': f'{base}/guest/#{guest.invite}',
            'obs_path': '/api/guest-room/output/program',
            'camera_path': f'/api/guest-room/output/guest-{guest.slot}',
            'screen_path': f'/api/guest-room/output/screen-{guest.slot}',
            'screen_ready': guest.screen_ready and guest.connected, 'screen_on_air': guest.screen_stage and guest.connected,
            'screen_preview_url': self.output_feed(guest, 'screen')['source'] if guest.screen_ready and guest.connected else None,
            'volume': guest.volume, 'muted': guest.muted,
            'call_url': self.transport_url(push=self.host_stream, label='Host', webcam2=''),
            'messages': guest.messages, 'costream': costream_state(guest),
        }

    def snapshot(self):
        guests = self.guests()
        focused = next((guest for guest in guests if guest.id == self.layout_guest), None)
        if self.layout_guest and not (focused and self.staged(focused, 'screen' if self.layout == 'screen' else 'camera')):
            self.layout, self.layout_guest = 'grid', None
        local = f'http://{LOCAL}:{self.port}'
        base = self.public_address or local
        return {'port': self.port, 'local_address': local, 'public_address': self.public_address,
                'tunnel': self.tunnel_state, 'cloudflared': bool(guest_tunnel_binary.local_binary(self.state.store.root)),
                'cloudflared_installable': guest_tunnel_binary.supported_asset() is not None,
                'message': self.message, 'recordings': self.recordings(), 'guest_limit': MAX_GUESTS,
                'iso': self.iso.snapshot(),
                'guests': [self.host_guest(guest, base) for guest in guests],
                'layout': self.layout, 'layout_guest': self.layout_guest,
                'room': self.host_guest(guests[0], base) if guests else None}

    def recordings(self):
        return list(self.state.store.data.get('guest_room_recordings', []))

    def _prune_expired(self):
        current = {guest.id for guest in self.guests()}
        for identifier in set(self.sessions) - current:
            guest = self.sessions.pop(identifier)
            draw = getattr(self.state, 'producer_draw', None)
            if draw:
                draw.revoke(identifier, remove_marks=True)
            if guest.upload:
                guest.upload.path.unlink(missing_ok=True)

    async def open(self, payload, *, additional=False):
        address = public_origin(payload.public_address)
        name = ' '.join(payload.name.split())
        if not name:
            raise HTTPException(422, 'Enter the guest’s display name.')
        async with self.lock:
            self._prune_expired()
            guests = self.guests()
            if guests and not additional:
                raise HTTPException(409, 'Close the current room before inviting another guest.')
            if len(guests) >= MAX_GUESTS:
                raise HTTPException(409, f'This room supports up to {MAX_GUESTS} guests.')
            keep_receiver = self.capture_links_active()
            if not guests:
                if not keep_receiver:
                    await self._stop_tunnel()
                self.iso.reset()
                self.call_room, self.call_password, self.host_stream = (secrets.token_hex(16) for _ in range(3))
                self.layout, self.layout_guest = 'grid', None
            await self._ensure_listener()
            used = {guest.slot for guest in guests}
            slot = next(i for i in range(1, MAX_GUESTS + 1) if i not in used)
            guest = Session(token(), name, title=' '.join(payload.title.split()), slot=slot)
            self.sessions[guest.id] = guest
            if not guests and (address or not keep_receiver):
                self.public_address = address
            self.message = None
            return self.snapshot()

    async def _ensure_listener(self):
        if self.listener and not self.listener.done() and self.server and self.server.started:
            return
        listener = socket.socket()
        try:
            if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
                listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            listener.bind((LOCAL, self.port))
            listener.listen(32)
            listener.setblocking(False)
            self.port = listener.getsockname()[1]
            self.server = PadServer(uvicorn.Config(
                self.receiver(), host=LOCAL, port=self.port, lifespan='off', proxy_headers=False,
                access_log=False, server_header=False, log_config=None, ws='none',
                limit_concurrency=32, timeout_keep_alive=3, timeout_graceful_shutdown=2))
            self.listener = asyncio.create_task(self.server.serve(sockets=[listener]))
            async with asyncio.timeout(3):
                while not self.server.started:
                    if self.listener.done():
                        raise OSError
                    await asyncio.sleep(.02)
        except (OSError, TimeoutError):
            listener.close()
            if self.server:
                self.server.should_exit = True
            raise HTTPException(503, f'Guest Room could not open port {self.port}. Check whether another app is using it.') from None

    def capture_links_active(self):
        for name in ('episode_capture','episode_producer','studio_episode_review','phone_camera'):
            active = getattr(getattr(self.state,name,None),'has_active_links',None)
            if callable(active) and active():
                return True
        return False

    async def ensure_capture_receiver(self):
        async with self.lock:
            await self._ensure_listener()

    async def set_address(self, value, *, allow_empty=False):
        address = public_origin(value)
        async with self.lock:
            phone = getattr(self.state,'phone_camera',None)
            if phone and phone.has_active_links():
                if address == self.public_address:
                    return self.snapshot()
                raise HTTPException(409, 'Disconnect the phone camera before changing this guest connection.')
            if not self.active() and not allow_empty:
                raise HTTPException(409, 'Open a guest room first.')
            await self._stop_tunnel()
            self.public_address = address
            return self.snapshot()

    async def quick(self, *, allow_empty=False):
        async with self.lock:
            phone = getattr(self.state,'phone_camera',None)
            if phone and phone.has_active_links():
                raise HTTPException(409, 'Disconnect the phone camera before changing this guest connection.')
            if not self.active() and not allow_empty:
                raise HTTPException(409, 'Open a guest room first.')
            binary = guest_tunnel_binary.local_binary(self.state.store.root)
            if not binary and not guest_tunnel_binary.supported_asset():
                raise HTTPException(409, 'Install cloudflared, or use an existing HTTPS tunnel to the guest port.')
            if self.tunnel and not self.tunnel.done():
                return self.snapshot()
            self.tunnel_state = 'starting'
            self.message = 'Starting the Cloudflare invite link…' if binary else 'Downloading and checking Cloudflare Tunnel…'
            self.tunnel = asyncio.create_task(self._quick_worker(binary))
            return self.snapshot()

    async def _quick_worker(self, binary):
        process = None
        try:
            if not binary:
                binary = await asyncio.to_thread(guest_tunnel_binary.install, self.state.store.root)
                self.message = 'Starting the Cloudflare invite link…'
            flags = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
            # Run in Mymio's data directory. The empty environment-independent config prevents an
            # existing personal Cloudflare named-tunnel configuration from being used here.
            config = self.state.store.root / 'guest-quick-tunnel.yml'
            if not config.exists():
                config.write_text('{}\n', encoding='utf-8')
            process = await asyncio.create_subprocess_exec(
                binary, 'tunnel', '--config', str(config), '--no-autoupdate',
                '--url', f'http://{LOCAL}:{self.port}',
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
                creationflags=flags)
            async with asyncio.timeout(30):
                async for line in process.stdout:
                    match = QUICK_HOST.search(line)
                    if match:
                        address = match.group().decode('ascii')
                        break
                else:
                    raise OSError
            self.message = 'Checking that your guest can open the public link…'
            for attempt in range(6):
                if attempt:
                    await asyncio.sleep(4)
                if await asyncio.to_thread(quick_health, address):
                    self.public_address = address
                    self.tunnel_state = 'ready'
                    self.message = None
                    break
            else:
                self.tunnel_state = 'error'
                self.message = 'Cloudflare allocated an address, but Mymio could not reach the guest page there. Retry or use a named Cloudflare Tunnel or ngrok.'
                return
            async for _ in process.stdout:
                pass
            await process.wait()
            raise OSError
        except (OSError, TimeoutError, ValueError):
            if self.tunnel_state == 'ready':
                self.public_address = None
            self.tunnel_state = 'error'
            self.message = 'Cloudflare did not keep the invite link open. Retry or use your own HTTPS tunnel.'
        finally:
            if process and process.returncode is None:
                try:
                    process.terminate()
                    async with asyncio.timeout(3):
                        await process.wait()
                except ProcessLookupError:
                    pass
                except TimeoutError:
                    process.kill()
                    await process.wait()

    async def _stop_tunnel(self):
        if self.tunnel and not self.tunnel.done():
            self.tunnel.cancel()
            await asyncio.gather(self.tunnel, return_exceptions=True)
        self.tunnel = None
        self.tunnel_state = 'off'
        self.message = None

    async def close(self, *, keep_receiver=False):
        async with self.lock:
            guests, self.sessions = self.sessions, {}
            if not keep_receiver:
                self.public_address = None
                await self._stop_tunnel()
            self.layout, self.layout_guest = 'grid', None
            self.call_room = self.call_password = self.host_stream = None
            self.iso.reset()
            draw = getattr(self.state, 'producer_draw', None)
            if draw:
                draw.reset_guests()
            producer = getattr(self.state, 'episode_producer', None)
            if producer:
                producer.clear_guest_shares()
            for guest in guests.values():
                if guest.upload:
                    guest.upload.path.unlink(missing_ok=True)
            if keep_receiver:
                return
            if self.server:
                self.server.should_exit = True
            if self.listener:
                try:
                    await asyncio.wait_for(self.listener, timeout=4)
                except (TimeoutError, asyncio.CancelledError):
                    pass
            self.listener = None
            self.server = None

    def authorize(self, request, joining=False):
        supplied = request.headers.get('x-guest-ticket', '')
        if not TOKEN.fullmatch(supplied):
            raise HTTPException(404, 'This invitation is expired or has already been used.')
        found = None
        for guest in self.guests():
            expected = guest.invite if joining else guest.participant
            if expected and secrets.compare_digest(supplied, expected):
                found = guest
        if found is None:
            raise HTTPException(404, 'This invitation is expired or has already been used.')
        if request.headers.get('sec-fetch-site') not in (None, 'same-origin'):
            raise HTTPException(403, 'Open the invitation in its own browser tab.')
        return found

    def add_message(self, room, sender, body):
        value = ' '.join(body.text.split())
        if not value:
            raise HTTPException(422, 'Enter a short message.')
        room.messages = [*room.messages[-49:], {'id': secrets.token_hex(8), 'sender': sender, 'text': value}]

    def guest_state(self, room):
        draw = getattr(self.state, 'producer_draw', None)
        producer = getattr(self.state, 'episode_producer', None)
        return {'name': room.name, 'stage': room.stage and room.connected,
                'ready': room.ready and room.connected, 'messages': room.messages,
                'screen_ready': room.screen_ready and room.connected,
                'screen_on_air': room.screen_stage and room.connected, 'screen_url': self.screen_url(room),
                'iso': self.iso.guest_state(room), 'draw': draw.guest_info(room) if draw else None,
                'costream': costream_state(room, guest=True),
                'episode_script_shared': bool(producer and room.id in producer.shares)}

    async def record_clock(self):
        obs = getattr(self.state, 'obs', None)
        if obs is None:
            return None
        try:
            async with asyncio.timeout(2):
                connection = obs._connected_socket()
                data = await obs._request(connection, 'GetRecordStatus', {}, 'OBS could not check the recording clock.')
        except (HTTPException, TimeoutError):
            return None
        duration = data.get('outputDuration')
        if data.get('outputActive') is True and data.get('outputPaused') is False and type(duration) is int and duration >= 0:
            return duration / 1000
        return None

    def receiver(self):
        app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False)

        @app.middleware('http')
        async def private_headers(request, call_next):
            response = await call_next(request)
            producer_desk = request.url.path == '/producer/'
            phone_capture = request.url.path.startswith(('/phone-camera/','/phone-camera-api/'))
            if producer_desk:
                permissions = 'camera=(), microphone=(), display-capture=()'
            elif phone_capture:
                permissions = f'camera=("{VDO}"), microphone=("{VDO}"), display-capture=()'
            else:
                permissions = f'camera=(self "{VDO}"), microphone=(self "{VDO}"), display-capture=(self "{VDO}")'
            frames, media = ("'none'", "'none'") if producer_desk else (VDO, "'self' blob:")
            response.headers.update({
                'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
                'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow',
                'Permissions-Policy': permissions,
                'Content-Security-Policy': f"default-src 'self'; frame-src {frames}; media-src {media}; frame-ancestors 'none'; "
                                           "object-src 'none'; base-uri 'none'; form-action 'self'",
            })
            return response

        @app.get('/guest/')
        async def invitation():
            return FileResponse(ASSETS / 'guest.html')

        @app.get('/guest/{asset}')
        async def guest_asset(asset: Literal['guest.js', 'guest.css', 'guest-iso.js', 'guest-draw.js',
                                            'producer-draw.js', 'producer-draw.css']):
            return FileResponse(ASSETS / asset)

        @app.get('/guest-health')
        async def guest_health():
            return {'service': 'Mymio Guest Room'}

        @app.post('/guest-api/join')
        async def join(request: Request):
            room = self.authorize(request, joining=True)
            if room.participant:
                raise HTTPException(409, 'The guest has already joined. Ask the host for a new invitation.')
            room.participant = token()
            room.last_seen = time.monotonic()
            return {'ticket': room.participant,
                    'room': room.id,
                    'call_url': self.call_url(room),
                    **self.guest_state(room)}

        @app.get('/guest-api/room')
        async def current(request: Request):
            room = self.authorize(request)
            return {'call_url': self.call_url(room),
                    **self.guest_state(room)}

        @app.post('/guest-api/presence')
        async def presence(body: Participate, request: Request):
            room = self.authorize(request)
            if not room.connected:
                room.stage = False
                room.ready = False
                room.screen_ready = room.screen_stage = False
                self.clear_spotlight(room)
            room.last_seen = time.monotonic()
            if body.state == 'leave':
                room.stage = room.ready = False
                room.screen_ready = room.screen_stage = False
                room.last_seen = 0
                self.clear_spotlight(room)
                draw = getattr(self.state, 'producer_draw', None)
                if draw:
                    draw.agree(room, False)
            elif body.state == 'ready':
                room.ready = True
            elif body.state == 'screen_ready':
                room.screen_ready = True
            elif body.state == 'screen_stopped':
                room.screen_ready = room.screen_stage = False
                self.clear_spotlight(room, screen_only=True)
            elif body.state == 'recording':
                if room.recording_started is None or time.time() - room.recording_started >= 3:
                    room.recording_started = time.time()
                    room.recording_offset = None
                    room.recording_offset = await self.record_clock()
            return self.guest_state(room)

        @app.post('/guest-api/messages')
        async def guest_message(body: GuestMessage, request: Request):
            room = self.authorize(request)
            self.add_message(room, 'guest', body)
            return self.guest_state(room)

        from .producer_draw import add_guest_routes
        add_guest_routes(app, self)
        from .episode_producer import add_guest_routes as add_episode_producer_routes
        add_episode_producer_routes(app, self)
        mount_costream_guest(app, self)

        @app.post('/guest-api/recording')
        async def recording_start(body: RecordingStart, request: Request):
            room = self.authorize(request)
            self.iso.check_upload(room, body.iso_take)
            extension = Path(body.filename).suffix.lower()
            if extension not in RECORD_TYPES:
                raise HTTPException(422, 'Choose a WebM, MP4, MKV, WAV, M4A or Ogg recording.')
            if body.iso_take and self.iso.already_received(room, body.iso_take, body.size):
                return {'offset': body.size, 'chunk_size': CHUNK_BYTES}
            fingerprint = f'{body.iso_take or ""}:{body.fingerprint or body.filename}'
            if room.last_upload == (fingerprint, body.size):
                return {'offset': body.size, 'chunk_size': CHUNK_BYTES}
            if room.upload and (room.upload.fingerprint, room.upload.total) == (fingerprint, body.size):
                return {'offset': room.upload.received, 'chunk_size': CHUNK_BYTES}
            if room.upload:
                raise HTTPException(409, 'Finish sending the recording already in progress.')
            self.storage.mkdir(parents=True, exist_ok=True)
            if shutil.disk_usage(self.storage).free < body.size + 50 * 1024 ** 2:
                raise HTTPException(507, 'The host computer does not have enough space for this recording.')
            identifier = secrets.token_hex(16)
            room.upload = RecordingUpload(identifier, extension, body.size, self.storage / (identifier + '.part'),
                                          fingerprint, iso_take=body.iso_take)
            return {'offset': 0, 'chunk_size': CHUNK_BYTES}

        @app.put('/guest-api/recording/{offset}')
        async def recording_chunk(offset: int, request: Request):
            room = self.authorize(request)
            upload = room.upload
            if not upload:
                raise HTTPException(409, 'Choose the recording before sending it.')
            if offset != upload.received:
                return {'offset': upload.received, 'complete': False}
            chunk = await read_body(request, CHUNK_BYTES)
            if not chunk or offset + len(chunk) > upload.total:
                raise HTTPException(400, 'The recording was incomplete or larger than expected.')
            async with self.lock:
                if self.authorize(request) is not room or room.upload is not upload or offset != upload.received:
                    raise HTTPException(409, 'The recording changed. Select the same file to continue.')
                try:
                    with upload.path.open('ab') as target:
                        target.write(chunk)
                    complete = offset + len(chunk) == upload.total
                    if complete:
                        self.save_recording(room, upload)
                        room.last_upload = (upload.fingerprint, upload.total)
                        room.upload = None
                except OSError:
                    if upload.path.is_file():
                        with upload.path.open('r+b') as target:
                            target.truncate(offset)
                    raise HTTPException(503, 'The host could not save this part. Choose the same file to retry.') from None
                upload.received = offset + len(chunk)
            return {'offset': upload.received, 'complete': complete}

        self.iso.mount_guest(app)
        capture = getattr(self.state,'episode_capture',None)
        if capture is not None:
            capture.mount_guest(app)
        review = getattr(self.state,'studio_episode_review',None)
        if review is not None:
            from .studio_episode_review import add_review_routes
            add_review_routes(app,self.state)
        phone = getattr(self.state,'phone_camera',None)
        if phone is not None:
            from .phone_camera import mount_guest as mount_phone_camera
            mount_phone_camera(app,phone)
        return app

    def save_recording(self, room, upload):
        destination = self.storage / (upload.id + upload.extension)
        upload.path.replace(destination)
        try:
            offset = room.recording_started - room.stage_at if room.recording_started and room.stage_at else None
            row = {'id': upload.id, 'name': room.name, 'extension': upload.extension, 'size': upload.total,
                   'at': time.time(), 'offset_seconds': room.recording_offset if room.recording_offset is not None else offset,
                   'offset_basis': 'obs' if room.recording_offset is not None else 'stage' if offset is not None else None,
                   'studio_source_id': None}
            with self.state.store.lock:
                row.update(self.iso.recording_metadata(room, upload.iso_take))
                commit(self.state.store, guest_room_recordings=[row, *self.recordings()])
        except Exception:
            destination.replace(upload.path)
            raise
        self.iso.received(room, upload.iso_take)
        observe(self.state.store, category='streamer', event='guest_recording_received',
                message='Guest recording saved.', details={'bytes': upload.total})

    def recording(self, identifier):
        row = next((record for record in self.recordings() if record['id'] == identifier), None)
        if not row or not re.fullmatch(r'[0-9a-f]{32}', identifier) or row['extension'] not in RECORD_TYPES:
            raise HTTPException(404, 'Guest recording not found.')
        file = self.storage / f'{identifier}{row["extension"]}'
        if not file.is_file():
            raise HTTPException(404, 'The recording has been moved or removed.')
        return row, file


@router.get('')
async def get_room(request: Request):
    desktop_only(request)
    return request.app.state.guest_room.snapshot()


@router.post('/open')
async def open_room(body: OpenRoom, request: Request):
    desktop_only(request, True)
    return await request.app.state.guest_room.open(body)


@router.post('/guests')
async def invite_guest(body: OpenRoom, request: Request):
    desktop_only(request, True)
    return await request.app.state.guest_room.open(body, additional=True)


@router.put('/guests/{identifier}')
async def edit_guest(identifier: str, body: GuestDetails, request: Request):
    desktop_only(request, True)
    service = request.app.state.guest_room
    guest = service.guest_required(identifier)
    name = ' '.join(body.name.split())
    if not name:
        raise HTTPException(422, 'Enter the guest’s display name.')
    guest.name, guest.title = name, ' '.join(body.title.split())
    guest.muted, guest.volume = body.muted, body.volume
    return service.snapshot()


@router.delete('/guests/{identifier}')
async def remove_guest(identifier: str, request: Request):
    desktop_only(request, True)
    service = request.app.state.guest_room
    async with service.lock:
        guest = service.guest_required(identifier)
        if len(service.guests()) == 1:
            raise HTTPException(409, 'Close Guest Room to remove its last guest.')
        if guest.upload:
            guest.upload.path.unlink(missing_ok=True)
        service.sessions.pop(identifier)
        service.clear_spotlight(guest)
        draw = getattr(service.state, 'producer_draw', None)
        if draw:
            draw.revoke(identifier, remove_marks=True)
    return service.snapshot()


@router.put('/layout')
async def choose_layout(body: ProgramLayout, request: Request):
    desktop_only(request, True)
    service = request.app.state.guest_room
    if body.layout != 'grid':
        if body.guest_id is None:
            raise HTTPException(422, 'Choose the guest to spotlight.')
        guest = service.guest_required(body.guest_id)
        if not service.staged(guest, 'screen' if body.layout == 'screen' else 'camera'):
            raise HTTPException(409, 'Bring this guest or screen share on air before selecting it.')
    service.layout = body.layout
    service.layout_guest = body.guest_id if body.layout != 'grid' else None
    return service.snapshot()


@router.put('/address')
async def update_address(body: OpenRoom, request: Request):
    desktop_only(request, True)
    return await request.app.state.guest_room.set_address(body.public_address)


@router.post('/cloudflare')
async def open_tunnel(request: Request):
    desktop_only(request, True)
    return await request.app.state.guest_room.quick()


@router.post('/close')
async def close_room(request: Request):
    desktop_only(request, True)
    service = request.app.state.guest_room
    await service.close(keep_receiver=service.capture_links_active())
    return service.snapshot()


@router.post('/stage/{action}')
@router.post('/guests/{identifier}/stage/{action}')
async def stage(action: Literal['show', 'hide'], request: Request, identifier: str | None = None):
    desktop_only(request, True)
    service = request.app.state.guest_room
    room = service.guest_required(identifier)
    if action == 'show' and not (room.connected and room.ready):
        raise HTTPException(409, 'Wait for the guest to confirm their mic and camera are ready.')
    room.stage = action == 'show'
    if not room.stage:
        room.screen_stage = False
        service.clear_spotlight(room)
    if room.stage and room.stage_at is None:
        room.stage_at = time.time()
    return service.snapshot()


@router.post('/guests/{identifier}/screen/{action}')
async def stage_screen(identifier: str, action: Literal['show', 'hide'], request: Request):
    desktop_only(request, True)
    service = request.app.state.guest_room
    guest = service.guest_required(identifier)
    if action == 'show' and not (guest.connected and guest.stage and guest.screen_ready):
        raise HTTPException(409, 'Bring the guest on air and wait for them to confirm their screen share.')
    guest.screen_stage = action == 'show'
    if not guest.screen_stage:
        service.clear_spotlight(guest, screen_only=True)
    return service.snapshot()


@router.post('/messages')
@router.post('/guests/{identifier}/messages')
async def host_message(body: GuestMessage, request: Request, identifier: str | None = None):
    desktop_only(request, True)
    service = request.app.state.guest_room
    room = service.guest_required(identifier)
    service.add_message(room, 'host', body)
    return service.snapshot()


@router.post('/obs-source')
@router.post('/obs-source/{output}')
async def add_obs_source(request: Request, output: str = 'program'):
    desktop_only(request, True)
    service = request.app.state.guest_room
    if not service.active():
        raise HTTPException(409, 'Open a guest room first.')
    if output == 'program':
        name, url = OBS_GUEST_SOURCE, OBS_GUEST_URL
    else:
        match = re.fullmatch(r'(guest|screen)-([1-4])', output)
        if not match or not any(g.slot == int(match[2]) for g in service.guests()):
            raise HTTPException(404, 'Choose an available guest source.')
        name = f'Mymio Guest {match[2]}' + (' Screen' if match[1] == 'screen' else '')
        url = OBS_GUEST_URL.replace('/program', f'/{output}')
    obs = request.app.state.obs
    async with obs.commands:
        socket = obs._connected_socket()
        scene = (await obs._request(socket, 'GetCurrentProgramScene', {}, 'Choose your guest scene in OBS.')).get('currentProgramSceneName')
        if not isinstance(scene, str) or not scene:
            raise HTTPException(409, 'Choose your guest scene in OBS.')
        inputs = (await obs._request(socket, 'GetInputList', {}, 'OBS could not check existing sources.')).get('inputs', [])
        existing = next((item for item in inputs if item.get('inputName') == name), None)
        if existing:
            actual = await obs._request(socket, 'GetInputSettings', {'inputName': name}, 'OBS could not check the guest source.')
            if actual.get('inputSettings', {}).get('url') != url:
                raise HTTPException(409, 'A different OBS source is using the Guest Room name. Use the Browser Source link to add it manually.')
            items = (await obs._request(socket, 'GetSceneItemList', {'sceneName': scene}, 'OBS could not check this scene.')).get('sceneItems', [])
            if not any(item.get('sourceName') == name for item in items):
                await obs._request(socket, 'CreateSceneItem', {'sceneName': scene, 'sourceName': name,
                                  'sceneItemEnabled': True}, 'OBS could not add the guest source to this scene.')
        else:
            await obs._request(socket, 'CreateInput', {'sceneName': scene, 'inputName': name,
                               'inputKind': 'browser_source', 'sceneItemEnabled': True,
                               'inputSettings': {'url': url, 'width': 1280, 'height': 720,
                                                 'reroute_audio': True}}, 'OBS could not create the guest Browser Source.')
    return {'scene': scene}


@router.get('/output/{identifier}')
async def obs_output(identifier: str, request: Request):
    desktop_only(request)
    return FileResponse(ASSETS / 'output.html', headers={'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer'})


@router.get('/assets/{asset}')
async def output_asset(asset: Literal['output.js', 'output.css'], request: Request):
    desktop_only(request)
    return FileResponse(ASSETS / asset)


@router.get('/output/{identifier}/state')
async def obs_output_state(identifier: str, request: Request):
    desktop_only(request)
    feeds, layout = request.app.state.guest_room.output_state(identifier)
    first = feeds[0] if feeds else {}
    return JSONResponse({'source': first.get('source'), 'name': first.get('name'), 'feeds': feeds, 'layout': layout},
                        headers={'Cache-Control': 'no-store'})


@router.get('/recordings/{identifier}')
async def download_recording(identifier: str, request: Request):
    desktop_only(request)
    row, file = request.app.state.guest_room.recording(identifier)
    return FileResponse(file, media_type=RECORD_TYPES[row['extension']], filename=f'{row["name"]}{row["extension"]}',
                        headers={'X-Content-Type-Options': 'nosniff'})


@router.put('/recordings/{identifier}/offset')
async def set_offset(identifier: str, body: RecordingOffset, request: Request):
    desktop_only(request, True)
    service = request.app.state.guest_room
    row, _ = service.recording(identifier)
    updated = {**row, 'offset_seconds': body.seconds}
    with service.state.store.lock:
        commit(service.state.store, guest_room_recordings=[updated if item['id'] == identifier else item
                                                          for item in service.recordings()])
    return service.snapshot()


@router.post('/recordings/{identifier}/studio')
async def send_to_studio(identifier: str, request: Request):
    desktop_only(request, True)
    from .studio_video import get_source, import_source
    service = request.app.state.guest_room
    async with service.lock:
        row, file = service.recording(identifier)
        if row.get('mode') == 'audio' or row['extension'] not in ('.webm', '.mp4', '.mkv'):
            raise HTTPException(422, 'Download this audio track to use it as a separate track in your editor.')
        if row['studio_source_id']:
            try:
                _, source = get_source(service.state.store, row['studio_source_id'])
                return {'source': source}
            except HTTPException as error:
                if error.status_code != 404:
                    raise

        def load():
            with service.iso.prepared_media(row, file) as media, media.open('rb') as stream:
                return import_source(service.state.store, stream, f'{row["name"]}{row["extension"]}')

        source = await asyncio.to_thread(load)
        with service.state.store.lock:
            commit(service.state.store, guest_room_recordings=[{**item,'studio_source_id':source['id']} if item['id'] == identifier else item
                                                              for item in service.recordings()])
        return {'source': source}

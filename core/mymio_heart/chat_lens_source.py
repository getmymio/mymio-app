"""Bounded read-only input for Chat Lens, shared by a local viewer and companion."""

import hmac
import io
import re
import secrets
import time
from collections import OrderedDict, deque
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Annotated, Literal
from zipfile import ZIP_DEFLATED, ZipFile

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError

from .launchpad_network import desktop

router = APIRouter(prefix='/api/chat-lens', tags=['Private Chat Lens source'])
INGEST = '/api/chat-lens/ingest'
HEADER = 'x-mymio-chat-lens'
EXTENSION_ORIGIN = re.compile(r'chrome-extension://[a-p]{32}')
PLATFORMS = ('twitch', 'youtube', 'kick')
MAX_BODY = 96 * 1024
PAIR_SECONDS = 15 * 60
CAPTURE_SECONDS = 8 * 60 * 60
HEARTBEAT_SECONDS = 24
LOCAL = 'Open Chat Lens in Mymio on this computer.'
BAD_CODE = 'Copy a fresh pairing code from Chat Lens, then reconnect the browser companion.'
Platform = Literal['twitch', 'youtube', 'kick']
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
PACKAGE_FILES = ('manifest.json', 'background.js', 'sources.js', 'reader.js', 'popup.html', 'popup.js', 'popup.css', 'README.md')


class Input(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


class SessionCommand(Input):
    action: Literal['start', 'stop']


class Message(Input):
    id: Annotated[str, StringConstraints(min_length=1, max_length=180)]
    user: Annotated[str, StringConstraints(strip_whitespace=True, max_length=80)]
    text: Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)]
    role: Literal['viewer', 'moderator', 'broadcaster', 'streamer'] = 'viewer'
    timestamp: Annotated[str, StringConstraints(max_length=45)] | None = None


class Ingest(Input):
    platform: Platform
    channel: Name
    messages: list[Message] = Field(max_length=50)
    reading: bool = True


def _printable(value):
    return ' '.join(''.join(char if char.isprintable() else ' ' for char in value).split())


def companion_request(request):
    origin = request.headers.get('origin', '')
    return (request.url.path == INGEST and request.method in ('POST', 'OPTIONS') and desktop(request)
            and EXTENSION_ORIGIN.fullmatch(origin) is not None)


def companion_headers(request):
    return {'Access-Control-Allow-Origin': request.headers['origin'], 'Vary': 'Origin',
            'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type',
            'Cache-Control': 'private, no-store'}


class ChatLensSource:
    def __init__(self, state):
        self.state = state
        self.active = None
        self.ever_started = False
        self.browser_items = deque(maxlen=400)
        self.browser_seen = OrderedDict()
        self.connected_ids = OrderedDict()
        self.browser_cursor = 0
        self.connected_cursor = 0

    def _session(self, now):
        if self.active and now >= self.active['ends']:
            self._clear()
        return self.active

    def _clear(self):
        self.active = None
        self.browser_items.clear()
        self.browser_seen.clear()

    def start(self):
        self._clear()
        self.ever_started = True
        code = secrets.token_urlsafe(24)
        self.active = {'code': code, 'ends': time.monotonic() + PAIR_SECONDS, 'channel': None, 'last': None, 'reading': False}
        return {'code': code, 'expires_at': (datetime.now(timezone.utc) + timedelta(seconds=PAIR_SECONDS)).isoformat(),
                'status': 'waiting'}

    def stop(self):
        self.ever_started = True
        self._clear()
        return {'status': 'stopped'}

    def authorize(self, request):
        if not desktop(request):
            raise HTTPException(403, LOCAL)
        session = self._session(time.monotonic())
        value = request.headers.get('authorization', '')
        if (not session or len(value) != 39 or not value.startswith('Bearer ') or not value.isascii()
                or not hmac.compare_digest(value[7:], session['code'])):
            raise HTTPException(401, BAD_CODE)
        return session

    def ingest(self, session, payload):
        now = time.monotonic()
        if self._session(now) is not session:
            raise HTTPException(401, BAD_CODE)
        channel = _printable(payload.channel)
        if not channel:
            raise HTTPException(422, 'Open a named public live chat in the browser companion.')
        key = (payload.platform, channel)
        if session['channel'] is not None and session['channel'] != key:
            raise HTTPException(409, 'This code is paired to a different chat. Create a new code to switch channels.')
        if session['last'] is not None and now - session['last'] < .28:
            raise HTTPException(429, 'Wait before sending the next chat batch.')
        if session['channel'] is None:
            session['channel'] = key
            session['ends'] = now + CAPTURE_SECONDS
        session['last'] = now
        session['reading'] = payload.reading
        accepted = 0
        for row in payload.messages:
            text, user = _printable(row.text), _printable(row.user)
            if row.id in self.browser_seen or not text or not user:
                continue
            self.browser_seen[row.id] = None
            if len(self.browser_seen) > 1600:
                self.browser_seen.popitem(last=False)
            accepted += 1
            self.browser_cursor += 1
            self.browser_items.append({'id': f'browser-{self.browser_cursor}', 'user': user, 'text': text,
                'role': 'broadcaster' if row.role == 'streamer' else row.role, 'timestamp': _valid_time(row.timestamp),
                'sequence': self.browser_cursor, 'platform': key[0], 'channel': key[1]})
        return {'accepted': accepted}

    def browser(self, after):
        now = time.monotonic()
        session = self._session(now)
        place = session['channel'] if session else None
        connected = bool(place and now - session['last'] < HEARTBEAT_SECONDS)
        active = connected and session['reading']
        status = 'reading' if active else 'waiting' if session or not self.ever_started else 'stopped'
        details = None if active else (
            'The companion is connected. Open the chat panel on the selected browser tab.' if connected else
            'The browser companion paused or closed. Open it on the selected chat tab to continue.' if place else
            'Connect the browser companion to start reading public chat.' if status == 'waiting' else
            'Connect a chat again to keep reading.')
        cutoff = after if after <= self.browser_cursor else 0
        messages = [row for row in self.browser_items if row['sequence'] > cutoff][-120:]
        return {'messages': messages, 'cursor': self.browser_cursor, 'status': status,
                'platform': place[0] if place else None, 'channel': place[1] if place else None, 'capability': details}

    def connected(self, after, platform, channel):
        feed = self.state.integrations.launchpad_feed
        cutoff = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat(timespec='microseconds')
        rows = sorted((row for row in feed.chat.values() if row['platform'] in PLATFORMS and row['created_at'] >= cutoff),
                      key=lambda row: row['created_at'])
        channels = list(dict.fromkeys((row['platform'], row['channel']) for row in reversed(rows)))
        if (platform, channel) not in channels:
            platform, channel = channels[0] if len(channels) == 1 else (None, None)
        cutoff = after if after <= self.connected_cursor else 0
        messages = []
        for row in rows:
            ident = row['id']
            if ident not in self.connected_ids:
                self.connected_cursor += 1
                self.connected_ids[ident] = self.connected_cursor
            sequence = self.connected_ids[ident]
            if sequence > cutoff and (row['platform'], row['channel']) == (platform, channel):
                messages.append({'id': ident, 'user': row['user'], 'text': row['text'], 'role': 'viewer',
                                 'timestamp': row['created_at'], 'sequence': sequence, 'platform': platform, 'channel': channel})
        while len(self.connected_ids) > 1000:
            self.connected_ids.popitem(last=False)
        return {'messages': messages[-120:], 'cursor': self.connected_cursor, 'status': 'reading' if channel else 'waiting',
                'platform': platform, 'channel': channel,
                'channels': [{'platform': item[0], 'channel': item[1]} for item in channels],
                'capability': None if channel else 'Choose a channel that Mymio is receiving.' if channels else
                'Mymio has no recent connected chat. Use the browser companion to watch a public channel.'}


def _valid_time(value):
    if value:
        try:
            stamp = datetime.fromisoformat(value.replace('Z', '+00:00'))
            if stamp.utcoffset() is not None:
                return stamp.astimezone(timezone.utc).isoformat()
        except (ValueError, OverflowError):
            pass
    return datetime.now(timezone.utc).isoformat()


def _source(request, changing=False):
    if not desktop(request) or (changing and request.headers.get(HEADER) != '1'):
        raise HTTPException(403, LOCAL)
    return request.app.state.chat_lens_source


def _private(value):
    return JSONResponse(value, headers={'Cache-Control': 'private, no-store'})


@router.get('/source')
async def source(request: Request, after: Annotated[int, Query(ge=0)] = 0,
                 mode: Literal['browser', 'connected'] = 'browser', platform: Platform | None = None,
                 channel: Annotated[str | None, Query(max_length=120)] = None):
    service = _source(request)
    return _private(service.browser(after) if mode == 'browser' else service.connected(after, platform, channel))


@router.post('/session')
async def session(payload: SessionCommand, request: Request):
    service = _source(request, changing=True)
    return _private(service.start() if payload.action == 'start' else service.stop())


@router.post('/ingest')
async def ingest(request: Request):
    service = _source(request)
    paired = service.authorize(request)
    if request.headers.get('content-type', '').split(';')[0].strip().lower() != 'application/json':
        raise HTTPException(415, 'Use a JSON chat batch.')
    raw = bytearray()
    async for part in request.stream():
        if len(raw) + len(part) > MAX_BODY:
            raise HTTPException(413, 'This chat batch is too large.')
        raw.extend(part)
    try:
        payload = Ingest.model_validate_json(raw)
    except ValidationError:
        raise HTTPException(422, 'The browser companion sent an invalid chat batch.') from None
    return _private(service.ingest(paired, payload))


@router.get('/extension')
def extension(request: Request):
    _source(request)
    folder = Path(__file__).resolve().parents[2] / 'tools' / 'chat-lens-browser'
    data = io.BytesIO()
    try:
        with ZipFile(data, 'w', compression=ZIP_DEFLATED) as output:
            for file in PACKAGE_FILES:
                output.writestr(file, (folder / file).read_bytes())
    except OSError:
        raise HTTPException(503, 'The Chat Lens companion is missing from this Mymio installation.') from None
    return Response(data.getvalue(), media_type='application/zip', headers={
        'Content-Disposition': 'attachment; filename="mymio-chat-lens.zip"', 'Cache-Control': 'private, no-store'})

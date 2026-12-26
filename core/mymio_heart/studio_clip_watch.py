"""Opt-in monitoring of one Twitch channel's finished public broadcasts."""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from hashlib import sha256
import json
import re
import threading
import time
from urllib.parse import urlencode
from urllib.request import Request as URLRequest

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator

from . import studio_video as video
from .request_receipts import RequestReceipt
from .storage import new_id
from .studio_clip_farm import span
from .studio_clip_render import ClipError
from .studio_clip_vod import TwitchImport, import_vod
from .studio_clip_week import prepare_source
from .studio_twitch_clips import _fetch
from .studio_youtube_publisher import require_desktop
from .voice_import_files import atomic_json
from .voice_import_source import ImportCancelled

router = APIRouter(prefix=video.BASE + '/clip-watch', tags=['Studio Clip Farm'])
INTERVAL = 300
_CHANNEL = re.compile(r'(?:(?:https?://)?(?:(?:www|m)\.)?twitch\.tv/)?([a-z0-9_]{1,25})(?:/videos)?/?',
                      re.I | re.ASCII)


class WatchSettings(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, str_strip_whitespace=True)
    enabled: bool
    channel: str = Field(default='', max_length=255)
    chat: bool = True
    include_latest: bool = False
    token: SecretStr | None = Field(default=None, exclude=True, repr=False)

    @field_validator('channel')
    @classmethod
    def login(cls, value):
        if not value:
            return ''
        match = _CHANNEL.fullmatch(value)
        if not match:
            raise ValueError('Enter a Twitch channel name or its channel URL.')
        return match[1].lower()


class Archive(BaseModel):
    id: str = Field(pattern=r'^[1-9][0-9]{0,18}$')
    seconds: int = Field(gt=0, le=172800)
    finished: float
    attempts: int = 0
    retry_at: float = 0


class _Saved(BaseModel):
    enabled: bool = False
    channel: str = Field(default='', pattern=r'^[a-z0-9_]{0,25}$')
    chat: bool = True
    since: float = 0
    include_latest: bool = False
    pending: list[Archive] = Field(default_factory=list)
    seen: list[str] = Field(default_factory=list)
    job_id: str = Field(default='', pattern=r'^([a-f0-9]{32})?$')
    last_source_ids: list[str] = Field(default_factory=list)
    checked_at: str = ''


def archives(channel, token, stop):
    """Use the validated token only on Twitch's own Helix endpoints."""
    token = token.strip().removeprefix('oauth:')
    if not re.fullmatch(r'[a-zA-Z0-9._~+=-]{1,4096}', token):
        raise ClipError('Enter a valid Twitch access token.')
    client = _fetch(URLRequest('https://id.twitch.tv/oauth2/validate', headers={
        'Authorization': 'OAuth ' + token}), stop)['client_id']
    if not re.fullmatch('[a-zA-Z0-9]{1,128}', client):
        raise ClipError('Reconnect Twitch to check for new recordings.')

    def data(resource, **params):
        url = f'https://api.twitch.tv/helix/{resource}?' + urlencode(params)
        return _fetch(URLRequest(url, headers={
            'Client-Id': client, 'Authorization': 'Bearer ' + token}), stop)['data']

    users = data('users', login=channel)
    if not users:
        raise ClipError('Twitch could not find this channel. Check the channel name.')
    broadcaster = users[0]['id']
    live = {stream['id'] for stream in data('streams', user_id=broadcaster)}
    videos = data('videos', user_id=broadcaster, first=100, type='archive', sort='time')
    result = []
    for item in videos:
        if item['type'] != 'archive' or item['viewable'] != 'public' or item.get('stream_id') in live:
            continue
        duration = re.fullmatch(r'(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?', item['duration'])
        if not duration:
            continue
        h, m, s = map(int, duration.groups('0'))
        seconds = 3600*h + 60*m + s
        finished = datetime.fromisoformat(item['created_at'].replace('Z', '+00:00')).timestamp() + seconds
        if 0 < seconds <= 172800 and finished <= time.time():
            result.append(Archive(id=item['id'], seconds=seconds, finished=finished))
    return result


def _saved_parts(store, item, stop):
    """Reuse a contiguous prefix, even after an interrupted multi-part import."""
    base = store.root / 'studio-video' / 'sources'
    parts = {}
    for path in base.glob('*/source.json'):
        if stop.is_set():
            raise ImportCancelled()
        key = path.parent.name
        if path.parent.is_symlink() or path.is_symlink() or not re.fullmatch('[a-f0-9]{32}', key):
            continue
        try:
            folder, metadata = video.get_source(store, key)
            info = metadata.get('twitch') or {}
            if info.get('vod_id') != item.id or (folder / 'source.media').is_symlink():
                continue
            start, end = int(info['start']), int(info['end'])
            if 0 <= start < end <= item.seconds and end > parts.get(start, (0,))[0]:
                parts[start] = (end, key)
        except (HTTPException, OSError, TypeError, KeyError, ValueError, AttributeError):
            continue
    ids, offset = [], 0
    while offset in parts:
        offset, key = parts[offset]
        ids.append(key)
    return ids, offset


def _prepare_part(store, source, stop, report):
    # A failed later part must not rescan and encode the hours already completed.
    marker = video.directory(store, 'sources', source) / 'clip-watch.json'
    try:
        result = json.loads(marker.read_text('utf-8'))
        if isinstance(result.get('prepared'), int) and re.fullmatch('[a-f0-9]{32}', result['batch_id']):
            return result
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        pass
    result = prepare_source(store, source, stop, report)
    atomic_json(marker, result)
    return result


def _prepare(store, item, key, chat, stop, report):
    report(1, 'Checking saved parts of the Twitch recording.')
    ids, offset = _saved_parts(store, item, stop)
    if offset < item.seconds:
        cfg = TwitchImport(url=item.id, start=offset, chat=chat)
        saved = import_vod(store, key, cfg, stop, span(report, 1, 44, 'Twitch'))
        ids.extend(saved['source_ids'])
    results = []
    for i, source in enumerate(ids):
        if stop.is_set():
            raise ImportCancelled()
        progress = span(report, 45 + i*54/len(ids), 54/len(ids), f'Part {i+1} of {len(ids)}')
        results.append(_prepare_part(store, source, stop, progress))
    total = sum(result['prepared'] for result in results)
    message = f'{total} new clips ready for review.' if total else 'Recording checked. No new clips to review.'
    return dict(vod_id=item.id, source_id=ids[0], source_ids=ids, parts=results, prepared=total, message=message)


class ClipWatch:
    def __init__(self, state):
        self.state = state
        self.path = state.store.root / 'studio-video' / 'clip-watch.json'
        self.token = ''
        self.expired = None
        self.message = ''
        self.wake = asyncio.Event()
        self.task = self.scanning = None
        self.due = 0
        self.force = self.closed = False
        try:
            self.saved = _Saved.model_validate_json(self.path.read_bytes())
            if self.saved.enabled and (not self.saved.channel or not self.saved.since):
                raise ValueError('Incomplete watch settings')
        except FileNotFoundError:
            self.saved = _Saved()
        except (ValueError, OSError):
            self.saved = _Saved()
            self.message = 'Saved watch settings were unreadable. Set up the channel again.'

    def _token(self):
        if self.token:
            return self.token
        twitch = getattr(getattr(self.state, 'launchpad', None), 'twitch', None)
        session = twitch._current() if twitch else None
        if session and sha256(session.token.encode()).digest() != self.expired:
            return session.token
        return ''

    def _save(self):
        atomic_json(self.path, self.saved.model_dump())

    def status(self):
        saved = self.saved
        running = saved.job_id in video.controls(self.state)
        job = self.state.store.find('jobs', saved.job_id) if running else None
        return dict(enabled=saved.enabled, channel=saved.channel, chat=saved.chat,
                    connected=bool(self._token()), checking=bool(self.scanning or self.force),
                    progress=job['progress'] if job else 0, include_latest=saved.include_latest,
                    checked_at=saved.checked_at, running=running, job_id=saved.job_id,
                    queued=max(0, len(saved.pending)-int(running)), last_source_ids=saved.last_source_ids,
                    message=job['message'] if job else self.message)

    def configure(self, settings):
        if settings.enabled and not settings.channel:
            raise HTTPException(422, 'Enter the channel to watch.')
        saved = self.saved
        if self.scanning:
            self.scanning.set()
        if not settings.enabled or settings.channel != saved.channel:
            self._stop_job()
            saved.pending.clear()
            saved.checked_at = ''
            saved.last_source_ids.clear()
            saved.since = time.time()
        if settings.enabled:
            if not saved.enabled:
                saved.since = time.time()
            saved.channel = settings.channel
            saved.chat = settings.chat
            if settings.token is not None:
                self.token = settings.token.get_secret_value().strip()
        else:
            self.token = ''
        saved.enabled = settings.enabled
        saved.include_latest = settings.include_latest and saved.enabled
        try:
            self._save()
        except OSError as exc:
            self._stop_job()
            self.token = ''
            saved.enabled = self.force = False
            self.message = 'Monitoring stopped for this session. Check disk space and save settings again before restarting.'
            raise HTTPException(503, self.message) from exc
        self.message = 'Checking Twitch.' if saved.enabled else 'Monitoring is off.'
        self.force = saved.enabled
        self.wake.set()
        return self.status()

    def _stop_job(self):
        job = video.controls(self.state).get(self.saved.job_id)
        if job:
            job[1].set()
        self.saved.job_id = ''

    def _finish(self):
        saved = self.saved
        job = self.state.store.find('jobs', saved.job_id)
        saved.job_id = ''
        if not saved.pending:
            return
        item = saved.pending.pop(0)
        if job and job['status'] in ('complete', 'cancelled'):
            saved.seen = (saved.seen + [item.id])[-500:]
            self.message = job['message']
            if job['status'] == 'complete':
                saved.last_source_ids = job['result']['source_ids']
        else:
            item.attempts += 1
            item.retry_at = time.time() + min(3600, 60 * 2**min(item.attempts-1, 6))
            saved.pending.append(item)
            self.message = (job['message'] if job else 'The recording was interrupted.') + (
                ' Will retry automatically.' if item.attempts < 4 else ' Choose Check now to retry.')
        self._save()

    async def _scan(self):
        token = self._token()
        if not token:
            self.message = 'Connect Twitch or enter a session token to check new recordings.'
            return
        saved = self.saved
        stop = self.scanning = threading.Event()
        try:
            rows = await asyncio.to_thread(archives, saved.channel, token, stop)
        except ImportCancelled:
            return
        except (ValueError, OSError, KeyError, TypeError, IndexError, OverflowError, AttributeError) as error:
            if not stop.is_set():
                self.message = str(error) if isinstance(error, ClipError) else 'Could not read Twitch recordings. Will retry.'
                if self.message.startswith(('Twitch denied access.', 'Enter a valid Twitch access token.')):
                    self.expired = sha256(token.encode()).digest()
                    self.token = ''
            return
        finally:
            self.scanning = None
        if stop.is_set():
            return
        rows.sort(key=lambda row: row.finished)
        known = set(saved.seen) | {item.id for item in saved.pending}
        for row in rows:
            if row.id not in known and (row.finished >= saved.since or (saved.include_latest and row is rows[-1])):
                saved.pending.append(row)
                known.add(row.id)
        saved.include_latest = False
        saved.checked_at = datetime.now(timezone.utc).isoformat()
        if not saved.pending:
            self.message = 'No new finished broadcasts.'
        self._save()

    async def tick(self, force=False):
        saved = self.saved
        if not saved.enabled or self.closed:
            return
        if saved.job_id and saved.job_id not in video.controls(self.state):
            self._finish()
        if force or time.monotonic() >= self.due:
            self.due = time.monotonic() + INTERVAL
            await self._scan()
        if not saved.enabled or self.closed or saved.job_id or not saved.pending:
            return
        if video.controls(self.state):
            self.message = 'Waiting for the current Studio job to finish.'
            return
        for item in saved.pending:
            if force or (item.attempts < 4 and item.retry_at <= time.time()):
                break
        else:
            return
        saved.pending.remove(item)
        saved.pending.insert(0, item)
        key, chat = new_id(), saved.chat
        with RequestReceipt(self.state.store, 'studio_video_job', None) as receipt:
            job = video.submit(self.state, key, 'studio_video_watch',
                lambda job_id, stop, report: _prepare(self.state.store, item, key, chat, stop, report),
                receipt, None)
        saved.job_id = job['id']
        self._save()

    def start(self):
        if self.task is None:
            self.task = asyncio.create_task(self._run())

    async def _run(self):
        while not self.closed:
            self.wake.clear()
            force, self.force = self.force, False
            try:
                await self.tick(force)
                delay = 2 if self.saved.pending else max(1, self.due - time.monotonic())
            except (OSError, HTTPException):
                self.message = 'Could not save monitoring progress. Check disk space. Will retry.'
                delay = 60
            if not self.closed:
                try:
                    await asyncio.wait_for(self.wake.wait(), delay if self.saved.enabled else None)
                except asyncio.TimeoutError:
                    pass

    async def close(self):
        self.closed = True
        self.wake.set()
        if self.scanning:
            self.scanning.set()
        if self.task:
            await self.task
        if self.saved.job_id:
            if self.saved.job_id in video.controls(self.state):
                self._stop_job()  # Keep pending work for the next launch.
                self._save()
            else:
                self._finish()
        self.token = ''


@router.get('')
async def status(request: Request):
    require_desktop(request, changing=False)
    return request.app.state.clip_watch.status()


@router.post('')
async def configure(settings: WatchSettings, request: Request):
    require_desktop(request)
    return request.app.state.clip_watch.configure(settings)


@router.post('/check')
async def check(request: Request):
    require_desktop(request)
    service = request.app.state.clip_watch
    if not service.saved.enabled:
        raise HTTPException(409, 'Start monitoring a channel first.')
    service.force = True
    service.wake.set()
    return service.status()

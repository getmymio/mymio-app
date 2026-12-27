"""Local approval queue. A draft can never start an upload by itself."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import hashlib
import json
import re
import sqlite3
import threading
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, UploadFile
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field

from . import studio_clip_archive as archive, studio_publish_library as library, studio_youtube_publisher as publisher
from . import studio_video
from .bounded_multipart import bounded_multipart
from .voice_import_source import ImportCancelled

router = APIRouter(prefix=studio_video.BASE+'/clip-week', tags=['Clip Farm publishing'])
ID = r'^[a-f0-9]{32}$'
FINAL = {'scheduled', 'private', 'public', 'unlisted'}
EDITABLE = {'draft', 'approved', 'rejected'}
BUSY = {'uploading', 'queued'}
UPLOAD_WINDOW = timedelta(days=7)


class Input(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, str_strip_whitespace=True)


class Item(Input):
    id: str = Field(pattern=ID)


class Edit(Item):
    variant: Literal['video', 'vertical']


class Version(Item):
    revision: int = Field(ge=0)


class Review(Version):
    status: Literal['draft', 'approved', 'rejected']
    title: str = Field(min_length=1, max_length=100, pattern=r'^[^<>\r\n]+$')
    description: str = Field(max_length=5000, pattern=r'^[^<>]*$')


class Slot(Version):
    publish_at: str | None = Field(default=None, max_length=50)


class PrivateSchedule(Input):
    items: list[Slot] = Field(min_length=1, max_length=1000)
    channel_id: str = Field(min_length=1, max_length=100)
    confirmed: bool


class Send(PrivateSchedule):
    approve_drafts: bool = False
    made_for_kids: bool
    privacy: Literal['private','public','unlisted'] = 'private'


def _file(store):
    return store.root/'studio-video'/'clip-week.sqlite3'


@contextmanager
def transaction(store):
    path = _file(store)
    path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(path, timeout=8)
    try:
        with db:
            db.execute('CREATE TABLE IF NOT EXISTS clips (id TEXT PRIMARY KEY, data TEXT NOT NULL)')
            db.execute('CREATE TABLE IF NOT EXISTS upload_limits (channel TEXT PRIMARY KEY, retry_at REAL NOT NULL)')
            db.execute('BEGIN IMMEDIATE')
            yield db
    finally:
        db.close()


def _rows(db):
    return [json.loads(raw) for raw, in db.execute('SELECT data FROM clips ORDER BY rowid DESC')]


def rows(store):
    if not _file(store).is_file():
        return []
    with transaction(store) as db:
        return _rows(db)


def put(db, item, **changes):
    if changes:
        item.update(**changes)
        item['revision'] += 1
    db.execute('INSERT INTO clips VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
               (item['id'], json.dumps(item, ensure_ascii=False)))


def current(db, key, revision=None):
    result = db.execute('SELECT data FROM clips WHERE id=?', (key,)).fetchone()
    if not result:
        raise HTTPException(404, 'Clip missing. Refresh your list.')
    row = json.loads(result[0])
    if revision is not None and row['revision'] != revision:
        raise HTTPException(409, 'This clip has changed. Check the latest version and try again.')
    return row


def overlaps(row, where):
    if not where or row.get('origin') != where['origin']:
        return False
    common = min(row['end'], where['end']) - max(row['start'], where['start'])
    return common >= .5 * min(row['end']-row['start'], where['end']-where['start'])


def source_link(where):
    """Never put private file names, chat or local paths in public metadata."""
    if where:
        platform, _, key = where['origin'].partition(':')
        seconds = int(where['start'])
        if platform == 'twitch' and key.isdigit():
            return f'https://www.twitch.tv/videos/{key}?t={seconds//3600}h{seconds//60%60}m{seconds%60}s'
        elif platform == 'youtube' and re.fullmatch(r'[a-zA-Z0-9_-]{11}', key):
            return f'https://youtu.be/{key}?t={seconds}'
    return None


def media(store, key):
    folder = studio_video.directory(store, 'clip-exports', key)
    item = archive._entry(folder, archive._root(store))
    if not item:
        raise HTTPException(404, 'This exported MP4 is missing. Export the clip again.')
    return item, folder/'clip.mp4'


def digest(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def add_draft(store, key, *, where=None, notes=None, score=None, reason='', automatic=False, fingerprint=None):
    item, path = media(store, key)
    fingerprint = fingerprint or digest(path)
    where = where or item.get('moment')
    with transaction(store) as db:
        for old in _rows(db):
            if old['id'] == key or key in old.get('duplicate_ids', ()):
                return old, False
            if old['digest'] == fingerprint:
                # Remember identical exports without invalidating a review or hashing on every refresh.
                old.setdefault('duplicate_ids', []).append(key)
                put(db, old)
                return old, False
            if automatic and overlaps(old, where):
                return old, False
        title = re.sub(r'[<>\r\n]+', ' ', item['title']).strip()[:100] or 'Highlight'
        description = '#Shorts' if item['format'] in ('vertical', 'square') and item['duration'] <= 180 else ''
        row = dict(id=key, title=title, source_name=item['source_name'], source_id=item.get('source_id'),
                   duration=item['duration'], created_at=item['created_at'], mp4_url=item['mp4_url'],
                   kind=item.get('kind', 'clip'), srt_url=item['srt_url'],
                   format=item['format'], description=description, score=score, reason=reason,
                   notes=notes or [], source_link=source_link(where), digest=fingerprint, revision=0, status='draft', message='',
                   progress=0, publish_at=None, url=None, **(where or {}))
        if 'edit_id' in item:
            row.update(edit_id=item['edit_id'], variant=item['variant'])
        put(db, row)
        return row, True


def _when(value):
    if value is None:
        return None
    try:
        stamp = datetime.fromisoformat(value)
        if stamp.tzinfo is None:
            raise ValueError()
        stamp = stamp.astimezone(timezone.utc)
    except (ValueError, OverflowError):
        raise HTTPException(422, 'Choose a valid date, time and time zone.') from None
    if stamp < datetime.now(timezone.utc)+timedelta(minutes=10):
        raise HTTPException(409, 'Set each release at least ten minutes ahead, or choose private uploads.')
    return stamp.isoformat(timespec='seconds').replace('+00:00', 'Z')


@router.get('')
def inbox(request: Request):
    publisher.require_desktop(request, changing=False)
    return dict(items=rows(request.app.state.store))


@router.post('/add')
def add(body: Item, request: Request):
    publisher.require_desktop(request)
    row, added = add_draft(request.app.state.store, body.id)
    return dict(item=row, added=added)


@router.get('/library')
def list_library(request: Request):
    publisher.require_desktop(request, changing=False)
    store = request.app.state.store
    return library.catalog(store, rows(store))


@router.post('/edit')
def add_edit(body: Edit, request: Request):
    publisher.require_desktop(request)
    store = request.app.state.store
    key = library.preserve_edit(store, body.id, body.variant)
    row, added = add_draft(store, key)
    return dict(item=row, added=added)


class ImportRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def limited(request):
            publisher.require_desktop(request)
            return await bounded_multipart(request, handler, studio_video.MAX_BYTES + 65536, 'Choose an MP4 up to 2 GB.')

        return limited


def import_video(file: UploadFile, request: Request):
    store = request.app.state.store
    key, fingerprint = library.preserve_import(store, file, rows(store))
    row, added = add_draft(store, key, fingerprint=fingerprint)
    return dict(item=row, added=added)


router.add_api_route('/import', import_video, methods=['POST'], route_class_override=ImportRoute)


@router.post('/review')
def review(body: Review, request: Request):
    publisher.require_desktop(request)
    with transaction(request.app.state.store) as db:
        row = current(db, body.id, body.revision)
        if row['status'] not in EDITABLE:
            raise HTTPException(409, 'This upload is already in progress or has been sent.')
        if len(body.description.encode('utf-8')) > 5000:
            raise HTTPException(422, 'Shorten the description to 5,000 UTF-8 bytes.')
        put(db, row, title=body.title, description=body.description, status=body.status)
        return row


def enqueue(store, body):
    if not body.confirmed:
        raise HTTPException(400, 'Confirm the channel, audience and release times first.')
    channel = publisher.status(store)
    if not channel.get('connected') or channel.get('channel_id') != body.channel_id:
        raise HTTPException(409, 'Reconnect the selected YouTube channel and confirm again.')
    allowed = {'approved', 'failed'}
    if body.approve_drafts:
        allowed.add('draft')
    with transaction(store) as db:
        reserved = [r for r in _rows(db) if r['status'] in BUSY | FINAL and r['channel_id']==body.channel_id]
        times = {r.get('publish_at') for r in reserved}
        digests = {r['digest'] for r in reserved}
        window = datetime.now(timezone.utc) + UPLOAD_WINDOW
        for slot in body.items:
            row = current(db, slot.id, slot.revision)
            if row['status'] not in allowed or row.get('video_id') or row.get('schedule_existing'):
                raise HTTPException(409, 'Approve each selected clip first. Check for clips already sent.')
            when = _when(slot.publish_at)
            if when and body.privacy != 'private':
                raise HTTPException(422, 'Scheduled videos must start as private uploads.')
            if row['status']=='failed' and body.channel_id != row['channel_id']:
                raise HTTPException(409, 'Retry on the original channel to avoid duplicate uploads.')
            if when and when in times:
                raise HTTPException(409, 'A slot is already taken. Choose another date or time.')
            if row['digest'] in digests:
                raise HTTPException(409, 'This video has already been queued or uploaded.')
            if 'origin' in row and any(overlaps(r, row) for r in reserved):
                raise HTTPException(409, f'Another cut of “{row["title"]}” is already scheduled or uploaded.')
            try:
                publisher._metadata(row['title'], row['description'], None, when, body.made_for_kids, body.privacy)
            except publisher.PublishError as error:
                raise HTTPException(422, f'{row["title"]}: {error}') from None
            media(store, row['id'])
            waiting = when and datetime.fromisoformat(when) > window
            put(db, row, status='queued', channel_id=body.channel_id, channel_title=channel.get('channel_title',''),
                privacy=body.privacy,
                publish_at=when, made_for_kids=body.made_for_kids, progress=0,
                message='Waiting to upload seven days before release.' if waiting else 'Waiting to upload.')
            reserved.append(row)
            times.add(when)
            digests.add(row['digest'])


@router.post('/send', status_code=202)
async def send(body: Send, request: Request):
    publisher.require_desktop(request)
    state = request.app.state
    await asyncio.to_thread(enqueue, state.store, body)
    state.clip_outbox.start()
    return dict(queued=len(body.items))


def enqueue_private(store, body):
    if not body.confirmed:
        raise HTTPException(400, 'Confirm the channel and release dates first.')
    channel = publisher.status(store)
    if not channel.get('connected') or channel.get('channel_id') != body.channel_id:
        raise HTTPException(409, 'Reconnect the channel that owns these private videos.')
    if not channel.get('can_schedule_private'):
        raise HTTPException(409, 'Allow video management before scheduling existing private videos.')
    with transaction(store) as db:
        receipts = [r for r in _rows(db) if r.get('channel_id')==body.channel_id]
        times = {r.get('publish_at') for r in receipts if r['status'] in BUSY | FINAL}
        scheduled = {r.get('video_id') for r in receipts if r['status'] in BUSY | {'scheduled'}}
        for slot in body.items:
            row = current(db, slot.id, slot.revision)
            video = row.get('video_id')
            if (row['status']!='private' or row.get('channel_id')!=body.channel_id or row.get('publish_at')
                    or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', video or '') or video in scheduled):
                raise HTTPException(409, 'Choose unscheduled private videos on the connected channel.')
            when = _when(slot.publish_at)
            if not when or when in times:
                raise HTTPException(409, 'Choose a different future time for every release.')
            times.add(when)
            scheduled.add(video)
            put(db, row, status='queued', schedule_existing=True, publish_at=when, progress=0,
                message='Waiting to set the date on the existing YouTube video.')


@router.post('/schedule-private', status_code=202)
async def schedule_private(body: PrivateSchedule, request: Request):
    publisher.require_desktop(request)
    state = request.app.state
    await asyncio.to_thread(enqueue_private, state.store, body)
    state.clip_outbox.start()
    return dict(queued=len(body.items))


@router.post('/cancel')
def cancel(body: Version, request: Request):
    publisher.require_desktop(request)
    worker = request.app.state.clip_outbox
    with transaction(worker.store) as db:
        row = current(db, body.id, body.revision)
        if row['status']=='queued' and row.get('schedule_existing'):
            put(db, row, status='private', schedule_existing=False, publish_at=None,
                progress=100, message='Removed from the local schedule. Check YouTube Studio for any earlier update.')
        elif row['status']=='queued':
            put(db, row, status='approved', publish_at=None, message='Removed from upload queue.')
        elif row['status']=='uploading' and worker.active==row['id']:
            worker.user_stopped = True
            worker.stop.set()
        else:
            raise HTTPException(409, 'This upload has stopped or finished. Check its status.')
    # This endpoint runs on a FastAPI worker thread.
    if worker.task and not worker.task.done():
        worker.task.get_loop().call_soon_threadsafe(worker.wake.set)
    return row


class Outbox:
    """One resumable transfer at a time, isolated from the CPU render worker."""
    def __init__(self, store):
        self.store = store
        self.task = self.active = None
        self.stop = threading.Event()
        self.user_stopped = False
        self.closing = False
        self.wake = asyncio.Event()
        self.delay = None

    def start(self):
        self.wake.set()
        if not self.closing and _file(self.store).is_file() and (not self.task or self.task.done()):
            self.task = asyncio.create_task(self.run())

    async def close(self):
        self.closing = True
        self.wake.set()
        self.stop.set()
        if self.task:
            await self.task
        publisher.close(self.store)

    def take(self):
        self.delay = None
        with transaction(self.store) as db:
            items = _rows(db)
            for row in items:
                if row['status']=='uploading' and row.get('schedule_existing'):
                    put(db, row, status='queued', message='Checking the existing publication date on YouTube.')
                elif row['status']=='uploading':
                    put(db, row, status='failed', message='Upload was interrupted. Check YouTube Studio and retry.')
            queue = [row for row in reversed(items) if row['status']=='queued']
            if not queue or self.closing:
                return None
            now = datetime.now(timezone.utc)
            db.execute('DELETE FROM upload_limits WHERE retry_at <= ?', (now.timestamp(),))
            limits = dict(db.execute('SELECT channel, retry_at FROM upload_limits'))
            eligible = []
            for row in queue:
                release = datetime.fromisoformat(row['publish_at']) if row['publish_at'] else None
                # Late slots must reach the existing deadline check, never become immediate uploads.
                delay = limits.get(row['channel_id'], 0) - now.timestamp()
                if release:
                    if not row.get('schedule_existing'):
                        delay = max(delay, (release-now-UPLOAD_WINDOW).total_seconds())
                    delay = min(delay, (release-now-timedelta(minutes=10)).total_seconds()+1)
                if delay <= 0:
                    eligible.append(row)
                elif self.delay is None or delay < self.delay:
                    self.delay = delay
            if not eligible:
                return None
            account = publisher.status(self.store)
            connected = account.get('channel_id') if account.get('connected') else None
            paused = set()
            for item in sorted(eligible, key=lambda r:r['publish_at'] or 'z'):
                if item['publish_at'] and datetime.fromisoformat(item['publish_at']) <= now+timedelta(minutes=10):
                    break  # The transfer deadline check reports the missed slot without uploading.
                channel = item['channel_id']
                needs_permission = connected == channel and item.get('schedule_existing') and not account.get('can_schedule_private')
                if connected == channel and not needs_permission:
                    break
                if channel not in paused:
                    paused.add(channel)
                    name = item.get('channel_title') or 'the original YouTube channel'
                    message = f'Uploads paused. Reconnect {name} to resume this schedule.'
                    if needs_permission:
                        message = 'Allow video management on the connected channel to resume scheduling private videos.'
                    if item.get('message') != message:
                        put(db, item, message=message)
                    self.delay = min(self.delay or 15, 15)
            else:
                return None
            self.stop.clear()
            if self.closing:
                return None
            self.user_stopped = False
            self.active = item['id']
            message = 'Checking the existing video on YouTube.' if item.get('schedule_existing') else 'Checking export and destination.'
            put(db, item, status='uploading', message=message)
            return item

    async def run(self):
        while not self.closing:
            self.wake.clear()
            item = await asyncio.to_thread(self.take)
            if not item:
                # A confirmation or cancellation can arrive during the database read.
                if self.wake.is_set():
                    continue
                if self.delay is None or self.closing:
                    return
                try:
                    await asyncio.wait_for(self.wake.wait(), timeout=min(self.delay, 1800))
                except asyncio.TimeoutError:
                    pass
                continue
            try:
                await asyncio.to_thread(self.transfer, item)
            finally:
                self.active = None

    def transfer(self, item):
        key = item['id']

        def update(*, retry_at=None, **changes):
            with transaction(self.store) as db:
                row = current(db, key)
                if retry_at:
                    db.execute('INSERT OR REPLACE INTO upload_limits VALUES (?, ?)',
                               (item['channel_id'], retry_at.timestamp()))
                if changes.get('status')=='queued' and self.user_stopped:
                    changes.update(status='failed', message='Stopped. Check YouTube Studio before retrying.')
                if item.get('schedule_existing') and changes.get('status')=='failed':
                    changes.update(status='private', schedule_existing=False, publish_at=None, progress=100)
                put(db, row, **changes)

        previous = -1
        def progress(value, text):
            nonlocal previous
            pct = min(99, int(value))
            if pct != previous:
                previous = pct
                # Progress alone must not invalidate the user's stop button.
                with transaction(self.store) as db:
                    row = current(db, key)
                    row.update(progress=pct, message=text)
                    put(db, row)

        try:
            if not item.get('schedule_existing'):
                _, path = media(self.store, key)
                if digest(path) != item['digest']:
                    raise publisher.PublishError('The exported file changed after review. Export and review a new copy.')
            for attempt in range(3):
                try:
                    when = _when(item['publish_at'])
                    if item.get('schedule_existing'):
                        result = publisher.schedule_video(
                            self.store, video_id=item['video_id'], channel_id=item['channel_id'],
                            publish_at=when, stop=self.stop)
                        update(status='scheduled', schedule_existing=False, progress=100,
                               publish_at=result['publish_at'], message='Release date confirmed on YouTube.')
                        return
                    result = publisher.upload_video(
                        self.store, path, upload_id=key, channel_id=item['channel_id'], title=item['title'],
                        description=item['description'], publish_at=when, made_for_kids=item['made_for_kids'],
                        privacy=item.get('privacy','private'),
                        stop=self.stop, report=progress)
                    break
                except publisher.PublishError as exc:
                    if not exc.retryable or attempt==2:
                        raise
                    progress(0, 'Connection interrupted. Retrying this upload.')
                    if self.stop.wait(5 * (attempt+1)):
                        raise ImportCancelled() from None
            scheduled = result.get('publish_at')
            privacy = result.get('privacy', 'private')
            update(status='scheduled' if scheduled else privacy, url=result['url'], progress=100,
                   uploaded_at=datetime.now(timezone.utc).isoformat(timespec='seconds'),
                   publish_at=scheduled, video_id=result['video_id'],
                   message='Scheduled on YouTube.' if scheduled else
                   ('Check the release date in YouTube Studio.' if when else f'Uploaded as {privacy}.'))
        except ImportCancelled:
            if self.closing:
                update(status='queued', message='Paused when Yap! closed. Waiting to resume.')
            else:
                update(status='failed', message='Stopped. Check YouTube Studio before retrying.')
        except publisher.ReconnectRequired as exc:
            update(status='queued', progress=0, message=str(exc))
        except publisher.UploadLimit as exc:
            retry = datetime.now(timezone.utc)+timedelta(seconds=exc.delay_seconds)
            update(status='queued', progress=0, retry_at=retry,
                   message=f'{exc} Will retry after {retry:%Y-%m-%d %H:%M} UTC.')
        except (publisher.PublishError, HTTPException) as exc:
            update(status='failed', message=str(exc.detail if isinstance(exc, HTTPException) else exc))
        except Exception:
            update(status='failed', message='Upload interrupted. Check the channel in YouTube Studio before retrying.')

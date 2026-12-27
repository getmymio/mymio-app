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


class Send(Input):
    items: list[Slot] = Field(min_length=1, max_length=60)
    channel_id: str = Field(min_length=1, max_length=100)
    confirmed: bool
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
    with transaction(store) as db:
        reserved = [r for r in _rows(db) if r['status'] in BUSY | FINAL and r['channel_id']==body.channel_id]
        for slot in body.items:
            row = current(db, slot.id, slot.revision)
            if row['status'] not in ('approved','failed'):
                raise HTTPException(409, 'Approve each selected clip first. Check for clips already sent.')
            when = _when(slot.publish_at)
            if when and body.privacy != 'private':
                raise HTTPException(422, 'Scheduled videos must start as private uploads.')
            if row['status']=='failed' and body.channel_id != row['channel_id']:
                raise HTTPException(409, 'Retry on the original channel to avoid duplicate uploads.')
            if any(r['id']==row['id'] or (when and r['publish_at']==when) for r in reserved):
                raise HTTPException(409, 'A slot is already taken. Choose another date or time.')
            if any(overlaps(r, row if 'origin' in row else None) for r in reserved):
                raise HTTPException(409, f'Another cut of “{row["title"]}” is already scheduled or uploaded.')
            media(store, row['id'])
            put(db, row, status='queued', channel_id=body.channel_id, channel_title=channel.get('channel_title',''),
                privacy=body.privacy,
                publish_at=when, made_for_kids=body.made_for_kids, progress=0, message='Waiting to upload.')
            reserved.append(row)


@router.post('/send', status_code=202)
async def send(body: Send, request: Request):
    publisher.require_desktop(request)
    state = request.app.state
    await asyncio.to_thread(enqueue, state.store, body)
    state.clip_outbox.start()
    return dict(queued=len(body.items))


@router.post('/cancel')
def cancel(body: Version, request: Request):
    publisher.require_desktop(request)
    worker = request.app.state.clip_outbox
    with transaction(worker.store) as db:
        row = current(db, body.id, body.revision)
        if row['status']=='queued':
            put(db, row, status='approved', publish_at=None, message='Removed from upload queue.')
        elif row['status']=='uploading' and worker.active==row['id']:
            worker.stop.set()
        else:
            raise HTTPException(409, 'This upload has stopped or finished. Check its status.')
    return row


class Outbox:
    """One resumable transfer at a time, isolated from the CPU render worker."""
    def __init__(self, store):
        self.store = store
        self.task = self.active = None
        self.stop = threading.Event()
        self.closing = False

    def start(self):
        if not self.closing and _file(self.store).is_file() and (not self.task or self.task.done()):
            self.task = asyncio.create_task(self.run())

    async def close(self):
        self.closing = True
        self.stop.set()
        if self.task:
            await self.task
        publisher.close(self.store)

    def take(self):
        with transaction(self.store) as db:
            items = _rows(db)
            for row in items:
                if row['status']=='uploading':
                    put(db, row, status='failed', message='Upload was interrupted. Check YouTube Studio and retry.')
            queue = [row for row in reversed(items) if row['status']=='queued']
            if not queue or self.closing:
                return None
            item = min(queue, key=lambda r:r['publish_at'] or 'z')
            self.stop.clear()
            self.active = item['id']
            put(db, item, status='uploading', message='Checking export and destination.')
            return item

    async def run(self):
        while not self.closing:
            item = await asyncio.to_thread(self.take)
            if not item:
                # A confirmation can arrive during the last database read.
                self.task = None
                if not self.closing and any(r['status']=='queued' for r in rows(self.store)):
                    self.start()
                break
            try:
                await asyncio.to_thread(self.transfer, item)
            finally:
                self.active = None

    def transfer(self, item):
        key = item['id']

        def update(**changes):
            with transaction(self.store) as db:
                row = current(db, key)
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
            _, path = media(self.store, key)
            if digest(path) != item['digest']:
                raise publisher.PublishError('The exported file changed after review. Export and review a new copy.')
            for attempt in range(3):
                try:
                    when = _when(item['publish_at'])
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
            update(status='failed', message='Stopped. Check YouTube Studio before retrying.')
        except (publisher.PublishError, HTTPException) as exc:
            update(status='failed', message=str(exc.detail if isinstance(exc, HTTPException) else exc))
        except Exception:
            update(status='failed', message='Upload interrupted. Check the channel in YouTube Studio before retrying.')

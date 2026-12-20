"""Review locally observed events against a finished show recording."""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from contextlib import closing
from datetime import datetime
import json
from math import isfinite
import sqlite3
from threading import RLock
from time import time
from typing import Annotated

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import Field

from .launchpad_activity import _donations
from .launchpad_network import desktop
from .show_highlights import _timeline
from .storage import new_id
from .stream_intelligence import Strict

router = APIRouter(prefix='/api/production/show-recap', tags=['Show recap'])
Identifier = Annotated[str, Field(pattern=r'^[a-f0-9]{32}$')]
EventId = Annotated[str, Field(pattern=r'^[A-Za-z0-9_:-]{1,120}$')]
BUCKET_SECONDS = 30
FLUSH_SECONDS = 15
AUDIENCE_INTERVAL = 75
AUDIENCE_PLATFORMS = {'twitch': 'Twitch', 'kick': 'Kick', 'youtube': 'YouTube'}
SCHEMA = """
CREATE TABLE IF NOT EXISTS observations (
    show TEXT, kind TEXT, id TEXT, stamp REAL, body TEXT, PRIMARY KEY (show, kind, id)
);
CREATE TABLE IF NOT EXISTS windows (
    source TEXT PRIMARY KEY, opened REAL, closed REAL, pauses TEXT
);
CREATE TABLE IF NOT EXISTS matches (
    show TEXT PRIMARY KEY, source TEXT, show_at REAL, media_at REAL
);
CREATE TABLE IF NOT EXISTS checklist (
    show TEXT, id TEXT, title TEXT, event TEXT, origin TEXT,
    done INTEGER DEFAULT 0, stamp REAL, PRIMARY KEY (show, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS followup_origin ON checklist(show, origin) WHERE origin IS NOT NULL;
"""


class Followup(Strict):
    title: str = Field(min_length=1, max_length=160)
    event_id: EventId | None = None
    origin: EventId | None = None


class FollowupState(Strict):
    done: bool


class RecordingMatch(Strict):
    source: Identifier
    show_at: float = Field(ge=0, le=86400, allow_inf_nan=False)
    media_at: float = Field(ge=0, le=86400, allow_inf_nan=False)


def timestamp(value):
    try:
        date = datetime.fromisoformat(value)
        return date.timestamp() if date.tzinfo else None
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def viewer_count(value):
    if isinstance(value, str) and value.isascii() and value.isdecimal() and len(value) <= 9:
        value = int(value)
    return value if type(value) is int and 0 <= value <= 100_000_000 else None


def show_bounds(show):
    return timestamp(show['started_at']), timestamp(show['ended_at']) or time()


def video_clock(when, window, duration):
    if not window or not window['opened'] <= when <= window['closed']:
        return None
    elapsed = when - window['opened']
    for start, end in window['pauses']:
        if start <= when < end:
            return None
        if end <= when:
            elapsed -= end - start
    return round(max(0., min(elapsed, duration)), 3) if -.25 <= elapsed <= duration + .5 else None


def present_source(store, key):
    from .studio_video import get_source
    try:
        _, recording = get_source(store, key)
        seconds = recording['duration']
        if not isfinite(seconds) or seconds <= 0:
            return None
        return {name:recording[name] for name in ('id', 'name', 'duration', 'media_url')}
    except (HTTPException, OSError, KeyError, ValueError, TypeError):
        return None


class ShowRecapStore:
    def __init__(self, state):
        self.state = state
        self.path = state.store.root / 'show-recap.sqlite3'
        self.lock = RLock()
        self.pending = []
        self.chat_counts = {}
        self.chat_ids = OrderedDict()
        self.recordings = OrderedDict()
        self.last_output = None
        self.audience_lock = asyncio.Lock()
        self.audience_cache = (float('-inf'), {})
        self.last_audience = None
        self.listening_for = None
        self.changed = asyncio.Event()
        self.loop = None
        self.task = None

    def connect(self):
        db = sqlite3.connect(self.path, timeout=4.)
        db.row_factory = sqlite3.Row
        db.executescript(SCHEMA)
        return db

    def start(self):
        self.loop = asyncio.get_running_loop()
        self.state.integrations.launchpad_feed.recap_chat = self.chat
        self.state.chatbot_tools.recap_poll = self.poll
        self.task = asyncio.create_task(self.capture(), name='mymio-show-recap')

    async def close(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        await asyncio.to_thread(self.flush)

    def wake(self):
        if self.loop and not self.loop.is_closed():
            self.loop.call_soon_threadsafe(self.changed.set)

    def current(self):
        return _timeline(self.state.store)['active']

    def chat(self, row):
        active = self.current()
        if not active:
            return
        stamp = timestamp(row['created_at'])
        if stamp is None:
            return
        data = _timeline(self.state.store)
        show = next((item for item in data['shows'] if item['id']==active),None)
        started = timestamp(show['started_at']) if show else None
        when = time()
        if started is None or stamp < started or stamp > when + 15:
            return
        start = started + int((min(stamp, when) - started) / BUCKET_SECONDS)*BUCKET_SECONDS
        with self.lock:
            if row['id'] in self.chat_ids:
                return
            self.chat_ids[row['id']] = True
            if len(self.chat_ids) > 4096:
                self.chat_ids.popitem(last=False)
            key = (active, start, row['platform'])
            self.chat_counts[key] = self.chat_counts.get(key, 0) + 1
            if len(self.chat_counts) > 2000:
                self.chat_counts.pop(next(iter(self.chat_counts)))

    def poll(self, poll):
        if active := self.current():
            body = {name:poll[name] for name in ('title', 'choices', 'platform')}
            self.add(active, 'poll', poll['id'], time(), body)

    def add(self, show, kind, identifier, stamp, body):
        with self.lock:
            self.pending.append((show, kind, identifier, stamp, json.dumps(body, ensure_ascii=False)))
            if len(self.pending) > 800:
                self.pending.pop(0)

    def flush(self):
        with self.lock:
            if not (self.pending or self.chat_counts):
                return
            rows = self.pending + [(show, 'chat', new_id(), start, json.dumps({'platform': platform, 'count': count}))
                                   for (show,start,platform),count in self.chat_counts.items()]
            shows = {row['id'] for row in _timeline(self.state.store)['shows']}
            with closing(self.connect()) as db, db:
                db.executemany('INSERT OR IGNORE INTO observations VALUES (?, ?, ?, ?, ?)', rows)
                omitted = {row[0] for row in db.execute('SELECT DISTINCT show FROM observations')} - shows
                db.executemany('DELETE FROM observations WHERE show = ?', [(row,) for row in omitted])
                for table in ('checklist', 'matches'):
                    db.executemany(f'DELETE FROM {table} WHERE show = ?', [(row,) for row in omitted])
            self.pending.clear()
            self.chat_counts.clear()

    async def capture(self):
        while True:
            self.changed.clear()
            active = self.current()
            if active != self.listening_for:
                try:
                    async with asyncio.timeout(5):
                        await self.state.chatbot_live.refresh_listeners()
                        self.listening_for = active
                except (TimeoutError, HTTPException, OSError, RuntimeError):
                    pass
            try:
                async with asyncio.timeout(5):
                    await self.sample_outputs()
            except (TimeoutError, OSError, RuntimeError):
                pass
            if active and (self.last_audience is None or self.last_audience[0] != active
                           or time()-self.last_audience[1] >= AUDIENCE_INTERVAL):
                self.last_audience = (active, time())
                try:
                    async with asyncio.timeout(6):
                        await self.sample_audience(active)
                except (HTTPException, TimeoutError, OSError, RuntimeError):
                    pass
            try:
                await asyncio.to_thread(self.flush)
            except (OSError, sqlite3.Error):
                # Keep the bounded batch for the next attempt. A full disk must
                # not interrupt the provider, poll or recording event streams.
                pass
            try:
                await asyncio.wait_for(self.changed.wait(), FLUSH_SECONDS)
            except TimeoutError:
                pass

    async def sample_outputs(self):
        active = self.current()
        if not active:
            self.last_output = None
            return
        outputs = self.state.broadcast_outputs
        sample = await outputs.obs()
        if self.current() != active:
            return
        stamp = time()
        status = sample['status']
        prior = self.last_output[1] if self.last_output and self.last_output[0]==active else None
        previous_destinations = self.last_output[2] if prior is not None else {}
        if status in ('sending', 'reconnecting'):
            if sample['dropped_frames'] is not None:
                self.add(active, 'output_sample', new_id(), stamp, {'frames':sample['dropped_frames'],'duration':sample['duration_ms']})
            if status == 'reconnecting' and prior != status:
                self.add(active, 'output', new_id(), stamp, {'title':'OBS output was reconnecting'})
        elif prior in ('sending', 'reconnecting'):
            label = 'OBS connection disappeared' if status in ('disconnected', 'unknown') else 'OBS stopped sending'
            self.add(active, 'output', new_id(), stamp, {'title':label})
        destinations = {}
        for item in outputs.destinations():
            status_at_destination = item['status']
            identifier = str(item['id'])
            destinations[identifier] = status_at_destination
            old = previous_destinations.get(identifier)
            if status_at_destination!='unknown' and status_at_destination!=old:
                label = item.get('name') or item.get('platform') or 'Destination'
                self.add(active, 'output', new_id(), stamp, {'title':f'{label} · {status_at_destination}'})
        self.last_output = active, status, destinations

    async def audience_counts(self):
        async with self.audience_lock:
            stamp, counts = self.audience_cache
            if time()-stamp < 50:
                return counts
            counts = await self._read_audience_counts()
            self.audience_cache = (time(), counts)
            return counts

    async def _read_audience_counts(self):
        controls = self.state.launchpad

        async def twitch():
            if controls.twitch.status().get('capabilities', {}).get('stream_preview'):
                stream = (await controls.twitch.execute('twitch_stream', {}))['stream']
                if stream['live']:
                    return viewer_count(stream['viewer_count'])

        async def kick():
            session = controls.kick._current()
            if session and 'channel:read' in session.scopes:
                response = await controls.kick._api(session, 'GET', '/channels', {'broadcaster_user_id':session.user_id})
                row = next((item for item in response.get('data',[]) if item.get('broadcaster_user_id')==session.user_id),{})
                stream = row.get('stream') or {}
                if stream.get('is_live') is True:
                    return viewer_count(stream.get('viewer_count'))

        async def youtube():
            session = controls.youtube._current()
            if session and session.video_id and session.chat_id:
                video = session.video_id
                response = await controls.youtube._api(session,'GET','videos',{'id':video,'part':'liveStreamingDetails,snippet',
                    'fields':'items(id,snippet(channelId),liveStreamingDetails(concurrentViewers,actualStartTime,actualEndTime))'})
                if controls.youtube._current() is not session or session.video_id != video:
                    return None
                row = next((item for item in response.get('items',[]) if item.get('id')==video
                            and (item.get('snippet') or {}).get('channelId')==session.owner),{})
                live = row.get('liveStreamingDetails') or {}
                if live.get('actualStartTime') and not live.get('actualEndTime'):
                    return viewer_count(live.get('concurrentViewers'))

        counts = await asyncio.gather(twitch(),kick(),youtube(),return_exceptions=True)
        return {platform:count for platform,count in zip(AUDIENCE_PLATFORMS,counts) if type(count) is int}

    async def sample_audience(self, active):
        counts = await self.audience_counts()
        if self.current() != active:
            return
        for platform, count in counts.items():
            self.add(active,'viewer_sample',new_id(),time(),{'platform':platform,'count':count})

    def recording_event(self, key, phase):
        if not key:
            return
        now = time()
        if phase == 'OBS_WEBSOCKET_OUTPUT_STARTED':
            self.recordings[key] = {'opened':now, 'closed':None, 'pauses':[]}
            if len(self.recordings) > 20:
                self.recordings.popitem(last=False)
        elif current := self.recordings.get(key):
            pauses = current['pauses']
            if phase == 'OBS_WEBSOCKET_OUTPUT_PAUSED' and (not pauses or pauses[-1][1] is not None):
                pauses.append([now,None])
            elif phase in ('OBS_WEBSOCKET_OUTPUT_RESUMED', 'OBS_WEBSOCKET_OUTPUT_STOPPED'):
                if pauses and pauses[-1][1] is None:
                    pauses[-1][1] = now
                if phase == 'OBS_WEBSOCKET_OUTPUT_STOPPED':
                    current['closed'] = now

    def bind(self, identifier, key):
        window = self.recordings.get(key)
        if not window or not window['closed']:
            return
        if not any(start<=window['closed'] and end>=window['opened']
                   for start,end in map(show_bounds,_timeline(self.state.store)['shows'])):
            return
        with closing(self.connect()) as db, db:
            db.execute('INSERT OR REPLACE INTO windows VALUES (?, ?, ?, ?)',
                       (identifier,window['opened'],window['closed'],json.dumps(window['pauses'])))
            db.execute('DELETE FROM windows WHERE source IN (SELECT source FROM windows ORDER BY closed DESC LIMIT -1 OFFSET 100)')

    def require_show(self, identifier):
        show = next((row for row in _timeline(self.state.store)['shows'] if row['id']==identifier),None)
        if not show:
            raise HTTPException(404, 'This show timeline is no longer available.')
        return show

    def detail(self, identifier):
        store = self.state.store
        show = self.require_show(identifier)
        start, end = show_bounds(show)
        self.flush()
        with closing(self.connect()) as db:
            windows = [{**row, 'pauses':json.loads(row['pauses'])} for row in db.execute(
                'SELECT * FROM windows WHERE closed >= ? AND opened <= ? ORDER BY opened', (start, end))]
            observations = [dict(row) | json.loads(row['body']) for row in db.execute(
                'SELECT kind, id, stamp, body FROM observations WHERE show = ? ORDER BY stamp', (identifier,))]
            manual = db.execute('SELECT * FROM matches WHERE show = ?', (identifier,)).fetchone()
            checklist = self.checklist(db, identifier)
        markers = [row for row in _timeline(store)['markers'] if row['show_id'] == identifier]
        sources = {}
        for key in dict.fromkeys([win['source'] for win in windows]+[row['source_id'] for row in markers]+[manual and manual['source']]):
            if key and (source:=present_source(store, key)):
                sources[key] = source

        clock_windows = {row['source']:row for row in windows}
        events = []
        def event(kind, key, when, title, description='', exact=None, seconds=None):
            if when is None or not start <= when <= end:
                return
            clips = {}
            for source, meta in sources.items():
                if exact == source and seconds is not None:
                    position = seconds if 0 <= seconds <= meta['duration'] + .5 else None
                elif source in clock_windows:
                    position = video_clock(when, clock_windows[source], meta['duration'])
                elif manual and manual['source'] == source:
                    position = when - start - manual['show_at'] + manual['media_at']
                else:
                    position = None
                if position is not None and 0 <= position <= meta['duration'] + .5:
                    clips[source] = round(min(meta['duration'], position), 3)
            events.append({'id':f'{kind}:{key}', 'kind':kind, 'title':title, 'description':description,
                           'show_seconds':round(when-start, 3), 'recordings':clips})

        for marker in markers:
            seconds = 0. if marker['full_replay'] else marker['recording_seconds']
            event('highlight', marker['id'], timestamp(marker['created_at']), marker['title'],
                  exact=marker['source_id'], seconds=seconds)

        donations = 0
        for tip in _donations(store.data.get('donations', ())):
            when = timestamp(tip['created_at'])
            if when is not None and start <= when <= end:
                amount = f'{tip["amount"]:g} {tip["currency"]}' if tip['amount'] is not None and tip['currency'] else ''
                event('tip',tip['id'],when,f'Tip from {tip["user"] or "a viewer"}',amount)
                donations += 1

        chat = {}
        output_samples = []
        peaks = {}
        polls = 0
        outputs = 0
        for row in observations:
            if row['kind'] == 'chat':
                count = chat.setdefault(row['stamp'],{})
                count[row['platform']] = count.get(row['platform'],0) + row['count']
            elif row['kind'] == 'output_sample':
                output_samples.append(row)
            elif row['kind'] == 'viewer_sample' and row['platform'] in AUDIENCE_PLATFORMS:
                prior = peaks.get(row['platform'])
                if prior is None or row['count'] > prior['count']:
                    peaks[row['platform']] = row
            elif row['kind'] == 'output':
                event('output',row['id'],row['stamp'],row['title'])
                outputs += 1
            elif row['kind'] == 'poll':
                choices = ' · '.join(f'{item["name"]} ({item["votes"]})' for item in row['choices'])
                event('poll',row['id'],row['stamp'],row['title'],choices)
                polls += 1
        for when, platforms in sorted(chat.items(),key=lambda item:sum(item[1].values()),reverse=True)[:6]:
            number = sum(platforms.values())
            if number >=3:
                event('chat',str(round(when-start,3)).replace('.','_'),when,f'{number} chat messages in 30 seconds',
                      ' · '.join(f'{platform.title()} ({count})' for platform,count in platforms.items()))
        for platform, peak in peaks.items():
            event('audience',peak['id'],peak['stamp'],f'{AUDIENCE_PLATFORMS[platform]} peak · {peak["count"]:,} viewers',
                  'Highest viewer count sampled during this show')
        events.sort(key=lambda row:row['show_seconds'])
        dropped = frame_delta(output_samples)
        return {'show':show,'recordings':list(sources.values()),'matched_source':manual['source'] if manual else None,
                'events':events,'checklist':checklist,
                'audience_peaks':{platform:peaks[platform]['count'] if platform in peaks else None for platform in AUDIENCE_PLATFORMS},
                'metrics':{'chat_messages':sum(sum(row.values()) for row in chat.values()) if chat else None,
                           'tips': donations or None, 'polls': polls or None,
                           'output_changes': outputs if outputs or output_samples else None,
                           'sampled_dropped_frames': dropped}}

    def match(self, identifier, body):
        show = self.require_show(identifier)
        start, end = show_bounds(show)
        source = present_source(self.state.store, body.source)
        if not source:
            raise HTTPException(404, 'That recording is no longer available in Studio.')
        if body.show_at > end-start or body.media_at >= source['duration']:
            raise HTTPException(422, 'Choose a time within both the show and the recording.')
        with closing(self.connect()) as db, db:
            db.execute('INSERT OR REPLACE INTO matches VALUES (?, ?, ?, ?)', (identifier,body.source,body.show_at,body.media_at))

    def checklist(self, db, identifier):
        return [{**row, 'done':bool(row['done'])} for row in db.execute(
            'SELECT id, title, event AS event_id, done FROM checklist WHERE show = ? ORDER BY stamp', (identifier,))]

    def save_followup(self, identifier, body):
        self.require_show(identifier)
        title = ' '.join(body.title.split())
        if not title:
            raise HTTPException(422, 'Enter a follow-up title.')
        with self.lock, closing(self.connect()) as db, db:
            rows = self.checklist(db, identifier)
            if (body.origin and db.execute('SELECT 1 FROM checklist WHERE show=? AND origin=?',(identifier,body.origin)).fetchone()
                    or body.event_id and any(row['event_id']==body.event_id and row['title']==title for row in rows)):
                return rows
            if len(rows) >= 80:
                raise HTTPException(409, 'Remove a follow-up before adding another item.')
            db.execute('INSERT INTO checklist VALUES (?, ?, ?, ?, ?, 0, ?)',
                       (identifier,new_id(),title,body.event_id,body.origin,time()))
            return self.checklist(db, identifier)


def frame_delta(rows):
    pairs = [(a,b) for a,b in zip(rows,rows[1:]) if a['duration'] is not None and b['duration'] is not None
             and 0 <= b['duration']-a['duration'] <= (b['stamp']-a['stamp'])*1000+2500
             and b['stamp']-a['stamp'] <= FLUSH_SECONDS*2 and b['frames']>=a['frames']]
    return round(sum(b['frames']-a['frames'] for a,b in pairs)) if pairs else None


def local(request, change=False):
    if not desktop(request) or change and request.headers.get('X-Mymio-Production-Tools') != '1':
        raise HTTPException(403, 'Open the recap on the Mymio computer.')
    return request.app.state.show_recap


def private(value):
    return JSONResponse(value, headers={'Cache-Control':'no-store'})


@router.get('')
def shows(request: Request):
    data = _timeline(local(request).state.store)
    return private({key:data[key] for key in ('active','shows')})


@router.get('/{identifier}')
def details(identifier: Identifier, request: Request):
    return private(local(request).detail(identifier))


@router.put('/{identifier}/match')
def match_recording(identifier: Identifier, body: RecordingMatch, request: Request):
    service = local(request, True)
    service.match(identifier, body)
    return private(service.detail(identifier))


@router.post('/{identifier}/checklist')
def add_followup(identifier: Identifier, body: Followup, request: Request):
    return private({'checklist':local(request, True).save_followup(identifier,body)})


@router.patch('/{identifier}/checklist/{item}')
def check_followup(identifier: Identifier, item: Identifier, body: FollowupState, request: Request):
    service = local(request, True)
    service.require_show(identifier)
    with closing(service.connect()) as db, db:
        if not db.execute('UPDATE checklist SET done=? WHERE show=? AND id=?',(body.done,identifier,item)).rowcount:
            raise HTTPException(404, 'That follow-up has already been removed.')
        return private({'checklist':service.checklist(db,identifier)})


@router.delete('/{identifier}/checklist/{item}')
def remove_followup(identifier: Identifier, item: Identifier, request: Request):
    service = local(request, True)
    service.require_show(identifier)
    with closing(service.connect()) as db, db:
        db.execute('DELETE FROM checklist WHERE show=? AND id=?',(identifier,item))
        return private({'checklist':service.checklist(db,identifier)})

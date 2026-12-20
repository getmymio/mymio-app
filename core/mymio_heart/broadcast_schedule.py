"""Local production calendar, reusable show presets and explicit broadcast scheduling."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from importlib.util import find_spec
import json
import logging
from typing import Annotated, Literal
from zoneinfo import TZPATH, ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import Field, StringConstraints, field_validator, model_validator

from .broadcast_event_providers import availability, create_hosted, create_twitch, create_youtube, is_uuid, restream_options
from .broadcast_playlist import OBSPlaylist, PlaylistStopped, available_videos, managed_video, preflight
from .cue_show_setup import inspect_show
from .launchpad_network import desktop
from .storage import new_id
from .stream_intelligence import Strict
from .voice_import_files import atomic_json


router = APIRouter(prefix='/api/broadcast-schedule', tags=['Scheduled shows'])
log = logging.getLogger(__name__)
Identifier = Annotated[str, StringConstraints(pattern=r'^[a-f0-9]{32}$')]
Scene = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=140)]
BUSY = {'armed', 'playing', 'stopping'}


def utcnow():
    return datetime.now(timezone.utc)


def stamp(value):
    return value.astimezone(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')


def parse_time(value):
    return datetime.fromisoformat(value)


class Clip(Strict):
    id: Identifier
    kind: Literal['recording', 'export', 'vertical']


class Show(Strict):
    title: Title
    description: str = Field(default='', max_length=3000)
    plan_id: Identifier | None = None
    opening_scene: Scene | None = None
    minutes: int = Field(default=60, ge=1, le=240, strict=True)
    clips: list[Clip] = Field(default_factory=list, max_length=25)

    @field_validator('title')
    @classmethod
    def one_line(cls, value):
        if any(ord(char) < 32 for char in value):
            raise ValueError('Enter a title on one line.')
        return value


class EventInput(Show):
    scheduled_at: datetime
    timezone: str = Field(default='UTC', min_length=1, max_length=64, pattern=r'^[A-Za-z0-9_+/-]+$')
    revision: int | None = Field(default=None, ge=1, strict=True)

    @field_validator('scheduled_at', mode='before')
    @classmethod
    def aware_time(cls, value):
        try:
            value = parse_time(value) if isinstance(value, str) else value
        except ValueError:
            raise ValueError('Enter the date, time and time zone of this show.') from None
        if not isinstance(value, datetime) or value.utcoffset() is None:
            raise ValueError('Include a time zone for this show.')
        return value

    @field_validator('timezone')
    @classmethod
    def known_timezone(cls, value):
        # The local calendar uses the offset supplied with the actual timestamp.
        # Windows can provide the browser zone without a Python timezone database.
        if not TZPATH and find_spec('tzdata') is None:
            return value
        try:
            ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError):
            raise ValueError('Choose a recognized time zone.') from None
        return value


class PresetInput(Show):
    name: Title


class ArmInput(Strict):
    scene: Scene
    expected_program: Scene
    late: Literal['skip', 'within_5m'] = 'skip'
    confirm: Literal[True]

    @model_validator(mode='after')
    def separate_scene(self):
        if self.scene == self.expected_program:
            raise ValueError('Choose a separate OBS scene for the playlist.')
        return self


class PublishInput(Strict):
    provider: Literal['youtube', 'twitch', 'restream']
    confirm: Literal[True]
    visibility: Literal['private', 'unlisted', 'public'] = 'private'
    made_for_kids: bool = Field(default=False, strict=True)
    announce: bool = Field(default=False, strict=True)
    platform_title: Title | None = None
    existing_youtube: str | None = Field(default=None, min_length=11, max_length=512)
    restream_file: str | None = Field(default=None, max_length=36)
    destinations: list[Annotated[int, Field(ge=1, le=2**53-1, strict=True)]] = Field(default_factory=list, max_length=8)

    @model_validator(mode='after')
    def hosted_destination(self):
        if self.existing_youtube and (self.provider!='youtube' or self.platform_title):
            raise ValueError('Link an existing YouTube event as-is, or schedule a new event with its own title.')
        if self.platform_title and any(ord(char)<32 for char in self.platform_title):
            raise ValueError('Enter the platform title on one line.')
        if self.provider == 'restream' and (not is_uuid(self.restream_file) or not self.destinations or
                                             len(set(self.destinations)) != len(self.destinations)):
            raise ValueError('Choose one Restream Storage video and at least one distinct destination.')
        return self


class BroadcastSchedule:
    def __init__(self, state):
        self.state = state
        self.path = state.store.root / 'broadcast-schedule.json'
        self.lock = asyncio.Lock()
        self.wake = asyncio.Event()
        self.runner = None
        self.playback_task = None
        self.playback = None
        self.provider_tasks = set()
        self.closing = False
        self.events = {}
        self.presets = {}
        try:
            saved = json.loads(self.path.read_text('utf-8'))
            self.events = {row['id']: row for row in saved['events']}
            self.presets = {row['id']: row for row in saved['presets']}
        except FileNotFoundError:
            pass
        except (ValueError, OSError, KeyError, TypeError):
            log.warning('Broadcast schedule could not be read.', exc_info=True)
            # A damaged file cannot be replaced by the first edit.
            self.closing = True

    def lookup(self, identifier):
        row = self.events.get(identifier)
        if row is None:
            raise HTTPException(404, 'This scheduled show is no longer available.')
        return row

    def plans(self):
        service = getattr(self.state, 'cue_cards', None)
        return service.data['plans'] if service else []

    def show_snapshot(self):
        obs = self.state.obs
        return {'events': sorted(self.events.values(), key=lambda row: row['scheduled_at']),
                'presets': list(self.presets.values()), 'plans': [{'id': row['id'], 'title': row['title']} for row in self.plans()],
                'providers': availability(self.state), 'obs': {'connected': obs.status == 'connected',
                    'scenes': list(obs.scenes), 'program': obs.scene}, 'writable': not self.closing, 'server_time': stamp(utcnow())}

    async def commit(self, events=None, presets=None):
        if self.closing and asyncio.current_task() is not self.playback_task and asyncio.current_task() not in self.provider_tasks:
            raise HTTPException(503, 'Mymio cannot save the schedule now. Reopen Mymio and check the local data folder.')
        events = self.events if events is None else events
        presets = self.presets if presets is None else presets
        try:
            # This file is bounded by the event and preset caps. Keep the atomic write and
            # its in-memory update together so a client disconnect cannot desynchronize them.
            atomic_json(self.path, {'events': list(events.values()), 'presets': list(presets.values())})
        except OSError:
            raise HTTPException(503, 'Mymio could not save the schedule. Check local storage and try again.') from None
        self.events, self.presets = events, presets
        self.wake.set()

    async def update(self, row, **patch):
        changed = {**row, **patch, 'revision': row['revision'] + 1}
        await self.commit(events={**self.events, row['id']: changed})
        return changed

    def verify_show(self, data):
        if data['plan_id'] and not any(plan['id'] == data['plan_id'] for plan in self.plans()):
            raise HTTPException(422, 'Choose a saved show plan in Cue Cards.')
        videos = [managed_video(self.state.store, clip) for clip in data['clips']]
        if sum(video['duration'] for video in videos) > 14400:
            raise HTTPException(422, 'Keep this playlist to four hours or less.')

    async def save(self, payload, identifier=None):
        scheduled = payload.scheduled_at.astimezone(timezone.utc)
        if not utcnow() < scheduled <= utcnow() + timedelta(days=365*3):
            raise HTTPException(422, 'Choose a show time in the future within the next three years.')
        async with self.lock:
            row = self.lookup(identifier) if identifier is not None else None
            if row and (row['revision'] != payload.revision or row['status'] in BUSY or row['external']):
                raise HTTPException(409, 'This show changed, is armed, or already has a platform event. Refresh it or make a copy.')
            if row is None and len(self.events) >= 120:
                raise HTTPException(409, 'Remove a past show before adding another.')
            fields = payload.model_dump(exclude={'revision', 'scheduled_at'})
            await asyncio.to_thread(self.verify_show, fields)
            fields.update(scheduled_at=stamp(scheduled), ends_at=stamp(scheduled + timedelta(minutes=payload.minutes)),
                          status='planned', message=None, armed=None, current_item=None)
            if row:
                return await self.update(row, **fields)
            row = {**fields, 'id': new_id(), 'revision': 1, 'external': {}}
            await self.commit(events={**self.events, row['id']: row})
            return row

    async def save_preset(self, payload):
        fields = payload.model_dump()
        async with self.lock:
            previous = next((row for row in self.presets.values() if row['name'].casefold() == payload.name.casefold()), None)
            if not previous and len(self.presets) >= 30:
                raise HTTPException(409, 'Remove one of your saved presets before adding another.')
            await asyncio.to_thread(self.verify_show, fields)
            row = {**fields, 'id': previous['id'] if previous else new_id()}
            await self.commit(presets={**self.presets, row['id']: row})
            return row

    async def arm(self, identifier, payload):
        config = payload.model_dump(exclude={'confirm'})
        async with self.lock:
            row = self.lookup(identifier)
            if not row['clips'] or row['status'] in BUSY or parse_time(row['scheduled_at']) <= utcnow():
                raise HTTPException(409, 'Choose a future show with a video playlist before arming playback.')
            if 'restream' in row['external']:
                raise HTTPException(409, 'This show already has a hosted Restream video. Use a separate show for local playback.')
            await asyncio.to_thread(self.verify_show, row)
            async with self.state.obs.commands:
                _, collection = await preflight(self.state.obs, config)
            return await self.update(row, status='armed', armed={**config, 'collection': collection}, current_item=None,
                                     message='OBS playback is armed. Start the output and leave the selected program scene on screen.')

    async def cancel(self, identifier):
        async with self.lock:
            row = self.lookup(identifier)
            if row['status'] == 'armed':
                return await self.update(row, status='cancelled', message='Scheduled OBS playback was cancelled.', armed=None)
            if row['status'] in {'playing', 'stopping'} and self.playback and self.playback.row['id'] == identifier:
                self.playback.stop.set()
                return await self.update(row, status='stopping', message='Stopping the playlist and restoring the previous OBS scene.')
            raise HTTPException(409, 'There is no pending or active OBS playlist for this show.')

    async def remove(self, identifier, *, preset=False):
        async with self.lock:
            data = self.presets if preset else self.events
            if identifier not in data:
                raise HTTPException(404, 'This saved item no longer exists.')
            if not preset and (data[identifier]['status'] in BUSY or any(v['status'] == 'publishing' for v in data[identifier]['external'].values())):
                raise HTTPException(409, 'Finish or cancel the active work before removing its local entry.')
            remaining = {key: row for key, row in data.items() if key != identifier}
            await self.commit(**({'presets': remaining} if preset else {'events': remaining}))

    async def publish(self, identifier, spec):
        if self.closing:
            raise HTTPException(503, 'The schedule service is closing.')
        task = asyncio.create_task(self._publish(identifier, spec), name='mymio-schedule-provider')
        self.provider_tasks.add(task)
        task.add_done_callback(self._provider_done)
        return await asyncio.shield(task)

    def _provider_done(self, task):
        self.provider_tasks.discard(task)
        if not task.cancelled():
            task.exception()

    async def _publish(self, identifier, spec):
        provider = spec.provider
        async with self.lock:
            row = self.lookup(identifier)
            if provider in row['external'] or parse_time(row['scheduled_at']) <= utcnow() + timedelta(seconds=30):
                raise HTTPException(409, 'Check the existing event or choose a later time before publishing.')
            if provider == 'restream' and row['status'] in BUSY:
                raise HTTPException(409, 'Cancel OBS playback before scheduling this hosted video.')
            if provider == 'twitch' and row['minutes'] < 30:
                raise HTTPException(422, 'Twitch schedule events need at least 30 minutes.')
            if not availability(self.state)[provider]:
                raise HTTPException(403, 'Connect this platform with scheduling permission first.')
            await self.update(row, external={**row['external'], provider: {'status': 'publishing'}})

        async def acknowledge(data):
            async with self.lock:
                latest = self.lookup(identifier)
                return await self.update(latest, external={**latest['external'], provider: data})

        try:
            publish_row = {**row, 'title':spec.platform_title} if spec.platform_title else row
            if provider == 'youtube':
                result = await create_youtube(self.state, publish_row, spec)
            elif provider == 'twitch':
                result = await create_twitch(self.state, publish_row)
            else:
                result = await create_hosted(self.state, publish_row, spec, acknowledge)
            if spec.platform_title:
                result = {**result,'title':spec.platform_title}
        except (HTTPException, OSError, TimeoutError) as error:
            async with self.lock:
                latest = self.lookup(identifier)
                saved = latest['external'][provider]
                if saved.get('id'):
                    # Restream already confirmed creation and may have confirmed destinations.
                    result = {**saved, 'status': 'partial'}
                elif isinstance(error, HTTPException) and error.status_code in {400, 401, 403, 404, 409, 422, 429}:
                    external = {key: value for key, value in latest['external'].items() if key != provider}
                    await self.update(latest, external=external)
                    raise error
                else:
                    result = {'status': 'unknown'}
        return await acknowledge(result)

    async def start(self):
        if self.closing or self.runner is not None:
            return
        async with self.lock:
            events = {}
            for identifier, row in self.events.items():
                patch = {}
                if row['status'] in {'playing', 'stopping'}:
                    patch.update(status='interrupted', armed=None, message='Mymio closed during playback. Check the program in OBS. Playback will not restart automatically.')
                if any(item['status'] == 'publishing' for item in row['external'].values()):
                    patch['external'] = {name: {'status': 'unknown'} if item['status'] == 'publishing' else item
                                         for name, item in row['external'].items()}
                events[identifier] = {**row, **patch, 'revision': row['revision'] + int(bool(patch))}
            if events != self.events:
                await self.commit(events=events)
        self.runner = asyncio.create_task(self._loop(), name='mymio-broadcast-schedule')

    async def _loop(self):
        while not self.closing:
            self.wake.clear()
            try:
                delay = await self.tick()
            except HTTPException:
                log.exception('The local broadcast schedule could not update.')
                delay = 15
            try:
                await asyncio.wait_for(self.wake.wait(), delay)
            except TimeoutError:
                continue

    async def tick(self):
        async with self.lock:
            current = utcnow()
            delay = 60.
            for row in sorted(self.events.values(), key=lambda item: item['scheduled_at']):
                if row['status'] != 'armed':
                    continue
                remaining = (parse_time(row['scheduled_at']) - current).total_seconds()
                if remaining > 0:
                    return min(delay, remaining)
                allowed = 300 if row['armed']['late'] == 'within_5m' else 30
                if -remaining > allowed:
                    await self.update(row, status='missed', armed=None, message='Mymio missed the start window. Choose a new time to play this playlist.')
                elif self.playback is not None:
                    await self.update(row, status='missed', armed=None, message='Another scheduled playlist was already playing. Choose a new time.')
                else:
                    row = await self.update(row, status='playing', message='Checking the OBS output and playlist scene.')
                    async def report(index, count, identifier=row['id']):
                        async with self.lock:
                            active = self.lookup(identifier)
                            if active['status'] == 'playing':
                                await self.update(active, current_item=index, message=f'Playing video {index} of {count}.')
                    self.playback = OBSPlaylist(self.state, row, report)
                    self.playback_task = asyncio.create_task(self._play(self.playback), name='mymio-scheduled-obs-playlist')
            return delay

    async def _play(self, playback):
        status, message = 'complete', 'The playlist finished and returned to the previous OBS scene.'
        try:
            await playback.play()
        except PlaylistStopped:
            status, message = 'cancelled', 'The playlist stopped. OBS retained control of the live output.'
        except HTTPException as error:
            status, message = 'failed', str(error.detail)
        except (OSError, TimeoutError):
            status, message = 'failed', 'Mymio could not finish OBS playback. Check the program scene and video files.'
        except asyncio.CancelledError:
            status, message = 'interrupted', 'Playback was interrupted. Check the current scene in OBS.'
            raise
        except Exception:
            log.exception('Scheduled OBS playlist stopped unexpectedly.')
            status, message = 'failed', 'The playlist stopped unexpectedly. Check the scene and video files in OBS.'
        finally:
            async with self.lock:
                self.playback = None
                try:
                    await self.update(self.lookup(playback.row['id']), status=status, message=message, armed=None)
                finally:
                    self.playback_task = None
                activity = getattr(self.state, 'activity', None)
                if activity:
                    activity.emit(category='streamer', event='scheduled_playlist_' + status, message=message,
                                  operation_id='scheduled-show:' + playback.row['id'])

    async def close(self):
        self.closing = True
        self.wake.set()
        if self.playback:
            self.playback.stop.set()
        tasks = [task for task in (self.runner, self.playback_task, *self.provider_tasks) if task is not None]
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)


def service(request, *, write=False):
    if not desktop(request) or write and request.headers.get('x-mymio-broadcast-schedule') != '1':
        raise HTTPException(403, 'Open the broadcast schedule on the Mymio computer.')
    return request.app.state.broadcast_schedule


@router.get('')
def snapshot(request: Request):
    return JSONResponse(service(request).show_snapshot(), headers={'Cache-Control': 'no-store'})


@router.get('/videos')
def videos(request: Request):
    return {'videos': available_videos(service(request).state.store)}


@router.get('/restream')
async def hosted_options(request: Request):
    return await restream_options(service(request).state)


@router.post('/events', status_code=201)
async def add_event(payload: EventInput, request: Request):
    return await service(request, write=True).save(payload)


@router.put('/events/{identifier}')
async def edit_event(identifier: Identifier, payload: EventInput, request: Request):
    return await service(request, write=True).save(payload, identifier)


@router.delete('/events/{identifier}')
async def remove_event(identifier: Identifier, request: Request):
    await service(request, write=True).remove(identifier)
    return {'removed': True}


@router.post('/presets')
async def save_preset(payload: PresetInput, request: Request):
    return await service(request, write=True).save_preset(payload)


@router.delete('/presets/{identifier}')
async def remove_preset(identifier: Identifier, request: Request):
    await service(request, write=True).remove(identifier, preset=True)
    return {'removed': True}


@router.get('/events/{identifier}/review')
async def review_event(identifier: Identifier, request: Request):
    current = service(request)
    row = current.lookup(identifier)
    plan = next((item for item in current.plans() if item['id'] == row['plan_id']), None)
    review = await inspect_show(request.app, plan) if plan else {'messages': [], 'checklist': []}
    if row['plan_id'] and not plan:
        review['messages'].append('The Cue Cards plan was removed. Select a different plan.')
    obs = current.state.obs
    if row['opening_scene'] and not obs.status == 'connected':
        review['messages'].append('Connect OBS to check the saved opening scene.')
    elif row['opening_scene'] and row['opening_scene'] not in obs.scenes:
        review['messages'].append('The saved opening scene is missing in OBS.')
    try:
        await asyncio.to_thread(current.verify_show, {**row, 'plan_id': None})
    except HTTPException as error:
        review['messages'].append(str(error.detail))
    return review


@router.post('/events/{identifier}/arm')
async def arm_event(identifier: Identifier, payload: ArmInput, request: Request):
    return await service(request, write=True).arm(identifier, payload)


@router.post('/events/{identifier}/stop')
async def stop_event(identifier: Identifier, request: Request):
    return await service(request, write=True).cancel(identifier)


@router.post('/events/{identifier}/publish')
async def publish_event(identifier: Identifier, payload: PublishInput, request: Request):
    return await service(request, write=True).publish(identifier, payload)

"""Local show plans and privately held questions for the operator."""

from __future__ import annotations

import asyncio
from copy import deepcopy
from datetime import datetime, timezone
from hashlib import sha256
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import Field, StringConstraints, field_validator, model_validator

from .cue_show_setup import ShowAction, ShowSetup, inspect_show, run_show_action, show_boards
from .launchpad_network import desktop
from .observability import observe
from .storage import new_id
from .stream_intelligence import Strict


router = APIRouter(prefix='/api/cue-cards', tags=['Private Cue Cards'])
DATA_KEY = 'cue_cards'
MAX_PLANS = 30
MAX_CUES = 60
MAX_QUESTIONS = 100
CHAT_PLATFORMS = frozenset(('twitch', 'kick', 'youtube'))
STALE = 'Cue Cards changed in another window. Refresh to see the latest show state.'
LOCAL_ONLY = 'Open Cue Cards in Mymio on this computer.'
Revision = Annotated[int, Field(ge=0)]
Identifier = Annotated[str, Field(pattern=r'^[a-zA-Z0-9_-]{1,80}$')]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
Scene = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)]
Question = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]


def _now():
    return datetime.now(timezone.utc).isoformat()


def _text(value, multiline=False):
    if value is not None and not all(char.isprintable() or (multiline and char in '\n\r\t\u200c\u200d') for char in value):
        raise ValueError('This field contains an unsupported control character.')
    return value


class CueInput(Strict):
    id: Identifier | None = None
    title: Title
    notes: Annotated[str, Field(max_length=2400)] = ''
    script: Annotated[str, Field(max_length=5000)] = ''
    seconds: Annotated[int, Field(ge=1, le=14400)] | None = None
    scene: Scene | None = None

    @field_validator('title', 'scene')
    @classmethod
    def single_line(cls, value):
        return _text(value)

    @field_validator('notes', 'script')
    @classmethod
    def notes_text(cls, value):
        return _text(value, multiline=True)


class PlanInput(Strict):
    revision: Revision
    id: Identifier | None = None
    title: Title
    cues: list[CueInput] = Field(min_length=1, max_length=MAX_CUES)
    setup: ShowSetup | None = None

    @field_validator('title')
    @classmethod
    def single_line(cls, value):
        return _text(value)

    @field_validator('cues')
    @classmethod
    def distinct_cues(cls, value):
        ids = [cue.id for cue in value if cue.id]
        if len(ids) != len(set(ids)):
            raise ValueError('Each cue must be listed only once in the show plan.')
        return value


class RunInput(Strict):
    revision: Revision
    action: Literal['start', 'next', 'previous', 'restart', 'end', 'retry_scene', 'reset_timer', 'set_scene_switching']
    plan_id: Identifier | None = None
    scene_switching: bool | None = None

    @model_validator(mode='after')
    def required_fields(self):
        if self.action == 'start' and self.plan_id is None:
            raise ValueError('Choose a show plan before starting.')
        if self.action == 'set_scene_switching' and self.scene_switching is None:
            raise ValueError('Choose whether cues can switch scenes.')
        return self


class QuestionInput(Strict):
    revision: Revision
    action: Literal['pin', 'add', 'answer', 'reopen', 'remove']
    id: Identifier | None = None
    text: Question | None = None

    @field_validator('text')
    @classmethod
    def question_text(cls, value):
        return _text(value, multiline=True)

    @model_validator(mode='after')
    def required_fields(self):
        if self.action == 'add' and self.text is None:
            raise ValueError('Enter the question to pin.')
        if self.action != 'add' and self.id is None:
            raise ValueError('Choose the question first.')
        return self


class PreferencesInput(Strict):
    revision: Revision
    moderator_pins: bool


class CueCards:
    def __init__(self, app):
        self.app = app
        self.store = app.state.store
        self.data = deepcopy(self.store.data.get(DATA_KEY) or {
            'revision': 0, 'plans': [], 'run': None, 'questions': [], 'moderator_pins': False,
        })
        self.lock = asyncio.Lock()
        self.tasks = set()
        self.closing = False
        self.scene_pending = False
        self.chat_refresh = None
        self.chat_dirty = False

    def snapshot(self):
        result = {key: deepcopy(self.data[key]) for key in ('revision', 'plans', 'run', 'questions', 'moderator_pins')}
        for item in result['questions']:
            item.pop('origin_id', None)
        run = result['run']
        if run and (run['scene_result'] or {}).get('status') == 'pending' and not self.scene_pending:
            run['scene_result'] = {'status': 'failed', 'message': 'Mymio restarted before confirming the scene. Check OBS before retrying.'}
        obs = self.app.state.obs
        connected = obs.status == 'connected'
        return {**result, 'obs': {'connected': connected, 'scenes': list(obs.scenes) if connected else []},
                'server_time': _now()}

    def wants_chat(self, platform):
        return platform in CHAT_PLATFORMS and not self.closing and (self.data['moderator_pins'] or self.data['run'] is not None)

    def allows_moderator_pins(self, platform):
        return platform in CHAT_PLATFORMS and not self.closing and self.data['moderator_pins']

    def recent_chat(self):
        feed = self.app.state.integrations.launchpad_feed
        return [{field: row[field] for field in ('id', 'user', 'text', 'platform', 'created_at')}
                for row in reversed(feed.chat.values()) if row['platform'] in CHAT_PLATFORMS][:60]

    async def close(self):
        self.closing = True
        if self.chat_refresh is not None:
            self.chat_refresh.cancel()
            await asyncio.gather(self.chat_refresh, return_exceptions=True)
        while self.tasks:
            await asyncio.gather(*list(self.tasks), return_exceptions=True)

    async def _own(self, action, *args):
        if self.closing:
            raise HTTPException(503, 'Mymio is closing. Open it again to use Cue Cards.')
        task = asyncio.create_task(action(*args), name='mymio-cue-cards')
        self.tasks.add(task)

        def done(finished):
            self.tasks.discard(finished)
            if not finished.cancelled():
                finished.exception()

        task.add_done_callback(done)
        return await asyncio.shield(task)

    def _write(self, updated):
        with self.store.lock:
            old = self.store.data.get(DATA_KEY)
            self.store.data[DATA_KEY] = updated
            try:
                self.store.save()
            except BaseException as error:
                if old is None:
                    self.store.data.pop(DATA_KEY, None)
                else:
                    self.store.data[DATA_KEY] = old
                if isinstance(error, OSError):
                    raise HTTPException(503, 'Mymio could not save Cue Cards. Check the local data folder and retry.') from None
                raise

    async def _commit(self, **changes):
        updated = {**self.data, **changes, 'revision': self.data['revision'] + 1}
        await asyncio.to_thread(self._write, updated)
        self.data = updated

    def _check(self, revision):
        if self.closing:
            raise HTTPException(503, 'Mymio is closing. Open it again to use Cue Cards.')
        if revision is not None and revision != self.data['revision']:
            raise HTTPException(409, STALE)

    def _plan(self, identifier):
        plan = next((plan for plan in self.data['plans'] if plan['id'] == identifier), None)
        if plan is None:
            raise HTTPException(404, 'That show plan no longer exists.')
        return plan

    def _editable(self, identifier):
        if (self.data['run'] or {}).get('plan_id') == identifier:
            raise HTTPException(409, 'Finish this show before changing its plan.')

    async def save_plan(self, payload):
        return await self._own(self._save_plan, payload)

    async def _save_plan(self, payload):
        async with self.lock:
            self._check(payload.revision)
            plans = list(self.data['plans'])
            if payload.id is not None:
                self._editable(payload.id)
                index = plans.index(self._plan(payload.id))
            elif len(plans) >= MAX_PLANS:
                raise HTTPException(409, 'Remove a saved show plan before adding more.')
            previous_cues = {cue['id']: cue for cue in plans[index]['cues']} if payload.id is not None else {}
            cues = [{**cue.model_dump(exclude_unset=False), 'id': cue.id or new_id(),
                     'script': cue.script if 'script' in cue.model_fields_set else previous_cues.get(cue.id, {}).get('script', '')}
                    for cue in payload.cues]
            plan = {'id': payload.id or new_id(), 'title': payload.title, 'cues': cues}
            if payload.setup is not None:
                plan['setup'] = payload.setup.model_dump()
            elif payload.id is not None and 'setup' in plans[index]:
                plan['setup'] = plans[index]['setup']
            if payload.id is not None:
                plans[index] = plan
            else:
                plans.append(plan)
            await self._commit(plans=plans)
            result = self.snapshot()
            return {**result, 'saved_plan_id': plan['id']}

    async def delete_plan(self, identifier, revision):
        return await self._own(self._delete_plan, identifier, revision)

    async def show_action(self, payload):
        return await self._own(self._show_action, payload)

    async def _show_action(self, payload):
        async with self.lock:
            self._check(payload.revision)
            run = self.data['run']
            if run is None:
                raise HTTPException(409, 'Start the show before using its media, graphics or polls.')
            message = await run_show_action(self.app, self._plan(run['plan_id']), payload)
            return {**self.snapshot(), 'show_message': message}

    async def _delete_plan(self, identifier, revision):
        async with self.lock:
            self._check(revision)
            self._editable(identifier)
            target = self._plan(identifier)
            await self._commit(plans=[plan for plan in self.data['plans'] if plan is not target])
            return self.snapshot()

    async def change_run(self, payload):
        return await self._own(self._change_run, payload.action, payload.revision, payload.plan_id, payload.scene_switching)

    async def advance(self, direction=1):
        if direction not in (-1, 1):
            raise ValueError('Invalid cue direction.')
        action = 'next' if direction == 1 else 'previous'
        result = await self._own(self._change_run, action, None, None, None)
        scene_result = result['run']['scene_result']
        if scene_result and scene_result['status'] == 'failed':
            return 'Cue changed. OBS did not confirm the scene change.'
        return 'Moved to the next cue.' if direction == 1 else 'Moved to the previous cue.'

    async def _change_run(self, action, revision, plan_id, scene_switching):
        async with self.lock:
            self._check(revision)
            previous = self.data['run']
            if action == 'start':
                if previous:
                    raise HTTPException(409, 'Finish the current show before starting another.')
                plan = self._plan(plan_id)
                await self._select_cue(plan, 0, bool(scene_switching))
            elif not previous:
                raise HTTPException(409, 'Start a show in Cue Cards first.')
            elif action == 'end':
                await self._commit(run=None)
            elif action == 'reset_timer':
                await self._commit(run={**previous, 'started_at': _now()})
            elif action == 'set_scene_switching':
                if scene_switching != previous['scene_switching']:
                    await self._commit(run={**previous, 'scene_switching': scene_switching})
            else:
                await self._move(action, previous)
        if action in ('start', 'end'):
            self._request_chat_refresh()
        return self.snapshot()

    async def _move(self, action, previous):
        plan = self._plan(previous['plan_id'])
        index = next(i for i, cue in enumerate(plan['cues']) if cue['id'] == previous['cue_id'])
        if action == 'retry_scene':
            scene = plan['cues'][index]['scene']
            if not previous['scene_switching'] or not scene:
                raise HTTPException(409, 'Turn on scene switching and select a scene for this cue first.')
            await self._switch_scene(previous, scene)
            return
        target = {'previous': index - 1, 'next': index + 1, 'restart': 0}[action]
        if not 0 <= target < len(plan['cues']):
            raise HTTPException(409, 'This is the last cue.' if target > index else 'This is the first cue.')
        await self._select_cue(plan, target, previous['scene_switching'])

    async def _select_cue(self, plan, index, scene_switching):
        cue = plan['cues'][index]
        run = {'plan_id': plan['id'], 'cue_id': cue['id'], 'started_at': _now(),
               'scene_switching': scene_switching, 'scene_result': None}
        if scene_switching and cue['scene']:
            await self._switch_scene(run, cue['scene'])
        else:
            await self._commit(run=run)

    async def _switch_scene(self, run, scene):
        self.scene_pending = True
        try:
            await self._commit(run={**run, 'scene_result': {'status': 'pending', 'message': 'Waiting for OBS to confirm the scene.'}})
            try:
                await self.app.state.obs.perform('obs_scene', scene=scene)
            except HTTPException:
                message = ('Connect OBS in Streamer if you want to switch scenes.' if self.app.state.obs.status != 'connected' else
                           'OBS could not confirm the scene change. Check that the scene exists and try again.')
                outcome = {'status': 'failed', 'message': message}
            else:
                outcome = {'status': 'switched', 'message': f'OBS switched to {scene}.'}
            # Keep the cue advance durable even when OBS was disconnected or rejected it.
            await self._commit(run={**run, 'scene_result': outcome})
        finally:
            self.scene_pending = False

    def _request_chat_refresh(self):
        manager = getattr(self.app.state, 'chatbot_live', None)
        if manager is not None and not self.closing:
            self.chat_dirty = True
            if self.chat_refresh is None:
                self.chat_refresh = asyncio.create_task(self._refresh_chat(manager), name='mymio-cue-chat-refresh')

    async def _refresh_chat(self, manager):
        try:
            while self.chat_dirty and not self.closing:
                self.chat_dirty = False
                try:
                    async with asyncio.timeout(5):
                        await manager.refresh_listeners()
                except Exception as error:
                    # Switching or starting a local show is independent of a provider.
                    observe(self.store, category='stream', level='warning', event='cue_cards_chat_refresh_failed',
                            message='Cue Cards could not refresh the chat listeners.',
                            details={'error_type': type(error).__name__})
        finally:
            self.chat_refresh = None

    async def set_preferences(self, payload):
        return await self._own(self._set_preferences, payload)

    async def _set_preferences(self, payload):
        async with self.lock:
            self._check(payload.revision)
            if self.data['moderator_pins'] == payload.moderator_pins:
                return self.snapshot()
            await self._commit(moderator_pins=payload.moderator_pins)
        self._request_chat_refresh()
        return self.snapshot()

    def _question(self, text, *, user='', platform=None, origin_id=None, created_at=None):
        return {'id': new_id(), 'text': text, 'user': user, 'platform': platform, 'origin_id': origin_id,
                'created_at': created_at or _now(), 'answered': False}

    async def change_question(self, payload):
        return await self._own(self._change_question, payload)

    async def _change_question(self, payload):
        async with self.lock:
            self._check(payload.revision)
            questions = self.data['questions']
            if payload.action == 'pin' and any(item.get('origin_id') == payload.id for item in questions):
                return self.snapshot()
            if payload.action in ('pin', 'add'):
                if len(questions) >= MAX_QUESTIONS:
                    raise HTTPException(409, 'Remove a saved question before pinning another.')
                if payload.action == 'add':
                    item = self._question(payload.text)
                else:
                    item = self._question_from_chat(payload.id)
                updated = [item, *questions]
            else:
                item = next((item for item in questions if item['id'] == payload.id), None)
                if item is None:
                    raise HTTPException(404, 'That pinned question was already removed.')
                if payload.action == 'remove':
                    updated = [row for row in questions if row is not item]
                else:
                    updated = [{**row, 'answered': payload.action == 'answer'} if row is item else row for row in questions]
            await self._commit(questions=updated)
            return self.snapshot()

    def _question_from_chat(self, identifier):
        feed = self.app.state.integrations.launchpad_feed
        row = next((row for row in feed.chat.values() if row['id'] == identifier and row['platform'] in CHAT_PLATFORMS), None)
        if row is None:
            raise HTTPException(404, 'That message has left the recent chat feed. Add the question manually instead.')
        return self._question(row['text'][:500], user=row['user'], platform=row['platform'], origin_id=row['id'], created_at=row['created_at'])

    async def pin_from_moderator(self, event_id, user, platform, text):
        if (not self.allows_moderator_pins(platform) or
                not isinstance(event_id, str) or not event_id or len(event_id) > 256 or
                not isinstance(text, str) or not text.strip() or len(text.strip()) > 500):
            return False
        try:
            _text(text, multiline=True)
        except ValueError:
            return False
        identifier = sha256(f'{platform}:{event_id.casefold()}'.encode()).hexdigest()
        name = ''.join(char for char in str(user)[:80] if char.isprintable())
        return await self._own(self._pin_moderator_question, identifier, name, platform, text.strip())

    async def _pin_moderator_question(self, identifier, user, platform, text):
        async with self.lock:
            questions = self.data['questions']
            seen = self.data.get('moderator_events', [])
            if not self.allows_moderator_pins(platform) or identifier in seen or len(questions) >= MAX_QUESTIONS:
                return False
            item = self._question(text, user=user, platform=platform, origin_id=identifier)
            await self._commit(questions=[item, *questions], moderator_events=[*seen[-399:], identifier])
            return True


def _service(request, *, write=False):
    if not desktop(request) or (write and request.headers.get('x-mymio-cue-cards') != '1'):
        raise HTTPException(403, LOCAL_ONLY)
    return request.app.state.cue_cards


def _private(data):
    return JSONResponse(data, headers={'Cache-Control': 'private, no-store'})


@router.get('')
async def status(request: Request):
    return _private(_service(request).snapshot())


@router.get('/chat')
async def read_recent_chat(request: Request):
    return _private({'messages': _service(request).recent_chat()})


@router.post('/plans')
async def save_plan(payload: PlanInput, request: Request):
    return _private(await _service(request, write=True).save_plan(payload))


@router.get('/show-options')
async def show_options(request: Request, scene: Scene | None = None):
    service = _service(request)
    boards = show_boards(service.app)
    obs = service.app.state.obs
    if scene is None or obs.status != 'connected':
        return _private({'boards': boards, 'items': [], 'media': []})
    targets = await obs.targets(scene)
    items = targets['items']
    return _private({'boards': boards, 'items': items, 'media': [name for name in targets['media'] if name in items]})


@router.get('/plans/{identifier}/readiness')
async def show_readiness(request: Request, identifier: Identifier):
    service = _service(request)
    return _private(await inspect_show(service.app, service._plan(identifier)))


@router.post('/show-action')
async def use_show_action(payload: ShowAction, request: Request):
    return _private(await _service(request, write=True).show_action(payload))


@router.delete('/plans/{identifier}')
async def delete_plan(request: Request, identifier: Identifier, revision: Annotated[int, Query(ge=0)]):
    return _private(await _service(request, write=True).delete_plan(identifier, revision))


@router.post('/run')
async def change_run(payload: RunInput, request: Request):
    return _private(await _service(request, write=True).change_run(payload))


@router.post('/questions')
async def change_question(payload: QuestionInput, request: Request):
    return _private(await _service(request, write=True).change_question(payload))


@router.post('/preferences')
async def set_preferences(payload: PreferencesInput, request: Request):
    return _private(await _service(request, write=True).set_preferences(payload))

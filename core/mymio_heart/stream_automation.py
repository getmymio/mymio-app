"""Match trusted stream events to operator-configured Launchpad actions."""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timezone
from hashlib import sha256
import json
import logging
import math
import re
from time import monotonic, time
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .launchpad_network import desktop_request
from .live_supporter import is_test_donation
from .observability import observe
from .storage import new_id


MAX_HISTORY = 300
MAX_PENDING = 24
MAX_DELAY_SECONDS = 90
MAX_REWARDS_PER_PLATFORM = 4
ID = Annotated[str, Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')]
TileId = Annotated[str, Field(pattern=r'^[A-Za-z0-9_-]{1,64}$')]
RewardId = Annotated[str, Field(pattern=r'^[A-Za-z0-9_.:+/=-]{1,120}$')]
Currency = Annotated[str, Field(pattern=r'^[A-Z]{3}$')]
Platform = Literal['twitch', 'kick', 'youtube']
Role = Literal['viewer', 'moderator', 'broadcaster']
_COMMAND = re.compile(r'^(![A-Za-z0-9_-]{1,24})(?:\s|$)', re.ASCII)
logger = logging.getLogger(__name__)
router = APIRouter(prefix='/api/streamer/automations', tags=['Live automations'])


class Input(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, str_strip_whitespace=True)


class DonationTrigger(Input):
    kind: Literal['donation']
    minimum_amount: float = Field(ge=0, le=1_000_000, allow_inf_nan=False)
    currency: Currency


class ChatTrigger(Input):
    kind: Literal['chat_command']
    command: str = Field(pattern=r'^![A-Za-z0-9_-]{1,24}$')
    platform: Literal['any', 'twitch', 'kick', 'youtube']
    role: Literal['everyone', 'moderator']


class RewardTrigger(Input):
    kind: Literal['reward']
    platform: Literal['twitch', 'kick']
    reward_id: RewardId


class Rule(Input):
    id: ID
    name: str = Field(min_length=1, max_length=80)
    tile_id: TileId
    enabled: bool = False
    cooldown_seconds: int = Field(default=15, ge=0, le=3600)
    trigger: Annotated[DonationTrigger | ChatTrigger | RewardTrigger, Field(discriminator='kind')]


class Settings(Input):
    revision: int = Field(default=0, ge=0)
    enabled: bool = False
    rules: list[Rule] = Field(default_factory=list, max_length=40)

    @model_validator(mode='after')
    def distinct_rules(self):
        if len({rule.id for rule in self.rules}) != len(self.rules):
            raise ValueError('Every automation rule needs a unique ID.')
        for platform in ('twitch', 'kick'):
            ids = {rule.trigger.reward_id for rule in self.rules if rule.enabled and isinstance(rule.trigger, RewardTrigger)
                   and rule.trigger.platform == platform}
            if len(ids) > MAX_REWARDS_PER_PLATFORM:
                raise ValueError(f'Enable up to {MAX_REWARDS_PER_PLATFORM} different rewards per platform.')
        return self


class DonationSample(Input):
    kind: Literal['donation']
    amount: float = Field(ge=0, le=1_000_000, allow_inf_nan=False)
    currency: Currency


class ChatSample(Input):
    kind: Literal['chat_command']
    text: str = Field(max_length=500)
    platform: Platform
    role: Role = 'viewer'


Sample = Annotated[DonationSample | ChatSample | RewardTrigger, Field(discriminator='kind')]


@dataclass(frozen=True)
class Event:
    kind: str
    key: str
    amount: float = 0
    currency: str = ''
    command: str = ''
    platform: str = ''
    role: str = 'viewer'
    reward_id: str = ''


@dataclass(frozen=True)
class Job:
    id: str
    rule: Rule
    tile: dict | None
    event: Event
    enqueued_at: float


class _AutomationChanged(Exception):
    """An admitted action lost its original configuration while waiting."""


def _stamp():
    return datetime.now(timezone.utc).isoformat()


def _event_key(*tokens):
    payload = json.dumps(tokens, ensure_ascii=True, separators=(',', ':'))
    return sha256(payload.encode()).hexdigest()


def _command(text):
    match = _COMMAND.match(text.strip())
    return match[1].casefold() if match else ''


def _matches(rule: Rule, event: Event):
    trigger = rule.trigger
    if trigger.kind != event.kind:
        return False
    if isinstance(trigger, DonationTrigger):
        return trigger.currency == event.currency and trigger.minimum_amount <= event.amount
    if isinstance(trigger, ChatTrigger):
        return (trigger.command.casefold() == event.command and trigger.platform in ('any', event.platform)
                and (trigger.role == 'everyone' or event.role in ('moderator', 'broadcaster')))
    return trigger.platform == event.platform and trigger.reward_id == event.reward_id


class StreamAutomation:
    def __init__(self, app):
        self.app = app
        self.store = app.state.store
        self.path = self.store.root / 'stream-automations.json'
        self.settings = Settings()
        self.history = []
        self.pending = asyncio.Queue(maxsize=MAX_PENDING)
        self.active_keys = set()
        self.last_started = {}
        self.receipts = OrderedDict()
        self.worker = None
        self.load_error = None
        self.last_error = None
        self._load()

    def _load(self):
        if not self.path.is_file():
            return
        try:
            saved = json.loads(self.path.read_text(encoding='utf-8'))
            self.settings = Settings.model_validate(saved['settings'])
            rows = saved.get('history', [])
            if not isinstance(rows, list):
                raise ValueError('Invalid automation history')
            self.history = [row for row in rows[:MAX_HISTORY] if isinstance(row, dict) and 'id' in row]
            for row in reversed(self.history):
                key, identifier, started = row.get('_event_key'), row.get('rule_id'), row.get('_started')
                if key and identifier and row.get('trigger') != 'manual':
                    self.receipts[(identifier, key)] = None
                    if isinstance(started, (int, float)):
                        self.last_started[identifier] = started
                if row.get('status') == 'running':
                    row.update(status='interrupted', finished_at=_stamp(),
                               message='Mymio stopped during this action. Check the result before running it again.')
        except (OSError, UnicodeError, KeyError, TypeError, AttributeError, ValueError):
            self.settings, self.history = Settings(), []
            self.load_error = 'Saved automations could not load. Check stream-automations.json in the Mymio data folder.'
            logger.warning('Could not load saved stream automations.')

    def _commit(self, *, settings=None, history=None):
        self._writable()
        next_settings = settings if settings is not None else self.settings
        next_history = history if history is not None else self.history
        temporary = self.path.with_suffix('.tmp')
        try:
            temporary.write_text(json.dumps({'settings': next_settings.model_dump(mode='json'), 'history': next_history},
                                            ensure_ascii=False, separators=(',', ':'), allow_nan=False), encoding='utf-8')
            temporary.replace(self.path)
        except OSError:
            raise HTTPException(503, 'Mymio could not save the automation change. Check the data folder and try again.') from None
        self.settings, self.history = next_settings, next_history

    def _writable(self):
        if self.load_error:
            raise HTTPException(409, self.load_error)

    def start(self):
        if self.worker is None:
            self.worker = asyncio.create_task(self._run(), name='mymio-stream-automations')

    async def close(self):
        if self.worker is not None:
            self.worker.cancel()
            await asyncio.gather(self.worker, return_exceptions=True)
            self.worker = None

    def _buttons(self):
        return [{'id': tile['id'], 'name': tile['label'], 'board': board['name']}
                for board in self.app.state.launchpad._boards() for tile in board['tiles']
                if tile.get('behavior') not in ('momentary', 'prompt')]

    def snapshot(self):
        return {**self.settings.model_dump(mode='json'), 'buttons': self._buttons(), 'pending': self.pending.qsize(),
                'history': [{key: value for key, value in row.items() if not key.startswith('_')} for row in self.history],
                'message': self.load_error or self.last_error}

    async def save(self, settings):
        if settings.revision != self.settings.revision:
            raise HTTPException(409, 'Automations changed in another window. Refresh before saving your changes.')
        buttons = {button['id'] for button in self._buttons()}
        old = {rule.id: rule for rule in self.settings.rules}
        for rule in settings.rules:
            prior = old.get(rule.id)
            if rule.enabled and rule.tile_id not in buttons and (prior is None or prior.tile_id != rule.tile_id or not prior.enabled):
                raise HTTPException(422, f'Choose a saved Launchpad button that can run with one press for “{rule.name}”.')
        listeners_before = self._listener_signature()
        self._commit(settings=settings.model_copy(update={'revision': settings.revision + 1}))
        if (bot := getattr(self.app.state, 'chatbot_live', None)) is not None and listeners_before != self._listener_signature():
            try:
                await bot.refresh_listeners()
            except Exception:
                self.last_error = 'Automations were saved. Reconnect the chat provider to resume reward events.'
                logger.exception('Provider listeners could not update after an automation change.')
        return self.snapshot()

    async def set_enabled(self, value):
        result = await self.save(self.settings.model_copy(update={'enabled': value})) if self.settings.enabled != value else self.snapshot()
        return {**result, 'message': result['message'] or ('Automations enabled.' if value else 'Automations paused.')}

    def reward_ids(self, platform):
        return frozenset(rule.trigger.reward_id for rule in self.settings.rules if self.settings.enabled and rule.enabled
                         and isinstance(rule.trigger, RewardTrigger) and rule.trigger.platform == platform)

    def wants_rewards(self, platform):
        return bool(self.reward_ids(platform))

    def _listener_signature(self):
        return self.reward_ids('twitch'), self.reward_ids('kick')

    def _rule(self, identifier):
        return next((rule for rule in self.settings.rules if rule.id == identifier), None)

    def _available_rule(self, identifier):
        rule = self._rule(identifier)
        if rule is None:
            raise HTTPException(404, 'This automation rule is no longer available.')
        return rule

    def _offer(self, event):
        if not self.settings.enabled or self.pending.full() or self.load_error:
            return
        now = time()
        for rule in self.settings.rules:
            if self.pending.full():
                break
            key = (rule.id, event.key)
            if (rule.enabled and _matches(rule, event) and key not in self.active_keys and key not in self.receipts
                    and now - self.last_started.get(rule.id, float('-inf')) >= rule.cooldown_seconds):
                self._enqueue(rule, event)

    def _enqueue(self, rule, event):
        tile = self.app.state.launchpad._tile(rule.tile_id)
        job = Job(new_id(), rule.model_copy(deep=True), deepcopy(tile), event, monotonic())
        self.pending.put_nowait(job)
        self.active_keys.add((rule.id, event.key))
        return job.id

    def offer_donation(self, item):
        if (item.get('kind', 'donation') != 'donation' or item.get('status') != 'delivered' or item.get('duplicate')
                or item.get('_launchpad_replay') or is_test_donation(item) or not item.get('id')):
            return
        amount = item.get('amount')
        if type(amount) in (int, float) and 0 <= amount <= 1_000_000 and math.isfinite(amount):
            self._offer(Event('donation', _event_key('donation', item['id']), amount=amount, currency=item.get('currency', '')))

    def offer_chat(self, event, text):
        platform, command = event.get('platform'), _command(text)
        if not command or platform not in ('twitch', 'kick', 'youtube') or not event.get('channel_id') or not event.get('id'):
            return
        role = 'viewer'
        if event.get('roles_verified', True):
            role = 'broadcaster' if event.get('is_broadcaster') else 'moderator' if event.get('is_moderator') else 'viewer'
        self._offer(Event('chat_command', _event_key(platform, event['channel_id'], event['id']), command=command, platform=platform, role=role))

    def offer_reward(self, event):
        platform = event.get('platform')
        if platform not in ('twitch', 'kick') or not event.get('channel_id') or not event.get('id') or not event.get('reward_id'):
            return
        if platform == 'twitch' and str(event.get('redemption_status') or '').casefold() != 'unfulfilled':
            return
        if platform == 'kick' and str(event.get('status') or '').casefold() != 'pending':
            return
        self._offer(Event('reward', _event_key(platform, event['channel_id'], event['id']), platform=platform,
                          reward_id=event['reward_id']))

    async def manual_run(self, identifier):
        self._writable()
        rule = self._available_rule(identifier)
        if not any(button['id'] == rule.tile_id for button in self._buttons()):
            raise HTTPException(409, 'This automation’s Launchpad button is unavailable. Choose one that can run with one press.')
        if self.pending.full() or any(key[0] == identifier and key[1].startswith('manual-') for key in self.active_keys):
            raise HTTPException(409, 'An action is already waiting to run. Check the automation history and try again.')
        run_id = self._enqueue(rule, Event('manual', 'manual-' + new_id()))
        return {'message': 'Launchpad action queued.', 'run_id': run_id}

    def test(self, identifier, sample):
        rule = self._available_rule(identifier)
        if isinstance(sample, DonationSample):
            event = Event(sample.kind, '', amount=sample.amount, currency=sample.currency)
        elif isinstance(sample, ChatSample):
            event = Event(sample.kind, '', command=_command(sample.text), platform=sample.platform, role=sample.role)
        else:
            event = Event(sample.kind, '', platform=sample.platform, reward_id=sample.reward_id)
        matched = _matches(rule, event)
        return {'matched': matched, 'message': 'This input matches the saved rule.' if matched else 'This input does not match the saved rule.'}

    def _record(self, row):
        self._commit(history=[row, *[item for item in self.history if item['id'] != row['id']]][:MAX_HISTORY])

    async def _execute(self, job):
        rule, event = job.rule, job.event
        auto = event.kind != 'manual'
        key = (rule.id, event.key)
        started = time()
        if auto and (key in self.receipts or started - self.last_started.get(rule.id, float('-inf')) < rule.cooldown_seconds):
            return
        row = {'id': job.id, 'rule_id': rule.id, 'rule_name': rule.name, 'tile_id': rule.tile_id,
               'trigger': event.kind, 'status': 'running', 'message': 'Running the saved Launchpad action.',
               'started_at': _stamp(), 'finished_at': None, '_event_key': event.key, '_started': started}
        if monotonic() - job.enqueued_at > MAX_DELAY_SECONDS:
            self._record({**row, 'status': 'skipped', 'finished_at': _stamp(), '_started': None,
                          'message': 'The action waited too long in the queue.'})
            return
        self._record(row)
        if auto:
            self.receipts[key] = None
            if len(self.receipts) > MAX_HISTORY:
                self.receipts.popitem(last=False)

        def check_current(tile):
            if self._rule(rule.id) != rule or tile != job.tile or (auto and not self.settings.enabled):
                raise _AutomationChanged
            if auto:
                self.last_started[rule.id] = row['_started'] = time()

        status, message = 'complete', 'The Launchpad action finished.'
        try:
            async with asyncio.timeout(MAX_DELAY_SECONDS):
                result = await self.app.state.launchpad._run_tile(rule.tile_id, wait=True, check_current=check_current)
            if isinstance(result, dict) and isinstance(result.get('message'), str):
                message = result['message'][:500]
        except _AutomationChanged:
            row['_started'] = None
            status, message = 'skipped', 'The automation or Launchpad button changed while this action was waiting.'
        except asyncio.CancelledError:
            status, message = 'interrupted', 'Mymio stopped during this action. Check the result before running it again.'
            raise
        except (TimeoutError, HTTPException, ValueError) as error:
            status = 'failed'
            message = ('The Launchpad action took too long. Check its result before running again.' if isinstance(error, TimeoutError)
                       else str(error.detail if isinstance(error, HTTPException) else error)[:500])
        except Exception:
            status, message = 'failed', 'The Launchpad action could not finish. Check its saved settings before running again.'
            logger.exception('Automation action failed.')
        finally:
            self._record({**row, 'status': status, 'finished_at': _stamp(), 'message': message})
            observe(self.store, category='stream', event='automation_action', level='info' if status == 'complete' else 'warning',
                    message='An automation action finished.', details={'trigger': event.kind, 'status': status})

    async def _run(self):
        while True:
            job = await self.pending.get()
            try:
                await self._execute(job)
                self.last_error = None
            except asyncio.CancelledError:
                raise
            except HTTPException as error:
                self.last_error = str(error.detail)
            except Exception:
                self.last_error = 'The automation queue could not finish this action. Check Mymio’s data folder and logs.'
                logger.exception('Automation queue could not record an action.')
            finally:
                self.active_keys.discard((job.rule.id, job.event.key))
                self.pending.task_done()


def _service(request, changing=False):
    desktop_request(request, changing=changing)
    return request.app.state.stream_automation


@router.get('')
async def get_automation(request: Request):
    return JSONResponse(_service(request).snapshot(), headers={'Cache-Control': 'no-store'})


@router.put('')
async def save_automation(settings: Settings, request: Request):
    return await _service(request, changing=True).save(settings)


@router.post('/{identifier}/test')
async def test_automation(identifier: ID, sample: Sample, request: Request):
    return _service(request, changing=True).test(identifier, sample)


@router.post('/{identifier}/run', status_code=202)
async def run_automation(identifier: ID, request: Request):
    return await _service(request, changing=True).manual_run(identifier)

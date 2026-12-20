"""Local chat commands, reminders, quotes, participation and polls."""

from __future__ import annotations

import asyncio
from collections import OrderedDict, deque
from copy import deepcopy
from datetime import datetime, timezone
from hashlib import sha256
import json
import logging
import re
import secrets
import textwrap
from threading import RLock
import time
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

from .launchpad_network import desktop_request
from .storage import new_id
from .stream_counters import counter_by_slug

router = APIRouter(prefix='/api/chatbot/tools', tags=['Chatbot tools'])
logger = logging.getLogger(__name__)
Platform = Literal['twitch', 'kick', 'youtube']
PLATFORMS = ('twitch', 'kick', 'youtube')
MAX_MESSAGE = 450
MAX_QUOTES = 300
MAX_VOTES = 4096
IDENTIFIER = Annotated[str, Field(pattern=r'^[a-zA-Z0-9_-]{1,64}$')]
STATIC_COMMANDS = frozenset({'quote', 'addquote', 'join', 'leave', 'queue', 'vote', 'raffle'})
COMMAND = re.compile(r'^!([a-z0-9_-]{1,32})(?:\s+(.*))?$', re.IGNORECASE | re.ASCII)
VARIABLE = re.compile(r'\{(user(?:\.name)?|channel(?:\.name)?|counter\.[a-z0-9-]{1,32})\}')
ROLE_LEVELS = {'viewer': 0, 'everyone': 0, 'moderator': 1, 'broadcaster': 2}


class Input(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, str_strip_whitespace=True)

    @field_validator('*', mode='before')
    @classmethod
    def valid_text(cls, value):
        values = value if isinstance(value, list) else (value,)
        if any(isinstance(item, str) and re.search(r'[\x00-\x1f\x7f\ud800-\udfff]', item) for item in values):
            raise ValueError('Use text on a single line without hidden control characters.')
        return value


class CustomCommand(Input):
    name: Annotated[str, Field(pattern=r'^!?[a-zA-Z0-9_-]{1,32}$')]
    response: str = Field(min_length=1, max_length=MAX_MESSAGE)
    enabled: bool = True
    permission: Literal['everyone', 'moderator', 'broadcaster'] = 'everyone'
    cooldown_seconds: int = Field(default=15, ge=0, le=3600)

    @field_validator('name')
    @classmethod
    def available_name(cls, value):
        name = value.removeprefix('!').lower()
        if name in STATIC_COMMANDS:
            raise ValueError(f'!{name} is already used by a built-in chat tool.')
        return name


class Timer(Input):
    id: IDENTIFIER
    name: str = Field(min_length=1, max_length=60)
    message: str = Field(min_length=1, max_length=MAX_MESSAGE)
    platform: Platform
    interval_minutes: int = Field(default=10, ge=1, le=360)
    min_lines: int = Field(default=5, ge=0, le=100)
    enabled: bool = True


class Configuration(Input):
    revision: int = Field(default=0, ge=0)
    enabled: bool = False
    quotes_enabled: bool = True
    commands: list[CustomCommand] = Field(default_factory=list, max_length=60)
    timers: list[Timer] = Field(default_factory=list, max_length=20)

    @model_validator(mode='after')
    def unique_controls(self):
        if len({command.name for command in self.commands}) != len(self.commands):
            raise ValueError('Each chat command needs a different name.')
        if len({timer.id for timer in self.timers}) != len(self.timers):
            raise ValueError('Each chat timer needs a unique ID.')
        if len({timer.name.casefold() for timer in self.timers}) != len(self.timers):
            raise ValueError('Give each timer a different name.')
        return self


class PollStart(Input):
    title: str = Field(min_length=1, max_length=80)
    choices: list[Annotated[str, Field(min_length=1, max_length=40)]] = Field(min_length=2, max_length=6)
    duration: int = Field(ge=15, le=1800)
    platform: Platform

    @field_validator('choices')
    @classmethod
    def choices_are_distinct(cls, choices):
        if len({choice.casefold() for choice in choices}) != len(choices):
            raise ValueError('Each choice needs a different name.')
        return choices


class QueueOpen(Input):
    title: str = Field(min_length=1, max_length=80)
    capacity: int = Field(default=25, ge=1, le=100)
    platform: Platform


class QueueNext(Input):
    random: bool = False


class GiveawayOpen(Input):
    title: str = Field(min_length=1, max_length=80)
    platform: Platform


class QuoteAdd(Input):
    text: str = Field(min_length=1, max_length=380)


class QuoteRemove(Input):
    id: int = Field(ge=1)


def _validate(model, data):
    try:
        return model.model_validate(data)
    except ValidationError as error:
        issue = error.errors(include_url=False, include_context=False, include_input=False)[0]
        field = '.'.join(str(part) for part in issue['loc'])
        reason = issue['msg'].removeprefix('Value error, ')
        raise HTTPException(422, f'{field}: {reason}' if field else reason) from None


def _stamp(seconds=None):
    return datetime.fromtimestamp(time.time() if seconds is None else seconds, timezone.utc).isoformat()


def _clean(value, limit):
    return ''.join(char for char in value[:limit * 2] if char.isprintable()).strip()[:limit]


def _template(message, *, user='', channel='', store=None):
    def substitute(match):
        key = match[1]
        if key.startswith('counter.'):
            counter = counter_by_slug(store, key.removeprefix('counter.')) if store is not None else None
            return f'{counter["value"]:,}' if counter else match[0]
        return user if key.startswith('user') else channel

    return VARIABLE.sub(substitute, message)[:MAX_MESSAGE]


def _identity(platform, channel, user):
    return sha256(json.dumps([platform, channel, user], ensure_ascii=True).encode('ascii')).hexdigest()


def _empty_queue():
    return {'open': False, 'title': '', 'platform': None, 'capacity': 25, 'entries': []}


class ChatbotTools:
    def __init__(self, store):
        self.store = store
        self.path = store.root / 'chatbot-tools.json'
        self.lock = RLock()
        self.data = {'settings': Configuration().model_dump(), 'quotes': [], 'next_quote': 1,
                     'queue': _empty_queue(), 'poll': None, 'giveaway': None}
        if self.path.is_file():
            try:
                persisted = json.loads(self.path.read_text(encoding='utf-8'))
                persisted['settings'] = Configuration.model_validate(persisted['settings']).model_dump()
                self.data.update(persisted)
            except (OSError, TypeError, KeyError, ValueError):
                logger.warning('Could not read the saved Mymio chatbot tools. Settings must be recovered before changes.')
                self.read_error = True
            else:
                self.read_error = False
        else:
            self.read_error = False
        self.chat_lines = {platform: deque(maxlen=125) for platform in PLATFORMS}
        self.channels = {}
        self.cooldowns = OrderedDict()
        self.timers = {}
        self.platform_due = {}
        self.task = None
        self.changed = asyncio.Event()
        self.send = None
        self.recap_poll = None

    def start(self, send):
        """Attach an authenticated sender for the current broadcaster's channels."""
        self.send = send
        if self.task is None:
            self.task = asyncio.create_task(self._worker())

    async def close(self):
        if self.task is not None:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
            self.task = None

    def _commit(self, updates):
        if self.read_error:
            raise HTTPException(409, 'Mymio could not read the saved chatbot settings. Restore chatbot-tools.json before making changes.')
        value = {**self.data, **updates}
        temporary = self.path.with_suffix('.tmp')
        try:
            temporary.write_text(json.dumps(value, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
            temporary.replace(self.path)
        except OSError:
            raise HTTPException(503, 'Mymio could not save the chat tool change. Check the data folder and try again.') from None
        self.data = value

    def _mutate(self, change, *args):
        with self.lock:
            return change(*args)

    def snapshot(self):
        data = self.data
        queue = deepcopy(data['queue'])
        for entry in queue['entries']:
            entry.pop('_viewer', None)
        poll = data['poll']
        if poll:
            votes = [0] * len(poll['choices'])
            for choice in poll['_votes'].values():
                votes[choice] += 1
            poll = {'id': poll['id'], 'platform': poll['platform'], 'title': poll['title'],
                    'choices': [{'name': name, 'votes': count} for name, count in zip(poll['choices'], votes)],
                    'open': poll['open'] and poll['_ends_at'] > time.time(), 'ends_at': _stamp(poll['_ends_at']),
                    'total_votes': sum(votes)}
        giveaway = data['giveaway']
        if giveaway:
            giveaway = {key: value for key, value in giveaway.items() if key != '_entries'} | {'entry_count': len(giveaway['_entries'])}
        return {'settings': deepcopy(data['settings']), 'quotes': deepcopy(data['quotes']), 'queue': queue, 'poll': poll,
                'giveaway': giveaway,
                **({'error': 'Mymio could not read its saved chat tools.'} if self.read_error else {})}

    async def save(self, data):
        args = _validate(Configuration, data)
        await asyncio.to_thread(self._mutate, self._save, args)
        self.changed.set()
        return self.snapshot()

    def _save(self, args):
        current = self.data['settings']['revision']
        if args.revision != current:
            raise HTTPException(409, 'Chat tools changed in another window. Reload them before saving again.')
        updates = {'settings': args.model_dump() | {'revision': current + 1}}
        if not args.enabled:
            updates['queue'] = {**self.data['queue'], 'open': False}
            poll = self.data['poll']
            if poll and poll['open']:
                updates['poll'] = {**poll, 'open': False}
            giveaway = self.data['giveaway']
            if giveaway and giveaway['status'] == 'open':
                updates['giveaway'] = {**giveaway, 'status': 'closed'}
        self._commit(updates)

    async def _post(self, platform, message):
        if not self.send:
            return False
        try:
            async with asyncio.timeout(8):
                text = message[:MAX_MESSAGE]
                parts = textwrap.wrap(text, width=200, break_on_hyphens=False) if platform == 'youtube' else [text]
                for part in parts:
                    await self.send(platform, part)
            return True
        except Exception:
            logger.info('Mymio chatbot could not post a %s chat message.', platform)
            return False

    async def execute(self, operation, data):
        operations = {
            'poll_start': (PollStart, self._poll_start), 'poll_end': (Input, self._poll_end),
            'queue_open': (QueueOpen, self._queue_open), 'queue_close': (Input, self._queue_close),
            'queue_next': (QueueNext, self._queue_next), 'quote_add': (QuoteAdd, self._quote_add),
            'quote_remove': (QuoteRemove, self._quote_remove),
            'giveaway_open': (GiveawayOpen, self._giveaway_open), 'giveaway_close': (Input, self._giveaway_close),
            'giveaway_draw': (Input, self._giveaway_draw), 'giveaway_cancel': (Input, self._giveaway_cancel),
        }
        if operation not in operations:
            raise HTTPException(404, 'This chat tool is unavailable.')
        model, action = operations[operation]
        args = _validate(model, data)
        message, notice = await asyncio.to_thread(self._mutate, action, args)
        self.changed.set()
        announced = await self._post(*notice) if notice else None
        if announced is False:
            message += ' Chat announcement could not be sent.'
        return {'message': message, 'announcement_sent': announced, **self.snapshot()}

    def _require_enabled(self):
        if not self.data['settings']['enabled']:
            raise HTTPException(409, 'Turn on chat tools before using this feature.')

    def _poll_start(self, args):
        self._require_enabled()
        poll = self.data['poll']
        if poll and poll['open'] and poll['_ends_at'] > time.time():
            raise HTTPException(409, 'End the current chat poll before starting another.')
        poll = args.model_dump(exclude={'duration'}) | {'id': new_id(), 'open': True, '_votes': {},
                                                       '_ends_at': time.time() + args.duration}
        self._commit({'poll': poll})
        choices = '; '.join(f'{index}. {name}' for index, name in enumerate(args.choices, 1))
        return 'Chat poll started.', (args.platform, f'{args.title} Vote with !vote <number>. {choices}')

    def _poll_end(self, _args):
        poll = self.data['poll']
        if not poll or not poll['open']:
            raise HTTPException(409, 'There is no open chat poll.')
        self._commit({'poll': {**poll, 'open': False}})
        if self.recap_poll:
            self.recap_poll(self.snapshot()['poll'])
        return 'Chat poll closed.', self._poll_result(poll['id'])

    def _poll_result(self, poll_id):
        poll = self.snapshot()['poll']
        if not poll or poll['id'] != poll_id:
            return None
        summary = '; '.join(f"{choice['name']}: {choice['votes']}" for choice in poll['choices'])
        return poll['platform'], f"Poll closed. {poll['title']} {summary}"

    def _queue_open(self, args):
        self._require_enabled()
        if self.data['queue']['open']:
            raise HTTPException(409, 'Close the current viewer queue before opening another.')
        queue = args.model_dump() | {'open': True, 'entries': []}
        self._commit({'queue': queue})
        return 'Viewer queue opened.', (args.platform, f'{args.title} is open. Use !join to enter or !leave to leave.')

    def _queue_close(self, _args):
        queue = self.data['queue']
        if not queue['open']:
            raise HTTPException(409, 'There is no open viewer queue.')
        self._commit({'queue': {**queue, 'open': False}})
        return 'Viewer queue closed.', (queue['platform'], f"{queue['title']} is closed to new entries.")

    def _queue_next(self, args):
        self._require_enabled()
        queue = self.data['queue']
        if not queue['entries']:
            raise HTTPException(409, 'The viewer queue is empty.')
        chosen = secrets.randbelow(len(queue['entries'])) if args.random else 0
        entries = queue['entries'][:]
        picked = entries.pop(chosen)
        self._commit({'queue': {**queue, 'entries': entries}})
        return f"Picked {picked['user']} from the viewer queue.", (queue['platform'], f"{picked['user']}, you’re up next!")

    def _giveaway_open(self, args):
        self._require_enabled()
        giveaway = self.data['giveaway']
        if giveaway and giveaway['status'] in ('open', 'closed'):
            raise HTTPException(409, 'Draw a winner or cancel the current giveaway first.')
        giveaway = args.model_dump() | {'id': new_id(), 'status': 'open', '_entries': {}, 'winner': None}
        self._commit({'giveaway': giveaway})
        return 'Giveaway opened.', (args.platform, f'{args.title} giveaway is open. Use !raffle to enter for free.')

    def _giveaway_close(self, _args):
        giveaway = self.data['giveaway']
        if not giveaway or giveaway['status'] != 'open':
            raise HTTPException(409, 'There is no open giveaway.')
        self._commit({'giveaway': {**giveaway, 'status': 'closed'}})
        return 'Giveaway entries closed.', (giveaway['platform'], f"Entries for {giveaway['title']} are closed.")

    def _giveaway_draw(self, _args):
        giveaway = self.data['giveaway']
        if not giveaway or giveaway['status'] != 'closed':
            raise HTTPException(409, 'Close entries before drawing a giveaway winner.')
        if not giveaway['_entries']:
            raise HTTPException(409, 'Nobody entered this giveaway.')
        winner = secrets.choice(tuple(giveaway['_entries'].values()))
        self._commit({'giveaway': {**giveaway, 'status': 'drawn', 'winner': winner}})
        return f'{winner} won the giveaway.', (giveaway['platform'], f"Congratulations {winner}! You won {giveaway['title']}.")

    def _giveaway_cancel(self, _args):
        giveaway = self.data['giveaway']
        if not giveaway or giveaway['status'] not in ('open', 'closed'):
            raise HTTPException(409, 'There is no unfinished giveaway.')
        self._commit({'giveaway': {**giveaway, 'status': 'cancelled'}})
        return 'Giveaway cancelled.', (giveaway['platform'], f"The {giveaway['title']} giveaway was cancelled.")

    def _raffle(self, platform, viewer, user):
        giveaway = self.data['giveaway']
        if not giveaway or giveaway['status'] != 'open' or giveaway['platform'] != platform:
            return
        entries = giveaway['_entries']
        if viewer not in entries and len(entries) < MAX_VOTES:
            self._commit({'giveaway': {**giveaway, '_entries': {**entries, viewer: user}}})

    def _quote_add(self, args):
        if len(self.data['quotes']) >= MAX_QUOTES:
            raise HTTPException(409, 'The quote library is full. Remove an old quote before adding more.')
        identifier = self.data['next_quote']
        quote = {'id': identifier, 'text': args.text, 'created_at': _stamp()}
        self._commit({'quotes': [*self.data['quotes'], quote], 'next_quote': identifier + 1})
        return f'Saved quote #{identifier}.', None

    def _quote_remove(self, args):
        previous = self.data['quotes']
        quotes = [quote for quote in previous if quote['id'] != args.id]
        if len(quotes) == len(previous):
            raise HTTPException(404, 'This quote was already removed.')
        self._commit({'quotes': quotes})
        return f'Removed quote #{args.id}.', None

    def _claim_cooldown(self, key, seconds):
        now = time.monotonic()
        if self.cooldowns.get(key, 0) > now:
            return False
        self.cooldowns[key] = now + seconds
        self.cooldowns.move_to_end(key)
        if len(self.cooldowns) > 480:
            self.cooldowns.popitem(last=False)
        return True

    async def handle_chat(self, platform, channel_id, user_id, user, text, *, role='viewer', channel_name=None):
        if platform not in PLATFORMS or not user_id or not channel_id:
            return False, None
        settings = self.data['settings']
        if not settings['enabled']:
            return False, None
        self.chat_lines[platform].append(time.monotonic())
        self.channels[platform] = _clean(channel_name or channel_id, 80)
        match = COMMAND.fullmatch(text[:1000].strip())
        if not match:
            return False, None
        name, body = match[1].lower(), _clean(match[2] or '', 380)
        display_name = _clean(user, 80) or 'Viewer'
        viewer = _identity(platform, channel_id, user_id)
        if name in STATIC_COMMANDS:
            if name == 'addquote' and ROLE_LEVELS.get(role, 0) < 1:
                return True, None
            if name not in ('vote', 'raffle'):
                source = viewer if name in ('join', 'leave') else channel_id
                if not self._claim_cooldown((platform, source, name), 2):
                    return True, None
            return True, await asyncio.to_thread(self._mutate, self._built_in, name, body, platform, viewer, display_name, role)
        command = next((entry for entry in settings['commands'] if entry['name'] == name), None)
        if not command:
            if name == 'counter':
                counter = counter_by_slug(self.store, body)
                if counter:
                    if not self._claim_cooldown((platform, channel_id, name), 5):
                        return True, None
                    return True, f'{counter["name"]}: {counter["value"]:,}'
            return False, None
        if not command['enabled'] or ROLE_LEVELS.get(role, 0) < ROLE_LEVELS[command['permission']]:
            return True, None
        if not self._claim_cooldown((platform, channel_id, name), max(2, command['cooldown_seconds'])):
            return True, None
        return True, _template(command['response'], user=display_name, channel=self.channels[platform], store=self.store)

    def _built_in(self, name, body, platform, viewer, user, role):
        settings = self.data['settings']
        if not settings['enabled']:
            return None
        if name == 'vote':
            return self._vote(platform, viewer, body)
        if name == 'raffle':
            self._raffle(platform, viewer, user)
            return None
        if name in ('join', 'leave', 'queue'):
            return self._participate(name, platform, viewer, user, body)
        if not settings['quotes_enabled']:
            return None
        if name == 'addquote':
            return self._quote_add(QuoteAdd(text=body))[0] if body and ROLE_LEVELS.get(role, 0) >= 1 else None
        quotes = self.data['quotes']
        if not quotes:
            return 'There are no saved quotes yet.'
        quote = (next((row for row in quotes if str(row['id']) == body.removeprefix('#')), None)
                 if body else secrets.choice(quotes))
        return f"#{quote['id']} · {quote['text']}" if quote else 'That quote could not be found.'

    def _vote(self, platform, viewer, body):
        poll = self.data['poll']
        if not poll or not poll['open'] or poll['platform'] != platform or poll['_ends_at'] <= time.time():
            return None
        if viewer in poll['_votes'] or len(poll['_votes']) >= MAX_VOTES:
            return None
        choices = poll['choices']
        index = next((index for index, name in enumerate(choices) if body == str(index+1) or body.casefold() == name.casefold()), None)
        if index is None:
            return None
        self._commit({'poll': {**poll, '_votes': {**poll['_votes'], viewer: index}}})
        # Voting is intentionally quiet, even on busy streams.
        return None

    def _participate(self, name, platform, viewer, user, body):
        queue = self.data['queue']
        if queue['platform'] != platform:
            return None
        entries = queue['entries']
        position = next((i for i, entry in enumerate(entries) if entry['_viewer'] == viewer), None)
        if name == 'queue':
            return f'{user}, your queue position is {position+1}.' if position is not None else None
        if name == 'leave':
            if position is None:
                return None
            self._commit({'queue': {**queue, 'entries': entries[:position] + entries[position+1:]}})
            return f'{user}, you left the viewer queue.'
        if not queue['open'] or position is not None or len(entries) >= queue['capacity']:
            return None
        entry = {'id': new_id(), 'user': user, 'note': body[:200], 'joined_at': _stamp(), '_viewer': viewer}
        self._commit({'queue': {**queue, 'entries': [*entries, entry]}})
        return f'{user}, you’re number {len(entries)+1} in the queue.'

    def _expire_poll(self):
        poll = self.data['poll']
        if poll and poll['open'] and poll['_ends_at'] <= time.time():
            return self._poll_end(None)[1]
        return None

    async def process_once(self, now=None):
        poll = self.data['poll']
        if poll and poll['open'] and poll['_ends_at'] <= time.time():
            notice = await asyncio.to_thread(self._mutate, self._expire_poll)
            if notice:
                await self._post(*notice)
        settings = self.data['settings']
        now = time.monotonic() if now is None else now
        timers = [timer for timer in settings['timers'] if settings['enabled'] and timer['enabled']]
        scheduled = {timer['id'] for timer in timers}
        self.timers = {key: value for key, value in self.timers.items() if key in scheduled}
        for timer in timers:
            identifier, platform = timer['id'], timer['platform']
            interval = timer['interval_minutes'] * 60
            schedule = (platform, interval)
            previous, due = self.timers.get(identifier, (None, 0))
            if previous != schedule:
                self.timers[identifier] = (schedule, now + interval)
                continue
            if now < due or now < self.platform_due.get(platform, 0):
                continue
            lines = sum(line > now-300 for line in self.chat_lines[platform])
            if lines < max(1, timer['min_lines']):
                continue
            self.timers[identifier] = (schedule, now + interval)
            self.platform_due[platform] = now + 15
            await self._post(platform, _template(timer['message'], channel=self.channels.get(platform, ''), store=self.store))

    async def _worker(self):
        while True:
            self.changed.clear()
            try:
                await self.process_once()
            except HTTPException:
                logger.warning('Mymio could not update the current chatbot timer or poll.')
            poll = self.data['poll']
            if not self.timers and not (poll and poll['open']):
                await self.changed.wait()
                continue
            try:
                await asyncio.wait_for(self.changed.wait(), timeout=5)
            except TimeoutError:
                pass


@router.get('')
async def tools_status(request: Request):
    desktop_request(request)
    return request.app.state.chatbot_tools.snapshot()


@router.put('')
async def save_tools(data: dict, request: Request):
    desktop_request(request, changing=True)
    return await request.app.state.chatbot_tools.save(data)


@router.post('/{operation}')
async def run_tool(operation: str, data: dict, request: Request):
    desktop_request(request, changing=True)
    return await request.app.state.chatbot_tools.execute(operation, data)

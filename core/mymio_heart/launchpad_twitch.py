"""Twitch channel controls for Launchpad. OAuth credentials are memory-only."""

from __future__ import annotations

import asyncio
import json
import re
import time
from contextlib import suppress
from dataclasses import dataclass, field
from http.client import HTTPException as HTTPClientError, HTTPSConnection
from typing import Annotated, Literal
from urllib.parse import urlencode, urlsplit

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

from .launchpad_network import desktop_request
from .twitch_eventsub import CHAT, CHAT_MODERATION, REDEMPTIONS, TwitchEvents

VALIDATE_HOST = 'id.twitch.tv'
HELIX_HOST = 'api.twitch.tv'
PREVIEW_HOST = 'static-cdn.jtvnw.net'
REVALIDATE_AFTER = 3600
MAX_RESPONSE = 512 * 1024

_CAPABILITIES = {
    'channel_settings': {'channel:manage:broadcast', 'user:edit:broadcast'},
    'stream_preview': set(),
    'polls_read': {'channel:read:polls', 'channel:manage:polls'},
    'polls_manage': {'channel:manage:polls'},
    'predictions_read': {'channel:read:predictions', 'channel:manage:predictions'},
    'predictions_manage': {'channel:manage:predictions'},
    'ads_read': {'channel:read:ads'},
    'ads_manage': {'channel:manage:ads'},
    'chat_send': {'user:write:chat'},
    'chat_read': {'user:read:chat'},
    'chat_delete': {'moderator:manage:chat_messages'},
    'moderation_ban': {'moderator:manage:banned_users'},
    'rewards_read': {'channel:read:redemptions', 'channel:manage:redemptions'},
    'rewards_manage': {'channel:manage:redemptions'},
}


class TwitchInput(BaseModel):
    model_config = ConfigDict(strict=True, extra='forbid', str_strip_whitespace=True)

    @field_validator('*', mode='before')
    @classmethod
    def visible_text(cls, value):
        strings = value if isinstance(value, list) else (value,)
        if any(isinstance(item, str) and re.search(r'[\x00-\x1f\x7f\ud800-\udfff]', item) for item in strings):
            raise ValueError('Use text without hidden control characters.')
        return value


CategoryID = Annotated[str, Field(pattern=r'^\d{0,32}$')]
EntityID = Annotated[str, Field(pattern=r'^[a-zA-Z0-9_-]{1,80}$')]
TwitchUserID = Annotated[str, Field(pattern=r'^[0-9]{1,32}$')]
Option = Annotated[str, Field(min_length=1, max_length=25)]


class ChannelUpdate(TwitchInput):
    title: Annotated[str, Field(min_length=1, max_length=140)] | None = None
    category_id: CategoryID | None = None
    tags: list[Annotated[str, Field(min_length=1, max_length=25, pattern=r'^[^\s]+$')]] | None = Field(default=None,max_length=10)

    @model_validator(mode='after')
    def has_update(self):
        if self.title is None and self.category_id is None and self.tags is None:
            raise ValueError('Enter a title or select a category.')
        return self


class CategorySearch(TwitchInput):
    query: str = Field(min_length=1, max_length=120)


class PollStart(TwitchInput):
    title: str = Field(min_length=1, max_length=60)
    choices: list[Option] = Field(min_length=2, max_length=5)
    duration: int = Field(ge=15, le=1800)
    points_per_vote: int | None = Field(default=None, ge=1, le=1_000_000)


class PollEnd(TwitchInput):
    id: EntityID
    status: Literal['TERMINATED', 'ARCHIVED']


class PredictionStart(TwitchInput):
    title: str = Field(min_length=1, max_length=45)
    outcomes: list[Option] = Field(min_length=2, max_length=10)
    duration: int = Field(ge=1, le=1800)


class PredictionEnd(TwitchInput):
    id: EntityID
    status: Literal['LOCKED', 'CANCELED', 'RESOLVED']
    winning_outcome_id: EntityID | None = None

    @model_validator(mode='after')
    def match_outcome(self):
        if (self.winning_outcome_id is not None) != (self.status == 'RESOLVED'):
            raise ValueError('Choose a winning outcome only when resolving a prediction.')
        return self


class ChatSend(TwitchInput):
    message: str = Field(min_length=1, max_length=500)
    reply_parent_message_id: EntityID | None = None


class ChatDelete(TwitchInput):
    message_id: EntityID


class TwitchUser(TwitchInput):
    user_id: TwitchUserID


class BanUser(TwitchUser):
    duration: int | None = Field(default=None, ge=1, le=1_209_600)
    reason: str | None = Field(default=None, min_length=1, max_length=500)


class FindUser(TwitchInput):
    login: str = Field(pattern=r'^[a-zA-Z0-9_]{1,25}$')


class CreateReward(TwitchInput):
    title: str = Field(min_length=1, max_length=45)
    cost: int = Field(ge=1, le=1_000_000_000)
    prompt: str = Field(default='Enter your question for the persona.', min_length=1, max_length=200)
    cooldown_seconds: int | None = Field(default=None, ge=1, le=2**53 - 1)


class UpdateRedemption(TwitchInput):
    reward_id: EntityID
    id: EntityID
    status: Literal['FULFILLED', 'CANCELED']


_OPERATIONS = {
    'twitch_channel': (TwitchInput, None),
    'twitch_update_channel': (ChannelUpdate, 'channel_settings'),
    'twitch_search_categories': (CategorySearch, None),
    'twitch_stream': (TwitchInput, 'stream_preview'),
    'twitch_polls': (TwitchInput, 'polls_read'),
    'twitch_create_poll': (PollStart, 'polls_manage'),
    'twitch_end_poll': (PollEnd, 'polls_manage'),
    'twitch_predictions': (TwitchInput, 'predictions_read'),
    'twitch_create_prediction': (PredictionStart, 'predictions_manage'),
    'twitch_end_prediction': (PredictionEnd, 'predictions_manage'),
    'twitch_ads': (TwitchInput, 'ads_read'),
    'twitch_snooze_ad': (TwitchInput, 'ads_manage'),
    'twitch_send_chat': (ChatSend, 'chat_send'),
    'twitch_delete_chat_message': (ChatDelete, 'chat_delete'),
    'twitch_ban_user': (BanUser, 'moderation_ban'),
    'twitch_unban_user': (TwitchUser, 'moderation_ban'),
    'twitch_find_user': (FindUser, None),
    'twitch_rewards': (TwitchInput, 'rewards_read'),
    'twitch_create_reward': (CreateReward, 'rewards_manage'),
    'twitch_update_redemption': (UpdateRedemption, 'rewards_manage'),
}
TWITCH_COMMANDS = frozenset(_OPERATIONS)


@dataclass
class _Session:
    token: str = field(repr=False)
    client_id: str
    user_id: str
    login: str
    scopes: frozenset[str]
    expires_at: float


def _http(method, host, path, headers, query, body):
    if query:
        path += '?' + urlencode(query)
    payload = None if body is None else json.dumps(body, ensure_ascii=False).encode('utf-8')
    connection = HTTPSConnection(host, timeout=7)
    try:
        connection.request(method, path, body=payload, headers={
            **headers, 'Accept': 'application/json', **({'Content-Type': 'application/json'} if payload is not None else {}),
        })
        response = connection.getresponse()
        if response.status == 204 or response.status >= 300:
            return response.status, {}
        content = response.read(MAX_RESPONSE + 1)
        if len(content) > MAX_RESPONSE:
            raise ValueError('Oversize response')
        document = json.loads(content)
        if not isinstance(document, dict):
            raise ValueError('Unexpected response')
        return response.status, document
    except (OSError, HTTPClientError, ValueError, RecursionError):
        raise HTTPException(502, 'Mymio could not get a response from Twitch. Check Twitch before retrying.') from None
    finally:
        connection.close()


async def _request(method, host, path, headers, query=None, body=None):
    return await asyncio.to_thread(_http, method, host, path, headers, query, body)


def _text(value, limit=140):
    return value[:limit] if isinstance(value, str) else ''


def _count(value):
    return value if type(value) is int and 0 <= value <= 2**53 - 1 else 0


def _rows(value, limit=20):
    return [row for row in value[:limit] if isinstance(row, dict)] if isinstance(value, list) else []


def _timestamp(row, key):
    return _text(row.get(key), 40) or None


def _preview(url):
    if not isinstance(url, str) or len(url) > 500:
        return None
    try:
        parts = urlsplit(url)
        if (parts.scheme != 'https' or parts.netloc != PREVIEW_HOST or
                not re.fullmatch(r'/previews-ttv/[a-zA-Z0-9_\-{}]+\.jpg', parts.path)):
            return None
    except ValueError:
        return None
    return 'https://' + PREVIEW_HOST + parts.path.replace('{width}', '640').replace('{height}', '360')


def _channel(row):
    return {'title': _text(row.get('title')), 'category_id': _text(row.get('game_id'), 32),
            'category_name': _text(row.get('game_name')), 'display_name': _text(row.get('broadcaster_name'), 80),
            'login': _text(row.get('broadcaster_login'), 25)}


def _stream(row):
    return {'live': row.get('type') == 'live', 'title': _text(row.get('title')),
            'category_name': _text(row.get('game_name')), 'viewer_count': _count(row.get('viewer_count')),
            'started_at': _timestamp(row, 'started_at'), 'thumbnail_url': _preview(row.get('thumbnail_url'))}


def _choice(row, counts):
    return {'id': _text(row.get('id'), 80), 'title': _text(row.get('title'), 25),
            **{key: _count(row.get(key)) for key in counts}}


def _poll(row):
    return {'id': _text(row.get('id'), 80), 'title': _text(row.get('title'), 60), 'status': _text(row.get('status'), 20),
            'duration': _count(row.get('duration')), 'started_at': _timestamp(row, 'started_at'),
            'ended_at': _timestamp(row, 'ended_at'),
            'choices': [_choice(choice, ('votes', 'channel_points_votes')) for choice in _rows(row.get('choices'), 5)]}


def _prediction(row):
    return {'id': _text(row.get('id'), 80), 'title': _text(row.get('title'), 45), 'status': _text(row.get('status'), 20),
            'duration': _count(row.get('prediction_window')), 'created_at': _timestamp(row, 'created_at'),
            'ended_at': _timestamp(row, 'ended_at'), 'locked_at': _timestamp(row, 'locked_at'),
            'winning_outcome_id': _text(row.get('winning_outcome_id'), 80) or None,
            'outcomes': [_choice(choice, ('users', 'channel_points')) for choice in _rows(row.get('outcomes'), 10)]}


def _ads(row):
    required = ('snooze_count', 'snooze_refresh_at', 'next_ad_at')
    optional = ('duration', 'last_ad_at', 'preroll_free_time')
    return {**{key: _count(row.get(key)) for key in required},
            **{key: _count(row.get(key)) for key in optional if key in row}}


def _reward(row):
    return {'id': _text(row.get('id'), 80), 'title': _text(row.get('title'), 45), 'cost': _count(row.get('cost')),
            'enabled': row.get('is_enabled') is True, 'paused': row.get('is_paused') is True,
            'requires_input': row.get('is_user_input_required') is True,
            'auto_fulfill': row.get('should_redemptions_skip_request_queue') is True}


def _accepted_choice_text(choices):
    if len({choice.casefold() for choice in choices}) != len(choices):
        raise HTTPException(400, 'Use a different name for each choice.')
    return [{'title': text} for text in choices]


class TwitchControl:
    def __init__(self, request=None, *, open_event_socket=None):
        self._request = request or _request
        self._session: _Session | None = None
        self._watcher: asyncio.Task | None = None
        self._connection = asyncio.Lock()
        self._requests = asyncio.Semaphore(6)
        self._events = TwitchEvents(open_event_socket)
        self._event_handler = None
        self._wants_chat = self._wants_redemptions = self._wants_moderation = False

    def _current(self):
        session = self._session
        return session if session and time.monotonic() < session.expires_at else None

    def status(self):
        session = self._current()
        return {'connected': session is not None,
                'channel': {'id': session.user_id, 'login': session.login} if session else None,
                'events': self._events.status() if session else {'status': 'off', 'chat': False, 'redemptions': False, 'message': ''},
                'capabilities': {key: bool(session and (not scopes or scopes & session.scopes))
                                 for key, scopes in _CAPABILITIES.items()}}

    async def set_event_handler(self, callback, *, chat, redemptions, moderation=False):
        """Run EventSub when Live requests one or both enabled input streams."""
        async with self._connection:
            if callback != self._event_handler:
                await self._events.stop()
            self._event_handler = callback
            self._wants_chat, self._wants_redemptions = chat, redemptions
            self._wants_moderation = moderation
            await self._sync_events()

    async def _sync_events(self):
        member = self._current()
        if not member or not self._event_handler:
            await self._events.stop()
            return
        capabilities = self.status()['capabilities']
        topics = tuple(topic for topic, wanted in (
            (CHAT, self._wants_chat and capabilities['chat_read']),
            (REDEMPTIONS, self._wants_redemptions and capabilities['rewards_read']),
        ) if wanted)
        if CHAT in topics and self._wants_moderation:
            topics += CHAT_MODERATION

        async def subscribe(topic, session_id):
            condition = {'broadcaster_user_id': member.user_id}
            if topic == CHAT or topic in CHAT_MODERATION:
                condition['user_id'] = member.user_id
            await self._helix(member, 'POST', '/eventsub/subscriptions', body={
                'type': topic, 'version': '1', 'condition': condition,
                'transport': {'method': 'websocket', 'session_id': session_id},
            })

        async def receive(event):
            if self._current() is member and self._event_handler is not None:
                await self._event_handler(event)

        await self._events.configure(member.user_id, topics, subscribe, receive)

    async def _validate(self, token):
        async with self._requests:
            code, data = await self._request('GET', VALIDATE_HOST, '/oauth2/validate', {'Authorization': 'OAuth '+token})
        if code in (400, 401, 403):
            raise HTTPException(401, 'Twitch did not accept this access token. Enter a valid Twitch user access token.')
        if code != 200:
            raise HTTPException(502, 'Twitch could not validate the connection. Try again later.')
        client_id = data.get('client_id')
        user_id = data.get('user_id')
        login = data.get('login')
        scopes = data.get('scopes')
        expires = data.get('expires_in')
        if not isinstance(user_id, str) or not re.fullmatch(r'[0-9]{1,32}', user_id):
            raise HTTPException(400, 'Use a Twitch user access token for your channel.')
        if (not isinstance(client_id, str) or not re.fullmatch(r'[a-zA-Z0-9_-]{1,128}', client_id) or
                not isinstance(login, str) or not re.fullmatch(r'[a-zA-Z0-9_]{1,25}', login) or
                not isinstance(scopes, list) or not all(isinstance(scope, str) for scope in scopes) or
                type(expires) is not int or expires <= 0):
            raise HTTPException(401, 'Twitch could not verify this user token. Enter a current access token.')
        return _Session(token, client_id, user_id, login, frozenset(scopes), time.monotonic() + expires)

    async def connect(self, token, *, studio_task=None):
        token = token.strip().removeprefix('oauth:') if isinstance(token, str) else ''
        if not re.fullmatch(r'[a-zA-Z0-9._~+\-=]{1,4096}', token):
            raise HTTPException(400, 'Enter a Twitch user access token.')
        async with self._connection:
            session = await self._validate(token)
            if studio_task:
                from .studio_platforms import check_studio_connection
                check_studio_connection(self._current(), session, "Twitch", studio_task, _CAPABILITIES)
            await self._disconnect()
            self._session = session
            self._watcher = asyncio.create_task(self._keep_valid(session))
            await self._sync_events()
        return self.status()

    async def _disconnect(self):
        self._session = None
        watcher, self._watcher = self._watcher, None
        if watcher:
            watcher.cancel()
            with suppress(asyncio.CancelledError):
                await watcher
        await self._events.stop()

    async def close(self):
        async with self._connection:
            await self._disconnect()

    async def _keep_valid(self, session):
        # Twitch requires third-party sessions to be revalidated hourly.
        interval = REVALIDATE_AFTER
        while self._session is session:
            await asyncio.sleep(max(0, min(interval, session.expires_at - time.monotonic())))
            if self._current() is None:
                self._session = None
                await self._events.stop()
                return
            try:
                updated = await self._validate(session.token)
            except HTTPException as error:
                if error.status_code in (400, 401):
                    self._session = None
                    await self._events.stop()
                    return
                interval = 90
                continue
            if updated.user_id != session.user_id or updated.client_id != session.client_id:
                self._session = None
                await self._events.stop()
                return
            scopes_changed = session.scopes != updated.scopes
            session.login, session.scopes, session.expires_at = updated.login, updated.scopes, updated.expires_at
            if scopes_changed:
                async with self._connection:
                    await self._sync_events()
            interval = REVALIDATE_AFTER

    async def _helix(self, session, method, path, query=None, body=None, *, row_limit=20):
        async with self._requests:
            if self._current() is not session:
                raise HTTPException(401, 'Reconnect Twitch on the desktop.')
            code, data = await self._request(method, HELIX_HOST, '/helix'+path,
                {'Authorization': 'Bearer '+session.token, 'Client-Id': session.client_id}, query, body)
        if code in (200, 202, 204):
            return _rows(data.get('data'), row_limit)
        if code == 401:
            if self._session is session:
                self._session = None
            raise HTTPException(401, 'Twitch expired or rejected the connection. Reconnect on the desktop.')
        if code == 429:
            raise HTTPException(429, 'Twitch is busy. Give it a moment before trying again.')
        if code in (400, 403, 404, 409):
            raise HTTPException(code, 'Twitch declined this action. Check its current state and your channel permissions.')
        raise HTTPException(502, 'Twitch could not confirm the result. Check Twitch before retrying.')

    async def studio_sources(self, collection, *, clip_id=None):
        """Use the desktop channel's validated identity for read-only editing sources."""
        from .studio_platforms import twitch_sources

        session = self._current()
        return await twitch_sources(session, self._helix, collection, clip_id)

    async def execute(self, op, data):
        operation = _OPERATIONS.get(op)
        if operation is None:
            raise HTTPException(400, 'Choose a supported Twitch control.')
        model, capability = operation
        try:
            args = model.model_validate(data).model_dump(exclude_none=True)
        except ValidationError as error:
            problem = error.errors(include_input=False, include_url=False)[0]
            key = '.'.join(str(part) for part in problem['loc'])
            raise HTTPException(400, (key + ': ' if key else '') + problem['msg']) from None
        session = self._current()
        if session is None:
            raise HTTPException(409, 'Connect Twitch on the desktop first.')
        if capability and not self.status()['capabilities'][capability]:
            raise HTTPException(403, 'Your Twitch access token needs permission for this control. Reconnect on the desktop.')
        broadcaster = {'broadcaster_id': session.user_id}
        if op == 'twitch_channel':
            rows = await self._helix(session, 'GET', '/channels', broadcaster)
            return {'channel': _channel(rows[0]) if rows else None}
        if op == 'twitch_update_channel':
            settings = {'game_id' if key == 'category_id' else key: value for key, value in args.items()}
            await self._helix(session, 'PATCH', '/channels', broadcaster, settings)
            return {'message': 'Twitch confirmed the channel update.'}
        if op == 'twitch_search_categories':
            rows = await self._helix(session, 'GET', '/search/categories', {'query': args['query'], 'first': 15})
            return {'categories': [{'id': _text(row.get('id'), 32), 'name': _text(row.get('name'))} for row in rows]}
        if op == 'twitch_stream':
            rows = await self._helix(session, 'GET', '/streams', {'user_id': session.user_id})
            return {'stream': _stream(rows[0] if rows else {})}
        if op in ('twitch_polls', 'twitch_create_poll', 'twitch_end_poll'):
            return await self._engagement(session, op, args, 'polls', broadcaster, _poll)
        if op in ('twitch_predictions', 'twitch_create_prediction', 'twitch_end_prediction'):
            return await self._engagement(session, op, args, 'predictions', broadcaster, _prediction)
        if op == 'twitch_send_chat':
            rows = await self._helix(session, 'POST', '/chat/messages', body={
                **broadcaster, 'sender_id': session.user_id, **args,
            })
            if not rows or rows[0].get('is_sent') is not True:
                raise HTTPException(409, 'Twitch did not send this chat message. Check chat moderation or rate limits.')
            return {'message': 'Message sent to Twitch chat.'}
        if op == 'twitch_find_user':
            rows = await self._helix(session, 'GET', '/users', {'login': args['login'].lower()})
            user = rows[0] if rows else None
            return {'user': {'id': _text(user.get('id'), 32), 'login': _text(user.get('login'), 25),
                             'name': _text(user.get('display_name'), 80)} if user else None}
        if op in {'twitch_delete_chat_message', 'twitch_ban_user', 'twitch_unban_user'}:
            return await self._moderate(session, op, args, broadcaster)
        if op in {'twitch_rewards', 'twitch_create_reward', 'twitch_update_redemption'}:
            return await self._channel_points(session, op, args, broadcaster)
        snooze = op == 'twitch_snooze_ad'
        rows = await self._helix(session, 'POST' if snooze else 'GET',
            '/channels/ads/schedule/snooze' if snooze else '/channels/ads', broadcaster)
        result = {'ads': _ads(rows[0]) if rows else None}
        if snooze:
            result['message'] = 'Twitch snoozed the upcoming ad.'
        return result

    async def _moderate(self, session, op, args, broadcaster):
        moderators = {**broadcaster, 'moderator_id': session.user_id}
        if op == 'twitch_delete_chat_message':
            await self._helix(session, 'DELETE', '/moderation/chat', {**moderators, **args})
            return {'message': 'Twitch deleted the chat message.'}
        if args['user_id'] == session.user_id:
            raise HTTPException(400, 'Choose a viewer other than the channel owner.')
        if op == 'twitch_unban_user':
            await self._helix(session, 'DELETE', '/moderation/bans', {**moderators, **args})
            return {'message': 'Twitch removed the ban or timeout.'}
        await self._helix(session, 'POST', '/moderation/bans', moderators, {'data': args})
        return {'message': 'Twitch timed out the viewer.' if 'duration' in args else 'Twitch banned the viewer.'}

    async def _channel_points(self, session, op, args, broadcaster):
        path = '/channel_points/custom_rewards'
        if op == 'twitch_rewards':
            rows = await self._helix(session, 'GET', path, broadcaster, row_limit=50)
            return {'rewards': [_reward(row) for row in rows]}
        if op == 'twitch_create_reward':
            cooldown = args.pop('cooldown_seconds', None)
            fields = {**args, 'is_user_input_required': True, 'should_redemptions_skip_request_queue': False}
            if cooldown is not None:
                fields.update(is_global_cooldown_enabled=True, global_cooldown_seconds=cooldown)
            rows = await self._helix(session, 'POST', path, broadcaster, fields)
            if not rows or not rows[0].get('id'):
                raise HTTPException(502, 'Twitch did not confirm the created reward. Check Twitch before retrying.')
            return {'reward': _reward(rows[0]), 'message': 'Twitch created the Channel Points reward.'}
        try:
            rows = await self._helix(session, 'PATCH', path+'/redemptions',
                {**broadcaster, 'reward_id': args['reward_id'], 'id': args['id']}, {'status': args['status']})
        except HTTPException as error:
            if error.status_code == 403:
                raise HTTPException(403, 'Twitch allows only the app that created this reward to update its redemptions.') from None
            raise
        if not rows or rows[0].get('status') != args['status']:
            raise HTTPException(502, 'Twitch did not confirm the redemption change. Check Twitch before retrying.')
        return {'redemption': {'id': args['id'], 'reward_id': args['reward_id'], 'status': args['status']},
                'message': 'Twitch updated the redemption.'}

    async def _engagement(self, session, op, args, key, broadcaster, public):
        label = 'Poll' if key == 'polls' else 'Prediction'
        path = '/'+key
        if op == 'twitch_'+key:
            rows = await self._helix(session, 'GET', path, {**broadcaster, 'first': 10})
            return {key: [public(row) for row in rows]}
        create = op.startswith('twitch_create_')
        fields = {**broadcaster, **args}
        if create and key == 'polls':
            fields['choices'] = _accepted_choice_text(fields['choices'])
            points = fields.pop('points_per_vote', None)
            if points:
                fields.update(channel_points_voting_enabled=True, channel_points_per_vote=points)
        if create and key == 'predictions':
            fields['outcomes'] = _accepted_choice_text(fields['outcomes'])
            fields['prediction_window'] = fields.pop('duration')
        rows = await self._helix(session, 'POST' if create else 'PATCH', path, body=fields)
        return {key: [public(row) for row in rows], 'message': label+(' started.' if create else ' updated.')}


router = APIRouter(prefix='/api/launchpad/twitch')


@router.put('')
async def connect_twitch(request: Request):
    transport = desktop_request(request, changing=True)
    raw = bytearray()
    async for part in request.stream():
        if len(raw) + len(part) > 8192:
            raise HTTPException(413, 'The Twitch access token is too long.')
        raw.extend(part)
    try:
        data = json.loads(raw)
        if (not isinstance(data, dict) or 'token' not in data or set(data) - {'token', 'studio_task'}
                or ('studio_task' in data and data['studio_task'] not in ('clips', 'download', 'markers'))):
            raise ValueError()
    except (ValueError, RecursionError):
        raise HTTPException(400, 'Enter a Twitch user access token.') from None
    status = await transport.service.twitch.connect(data['token'], studio_task=data.get('studio_task'))
    transport.notify()
    return JSONResponse(status, headers={'Cache-Control': 'no-store'})


@router.delete('')
async def disconnect_twitch(request: Request):
    transport = desktop_request(request, changing=True)
    await transport.service.twitch.close()
    transport.notify()
    return JSONResponse(transport.service.twitch.status(), headers={'Cache-Control': 'no-store'})

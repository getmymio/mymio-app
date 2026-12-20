"""Official Kick chat, moderation and channel reward controls for Mymio Live."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import datetime, timezone
from http.client import HTTPException as HTTPClientError, HTTPSConnection
import json
import re
from time import time
from typing import Annotated, Literal
from urllib.parse import urlencode

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictInt, ValidationError, field_validator
import regex

from .launchpad_network import desktop_request


API_HOST = 'api.kick.com'
OAUTH_HOST = 'id.kick.com'
MAX_RESPONSE = 1024 * 1024
MAX_REDEMPTION_PAGES = 4
REWARDS = '/channels/rewards'
REDEMPTIONS = REWARDS + '/redemptions'
_CAPABILITIES = {
    'chat_send': {'chat:write'},
    'chat_delete': {'moderation:chat_message:manage'},
    'chat_ban': {'moderation:ban'},
    'rewards_read': {'channel:rewards:read', 'channel:rewards:write'},
    'rewards_manage': {'channel:rewards:write'},
    'events': {'events:subscribe'},
}


class KickInput(BaseModel):
    model_config = ConfigDict(strict=True, extra='forbid', str_strip_whitespace=True)

    @field_validator('*', mode='before')
    @classmethod
    def visible_text(cls, value):
        if isinstance(value, str) and re.search(r'[\x00-\x1f\x7f\ud800-\udfff]', value):
            raise ValueError('Use text without hidden control characters.')
        return value


EntityID = Annotated[str, Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')]
UserID = Annotated[str, Field(pattern=r'^[1-9][0-9]{0,19}$')] | Annotated[StrictInt, Field(gt=0, lt=2**64)]
RewardID = Annotated[str, Field(pattern=r'^[0-7][0-9A-HJKMNP-TV-Z]{25}$')]
RewardStatus = Literal['pending', 'accepted', 'rejected']


class ChatMessage(KickInput):
    message: str = Field(min_length=1, max_length=2048)
    reply_to_message_id: EntityID | None = None

    @field_validator('message')
    @classmethod
    def within_byte_limit(cls, value):
        if len(value.encode('utf-8')) > 2048 or len(regex.findall(r'\X', value)) > 500:
            raise ValueError('This message is too long for Kick chat.')
        return value


class DeleteChat(KickInput):
    message_id: EntityID


class ChatUser(KickInput):
    user_id: UserID

    @field_validator('user_id')
    @classmethod
    def valid_user_id(cls, value):
        if int(value) >= 2**64:
            raise ValueError('Use a valid Kick user ID.')
        return value


class BanUser(ChatUser):
    reason: str | None = Field(default=None, max_length=100)
    duration: int | None = Field(default=None, ge=1, le=10080)


class CreateReward(KickInput):
    title: str = Field(min_length=1, max_length=50)
    cost: int = Field(ge=1, le=2**31 - 1)
    description: str = Field(default='', max_length=200)
    require_input: bool = True


class ReadRedemptions(KickInput):
    reward_id: RewardID | None = None
    status: RewardStatus = 'pending'
    cursor: str | None = Field(default=None, min_length=1, max_length=1200)


class UpdateRedemption(KickInput):
    id: RewardID
    status: Literal['accepted', 'rejected']


_OPERATIONS = {
    'kick_send_chat': (ChatMessage, 'chat_send'),
    'kick_delete_chat': (DeleteChat, 'chat_delete'),
    'kick_ban_user': (BanUser, 'chat_ban'),
    'kick_unban_user': (ChatUser, 'chat_ban'),
    'kick_rewards': (KickInput, 'rewards_read'),
    'kick_create_reward': (CreateReward, 'rewards_manage'),
    'kick_redemptions': (ReadRedemptions, 'rewards_read'),
    'kick_update_redemption': (UpdateRedemption, 'rewards_manage'),
}
KICK_COMMANDS = frozenset(_OPERATIONS)


@dataclass(frozen=True)
class KickSession:
    token: str = field(repr=False)
    user_id: int
    login: str
    scopes: frozenset[str]
    expires_at: float


def _http(method, host, path, headers, query, body):
    if query:
        path += '?' + urlencode(query, doseq=True)
    payload = None if body is None else json.dumps(body, ensure_ascii=False).encode('utf-8')
    connection = HTTPSConnection(host, timeout=7)
    try:
        connection.request(method, path, body=payload, headers={
            **headers, 'Accept': 'application/json', **({'Content-Type': 'application/json'} if payload is not None else {}),
        })
        result = connection.getresponse()
        if result.status == 204 or result.status >= 300:
            return result.status, {}
        content = result.read(MAX_RESPONSE + 1)
        if len(content) > MAX_RESPONSE:
            raise ValueError('Oversize response')
        document = json.loads(content) if content else {}
        if not isinstance(document, dict):
            raise ValueError('Unexpected response')
        return result.status, document
    except (OSError, HTTPClientError, ValueError, RecursionError):
        raise HTTPException(502, 'Mymio could not get a response from Kick. Check Kick before retrying.') from None
    finally:
        connection.close()


async def _request(method, host, path, headers, query=None, body=None):
    return await asyncio.to_thread(_http, method, host, path, headers, query, body)


def _object(value):
    return value if isinstance(value, dict) else {}


def _rows(value, limit=50):
    return [row for row in value[:limit] if isinstance(row, dict)] if isinstance(value, list) else []


def _text(value, limit):
    return ''.join(char for char in value[:limit] if char.isprintable() or char in '\u200c\u200d') if isinstance(value, str) else ''


def _public_reward(row):
    cost = row.get('cost')
    return {'id': _text(row.get('id'), 80), 'title': _text(row.get('title'), 50),
            'description': _text(row.get('description'), 200), 'cost': cost if type(cost) is int and cost > 0 else 0,
            **{key: row[key] for key in ('is_enabled', 'is_paused', 'is_user_input_required', 'can_manage')
               if type(row.get(key)) is bool}}


def _parse_stamp(raw):
    value = _text(raw, 48)
    try:
        stamp = datetime.fromisoformat(value)
        return stamp.astimezone(timezone.utc) if stamp.tzinfo else None
    except (ValueError, OverflowError):
        return None


def _public_redemptions(response):
    rows = []
    for group in _rows(response.get('data')):
        reward = _object(group.get('reward'))
        reward_id = _text(reward.get('id'), 80)
        for redemption in _rows(group.get('redemptions'), 100):
            redeemer = _object(redemption.get('redeemer'))
            sender = redeemer.get('user_id')
            identifier = _text(redemption.get('id'), 80)
            stamp = _parse_stamp(redemption.get('redeemed_at'))
            if not identifier or not reward_id or not stamp or type(sender) is not int or sender <= 0:
                continue
            name = _text(redeemer.get('username') or redeemer.get('name'), 80)
            rows.append({'id': identifier, 'reward_id': reward_id, 'reward_title': _text(reward.get('title'), 50),
                         'can_manage': reward.get('can_manage') is True, 'user_id': str(sender), 'user': name,
                         'text': _text(redemption.get('user_input'), 500), 'status': _text(redemption.get('status'), 10),
                         'created_at': stamp.isoformat()})
    cursor = _text(_object(response.get('pagination')).get('next_cursor'), 1200)
    return {'redemptions': rows, **({'cursor': cursor} if cursor else {})}


class KickChatControl:
    def __init__(self, request=None):
        self._request = request or _request
        self._session: KickSession | None = None
        self._connection = asyncio.Lock()
        self._requests = asyncio.Semaphore(4)

    def _current(self):
        session = self._session
        return session if session and time() < session.expires_at else None

    def status(self):
        session = self._current()
        return {'connected': session is not None,
                'channel': {'id': str(session.user_id), 'login': session.login} if session else None,
                'capabilities': {key: bool(session and scopes & session.scopes) for key, scopes in _CAPABILITIES.items()}}

    async def connect(self, token, *, studio_task=None):
        token = token.strip() if isinstance(token, str) else ''
        if not re.fullmatch(r'[A-Za-z0-9._~+\-=]{1,4096}', token):
            raise HTTPException(400, 'Enter a Kick user access token.')
        headers = {'Authorization': 'Bearer '+token}
        async with self._connection, self._requests:
            code, result = await self._request('POST', OAUTH_HOST, '/oauth/token/introspect', headers)
            if code in (400, 401, 403):
                raise HTTPException(401, 'Kick did not accept this access token. Enter a current user token.')
            if code != 200:
                raise HTTPException(502, 'Kick could not check your login. Try again later.')
            data = _object(result.get('data'))
            if data.get('active') is not True or data.get('token_type') != 'user':
                raise HTTPException(401, 'Use an active Kick user token for your channel.')
            expires = data.get('exp')
            if type(expires) is not int or expires <= time():
                raise HTTPException(401, 'This Kick token has expired. Use a new user access token.')
            scopes = frozenset(_text(data.get('scope'), 2000).split())
            if 'user:read' not in scopes:
                raise HTTPException(403, 'Your Kick token needs user:read permission to verify your channel.')
            code, result = await self._request('GET', API_HOST, '/public/v1/users', headers)
            rows = _rows(result.get('data'), 1) if code == 200 else []
            user = rows[0] if rows else {}
            user_id = user.get('user_id')
            if type(user_id) is not int or not 0 < user_id < 2**64:
                raise HTTPException(401, 'Kick could not verify the account that owns this token.')
            candidate = KickSession(token, user_id, _text(user.get('name'), 80), scopes, expires)
            if studio_task:
                from .studio_platforms import check_studio_connection
                check_studio_connection(self._current(), candidate, "Kick", studio_task, _CAPABILITIES)
            self._session = candidate
        return self.status()

    async def close(self):
        async with self._connection:
            self._session = None

    async def _api(self, session, method, path, query=None, body=None, *, version=1):
        async with self._requests:
            if self._current() is not session:
                raise HTTPException(401, 'Reconnect Kick on the streaming computer.')
            code, response = await self._request(method, API_HOST, f'/public/v{version}'+path,
                {'Authorization': 'Bearer '+session.token}, query, body)
        if code in (200, 201, 204):
            return response
        if code == 401:
            if self._session is session:
                self._session = None
            raise HTTPException(401, 'Kick expired or rejected this connection. Reconnect on the streaming computer.')
        if code == 429:
            raise HTTPException(429, 'Kick is busy. Give it a moment before trying again.')
        if code in (400, 403, 404, 409, 422):
            raise HTTPException(code, 'Kick declined this action. Check its current state and your channel permissions.')
        raise HTTPException(502, 'Kick could not confirm the result. Check Kick before retrying.')

    async def studio_sources(self):
        from .studio_platforms import kick_sources

        return await kick_sources(self._current(), self._api)

    async def execute(self, op, data):
        operation = _OPERATIONS.get(op)
        if operation is None:
            raise HTTPException(400, 'Choose a supported Kick control.')
        model, capability = operation
        try:
            args = model.model_validate(data).model_dump(exclude_none=True)
        except ValidationError as error:
            issue = error.errors(include_input=False, include_url=False)[0]
            key = '.'.join(str(part) for part in issue['loc'])
            raise HTTPException(400, (key+': ' if key else '') + issue['msg']) from None
        session = self._current()
        if session is None:
            raise HTTPException(409, 'Connect Kick on the streaming computer first.')
        if not self.status()['capabilities'][capability]:
            raise HTTPException(403, 'Your Kick access token needs permission for this control.')
        if op == 'kick_send_chat':
            response = await self._api(session, 'POST', '/chat', body={
                'broadcaster_user_id': session.user_id, 'type': 'user', 'content': args.pop('message'), **args,
            })
            result = _object(response.get('data'))
            if result.get('is_sent') is not True:
                raise HTTPException(409, 'Kick did not send this message. Check chat moderation and rate limits.')
            return {'message': 'Message sent to Kick chat.', 'message_id': _text(result.get('message_id'), 80)}
        if op == 'kick_delete_chat':
            await self._api(session, 'DELETE', '/chat/'+args['message_id'])
            return {'message': 'Kick deleted the chat message.'}
        if op in ('kick_ban_user', 'kick_unban_user'):
            return await self._moderate(session, op, args)
        if op == 'kick_rewards':
            result = await self._api(session, 'GET', REWARDS)
            return {'rewards': [_public_reward(row) for row in _rows(result.get('data'))]}
        if op == 'kick_create_reward':
            result = await self._api(session, 'POST', REWARDS, body={
                'is_user_input_required': args.pop('require_input'), 'should_redemptions_skip_request_queue': False, **args,
            })
            public = _public_reward(_object(result.get('data')))
            if not public['id']:
                raise HTTPException(502, 'Kick did not return the new reward. Check your rewards before retrying.')
            return {'message': 'Kick reward created.', 'reward': public}
        if op == 'kick_redemptions':
            return _public_redemptions(await self._api(session, 'GET', REDEMPTIONS, args))
        return await self._update_redemption(session, args['id'], args['status'])

    async def _moderate(self, session, op, args):
        user_id = int(args.pop('user_id'))
        if user_id == session.user_id:
            raise HTTPException(400, 'Choose a viewer instead of your connected Kick channel.')
        unban = op == 'kick_unban_user'
        await self._api(session, 'DELETE' if unban else 'POST', '/moderation/bans',
                        body={'broadcaster_user_id': session.user_id, 'user_id': user_id, **args})
        if unban:
            return {'message': 'Kick lifted the timeout or ban.'}
        return {'message': 'Kick timed out this viewer.' if 'duration' in args else 'Kick banned this viewer.'}

    async def _update_redemption(self, session, redemption_id, status):
        action = 'accept' if status == 'accepted' else 'reject'
        response = await self._api(session, 'POST', REDEMPTIONS+'/'+action, body={'ids': [redemption_id]})
        failures = _rows(response.get('data'), 1)
        if failures:
            reason = failures[0].get('reason')
            if reason == 'NOT_OWNED':
                raise HTTPException(403, 'Only the app that created this Kick reward can manage its redemptions.')
            raise HTTPException(409, 'Kick could not change this redemption. Check that it is still pending.')
        return {'message': 'Kick redemption '+status+'.'}

    async def pending_reward_events(self, reward_ids: str | tuple[str, ...], after: datetime):
        """Read pending redemptions after an activation time without changing their status."""
        if after.tzinfo is None:
            raise ValueError('Use a timezone-aware Kick reward activation time.')
        reward_ids = (reward_ids,) if isinstance(reward_ids, str) else reward_ids
        if not reward_ids:
            return []
        session = self._current()
        events = {}
        args = {'reward_id': reward_ids[0]} if len(reward_ids) == 1 else {}
        for _page in range(MAX_REDEMPTION_PAGES):
            result = await self.execute('kick_redemptions', args)
            for item in result['redemptions']:
                if item['reward_id'] not in reward_ids or item['status'] != 'pending':
                    continue
                if not item['can_manage']:
                    raise HTTPException(403, 'Only the app that created this Kick reward can process its redemptions.')
                if _parse_stamp(item['created_at']) > after:
                    events[item['id']] = item
            cursor = result.get('cursor')
            if not cursor or cursor == args.get('cursor'):
                break
            args['cursor'] = cursor
        if self._current() is not session:
            raise HTTPException(409, 'The Kick connection changed while checking reward redemptions.')
        nameless = dict.fromkeys(int(item['user_id']) for item in events.values() if not item['user'])
        if nameless:
            # The redemption schema guarantees user IDs. Resolve a bounded set
            # of display names while the session still belongs to this channel.
            try:
                response = await self._api(session, 'GET', '/users', {'id': list(nameless)[:30]})
            except HTTPException as error:
                if error.status_code == 401:
                    raise
            else:
                names = {str(row.get('user_id')): _text(row.get('name'), 80) for row in _rows(response.get('data'), 30)}
                for item in events.values():
                    if not item['user']:
                        item['user'] = names.get(item['user_id'], '')
        return sorted(events.values(), key=lambda row: (row['created_at'], row['id']))


router = APIRouter(prefix='/api/launchpad/kick')


class KickConnection(KickInput):
    token: str = Field(min_length=1, max_length=4096)
    studio_task: Literal["kick"] | None = None


@router.get('')
async def kick_status(request: Request):
    return JSONResponse(desktop_request(request).service.kick.status(), headers={'Cache-Control': 'no-store'})


@router.put('')
async def kick_connect(payload: dict, request: Request):
    transport = desktop_request(request, changing=True)
    try:
        connection = KickConnection.model_validate(payload)
    except ValidationError:
        raise HTTPException(400, 'Enter a Kick user access token.') from None
    status = await transport.service.kick.connect(connection.token, studio_task=connection.studio_task)
    bot = getattr(request.app.state, 'chatbot_live', None)
    if bot:
        await bot.refresh_listeners()
    transport.sockets.notify()
    return JSONResponse(status, headers={'Cache-Control': 'no-store'})


@router.delete('')
async def kick_disconnect(request: Request):
    transport = desktop_request(request, changing=True)
    await transport.service.kick.close()
    bot = getattr(request.app.state, 'chatbot_live', None)
    if bot:
        await bot.refresh_listeners()
    transport.sockets.notify()
    return JSONResponse(transport.service.kick.status(), headers={'Cache-Control': 'no-store'})

"""YouTube Live chat with an in-memory channel owner connection."""

from __future__ import annotations

import asyncio
from collections import OrderedDict
from contextlib import aclosing
from dataclasses import dataclass, field
from datetime import datetime, timezone
from http.client import HTTPException as HTTPClientError, HTTPSConnection
import json
import logging
import re
from time import monotonic
from typing import Annotated
from urllib.parse import parse_qs, urlencode, urlsplit

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from .launchpad_network import desktop_request
from .youtube_chat_stream import StreamError, stream_list as stream_youtube_chat

HOST = 'www.googleapis.com'
API = '/youtube/v3/'
WRITE_SCOPES = {'https://www.googleapis.com/auth/youtube', 'https://www.googleapis.com/auth/youtube.force-ssl'}
READ_SCOPES = {*WRITE_SCOPES, 'https://www.googleapis.com/auth/youtube.readonly'}
POLL_INTERVAL = 15  # Google charges for each request. Respect a longer interval from YouTube.
DISCOVERY_INTERVAL = 60
STREAM_RETRIES = (1, 2)
STREAM_STABLE_SECONDS = 30
STREAM_QUOTA_PAUSE = 60
MAX_RESPONSE = 2 * 1024 * 1024
_VIDEO = re.compile(r'[A-Za-z0-9_-]{11}')
_CHANNEL = re.compile(r'UC[A-Za-z0-9_-]{22}')
_IDENTIFIER = re.compile(r'[A-Za-z0-9_.:/=+\-]{1,512}')
_CHAT_FIELDS = ('nextPageToken,pollingIntervalMillis,offlineAt,'
                'items(id,snippet(type,liveChatId,publishedAt,authorChannelId,displayMessage,textMessageDetails),'
                'authorDetails(channelId,displayName,profileImageUrl,isChatModerator)),'
                'activePollItem(id,snippet(type,liveChatId,pollDetails))')
logger = logging.getLogger(__name__)
router = APIRouter(prefix='/api/launchpad/youtube')


class Operation(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, str_strip_whitespace=True)

    @field_validator('*', mode='before')
    @classmethod
    def visible_text(cls, value):
        for item in value if isinstance(value, list) else (value,):
            if isinstance(item, str) and any(not ch.isprintable() and ch not in '\u200c\u200d' for ch in item):
                raise ValueError('Use a single line without hidden characters.')
        return value


ResourceID = Annotated[str, Field(pattern=r'^[A-Za-z0-9_.:/=+\-]{1,512}$')]


class SendChat(Operation):
    message: str = Field(min_length=1, max_length=200)


class DeleteChat(Operation):
    message_id: ResourceID


class BanUser(Operation):
    user_id: str = Field(pattern=r'^UC[A-Za-z0-9_-]{22}$')
    duration: int | None = Field(default=None, ge=1, le=2**53 - 1)


class UnbanUser(Operation):
    ban_id: ResourceID


class CreatePoll(Operation):
    title: str = Field(min_length=1, max_length=100)
    choices: list[Annotated[str, Field(min_length=1, max_length=50)]] = Field(min_length=2, max_length=4)

    @field_validator('choices')
    @classmethod
    def distinct(cls, value):
        if len({choice.casefold() for choice in value}) != len(value):
            raise ValueError('Use a different name for each choice.')
        return value


class EndPoll(Operation):
    id: ResourceID


_OPERATIONS = {'youtube_send_chat': SendChat, 'youtube_delete_chat_message': DeleteChat,
               'youtube_ban_user': BanUser, 'youtube_unban_user': UnbanUser, 'youtube_polls': Operation,
               'youtube_create_poll': CreatePoll, 'youtube_end_poll': EndPoll}
YOUTUBE_COMMANDS = frozenset(_OPERATIONS)


class YouTubeError(HTTPException):
    def __init__(self, status, message, reason=''):
        super().__init__(status, message)
        self.reason = reason


def _record(value):
    return value if isinstance(value, dict) else {}


def _items(value):
    return (row for row in value if isinstance(row, dict)) if isinstance(value, list) else iter(())


def _text(value, limit):
    return ''.join(ch for ch in value[:limit] if ch.isprintable() or ch in '\u200c\u200d').strip() if isinstance(value, str) else ''


def _safe_id(value, pattern=_IDENTIFIER):
    return value if isinstance(value, str) and pattern.fullmatch(value) else ''


def _video_id(value):
    if value is None or value == '':
        return ''
    if isinstance(value, str) and len(value) <= 512:
        value = value.strip()
        if not value:
            return ''
        if _VIDEO.fullmatch(value):
            return value
        try:
            url = urlsplit(value)
            if url.scheme == 'https' and url.netloc in {'youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'}:
                if url.netloc == 'youtu.be':
                    candidate = url.path.removeprefix('/')
                elif url.path == '/watch':
                    candidate = parse_qs(url.query).get('v', [''])[0]
                else:
                    candidate = url.path.removeprefix('/live/') if url.path.startswith('/live/') else ''
                if _VIDEO.fullmatch(candidate):
                    return candidate
        except ValueError:
            pass
    raise HTTPException(400, 'Enter a YouTube live video URL or its 11-character video ID.')


def _http(method, path, token, query, body):
    if query:
        path += '?' + urlencode(query)
    content = json.dumps(body, ensure_ascii=False).encode('utf-8') if body is not None else None
    headers = {'Accept': 'application/json', **({'Authorization': 'Bearer '+token} if token else {})}
    if content is not None:
        headers['Content-Type'] = 'application/json'
    connection = HTTPSConnection(HOST, timeout=8)
    try:
        connection.request(method, path, body=content, headers=headers)
        response = connection.getresponse()
        if response.status == 204:
            return response.status, {}
        data = response.read(MAX_RESPONSE + 1)
        if len(data) > MAX_RESPONSE:
            raise ValueError('Oversize response')
        return response.status, _record(json.loads(data))
    except (OSError, HTTPClientError, ValueError, RecursionError):
        raise HTTPException(502, 'Mymio could not reach YouTube. Try again shortly.') from None
    finally:
        connection.close()


async def _request(method, path, token=None, query=None, body=None):
    return await asyncio.to_thread(_http, method, path, token, query, body)


def _error(status, payload):
    errors = _items(_record(payload.get('error')).get('errors'))
    reason = next((_text(row.get('reason'), 100) for row in errors), '')
    if status == 401:
        return YouTubeError(401, 'The YouTube access token expired or was rejected. Reconnect YouTube.', reason)
    if reason in {'quotaExceeded', 'dailyLimitExceeded'}:
        return YouTubeError(429, 'Your Google project reached its YouTube API quota. Check the quota in Google Cloud.', reason)
    if reason in {'rateLimitExceeded', 'userRateLimitExceeded'} or status == 429:
        return YouTubeError(429, 'YouTube is rate limiting this request. Wait before trying again.', reason)
    if reason in {'liveChatEnded', 'liveChatDisabled', 'liveChatNotFound'}:
        return YouTubeError(409, 'This YouTube broadcast no longer has an active live chat.', reason)
    if reason in {'accessNotConfigured', 'serviceDisabled'}:
        return YouTubeError(403, 'Enable YouTube Data API v3 in your Google Cloud project.', reason)
    if status == 403:
        return YouTubeError(403, 'YouTube declined this action. Check the token scope and your channel permissions.', reason)
    if status in (400, 404, 409):
        return YouTubeError(status, 'YouTube declined this action. Check the broadcast or the values you entered.', reason)
    return YouTubeError(502, 'YouTube could not confirm the result. Check YouTube before retrying.', reason)


def _stamp(value):
    try:
        stamp = datetime.fromisoformat(value.replace('Z', '+00:00'))
        return stamp.astimezone(timezone.utc) if stamp.tzinfo else None
    except (ValueError, AttributeError, OverflowError):
        return None


def chat_event(message, channel_id, chat_id):
    snippet, author = _record(message.get('snippet')), _record(message.get('authorDetails'))
    if snippet.get('liveChatId') != chat_id:
        return None
    identifier = _safe_id(message.get('id'))
    stamp = _stamp(snippet.get('publishedAt'))
    if snippet.get('type') == 'tombstone' and identifier and stamp:
        return {'platform': 'youtube', 'kind': 'message_deleted', 'id': identifier, 'message_id': identifier,
                'channel_id': channel_id, 'created_at': stamp.isoformat()}
    kind = snippet.get('type')
    alerts = {'superChatEvent': ('superchat', 'superChatDetails'), 'superStickerEvent': ('super_sticker', 'superStickerDetails'),
              'newSponsorEvent': ('membership', 'newSponsorDetails'), 'memberMilestoneChatEvent': ('membership_milestone', 'memberMilestoneChatDetails'),
              'membershipGiftingEvent': ('membership_gifts', 'membershipGiftingDetails'), 'giftMembershipReceivedEvent': ('membership_gift_received', 'giftMembershipReceivedDetails'),
              'giftEvent': ('virtual_gift', 'giftDetails')}
    if not isinstance(kind, str) or kind != 'textMessageEvent' and kind not in alerts:
        return None
    user_id = _safe_id(author.get('channelId') or snippet.get('authorChannelId'), _CHANNEL)
    user = _text(author.get('displayName'), 80)
    if kind in alerts:
        if not identifier or not user_id or not stamp:
            return None
        event, field = alerts[kind]
        details = _record(snippet.get(field))
        currency = _text(details.get('currency'), 3)
        micros = str(details.get('amountMicros') or '')
        price = int(micros)/1_000_000 if re.fullmatch(r'\d{1,12}', micros) and re.fullmatch('[A-Z]{3}', currency) else None
        return {'platform':'youtube', 'kind':'activity', 'event':event, 'id':identifier, 'channel_id':channel_id,
                'user':user or user_id, 'text':_text(details.get('userComment') or snippet.get('displayMessage') or details.get('giftName'),500),
                'created_at':stamp.isoformat(), 'amount':price, 'currency':currency if price is not None else None}
    text = _text(_record(snippet.get('textMessageDetails')).get('messageText') or snippet.get('displayMessage'), 500)
    if not identifier or not user_id or not stamp or not text:
        return None
    owner = user_id == channel_id
    picture = profile_image(author.get('profileImageUrl'))
    return {'platform': 'youtube', 'kind': 'chat', 'id': identifier, 'channel_id': channel_id, 'user_id': user_id,
            'user': user or user_id, 'login': user_id, 'text': text, 'created_at': stamp.isoformat(),
            **({'profile_image':picture} if picture else {}),
            'is_own': owner, 'is_broadcaster': owner, 'is_moderator': owner or author.get('isChatModerator') is True}


def profile_image(value):
    if not isinstance(value, str) or not 0 < len(value) <= 1024 or any(char.isspace() for char in value):
        return ''
    try:
        parsed = urlsplit(value)
    except ValueError:
        return ''
    if (parsed.scheme == 'https' and parsed.netloc in ('yt3.ggpht.com','yt3.googleusercontent.com')
            and parsed.path.startswith('/') and not parsed.fragment):
        return value
    return ''


def _public_poll(value, chat_id):
    row = _record(value)
    snippet = _record(row.get('snippet'))
    identifier = _safe_id(row.get('id'))
    metadata = _record(_record(snippet.get('pollDetails')).get('metadata'))
    if not identifier or snippet.get('type') != 'pollEvent' or snippet.get('liveChatId') != chat_id or not metadata:
        return None
    choices = []
    for option in _items(metadata.get('options')):
        if len(choices) == 4:
            break
        tally = str(option.get('tally', ''))
        choices.append({'title': _text(option.get('optionText'), 100),
                        'votes': int(tally) if re.fullmatch(r'[0-9]{1,15}', tally) else None})
    return {'id': identifier, 'title': _text(metadata.get('questionText'), 100),
            'status': _text(metadata.get('status'), 12).upper(), 'choices': choices}


@dataclass
class Session:
    token: str = field(repr=False)
    owner: str
    name: str
    write: bool
    expires_at: float
    chosen_video: str
    video_id: str = ''
    title: str = ''
    chat_id: str = ''
    cursor: str = field(default='', repr=False)
    stream_cursor: str = field(default='', repr=False)
    stream_fallback: bool = False
    next_read: float = 0
    poll: dict | None = None
    last_closed_poll: str = ''
    seen: OrderedDict = field(default_factory=OrderedDict, repr=False)


class YouTubeChatControl:
    def __init__(self, request=None, *, stream_list=stream_youtube_chat):
        self._request = request or _request
        self._stream_list = stream_list
        self._session: Session | None = None
        self._connection = asyncio.Lock()
        self._requests = asyncio.Lock()
        self._worker = None
        self._callback = None
        self._enabled = False
        self._state, self._message = 'off', ''
        self._transport = None

    def _current(self):
        session = self._session
        return session if session and session.expires_at > monotonic() else None

    def status(self):
        session = self._current()
        active = bool(session and session.chat_id)
        write = active and session.write
        state, message = self._state, self._message
        if session is None and self._session is not None:
            state, message = 'unavailable', 'The YouTube access token expired. Reconnect YouTube.'
        return {'connected': session is not None, 'channel': {'id': session.owner, 'login': session.name} if session else None,
                'broadcast': {'id': session.video_id, 'title': session.title} if active else None,
                'capabilities': {'chat_send': write, 'chat_read': active, 'chat_delete': write, 'chat_ban': write, 'polls_manage': write},
                'events': {'status': state, 'message': message,
                           'transport': self._transport if state == 'connected' else None}}

    def _end_broadcast(self, session, message):
        session.chat_id, session.cursor, session.stream_cursor, session.poll = '', '', '', None
        self._state, self._message = 'waiting', message

    async def _api(self, session, method, resource, query=None, body=None):
        code, payload = await self._request(method, API+resource, session.token, query, body)
        if code in (200, 204):
            return payload
        if code == 401 and self._session is session:
            session.expires_at = 0
        error = _error(code, payload)
        if error.reason in {'liveChatEnded', 'liveChatDisabled', 'liveChatNotFound'} and self._session is session:
            self._end_broadcast(session, str(error.detail))
        raise error

    async def connect(self, token, video_id=None):
        token = token.strip() if isinstance(token, str) else ''
        if not re.fullmatch(r'[A-Za-z0-9._~+/\-=]{1,4096}', token):
            raise HTTPException(400, 'Enter a Google OAuth user access token for YouTube.')
        selected = _video_id(video_id)
        async with self._connection:
            # Scope and expiry are discovered before any channel operation. The
            # token stays in memory and only the status projection is public.
            code, info = await self._request('GET', '/oauth2/v2/tokeninfo', query={'access_token': token})
            scopes = str(info.get('scope', '')).split()
            expires = str(info.get('expires_in', ''))
            if code >= 500:
                raise HTTPException(502, 'Google could not verify this YouTube connection. Try again shortly.')
            if code != 200 or not re.fullmatch(r'[1-9][0-9]{0,8}', expires):
                raise HTTPException(401, 'Google did not accept this YouTube access token.')
            if not READ_SCOPES.intersection(scopes):
                raise HTTPException(403, 'The token needs permission to access YouTube Data API v3.')
            session = Session(token, '', '', bool(WRITE_SCOPES.intersection(scopes)), monotonic()+int(expires), selected)
            owner = await self._api(session, 'GET', 'channels', {'part': 'id,snippet', 'mine': 'true', 'maxResults': 2,
                'fields': 'items(id,snippet(title,customUrl))'})
            channels = [row for row in _items(owner.get('items')) if _safe_id(row.get('id'), _CHANNEL)]
            if len(channels) != 1:
                raise HTTPException(403, 'Authorize the YouTube channel that owns the broadcast.')
            channel = channels[0]
            session.owner = channel['id']
            snippet = _record(channel.get('snippet'))
            session.name = _text(snippet.get('customUrl') or snippet.get('title'), 80) or session.owner
            waiting = await self._discover(session, selected_required=True)
            await self._stop()
            self._session = session
            self._state, self._message = ('ready', '') if session.chat_id else ('waiting', waiting)
            self._start()
        return self.status()

    async def _discover(self, session, *, selected_required=False):
        choice = {'id': session.chosen_video} if session.chosen_video else {
            'broadcastStatus': 'active', 'broadcastType': 'all', 'maxResults': 5,
        }
        data = await self._api(session, 'GET', 'liveBroadcasts', {'part': 'id,snippet,status', **choice,
            'fields': 'items(id,snippet(channelId,liveChatId,title),status(lifeCycleStatus)),nextPageToken'})
        owned = [(row, _record(row.get('snippet'))) for row in _items(data.get('items'))
                 if _record(row.get('snippet')).get('channelId') == session.owner]
        if session.chosen_video and (not owned or owned[0][0].get('id') != session.chosen_video) and selected_required:
            raise HTTPException(403, 'The connected YouTube account does not own this broadcast.')
        active = [(row, snippet) for row, snippet in owned
                  if _record(row.get('status')).get('lifeCycleStatus') == 'live'
                  and _safe_id(row.get('id'), _VIDEO) and _safe_id(snippet.get('liveChatId'))]
        if len(active) != 1 or data.get('nextPageToken'):
            if len(active) > 1 or data.get('nextPageToken'):
                return 'Several YouTube broadcasts are live. Reconnect with the video URL you want to use.'
            return 'Start a YouTube broadcast with live chat enabled.'
        row, snippet = active[0]
        chat_id = _safe_id(snippet.get('liveChatId'))
        if session.video_id != row['id'] or session.chat_id != chat_id:
            session.next_read = 0
            session.seen.clear()
            session.cursor, session.stream_cursor, session.poll, session.last_closed_poll = '', '', None, ''
            session.stream_fallback = False
        session.video_id, session.title = row['id'], _text(snippet.get('title'), 100)
        session.chat_id = chat_id
        return ''

    async def set_event_handler(self, callback, *, enabled):
        async with self._connection:
            if callback == self._callback and enabled == self._enabled:
                return
            await self._stop()
            self._callback, self._enabled = callback, enabled
            session = self._current()
            if session:
                self._state = 'ready' if session.chat_id else 'waiting'
                self._start()

    def _start(self):
        session = self._current()
        if self._enabled and self._callback and session:
            self._worker = asyncio.create_task(self._listen(session, self._callback))

    async def _stop(self):
        worker, self._worker = self._worker, None
        self._transport = None
        if worker:
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)

    async def close(self):
        async with self._connection:
            await self._stop()
            self._session = None
            self._state, self._message = 'off', ''

    async def _messages(self, session, *, consume=True):
        async with self._requests:
            if self._current() is not session or monotonic() < session.next_read:
                return None
            query = {'part': 'id,snippet,authorDetails', 'liveChatId': session.chat_id, 'maxResults': 200, 'fields': _CHAT_FIELDS}
            if session.cursor:
                query['pageToken'] = session.cursor
            session.next_read = monotonic()+POLL_INTERVAL
            data = await self._api(session, 'GET', 'liveChat/messages', query)
            interval = data.get('pollingIntervalMillis')
            if type(interval) is int and interval > 0:
                session.next_read = monotonic()+max(POLL_INTERVAL, interval/1000)
            session.poll = _public_poll(data.get('activePollItem'), session.chat_id)
            if consume:
                session.cursor = self._cursor(data)
            return data

    @staticmethod
    def _cursor(document):
        cursor = document.get('nextPageToken')
        return cursor if isinstance(cursor, str) and len(cursor) <= 2048 else ''

    async def _deliver(self, session, document, started, callback, *, transport):
        self._state, self._message, self._transport = 'connected', '', transport
        chat_id, video_id = session.chat_id, session.video_id
        delivered = 0
        for item in _items(document.get('items')):
            if self._current() is not session or session.chat_id != chat_id:
                return
            event = chat_event(item, session.owner, chat_id)
            if not event or event['kind'] in ('chat', 'activity') and _stamp(event['created_at']) < started:
                continue
            key = (event['kind'], event['id'])
            if key in session.seen:
                continue
            session.seen[key] = None
            if len(session.seen) > 600:
                session.seen.popitem(last=False)
            try:
                await callback({**event, 'broadcast_id': video_id})
            except Exception:
                logger.warning('Mymio could not process a YouTube chat event.')
            delivered += 1
            if delivered % 16 == 0:
                await asyncio.sleep(0)
        if document.get('offlineAt'):
            raise YouTubeError(409, 'This YouTube broadcast ended.', 'liveChatEnded')

    async def _stream_poll(self, session, chat_id, document):
        update = document.get('activePollItem')
        poll = _public_poll(update, chat_id)
        if not poll:
            closed = (_public_poll(item, chat_id) for item in _items(document.get('items')))
            poll = next((item for item in closed if item and item['status'] == 'CLOSED'), None)
        if not poll:
            return
        async with self._requests:
            if self._current() is not session or session.chat_id != chat_id:
                return
            if poll['status'] == 'CLOSED' and session.poll and session.poll['id'] == poll['id']:
                session.last_closed_poll, session.poll = poll['id'], None
            elif poll['status'] == 'ACTIVE' and poll['id'] != session.last_closed_poll and (
                    not session.poll or session.poll['id'] == poll['id']):
                session.poll = poll

    async def _listen_stream(self, session, started, callback):
        chat_id = session.chat_id
        attempts = 0
        established = False
        while self._current() is session and session.chat_id == chat_id:
            opened = monotonic()
            remaining = session.expires_at - opened
            if remaining <= 0:
                return
            try:
                async with aclosing(self._stream_list(session.token, chat_id, session.stream_cursor, remaining)) as documents:
                    async for document in documents:
                        if self._current() is not session or session.chat_id != chat_id:
                            return
                        await self._deliver(session, document, started, callback, transport='streaming')
                        await self._stream_poll(session, chat_id, document)
                        if (cursor := self._cursor(document)) and session.chat_id == chat_id:
                            session.stream_cursor = cursor
                        established = True
                code = 'UNAVAILABLE'
            except StreamError as error:
                code = error.code
            if self._current() is not session or session.chat_id != chat_id:
                return
            if code == 'UNAUTHENTICATED':
                session.expires_at = 0
                raise YouTubeError(401, 'The YouTube access token expired or was rejected. Reconnect YouTube.')
            if code in {'FAILED_PRECONDITION', 'NOT_FOUND'}:
                raise YouTubeError(409, 'This YouTube broadcast no longer has an active live chat.', 'liveChatEnded')
            if code == 'INVALID_ARGUMENT' and session.stream_cursor and attempts == 0:
                session.stream_cursor = ''
            elif code in {'UNSUPPORTED', 'UNIMPLEMENTED', 'PERMISSION_DENIED', 'INVALID_ARGUMENT'} or (
                    not established and code != 'RESOURCE_EXHAUSTED'):
                return
            if monotonic() - opened >= STREAM_STABLE_SECONDS:
                attempts = 0
            if attempts >= len(STREAM_RETRIES):
                if code == 'RESOURCE_EXHAUSTED':
                    raise YouTubeError(429, 'YouTube limited chat reads. Check your API quota before reconnecting.', 'quotaExceeded')
                return
            self._state, self._message = 'reconnecting', 'Reconnecting to YouTube chat.'
            delay = STREAM_QUOTA_PAUSE if code == 'RESOURCE_EXHAUSTED' else STREAM_RETRIES[attempts]
            attempts += 1
            await asyncio.sleep(min(delay, max(0, session.expires_at - monotonic())))

    async def _listen(self, session, callback):
        started = datetime.now(timezone.utc)
        delay = 10
        while self._current() is session:
            try:
                if not session.chat_id:
                    waiting = await self._discover(session)
                    if waiting:
                        self._state, self._message = 'waiting', waiting
                        await asyncio.sleep(DISCOVERY_INTERVAL)
                        continue
                if self._stream_list is not None and not session.stream_fallback:
                    await self._listen_stream(session, started, callback)
                    if self._current() is not session or not session.chat_id:
                        continue
                    session.stream_fallback = True
                    self._state, self._message = 'reconnecting', 'Switching to periodic YouTube chat checks.'
                document = await self._messages(session)
                if document is not None:
                    await self._deliver(session, document, started, callback, transport='polling')
                    delay = 10
                await asyncio.sleep(max(0.1, session.next_read-monotonic()))
            except HTTPException as error:
                reason = getattr(error, 'reason', '')
                if reason in {'liveChatEnded', 'liveChatDisabled', 'liveChatNotFound'}:
                    self._end_broadcast(session, str(error.detail))
                    await asyncio.sleep(DISCOVERY_INTERVAL)
                    continue
                if reason == 'pageTokenInvalid':
                    session.cursor = ''
                elif reason in {'quotaExceeded', 'dailyLimitExceeded'} or error.status_code in (400, 401, 403, 404):
                    self._state, self._message = 'unavailable', str(error.detail)
                    return
                self._state, self._message = 'reconnecting', str(error.detail)
                await asyncio.sleep(max(delay, session.next_read-monotonic()))
                delay = min(delay*2, 120)
        if self._session is session:
            self._state, self._message = 'unavailable', 'The YouTube access token expired. Reconnect YouTube.'

    async def execute(self, op, data):
        if op not in _OPERATIONS:
            raise HTTPException(400, 'Choose a supported YouTube control.')
        try:
            values = _OPERATIONS[op].model_validate(data).model_dump(exclude_none=True)
        except ValidationError as error:
            raise HTTPException(400, error.errors(include_input=False, include_url=False)[0]['msg']) from None
        async with self._connection:
            session = self._current()
            if session is None:
                raise HTTPException(409, 'Connect YouTube on the desktop first.')
            if not session.chat_id:
                if not self._enabled:
                    self._message = await self._discover(session)
                if not session.chat_id:
                    raise HTTPException(409, self._message or 'Start a YouTube broadcast with live chat enabled.')
            if op != 'youtube_polls' and not session.write:
                raise HTTPException(403, 'Reconnect YouTube with permission to write chat messages and moderate.')
            return await self._execute(session, op, values)

    async def _execute(self, session, op, values):
        if op == 'youtube_polls':
            await self._messages(session, consume=False)
            return {'polls': [session.poll] if session.poll else []}
        if op == 'youtube_create_poll':
            if session.poll and session.poll['status'] == 'ACTIVE':
                await self._messages(session, consume=False)
            async with self._requests:
                return await self._start_poll(session, values)
        if op == 'youtube_end_poll':
            await self._messages(session, consume=False)
            async with self._requests:
                return await self._end_poll(session, values['id'])
        if op == 'youtube_send_chat':
            await self._post_message(session, 'textMessageEvent', textMessageDetails={'messageText': values['message']})
            return {'message': 'Message sent to YouTube chat.'}
        if op == 'youtube_delete_chat_message':
            await self._api(session, 'DELETE', 'liveChat/messages', {'id': values['message_id']})
            return {'message': 'YouTube deleted the chat message.'}
        if op == 'youtube_unban_user':
            await self._api(session, 'DELETE', 'liveChat/bans', {'id': values['ban_id']})
            return {'message': 'YouTube removed the ban or timeout.'}
        return await self._ban(session, values)

    async def _start_poll(self, session, values):
        if session.poll and session.poll['status'] == 'ACTIVE':
            raise HTTPException(409, 'Close the active YouTube poll before starting another.')
        options = [{'optionText': choice} for choice in values['choices']]
        row = await self._post_message(session, 'pollEvent', pollDetails={
            'metadata': {'questionText': values['title'], 'options': options},
        })
        poll = _public_poll(row, session.chat_id)
        if not poll or poll['status'] != 'ACTIVE':
            raise HTTPException(502, 'YouTube did not confirm the poll. Check YouTube before retrying.')
        session.next_read = max(session.next_read, monotonic()+1)
        session.poll = poll
        return {'polls': [poll], 'message': 'YouTube poll started.'}

    async def _end_poll(self, session, identifier):
        if not session.poll or session.poll['id'] != identifier or session.poll['status'] != 'ACTIVE':
            raise HTTPException(409, 'This poll is no longer active in the selected YouTube chat.')
        row = await self._api(session, 'POST', 'liveChat/messages/transition',
                              {'part': 'snippet', 'id': identifier, 'status': 'closed'})
        poll = _public_poll(row, session.chat_id)
        if not poll or poll['status'] != 'CLOSED':
            raise HTTPException(502, 'YouTube did not confirm the poll closure. Check YouTube before retrying.')
        session.last_closed_poll, session.poll = identifier, None
        return {'polls': [poll], 'message': 'YouTube poll ended.'}

    async def _ban(self, session, values):
        if values['user_id'] == session.owner:
            raise HTTPException(400, 'Choose a viewer other than the channel owner.')
        duration = values.get('duration')
        snippet = {'liveChatId': session.chat_id, 'type': 'temporary' if duration else 'permanent',
                   'bannedUserDetails': {'channelId': values['user_id']}}
        if duration:
            snippet['banDurationSeconds'] = duration
        row = await self._api(session, 'POST', 'liveChat/bans', {'part': 'snippet'}, {'snippet': snippet})
        ban_id = _safe_id(row.get('id'))
        if not ban_id:
            raise HTTPException(502, 'YouTube did not confirm the moderation action. Check YouTube before retrying.')
        return {'ban_id': ban_id, 'message': 'YouTube timed out the viewer.' if duration else 'YouTube banned the viewer.'}

    async def _post_message(self, session, kind, **fields):
        return await self._api(session, 'POST', 'liveChat/messages', {'part': 'snippet'},
                               {'snippet': {'liveChatId': session.chat_id, 'type': kind, **fields}})


@router.get('')
async def youtube_status(request: Request):
    transport = desktop_request(request)
    return JSONResponse(transport.service.youtube.status(), headers={'Cache-Control': 'no-store'})


@router.put('')
async def connect_youtube(request: Request):
    transport = desktop_request(request, changing=True)
    raw = bytearray()
    async for part in request.stream():
        if len(raw)+len(part) > 8192:
            raise HTTPException(413, 'The YouTube connection request is too large.')
        raw.extend(part)
    try:
        data = json.loads(raw)
        if not isinstance(data, dict) or 'token' not in data or set(data)-{'token', 'video_id'}:
            raise ValueError()
    except (ValueError, RecursionError):
        raise HTTPException(400, 'Enter a YouTube user access token and optional live video URL.') from None
    status = await transport.service.youtube.connect(data['token'], data.get('video_id'))
    transport.notify()
    return JSONResponse(status, headers={'Cache-Control': 'no-store'})


@router.delete('')
async def disconnect_youtube(request: Request):
    transport = desktop_request(request, changing=True)
    await transport.service.youtube.close()
    transport.notify()
    return JSONResponse(transport.service.youtube.status(), headers={'Cache-Control': 'no-store'})

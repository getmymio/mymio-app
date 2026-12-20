"""Read-only OBS feed projected from Mymio Live's connected chat sources."""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import hmac
import json
import logging
import re
import secrets
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import Field, model_validator

from .launchpad_network import desktop_request
from .stream_intelligence import Strict


logger = logging.getLogger(__name__)
PLATFORMS = frozenset(('twitch', 'kick', 'youtube'))
MAX_CONNECTIONS = 24
MAX_ROWS = 30
MAX_AGE = timedelta(minutes=2)
KEY = re.compile(r'[a-zA-Z0-9_-]{32}')
KEY_FIELD = 'chat_overlay_key'
FEATURED_KEY_FIELD = 'featured_question_overlay_key'
FEATURED_SETTINGS_FIELD = 'featured_question_settings'
FIELDS = ('id', 'platform', 'user', 'text', 'created_at')
router = APIRouter(prefix='/api/streamer/chat-overlay', tags=['Chat overlay'])
NO_CACHE = {'Cache-Control': 'no-store'}


class FeaturedCommand(Strict):
    action: Literal['show', 'clear']
    source: Literal['chat', 'pin'] | None = None
    id: Annotated[str, Field(min_length=1, max_length=128)] | None = None

    @model_validator(mode='after')
    def validate_action(self):
        if self.action == 'show' and (self.source is None or self.id is None):
            raise ValueError('Choose a message to show first.')
        if self.action == 'clear' and (self.source is not None or self.id is not None):
            raise ValueError('Clear does not require a message selection.')
        return self


class FeaturedSettings(Strict):
    paired_moderators: bool


def selection(platforms, limit):
    values = platforms.split(',') if platforms is not None else PLATFORMS
    count = limit if limit is not None else '12'
    if not values or len(values) > len(PLATFORMS) or not all(value in PLATFORMS for value in values):
        raise ValueError('Choose Twitch, Kick or YouTube.')
    if not re.fullmatch(r'[0-9]{1,2}', count) or not 1 <= int(count) <= MAX_ROWS:
        raise ValueError('Choose up to 30 chat messages.')
    return frozenset(values), int(count)


class ChatOverlay:
    def __init__(self, app, feed):
        self.app, self.feed = app, feed
        self.subscribers = {}
        self.featured_subscribers = set()
        self.featured = None
        self.marker_tasks = set()
        self.refresh_timer = None
        self.expire_timer = None
        feed.chat_changed = self.schedule_refresh

    def source_key(self, field=KEY_FIELD):
        store = self.app.state.store
        with store.lock:
            key = store.data.get(field)
            if isinstance(key, str) and KEY.fullmatch(key):
                return key
            token = secrets.token_urlsafe(24)
            store.data[field] = token
            try:
                store.save()
            except OSError as exc:
                if key is None:
                    store.data.pop(field, None)
                else:
                    store.data[field] = key
                raise HTTPException(503, 'Could not save this chat overlay. Check Mymio’s data folder.') from exc
            return token

    def authorized(self, supplied, field=KEY_FIELD):
        value = self.app.state.store.data.get(field)
        return bool(supplied and KEY.fullmatch(supplied) and isinstance(value, str) and hmac.compare_digest(value, supplied))

    def featured_state(self):
        settings = self.app.state.store.data.get(FEATURED_SETTINGS_FIELD) or {}
        return {'card': self.featured, 'paired_moderators': bool(settings.get('paired_moderators'))}

    def save_featured_settings(self, payload):
        store = self.app.state.store
        with store.lock:
            previous = store.data.get(FEATURED_SETTINGS_FIELD)
            store.data[FEATURED_SETTINGS_FIELD] = payload.model_dump()
            try:
                store.save()
            except OSError as exc:
                if previous is None:
                    store.data.pop(FEATURED_SETTINGS_FIELD, None)
                else:
                    store.data[FEATURED_SETTINGS_FIELD] = previous
                raise HTTPException(503, 'Could not save featured question permissions.') from exc
        self.notify_launchpad()
        return self.featured_state()

    def featured_command(self, payload, *, role='operator'):
        if role == 'moderator' and not self.featured_state()['paired_moderators']:
            raise HTTPException(403, 'Ask the host to allow paired moderators to feature questions.')
        if payload.action == 'clear':
            card = None
        else:
            if payload.source == 'pin':
                rows = self.app.state.cue_cards.data['questions']
                row = next((item for item in rows if item['id'] == payload.id), None)
            else:
                row = next((item for item in self.feed.chat.values()
                            if item['id'] == payload.id and item['platform'] in PLATFORMS), None)
            if not row or not row['text'].strip():
                raise HTTPException(404, 'That message is no longer available. Refresh the list and choose it again.')
            card = {'id': row['id'], 'user': row['user'][:160], 'text': row['text'].strip()[:500],
                    'platform': row['platform']}
        if card == self.featured:
            return self.featured_state()
        self.featured = card
        for queue in self.featured_subscribers:
            if queue.full():
                queue.get_nowait()
            queue.put_nowait(card)
        self.notify_launchpad()
        if card is not None and len(self.marker_tasks) < MAX_CONNECTIONS:
            task = asyncio.create_task(self.mark_featured_question(card), name='mymio-featured-question-marker')
            self.marker_tasks.add(task)
            task.add_done_callback(self.marker_tasks.discard)
        return self.featured_state()

    async def mark_featured_question(self, card):
        from .show_highlights import mark_show_highlight
        try:
            await mark_show_highlight(self.app.state, title=f"{card['user'] or 'Question'}: {card['text']}", kind='comment')
        except OSError:
            logger.warning('Could not save a featured question highlight.', exc_info=True)

    def notify_launchpad(self):
        transport = getattr(self.app.state, 'launchpad_connection', None)
        if transport is not None:
            transport.notify()

    async def featured_events(self, queue, platforms):
        try:
            while True:
                try:
                    card = await asyncio.wait_for(queue.get(), 12)
                except TimeoutError:
                    yield 'event: heartbeat\ndata: {}\n\n'
                    continue
                visible = card and (card['platform'] is None or card['platform'] in platforms)
                value = {key: card[key] for key in ('user', 'text', 'platform')} if visible else None
                yield 'event: featured\ndata: ' + json.dumps({'card': value}, ensure_ascii=False) + '\n\n'
        finally:
            self.featured_subscribers.discard(queue)

    def setup(self):
        integrations = self.app.state.integrations
        alternate = integrations.states['streamelements'].chat_status
        bot = self.app.state.chatbot_live
        providers = {}
        for platform in ('twitch', 'kick', 'youtube'):
            direct = bot.provider(platform).status()
            if platform != 'kick' and direct.get('capabilities', {}).get('chat_read'):
                message = 'Ready to read chat from the connected channel.'
                kind = 'ready'
            elif alternate == 'connected':
                message = 'StreamElements will show messages from linked channels when they arrive.'
                kind = 'ready'
            elif alternate in ('connecting', 'reconnecting'):
                message = 'Waiting for StreamElements chat to connect.'
                kind = 'waiting'
            elif platform == 'kick':
                message = 'Connect StreamElements with chat access and a linked Kick channel.'
                kind = 'unavailable'
            else:
                message = ('Connect your Twitch account with permission to read chat.' if platform == 'twitch' else
                           'Connect YouTube and start a broadcast with live chat enabled.')
                kind = 'unavailable'
            providers[platform] = {'status': kind, 'message': message}
        return {'key': self.source_key(), 'providers': providers}

    def request_chat(self, platform):
        return any(platform in platforms for (platforms, _), _ in self.subscribers.values())

    def _recent(self):
        cutoff = (datetime.now(timezone.utc) - MAX_AGE).isoformat(timespec='microseconds')
        return sorted((row for row in self.feed.chat.values() if row['platform'] in PLATFORMS and row['created_at'] >= cutoff),
                      key=lambda row: row['created_at'])

    def _snapshot(self, rows, key):
        platforms, limit = key
        matching = [row for row in rows if row['platform'] in platforms][-limit:]
        return {'type': 'chat_overlay', 'items': [{field: row[field] for field in FIELDS} for row in matching]}

    async def subscribe(self, key):
        direct = self.request_chat('twitch'), self.request_chat('youtube')
        queue = asyncio.Queue(maxsize=1)
        rows = self._recent()
        value = self._snapshot(rows, key)
        self.subscribers[queue] = (key, value)
        queue.put_nowait(value)
        self._expire(rows)
        try:
            await self._sync_listeners(direct)
        except BaseException:
            self.subscribers.pop(queue, None)
            raise
        return queue

    async def unsubscribe(self, queue):
        direct = self.request_chat('twitch'), self.request_chat('youtube')
        self.subscribers.pop(queue, None)
        if not self.subscribers:
            self._cancel_timers()
        await self._sync_listeners(direct)

    async def _sync_listeners(self, previous):
        current = self.request_chat('twitch'), self.request_chat('youtube')
        if current != previous:
            await self.app.state.chatbot_live.refresh_listeners()

    def schedule_refresh(self):
        if self.subscribers and self.refresh_timer is None:
            # Coalesce a busy chat or an entire provider batch to one frame.
            self.refresh_timer = asyncio.get_running_loop().call_later(.075, self.refresh)

    def refresh(self):
        self.refresh_timer = None
        if not self.subscribers:
            return
        rows = self._recent()
        snapshots = {}
        for queue, (key, previous) in self.subscribers.items():
            if key not in snapshots:
                snapshots[key] = self._snapshot(rows, key)
            value = snapshots[key]
            if previous != value:
                self.subscribers[queue] = (key, value)
                if queue.full():
                    queue.get_nowait()
                queue.put_nowait(value)
        self._expire(rows)

    def _expire(self, rows):
        if self.expire_timer is not None:
            self.expire_timer.cancel()
            self.expire_timer = None
        if rows:
            oldest = datetime.fromisoformat(rows[0]['created_at'])
            delay = max(0.1, (oldest + MAX_AGE - datetime.now(timezone.utc)).total_seconds())
            self.expire_timer = asyncio.get_running_loop().call_later(delay, self.schedule_refresh)

    def _cancel_timers(self):
        for timer in (self.refresh_timer, self.expire_timer):
            if timer is not None:
                timer.cancel()
        self.refresh_timer = self.expire_timer = None

    async def close(self):
        self._cancel_timers()
        self.feed.chat_changed = None
        self.subscribers.clear()
        self.featured_subscribers.clear()
        for task in self.marker_tasks:
            task.cancel()
        await asyncio.gather(*self.marker_tasks, return_exceptions=True)


def _desktop(request):
    desktop_request(request, changing=True)
    if (origin := request.headers.get('origin')) is not None and origin not in request.app.state.allowed_origins:
        raise HTTPException(403, 'Open this setting in Mymio Live.')


@router.get('')
async def setup(request: Request):
    _desktop(request)
    return JSONResponse(request.app.state.chat_overlay.setup(), headers=NO_CACHE)


@router.get('/featured')
async def featured_setup(request: Request):
    _desktop(request)
    overlay = request.app.state.chat_overlay
    return JSONResponse({**overlay.featured_state(), 'key': overlay.source_key(FEATURED_KEY_FIELD)}, headers=NO_CACHE)


@router.post('/featured')
async def featured_command(payload: FeaturedCommand, request: Request):
    _desktop(request)
    return JSONResponse(request.app.state.chat_overlay.featured_command(payload), headers=NO_CACHE)


@router.put('/featured/settings')
async def featured_settings(payload: FeaturedSettings, request: Request):
    _desktop(request)
    return JSONResponse(request.app.state.chat_overlay.save_featured_settings(payload), headers=NO_CACHE)


@router.get('/featured/events')
async def featured_events(request: Request, key: Annotated[str, Query(max_length=32)],
                          platforms: Annotated[str | None, Query(max_length=60)] = None):
    overlay = request.app.state.chat_overlay
    if not overlay.authorized(key, FEATURED_KEY_FIELD):
        raise HTTPException(403, 'Copy the featured question source link from Mymio Live.')
    try:
        selected, _ = selection(platforms, None)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    if len(overlay.featured_subscribers) >= MAX_CONNECTIONS:
        raise HTTPException(429, 'Close an unused featured question source and retry.')
    queue = asyncio.Queue(maxsize=1)
    queue.put_nowait(overlay.featured)
    overlay.featured_subscribers.add(queue)
    return StreamingResponse(overlay.featured_events(queue, selected), media_type='text/event-stream',
                             headers={**NO_CACHE, 'X-Accel-Buffering': 'no', 'Referrer-Policy': 'no-referrer'})

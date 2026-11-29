"""Read-only OBS feed projected from Mymio Live's connected chat sources."""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import hmac
import re
import secrets

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

from .launchpad_network import desktop_request


PLATFORMS = frozenset(('twitch', 'kick', 'youtube'))
MAX_CONNECTIONS = 24
MAX_ROWS = 30
MAX_AGE = timedelta(minutes=2)
KEY = re.compile(r'[a-zA-Z0-9_-]{32}')
KEY_FIELD = 'chat_overlay_key'
FIELDS = ('id', 'platform', 'user', 'text', 'created_at')
router = APIRouter(prefix='/api/streamer/chat-overlay', tags=['Chat overlay'])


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
        self.refresh_timer = None
        self.expire_timer = None
        feed.chat_changed = self.schedule_refresh

    def source_key(self):
        store = self.app.state.store
        with store.lock:
            key = store.data.get(KEY_FIELD)
            if isinstance(key, str) and KEY.fullmatch(key):
                return key
            token = secrets.token_urlsafe(24)
            store.data[KEY_FIELD] = token
            try:
                store.save()
            except OSError as exc:
                if key is None:
                    store.data.pop(KEY_FIELD, None)
                else:
                    store.data[KEY_FIELD] = key
                raise HTTPException(503, 'Could not save this chat overlay. Check Mymio’s data folder.') from exc
            return token

    def authorized(self, supplied):
        value = self.app.state.store.data.get(KEY_FIELD)
        return bool(supplied and KEY.fullmatch(supplied) and isinstance(value, str) and hmac.compare_digest(value, supplied))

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


@router.get('')
async def setup(request: Request):
    desktop_request(request, changing=True)
    if (origin := request.headers.get('origin')) is not None and origin not in request.app.state.allowed_origins:
        raise HTTPException(403, 'Open this setting in Mymio Live.')
    return JSONResponse(request.app.state.chat_overlay.setup(), headers={'Cache-Control': 'no-store'})

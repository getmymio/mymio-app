"""Read the connected Twitch channel's chat and custom reward events."""

from __future__ import annotations

import asyncio
from collections import OrderedDict
from contextlib import AsyncExitStack
from datetime import datetime, timezone
import json
import logging
import re
from urllib.parse import urlsplit

from fastapi import HTTPException


CHAT = 'channel.chat.message'
CHAT_DELETE = 'channel.chat.message_delete'
CHAT_CLEAR = 'channel.chat.clear'
CHAT_CLEAR_USER = 'channel.chat.clear_user_messages'
CHAT_MODERATION = (CHAT_DELETE, CHAT_CLEAR, CHAT_CLEAR_USER)
REDEMPTIONS = 'channel.channel_points_custom_reward_redemption.add'
EVENTSUB_HOST = 'eventsub.wss.twitch.tv'
EVENTSUB_URL = f'wss://{EVENTSUB_HOST}/ws'
RETRY_INITIAL = 2
RETRY_MAX = 30
EVENT_LIMIT = 128
logger = logging.getLogger(__name__)


def _record(value):
    return value if isinstance(value, dict) else {}


def _value(value, limit):
    if not isinstance(value, str):
        return ''
    return ''.join(char for char in value[:limit] if char.isprintable() or char in '\u200c\u200d').strip()


def _identifier(value, pattern=r'[a-zA-Z0-9_-]{1,80}'):
    return value if isinstance(value, str) and re.fullmatch(pattern, value) else ''


def _stamp(value):
    try:
        text = _value(value, 48).replace('Z', '+00:00')
        stamp = datetime.fromisoformat(text)
        if stamp.tzinfo:
            return stamp.astimezone(timezone.utc).isoformat()
    except (ValueError, OverflowError):
        pass
    return datetime.now(timezone.utc).isoformat()


def event_message(topic, raw, channel_id, stamp, notification_id=None):
    """Project EventSub payloads onto the shared Live chat event contract."""
    event = _record(raw)
    if event.get('broadcaster_user_id') != channel_id:
        return None
    if topic in CHAT_MODERATION:
        message_id = _identifier(event.get('message_id'))
        user_id = _identifier(event.get('target_user_id'), r'[0-9]{1,32}')
        if topic == CHAT_DELETE and not message_id or topic == CHAT_CLEAR_USER and not user_id:
            return None
        at = _stamp(stamp)
        kind = {CHAT_DELETE: 'message_deleted', CHAT_CLEAR: 'chat_cleared', CHAT_CLEAR_USER: 'user_cleared'}[topic]
        return {'platform': 'twitch', 'kind': kind, 'id': message_id or _identifier(notification_id) or f'{kind}:{user_id}:{at}',
                'message_id': message_id, 'channel_id': channel_id, 'user_id': user_id, 'created_at': at}
    if topic == CHAT:
        # Shared Chat can forward messages from another broadcaster. Only act
        # on this broadcaster's source messages, with their own moderation IDs.
        if event.get('source_broadcaster_user_id') not in (None, '', channel_id):
            return None
        message_id = _identifier(event.get('message_id'))
        user_id = _identifier(event.get('chatter_user_id'), r'[0-9]{1,32}')
        login = _identifier(event.get('chatter_user_login'), r'[a-zA-Z0-9_]{1,25}')
        name = _value(event.get('chatter_user_name'), 80)
        text = _value(_record(event.get('message')).get('text'), 500)
        badges = event.get('badges')
        is_moderator = isinstance(badges, list) and any(_record(badge).get('set_id') == 'moderator' for badge in badges[:32])
        kind, extra = 'chat', {}
    elif topic == REDEMPTIONS:
        message_id = _identifier(event.get('id'))
        user_id = _identifier(event.get('user_id'), r'[0-9]{1,32}')
        login = _identifier(event.get('user_login'), r'[a-zA-Z0-9_]{1,25}')
        name = _value(event.get('user_name'), 80)
        text = _value(event.get('user_input'), 500)
        reward = _record(event.get('reward'))
        reward_id = _identifier(reward.get('id'))
        status = _value(event.get('status'), 20).upper()
        if not reward_id or status == 'CANCELED':
            return None
        is_moderator, kind = False, 'redemption'
        extra = {'reward_id': reward_id, 'reward_title': _value(reward.get('title'), 45), 'redemption_status': status}
        stamp = event.get('redeemed_at') or stamp
    else:
        return None
    if not message_id or not user_id or not login or kind == 'chat' and not text:
        return None
    is_own = user_id == channel_id
    return {'platform': 'twitch', 'kind': kind, 'id': message_id, 'channel_id': channel_id, 'user_id': user_id,
            'user': name or login, 'login': login, 'text': text, 'created_at': _stamp(stamp),
            'is_moderator': is_moderator or is_own, 'is_own': is_own, 'is_broadcaster': is_own, **extra}


def _reconnect_url(value):
    if not isinstance(value, str) or len(value) > 4096:
        return None
    try:
        parsed = urlsplit(value)
    except ValueError:
        return None
    if parsed.scheme == 'wss' and parsed.netloc == EVENTSUB_HOST and parsed.path == '/ws' and not parsed.fragment:
        return value
    return None


def _open_socket(url):
    from websockets.asyncio.client import connect

    # EventSub sends server pings. Do not send unsolicited client pings.
    return connect(url, ping_interval=None, max_size=128 * 1024, max_queue=16, open_timeout=8, close_timeout=1)


async def _read(socket, timeout):
    raw = await asyncio.wait_for(socket.recv(), timeout)
    try:
        document = _record(json.loads(raw))
    except (ValueError, RecursionError):
        return {}, {}
    return _record(document.get('metadata')), _record(document.get('payload'))


async def _welcome(socket):
    meta, payload = await _read(socket, 10)
    session = _record(payload.get('session'))
    session_id = _identifier(session.get('id'), r'[a-zA-Z0-9_-]{1,160}')
    if meta.get('message_type') != 'session_welcome' or not session_id:
        raise ValueError('Missing EventSub welcome')
    seconds = session.get('keepalive_timeout_seconds')
    return session_id, seconds + 4 if type(seconds) is int and 1 <= seconds <= 600 else 34


class TwitchEvents:
    def __init__(self, open_socket=None):
        self._open = open_socket or _open_socket
        self._task = None
        self._seen = OrderedDict()
        self._channel_id = ''
        self._topics = ()
        self._status = 'off'
        self._active = set()
        self._message = ''

    def status(self):
        return {'status': self._status, 'chat': CHAT in self._active, 'redemptions': REDEMPTIONS in self._active,
                'message': self._message}

    async def configure(self, channel_id, topics, subscribe, callback):
        has_transport = self._task is not None and not self._task.done()
        enabled = bool(channel_id and topics and callback)
        if (channel_id, topics) == (self._channel_id, self._topics) and has_transport == enabled:
            return
        await self.stop()
        if channel_id != self._channel_id:
            self._seen.clear()
        self._channel_id, self._topics = channel_id, topics
        if enabled:
            self._status = 'connecting'
            self._task = asyncio.create_task(self._run(channel_id, topics, subscribe, callback))

    async def stop(self):
        task, self._task = self._task, None
        if task:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        self._active.clear()
        self._message = ''
        self._status = 'off'

    async def _deliver(self, inbox, callback):
        while True:
            message = await inbox.get()
            try:
                await callback(message)
            except Exception:
                logger.warning('Mymio could not process a Twitch chat or reward event.')

    async def _run(self, channel_id, topics, subscribe, callback):
        inbox = asyncio.Queue(maxsize=EVENT_LIMIT)
        delivery = asyncio.create_task(self._deliver(inbox, callback))
        retry = RETRY_INITIAL
        try:
            while True:
                self._active.clear()
                try:
                    async with AsyncExitStack() as stack:
                        socket = await stack.enter_async_context(self._open(EVENTSUB_URL))
                        session, timeout = await _welcome(socket)
                        for topic in topics:
                            try:
                                await subscribe(topic, session)
                            except HTTPException as error:
                                if error.status_code == 401 or error.status_code >= 500 or error.status_code == 429:
                                    raise
                                continue
                            self._active.add(topic)
                        if not self._active:
                            self._status, self._message = 'unavailable', 'Twitch did not authorize these EventSub subscriptions.'
                            return
                        self._status = 'connected'
                        self._message = '' if len(self._active) == len(topics) else 'Twitch declined one of the subscriptions.'
                        retry = RETRY_INITIAL
                        while self._active:
                            meta, payload = await _read(socket, timeout)
                            event_type = meta.get('message_type')
                            topic = _record(payload.get('subscription')).get('type')
                            if event_type == 'session_reconnect':
                                target = _reconnect_url(_record(payload.get('session')).get('reconnect_url'))
                                if not target:
                                    raise ValueError('Invalid EventSub reconnect link')
                                # The old connection must stay open until the new
                                # connection confirms its transferred subscriptions.
                                replacement = AsyncExitStack()
                                try:
                                    new_socket = await replacement.enter_async_context(self._open(target))
                                    _, timeout = await _welcome(new_socket)
                                    await stack.aclose()
                                    stack.push_async_callback(replacement.pop_all().aclose)
                                finally:
                                    await replacement.aclose()
                                socket = new_socket
                            elif isinstance(topic, str) and topic in self._active:
                                if event_type == 'revocation':
                                    self._active.discard(topic)
                                    self._message = 'Twitch revoked a subscription. Check account permissions and reconnect.'
                                elif event_type == 'notification':
                                    message = event_message(topic, payload.get('event'), channel_id, meta.get('message_timestamp'), meta.get('message_id'))
                                    if message:
                                        self._enqueue(inbox, message)
                        self._status = 'unavailable'
                        return
                except ImportError:
                    self._status, self._message = 'unavailable', 'Install the Mymio integrations dependencies to receive Twitch events.'
                    return
                except HTTPException as error:
                    if error.status_code == 401:
                        self._status, self._message = 'unavailable', 'Reconnect Twitch to receive chat or Channel Points events.'
                        return
                except Exception:
                    # Socket errors can include auth-related details. Report only
                    # the generic connection state and retry with a bounded delay.
                    pass
                self._active.clear()
                self._status, self._message = 'reconnecting', 'Twitch events disconnected. Mymio is reconnecting.'
                await asyncio.sleep(retry)
                retry = min(retry * 2, RETRY_MAX)
        finally:
            self._active.clear()
            delivery.cancel()
            await asyncio.gather(delivery, return_exceptions=True)

    def _enqueue(self, inbox, message):
        key = (message['kind'], message['id'])
        if key in self._seen:
            return
        if inbox.full():
            self._message = 'Twitch event processing is busy. Check Twitch for any missed messages or redemptions.'
            return
        self._seen[key] = None
        if len(self._seen) > EVENT_LIMIT * 4:
            self._seen.popitem(last=False)
        inbox.put_nowait(message)

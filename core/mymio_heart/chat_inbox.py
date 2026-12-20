"""Private operator inbox backed by the existing authenticated channel feeds."""
from __future__ import annotations

import asyncio
import re
from collections import OrderedDict
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from time import monotonic
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field, field_validator

from .launchpad_network import desktop
from .observability import observe
from .stream_intelligence import Strict


router = APIRouter(prefix='/api/production/chat-inbox', tags=['Private chat inbox'])
PLATFORMS = ('twitch', 'kick', 'youtube')
TOKEN = r'^[a-f0-9]{32}$'


class Listen(Strict):
    window: str = Field(pattern=TOKEN)


class Post(Strict):
    platform: Literal['twitch', 'kick', 'youtube']
    target: str = Field(min_length=1, max_length=220)
    message: str = Field(min_length=1, max_length=500)
    reply_to: str | None = Field(default=None, pattern=r'^[a-f0-9]{64}$')
    attempt: str = Field(pattern=TOKEN)

    @field_validator('message')
    @classmethod
    def clean(cls, value):
        if not value.strip() or value.lstrip().startswith('/'):
            raise ValueError('Enter a chat message. Use the moderation controls for chat actions.')
        return ' '.join(value.split())


class Handle(Strict):
    handled: bool


def service(request, changing=False):
    if not desktop(request) or changing and request.headers.get('x-mymio-production-tools') != '1':
        raise HTTPException(403, 'Open the private chat inbox on the Mymio computer.')
    return request.app.state.chat_inbox


class ChatInbox:
    def __init__(self, state):
        self.state = state
        self.windows = {}
        self.handled = OrderedDict()
        self.attempts = OrderedDict()
        self.alerts = OrderedDict()
        self.worker = None

    @property
    def listening(self):
        now = monotonic()
        return any(expiration > now for expiration in self.windows.values())

    @property
    def bot(self):
        return self.state.chatbot_live

    @property
    def feed(self):
        return self.state.integrations.launchpad_feed

    async def lease(self, window):
        before = self.listening
        now = monotonic()
        self.windows = {key: end for key, end in self.windows.items() if end > now}
        if window not in self.windows and len(self.windows) >= 24:
            raise HTTPException(429, 'Close another open inbox window and try again.')
        self.windows[window] = now + 24
        if self.worker is None or self.worker.done():
            self.worker = asyncio.create_task(self.expire(), name='mymio-chat-inbox-listener')
        if not before:
            await self.bot.refresh_listeners()

    async def expire(self):
        while self.listening:
            await asyncio.sleep(4)
        self.windows.clear()
        await self.bot.refresh_listeners()

    async def close(self):
        if self.worker and not self.worker.done():
            self.worker.cancel()
            await asyncio.gather(self.worker, return_exceptions=True)

    def connections(self):
        result = {}
        for platform in PLATFORMS:
            status = self.bot.provider(platform).status()
            channel = status.get('channel') or {}
            broadcast = status.get('broadcast') or {}
            channel_id = str(channel.get('id') or '')
            broadcast_id = str(broadcast.get('id') or '')
            can_write = bool(channel_id and status.get('capabilities', {}).get('chat_send'))
            result[platform] = {'channel_id': channel_id, 'broadcast_id': broadcast_id,
                                'label': broadcast.get('title') or channel.get('login') or platform.title(),
                                'target': f'{channel_id}/{broadcast_id}' if can_write else '',
                                'read': self.bot.chat_input_available(platform),
                                'status': (status.get('events') or {}).get('status'),
                                'message': (status.get('events') or {}).get('message')}
        return result

    def find(self, identifier):
        return next(((key, row) for key, row in self.feed.chat.items() if row['id'] == identifier), None)

    def record_alert(self, event):
        identifier = sha256((':'.join(event[key] for key in ('platform', 'channel_id', 'id'))).encode()).hexdigest()
        row = {key: event[key] for key in ('platform', 'user', 'text', 'event', 'created_at', 'amount', 'currency')}
        self.alerts[identifier] = {**row, 'id': identifier, 'channel': event['channel_id'], 'kind': 'alert', 'reply': False}
        self.alerts.move_to_end(identifier)
        if len(self.alerts) > 150:
            self.alerts.popitem(last=False)

    @staticmethod
    def can_reply(key, row, target):
        platform, channel, _ = key
        if not target or not target['target'] or target['channel_id'] != channel:
            return False
        if platform == 'youtube':
            return bool(row.get('_broadcast_id') and row['_broadcast_id'] == target['broadcast_id'])
        return platform in ('twitch', 'kick')

    def snapshot(self):
        targets = self.connections()
        mentions = {
            key: re.compile(r'(?<!\w)@' + re.escape(value['label']) + r'(?!\w)', re.IGNORECASE)
            for key, value in targets.items() if value['channel_id'] and value['label']}
        cutoff = (datetime.now(timezone.utc) - timedelta(hours=8)).isoformat()
        items = []
        for key, row in self.feed.chat.items():
            if row['created_at'] < cutoff:
                continue
            name = mentions.get(row['platform'])
            kind = 'mention' if name and name.search(row['text']) else 'question' if any(
                mark in row['text'] for mark in ('?', '？', '؟')) else 'message'
            items.append({**{field: row[field] for field in ('id', 'platform', 'channel', 'user', 'text', 'created_at')},
                          'kind': kind, 'handled': self.handled.get(row['id'], False),
                          'reply': self.can_reply(key, row, targets.get(row['platform']))})
        native = [row for row in self.alerts.values() if row['created_at'] >= cutoff]
        for row in self.feed.snapshot()['activity']:
            if (row.get('created_at') or '') >= cutoff:
                # StreamElements can report the same paid chat as YouTube. Keep the direct event when both match.
                if row['platform']=='youtube' and row['kind']=='superchat' and any(
                    item['event']=='superchat' and item['user']==row['user'] and item['amount']==row['amount'] and
                    item['currency']==row['currency'] and item['text']==row['text'] and
                    item['created_at'][:19]==row['created_at'][:19] for item in native):
                    continue
                items.append({**row, 'event': row['kind'], 'kind': 'alert', 'reply': False,
                              'handled': self.handled.get(row['id'], False)})
        items.extend({**row, 'handled': self.handled.get(row['id'], False)} for row in native)
        items.sort(key=lambda item: item['created_at'], reverse=True)
        return {'items': items[:200], 'platforms': targets, 'receipts': [
            row for _, row in reversed(self.attempts.values())][:8]}

    def mark(self, identifier, checked):
        if identifier not in self.alerts and not self.find(identifier) and not any(row['id'] == identifier for row in self.feed.snapshot()['activity']):
            raise HTTPException(404, 'This item is no longer in the inbox.')
        self.handled[identifier] = checked
        self.handled.move_to_end(identifier)
        if len(self.handled) > 400:
            self.handled.popitem(last=False)

    async def post(self, data):
        signature = (data.platform, data.target, data.message, data.reply_to)
        if previous := self.attempts.get(data.attempt):
            if previous[0] != signature:
                raise HTTPException(409, 'This send attempt belongs to a different draft.')
            return previous[1]
        target = self.connections()[data.platform]
        if target['target'] != data.target:
            raise HTTPException(409, 'The chat destination changed. Review the current channel before sending.')
        if len(data.message) > (200 if data.platform == 'youtube' else 500):
            raise HTTPException(422, 'Shorten your message to fit this platform’s chat limit.')
        event = None
        if data.reply_to:
            item = self.find(data.reply_to)
            if not item or item[0][0] != data.platform or not self.can_reply(*item, target):
                raise HTTPException(409, 'The original message or its channel is no longer available.')
            key, row = item
            event = {'platform': key[0], 'channel_id': key[1], 'id': key[2], 'kind': 'chat',
                     'broadcast_id': row.get('_broadcast_id')}
        if len(self.attempts) >= 250:
            oldest = next((key for key, (_, row) in self.attempts.items() if row['status'] != 'sending'), None)
            if oldest is None:
                raise HTTPException(429, 'Wait for the current messages to finish sending.')
            del self.attempts[oldest]
        receipt = {'id': data.attempt, 'platform': data.platform, 'reply_to': data.reply_to,
                   'status': 'sending', 'message': 'Waiting for the platform to confirm.'}
        self.attempts[data.attempt] = (signature, receipt)
        try:
            result = await self.bot.send(data.platform, data.message, event, manual=True,
                                         check_current=lambda: self.connections()[data.platform]['target'] == data.target)
        except asyncio.CancelledError:
            receipt.update(status='unconfirmed', message='The connection closed. Check chat before trying again.')
            raise
        except HTTPException as error:
            uncertain = error.status_code >= 500
            receipt.update(status='unconfirmed' if uncertain else 'failed',
                           message='The platform did not confirm the send. Check chat before retrying.' if uncertain else str(error.detail))
        else:
            receipt.update(status='sent', message=result['message'])
            if data.reply_to and self.find(data.reply_to):
                self.mark(data.reply_to, True)
        observe(self.state.store, category='stream', event='inbox_message_'+receipt['status'],
                message=receipt['message'], details={'platform': data.platform}, level='info' if receipt['status']=='sent' else 'warning')
        return receipt


@router.get('')
async def inbox(request: Request):
    return service(request).snapshot()


@router.post('/listen')
async def listen(value: Listen, request: Request):
    current = service(request, True)
    await current.lease(value.window)
    return current.snapshot()


@router.put('/items/{identifier}')
async def handle(identifier: str, value: Handle, request: Request):
    current = service(request, True)
    current.mark(identifier, value.handled)
    return {'id': identifier, 'handled': value.handled}


@router.post('/messages')
async def post(value: Post, request: Request):
    return await service(request, True).post(value)

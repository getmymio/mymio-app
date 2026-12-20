"""Bounded Launchpad feeds built from channel events and the existing donation ledger."""

import asyncio
from collections import OrderedDict
from datetime import datetime, timezone
from hashlib import sha256
import json
import math
import re

from .live_supporter import is_test_donation
from .payment_providers import PAYMENT_PROVIDERS
from .stream_intelligence import alert_identity, identity_keys


ACTIVITY_TOPIC = 'channel.activities'
CHAT_TOPIC = 'channel.chat'
ACTIVITY_HISTORY = 400
FEED_LIMIT = 100
CHAT_LIMIT = 120
MODERATION_LIMIT = 400
_HISTORY = 'launchpad_activity_history'
_ACTIVITY_PLATFORMS = frozenset(('twitch', 'youtube', 'kick', 'x', 'represent', 'fourthwall',
                                'lunar', 'lilithgames', 'streamelements', 'grabtap'))
_CHAT_PLATFORMS = frozenset(('twitch', 'youtube', 'kick', 'x'))
_ACTIVITY_KINDS = {
    'event': 'event', 'follow': 'follow', 'follower': 'follow', 'subscriber': 'subscription', 'sponsor': 'membership',
    'communityGiftPurchase': 'subscription_gift', 'raid': 'raid', 'host': 'host', 'superchat': 'superchat',
    'cheer': 'cheer', 'cheerPurchase': 'cheer', 'charityCampaignDonation': 'charity', 'merch': 'merch',
    'channelPointsRedemption': 'redemption', 'redemption': 'redemption', 'giveaway': 'giveaway',
    'fan': 'fan', 'supporter': 'supporter', 'stars': 'stars', 'share': 'share', 'videolike': 'video_like',
    'elixir': 'elixir', 'purchase': 'purchase', 'hypetrainStart': 'hype_train',
    'hypetrainProgress': 'hype_train', 'hypetrainEnd': 'hype_train',
    'sponsorship': 'sponsorship', 'sponsorshipPassive': 'sponsorship',
}
_ACTIVITY_FIELDS = ('id', 'kind', 'provider', 'platform', 'channel', 'user', 'text', 'amount', 'currency', 'created_at')
_CHAT_FIELDS = ('id', 'platform', 'channel', 'user', 'text', 'created_at')


def _record(value):
    return value if isinstance(value, dict) else {}


def _text(value, limit):
    if not isinstance(value, str):
        return ''
    return ''.join(char for char in value[:limit * 2] if char in '\n\t\u200c\u200d' or char.isprintable()).strip()[:limit]


def _stamp(value, fallback=None):
    for candidate in (value, fallback):
        if not isinstance(candidate, str) or len(candidate) > 48:
            continue
        try:
            stamp = datetime.fromisoformat(candidate.replace('Z', '+00:00'))
            return stamp.astimezone(timezone.utc).isoformat() if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc).isoformat()
        except (ValueError, OverflowError):
            pass
    return datetime.now(timezone.utc).isoformat()


def _key(*parts):
    return sha256(json.dumps(parts, ensure_ascii=True, separators=(',', ':')).encode()).hexdigest()


def _money(amount, currency):
    currency = _text(currency, 4).upper()
    if isinstance(amount, bool) or not re.fullmatch(r'[A-Z]{3}', currency):
        return None, None
    try:
        value = float(amount)
    except (ValueError, TypeError, OverflowError):
        return None, None
    return (value, currency) if math.isfinite(value) and 0 <= value <= 1_000_000_000 else (None, None)


def _remember(items, key, value, limit):
    items[key] = value
    items.move_to_end(key)
    if len(items) > limit:
        items.popitem(last=False)


def _chat_accounts(person):
    identifier, login = _text(person.get('id'), 160), _text(person.get('login'), 80).casefold()
    return tuple(_key(field, value) for field, value in (('id', identifier), ('login', login)) if value)


def _activity(payload):
    data = _record(payload.get('data'))
    kind = _ACTIVITY_KINDS.get(_text(data.get('type'), 90))
    # Tips are provided by the verified donation ledger. Astro can publish the
    # same donation on both topics under different identifiers.
    identifier = _text(data.get('activityId') or data.get('_id') or payload.get('id'), 160)
    channel = _text(data.get('channel') or payload.get('room'), 100)
    if not kind or not identifier or not channel:
        return None
    body = _record(data.get('data'))
    platform = _text(data.get('provider'), 32).lower()
    platform = platform if platform in _ACTIVITY_PLATFORMS else 'other'
    user = _text(body.get('displayName') or body.get('username'), 80)
    sender = _text(body.get('sender'), 80)
    if kind == 'subscription' and sender:
        kind = 'subscription_gift'
    if kind == 'subscription' and platform == 'youtube' and body.get('membership') is True:
        kind = 'membership'
    name = sender or user
    account = (sender or _text(body.get('providerId') or body.get('username'), 160) or user).casefold()
    amount, currency = _money(body.get('amount'), body.get('currency'))
    row = {'id': _key('activity', platform, channel, identifier), 'kind': kind,
           'provider': 'streamelements', 'platform': platform, 'channel': channel, 'user': name,
           'text': _text(body.get('message'), 500), 'amount': amount, 'currency': currency,
           'created_at': _stamp(data.get('createdAt'), payload.get('ts'))}
    if kind == 'subscription_gift' and account not in ('', 'anonymous', 'anon', 'guest'):
        row['_viewer'] = _key(platform, channel, account)
    return row


class LaunchpadFeed:
    def __init__(self, store):
        self.store = store
        self.activity = OrderedDict((row['id'], row) for row in store.data.get(_HISTORY, [])[-ACTIVITY_HISTORY:]
                                    if isinstance(row, dict) and isinstance(row.get('id'), str))
        self.chat = OrderedDict()
        self.deleted = OrderedDict()
        self.clear_cutoffs = OrderedDict()
        self.chat_changed = None
        self.recap_chat = None
        self.activity_changed = None
        self._write_task = None
        self._dirty = False

    def receive_activity(self, payload):
        row = _activity(payload)
        if row is None or row['id'] in self.activity:
            return
        _remember(self.activity, row['id'], row, ACTIVITY_HISTORY)
        self._dirty = True
        if self._write_task is None:
            self._write_task = asyncio.create_task(self._flush())

    async def _flush(self):
        try:
            while self._dirty:
                # Activity arrives in bursts. Chat never touches disk, and a
                # metadata write is shared by events received in this interval.
                await asyncio.sleep(.5)
                self._dirty = False
                await asyncio.to_thread(self._save, list(self.activity.values()))
                if self.activity_changed:
                    self.activity_changed()
        except OSError:
            # A disk error must not stop provider reception. The transient feed
            # remains available and the next activity retries saved history.
            self._dirty = True
        finally:
            self._write_task = None

    def _save(self, rows):
        with self.store.lock:
            previous = self.store.data.get(_HISTORY)
            self.store.data[_HISTORY] = rows
            try:
                self.store.save()
            except BaseException:
                if previous is None:
                    self.store.data.pop(_HISTORY, None)
                else:
                    self.store.data[_HISTORY] = previous
                raise

    async def close(self):
        if self._write_task is not None:
            await self._write_task

    def clear_chat(self, source=None):
        if source is None:
            self.chat.clear()
            self.deleted.clear()
            self.clear_cutoffs.clear()
        else:
            for key, row in tuple(self.chat.items()):
                sources = row['_sources']
                sources.discard(source)
                if not sources:
                    del self.chat[key]
        self.notify_chat()

    def notify_chat(self):
        if self.chat_changed:
            self.chat_changed()

    def receive_chat(self, payload, *, source='streamelements'):
        data = _record(payload.get('data'))
        if data.get('v') != 1:
            return
        platform = _text(data.get('provider'), 32).lower()
        channel = _record(data.get('channel'))
        channel_id = _text(channel.get('provider_id') or channel.get('id') or payload.get('room'), 100)
        if platform not in _CHAT_PLATFORMS or not channel_id:
            return
        room = (platform, channel_id)
        stamp = _stamp(data.get('sent_at'), payload.get('ts'))
        event = data.get('event')
        if event == 'message_deleted':
            identifier = _text(data.get('message_id'), 512)
            if identifier:
                key = (*room, identifier)
                removed = self.chat.pop(key, None)
                _remember(self.deleted, key, True, MODERATION_LIMIT)
                if removed is not None:
                    self.notify_chat()
            return
        if event in ('chat_cleared', 'user_cleared'):
            everyone = event == 'chat_cleared'
            accounts = _chat_accounts(_record(data.get('user')))
            if not everyone and not accounts:
                return
            for account in (None,) if everyone else accounts:
                cutoff = (*room, account)
                _remember(self.clear_cutoffs, cutoff, max(stamp, self.clear_cutoffs.get(cutoff, '')), MODERATION_LIMIT)
            removed = False
            for key, row in tuple(self.chat.items()):
                if key[:2] == room and row['created_at'] <= stamp and (everyone or any(a in row['_users'] for a in accounts)):
                    del self.chat[key]
                    removed = True
            if removed:
                self.notify_chat()
            return
        if event != 'message':
            return
        identifier = _text(data.get('id'), 512)
        body = _text(data.get('text'), 500)
        author = _record(data.get('author'))
        user = _text(author.get('name') or author.get('login'), 80)
        if not identifier or not body or not user:
            return
        key = (*room, identifier)
        broadcast_id = _text(data.get('broadcast_id'), 100) if platform == source == 'youtube' else ''
        if key in self.chat:
            self.chat[key]['_sources'].add(source)
            if broadcast_id and self.chat[key].get('_broadcast_id') != broadcast_id:
                self.chat[key]['_broadcast_id'] = broadcast_id
                self.notify_chat()
            return
        accounts = _chat_accounts(author)
        if key in self.deleted or any(stamp <= self.clear_cutoffs.get((*room, account), '')
                                                        for account in (None, *accounts)):
            return
        row = {'id': _key('chat', *key), 'platform': platform, 'channel': _text(channel.get('login'), 100) or channel_id,
               'user': user, 'text': body, 'created_at': stamp, '_users': accounts, '_sources': {source},
               '_broadcast_id': broadcast_id or None}
        _remember(self.chat, key, row, CHAT_LIMIT)
        if self.recap_chat:
            self.recap_chat(row)
        self.notify_chat()

    def snapshot(self):
        activity = []
        seen_gifts = set()
        for entry in sorted(self.activity.values(), key=lambda row: row.get('created_at', '')):
            row = {field: entry.get(field) for field in _ACTIVITY_FIELDS}
            if viewer := entry.get('_viewer'):
                row['first_seen'] = viewer not in seen_gifts
                seen_gifts.add(viewer)
            activity.append(row)
        activity.extend(_donations(self.store.data.get('donations', ())))
        activity.sort(key=lambda row: row.get('created_at') or '', reverse=True)
        chat = [{field: row[field] for field in _CHAT_FIELDS} for row in self.chat.values()]
        chat.sort(key=lambda row: row['created_at'], reverse=True)
        return {'activity': activity[:FEED_LIMIT], 'chat': chat}


def _donations(history):
    seen_viewers = set()
    for item in history:
        if item.get('kind', 'donation') != 'donation' or is_test_donation(item):
            continue
        identifier = item.get('id')
        if not isinstance(identifier, str):
            continue
        provider = item.get('source') if item.get('source') in PAYMENT_PROVIDERS else 'local'
        amount, currency = _money(item.get('amount'), item.get('currency', 'USD'))
        keys = identity_keys(alert_identity(item))
        row = {'id': f'tip-{identifier}', 'kind': 'tip', 'provider': provider, 'platform': provider,
               'channel': '', 'user': _text(item.get('user'), 80), 'text': _text(item.get('text'), 500),
               'amount': amount, 'currency': currency, 'created_at': _stamp(item.get('created_at'), '1970-01-01T00:00:00Z'),
               'alert_id': identifier}
        if keys:
            row['first_seen'] = not any(key in seen_viewers for key in keys)
            seen_viewers.update(keys)
        yield row


def feed_snapshot(app):
    manager = app.state.integrations
    return {**manager.launchpad_feed.snapshot(), 'providers': [state.launchpad_status() for state in manager.states.values()]}

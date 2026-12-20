"""Opt-in chat presence. Viewer input can produce text, never provider tool calls."""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from copy import deepcopy
from datetime import datetime, timezone
import re
from time import monotonic
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

from . import chat
from .launchpad_network import desktop_request
from .observability import observe
from .storage import new_id


Platform = Literal['twitch', 'kick', 'youtube']
PLATFORMS = ('twitch', 'kick', 'youtube')
_LINK = re.compile(r'(?i)(?:https?://|www\.)\S+')
_HANDLE = re.compile(r'[A-Za-z0-9_.-]{1,80}')
_STATE_KEY = 'live_chatbot_settings'
_REDEMPTIONS_KEY = 'live_chatbot_redemptions'
router = APIRouter(prefix='/api/chatbot', tags=['Live chat bot'])


class Input(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, str_strip_whitespace=True)


class BotSettings(Input):
    revision: int = Field(default=0, ge=0)
    enabled: bool = False
    platforms: list[Platform] = Field(default_factory=list, max_length=3)
    persona_replies: bool = False
    command: str = Field(default='!ask', pattern=r'^![a-zA-Z0-9_-]{1,24}$')
    mentions: bool = False
    review_replies: bool = True
    cooldown_seconds: int = Field(default=30, ge=10, le=900)
    flag_links: bool = False
    flag_caps: bool = False
    flag_repeats: bool = False
    banned_phrases: list[str] = Field(default_factory=list, max_length=60)
    delete_flagged: bool = False
    twitch_reward_id: str = Field(default='', max_length=120)
    kick_reward_id: str = Field(default='', max_length=120)

    @field_validator('banned_phrases')
    @classmethod
    def phrases(cls, values):
        if any(not value.strip() or len(value) > 80 or any(not ch.isprintable() for ch in value) for value in values):
            raise ValueError('Enter one phrase per line, up to 80 characters each.')
        return list(dict.fromkeys(value.strip() for value in values))


class Decision(Input):
    action: Literal['approve', 'dismiss', 'delete', 'timeout', 'ban', 'fulfill', 'refund']


class SendMessage(Input):
    platform: Platform
    message: str = Field(min_length=1, max_length=200)


class Moderation(Input):
    platform: Platform
    action: Literal['unban']
    identifier: str = Field(min_length=1, max_length=512)


class Reward(Input):
    title: str = Field(min_length=1, max_length=45)
    cost: int = Field(ge=1, le=1_000_000)
    prompt: str = Field(default='', max_length=200)


def _plain(value, limit=None):
    return ' '.join(''.join(ch if ch.isprintable() else ' ' for ch in str(value or '')).split())[:limit]


def _put(store, key, value):
    with store.lock:
        previous = store.data.get(key)
        store.data[key] = value
        try:
            store.save()
        except OSError:
            if previous is None:
                store.data.pop(key, None)
            else:
                store.data[key] = previous
            raise


class LiveChatbot:
    def __init__(self, app, *, production_tools=True):
        self.app = app
        self.production_tools = production_tools
        self.store = app.state.store
        self.settings = BotSettings.model_validate(self.store.data.get(_STATE_KEY, {}))
        self.request = Request({'type': 'http', 'app': app})
        self.messages = asyncio.Queue(maxsize=40)
        self.replies = asyncio.Queue(maxsize=8)
        self.review = OrderedDict()
        self.recent = OrderedDict()
        self.seen = OrderedDict()
        self.repeats = OrderedDict()
        self.cooldowns = OrderedDict()
        self.outgoing = OrderedDict()
        self.last_reply = float('-inf')
        self.locks = {platform: asyncio.Lock() for platform in PLATFORMS}
        self.events_lock = asyncio.Lock()
        self.worker = None
        self.reply_worker = None
        self.kick_worker = None
        self.kick_binding = None
        self.reward_error = None
        self.last_error = None
        self.generate = self._generate

    def provider(self, platform):
        return getattr(self.app.state.launchpad, platform)

    async def start(self):
        self.worker = asyncio.create_task(self.work(), name='mymio-live-chatbot')
        self.reply_worker = asyncio.create_task(self.generate_replies(), name='mymio-live-chat-replies')
        await self.refresh_listeners()

    async def close(self):
        tasks = [task for task in (self.worker, self.reply_worker, self.kick_worker) if task is not None]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    async def refresh_listeners(self):
        async with self.events_lock:
            settings = self.settings
            twitch = settings.enabled and 'twitch' in settings.platforms
            youtube = settings.enabled and 'youtube' in settings.platforms
            overlay = getattr(self.app.state, 'chat_overlay', None)
            automation = getattr(self.app.state, 'stream_automation', None)
            interactions = getattr(self.app.state, 'live_interactions', None)
            interaction_twitch = bool(interactions and interactions.wants('chat','twitch'))
            interaction_youtube = bool(interactions and interactions.wants('chat','youtube'))
            overlay_twitch = bool(overlay and overlay.request_chat('twitch'))
            trivioza = getattr(self.app.state, 'trivioza', None)
            cue_cards = getattr(self.app.state, 'cue_cards', None) if self.production_tools else None
            cue_twitch = bool(cue_cards and cue_cards.wants_chat('twitch'))
            cue_youtube = bool(cue_cards and cue_cards.wants_chat('youtube'))
            inbox = getattr(self.app.state, 'chat_inbox', None)
            manual = bool(inbox and inbox.listening)
            recap = getattr(self.app.state, 'show_recap', None)
            recap_chat = bool(recap and recap.current())
            from .avatar_interactions import wants_rewards
            await self.provider('twitch').set_event_handler(self.direct_events, chat=twitch or overlay_twitch or cue_twitch or manual or recap_chat or interaction_twitch or bool(trivioza and trivioza.wants_chat),
                                                          redemptions=(twitch and bool(settings.twitch_reward_id)) or bool(automation and automation.wants_rewards('twitch')) or wants_rewards(self.store)
                                                          or bool(interactions and interactions.reward_ids('twitch')),
                                                          moderation=twitch or overlay_twitch or cue_twitch or manual)
            await self.provider('youtube').set_event_handler(self.direct_events, enabled=youtube or bool(overlay and overlay.request_chat('youtube')) or cue_youtube or manual or recap_chat or interaction_youtube)
            kick_channel = self.provider('kick').status().get('channel') or {}
            kick_rewards = set(automation.reward_ids('kick')) if automation else set()
            if interactions:
                kick_rewards.update(interactions.reward_ids('kick'))
            if settings.enabled and 'kick' in settings.platforms and settings.kick_reward_id:
                kick_rewards.add(settings.kick_reward_id)
            binding = (kick_channel['id'], tuple(sorted(kick_rewards))) if kick_channel.get('id') and kick_rewards else None
            if binding != self.kick_binding or (binding and self.kick_worker and self.kick_worker.done()):
                if self.kick_worker:
                    self.kick_worker.cancel()
                    await asyncio.gather(self.kick_worker, return_exceptions=True)
                    self.kick_worker = None
                self.kick_binding = binding
                self.reward_error = None
                if binding:
                    self.kick_worker = asyncio.create_task(self.watch_kick(binding[1]), name='mymio-kick-rewards')

    async def configure(self, settings):
        if settings.revision != self.settings.revision:
            raise HTTPException(409, 'Chat settings changed in another window. Reload before saving.')
        updated = settings.model_copy(update={'revision': settings.revision + 1, 'platforms': list(dict.fromkeys(settings.platforms))})
        _put(self.store, _STATE_KEY, updated.model_dump(mode='json'))
        self.settings = updated
        await self.refresh_listeners()
        observe(self.store, category='stream', event='chatbot_settings_saved', message='Chat bot settings saved.',
                details={'enabled': updated.enabled, 'platforms': updated.platforms})
        return self.snapshot()

    def snapshot(self):
        providers = {platform: self.provider(platform).status() for platform in PLATFORMS}
        providers['kick']['chat_source'] = self.app.state.integrations.states['streamelements'].chat_status
        providers['kick']['reward_error'] = self.reward_error
        return {'settings': self.settings.model_dump(mode='json'), 'providers': providers,
                'pending': len(self.review), 'items': list(reversed(list(self.review.values()))),
                'recent': [{key: row[key] for key in ('id', 'platform', 'user', 'original', 'created_at')}
                           for row in reversed(self.recent.values()) if self._bound(row['event'])], 'message': self.last_error}

    def _selected(self, platform):
        return self.settings.enabled and platform in self.settings.platforms

    def _bound(self, event):
        status = self.provider(event['platform']).status()
        if event.get('broadcast_id') and event['broadcast_id'] != (status.get('broadcast') or {}).get('id'):
            return False
        channel = status.get('channel') or {}
        return bool(channel and str(channel.get('id', '')) == str(event.get('channel_id') or ''))

    def chat_input_available(self, platform):
        if platform == 'kick':
            return self.app.state.integrations.states['streamelements'].chat_status == 'connected'
        return bool(self.provider(platform).status()['capabilities'].get('chat_read'))

    def enqueue(self, event):
        platform = event.get('platform')
        identifier = event.get('id')
        if platform not in PLATFORMS or not identifier or not self._bound(event):
            return
        if not self._selected(platform) and event.get('kind') == 'chat':
            runner = getattr(self.app.state, 'live_interactions', None)
            text = _plain(event.get('text'), 500)
            if runner and runner.wants('chat',platform) and text.startswith('!') and not self._ignore_own_event(event) and not self._flags(event,text):
                self.offer_interaction_chat(event,text)
        if not (self._selected(platform) or (self.production_tools and self._moderator_cue_text(event))):
            return
        key = (platform, event.get('kind'), str(identifier))
        if key in self.seen or self.messages.full():
            return
        reward_revision = None
        if event.get('kind') == 'redemption':
            if self._reward_key(event) in self.store.data.get(_REDEMPTIONS_KEY, {}):
                return
            if self._wants_reward_reply(event) and not self._ignore_own_event(event):
                reward_revision = self.settings.revision
        self.seen[key] = None
        if len(self.seen) > 1000:
            self.seen.popitem(last=False)
        self.messages.put_nowait((event, reward_revision))

    def offer_interaction_chat(self, event, text):
        runner = getattr(self.app.state, 'live_interactions', None)
        if runner is None or not text.startswith('!') or not runner.wants('chat',event['platform']):
            return
        role = 'viewer'
        if event.get('roles_verified', True):
            role = 'broadcaster' if event.get('is_broadcaster') else 'moderator' if event.get('is_moderator') else 'viewer'
        command = text.split(maxsplit=1)[0]
        runner.offer('chat', key=f'chat:{event["platform"]}:{event["channel_id"]}:{event["id"]}', actor=_plain(event.get('user'), 80),
                     text=command, platform=event['platform'], role=role, picture=event.get('profile_image') or '')

    def receive_astro(self, payload):
        """The existing authenticated feed is the local inbound transport for Kick."""
        data = payload.get('data')
        if not isinstance(data, dict) or data.get('provider') != 'kick' or data.get('event') != 'message' or data.get('v') != 1:
            return
        author, channel = data.get('author'), data.get('channel')
        if not isinstance(author, dict) or not isinstance(channel, dict):
            return
        provider_channel = self.provider('kick').status().get('channel') or {}
        if not provider_channel.get('id') or str(channel.get('provider_id')) != str(provider_channel['id']):
            return
        if str(channel.get('login') or '').casefold() != str(provider_channel.get('login') or '').casefold():
            return
        roles = author.get('roles')
        verified = isinstance(roles, list) and all(isinstance(role, str) for role in roles)
        roles = roles if verified else []
        if 'bot' in roles:
            return
        self.enqueue({'platform': 'kick', 'kind': 'chat', 'id': str(data.get('id') or ''), 'channel_id': str(provider_channel['id']),
                      'user_id': str(author.get('id') or ''), 'user': _plain(author.get('name') or author.get('login'), 80),
                      'login': _plain(author.get('login'), 80), 'text': _plain(data.get('text'), 500),
                      'is_own': str(author.get('id') or '') == str(provider_channel['id']),
                      'is_broadcaster': 'broadcaster' in roles, 'is_moderator': 'moderator' in roles, 'roles_verified': verified})

    async def direct_events(self, event):
        if event.get('kind') == 'redemption' and self._bound(event):
            if automation := getattr(self.app.state, 'stream_automation', None):
                automation.offer_reward(event)
            from .avatar_interactions import offer_reward
            offer_reward(self.app.state.live_queue, event)
            runner = getattr(self.app.state, 'live_interactions', None)
            platform = event['platform']
            status = str(event.get('redemption_status') or '').casefold() if platform == 'twitch' else str(event.get('status') or '').casefold()
            pending = platform == 'twitch' and status == 'unfulfilled' or platform == 'kick' and status == 'pending'
            if runner and pending and event.get('id') and event.get('reward_id') in runner.reward_ids(platform):
                runner.offer('reward', key=f'reward:{platform}:{event["channel_id"]}:{event["id"]}', actor=_plain(event.get('user'), 80),
                             platform=platform, reward_id=event['reward_id'])
        kind = event.get('kind')
        if kind == 'activity':
            inbox = getattr(self.app.state, 'chat_inbox', None)
            if inbox and self._bound(event):
                inbox.record_alert(event)
            return
        if kind in ('message_deleted', 'chat_cleared', 'user_cleared'):
            if self._bound(event):
                self.feed_moderation(event, kind)
            return
        if kind == 'chat' and self._bound(event):
            provider = event['platform']
            if provider == 'twitch':
                trivioza = getattr(self.app.state, 'trivioza', None)
                if trivioza is not None:
                    trivioza.offer_chat(event)
            channel = self.provider(provider).status()['channel']
            feed = self.app.state.integrations.launchpad_feed
            feed.receive_chat({'data': {'v': 1, 'provider': provider, 'event': 'message', 'id': event['id'],
                'channel': {'id': event['channel_id'], 'login': channel.get('login')},
                'author': {'id': event.get('user_id'), 'name': event.get('user'), 'login': event.get('login')},
                'text': event.get('text'), 'sent_at': event.get('created_at'), 'broadcast_id': event.get('broadcast_id')}}, source=provider)
        self.enqueue(event)

    def feed_moderation(self, event, kind):
        platform = event['platform']
        self.app.state.integrations.launchpad_feed.receive_chat({'data': {'v': 1, 'provider': platform,
            'channel': {'id': event['channel_id']}, 'event': kind, 'sent_at': event.get('created_at'),
            'message_id': event.get('message_id') or event['id'], 'user': {'id': event.get('user_id')}}}, source=platform)

    async def watch_kick(self, reward_ids):
        since = datetime.now(timezone.utc)
        while self.provider('kick').status()['connected']:
            try:
                for event in await self.provider('kick').pending_reward_events(reward_ids, since):
                    await self.direct_events({**event, 'platform': 'kick', 'kind': 'redemption', 'channel_id': str(self.kick_binding[0])})
                self.reward_error = None
            except asyncio.CancelledError:
                raise
            except HTTPException as error:
                self.reward_error = str(error.detail)
            await asyncio.sleep(15 if self.reward_error is None else 45)

    async def send(self, platform, message, event=None, *, check_current=None, manual=False):
        if not manual and not self._selected(platform):
            raise HTTPException(409, 'Turn on this channel in Chat bot before posting.')
        if event is not None and not self._bound(event):
            raise HTTPException(409, 'Reconnect the chat channel that received this message.')
        text = _plain(message, self._chat_limit(platform))
        if not text or text.startswith('/'):
            raise HTTPException(422, 'Enter a chat message. Use the moderation controls for chat actions.')
        channel = self.provider(platform).status().get('channel') or {}
        if not channel.get('id'):
            raise HTTPException(409, 'Connect the channel before posting.')
        data = {'message': text}
        if event is not None and event['kind'] == 'chat':
            if platform == 'twitch':
                data['reply_parent_message_id'] = event['id']
            elif platform == 'kick':
                data['reply_to_message_id'] = event['id']
        async with self.locks[platform]:
            current = self.provider(platform).status().get('channel') or {}
            if (not manual and not self._selected(platform)) or channel['id'] != current.get('id') or event and not self._bound(event):
                raise HTTPException(409, 'The active chat connection changed before posting.')
            if check_current is not None and not check_current():
                raise HTTPException(409, 'The AI reply settings or channel facts changed before posting. Ask again to use the current information.')
            key = (platform, str(channel['id']), text)
            self.outgoing[key] = monotonic()
            self.outgoing.move_to_end(key)
            if len(self.outgoing) > 250:
                self.outgoing.popitem(last=False)
            return await self.provider(platform).execute(f'{platform}_send_chat', data)

    @staticmethod
    def _chat_limit(platform):
        return 200 if platform == 'youtube' else 500

    def _response(self, event, text):
        if event['platform'] == 'youtube':
            name = _plain(event.get('user'), 80)
            return f'{name}, AI: {text}' if name and not name.startswith('/') else f'AI: {text}'
        name = event.get('login') or ''
        mention = '@' + name + ' ' if _HANDLE.fullmatch(name) else ''
        return f'{mention}AI: {text}'

    def _reward_key(self, event):
        return ':'.join(str(event.get(key) or '') for key in ('platform', 'channel_id', 'id'))

    def _wants_reward_reply(self, event):
        platform = event['platform']
        reward_id = getattr(self.settings, f'{platform}_reward_id', '')
        return (self.settings.persona_replies and self.store.data.get('chat_settings', {}).get('enabled')
                and reward_id and event.get('reward_id') == reward_id
                and (platform != 'twitch' or str(event.get('redemption_status') or '').casefold() == 'unfulfilled'))

    def _keep_interrupted_reward(self, event):
        self._add(event, 'reward', reason='Chat settings or the connection changed. You can fulfill or refund this request.')

    def _remember_reward(self, event, status):
        if event['kind'] == 'redemption':
            ledger = {**self.store.data.get(_REDEMPTIONS_KEY, {}), self._reward_key(event): status}
            _put(self.store, _REDEMPTIONS_KEY, dict(list(ledger.items())[-500:]))

    async def _generate(self, message, *, character_limit):
        return await chat.generate_reply(chat.ReplyInput(message=message), self.request,
                                         reply_context={'chat_character_limit': character_limit})

    def _add(self, event, kind, *, text='', reason='', status='pending'):
        row = {'id': new_id(), 'kind': kind, 'status': status, 'platform': event['platform'],
               'user': _plain(event.get('user') or event.get('login'), 80), 'original': _plain(event.get('text'), 500),
               'text': text, 'reason': reason, 'created_at': datetime.now(timezone.utc).isoformat(), 'event': event}
        if len(self.review) >= 50:
            removable = next((key for key, record in self.review.items() if record['status'] != 'working'), None)
            if removable is None:
                return
            self.review.pop(removable)
        self.review[row['id']] = row
        return row['id']

    def _recent(self, event, text):
        if event.get('is_broadcaster') or event.get('is_moderator') or not event.get('user_id'):
            return
        identifier = new_id()
        self.recent[identifier] = {'id': identifier, 'platform': event['platform'], 'original': text, 'event': event,
                                   'user': _plain(event.get('user') or event.get('login'), 80),
                                   'created_at': datetime.now(timezone.utc).isoformat()}
        if len(self.recent) > 25:
            self.recent.popitem(last=False)

    def flag(self, identifier):
        entry = self.recent.get(identifier)
        if entry is None or not self._bound(entry['event']):
            raise HTTPException(404, 'This chat message is no longer available.')
        event = entry['event']
        if any(row['event'] is event and row['kind'] == 'moderation' for row in self.review.values()):
            return {'message': 'This message is already in review.'}
        if not self._add(event, 'moderation', reason='Selected from recent chat.'):
            raise HTTPException(503, 'The inbox is busy. Wait for the current actions to finish.')
        return {'message': 'Chat message added to review.'}

    def _flags(self, event, text):
        if event.get('is_broadcaster') or event.get('is_moderator') or event.get('is_own'):
            return []
        reasons = []
        settings = self.settings
        if settings.flag_links and _LINK.search(text):
            reasons.append('Link')
        letters = [ch for ch in text if ch.islower() or ch.isupper()]
        if settings.flag_caps and len(letters) >= 12 and sum(ch.isupper() for ch in letters) >= .8 * len(letters):
            reasons.append('Excessive capitals')
        normalized = text.casefold()
        if any(re.search(r'(?<!\w)' + re.escape(phrase.casefold()) + r'(?!\w)', normalized) for phrase in settings.banned_phrases):
            reasons.append('Blocked phrase')
        if settings.flag_repeats and event.get('user_id'):
            key = (event['platform'], event['user_id'])
            previous, at = self.repeats.pop(key, ('', 0))
            now = monotonic()
            self.repeats[key] = (normalized, now)
            if len(self.repeats) > 1000:
                self.repeats.popitem(last=False)
            if normalized == previous and now - at < 20:
                reasons.append('Repeated message')
        return reasons

    def _ignore_own_event(self, event):
        return event.get('is_own') and (not event.get('is_broadcaster') or monotonic() - self.outgoing.get(
            (event['platform'], str(event['channel_id']), _plain(event.get('text'), 500)), float('-inf')) < 120)

    def _moderator_cue_text(self, event):
        panel = getattr(self.app.state, 'cue_cards', None)
        platform = event['platform']
        if (panel is None or event['kind'] != 'chat' or not panel.allows_moderator_pins(platform)
                or not (event.get('is_moderator') or event.get('is_broadcaster'))
                or not event.get('roles_verified', platform in ('twitch', 'youtube'))):
            return ''
        command, _, question = _plain(event.get('text'), 500).partition(' ')
        return question.strip() if command.casefold() == '!cue' else ''

    async def _moderator_cue(self, event):
        question = self._moderator_cue_text(event)
        if not question or not self._bound(event) or self._ignore_own_event(event):
            return False
        platform = event['platform']
        try:
            await self.app.state.cue_cards.pin_from_moderator(event['id'], event.get('user') or 'Moderator', platform, question)
        except HTTPException as error:
            observe(self.store, category='stream', level='warning', event='cue_cards_moderator_pin_failed',
                    message='Cue Cards could not save a moderator question.',
                    details={'platform': platform, 'status_code': error.status_code})
        return True

    async def handle(self, event, *, reward_revision=None):
        if self.production_tools and await self._moderator_cue(event):
            return
        platform = event['platform']
        bound = self._selected(platform) and self._bound(event)
        wants_reward = event['kind'] == 'redemption' and self._wants_reward_reply(event)
        if reward_revision is not None and (reward_revision != self.settings.revision or not bound or not wants_reward):
            self._keep_interrupted_reward(event)
            return
        if not bound or self._ignore_own_event(event):
            return
        text = _plain(event.get('text'), 500)
        if event['kind'] == 'redemption':
            if not wants_reward:
                return
            text = text or 'Thank this viewer for redeeming this reward. Write one brief chat reply.'
        else:
            if not text:
                return
            reasons = self._flags(event, text)
            if reasons:
                if self.settings.delete_flagged and event.get('roles_verified', True):
                    try:
                        await self.moderate(event, 'delete')
                    except HTTPException as error:
                        reasons.append(str(error.detail))
                    else:
                        return
                self._recent(event, text)
                self._add(event, 'moderation', reason=', '.join(reasons))
                return
            self._recent(event, text)
            if automation := getattr(self.app.state, 'stream_automation', None):
                automation.offer_chat(event, text)
            self.offer_interaction_chat(event, text)
            channel = self.provider(platform).status()['channel']
            if self.production_tools:
                role = 'broadcaster' if event.get('is_broadcaster') else 'moderator' if event.get('is_moderator') else 'viewer'
                tools = self.app.state.chatbot_tools
                handled, response = await tools.handle_chat(platform, str(event['channel_id']), str(event.get('user_id') or ''),
                                                            event.get('user', ''), text, role=role, channel_name=channel.get('login'))
                if not handled and tools.data['settings']['enabled']:
                    from .viewer_loyalty import get_loyalty

                    handled, response = await get_loyalty(self.app).handle_chat(event, text)
                if handled:
                    if response:
                        await self.send(platform, response, event)
                    return
            if event.get('is_own'):
                return
            trigger, _, message = text.partition(' ')
            account = (channel.get('login') or '').lstrip('@')
            triggered = trigger.casefold() == self.settings.command.casefold() or (
                self.settings.mentions and account and trigger.rstrip(',:').casefold() == '@' + account.casefold())
            if not triggered or not message.strip():
                return
            text = message.strip()
        if not self.settings.persona_replies or not self.store.data.get('chat_settings', {}).get('enabled'):
            return
        now = monotonic()
        key = (platform, event.get('user_id'))
        if event['kind'] == 'chat' and (now - self.last_reply < 5 or now - self.cooldowns.get(key, float('-inf')) < self.settings.cooldown_seconds):
            return
        if self.replies.full():
            if event['kind'] == 'redemption':
                self._add(event, 'reward', reason='The reply queue is full. You can fulfill or refund this request.')
            return
        self.last_reply = now
        self.cooldowns[key] = now
        self.cooldowns.move_to_end(key)
        if len(self.cooldowns) > 500:
            self.cooldowns.popitem(last=False)
        self.replies.put_nowait((self.settings.revision, event, text))

    async def generate_replies(self):
        while True:
            revision, event, text = await self.replies.get()
            try:
                await self.prepare_reply(revision, event, text)
            except asyncio.CancelledError:
                raise
            except Exception as error:
                self._failed(event, error)
                if event['kind'] == 'redemption':
                    self._add(event, 'reward', reason='The reply could not be generated. Check the persona or refund this request.')
            finally:
                self.replies.task_done()

    def _reply_is_current(self, revision, event):
        return (revision == self.settings.revision and self.settings.persona_replies
                and self._selected(event['platform']) and self._bound(event)
                and self.store.data.get('chat_settings', {}).get('enabled'))

    def _reply_configuration(self):
        with self.store.lock:
            settings = chat._settings(self.store)
            persona = next((row for row in self.store.data['chat_personas'] if row['id'] == settings['persona_id']), None)
            knowledge_revision = (self.store.data.get('channel_knowledge') or {}).get('revision', 0)
            return settings, deepcopy(persona), knowledge_revision

    async def prepare_reply(self, revision, event, text):
        reward = event['kind'] == 'redemption'
        character_limit = self._chat_limit(event['platform']) - len(self._response(event, ''))
        if not self._reply_is_current(revision, event):
            if reward:
                self._keep_interrupted_reward(event)
            return
        configuration = self._reply_configuration()

        def check_current():
            return self._reply_is_current(revision, event) and configuration == self._reply_configuration()

        result = await self.generate(text, character_limit=character_limit)
        if not check_current():
            if reward:
                self._keep_interrupted_reward(event)
            return
        reply = _plain(result.get('text'))
        if not reply:
            if reward:
                self._add(event, 'reward', reason='The persona returned no reply. You can fulfill or refund this request.')
            return
        if len(reply) > character_limit:
            raise HTTPException(422, 'The persona reply was too long to post. Try Fast replies or ask for a shorter answer.')
        review = result.get('moderation') or {}
        if self.settings.review_replies or review.get('decision') != 'allow' or reward:
            self._add(event, 'reward' if reward else 'reply', text=reply,
                      reason=_plain(review.get('reason'), 240) or 'Review the reply before it goes to chat.')
        else:
            await self.send(event['platform'], self._response(event, reply), event, check_current=check_current)
        self.last_error = None

    def _failed(self, event, error):
        self.last_error = str(error.detail) if isinstance(error, HTTPException) else 'Chat processing failed. Check the channel and local model.'
        observe(self.store, category='stream', level='warning', event='chatbot_item_failed',
                message='A chat bot item could not finish.', details={'provider': event['platform'], 'kind': event['kind']})

    async def work(self):
        while True:
            event, reward_revision = await self.messages.get()
            try:
                await self.handle(event, reward_revision=reward_revision)
            except asyncio.CancelledError:
                raise
            except Exception as error:
                self._failed(event, error)
            finally:
                self.messages.task_done()

    async def moderate(self, event, action):
        platform = event['platform']
        if not self._bound(event) or not self._selected(platform):
            raise HTTPException(409, 'Enable and reconnect the channel before moderating this message.')
        if event.get('is_own') or event.get('is_broadcaster') or event.get('is_moderator'):
            raise HTTPException(409, 'This chat sender is a broadcaster or moderator.')
        if action == 'delete':
            operation = 'kick_delete_chat' if platform == 'kick' else f'{platform}_delete_chat_message'
            data = {'message_id': str(event['id'])}
        else:
            if not event.get('user_id'):
                raise HTTPException(422, 'The provider did not supply a viewer ID for this message.')
            operation = f'{platform}_ban_user'
            data = {'user_id': str(event['user_id'])}
            if action == 'timeout':
                data['duration'] = 5 if platform == 'kick' else 300
        result = await self.provider(platform).execute(operation, data)
        # The API just confirmed the action. Clear up to the current time, not
        # merely up to the incoming time of the originally selected message.
        self.feed_moderation({**event, 'created_at': datetime.now(timezone.utc).isoformat()},
                             'message_deleted' if action == 'delete' else 'user_cleared')
        stale = [key for key, row in self.recent.items() if row['event']['platform'] == platform and
                 (row['event']['id'] == event['id'] if action == 'delete' else row['event'].get('user_id') == event['user_id'])]
        for key in stale:
            self.recent.pop(key)
        observe(self.store, category='stream', event='chatbot_moderation_applied',
                message='A platform chat moderation action completed.', details={'provider': platform, 'action': action})
        return result

    async def decide(self, identifier, action):
        row = self.review.get(identifier)
        if row is None:
            raise HTTPException(404, 'This chat item is no longer in the inbox.')
        if row['status'] == 'working':
            raise HTTPException(409, 'This chat action is already running.')
        event, previous = row['event'], row['status']
        platform = event['platform']
        valid = {'moderation': {'delete', 'timeout', 'ban'}, 'reply': {'approve'}, 'reward': {'approve', 'fulfill', 'refund'}}
        if action != 'dismiss' and action not in valid[row['kind']]:
            raise HTTPException(422, 'Choose an action for this item.')
        if previous == 'posted' and action == 'approve':
            raise HTTPException(409, 'This reply is already in chat.')
        if action == 'approve' and not row['text']:
            raise HTTPException(409, 'This request has no generated reply to post.')
        if action != 'dismiss' and (not self._selected(platform) or not self._bound(event)):
            raise HTTPException(409, 'Reconnect this channel and turn on its chat controls first.')
        row['status'] = 'working'
        try:
            if action == 'approve':
                await self.send(platform, self._response(event, row['text']), event)
                observe(self.store, category='stream', event='chatbot_reply_posted', message='A reviewed chat reply was posted.',
                        details={'provider': platform, 'kind': row['kind']})
                if row['kind'] == 'reward':
                    row['status'] = 'posted'
                    self._remember_reward(event, 'posted')
                    return {'message': 'Reply posted. Mark the reward fulfilled or refund it when ready.'}
            elif action in ('fulfill', 'refund'):
                data = {'id': str(event['id']), 'status': ('FULFILLED' if action == 'fulfill' else 'CANCELED') if platform == 'twitch'
                        else ('accepted' if action == 'fulfill' else 'rejected')}
                if platform == 'twitch':
                    data['reward_id'] = event['reward_id']
                await self.provider(platform).execute(f'{platform}_update_redemption', data)
                self._remember_reward(event, action)
            elif action != 'dismiss':
                result = await self.moderate(event, action)
                if result.get('ban_id'):
                    self.review.pop(identifier, None)
                    return {'message': f'YouTube updated this viewer’s chat access. Ban ID: {result["ban_id"]}'}
            self.review.pop(identifier, None)
            return {'message': {'approve': 'Reply posted.', 'dismiss': 'Item dismissed.', 'delete': 'Message deleted.',
                'timeout': 'Viewer timed out for 5 minutes.', 'ban': 'Viewer banned.', 'fulfill': 'Reward fulfilled.', 'refund': 'Reward refunded.'}[action]}
        finally:
            if row['status'] == 'working':
                row['status'] = previous


def _bot(request, changing=False):
    desktop_request(request, changing=changing)
    return request.app.state.chatbot_live


@router.get('/live')
async def state(request: Request):
    return JSONResponse(_bot(request).snapshot(), headers={'Cache-Control': 'no-store'})


@router.put('/live')
async def configure(payload: BotSettings, request: Request):
    return await _bot(request, True).configure(payload)


@router.post('/live/review/{identifier}')
async def decide(identifier: str, payload: Decision, request: Request):
    return await _bot(request, True).decide(identifier, payload.action)


@router.post('/live/flag/{identifier}')
async def flag(identifier: str, request: Request):
    return _bot(request, True).flag(identifier)


@router.post('/live/send')
async def send(payload: SendMessage, request: Request):
    return await _bot(request, True).send(payload.platform, payload.message)


@router.post('/live/moderation')
async def moderation(payload: Moderation, request: Request):
    bot = _bot(request, True)
    if not bot._selected(payload.platform):
        raise HTTPException(409, 'Turn on this channel in Chat bot before moderating.')
    field = 'ban_id' if payload.platform == 'youtube' else 'user_id'
    return await bot.provider(payload.platform).execute(f'{payload.platform}_unban_user', {field: payload.identifier})


@router.get('/live/{platform}/rewards')
async def rewards(platform: Literal['twitch', 'kick'], request: Request):
    return await _bot(request).provider(platform).execute(f'{platform}_rewards', {})


@router.post('/live/{platform}/rewards')
async def create_reward(platform: Literal['twitch', 'kick'], payload: Reward, request: Request):
    options = {'title': payload.title, 'cost': payload.cost}
    if platform == 'kick':
        options.update(description=payload.prompt, require_input=True)
    else:
        options['prompt'] = payload.prompt
    return await _bot(request, True).provider(platform).execute(f'{platform}_create_reward', options)

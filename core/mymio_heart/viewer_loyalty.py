"""Optional local points for authenticated chat viewers and manual rewards."""

from __future__ import annotations

import asyncio
from collections import OrderedDict
from contextlib import closing
from datetime import datetime, timezone
from hashlib import sha256
import json
import re
import sqlite3
from threading import RLock
import time
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

from .launchpad_network import desktop_request
from .storage import new_id


router = APIRouter(prefix='/api/chatbot/loyalty', tags=['Viewer loyalty'])
PLATFORMS = ('twitch', 'kick', 'youtube')
MAX_BALANCE = 1_000_000_000
MAX_PENDING = 100


class Input(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, str_strip_whitespace=True)

    @field_validator('*', mode='before')
    @classmethod
    def visible_text(cls, value):
        if isinstance(value, str) and any(not char.isprintable() for char in value):
            raise ValueError('Use text on a single line.')
        return value


class Reward(Input):
    code: Annotated[str, Field(pattern=r'^[a-z0-9_-]{1,24}$')]
    name: str = Field(min_length=1, max_length=60)
    cost: int = Field(ge=1, le=100_000)
    enabled: bool = True


class Settings(Input):
    revision: int = Field(default=0, ge=0)
    enabled: bool = False
    points_name: str = Field(default='points', min_length=1, max_length=24)
    command: Annotated[str, Field(pattern=r'^[a-z0-9_-]{1,24}$')] = 'loyalty'
    points_per_award: int = Field(default=1, ge=1, le=1000)
    interval_seconds: int = Field(default=60, ge=30, le=3600)
    rewards: list[Reward] = Field(default_factory=list, max_length=20)

    @model_validator(mode='after')
    def unique_codes(self):
        if len({reward.code for reward in self.rewards}) != len(self.rewards):
            raise ValueError('Give each reward a different code.')
        return self


class ResolveReward(Input):
    decision: Literal['fulfilled', 'refunded']


def _clean(text, size):
    return ''.join(char for char in str(text or '')[:size * 2] if char.isprintable()).strip()[:size]


def _stamp(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat()


class ViewerLoyalty:
    def __init__(self, root, *, clock=time.time):
        self.path = root / 'viewer-loyalty.json'
        self.database = root / 'viewer-loyalty.sqlite3'
        self.clock = clock
        self.lock = RLock()
        self.schema_ready = False
        self.earned = OrderedDict()
        self.command_times = OrderedDict()
        self.settings = Settings()
        self.load_error = False
        if self.path.is_file():
            try:
                self.settings = Settings.model_validate_json(self.path.read_text(encoding='utf-8'))
            except (OSError, ValidationError):
                self.load_error = True

    def _database(self):
        connection = sqlite3.connect(self.database, timeout=1)
        connection.row_factory = sqlite3.Row
        if self.schema_ready:
            return connection
        try:
            with self.lock:
                connection.executescript('''
                CREATE TABLE IF NOT EXISTS balances (
                    platform TEXT NOT NULL, channel TEXT NOT NULL, viewer TEXT NOT NULL,
                    name TEXT NOT NULL, balance INTEGER NOT NULL CHECK(balance >= 0), earned REAL NOT NULL,
                    PRIMARY KEY(platform,channel,viewer)
                );
                CREATE TABLE IF NOT EXISTS earned_messages (
                    platform TEXT NOT NULL, channel TEXT NOT NULL, message TEXT NOT NULL,
                    PRIMARY KEY(platform,channel,message)
                ) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS redemptions (
                    id TEXT PRIMARY KEY, platform TEXT NOT NULL, channel TEXT NOT NULL, viewer TEXT NOT NULL,
                    name TEXT NOT NULL, message TEXT NOT NULL, code TEXT NOT NULL, reward TEXT NOT NULL,
                    cost INTEGER NOT NULL, status TEXT NOT NULL, created REAL NOT NULL, resolved REAL,
                    UNIQUE(platform,channel,message)
                );
                CREATE INDEX IF NOT EXISTS loyalty_totals ON balances(platform, channel, balance DESC);
                CREATE INDEX IF NOT EXISTS loyalty_pending ON redemptions(status, created DESC);
                ''')
                self.schema_ready = True
        except BaseException:
            connection.close()
            raise
        return connection

    def _save(self, settings):
        with self.lock:
            if self.load_error:
                raise HTTPException(503, 'Mymio could not read the saved loyalty settings.')
            if settings.revision != self.settings.revision:
                raise HTTPException(409, 'Loyalty settings changed in another window. Refresh before saving.')
            updated = settings.model_copy(update={'revision': settings.revision + 1})
            temporary = self.path.with_suffix('.tmp')
            try:
                temporary.write_text(updated.model_dump_json(), encoding='utf-8')
                temporary.replace(self.path)
            except OSError:
                raise HTTPException(503, 'Could not save loyalty settings. Check the Mymio data folder.') from None
            self.settings = updated

    def _leaderboard(self, database, platform, channel, limit):
        return [dict(row) for row in database.execute('''SELECT name, balance FROM balances
            WHERE platform=? AND channel=? AND balance>0 ORDER BY balance DESC, name COLLATE NOCASE, viewer LIMIT ?''',
            (platform, channel, limit))]

    def _snapshot(self, channels):
        state = {'settings': self.settings.model_dump(), 'leaderboard': {}, 'redemptions': []}
        if self.load_error:
            raise HTTPException(503, 'Mymio could not read the saved loyalty settings.')
        if not self.database.is_file():
            return state
        with closing(self._database()) as database:
            state['leaderboard'] = {platform: self._leaderboard(database, platform, channel, 10)
                                    for platform, channel in channels.items()}
            # Pending requests stay visible after a channel disconnect or a rewards edit.
            pending = '''SELECT id,platform,name,reward,cost,status,created,resolved FROM redemptions
                         WHERE status='pending' ORDER BY created DESC LIMIT ?'''
            recent = '''SELECT id,platform,name,reward,cost,status,created,resolved FROM redemptions
                        WHERE status!='pending' ORDER BY resolved DESC LIMIT 20'''
            rows = [*database.execute(pending, (MAX_PENDING,)), *database.execute(recent)]
            state['redemptions'] = [{**dict(row), 'created': _stamp(row['created']),
                                     'resolved': _stamp(row['resolved']) if row['resolved'] is not None else None} for row in rows]
        return state

    async def snapshot(self, channels):
        try:
            return await asyncio.to_thread(self._snapshot, channels)
        except sqlite3.Error:
            raise HTTPException(503, 'Could not read local loyalty activity. Check the Mymio data folder.') from None

    async def save(self, settings):
        await asyncio.to_thread(self._save, settings)

    async def handle_chat(self, event, text):
        if not self.settings.enabled or event.get('kind') != 'chat' or event.get('is_own') or event.get('is_broadcaster'):
            return False, None
        platform, channel = event.get('platform'), str(event.get('channel_id') or '')
        account, message = str(event.get('user_id') or ''), str(event.get('id') or '')
        if platform not in PLATFORMS or not all(0 < len(value) <= 250 for value in (channel, account, message)):
            return False, None
        tokens = text.casefold().split()
        command = bool(tokens and tokens[0] == '!' + self.settings.command)
        if not command and (text.startswith(('!', '/')) or not any(char.isalnum() for char in text)):
            return False, None
        key = (platform, channel, sha256(account.encode('utf-8', errors='surrogatepass')).hexdigest())
        name = _clean(event.get('user') or event.get('login'), 80) or 'Viewer'
        try:
            return await asyncio.to_thread(self._handle, key, message, name, tokens, command)
        except sqlite3.Error:
            return (True, 'Local loyalty is temporarily unavailable.') if command else (False, None)

    def _handle(self, key, message, name, tokens, command):
        with self.lock:
            settings = self.settings
            if not settings.enabled:
                return False, None
            if command and tokens[0] != '!' + settings.command:
                return False, None
            args = tokens[1:]
            now = self.clock()
            if not command:
                if now - self.earned.get(key, float('-inf')) >= settings.interval_seconds:
                    with closing(self._database()) as database, database:
                        marked_at = self._award(database, key, message, name, settings, now)
                    if marked_at is not None:
                        self._remember(self.earned, key, marked_at)
                return False, None
            command_key = (*key, bool(args and args[0] == 'redeem'))
            if now - self.command_times.get(command_key, float('-inf')) < 3:
                return True, None
            self._remember(self.command_times, command_key, now)
            if command and args[:1] == ['rewards']:
                return True, self._show_rewards(settings, args[1:])
            with closing(self._database()) as database, database:
                if not args:
                    balance = self._balance(database, key)
                    return True, f'{name} has {balance} {settings.points_name} in this channel.'
                if args == ['top']:
                    leaders = self._leaderboard(database, key[0], key[1], 3)
                    entries = ' · '.join(f'{r["name"][:28]} ({r["balance"]})' for r in leaders)
                    return True, f'Top {settings.points_name} here: {entries}' if entries else 'No local points have been earned here yet.'
                if len(args) == 2 and args[0] == 'redeem':
                    return True, self._redeem(database, key, message, name, args[1], settings)
                help_command = '!' + settings.command
                return True, f'Use {help_command}, {help_command} top, {help_command} rewards, or {help_command} redeem <code>.'

    def _balance(self, database, key):
        row = database.execute('SELECT balance FROM balances WHERE platform=? AND channel=? AND viewer=?', key).fetchone()
        return row['balance'] if row else 0

    @staticmethod
    def _remember(cache, key, value):
        cache[key] = value
        cache.move_to_end(key)
        if len(cache) > 4096:
            cache.popitem(last=False)

    def _award(self, database, key, message, name, settings, now):
        database.execute('BEGIN IMMEDIATE')
        previous = database.execute('SELECT earned, balance FROM balances WHERE platform=? AND channel=? AND viewer=?', key).fetchone()
        if previous and (now - previous['earned'] < settings.interval_seconds or previous['balance'] >= MAX_BALANCE):
            return previous['earned']
        receipt = database.execute('INSERT OR IGNORE INTO earned_messages VALUES (?,?,?)', (*key[:2], message))
        if receipt.rowcount:
            database.execute('''INSERT INTO balances VALUES (?,?,?,?,?,?)
                ON CONFLICT(platform,channel,viewer) DO UPDATE SET
                    name=excluded.name, balance=MIN(?,balances.balance + excluded.balance), earned=excluded.earned''',
                (*key, name, settings.points_per_award, now, MAX_BALANCE))
            return now
        return None

    @staticmethod
    def _show_rewards(settings, args):
        opened = [reward for reward in settings.rewards if reward.enabled]
        if not opened:
            return 'No loyalty rewards are available yet.'
        command = '!' + settings.command
        pages = (len(opened) + 3) // 4
        page = int(args[0]) if len(args) == 1 and re.fullmatch(r'[1-5]', args[0]) else 1
        if page > pages:
            return f'Use {command} rewards with a page from 1 to {pages}.'
        choices = ', '.join(f'{reward.code} ({reward.cost})' for reward in opened[(page - 1) * 4:page * 4])
        return f'Rewards {page}/{pages}: {choices}. Use {command} redeem <code>.'

    def _redeem(self, database, key, message, name, code, settings):
        database.execute('BEGIN IMMEDIATE')
        if database.execute('SELECT 1 FROM redemptions WHERE platform=? AND channel=? AND message=?', (*key[:2], message)).fetchone():
            return None
        reward = next((entry for entry in settings.rewards if entry.code == code and entry.enabled), None)
        if reward is None:
            return f'Reward unavailable. Use !{settings.command} rewards to see available codes.'
        if database.execute('''SELECT 1 FROM redemptions WHERE platform=? AND channel=? AND viewer=?
                                AND code=? AND status='pending' ''', (*key, code)).fetchone():
            return f'{name}, that reward is already awaiting the streamer.'
        if database.execute("SELECT count(*) FROM redemptions WHERE status='pending'").fetchone()[0] >= MAX_PENDING:
            return 'The streamer needs to finish some loyalty requests. Try again later.'
        debit = database.execute('''UPDATE balances SET balance=balance-?, name=?
            WHERE platform=? AND channel=? AND viewer=? AND balance>=?''', (reward.cost, name, *key, reward.cost))
        if not debit.rowcount:
            return f'{name}, {reward.name} costs {reward.cost} {settings.points_name}. You have {self._balance(database, key)}.'
        database.execute('INSERT INTO redemptions VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL)',
                         (new_id(), *key, name, message, code, reward.name, reward.cost, 'pending', self.clock()))
        return f'{name} requested {reward.name} for {reward.cost} {settings.points_name}. The streamer can review it in Mymio.'

    def _resolve(self, identifier, decision):
        if not self.database.is_file():
            raise HTTPException(404, 'This loyalty request could not be found.')
        with closing(self._database()) as database, database:
            database.execute('BEGIN IMMEDIATE')
            row = database.execute('SELECT * FROM redemptions WHERE id=?', (identifier,)).fetchone()
            if row is None:
                raise HTTPException(404, 'This loyalty request could not be found.')
            if row['status'] == decision:
                return
            if row['status'] != 'pending':
                raise HTTPException(409, 'This loyalty request has already been resolved.')
            if decision == 'refunded':
                database.execute('''UPDATE balances SET balance=balance+?
                    WHERE platform=? AND channel=? AND viewer=?''', (row['cost'], row['platform'], row['channel'], row['viewer']))
            database.execute('UPDATE redemptions SET status=?, resolved=? WHERE id=?', (decision, self.clock(), identifier))

    async def resolve(self, identifier, decision):
        try:
            await asyncio.to_thread(self._resolve, identifier, decision)
        except sqlite3.Error:
            raise HTTPException(503, 'Could not update the local loyalty request. Try again.') from None


def get_loyalty(app):
    if not hasattr(app.state, 'viewer_loyalty'):
        app.state.viewer_loyalty = ViewerLoyalty(app.state.store.root)
    return app.state.viewer_loyalty


def _channels(app):
    bot = app.state.chatbot_live
    connected = {}
    for platform in PLATFORMS:
        channel_id = (bot.provider(platform).status().get('channel') or {}).get('id')
        if channel_id:
            connected[platform] = str(channel_id)
    return connected


@router.get('')
async def loyalty_status(request: Request):
    desktop_request(request)
    return await get_loyalty(request.app).snapshot(_channels(request.app))


@router.put('')
async def save_loyalty(settings: Settings, request: Request):
    desktop_request(request, changing=True)
    if settings.enabled:
        from .chatbot_tools import STATIC_COMMANDS

        tools = request.app.state.chatbot_tools.data['settings']
        bot = request.app.state.chatbot_live.settings
        if (settings.command in STATIC_COMMANDS or '!' + settings.command == bot.command.casefold()
                or any(command['name'] == settings.command for command in tools['commands'])):
            raise HTTPException(409, 'This name is already used by a chat command. Choose a different loyalty command.')
    loyalty = get_loyalty(request.app)
    await loyalty.save(settings)
    return await loyalty.snapshot(_channels(request.app))


@router.post('/redemptions/{identifier}')
async def resolve_reward(identifier: str, payload: ResolveReward, request: Request):
    desktop_request(request, changing=True)
    if not re.fullmatch(r'[0-9a-f]{32}', identifier):
        raise HTTPException(404, 'This loyalty request could not be found.')
    loyalty = get_loyalty(request.app)
    await loyalty.resolve(identifier, payload.decision)
    return await loyalty.snapshot(_channels(request.app))

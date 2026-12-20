"""Local, persistent scoring for Facecast viewer projectiles."""

from contextlib import closing, contextmanager
from datetime import datetime, timezone
import hashlib
from pathlib import Path
import secrets
import sqlite3
import threading
import time
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from .avatar_interactions import PROJECTILE_NAMES
from .launchpad_network import desktop
from .request_receipts import owned_thread
from .stream_intelligence import alert_identity, identity


router = APIRouter(prefix='/api/facecast/game', tags=['Facecast game'])
SCOREABLE_EFFECTS = frozenset(PROJECTILE_NAMES)
ATTEMPT_SECONDS = 120
RENDERER_SECONDS = 13
ScoreMode = Literal['frags', 'level']
ShotResult = Literal['hit', 'miss', 'blocked']
Identifier = Annotated[str, Field(pattern=r'^[a-zA-Z0-9_-]{1,80}$')]
RendererID = Annotated[str, Field(pattern=r'^[a-zA-Z0-9_-]{24,80}$')]
PlayerID = Annotated[str, Field(pattern=r'^[a-f0-9]{64}$')]
PageLimit = Annotated[int, Query(ge=1, le=100)]
PageOffset = Annotated[int, Query(ge=0, le=100_000)]
UserFilter = Annotated[str | None, Query(min_length=1, max_length=80, description='Exact current display name, case-insensitive.')]
PlatformFilter = Annotated[str | None, Query(min_length=1, max_length=40, pattern=r'^[a-zA-Z0-9_-]+$',
                                             description='Exact provider ID, such as twitch, case-insensitive.')]


class GameSettings(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    enabled: bool = False
    mode: ScoreMode = 'frags'


class Renderer(BaseModel):
    model_config = ConfigDict(extra='forbid')
    renderer_id: RendererID


class RendererClaim(BaseModel):
    primary: bool


class ShotOutcome(Renderer):
    interaction_id: Identifier
    token: str = Field(pattern=r'^[a-f0-9]{48}$')
    result: ShotResult


class OutcomeReceipt(BaseModel):
    resolved: bool
    counted: bool


class PlayerScore(BaseModel):
    id: PlayerID
    user: str
    platform: str
    frags: int
    level: int
    hits_in_level: int
    hits_for_next_level: int
    rank: int


class Leaderboard(GameSettings):
    players: list[PlayerScore]
    total_players: int


class HitRecord(BaseModel):
    interaction_id: Identifier
    player_id: PlayerID
    user: str
    platform: str
    effect: str
    landed_at: str


class RecentHits(BaseModel):
    hits: list[HitRecord]


def level_progress(frags: int) -> tuple[int, int, int]:
    """Return the level, progress into it and the cost of the next level."""
    level, numerator, denominator = 1, 3, 1
    required = 3
    while frags >= required:
        frags -= required
        level += 1
        numerator *= 6
        denominator *= 5
        required = (numerator + denominator - 1) // denominator
    return level, frags, required


def _player(item, interaction):
    if interaction['source'] == 'channel_points' and item.get('source') == 'twitch':
        return identity('twitch', item.get('user'), item.get('_facecast_viewer_id'), accepted_providers=('twitch',))
    if interaction['source'] == 'donation':
        return alert_identity(item)
    return None


def _local(request: Request, response: Response, *, changing=False):
    if not desktop(request) or (changing and request.headers.get('x-mymio-launchpad') != '1'):
        raise HTTPException(403, 'Open the Facecast game in Mymio Live on this computer.')
    response.headers['Cache-Control'] = 'no-store'


def _score(row, rank) -> PlayerScore:
    level, progress, required = level_progress(row['frags'])
    return PlayerScore(id=row['id'], user=row['user'], platform=row['platform'], frags=row['frags'],
                       level=level, hits_in_level=progress, hits_for_next_level=required, rank=rank)


def _player_filter(user, platform):
    conditions, values = [], []
    if user is not None:
        conditions.append('p.user_key = ?')
        values.append(user.strip().casefold())
    if platform is not None:
        conditions.append('p.platform = ?')
        values.append(platform.casefold())
    return ' AND '.join(conditions), values


_SCHEMA = '''
CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    mode TEXT NOT NULL CHECK (mode IN ('frags', 'level'))
);
INSERT OR IGNORE INTO settings (id, enabled, mode) VALUES (1, 0, 'frags');
CREATE TABLE IF NOT EXISTS players (
    id TEXT PRIMARY KEY,
    user TEXT NOT NULL,
    user_key TEXT NOT NULL,
    platform TEXT NOT NULL,
    frags INTEGER NOT NULL CHECK (frags > 0)
);
CREATE INDEX IF NOT EXISTS players_rank ON players (frags DESC, user_key, platform, id);
CREATE TABLE IF NOT EXISTS attempts (
    interaction_id TEXT PRIMARY KEY,
    player_id TEXT NOT NULL,
    user TEXT NOT NULL,
    platform TEXT NOT NULL,
    effect TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    expires REAL NOT NULL,
    result TEXT CHECK (result IN ('hit', 'miss', 'blocked')),
    resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS attempts_recent_hits ON attempts (resolved_at DESC, interaction_id)
    WHERE result = 'hit';
CREATE INDEX IF NOT EXISTS attempts_expired ON attempts (expires) WHERE result IS NULL;
'''


class FacecastGame:
    def __init__(self, path: Path):
        self.path = path
        self._initialize = threading.Lock()
        self._initialized = False
        self._renderer_lock = threading.Lock()
        self._renderer = None
        self._renderer_until = 0.0

    @contextmanager
    def _database(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path, timeout=1)) as database:
            database.row_factory = sqlite3.Row
            with self._initialize:
                if not self._initialized:
                    database.execute('PRAGMA journal_mode=WAL')
                    database.executescript(_SCHEMA)
                    self._initialized = True
            with database:
                yield database

    @staticmethod
    def _settings(database):
        row = database.execute('SELECT enabled, mode FROM settings WHERE id=1').fetchone()
        return GameSettings(enabled=bool(row['enabled']), mode=row['mode'])

    def settings(self):
        with self._database() as database:
            return self._settings(database)

    def save_settings(self, value: GameSettings):
        with self._renderer_lock, self._database() as database:
            database.execute('BEGIN IMMEDIATE')
            changed = value != self._settings(database)
            if changed:
                database.execute('UPDATE settings SET enabled=?, mode=? WHERE id=1', (int(value.enabled), value.mode))
                if not value.enabled:
                    database.execute('DELETE FROM attempts WHERE result IS NULL')
                    self._renderer = None
            return changed

    def claim_renderer(self, renderer_id: str):
        with self._renderer_lock:
            if not self.settings().enabled:
                return False
            current_time = time.monotonic()
            if self._renderer not in (None, renderer_id) and current_time < self._renderer_until:
                return False
            self._renderer = renderer_id
            self._renderer_until = current_time + RENDERER_SECONDS
            return True

    def release_renderer(self, renderer_id: str):
        with self._renderer_lock:
            if self._renderer == renderer_id:
                self._renderer = None

    def register(self, interaction, item):
        effect, interaction_id = interaction.get('effect'), interaction.get('id')
        if (effect not in SCOREABLE_EFFECTS or item.get('is_test') is not False or interaction_id != item.get('id')
                or not isinstance(interaction_id, str) or interaction.get('source') not in ('donation', 'channel_points')):
            return None
        viewer = _player(item, interaction)
        if viewer is None:
            return None
        with self._database() as database:
            if not self._settings(database).enabled:
                return None
            database.execute('BEGIN IMMEDIATE')
            if not self._settings(database).enabled:
                return None
            clock = time.time()
            expires = clock + ATTEMPT_SECONDS
            token = secrets.token_hex(24)
            database.execute('DELETE FROM attempts WHERE result IS NULL AND expires<?', (clock,))
            created = database.execute('''INSERT OR IGNORE INTO attempts
                (interaction_id, player_id, user, platform, effect, token_hash, expires) VALUES (?,?,?,?,?,?,?)''',
                (interaction_id, viewer['key'], viewer['display_name'], viewer['provider'], effect,
                 hashlib.sha256(token.encode()).hexdigest(), expires)).rowcount
            if created:
                return {'token': token, 'expires_at': datetime.fromtimestamp(expires, timezone.utc).isoformat()}
        return None

    def resolve(self, shot: ShotOutcome) -> tuple[OutcomeReceipt, bool]:
        with self._renderer_lock, self._database() as database:
            if shot.renderer_id != self._renderer or time.monotonic() >= self._renderer_until:
                raise HTTPException(409, 'Only the active Facecast scoring source can record this shot.')
            database.execute('BEGIN IMMEDIATE')
            attempt = database.execute('SELECT * FROM attempts WHERE interaction_id=?', (shot.interaction_id,)).fetchone()
            digest = hashlib.sha256(shot.token.encode()).hexdigest()
            if attempt is None or not secrets.compare_digest(digest, attempt['token_hash']):
                raise HTTPException(404, 'This Facecast shot was not issued for scoring.')
            if attempt['result'] is not None:
                return OutcomeReceipt(resolved=True, counted=attempt['result'] == 'hit'), False
            if time.time() > attempt['expires'] or not self._settings(database).enabled:
                raise HTTPException(409, 'This Facecast shot is no longer eligible for scoring.')
            database.execute('UPDATE attempts SET result=?, resolved_at=? WHERE interaction_id=?',
                             (shot.result, datetime.now(timezone.utc).isoformat(), shot.interaction_id))
            landed = shot.result == 'hit'
            if landed:
                database.execute('''INSERT INTO players (id, user, user_key, platform, frags) VALUES (?,?,?,?,1)
                    ON CONFLICT(id) DO UPDATE SET frags=players.frags+1, user=excluded.user, user_key=excluded.user_key''',
                    (attempt['player_id'], attempt['user'], attempt['user'].casefold(), attempt['platform']))
            return OutcomeReceipt(resolved=True, counted=landed), landed

    def leaderboard(self, limit, offset, user=None, platform=None):
        filters, values = _player_filter(user, platform)
        where = f' WHERE {filters}' if filters else ''
        with self._database() as database:
            database.execute('BEGIN')
            value = self._settings(database)
            total = database.execute(f'SELECT count(*) FROM players p{where}', values).fetchone()[0]
            if filters:
                rows = database.execute(f'''WITH ranked AS (
                    SELECT *, ROW_NUMBER() OVER (ORDER BY frags DESC, user_key, platform, id) AS rank FROM players
                ) SELECT * FROM ranked p{where} ORDER BY rank LIMIT ? OFFSET ?''', (*values, limit, offset)).fetchall()
                scores = [_score(row, row['rank']) for row in rows]
            else:
                rows = database.execute('SELECT * FROM players ORDER BY frags DESC, user_key, platform, id LIMIT ? OFFSET ?',
                                        (limit, offset)).fetchall()
                scores = [_score(row, rank) for rank, row in enumerate(rows, offset + 1)]
        return Leaderboard(**value.model_dump(), players=scores, total_players=total)

    def player(self, player_id):
        with self._database() as database:
            database.execute('BEGIN')
            row = database.execute('SELECT * FROM players WHERE id=?', (player_id,)).fetchone()
            if row is None:
                raise HTTPException(404, 'This Facecast player has no recorded hits.')
            rank = database.execute('''SELECT 1 + count(*) FROM players
                WHERE frags>? OR (frags=? AND (user_key, platform, id)<(?,?,?))''',
                (row['frags'], row['frags'], row['user_key'], row['platform'], row['id'])).fetchone()[0]
        return _score(row, rank)

    def hits(self, limit, offset, user=None, platform=None):
        filters, values = _player_filter(user, platform)
        join = ' JOIN players p ON p.id=a.player_id' if filters else ''
        where = f' AND {filters}' if filters else ''
        with self._database() as database:
            rows = database.execute(f'''SELECT a.interaction_id, a.player_id, a.user, a.platform, a.effect, a.resolved_at AS landed_at
                FROM attempts a{join} WHERE a.result='hit'{where} ORDER BY a.resolved_at DESC, a.interaction_id LIMIT ? OFFSET ?''',
                (*values, limit, offset)).fetchall()
        return RecentHits(hits=[HitRecord(**dict(row)) for row in rows])

    def hit(self, identifier):
        with self._database() as database:
            row = database.execute("SELECT user, platform, effect FROM attempts WHERE interaction_id=? AND result='hit'",
                                   (identifier,)).fetchone()
        return dict(row) if row else None


async def _run(function, *arguments):
    try:
        return await owned_thread(function, *arguments)
    except (OSError, sqlite3.Error) as error:
        raise HTTPException(503, 'Facecast scores are temporarily unavailable. Check workspace storage and try again.') from error


@router.get('/settings', response_model=GameSettings)
async def get_settings(request: Request, response: Response):
    _local(request, response)
    return await _run(request.app.state.facecast_game.settings)


@router.put('/settings', response_model=GameSettings)
async def put_settings(value: GameSettings, request: Request, response: Response):
    _local(request, response, changing=True)
    if await _run(request.app.state.facecast_game.save_settings, value):
        await request.app.state.events.publish({'type': 'facecast_game_changed'})
    return value


@router.post('/renderer', response_model=RendererClaim)
async def claim_renderer(value: Renderer, request: Request, response: Response):
    _local(request, response, changing=True)
    return RendererClaim(primary=await _run(request.app.state.facecast_game.claim_renderer, value.renderer_id))


@router.delete('/renderer', status_code=204)
async def release_renderer(value: Renderer, request: Request):
    response = Response(status_code=204)
    _local(request, response, changing=True)
    await _run(request.app.state.facecast_game.release_renderer, value.renderer_id)
    return response


@router.post('/outcome', response_model=OutcomeReceipt)
async def record_outcome(shot: ShotOutcome, request: Request, response: Response):
    _local(request, response, changing=True)
    receipt, added = await _run(request.app.state.facecast_game.resolve, shot)
    if added:
        await request.app.state.events.publish({'type': 'facecast_game_changed'})
        runner = getattr(request.app.state, 'live_interactions', None)
        if runner is not None and runner.wants('impact'):
            try:
                hit = await _run(request.app.state.facecast_game.hit, shot.interaction_id)
            except HTTPException:
                hit = None  # The score was committed, so a reaction may be skipped safely.
            if hit:
                runner.offer('impact', key='facecast:'+shot.interaction_id, actor=hit['user'], platform=hit['platform'], target=hit['effect'])
    return receipt


@router.get('/leaderboard', response_model=Leaderboard)
async def get_leaderboard(request: Request, response: Response, limit: PageLimit = 20, offset: PageOffset = 0,
                          user: UserFilter = None, platform: PlatformFilter = None):
    _local(request, response)
    return await _run(request.app.state.facecast_game.leaderboard, limit, offset, user, platform)


@router.get('/players/{player_id}', response_model=PlayerScore)
async def get_player(player_id: PlayerID, request: Request, response: Response):
    _local(request, response)
    return await _run(request.app.state.facecast_game.player, player_id)


@router.get('/hits', response_model=RecentHits)
async def get_hits(request: Request, response: Response, limit: PageLimit = 20, offset: PageOffset = 0,
                   user: UserFilter = None, platform: PlatformFilter = None):
    _local(request, response)
    return await _run(request.app.state.facecast_game.hits, limit, offset, user, platform)


@router.get('/schema')
async def get_schema(request: Request, response: Response):
    _local(request, response)
    return {'version': 1, 'modes': ['frags', 'level'], 'scoreable_effects': sorted(SCOREABLE_EFFECTS),
            'level': {'starting_level': 1, 'hits_for_level_2': 3, 'increase_per_level_percent': 20,
                      'rounding': 'ceiling', 'progress': 'incremental'},
            'read_routes': ['leaderboard', 'players/{player_id}', 'hits', 'settings'],
            'query': {'routes': ['leaderboard', 'hits'], 'limit': {'default': 20, 'minimum': 1, 'maximum': 100},
                      'offset': {'default': 0, 'minimum': 0, 'maximum': 100_000},
                      'user': {'match': 'exact', 'field': 'current_display_name', 'case_sensitive': False},
                      'platform': {'match': 'exact', 'field': 'provider_id', 'case_sensitive': False},
                      'rank': 'global'}}

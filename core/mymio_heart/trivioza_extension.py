"""Host integration for the official Trivioza package."""

import asyncio
from contextlib import suppress
import importlib.util
import json
import logging
import os
import re
import sqlite3
import sys
import time
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from .launchpad_network import desktop


router = APIRouter(tags=['Trivioza'])
logger = logging.getLogger(__name__)
OVERLAY_ASSETS = frozenset({'stage.css', 'stage.js', 'products.js', 'overlay.js', 'client.js', 'sound.js', 'flags.svg'})
OVERLAY_PATHS = frozenset({'/trivioza', '/trivioza/', '/trivioza/state'}) | {
    f'/trivioza/{asset}' for asset in OVERLAY_ASSETS
}


def overlay_origin():
    value = os.getenv('MYMIO_TRIVIOZA_OVERLAY_ORIGIN', '').strip()
    if not value:
        return None
    try:
        url = urlsplit(value)
        port = url.port
        if (url.scheme == 'https' and url.hostname and
                re.fullmatch(r'[a-z0-9]+(?:[.-][a-z0-9]+)*', url.hostname) and
                url.username is None and url.password is None and
                url.path in ('', '/') and not url.query and not url.fragment and port != 0):
            return f'https://{url.hostname}' + (f':{port}' if port and port != 443 else '')
    except ValueError:
        pass
    logger.warning('MYMIO_TRIVIOZA_OVERLAY_ORIGIN must be a bare HTTPS origin.')
    return None


def accepts_overlay_origin(connection):
    """The optional public origin can see the broadcast only."""
    origin = getattr(connection.app.state, 'trivioza_overlay_origin', None)
    if not origin or connection.headers.getlist('origin') != [origin]:
        return False
    path = connection.scope['path']
    if connection.scope['type'] == 'websocket':
        return path == '/trivioza/ws'
    return path in OVERLAY_PATHS and connection.scope.get('method') in ('GET', 'HEAD')


class TriviozaExtension:
    def __init__(self, application):
        self.app = application
        self.site = None
        self.game = None
        self.module = None
        self.references = {}
        self.worker = None
        self.lock = asyncio.Lock()
        self.market_lock = asyncio.Lock()
        self.inbox = asyncio.Queue(maxsize=256)
        self.listeners = set()
        self.last_revision = -1
        self.phase = 'idle'

    @property
    def installed_site(self):
        return self.app.state.extensions.site('trivioza')

    @property
    def restart_required(self):
        return self.site is not None and self.site != self.installed_site

    @property
    def wants_chat(self):
        return self.game is not None

    def offer_chat(self, event):
        if (self.game is None or self.phase != 'open' or not event.get('user_id') or not event.get('text') or
                event.get('is_own') or event.get('is_bot')):
            return
        user = str(event['user_id'])[:80]
        display = str(event.get('user') or event.get('login') or 'Viewer')[:80]
        text = str(event['text'])[:500]
        with suppress(asyncio.QueueFull):
            self.inbox.put_nowait((user, display, text, int(time.time() * 1000)))

    def _load(self, site):
        # Only the official, checksum-verified Trivioza package has a registered
        # Python entry point. Its backend and seed are outside the static mount.
        package = site.parent.resolve()
        source = (package / 'backend/trivioza_runtime.py').resolve(strict=True)
        seed = (package / 'data/seed.json.gz').resolve(strict=True)
        reference_file = (package / 'data/tv-references.json').resolve(strict=True)
        if not all(path.is_relative_to(package) for path in (source, seed, reference_file)):
            raise ValueError('Trivioza package paths leave the installed extension.')
        references = json.loads(reference_file.read_text(encoding='utf-8'))
        name = f'_mymio_trivioza_{uuid4().hex}'
        spec = importlib.util.spec_from_file_location(name, source)
        module = importlib.util.module_from_spec(spec)
        sys.modules[name] = module
        try:
            spec.loader.exec_module(module)
            database = self.app.state.store.root / 'trivioza' / 'trivioza.db'
            database.parent.mkdir(parents=True, exist_ok=True)
            game = module.Game(database, seed)
        except BaseException:
            sys.modules.pop(name, None)
            raise
        return name, game, references

    def _refresh_market(self):
        package = self.site.parent.resolve()
        source = (package / 'backend/market.py').resolve(strict=True)
        if not source.is_relative_to(package):
            raise ValueError('Trivioza package paths leave the installed extension.')
        spec = importlib.util.spec_from_file_location(f'{self.module}_market', source)
        market = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(market)
        database = self.app.state.store.root / 'trivioza' / 'trivioza.db'
        return market.refresh(self.game, database)

    async def refresh_market(self):
        if self.market_lock.locked():
            raise HTTPException(409, 'A price catalog refresh is already running.')
        async with self.market_lock:
            try:
                return await asyncio.to_thread(self._refresh_market)
            except (OSError, ValueError, RuntimeError, sqlite3.Error):
                logger.warning('Trivioza price refresh failed.', exc_info=True)
                raise HTTPException(503, 'The price catalog could not refresh. The offline catalog is still ready.') from None

    async def ensure_game(self, *, subscribe=True):
        if self.game is None:
            async with self.lock:
                if self.game is None:
                    site = self.installed_site
                    if site is None:
                        raise HTTPException(404, 'Install Trivioza from Mymio Live → Settings → Extensions.')
                    try:
                        self.module, self.game, self.references = await asyncio.to_thread(self._load, site)
                    except Exception:
                        logger.exception('Trivioza could not start.')
                        raise HTTPException(503, 'Trivioza could not open. Try reinstalling it in Extensions.') from None
                    self.site = site
                    self.worker = asyncio.create_task(self._run(), name='mymio-trivioza')
                    if subscribe:
                        await self.app.state.chatbot_live.refresh_listeners()
        return self.game

    async def initialize(self):
        if self.installed_site is not None:
            try:
                # The shared Twitch listener is started immediately afterward.
                await self.ensure_game(subscribe=False)
            except HTTPException:
                pass  # The other Mymio applications can still launch.

    def _batch_tick(self, batch):
        changed = False
        for entry in batch:
            changed = self.game.accept_chat(*entry) or changed
        changed = self.game.tick() or changed
        return self.game.snapshot() if changed else None

    async def _run(self):
        while True:
            batch = []
            try:
                batch.append(await asyncio.wait_for(self.inbox.get(), timeout=.15))
                while len(batch) < 64:
                    batch.append(self.inbox.get_nowait())
            except (TimeoutError, asyncio.QueueEmpty):
                pass
            if not batch and self.phase == 'idle':
                continue
            try:
                snapshot = await asyncio.to_thread(self._batch_tick, batch)
            except Exception:
                logger.exception('Trivioza could not advance the current round.')
                await asyncio.sleep(1)
                continue
            if snapshot is not None:
                self.publish(snapshot)

    def publish(self, snapshot):
        revision = snapshot.get('revision', self.last_revision)
        if revision < self.last_revision:
            return
        self.last_revision = revision
        self.phase = snapshot['phase']
        for listener in tuple(self.listeners):
            if listener.full():
                listener.get_nowait()
            listener.put_nowait(snapshot)

    async def close(self):
        if self.worker is not None:
            self.worker.cancel()
            await asyncio.gather(self.worker, return_exceptions=True)
        if self.game is not None:
            await asyncio.to_thread(self.game.close)
            sys.modules.pop(self.module, None)


def _trivioza(request, *, changing=False):
    origins = request.headers.getlist('origin')
    if (origins and (len(origins) != 1 or (
            origins[0] not in request.app.state.allowed_origins and not accepts_overlay_origin(request)
            )) or
            changing and (not desktop(request) or request.headers.get('x-mymio-launchpad') != '1')):
        raise HTTPException(403, 'Open the Trivioza controls in Mymio Live on this computer.')
    return request.app.state.trivioza


class Command(BaseModel):
    model_config = ConfigDict(extra='forbid')
    action: str = Field(max_length=32)
    payload: dict[str, Any] | None = None


class Simulation(BaseModel):
    model_config = ConfigDict(extra='forbid')
    user: str = Field(min_length=1, max_length=80)
    text: str = Field(min_length=1, max_length=500)


@router.get('/api/trivioza/catalog')
async def catalog(request: Request):
    extension = _trivioza(request)
    game = await extension.ensure_game()
    info = await asyncio.to_thread(game.catalog)
    status = request.app.state.chatbot_live.provider('twitch').status()
    channel = status.get('channel') or {}
    return {
        **info, 'tv_references': extension.references, 'references': extension.references,
        'obs_origin': request.app.state.trivioza_overlay_origin,
        'twitch': {
            'connected': bool((status.get('capabilities') or {}).get('chat_read') and channel),
            'channel': channel.get('login') or channel.get('display_name'),
        },
    }


@router.get('/api/trivioza/state')
@router.get('/trivioza/state', include_in_schema=False)
async def state(request: Request):
    game = await _trivioza(request).ensure_game()
    return JSONResponse(await asyncio.to_thread(game.snapshot), headers={'Cache-Control': 'no-store'})


@router.post('/api/trivioza/control')
async def control(command: Command, request: Request):
    extension = _trivioza(request, changing=True)
    game = await extension.ensure_game()
    try:
        snapshot = await asyncio.to_thread(game.command, command.action, command.payload)
    except ValueError as error:
        raise HTTPException(422, str(error)) from None
    except RuntimeError as error:
        raise HTTPException(409, str(error)) from None
    extension.publish(snapshot)
    return snapshot


@router.post('/api/trivioza/simulate')
async def simulate(simulation: Simulation, request: Request):
    extension = _trivioza(request, changing=True)
    game = await extension.ensure_game()
    user = simulation.user.strip()
    if not user:
        raise HTTPException(422, 'Enter a test viewer name.')
    accepted = await asyncio.to_thread(game.accept_chat, f'test:{user.casefold()}', user, simulation.text)
    snapshot = await asyncio.to_thread(game.snapshot)
    if accepted:
        extension.publish(snapshot)
    return {'accepted': accepted, 'state': snapshot}


@router.post('/api/trivioza/prices/refresh')
async def refresh_prices(request: Request):
    extension = _trivioza(request, changing=True)
    await extension.ensure_game()
    return await extension.refresh_market()


@router.websocket('/ws/trivioza')
@router.websocket('/trivioza/ws')
async def stream(websocket: WebSocket):
    try:
        extension = _trivioza(websocket)
        game = await extension.ensure_game()
    except HTTPException:
        await websocket.close(code=1008)
        return
    listener = asyncio.Queue(maxsize=1)
    extension.listeners.add(listener)
    tasks = []

    async def send():
        current = await asyncio.to_thread(game.snapshot)
        await websocket.send_json(current)
        while True:
            candidate = await listener.get()
            if candidate.get('revision', 0) >= current.get('revision', 0):
                await websocket.send_json(candidate)
                current = candidate

    async def watch():
        while (await websocket.receive())['type'] != 'websocket.disconnect':
            pass

    try:
        await websocket.accept()
        tasks = [asyncio.create_task(send()), asyncio.create_task(watch())]
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    except (WebSocketDisconnect, OSError, RuntimeError):
        pass
    finally:
        extension.listeners.discard(listener)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def _overlay_file(request, filename):
    extension = _trivioza(request)
    site = extension.site or extension.installed_site
    if site is None:
        raise HTTPException(404, 'Install Trivioza from Mymio Live → Settings → Extensions.')
    path = site / filename
    if not path.is_file():
        raise HTTPException(404, 'This Trivioza broadcast file is unavailable.')
    return FileResponse(path, headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})


@router.api_route('/trivioza', methods=['GET', 'HEAD'], include_in_schema=False)
@router.api_route('/trivioza/', methods=['GET', 'HEAD'], include_in_schema=False)
async def overlay(request: Request):
    return _overlay_file(request, 'overlay/index.html')


@router.api_route('/trivioza/{asset}', methods=['GET', 'HEAD'], include_in_schema=False)
async def overlay_asset(asset: str, request: Request):
    if asset not in OVERLAY_ASSETS:
        raise HTTPException(404, 'This Trivioza broadcast file is unavailable.')
    return _overlay_file(request, asset)

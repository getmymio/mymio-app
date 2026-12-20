"""Read-only local OBS WebSocket v5 connection and independent alert scene gate.

Protocol: https://github.com/obsproject/obs-websocket/blob/master/docs/generated/protocol.md
Passwords exist only in the explicit connection task, never in Store or logs.
"""
from __future__ import annotations

import asyncio
import base64
from copy import deepcopy
import hashlib
import ipaddress
import inspect
import json
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field, SecretStr, field_validator, model_validator

from .stream_intelligence import Strict, commit

router = APIRouter(prefix='/api/obs', tags=['OBS scene awareness'])


class Connect(Strict):
    host: str = '127.0.0.1'
    port: int = Field(default=4455, ge=1, le=65535)
    password: SecretStr = Field(default=SecretStr(''), max_length=1024, repr=False)

    @field_validator('host')
    @classmethod
    def loopback_only(cls, value):
        if value == 'localhost':
            return '127.0.0.1'
        try:
            if ipaddress.ip_address(value).is_loopback:
                return value
        except ValueError:
            pass
        raise ValueError('Use localhost or a loopback IP address for OBS on this computer.')


class SceneRule(Strict):
    scene_name: str = Field(min_length=1, max_length=256)
    pause: bool = False
    appearance_id: str | None = Field(default=None, pattern=r'^[a-zA-Z0-9_-]{1,64}$')

    @field_validator('scene_name')
    @classmethod
    def present(cls, value):
        if not value.strip():
            raise ValueError('Choose a named OBS scene.')
        return value


class SceneSettings(Strict):
    enabled: bool = False
    disconnected_behavior: Literal['continue', 'pause'] = 'continue'
    rules: list[SceneRule] = Field(default_factory=list, max_length=100)

    @model_validator(mode='after')
    def unique(self):
        if len({rule.scene_name for rule in self.rules}) != len(self.rules):
            raise ValueError('Keep one rule per scene.')
        return self


class SaveSettings(SceneSettings):
    expected_revision: int | None = Field(default=None, ge=0)


class AuthenticationFailed(Exception):
    pass


class OBSRequestRejected(HTTPException):
    """OBS explicitly rejected a request, as distinct from a lost acknowledgement."""

    def __init__(self, status_code, detail, headers=None, *, obs_code=None):
        super().__init__(status_code, detail, headers)
        self.obs_code = obs_code


def authentication(password, salt, challenge):
    secret = base64.b64encode(hashlib.sha256((password + salt).encode()).digest()).decode()
    return base64.b64encode(hashlib.sha256((secret + challenge).encode()).digest()).decode()


class OBSConnection:
    # General, Config (scene collections), and Scenes.
    event_subscriptions = 7

    def __init__(self, store, events, wake):
        self.store, self.events, self.wake = store, events, wake
        self.task = None
        self.socket = None
        self.status = 'disconnected'
        self.message = 'Connect to OBS to use scene rules.'
        self.scene = None
        self.scenes = []
        self.host, self.port = '127.0.0.1', 4455
        self.pending = {}
        self.scene_revision = 0
        self.scene_list_dirty = False
        self.collection_changing = False
        self.refreshing_collection = False
        self.commands = asyncio.Lock()
        self._last_policy = None

    @property
    def settings(self):
        return SceneSettings.model_validate(self.store.data.get('obs_scene_settings', {}))

    def policy(self):
        settings = self.settings
        rule = next((rule for rule in settings.rules if rule.scene_name == self.scene), None) if self.status == 'connected' and settings.enabled else None
        paused = settings.enabled and (self.refreshing_collection or (self.status != 'connected' and settings.disconnected_behavior == 'pause') or bool(rule and rule.pause))
        appearance = None
        if rule and rule.appearance_id:
            preset = next((row for row in self.store.data.get('live_settings', {}).get('appearances', []) if row['id'] == rule.appearance_id), None)
            appearance = deepcopy(preset['appearance']) if preset else None
        message = None
        if paused:
            if self.refreshing_collection:
                message = 'Alerts are waiting for OBS to finish switching scene collections.'
            elif self.status == 'connected':
                message = 'Alerts are waiting for this OBS scene to change.'
            else:
                message = 'Alerts are waiting for OBS. Connect OBS or change the disconnected behavior.'
        return {'enabled': settings.enabled, 'connected': self.status == 'connected', 'scene': self.scene,
                'paused': bool(paused), 'appearance': appearance, 'appearance_id': rule.appearance_id if appearance else None,
                'message': message}

    def snapshot(self):
        return {'status': self.status, 'message': self.message, 'scene': self.scene, 'scenes': list(self.scenes),
                'host': self.host, 'port': self.port, 'settings': self.settings.model_dump(),
                'revision': self.store.data.get('obs_scene_revision', 0), 'policy': self.policy()}

    async def changed(self):
        policy = self.policy()
        self.wake()
        if policy != self._last_policy:
            self._last_policy = deepcopy(policy)
            await self.events.publish({'type': 'scene_policy', **policy})
            from .observability import observe
            observe(self.store, category='stream', event='obs_scene_policy', message='OBS alert scene policy updated.',
                    details={'connected': policy['connected'], 'paused': policy['paused'], 'style_override': bool(policy['appearance'])})

    async def connect(self, payload):
        async with self.commands:
            await self._stop()
            self.host, self.port = payload.host, payload.port
            self.status, self.message = 'connecting', 'Connecting to local OBS…'
            self.task = asyncio.create_task(self._run(payload))
            await self.changed()
        return self.snapshot()

    async def _stop(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
            self.task = None
        self.status, self.message = 'disconnected', 'OBS disconnected. Reconnect when ready.'
        self.scene, self.scenes = None, []
        await self.changed()

    async def close(self):
        async with self.commands:
            await self._stop()

    async def _run(self, payload):
        from websockets.asyncio.client import connect
        from websockets.exceptions import ConnectionClosed
        delay = 1
        endpoint = f'ws://[{payload.host}]:{payload.port}' if ':' in payload.host else f'ws://{payload.host}:{payload.port}'
        # v15 added automatic proxy support; local OBS must bypass it. v14
        # doesn't accept this keyword and never discovers a proxy itself.
        connection_options = {'proxy': None} if 'proxy' in inspect.signature(connect).parameters else {}
        while True:
            try:
                async with connect(endpoint, open_timeout=5, close_timeout=2, max_size=1024 * 1024, **connection_options) as socket:
                    self.socket = socket
                    hello = json.loads(await asyncio.wait_for(socket.recv(), 10))
                    if hello.get('op') != 0:
                        raise ValueError('Expected OBS Hello')
                    identify = {'rpcVersion': 1, 'eventSubscriptions': self.event_subscriptions}
                    auth = hello.get('d', {}).get('authentication')
                    if auth:
                        identify['authentication'] = authentication(payload.password.get_secret_value(), auth['salt'], auth['challenge'])
                    await socket.send(json.dumps({'op': 1, 'd': identify}))
                    response = json.loads(await asyncio.wait_for(socket.recv(), 10))
                    if response.get('op') != 2:
                        raise ValueError('Expected OBS Identified')
                    self.status, self.message = 'connecting', 'Reading the current OBS program scene…'
                    self.scene_revision = 0
                    await self._request_scene_list()
                    # Initial readiness is bounded; an unresponsive server cannot
                    # leave an apparently connected but unknown scene indefinitely.
                    initial = True
                    async for raw in self._frames(socket):
                        frame = json.loads(raw)
                        await self._frame(frame)
                        if self.status == 'connected':
                            initial = False
                            delay = 1
                        if initial and not self.pending and not self.collection_changing:
                            raise ValueError('OBS scene list unavailable')
            except asyncio.CancelledError:
                raise
            except AuthenticationFailed:
                self.status, self.message = 'error', 'OBS rejected the password. Check Tools → WebSocket Server Settings, then reconnect.'
                self.scene, self.scenes = None, []
                await self.changed()
                return
            except Exception as error:
                self.refreshing_collection = False
                if isinstance(error, ConnectionClosed) and error.rcvd and error.rcvd.code == 4009:
                    self.status, self.message = 'error', 'OBS rejected the password. Check Tools → WebSocket Server Settings, then reconnect.'
                    self.scene, self.scenes = None, []
                    await self.changed()
                    return
                self.status, self.message = 'reconnecting', 'OBS is unavailable. Mymio will reconnect; check OBS and its WebSocket server.'
                self.scene, self.scenes = None, []
                await self.changed()
            finally:
                self.socket = None
                self.pending.clear()
                self.scene_list_dirty = False
                self.collection_changing = False
                self.refreshing_collection = False
            await asyncio.sleep(delay)
            delay = min(15, delay * 2)

    async def _frames(self, socket):
        while True:
            # OBS transport ping/pong keeps an idle connection alive. While it
            # changes scene collection, wait for the Config event before reading.
            deadline = min((value[1] for value in self.pending.values()), default=None)
            if deadline is None:
                yield await socket.recv()
            else:
                timeout = deadline - asyncio.get_running_loop().time()
                if timeout <= 0:
                    raise TimeoutError('OBS scene list did not respond')
                yield await asyncio.wait_for(socket.recv(), timeout)

    async def _request_scene_list(self):
        if self.collection_changing or self.socket is None:
            return
        if self.pending:
            self.scene_list_dirty = True
            return
        identifier = uuid4().hex
        self.pending[identifier] = (self.scene_revision, asyncio.get_running_loop().time() + 10)
        await self.socket.send(json.dumps({'op': 6, 'd': {'requestType': 'GetSceneList', 'requestId': identifier}}))

    async def _frame(self, frame):
        if not isinstance(frame, dict) or not isinstance(frame.get('d'), dict):
            raise ValueError('Invalid OBS message')
        data = frame['d']
        if frame.get('op') == 7:
            requested = self.pending.pop(data.get('requestId'), None)
            if requested is None:
                return
            if self.scene_list_dirty:
                # One follow-up catches every scene change that overtook the
                # query, without exposing an obsolete list to the queue or UI.
                self.scene_list_dirty = False
                await self._request_scene_list()
                return
            if not data.get('requestStatus', {}).get('result'):
                raise ValueError('OBS could not list scenes')
            response = data.get('responseData', {})
            self.scenes = [row['sceneName'] for row in response.get('scenes', [])[:200] if isinstance(row, dict) and isinstance(row.get('sceneName'), str)]
            scene = response.get('currentProgramSceneName')
            if not isinstance(scene, str):
                raise ValueError('OBS program scene missing')
            # A program-scene event can overtake the response to our list read.
            # Do not overwrite that newer scene with a stale response snapshot.
            if requested[0] == self.scene_revision:
                self.scene = scene
            self.refreshing_collection = False
            self.status, self.message = 'connected', 'Connected. Scene rules watch the program scene; preview changes do not affect alerts.'
            await self.changed()
        elif frame.get('op') == 5:
            kind, value = data.get('eventType'), data.get('eventData', {})
            if kind == 'CurrentSceneCollectionChanging':
                self.collection_changing = self.refreshing_collection = True
                self.pending.clear()
                self.scene_list_dirty = False
                self.scene, self.scenes = None, []
                self.status, self.message = 'connecting', 'OBS is switching scene collections. Controls will return when it finishes.'
                await self.changed()
            elif kind == 'CurrentSceneCollectionChanged':
                self.collection_changing = False
                self.refreshing_collection = True
                self.pending.clear()
                self.scene_list_dirty = False
                self.scene, self.scenes = None, []
                self.status, self.message = 'connecting', 'Reading scenes from the new OBS collection.'
                await self.changed()
                await self._request_scene_list()
            elif self.collection_changing:
                return
            elif kind == 'CurrentProgramSceneChanged' and isinstance(value.get('sceneName'), str):
                self.scene_revision += 1
                self.scene = value['sceneName']
                await self.changed()
            elif kind in ('SceneListChanged', 'SceneNameChanged', 'SceneCreated', 'SceneRemoved'):
                await self._request_scene_list()


def manager(request):
    return request.app.state.obs


@router.get('/status')
async def status(request: Request):
    return manager(request).snapshot()


@router.post('/connect')
async def connect_obs(payload: Connect, request: Request):
    try:
        import websockets.asyncio.client  # noqa: F401
    except ImportError:
        raise HTTPException(503, 'OBS connection support is missing. Run Mymio setup to repair dependencies.')
    return await manager(request).connect(payload)


@router.post('/disconnect')
async def disconnect_obs(request: Request):
    await manager(request).close()
    return manager(request).snapshot()


@router.put('/settings')
async def settings(payload: SaveSettings, request: Request):
    obs = manager(request)
    with obs.store.lock:
        revision = obs.store.data.get('obs_scene_revision', 0)
        if payload.expected_revision is not None and payload.expected_revision != revision:
            raise HTTPException(409, 'Scene rules changed elsewhere. Reload before saving; your draft is kept.')
        ids = {row['id'] for row in obs.store.data.get('live_settings', {}).get('appearances', [])}
        if any(rule.appearance_id and rule.appearance_id not in ids for rule in payload.rules):
            raise HTTPException(422, 'One overlay style no longer exists. Choose a saved style or use donation amount rules.')
        commit(obs.store, obs_scene_settings=payload.model_dump(exclude={'expected_revision'}), obs_scene_revision=revision + 1)
    await obs.changed()
    return obs.snapshot()

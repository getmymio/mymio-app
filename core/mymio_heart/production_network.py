"""Manage network picture sources, with source-level OBS fallback."""
from __future__ import annotations

import asyncio
from contextlib import suppress
from math import isfinite
from typing import Literal
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import Field

from .production_readiness import workstation
from .stream_intelligence import Strict, commit

router = APIRouter(prefix='/api/production/network-sources', tags=['Network video sources'])
KEY = 'production_network_sources'
URL_LIMIT = 2000
CHECK_INTERVAL = 2
FAILED = {'OBS_MEDIA_STATE_ERROR', 'OBS_MEDIA_STATE_ENDED', 'OBS_MEDIA_STATE_STOPPED'}


class Feed(Strict):
    name: str = Field(min_length=1, max_length=100)
    collection: str = Field(min_length=1, max_length=256)
    scene: str = Field(min_length=1, max_length=256)
    protocol: Literal['rtsp', 'rtmp', 'srt', 'ndi']
    address: str
    backup_id: int | None = Field(None, ge=0)


def settings(protocol, address):
    if not 0 < len(address) <= URL_LIMIT or any(ord(char) < 32 for char in address):
        raise HTTPException(422, 'Enter a valid network address or an NDI source name.')
    if protocol == 'ndi':
        return 'ndi_source', {'ndi_source_name': address}
    schemes = {'rtsp': {'rtsp', 'rtsps'}, 'rtmp': {'rtmp', 'rtmps'}, 'srt': {'srt'}}
    try:
        url = urlsplit(address)
        port = url.port
    except ValueError:
        raise HTTPException(422, 'Check the address and port for this feed.') from None
    if url.scheme not in schemes[protocol] or not url.hostname or port == 0 or any(char.isspace() for char in address):
        raise HTTPException(422, f'Enter a complete {protocol.upper()} address. Encode any spaces in it.')
    if protocol == 'srt' and not port:
        raise HTTPException(422, 'Include the SRT port in the address.')
    config = {'is_local_file': False, 'input': address, 'close_when_inactive': False,
              'clear_on_media_end': True, 'restart_on_activate': True}
    if protocol == 'srt':
        config['input_format'] = 'mpegts'
    return 'ffmpeg_source', config


class NetworkSources:
    def __init__(self, state):
        self.state = state
        self.watchers: dict[str, asyncio.Task] = {}
        self.stops: dict[str, asyncio.Event] = {}
        self.notices: dict[str, str] = {}

    @property
    def obs(self):
        return self.state.obs

    @property
    def rows(self):
        return self.state.store.data.get(KEY, [])

    async def request(self, socket, command, payload=None):
        return await self.obs._request(socket, command, payload or {}, 'OBS could not confirm this network source action. Check the connection and source in OBS.')

    async def scenes(self, socket, collection=None):
        current = await self.state.obs_production._collection(socket)
        if collection is not None and collection != current:
            raise HTTPException(409, 'Switch OBS back to this feed’s scene collection first.')
        return current, await self.state.obs_production._scenes(socket)

    async def items(self, socket, scene):
        rows = await self.request(socket, 'GetSceneItemList', {'sceneName': scene})
        return [row for row in rows.get('sceneItems', [])[:250] if type(row.get('sceneItemId')) is int]

    def row(self, identifier):
        for row in self.rows:
            if row['id'] == identifier:
                return row
        raise HTTPException(404, 'This network feed is no longer saved.')

    async def scope(self, socket, row):
        if self.obs._connected_socket() is not socket:
            raise HTTPException(409, 'OBS reconnected. Check the feed and rearm the fallback.')
        _, (program, _, scenes) = await self.scenes(socket, row['collection'])
        if row['scene'] not in scenes:
            raise HTTPException(409, 'The feed’s scene was removed in OBS.')
        items = await self.items(socket, row['scene'])
        feed = next((item for item in items if item['sceneItemId'] == row['item_id'] and
                     item.get('sourceName') == row['name'] and
                     (not row.get('uuid') or item.get('sourceUuid') == row['uuid'])), None)
        if feed is None:
            raise HTTPException(409, 'This feed’s OBS source has changed. Add it again or manage it directly in OBS.')
        saved = row.get('backup') or {}
        backup = next((item for item in items if item['sceneItemId'] == saved.get('id') and
                       item.get('sourceName') == saved.get('name') and
                       (not saved.get('uuid') or item.get('sourceUuid') == saved['uuid'])), None)
        return program, feed, backup

    async def add(self, value):
        name = value.name.strip()
        if not name or any(ord(char) < 32 for char in name):
            raise HTTPException(422, 'Give the feed a short display name.')
        kind, config = settings(value.protocol, value.address.strip())
        socket = self.obs._connected_socket()
        async with self.obs.commands:
            collection, (_, _, scenes) = await self.scenes(socket, value.collection)
            if value.scene not in scenes:
                raise HTTPException(409, 'Choose a scene in the current OBS collection.')
            kinds = (await self.request(socket, 'GetInputKindList')).get('inputKinds', [])
            if kind not in kinds:
                raise HTTPException(409, 'Install DistroAV in OBS, then restart OBS.' if value.protocol == 'ndi' else 'This OBS installation has no Media Source.')
            items = await self.items(socket, value.scene) if value.backup_id is not None else []
            backup = next((item for item in items if item['sceneItemId'] == value.backup_id), None)
            if value.backup_id is not None and backup is None:
                raise HTTPException(409, 'Choose an existing backup source in the selected scene.')
            store = self.state.store
            if len(self.rows) >= 24:
                raise HTTPException(409, 'Remove an unused feed from the list before adding another.')
            created = await self.request(socket, 'CreateInput', {'sceneName': value.scene, 'inputName': name,
                'inputKind': kind, 'sceneItemEnabled': False, 'inputSettings': config})
            item_id = created.get('sceneItemId')
            if type(item_id) is not int:
                raise HTTPException(502, 'OBS did not confirm the new source. Check its Sources list before retrying.')
            row = {'id': uuid4().hex, 'name': name, 'item_id': item_id, 'uuid': created.get('inputUuid'),
                   'collection': collection, 'scene': value.scene, 'protocol': value.protocol,
                   'backup': {'id': backup['sceneItemId'], 'name': backup.get('sourceName'), 'uuid': backup.get('sourceUuid')} if backup else None}
            try:
                with store.lock:
                    commit(store, **{KEY: [*self.rows, row]})
            except OSError:
                with suppress(HTTPException):
                    await self.request(socket, 'RemoveInput', {'inputUuid': row['uuid']} if row['uuid'] else {'inputName': name})
                raise HTTPException(507, 'Mymio could not save this feed. Check the free space and the OBS Sources list.') from None
        return row

    async def health(self, identifier):
        row = self.row(identifier)
        socket = self.obs._connected_socket()
        program, feed, backup = await self.scope(socket, row)
        selector = {'inputUuid': row['uuid']} if row.get('uuid') else {'inputName': row['name']}
        reads = [self.obs.scene_image(socket, row['name']), self.request(socket, 'GetInputMute', selector),
                 self.request(socket, 'GetInputVolume', selector)]
        if row['protocol'] != 'ndi':
            reads.append(self.request(socket, 'GetMediaInputStatus', selector))
        results = await asyncio.gather(*reads, return_exceptions=True)
        image, mute, volume, media = (results + [None])[:4]
        db = volume.get('inputVolumeDb') if isinstance(volume, dict) else None
        state = media.get('mediaState') if isinstance(media, dict) else None
        return {'image': image if isinstance(image, str) else None, 'program': program == row['scene'],
                'shown': feed.get('sceneItemEnabled'), 'backup_shown': backup.get('sceneItemEnabled') if backup else None,
                'muted': mute.get('inputMuted') if isinstance(mute, dict) else None,
                'volume_db': db if type(db) in (float, int) and isfinite(db) else None,
                'media_state': state.removeprefix('OBS_MEDIA_STATE_').casefold() if isinstance(state, str) else None,
                'armed': identifier in self.watchers, 'message': self.notices.get(identifier, '')}

    async def visibility(self, socket, row, item, enabled):
        if item and item.get('sceneItemEnabled') is not enabled:
            await self.request(socket, 'SetSceneItemEnabled', {'sceneName': row['scene'],
                               'sceneItemId': item['sceneItemId'], 'sceneItemEnabled': enabled})

    async def switch(self, identifier, action, *, expected_socket=None):
        row = self.row(identifier)
        socket = self.obs._connected_socket()
        if expected_socket is not None and socket is not expected_socket:
            raise HTTPException(409, 'Check the OBS connection before switching sources.')
        async with self.obs.commands:
            program, feed, backup = await self.scope(socket, row)
            if action == 'fallback' and (backup is None or expected_socket is not None and program != row['scene']):
                raise HTTPException(409, 'The selected backup is unavailable or the on-air scene changed.')
            first, second = (backup, feed) if action == 'fallback' else (feed, backup)
            await self.visibility(socket, row, first, action != 'hide')
            if action != 'hide':
                try:
                    await self.visibility(socket, row, second, False)
                except HTTPException:
                    await self.visibility(socket, row, {**first, 'sceneItemEnabled': True}, first.get('sceneItemEnabled') is True)
                    raise
        self.notices[identifier] = {'fallback': 'Backup source is visible. Return to the feed when it is ready.',
                                    'show': 'Network source is visible in its OBS scene.', 'hide': 'Network source is hidden.'}[action]

    async def watch(self, identifier, socket, stop):
        failures = 0
        try:
            while True:
                try:
                    await asyncio.wait_for(stop.wait(), CHECK_INTERVAL)
                    break
                except TimeoutError:
                    pass
                row = self.row(identifier)
                program, feed, backup = await self.scope(socket, row)
                if program != row['scene'] or not feed.get('sceneItemEnabled') or backup is None:
                    self.notices[identifier] = 'Fallback disarmed after the scene or source changed.'
                    break
                selector = {'inputUuid': row['uuid']} if row.get('uuid') else {'inputName': row['name']}
                media = await self.request(socket, 'GetMediaInputStatus', selector)
                failures = failures + 1 if media.get('mediaState') in FAILED else 0
                if failures >= 3 and not stop.is_set():
                    await self.switch(identifier, 'fallback', expected_socket=socket)
                    break
        except (HTTPException, OSError, RuntimeError):
            self.notices[identifier] = 'Fallback disarmed because OBS did not confirm the feed. Check both sources in OBS.'
        finally:
            self.watchers.pop(identifier, None)
            self.stops.pop(identifier, None)

    async def arm(self, identifier):
        row = self.row(identifier)
        socket = self.obs._connected_socket()
        if identifier in self.watchers:
            return
        if row['protocol'] == 'ndi':
            raise HTTPException(409, 'NDI can switch to backup manually. OBS does not confirm NDI signal loss.')
        program, feed, backup = await self.scope(socket, row)
        if program != row['scene'] or not feed.get('sceneItemEnabled') or backup is None:
            raise HTTPException(409, 'Put the feed on program and add a backup source before arming fallback.')
        if identifier not in self.watchers:
            stop = self.stops[identifier] = asyncio.Event()
            self.watchers[identifier] = asyncio.create_task(self.watch(identifier, socket, stop), name='mymio-network-fallback')
        self.notices[identifier] = 'Fallback is armed for this on-air feed.'

    async def disarm(self, identifier):
        task = self.watchers.get(identifier)
        stop = self.stops.get(identifier)
        if task and stop:
            stop.set()
            await asyncio.gather(task, return_exceptions=True)

    async def close(self):
        await asyncio.gather(*(self.disarm(key) for key in tuple(self.watchers)))


@router.get('')
async def list_feeds(request: Request, response: Response):
    service = workstation(request).production_network
    response.headers['Cache-Control'] = 'private, no-store'
    return service.rows


@router.get('/options')
async def options(request: Request, scene: str | None = None):
    service = workstation(request).production_network
    socket = service.obs._connected_socket()
    collection, (program, _, scenes) = await service.scenes(socket)
    kinds = (await service.request(socket, 'GetInputKindList')).get('inputKinds', [])
    items = await service.items(socket, scene) if scene is not None and scene in scenes else []
    return {'collection': collection, 'scenes': scenes, 'program': program, 'ndi': 'ndi_source' in kinds,
            'items': [{'id': item['sceneItemId'], 'name': item.get('sourceName')} for item in items]}


@router.post('')
async def add(value: Feed, request: Request):
    return await workstation(request, True).production_network.add(value)


@router.get('/{identifier}/signal')
async def signal(identifier: str, request: Request, response: Response):
    response.headers['Cache-Control'] = 'private, no-store'
    return await workstation(request).production_network.health(identifier)


@router.post('/{identifier}/{action}')
async def control(identifier: str, action: Literal['show', 'hide', 'fallback', 'arm', 'disarm', 'forget'], request: Request):
    service = workstation(request, True).production_network
    service.row(identifier)
    if action == 'forget':
        await service.disarm(identifier)
        store = service.state.store
        with store.lock:
            commit(store, **{KEY: [row for row in service.rows if row['id'] != identifier]})
        service.notices.pop(identifier, None)
        return {'message': 'Removed from Mymio. The source remains in OBS.'}
    if action == 'arm':
        await service.arm(identifier)
    else:
        await service.disarm(identifier)
        if action == 'disarm':
            service.notices[identifier] = 'Automatic fallback is off.'
        else:
            await service.switch(identifier, action)
    return {'message': service.notices.get(identifier, '')}

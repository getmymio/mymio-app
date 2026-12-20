"""Local producer telemetry and native OBS projectors."""
from __future__ import annotations

import asyncio
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import Field

from .production_readiness import number, workstation
from .stream_intelligence import Strict

router = APIRouter(prefix='/api/production/monitor', tags=['Producer monitor'])
MIXES = {name: 'OBS_WEBSOCKET_VIDEO_MIX_TYPE_' + name.upper() for name in ('program', 'preview', 'multiview')}


class Projector(Strict):
    view: Literal['program', 'preview', 'multiview', 'source']
    source: str = Field('', max_length=256)
    monitor: int = Field(-1, ge=-1, le=100)
    monitor_name: str | None = Field(None, max_length=256)


async def read(obs, socket, command, data=None):
    return await obs._request(socket, command, data or {}, 'OBS did not confirm this monitor action. Check your OBS version and connection.')


async def displays(obs, socket):
    result = await read(obs, socket, 'GetMonitorList')
    return [{'index': row['monitorIndex'], 'name': row['monitorName'], 'width': row.get('monitorWidth'),
             'height': row.get('monitorHeight')} for row in result.get('monitors', [])[:24]
            if isinstance(row, dict) and type(row.get('monitorIndex')) is int and isinstance(row.get('monitorName'), str)]


@router.get('')
async def status(request: Request, response: Response, meters: bool = False):
    state = workstation(request)
    response.headers['Cache-Control'] = 'private, no-store'
    queue = state.live_queue.snapshot('summary')
    obs = state.obs
    result = {'queue': queue['counts'], 'active': queue['active'], 'paused': queue['settings']['paused'] or queue['scene'].get('paused'),
              'streaming': None, 'reconnecting': None, 'recording': None, 'fps': None, 'render_skips': None,
              'encode_skips': None, 'levels': {}, 'privacy': None}
    if obs.status != 'connected':
        return result
    socket = obs._connected_socket()
    reads = [read(obs, socket, command) for command in ('GetStreamStatus', 'GetRecordStatus', 'GetStats')]
    if meters:
        reads.append(state.obs_audio_mixer.meters_snapshot())
    rows = await asyncio.gather(*reads, return_exceptions=True)
    stream, recording, stats, audio = [row if isinstance(row, dict) else {} for row in (rows + [{}])[:4]]
    result.update(streaming=stream.get('outputActive'), reconnecting=stream.get('outputReconnecting'),
                  recording=recording.get('outputActive'), fps=number(stats.get('activeFps')),
                  render_skips=number(stats.get('renderSkippedFrames')), encode_skips=number(stats.get('outputSkippedFrames')),
                  privacy=audio.get('privacy'), levels=dict(list(audio.get('levels', {}).items())[:12]))
    return result


@router.get('/projectors')
async def projectors(request: Request, response: Response):
    state = workstation(request)
    response.headers['Cache-Control'] = 'private, no-store'
    obs = state.obs
    socket = obs._connected_socket()
    monitors, inputs, (_, _, scenes) = await asyncio.gather(
        displays(obs, socket), read(obs, socket, 'GetInputList'), state.obs_production._scenes(socket))
    names = [item['inputName'] for item in inputs.get('inputs', [])[:250] if isinstance(item.get('inputName'), str)]
    return {'monitors': monitors, 'sources': sorted(set(scenes + names), key=str.casefold)}


@router.post('/projector')
async def open_projector(value: Projector, request: Request):
    state = workstation(request, True)
    obs = state.obs
    socket = obs._connected_socket()
    async with obs.commands:
        if value.monitor >= 0:
            available = await displays(obs, socket)
            if not any(row['index'] == value.monitor and row['name'] == value.monitor_name for row in available):
                raise HTTPException(409, 'The OBS display changed. Refresh the displays and select it again.')
        payload = {'monitorIndex': value.monitor}
        if value.view == 'preview' and not await state.obs_production._studio_mode(socket):
            raise HTTPException(409, 'Enable OBS Studio Mode to open a preview projector.')
        if value.view == 'source':
            _, _, scenes = await state.obs_production._scenes(socket)
            inputs = await read(obs, socket, 'GetInputList')
            if value.source not in scenes and not any(row.get('inputName') == value.source for row in inputs.get('inputs', [])):
                raise HTTPException(409, 'The selected source is unavailable. Refresh the source list.')
            await read(obs, socket, 'OpenSourceProjector', {**payload, 'sourceName': value.source})
        else:
            await read(obs, socket, 'OpenVideoMixProjector', {**payload, 'videoMixType': MIXES[value.view]})
    return {'message': 'Projector opened in OBS.'}

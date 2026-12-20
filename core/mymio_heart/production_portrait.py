"""Portrait scene pairing using the installed Aitum Vertical OBS canvas."""
from __future__ import annotations

import asyncio
import base64
import binascii
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import Field, StringConstraints

from .launchpad_network import desktop
from .obs import OBSRequestRejected
from .production_sources import collection_and_scenes, normalized_item, open_obs, revision, scene_items, size_for
from .stream_intelligence import Strict, commit


router = APIRouter(prefix='/api/production/portrait', tags=['Portrait production'])
VENDOR = 'aitum-vertical-canvas'
PROFILE = 'production_portrait'
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)]


class Pair(Strict):
    landscape: Name
    portrait: Name


class Layouts(Strict):
    width: int = Field(default=1080, ge=360, le=2160)
    height: int = Field(default=1920, ge=640, le=3840)
    pairs: list[Pair] = Field(default_factory=list, max_length=40)


class Take(Strict):
    landscape: Name
    expected_portrait: Name
    current_landscape: Name
    current_portrait: Name


class Output(Strict):
    active: bool
    scene: Name


class PortraitCut(Strict):
    scene: Name
    expected_current: Name


class LayerChange(Strict):
    scene: Name
    item: int = Field(ge=0, le=2**31-1)
    source: Name
    revision: str = Field(pattern=r'^[0-9a-f]{32}$')
    action: Literal['show', 'hide', 'center', 'top_left', 'bottom_right']


class AudioRoute(Strict):
    track: int = Field(ge=1, le=6, strict=True)
    name: Name
    expected: bool
    enabled: bool
    collection: Name
    confirmed_in_aitum: Literal[True]


class MatchChange(Pair):
    landscape_revision: str = Field(pattern=r'^[0-9a-f]{32}$')
    portrait_revision: str = Field(pattern=r'^[0-9a-f]{32}$')
    item: int = Field(ge=0, le=2**31-1)
    action: Literal['link', 'copy_placement']


def local(request, change=False):
    if not desktop(request) or change and request.headers.get('x-mymio-production-tools') != '1':
        raise HTTPException(403, 'Open this tool on the Mymio computer.')
    return request.app.state


def settings(state):
    return Layouts.model_validate(state.store.data.get(PROFILE, {}))


async def call(obs, socket, method, data):
    result = await obs._request(socket, 'CallVendorRequest',
                               {'vendorName': VENDOR, 'requestType': method, 'requestData': data},
                               'Aitum Vertical did not confirm the request.')
    payload = result.get('responseData')
    if not isinstance(payload, dict) or payload.get('success') is not True:
        raise HTTPException(409, 'Aitum Vertical did not find that canvas. Check its width and height in OBS.')
    return payload


async def snapshot(state, saved=None):
    layout = saved or settings(state)
    obs = state.obs
    result = {'settings':layout.model_dump(), 'landscape':obs.scene, 'landscape_scenes':list(obs.scenes),
              'portrait':None, 'portrait_scenes':[], 'streaming':None, 'recording':None,
              'status':'disconnected', 'message':'Connect OBS to check the portrait canvas.'}
    if obs.status != 'connected':
        return result
    dimensions = {'width':layout.width, 'height':layout.height}
    try:
        socket = obs._connected_socket()
        scene, choices, output = await asyncio.gather(*(
            call(obs, socket, name, dimensions) for name in ('current_scene', 'get_scenes', 'status')))
    except OBSRequestRejected:
        return {**result, 'status':'unavailable', 'message':'Install or update Aitum Vertical in OBS to use a second canvas.'}
    except HTTPException as error:
        return {**result, 'status':'unavailable', 'message':error.detail}
    choices = choices.get('scenes')
    current = scene.get('scene')
    return {**result, 'status':'ready', 'message':None,
            'portrait':current if isinstance(current, str) else None,
            'portrait_scenes':list(dict.fromkeys(row['name'] for row in choices
                                               if isinstance(row, dict) and isinstance(row.get('name'), str)))[:100]
            if isinstance(choices, list) else [],
            'streaming':output.get('streaming') if type(output.get('streaming')) is bool else None,
            'recording':output.get('recording') if type(output.get('recording')) is bool else None}


@router.get('')
async def read_portrait(request: Request):
    return await snapshot(local(request))


def portrait_scene(status, scene):
    if status['status'] != 'ready' or scene not in status['portrait_scenes']:
        raise HTTPException(409, 'Choose a scene on the connected portrait canvas.')
    if scene in status['landscape_scenes']:
        raise HTTPException(409, 'Give the portrait scene its own name in OBS first.')


async def confirm_idle(obs, socket, status):
    if status['streaming'] is not False or status['recording'] is not False:
        raise HTTPException(409, 'Stop the portrait stream and recording before editing this setup.')
    stream, record = await asyncio.gather(*(obs._request(socket, action, {}, 'OBS could not verify its outputs.')
                                           for action in ('GetStreamStatus', 'GetRecordStatus')))
    if any(item.get('outputActive') is not False for item in (stream, record)):
        raise HTTPException(409, 'Stop the main OBS stream and recording before editing this setup.')
    if stream.get('outputReconnecting') is True:
        raise HTTPException(409, 'OBS is reconnecting its main stream. Stop that output before editing this setup.')


@router.post('/take/portrait-only')
async def take_portrait_only(body: PortraitCut, request: Request):
    state = local(request, True)
    obs = state.obs
    async with obs.commands:
        status = await snapshot(state)
        portrait_scene(status, body.scene)
        if status['portrait'] != body.expected_current:
            raise HTTPException(409, 'The portrait scene changed. Refresh and preview it again.')
        socket = obs._connected_socket()
        if body.scene != body.expected_current:
            await call(obs, socket, 'switch_scene', {'scene':body.scene})
            dimensions = {key:status['settings'][key] for key in ('width', 'height')}
            for _ in range(8):
                if (await call(obs, socket, 'current_scene', dimensions)).get('scene') == body.scene:
                    break
                await asyncio.sleep(.12)
            else:
                raise HTTPException(504, 'Aitum did not confirm the portrait scene change. Check its scene dock.')
    return await snapshot(state)


async def portrait_layers(state, scene, status, socket):
    mixer = state.obs_audio_mixer
    async def read(action, fields):
        return await state.obs._request(socket, action, fields, 'OBS could not read the portrait scene layers.')

    portrait_scene(status, scene)
    try:
        items, collection = await asyncio.gather(scene_items(read, scene), mixer._collection(socket))
    except OBSRequestRejected:
        raise HTTPException(409, 'This OBS and Aitum combination requires editing the portrait layers in the Aitum dock.') from None
    return items, revision(collection, scene, items)


@router.get('/layers')
async def read_layers(scene: Name, request: Request):
    state = local(request)
    status = await snapshot(state)
    portrait_scene(status, scene)
    items, revision = await portrait_layers(state, scene, status, state.obs._connected_socket())
    return {'revision':revision, 'layers':[{'id':item['sceneItemId'], 'name':item['sourceName'],
             'enabled':item.get('sceneItemEnabled') is True, 'locked':item.get('sceneItemLocked') is True} for item in items]}


@router.patch('/layers')
async def change_layer(body: LayerChange, request: Request):
    state = local(request, True)
    obs = state.obs
    async with obs.commands:
        status = await snapshot(state)
        portrait_scene(status, body.scene)
        socket = obs._connected_socket()
        await confirm_idle(obs, socket, status)
        items, revision = await portrait_layers(state, body.scene, status, socket)
        item = next((row for row in items if row['sceneItemId'] == body.item and row['sourceName'] == body.source), None)
        if not item or revision != body.revision or item.get('sceneItemLocked') is True:
            raise HTTPException(409, 'The portrait layer was locked or changed. Refresh its preview.')
        fields = {'sceneName':body.scene,'sceneItemId':body.item}
        if body.action in ('show', 'hide'):
            await obs._request(socket, 'SetSceneItemEnabled', {**fields,'sceneItemEnabled':body.action == 'show'},
                               'OBS could not change the portrait layer visibility.')
        else:
            x, y = {'center':(.5,.48), 'top_left':(.24,.22), 'bottom_right':(.76,.74)}[body.action]
            transform = {'alignment':0, 'positionX':round(status['settings']['width']*x), 'positionY':round(status['settings']['height']*y)}
            await obs._request(socket, 'SetSceneItemTransform', {**fields,'sceneItemTransform':transform},
                               'OBS could not move the portrait layer.')
    return await read_layers(body.scene, request)


def same_input(first, second):
    first_id = first.get('sourceUuid')
    second_id = second.get('sourceUuid')
    if first_id and second_id:
        return first_id == second_id
    return first['sourceName'] == second['sourceName'] and first.get('inputKind') == second.get('inputKind')


async def inspect_match(state, landscape, portrait, status):
    if not any(pair['portrait'] == portrait and pair['landscape'] == landscape for pair in status['settings']['pairs']):
        raise HTTPException(409, 'Save a landscape and portrait scene pair before matching sources.')
    portrait_scene(status, portrait)
    call_obs = open_obs(state)
    scope, wide, tall, video = await asyncio.gather(collection_and_scenes(call_obs),scene_items(call_obs,landscape),
        portrait_layers(state,portrait,status,state.obs._connected_socket()),call_obs('GetVideoSettings'))
    collection, _, _, main_scenes = scope
    if landscape not in main_scenes:
        raise HTTPException(409, 'This landscape scene is no longer available. Refresh the OBS scene pair.')
    tall_rows, tall_revision = tall
    width, height = size_for(video.get('baseWidth')),size_for(video.get('baseHeight'))
    rows = []
    for item in wide:
        source = normalized_item(item)
        if source['group'] or not source['kind'] or not source['geometry']:
            continue
        wide_copies = sum(same_input(item,entry) for entry in wide)
        found = [row for row in tall_rows if same_input(item,row)]
        destination = normalized_item(found[0]) if len(found) == 1 else None
        multiple = wide_copies > 1 or len(found) > 1
        rows.append({'id':source['id'], 'source':source['name'], 'portrait_id':destination['id'] if destination else None,
                     'ambiguous':multiple, 'landscape':source['geometry'],
                     'portrait':destination['geometry'] if destination else None,
                     'copy_available':bool(not multiple and width and height and destination and
                                           destination['geometry'] and not destination['locked']),
                     'link_available':not multiple and not found})
    return {'landscape_revision':revision(collection,landscape,wide), 'portrait_revision':tall_revision,
            'landscape_width':width,'landscape_height':height,'rows':rows}


@router.get('/match')
async def read_match(landscape: Name, portrait: Name, request: Request):
    state = local(request)
    return await inspect_match(state,landscape,portrait,await snapshot(state))


@router.patch('/match')
async def change_match(body: MatchChange, request: Request):
    state = local(request, True)
    obs = state.obs
    async with obs.commands:
        status = await snapshot(state)
        socket = obs._connected_socket()
        await confirm_idle(obs,socket,status)
        current = await inspect_match(state,body.landscape,body.portrait,status)
        if current['landscape_revision'] != body.landscape_revision or current['portrait_revision'] != body.portrait_revision:
            raise HTTPException(409, 'A scene changed in OBS. Refresh both layouts before continuing.')
        match = next((row for row in current['rows'] if row['id'] == body.item),None)
        if match is None or not match['link_available' if body.action == 'link' else 'copy_available']:
            raise HTTPException(409, 'This placement is unavailable. Check repeated or locked layers in OBS.')
        try:
            if body.action == 'link':
                await obs._request(socket,'CreateSceneItem',{'sceneName':body.portrait,'sourceName':match['source'],
                    'sceneItemEnabled':False}, 'OBS could not reuse that input in the portrait scene.')
            else:
                wide = match['landscape']
                width, height = status['settings']['width'],status['settings']['height']
                scale_x, scale_y = width/current['landscape_width'],height/current['landscape_height']
                await obs._request(socket,'SetSceneItemTransform',{'sceneName':body.portrait,
                    'sceneItemId':match['portrait_id'],'sceneItemTransform':{'alignment':5,
                    'positionX':max(-width,min(width,wide['x']*scale_x)),
                    'positionY':max(-height,min(height,wide['y']*scale_y)),
                    'boundsType':'OBS_BOUNDS_SCALE_INNER','boundsAlignment':0,
                    'boundsWidth':max(16,min(width,wide['width']*scale_x)),
                    'boundsHeight':max(16,min(height,wide['height']*scale_y))}},
                    'OBS could not copy the placement into the portrait scene.')
        except OBSRequestRejected:
            raise HTTPException(409, 'This OBS and Aitum combination requires sharing and moving portrait layers in the Aitum dock.') from None
        updated = await inspect_match(state,body.landscape,body.portrait,status)
        confirmed = next((row for row in updated['rows'] if row['id'] == body.item),None)
        if confirmed is None or confirmed['portrait_id'] is None:
            raise HTTPException(409, 'OBS did not confirm the portrait placement. Refresh both layouts in OBS before retrying.')
        return updated


async def portrait_audio(state, socket):
    mixer = state.obs_audio_mixer
    routing, collection, inputs = await asyncio.gather(mixer.output_routing(socket), mixer._collection(socket),
                                                       mixer._input_map(socket, None))
    routing = routing or {}
    main_track, recorded = routing.get('stream_track'), routing.get('recording_tracks')
    unavailable = {main_track, routing.get('vod_track')}
    available = [track for track in range(1, 7) if track not in unavailable and track not in recorded] if main_track and isinstance(recorded,list) else []
    return collection, available, inputs[0]


async def input_routes(obs, socket, address):
    response = await obs._request(socket, 'GetInputAudioTracks', address, 'OBS could not read the input’s audio tracks.')
    return response.get('inputAudioTracks', {})


@router.get('/audio')
async def read_audio(request: Request):
    state = local(request)
    status = await snapshot(state)
    if status['status'] != 'ready':
        raise HTTPException(409, 'Connect the Aitum portrait canvas to configure its audio.')
    obs = state.obs
    socket = obs._connected_socket()
    collection, tracks, inputs = await portrait_audio(state, socket)
    limit = asyncio.Semaphore(6)

    async def read(name, uuid):
        async with limit:
            try:
                routes = await input_routes(obs, socket, {'inputUuid':uuid} if uuid else {'inputName':name})
            except OBSRequestRejected:
                return None
        if isinstance(routes, dict) and all(type(routes.get(str(i))) is bool for i in range(1,7)):
            return {'name':name,'enabled':[i for i in range(1,7) if routes[str(i)]]}
        return None

    rows = await asyncio.gather(*(read(name, uuid) for name, uuid in sorted(inputs.items())[:60])) if tracks else []
    return {'collection':collection,'tracks':tracks,'inputs':[row for row in rows if row],
            'message':None if tracks else 'OBS could not find a track free from the main stream, VOD and recording. Set up an unused audio track in OBS first.'}


@router.patch('/audio')
async def change_audio(body: AudioRoute, request: Request):
    state = local(request, True)
    obs = state.obs
    async with obs.commands:
        status = await snapshot(state)
        if status['status'] != 'ready':
            raise HTTPException(409, 'Reconnect the portrait canvas first.')
        socket = obs._connected_socket()
        await confirm_idle(obs, socket, status)
        collection, tracks, inputs = await portrait_audio(state, socket)
        if body.collection != collection or body.track not in tracks or body.name not in inputs:
            raise HTTPException(409, 'OBS audio routing changed. Refresh and confirm the portrait track in Aitum.')
        uuid = inputs[body.name]
        address = {'inputUuid':uuid} if uuid else {'inputName':body.name}
        track = str(body.track)
        if (await input_routes(obs, socket, address)).get(track) is not body.expected:
            raise HTTPException(409, 'This input’s track assignment changed in OBS. Refresh the audio list.')
        if body.expected != body.enabled:
            await obs._request(socket, 'SetInputAudioTracks', {**address,'inputAudioTracks':{track:body.enabled}},
                               'OBS could not change the portrait track assignment.')
        if (await input_routes(obs, socket, address)).get(track) is not body.enabled:
            raise HTTPException(409, 'OBS did not confirm the portrait track assignment. Check the input in OBS.')
    return {'enabled':body.enabled}


@router.put('')
async def save_portrait(value: Layouts, request: Request):
    state = local(request, True)
    if value.height <= value.width:
        raise HTTPException(422, 'Use a vertical canvas with height greater than width.')
    if len({pair.landscape for pair in value.pairs}) != len(value.pairs):
        raise HTTPException(422, 'Each landscape scene can have one portrait partner.')
    with state.store.lock:
        commit(state.store, **{PROFILE:value.model_dump()})
    return await snapshot(state, value)


@router.get('/preview/{orientation}')
async def preview(orientation: str, request: Request, scene: str | None = None):
    state = local(request)
    current = await snapshot(state)
    if orientation not in ('landscape', 'portrait'):
        raise HTTPException(404, 'This preview is unavailable.')
    selected = scene or current[orientation]
    if not selected or selected not in current[orientation + '_scenes']:
        raise HTTPException(404, 'Choose a scene on that canvas first.')
    if orientation == 'portrait' and selected in current['landscape_scenes']:
        raise HTTPException(409, 'Give this portrait scene a unique OBS name to preview it.')
    obs = state.obs
    socket = obs._connected_socket()
    payload = {'sourceName':selected, 'imageFormat':'jpg', 'imageCompressionQuality':72}
    payload['imageHeight' if orientation == 'portrait' else 'imageWidth'] = 480
    result = await obs._request(socket, 'GetSourceScreenshot', payload, 'OBS could not capture that scene.')
    encoded = result.get('imageData')
    if not isinstance(encoded, str) or not encoded.startswith(('data:image/jpeg;base64,','data:image/jpg;base64,')) or len(encoded) > 1024 * 1024:
        raise HTTPException(502, 'OBS did not return a usable scene preview.')
    try:
        image = base64.b64decode(encoded.split(',',1)[1], validate=True)
    except binascii.Error:
        raise HTTPException(502, 'OBS did not return a usable scene preview.') from None
    return Response(image, media_type='image/jpeg', headers={'Cache-Control':'no-store'})


@router.post('/take')
async def take_portrait(body: Take, request: Request):
    state = local(request, True)
    obs = state.obs
    async with obs.commands:
        status = await snapshot(state)
        match = next((item for item in status['settings']['pairs'] if item['landscape'] == body.landscape), None)
        if (not match or match['portrait'] != body.expected_portrait
                or body.landscape not in status['landscape_scenes'] or body.expected_portrait not in status['portrait_scenes']):
            raise HTTPException(409, 'The scene pair changed. Check both scenes and try again.')
        socket = obs._connected_socket()
        async def program_scene():
            response = await obs._request(socket, 'GetCurrentProgramScene', {}, 'OBS could not confirm the program scene.')
            return response.get('currentProgramSceneName')

        if status['portrait'] != body.current_portrait or await program_scene() != body.current_landscape:
            raise HTTPException(409, 'An on-air scene changed. Refresh both previews and confirm the pair again.')
        if status['portrait'] != body.expected_portrait:
            # The plugin dispatches this request asynchronously and does not scope it by size.
            # Each Aitum canvas ignores scene names that do not belong to it.
            await call(obs, socket, 'switch_scene', {'scene':body.expected_portrait})
            for _ in range(8):
                if (await call(obs, socket, 'current_scene', {'width':status['settings']['width'],
                               'height':status['settings']['height']})).get('scene') == body.expected_portrait:
                    break
                await asyncio.sleep(.12)
            else:
                raise HTTPException(409, 'Aitum did not confirm the portrait scene. The landscape scene has not been changed.')
        if await program_scene() != body.current_landscape:
            raise HTTPException(409, 'The landscape scene changed during the take. Check both program scenes in OBS.')
        if body.current_landscape != body.landscape:
            await obs._request(socket, 'SetCurrentProgramScene', {'sceneName':body.landscape},
                               'Portrait changed. Check the landscape scene in OBS before trying again.')
    return await snapshot(state)


@router.post('/{kind}/output')
async def change_output(kind: str, body: Output, request: Request):
    state = local(request, True)
    if kind not in ('streaming', 'recording'):
        raise HTTPException(404, 'Choose a portrait output.')
    obs = state.obs
    async with obs.commands:
        status = await snapshot(state)
        if status['status'] != 'ready' or status['portrait'] != body.scene:
            raise HTTPException(409, 'The portrait scene changed. Confirm it again before changing its output.')
        if type(status[kind]) is not bool:
            raise HTTPException(409, 'Aitum could not confirm the current portrait output.')
        if status[kind] != body.active:
            dimensions = {key:status['settings'][key] for key in ('width','height')}
            socket = obs._connected_socket()
            await call(obs, socket, ('start_' if body.active else 'stop_') + kind, dimensions)
            for _ in range(8):
                observed = await call(obs, socket, 'status', dimensions)
                if observed.get(kind) is body.active:
                    break
                await asyncio.sleep(.3)
            else:
                raise HTTPException(504, 'The portrait output did not reach the requested state. Check Aitum in OBS before retrying.')
    return await snapshot(state)

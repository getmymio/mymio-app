"""Private OBS source previews, scoped scene edits, and virtual camera control."""
from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
from io import BytesIO
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Annotated, Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from pydantic import Field, StringConstraints, model_validator

from .obs import OBSRequestRejected
from .production_readiness import obs_read, workstation
from .request_receipts import fingerprint
from .stream_intelligence import Strict


router = APIRouter(prefix='/api/production/sources', tags=['OBS sources'])
Name = Annotated[str, StringConstraints(min_length=1, max_length=512, pattern=r'^[^\x00-\x1f\x7f]+$')]
Revision = Annotated[str, StringConstraints(pattern=r'^[0-9a-f]{32}$')]
Item = Annotated[int, Field(ge=0, le=2**31-1, strict=True)]
MAX_ITEMS = 100
MASK_NAME = 'Mymio Image Mask'
MASK_KINDS = ('mask_filter_v2', 'mask_filter')
MAX_MASK_BYTES = 2 * 1024 * 1024
SPOUT_KINDS = {'spout_capture', 'spout2_capture'}
ADDABLE = {
    'browser_source': ('Web page or Mymio widget', 'browser'),
    'dshow_input': ('Camera or capture card', 'camera'),
    'av_capture_input': ('Camera or capture card', 'camera'),
    'v4l2_input': ('Camera or capture card', 'camera'),
    'game_capture': ('Game capture', 'game'),
    'window_capture': ('Window capture', 'window'),
    'xcomposite_input': ('Window capture', 'window'),
    'monitor_capture': ('Display capture', 'display'),
    'display_capture': ('Display capture', 'display'),
    'screen_capture': ('Display capture', 'display'),
    'xshm_input': ('Display capture', 'display'),
    'pipewire-screen-capture-source': ('Display capture', 'display'),
}
TRANSFORM = ('positionX', 'positionY', 'rotation', 'alignment', 'scaleX', 'scaleY', 'boundsType', 'boundsAlignment',
             'boundsWidth', 'boundsHeight', 'cropTop', 'cropBottom', 'cropLeft', 'cropRight', 'cropToBounds')


class Target(Strict):
    scene: Name
    revision: Revision


class Located(Target):
    item: Item


class Layout(Located):
    x: float = Field(ge=-16384, le=16384, allow_inf_nan=False)
    y: float = Field(ge=-16384, le=16384, allow_inf_nan=False)
    width: float = Field(ge=16, le=16384, allow_inf_nan=False)
    height: float = Field(ge=16, le=16384, allow_inf_nan=False)
    crop_left: int = Field(default=0, ge=0, le=16383, strict=True)
    crop_right: int = Field(default=0, ge=0, le=16383, strict=True)
    crop_top: int = Field(default=0, ge=0, le=16383, strict=True)
    crop_bottom: int = Field(default=0, ge=0, le=16383, strict=True)


class Add(Target):
    mode: Literal['existing', 'new']
    source: Name
    kind: Name | None = None
    url: str | None = Field(default=None, max_length=1024)
    replace_item: Item | None = None

    @model_validator(mode='after')
    def fields_match(self):
        if not self.source.strip():
            raise ValueError('Enter an OBS source name.')
        if self.mode=='existing' and (self.kind is not None or self.url is not None):
            raise ValueError('Choose an existing OBS input.')
        if self.mode=='new' and (self.kind not in ADDABLE or self.replace_item is not None):
            raise ValueError('Choose a supported type for a new OBS input.')
        if self.mode=='new' and (self.kind=='browser_source') != bool(self.url):
            raise ValueError('Enter the URL for a browser source.')
        return self


class NewScene(Strict):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=150, pattern=r'^[^\x00-\x1f\x7f]+$')]
    collection: Name


class Visibility(Located):
    enabled: bool = Field(strict=True)
    confirm_program: bool = Field(default=False, strict=True)


class FilterChange(Visibility):
    name: Name
    expected: bool = Field(strict=True)
    confirm_shared: Literal[True]


class MaskChange(Located):
    mask_revision: Revision
    shape: Literal['off', 'oval', 'rounded', 'diamond', 'image']
    source: Name
    image: str | None = Field(default=None, max_length=4 * ((MAX_MASK_BYTES + 2) // 3))
    confirm_shared: Literal[True]


class VirtualCamera(Strict):
    expected: bool = Field(strict=True)
    active: bool = Field(strict=True)
    confirm: Literal[True]


def number(value):
    return value if type(value) in (int, float) and -1e12 <= value <= 1e12 else None


def status(value, field):
    val = value.get(field)
    return val if type(val) is bool else None


async def probe(call, method, data=None):
    try:
        return await call(method, data)
    except OBSRequestRejected:
        return {}


def requests_for(value):
    kinds = value.get('availableRequests')
    return set(item for item in kinds if isinstance(item, str)) if isinstance(kinds, list) else None


def open_obs(state):
    obs = state.obs
    socket = obs._connected_socket()

    async def call(method, data=None):
        return await obs_read(obs, socket, method, data)

    return call


async def collection_and_scenes(call):
    collection, scenes = await asyncio.gather(call('GetSceneCollectionList'), call('GetSceneList'))
    scene_names = [row['sceneName'] for row in scenes.get('scenes', [])
                   if isinstance(row, dict) and isinstance(row.get('sceneName'), str)][:200]
    name = collection.get('currentSceneCollectionName')
    program = scenes.get('currentProgramSceneName')
    if not isinstance(name, str) or not isinstance(program, str) or program not in scene_names:
        raise HTTPException(409, 'OBS could not verify the current scene collection. Refresh the source tools.')
    preview = scenes.get('currentPreviewSceneName')
    return name, program, preview if preview in scene_names else None, scene_names


def size_for(value):
    if type(value) in (int, float) and 0 < value <= 16384:
        return round(value, 2)
    return None


def geometry(transform):
    source_width, source_height = (size_for(transform.get(key)) for key in ('sourceWidth', 'sourceHeight'))
    x, y = (number(transform.get(key)) for key in ('positionX', 'positionY'))
    crops = {key: max(0,min(16383,transform.get(key,0))) if type(transform.get(key,0)) is int else 0
             for key in ('cropLeft', 'cropRight', 'cropTop', 'cropBottom')}
    width = size_for(abs(number(transform.get('width')) or 0))
    height = size_for(abs(number(transform.get('height')) or 0))
    if transform.get('boundsType') not in (None, 'OBS_BOUNDS_NONE'):
        width = size_for(transform.get('boundsWidth')) or width
        height = size_for(transform.get('boundsHeight')) or height
    rotation = number(transform.get('rotation')) or 0
    alignment = transform.get('alignment', 5)
    if (x is None or y is None or width is None or height is None or type(alignment) is not int
            or rotation % 360 or not -16384 <= x <= 16384 or not -16384 <= y <= 16384):
        return None
    return {'x':round(x-(0 if alignment & 1 else width if alignment & 2 else width/2), 2),
            'y':round(y-(0 if alignment & 4 else height if alignment & 8 else height/2), 2),
            'width':width, 'height':height, 'source_width':source_width, 'source_height':source_height,
            'crop_left':crops['cropLeft'], 'crop_right':crops['cropRight'], 'crop_top':crops['cropTop'], 'crop_bottom':crops['cropBottom']}


async def scene_items(call, scene):
    result = (await call('GetSceneItemList', {'sceneName':scene})).get('sceneItems')
    if not isinstance(result, list):
        raise HTTPException(409, 'OBS could not verify the scene’s sources. Refresh before making changes.')
    return [row for row in result if isinstance(row, dict) and type(row.get('sceneItemId')) is int
            and isinstance(row.get('sourceName'), str)][:MAX_ITEMS]


def normalized_item(row):
    transform = row.get('sceneItemTransform')
    transform = transform if isinstance(transform, dict) else {}
    group = row.get('isGroup') is True
    locked = row.get('sceneItemLocked') is True
    return {'id':row['sceneItemId'],'name':row['sourceName'],'kind':row.get('inputKind') or '',
            'enabled':status(row,'sceneItemEnabled'),'locked':locked,'group':group,
            'geometry':None if group else geometry(transform),'maskable':not group and has_video(row)}


def has_video(item):
    transform = item.get('sceneItemTransform')
    return (bool(item.get('inputKind')) and isinstance(transform,dict) and
            all(size_for(transform.get(key)) is not None for key in ('sourceWidth','sourceHeight')))


async def output_flags(call):
    stream, record, outputs, camera = await asyncio.gather(probe(call,'GetStreamStatus'), probe(call,'GetRecordStatus'),
        probe(call,'GetOutputList'), probe(call,'GetVirtualCamStatus'))
    streaming = status(stream,'outputActive')
    if stream.get('outputReconnecting') is True:
        streaming = True
    listed = outputs.get('outputs')
    other = any(isinstance(row,dict) and row.get('outputActive') is True and isinstance(row.get('outputFlags'),dict)
        and row['outputFlags'].get('OBS_OUTPUT_ENCODED') is True and row.get('outputKind')!='replay_buffer'
        for row in listed) if isinstance(listed,list) else False
    return streaming, status(record,'outputActive'), other, status(camera,'outputActive')


def revision(collection, scene, items):
    return fingerprint([collection,scene,[[row['sceneItemId'],row['sourceName'],row.get('sourceUuid'),
        row.get('sceneItemEnabled'),row.get('sceneItemLocked'),row.get('sceneItemIndex'),row.get('sceneItemTransform')]
        for row in items]])[:32]


async def scoped(call, body, *, offline=False, allow_program=False):
    collection, program, _, names = await collection_and_scenes(call)
    if body.scene not in names:
        raise HTTPException(409, 'That scene is no longer available in the current collection.')
    items, (streaming, recording, other_output, camera) = await asyncio.gather(scene_items(call, body.scene), output_flags(call))
    if revision(collection,body.scene,items)!=body.revision:
        raise HTTPException(409, 'The scene changed in OBS. Refresh its sources before applying changes.')
    output_in_use = streaming is not False or recording is not False or other_output or camera is True
    if offline and output_in_use:
        raise HTTPException(409, 'Stop active streams, recordings, and the virtual camera before changing this scene’s setup.')
    if not offline and (body.scene==program or output_in_use) and not allow_program:
        raise HTTPException(409, 'Confirm the change before affecting the OBS program or an active output.')
    return items


def item_in(items, identifier):
    item = next((row for row in items if row['sceneItemId']==identifier), None)
    if item is None:
        raise HTTPException(404, 'Refresh the scene and choose an available source.')
    return item


def address(body, item):
    return {'sceneName':body.scene, 'sceneItemId':item['sceneItemId']}


async def snapshot(state, selection):
    if state.obs.status != 'connected':
        return {'connected':False,'message':'Connect OBS in Streamer before setting up or inspecting sources.'}
    call = open_obs(state)
    scope, video, inputs, available, versions, stats, output = await asyncio.gather(collection_and_scenes(call),
        call('GetVideoSettings'), call('GetInputList'), probe(call,'GetInputKindList'), probe(call,'GetVersion'),
        probe(call,'GetStats'), output_flags(call))
    collection, program, preview, names = scope
    if selection is not None and selection not in names:
        raise HTTPException(404, 'That scene is no longer available. Refresh the OBS scene collection.')
    scene = selection or preview or program
    kinds = available.get('inputKinds')
    reported = {kind for kind in kinds if isinstance(kind,str)} if isinstance(kinds,list) else None
    supported = requests_for(versions)
    virtual_active = output[3]
    items = await scene_items(call,scene)
    return {'connected':True,'collection':collection,'scenes':names,'program':program,'preview':preview,'scene':scene,
            'streaming':output[0],'recording':output[1],'other_output':output[2],
            'revision':revision(collection,scene,items),
            'canvas':{'width':size_for(video.get('baseWidth')),'height':size_for(video.get('baseHeight'))},
            'items':[normalized_item(item) for item in items],
            'inputs':[{'name':row['inputName'],'kind':row.get('inputKind') or ''} for row in inputs.get('inputs', [])
                      if isinstance(row,dict) and isinstance(row.get('inputName'),str)][:200],
            'addable':[{'kind':kind,'label':label,'category':category} for kind,(label,category) in ADDABLE.items()
                       if reported is not None and kind in reported],
            'performance':{field:number(stats.get(key)) for field,key in
                [('fps','activeFps'),('cpu','cpuUsage'),('render_ms','averageFrameRenderTime'),
                 ('skipped_frames','outputSkippedFrames'),('missed_frames','renderSkippedFrames')]},
            'virtual_camera':{'active':virtual_active,
                'controls':virtual_active is not None and
                    (supported is None or {'StartVirtualCam','StopVirtualCam'}<=supported),
                'supported':None if supported is None else 'GetVirtualCamStatus' in supported},
            'spout':None if reported is None else bool(reported & SPOUT_KINDS)}


def target_url(url, obs):
    try:
        parsed = urlsplit(url)
        port = parsed.port
        secure = parsed.scheme=='https'
        local = parsed.scheme=='http' and parsed.hostname in {'127.0.0.1', '::1', 'localhost'} and port==8765
        if (not (secure or local) or not parsed.hostname or parsed.username or parsed.password
                or '\\' in url or any(ord(char) < 33 for char in url)):
            raise ValueError
        if local and getattr(obs, 'host', '127.0.0.1') not in {'127.0.0.1', 'localhost', '::1'}:
            raise HTTPException(422, 'Use an HTTPS source URL that the OBS computer can open.')
        return parsed.geturl()
    except ValueError:
        raise HTTPException(422, 'Use an HTTPS page or a local Mymio Browser Source URL.') from None


@router.get('')
async def read_sources(request: Request, scene: Name | None = None):
    return JSONResponse(await snapshot(workstation(request),scene),headers={'Cache-Control':'no-store'})


@router.get('/preview')
async def preview_scene(scene: Name, request: Request):
    call = open_obs(workstation(request))
    _, _, _, scenes = await collection_and_scenes(call)
    if scene not in scenes:
        raise HTTPException(404, 'Choose an available scene to preview.')
    result = await call('GetSourceScreenshot', {'sourceName':scene,'imageFormat':'jpg','imageWidth':640,'imageCompressionQuality':65})
    image = result.get('imageData')
    if isinstance(image,str) and len(image) <= 700000:
        mime,_,encoded = image.partition(',')
        if mime in ('data:image/jpeg;base64','data:image/jpg;base64'):
            try:
                data = base64.b64decode(encoded,validate=True)
                if data.startswith(b'\xff\xd8\xff'):
                    return Response(data,media_type='image/jpeg',headers={'Cache-Control':'no-store'})
            except binascii.Error:
                pass
    raise HTTPException(502, 'OBS did not return a usable preview for this scene.')


@router.get('/check')
async def check_source(scene: Name, item: Annotated[int, Query(ge=0, le=2**31-1)], request: Request):
    call = open_obs(workstation(request))
    _, _, _, names = await collection_and_scenes(call)
    if scene not in names:
        raise HTTPException(404, 'Choose an available scene to check its source.')
    row = item_in(await scene_items(call,scene), item)
    source = {'sourceName':row['sourceName']}
    active,filters = await asyncio.gather(probe(call,'GetSourceActive',source),probe(call,'GetSourceFilterList',source))
    listed = filters.get('filters')
    return JSONResponse({'item':normalized_item(row),'active':status(active,'videoActive'),
        'showing':status(active,'videoShowing'),'filters':[
           {'name':row['filterName'],'enabled':row['filterEnabled']} for row in listed[:40]
           if isinstance(row,dict) and isinstance(row.get('filterName'),str) and type(row.get('filterEnabled')) is bool]
        if isinstance(listed,list) else None},headers={'Cache-Control':'no-store'})


@router.post('/properties')
async def show_properties(body: Located, request: Request):
    state = workstation(request,True)
    async with state.obs.commands:
        call = open_obs(state)
        item = item_in(await scoped(call,body,allow_program=True),body.item)
        if not item.get('inputKind'):
            raise HTTPException(409, 'Choose an individual OBS input to open its settings.')
        await call('OpenInputPropertiesDialog',{'inputName':item['sourceName']})
    return {'opened':True}


@router.post('/filters-dialog')
async def show_filters(body: Located, request: Request):
    state = workstation(request,True)
    async with state.obs.commands:
        call = open_obs(state)
        item = item_in(await scoped(call,body,allow_program=True),body.item)
        if not item.get('inputKind'):
            raise HTTPException(409, 'Choose an individual OBS input to open its filters.')
        try:
            await call('OpenInputFiltersDialog',{'inputName':item['sourceName']})
        except OBSRequestRejected:
            raise HTTPException(409, 'Open Filters from the source context menu in your version of OBS.') from None
    return {'opened':True}


def mask_png(shape, image):
    from PIL import Image, ImageDraw, UnidentifiedImageError

    if shape == 'image':
        try:
            source = base64.b64decode(image or '', validate=True)
            if not source or len(source) > MAX_MASK_BYTES:
                raise ValueError
            with Image.open(BytesIO(source), formats=['PNG']) as opened:
                if min(opened.size) < 16 or max(opened.size) > 2048 or getattr(opened, 'n_frames', 1) != 1:
                    raise ValueError
                alpha = opened.convert('RGBA').getchannel('A')
                if alpha.getextrema() == (255,255):
                    alpha = opened.convert('L')
                minimum, maximum = alpha.getextrema()
                if minimum == maximum:
                    raise ValueError
        except (OSError, ValueError, Image.DecompressionBombError, UnidentifiedImageError):
            raise HTTPException(422, 'Use one PNG up to 2 MB and 2048 pixels per side with a visible shape and transparent or dark surroundings.') from None
    else:
        if image is not None:
            raise HTTPException(422, 'Choose an image mask before selecting a PNG.')
        alpha = Image.new('L', (768,768), 0)
        draw = ImageDraw.Draw(alpha)
        if shape == 'oval':
            draw.ellipse((4,4,763,763), fill=255)
        elif shape == 'rounded':
            draw.rounded_rectangle((4,4,763,763), radius=134, fill=255)
        else:
            draw.polygon(((383,4),(763,383),(383,763),(4,383)), fill=255)
        alpha = alpha.resize((512,512), Image.Resampling.LANCZOS)
    mask = Image.new('RGBA', alpha.size, (255,255,255,0))
    mask.putalpha(alpha)
    output = BytesIO()
    mask.save(output, 'PNG')
    return output.getvalue()


def save_mask(root, shape, data):
    root.mkdir(parents=True, exist_ok=True)
    name = f'{shape}-{hashlib.sha256(data).hexdigest()}.png'
    path = root / name
    if not path.exists():
        with NamedTemporaryFile(dir=root, delete=False) as temporary:
            staging = Path(temporary.name)
            temporary.write(data)
        try:
            staging.replace(path)
        finally:
            staging.unlink(missing_ok=True)
    return path


async def mask_snapshot(call, state, item):
    source = {'sourceName':item['sourceName']}
    listing, version, kinds = await asyncio.gather(probe(call,'GetSourceFilterList',source),
        probe(call,'GetVersion'), probe(call,'GetSourceFilterKindList'))
    filters = listing.get('filters')
    filter_kinds = kinds.get('sourceFilterKinds')
    kind = next((kind for kind in MASK_KINDS if kind in filter_kinds),None) if isinstance(filter_kinds,list) else None
    if not isinstance(filter_kinds,list):
        defaults = await probe(call,'GetSourceFilterDefaultSettings',{'filterKind':MASK_KINDS[-1]})
        if isinstance(defaults.get('defaultFilterSettings'),dict):
            kind = MASK_KINDS[-1]
    supported = requests_for(version)
    required = {'GetSourceFilterList','CreateSourceFilter','SetSourceFilterSettings','SetSourceFilterEnabled'}
    available = isinstance(filters,list) and (supported is None or required <= supported) and kind is not None
    current = next((row for row in filters if isinstance(row,dict) and row.get('filterName')==MASK_NAME),None) if isinstance(filters,list) else None
    settings = current.get('filterSettings') if current else None
    file = settings.get('image_path') if isinstance(settings,dict) else None
    root = state.store.root / 'obs-masks'
    path = Path(file) if isinstance(file,str) and len(file) <= 2048 else None
    managed = (current is not None and current.get('filterKind') in MASK_KINDS and path is not None and
               path.parent == root and path.suffix == '.png' and settings.get('type') == 'mask_alpha_filter.effect')
    reason = None
    if not available:
        reason = 'This OBS version could not confirm support. Open Filters in OBS and add Image Mask/Blend.'
    elif current and not managed:
        reason = 'An OBS filter already uses the Mymio Image Mask name. Rename it in OBS to keep both filters.'
    return {'available':reason is None, 'message':reason,'enabled':bool(managed and current.get('filterEnabled') is True),
            'shape':path.stem.split('-',1)[0] if managed else None, 'managed':bool(managed),'kind':kind,
            'revision':fingerprint([source, item.get('sourceUuid'), current])[:32]}


@router.get('/mask')
async def read_mask(scene: Name, item: Annotated[int, Query(ge=0, le=2**31-1)], request: Request):
    state = workstation(request)
    call = open_obs(state)
    _, _, _, names = await collection_and_scenes(call)
    if scene not in names:
        raise HTTPException(404, 'Choose an available OBS scene.')
    row = item_in(await scene_items(call,scene),item)
    if not has_video(row):
        raise HTTPException(409, 'Choose an individual OBS source with video.')
    return await mask_snapshot(call,state,row)


@router.put('/mask')
async def update_mask(body: MaskChange, request: Request):
    state = workstation(request,True)
    data = await asyncio.to_thread(mask_png,body.shape,body.image) if body.shape != 'off' else None
    async with state.obs.commands:
        call = open_obs(state)
        item = item_in(await scoped(call,body,offline=True),body.item)
        if item['sourceName'] != body.source or not has_video(item):
            raise HTTPException(409, 'Choose the same video source before applying a mask.')
        current = await mask_snapshot(call,state,item)
        if not current['available'] or current['revision'] != body.mask_revision:
            raise HTTPException(409, current['message'] or 'The mask changed in OBS. Refresh it before applying your changes.')
        address = {'sourceName':body.source, 'filterName':MASK_NAME}
        if data is not None:
            path = await asyncio.to_thread(save_mask,state.store.root / 'obs-masks',body.shape,data)
            settings = {'image_path':str(path),'type':'mask_alpha_filter.effect','stretch':True}
            if not current['managed']:
                await call('CreateSourceFilter',{**address,'filterKind':current['kind'],'filterSettings':settings})
            else:
                await call('SetSourceFilterSettings',{**address,'filterSettings':settings,'overlay':True})
                if not current['enabled']:
                    await call('SetSourceFilterEnabled',{**address,'filterEnabled':True})
        elif current['enabled']:
            await call('SetSourceFilterEnabled',{**address,'filterEnabled':False})
        return await mask_snapshot(call,state,item)


@router.post('/scene')
async def create_scene(body: NewScene, request: Request):
    state = workstation(request,True)
    async with state.obs.commands:
        call = open_obs(state)
        collection, _, _, scenes = await collection_and_scenes(call)
        if body.collection!=collection or body.name in scenes:
            raise HTTPException(409, 'Refresh the collection or choose a name that is not already in use.')
        await call('CreateScene', {'sceneName':body.name})
    return await snapshot(state,body.name)


@router.post('/source')
async def add_source(body: Add, request: Request):
    state = workstation(request,True)
    async with state.obs.commands:
        call = open_obs(state)
        items = await scoped(call,body,offline=True)
        inputs = (await call('GetInputList')).get('inputs',[])
        names = {row['inputName'] for row in inputs if isinstance(row,dict) and isinstance(row.get('inputName'),str)}
        scene = {'sceneName':body.scene}
        if body.mode=='new':
            if body.source in names:
                raise HTTPException(409, 'An input with that name already exists. Reuse it or choose a new name.')
            if body.kind not in (await call('GetInputKindList')).get('inputKinds',[]):
                raise HTTPException(409, 'This source type is unavailable in the connected OBS build.')
            settings = {}
            if body.kind=='browser_source':
                video = await call('GetVideoSettings')
                settings = {'url':target_url(body.url,state.obs),'width':size_for(video.get('baseWidth')) or 1280,
                            'height':size_for(video.get('baseHeight')) or 720,'shutdown':True}
            await call('CreateInput',{**scene,'inputName':body.source,'inputKind':body.kind,
                'inputSettings':settings,'sceneItemEnabled':False})
        else:
            if body.source not in names:
                raise HTTPException(404, 'The input is no longer available in OBS. Refresh the input list.')
            if body.replace_item is None:
                await call('CreateSceneItem',{**scene,'sourceName':body.source,'sceneItemEnabled':False})
            else:
                await replace_source(call,scene,items,body)
    return await snapshot(state,body.scene)


async def replace_source(call, scene, items, body):
    previous = item_in(items,body.replace_item)
    original = address(body,previous)
    transform = previous.get('sceneItemTransform')
    if (previous.get('sceneItemLocked') is True or previous.get('isGroup') is True or body.source==previous['sourceName']
            or not isinstance(transform,dict) or type(previous.get('sceneItemIndex')) is not int
            or status(previous,'sceneItemEnabled') is None):
        raise HTTPException(409, 'Choose an unlocked individual source and a different OBS input.')
    new = (await call('CreateSceneItem',{**scene,'sourceName':body.source,'sceneItemEnabled':False})).get('sceneItemId')
    if type(new) is not int or any(item['sceneItemId']==new for item in items):
        raise HTTPException(502, 'OBS could not confirm the replacement item. Check the scene before trying again.')
    target = {**scene,'sceneItemId':new}
    values = {key:transform[key] for key in TRANSFORM if key in transform}
    try:
        await call('SetSceneItemTransform',{**target,'sceneItemTransform':values})
        await call('SetSceneItemIndex',{**target,'sceneItemIndex':previous['sceneItemIndex']})
        if previous['sceneItemEnabled']:
            await call('SetSceneItemEnabled',{**original,'sceneItemEnabled':False})
            await call('SetSceneItemEnabled',{**target,'sceneItemEnabled':True})
    except HTTPException:
        rollback_failed = False
        if previous['sceneItemEnabled']:
            try:
                await call('SetSceneItemEnabled',{**original,'sceneItemEnabled':True})
            except HTTPException:
                rollback_failed = True
        try:
            await call('RemoveSceneItem',target)
        except HTTPException:
            rollback_failed = True
        if rollback_failed:
            raise HTTPException(409, 'OBS could not confirm the replacement rollback. Check both scene items in OBS.') from None
        raise


@router.post('/layout')
async def layout_source(body: Layout, request: Request):
    state = workstation(request,True)
    async with state.obs.commands:
        call = open_obs(state)
        item = item_in(await scoped(call,body,offline=True),body.item)
        current = normalized_item(item)
        geometry = current['geometry']
        if current['locked'] or geometry is None:
            raise HTTPException(409, 'Unlock this source in OBS or choose an unrotated individual source.')
        sw, sh = geometry['source_width'], geometry['source_height']
        if ((body.crop_left or body.crop_right) and (not sw or body.crop_left+body.crop_right > sw-2)
                or (body.crop_top or body.crop_bottom) and (not sh or body.crop_top+body.crop_bottom > sh-2)):
            raise HTTPException(422, 'Use crop margins that leave at least two pixels of the source visible.')
        await call('SetSceneItemTransform',{**address(body,item),'sceneItemTransform':{
            'positionX':body.x,'positionY':body.y,'alignment':5,'boundsType':'OBS_BOUNDS_SCALE_INNER',
            'boundsAlignment':0,'boundsWidth':body.width,'boundsHeight':body.height,
            'cropLeft':body.crop_left,'cropRight':body.crop_right,'cropTop':body.crop_top,'cropBottom':body.crop_bottom}})
    return await snapshot(state,body.scene)


@router.post('/visibility')
async def set_visibility(body: Visibility, request: Request):
    state = workstation(request,True)
    async with state.obs.commands:
        call = open_obs(state)
        item = item_in(await scoped(call,body,allow_program=body.confirm_program),body.item)
        if item.get('sceneItemLocked') is True:
            raise HTTPException(409, 'Unlock this source in OBS before changing its visibility.')
        await call('SetSceneItemEnabled',{**address(body,item),'sceneItemEnabled':body.enabled})
    return await snapshot(state,body.scene)


@router.post('/filter')
async def set_filter(body: FilterChange,request: Request):
    state = workstation(request,True)
    async with state.obs.commands:
        call = open_obs(state)
        item = item_in(await scoped(call,body,allow_program=body.confirm_program),body.item)
        source = {'sourceName':item['sourceName']}
        listing = (await call('GetSourceFilterList',source)).get('filters',[])
        active = next((row.get('filterEnabled') for row in listing
                       if isinstance(row,dict) and row.get('filterName')==body.name),None)
        if active is not body.expected:
            raise HTTPException(409, 'The source filter changed in OBS. Check its current state again.')
        await call('SetSourceFilterEnabled',{**source,'filterName':body.name,'filterEnabled':body.enabled})
    return {'enabled':body.enabled}


@router.post('/virtual-camera')
async def virtual_camera(body: VirtualCamera, request: Request):
    state = workstation(request,True)
    async with state.obs.commands:
        call = open_obs(state)
        current = status(await probe(call,'GetVirtualCamStatus'),'outputActive')
        if current is None or current is not body.expected:
            raise HTTPException(409, 'OBS could not verify the current virtual camera state. Check its Controls dock.')
        if current is not body.active:
            await call('StartVirtualCam' if body.active else 'StopVirtualCam')
        for _ in range(6):
            active = status(await probe(call,'GetVirtualCamStatus'),'outputActive')
            if active is body.active:
                return {'active':active}
            await asyncio.sleep(.13)
    raise HTTPException(409, 'OBS did not confirm the new virtual camera state. Check its Controls dock.')

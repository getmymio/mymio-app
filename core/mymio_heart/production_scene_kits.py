"""Plan and stage scene layouts using OBS's own inputs and canvases."""
from __future__ import annotations

import asyncio
import base64
import binascii
from html import escape
import re
from typing import Annotated, Literal
from urllib.parse import urlencode
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import HTMLResponse
from pydantic import Field, StringConstraints, field_validator

from .obs import OBSRequestRejected
from .playback_receipts import source_config
from .production_portrait import Layouts, Pair, PROFILE
from .production_portrait import call as call_portrait
from .launchpad_network import desktop
from .request_receipts import fingerprint
from .stream_intelligence import Strict, commit


BASE = '/api/production/scene-kits'
LOCAL = 'http://127.0.0.1:8765'
KEY = 'obs_scene_kit_receipts'
router = APIRouter(prefix=BASE, tags=['OBS scene kits'])
Theme = Literal['broadcast','interview','minimal']
Role = Literal['starting','gameplay','interview','break']
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)]
Accent = Annotated[str, StringConstraints(pattern=r'^#[a-fA-F0-9]{6}$')]
LABELS = {'starting':'Starting soon','gameplay':'Gameplay','interview':'Interview','break':'Be right back'}
THEMES = {
    'broadcast':['starting','gameplay','interview','break'],
    'interview':['starting','interview','break'],
    'minimal':['starting','gameplay','break'],
}


class KitDraft(Strict):
    title: str = Field(min_length=1,max_length=48)
    theme: Theme
    accent: Accent = '#26b595'
    camera: Name | None = None
    content: Name | None = None
    alerts: bool = True
    portrait_canvas: Name | None = None

    @field_validator('title')
    @classmethod
    def title_text(cls, value):
        value = ' '.join(value.split())
        if not value:
            raise ValueError('Give this scene kit a name.')
        return value


class StageKit(KitDraft):
    preview_id: str = Field(pattern=r'^[a-f0-9]{32}$')


def local(request: Request, changing=False):
    if not desktop(request) or changing and request.headers.get('x-mymio-production-tools') != '1':
        raise HTTPException(403,'Open Scene Kits on the Mymio computer.')
    return request.app.state


def show_art(theme, role, accent, title):
    label = LABELS[role]
    background, ink = {'broadcast':('#131e24','#effaf6'),'interview':('#20191c','#ffece2'),
                       'minimal':('#eeeae0','#242725')}[theme]
    full = role in ('starting','break')
    body = f'<main><div>{escape(title)}</div><h1>{label}</h1></main>' if full else '<main aria-hidden="true"></main>'
    return (
        '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        f'<title>{label}</title><style>'
        f''':root{{--base:{background};--ink:{ink};--accent:{accent};container-type:size;}}
        html,body{{width:100%;height:100%;margin:0;overflow:hidden}}
        body{{font-family:system-ui,sans-serif;color:var(--ink);background:var(--base)}}
        main{{box-sizing:border-box;position:absolute;inset:4%;padding:7%;border:1px solid color-mix(in srgb,var(--accent) 70%,transparent)}}
        main::before{{content:"";position:absolute;top:-2px;left:0;width:16%;height:4px;background:var(--accent)}}
        main::after{{content:"";position:absolute;bottom:-2px;right:0;width:16%;height:4px;background:var(--accent)}}
        main div{{font-size:clamp(12px,3cqw,76px);font-weight:650;color:var(--accent);letter-spacing:.12em;text-transform:uppercase;overflow-wrap:anywhere}}
        h1{{font-size:clamp(24px,9cqw,230px);font-weight:720;letter-spacing:-.065em;line-height:.92;margin:10% 0 0;max-width:12ch}}
        </style>{body}</html>'''
    )


async def read_obs(state):
    obs = state.obs
    socket = obs._connected_socket()
    async def call(method, data=None):
        return await obs._request(socket,method,data or {},'OBS could not check the scene kit setup.')

    collection, sources, settings, main = await asyncio.gather(call('GetSceneCollectionList'), call('GetInputList'),
                                                               call('GetVideoSettings'),call('GetSceneList'))
    controls = {'collection':collection.get('currentSceneCollectionName'),'program':main.get('currentProgramSceneName'),
                'inputs':sources.get('inputs',[]),'main':{'width':settings.get('baseWidth'),'height':settings.get('baseHeight')},
                'names':[row['sceneName'] for row in main.get('scenes',[]) if isinstance(row.get('sceneName'),str)],
                'portrait':[]}
    if not controls['collection'] or not all(type(controls['main'][key]) is int and 0<controls['main'][key]<=8192 for key in ('width','height')):
        raise HTTPException(409,'OBS could not identify the current collection or canvas.')
    try:
        canvases = (await call('GetCanvasList')).get('canvases',[])
    except OBSRequestRejected:
        canvases = []
    for canvas in canvases:
        video = canvas.get('canvasVideoSettings') or {}
        width,height=video.get('baseWidth'),video.get('baseHeight')
        identifier=canvas.get('canvasUuid')
        if (type(width) is int and type(height) is int and 0<width<height<=8192
                and isinstance(identifier,str) and not (canvas.get('canvasFlags') or {}).get('MAIN')):
            controls['portrait'].append({'id':identifier,'name':canvas.get('canvasName') or 'Portrait','width':width,'height':height})
    return controls,call,socket


def source_choices(controls):
    return [{'name':row['inputName'],'kind':row.get('inputKind','')} for row in controls['inputs']
            if isinstance(row.get('inputName'),str)]


def proposal(draft, controls):
    available = {row['name'] for row in source_choices(controls)}
    if any(name not in available for name in (draft.camera,draft.content) if name):
        raise HTTPException(409,'An OBS input changed. Refresh the source list, then choose a source again.')
    if draft.camera and draft.camera == draft.content:
        raise HTTPException(422,'Choose different sources for camera and content, or leave one slot blank.')
    portrait = next((row for row in controls['portrait'] if row['id']==draft.portrait_canvas),None)
    if draft.portrait_canvas and not portrait:
        raise HTTPException(409,'OBS no longer reports the selected portrait canvas.')
    scenes = [{'name':f'{draft.title} · {LABELS[role]}'+(' · Portrait' if mode=='portrait' else ''),
               'role':role,'orientation':mode, 'width':canvas['width'],'height':canvas['height'],
               'canvas':canvas.get('id'),
               'camera':role in ('gameplay','interview') and bool(draft.camera),
               'content':role in ('gameplay','interview') and bool(draft.content)}
              for mode,canvas in [('landscape',controls['main']),*([('portrait',portrait)] if portrait else [])]
              for role in THEMES[draft.theme]]
    duplicates = set(controls['names']) & {row['name'] for row in scenes}
    if duplicates:
        raise HTTPException(409,'Some kit scenes already exist. Choose a different kit name to stage a new copy.')
    for scene in scenes:
        camera,content=source_boxes(scene)
        scene['camera_box']=camera
        scene['content_box']=content
    token = fingerprint([draft.model_dump(),controls['collection'],scenes,
                         sorted((row.get('inputName',''),row.get('inputUuid','')) for row in controls['inputs'])])[:32]
    return {'preview_id':token,'collection':controls['collection'],'scenes':scenes}


def _scene_spec(row):
    return {'sceneUuid':row['uuid']} if row.get('uuid') else {'sceneName':row['name'],
        **({'canvasUuid':row['canvas']} if row.get('canvas') else {})}


def _source_spec(row):
    return {'sourceUuid':row['inputUuid']} if row.get('inputUuid') else {'sourceName':row['inputName']}


def _scene_as_source(scene):
    if scene.get('uuid'):
        return {'sourceUuid':scene['uuid']}
    return {'sourceName':scene['name'],**({'canvasUuid':scene['canvas']} if scene.get('canvas') else {})}


async def _visible(call, scene):
    result=await call('GetSourceActive',_scene_as_source(scene))
    return result.get('videoActive') is not False or result.get('videoShowing') is not False


def source_boxes(scene):
    wide = scene['orientation']=='landscape'
    camera, content = scene['camera'], scene['content']
    if not (camera or content):
        return None,None
    if camera and content:
        if scene['role']=='gameplay':
            return ((.72,.67,.25,.29),(.04,.05,.92,.90)) if wide else ((.09,.67,.82,.25),(.045,.06,.91,.57))
        return ((.55,.09,.40,.80),(.05,.09,.47,.80)) if wide else ((.06,.55,.88,.39),(.06,.07,.88,.44))
    main = (.05,.07,.90,.86)
    return main if camera else None, main if content else None


async def transform(call, scene, item, rectangle):
    width,height=scene['width'],scene['height']
    x,y,w,h=rectangle
    await call('SetSceneItemTransform',{**_scene_spec(scene),'sceneItemId':item,
        'sceneItemTransform':{'positionX':round(x*width),'positionY':round(y*height),'alignment':5,
            'boundsAlignment':0,'boundsWidth':round(w*width),'boundsHeight':round(h*height),
            'boundsType':'OBS_BOUNDS_SCALE_INNER'}})


async def add_browser(call, scene, name, url, *, audio=False):
    result = await call('CreateInput',{**_scene_spec(scene),'inputName':name,'inputKind':'browser_source',
        'sceneItemEnabled':True,'inputSettings':{'url':url,'width':scene['width'],'height':scene['height'],
        'reroute_audio':audio,'shutdown':False}})
    return {'inputName':name,'inputUuid':result.get('inputUuid')}


def scene_stamp(items):
    changing = {'width','height','sourceWidth','sourceHeight'}
    return fingerprint([{**{k:v for k,v in row.items() if k!='sceneItemTransform'},
        'sceneItemTransform':{k:v for k,v in (row.get('sceneItemTransform') or {}).items() if k not in changing}}
        for row in items])


async def _rollback(call, finished):
    kept=[]
    for scene in reversed(finished):
        try:
            if not await _visible(call,scene):
                await call('RemoveScene',_scene_spec(scene))
            else:
                kept.append(scene['name'])
        except HTTPException:
            kept.append(scene['name'])
    return kept


async def stage(state, body):
    draft = KitDraft.model_validate(body.model_dump(exclude={'preview_id'}))
    obs=state.obs
    async with obs.commands:
        controls,call,socket=await read_obs(state)
        preview=proposal(draft,controls)
        if body.preview_id != preview['preview_id']:
            raise HTTPException(409,'OBS changed since the preview. Review the updated scene kit before staging it.')
        portrait = next((row for row in controls['portrait'] if row['id']==draft.portrait_canvas),None)
        pair_supported = False
        if portrait and 360<=portrait['width']<=2160 and 640<=portrait['height']<=3840:
            try:
                await call_portrait(obs,socket,'current_scene',{'width':portrait['width'],'height':portrait['height']})
                pair_supported = True
            except HTTPException:
                pass
        created,tag=[],uuid4().hex[:10]
        sources={row['inputName']:row for row in controls['inputs'] if isinstance(row.get('inputName'),str)}
        alert_url=LOCAL+'/live/overlay/'
        token=source_config(state.store).get('token')
        if token:
            alert_url += '#playback='+token
        alerts=None
        added_pairs=[]
        try:
            if draft.alerts:
                # Reuse a locally configured alert source before creating another audio instance.
                browser_sources = [row for row in sources.values() if row.get('inputKind')=='browser_source']
                for row in browser_sources[:32]:
                    spec={'inputUuid':row['inputUuid']} if row.get('inputUuid') else {'inputName':row['inputName']}
                    result=await call('GetInputSettings',spec)
                    address=(result.get('inputSettings') or {}).get('url','')
                    if isinstance(address,str) and re.fullmatch(r'https?://(?:127\.0\.0\.1|localhost|mymio\.localhost|mymio\.local)(?::\d+)?/live/overlay/(?:#playback=[a-f0-9]+)?',address):
                        alerts=row
                        break
            for index,scene in enumerate(preview['scenes']):
                result=await call('CreateScene',{'sceneName':scene['name'],**({'canvasUuid':scene['canvas']} if scene['canvas'] else {})})
                scene={**scene,'uuid':result.get('sceneUuid')}
                created.append(scene)
                if await _visible(call,scene):
                    raise HTTPException(409,'OBS is showing a draft scene. Switch away from it before staging again.')
                art=LOCAL+BASE+'/art?'+urlencode(dict(theme=draft.theme,role=scene['role'],accent=draft.accent,title=draft.title))
                await add_browser(call,scene,f'Mymio Kit {tag} Art {index+1}',art)
                camera,content=source_boxes(scene)
                for box,name in ((content,draft.content),(camera,draft.camera)):
                    if box and name:
                        result=await call('CreateSceneItem',{**_scene_spec(scene),**_source_spec(sources[name]),'sceneItemEnabled':True})
                        await transform(call,scene,result['sceneItemId'],box)
                # A shared OBS input gives both canvases the same donation player.
                if draft.alerts and scene['role'] in ('gameplay','interview'):
                    if not alerts:
                        alerts=await add_browser(call,scene,f'Mymio Kit {tag} Alerts',alert_url,audio=True)
                    else:
                        result=await call('CreateSceneItem',{**_scene_spec(scene),**_source_spec(alerts),'sceneItemEnabled':True})
                        await transform(call,scene,result['sceneItemId'],(0,0,1,1))
                scene['stamp']=scene_stamp((await call('GetSceneItemList',_scene_spec(scene)))['sceneItems'])
            with state.store.lock:
                receipts=state.store.data.get(KEY,[])
                changes={}
                if pair_supported:
                    layout=Layouts.model_validate(state.store.data.get(PROFILE,{}))
                    if (not layout.pairs or (layout.width,layout.height)==(portrait['width'],portrait['height'])):
                        by_role={scene['role']:scene['name'] for scene in created if scene['orientation']=='portrait'}
                        added_pairs=[Pair(landscape=scene['name'],portrait=by_role[scene['role']]).model_dump()
                            for scene in created if scene['orientation']=='landscape']
                        if len(layout.pairs)+len(added_pairs)<=40:
                            changes[PROFILE]={'width':portrait['width'],'height':portrait['height'],
                                'pairs':[*(pair.model_dump() for pair in layout.pairs),*added_pairs]}
                        else:
                            added_pairs=[]
                receipt={'id':uuid4().hex,'title':draft.title,'collection':controls['collection'],'scenes':created,
                         'pairs':added_pairs}
                commit(state.store,**{KEY:[receipt,*receipts][:12],**changes})
        except asyncio.CancelledError:
            await _rollback(call, created)
            raise
        except (HTTPException, OSError, KeyError, TypeError, ValueError) as error:
            kept=await _rollback(call, created)
            if kept:
                raise HTTPException(409,'OBS could not finish staging. Check these possible draft scenes before trying again: '+', '.join(kept)) from None
            if isinstance(error, HTTPException):
                raise
            raise HTTPException(502,'Mymio could not save the kit. Check OBS and try staging a new preview.') from None
        return receipt


@router.get('')
async def options(request: Request):
    state=local(request)
    receipts=state.store.data.get(KEY,[])
    if state.obs.status!='connected':
        return {'connected':False,'sources':[],'portraits':[],'installed':receipts}
    controls,_,_=await read_obs(state)
    return {'connected':True,'sources':source_choices(controls),'portraits':controls['portrait'],
            'collection':controls['collection'],'program':controls['program'],'installed':receipts}


@router.post('/preview')
async def preview_kit(draft:KitDraft,request:Request):
    controls,_,_=await read_obs(local(request,True))
    return proposal(draft,controls)


@router.post('/stage')
async def stage_kit(body:StageKit,request:Request):
    return await stage(local(request,True),body)


def _receipt(state, identifier):
    receipt=next((row for row in state.store.data.get(KEY,[]) if row['id']==identifier),None)
    if not receipt:
        raise HTTPException(404,'That staged scene kit is no longer available.')
    return receipt


def _save_removed_scenes(state, receipt, removed):
    remaining=[scene for scene in receipt['scenes'] if scene['name'] not in removed]
    pairs_removed=[pair for pair in receipt['pairs'] if pair['landscape'] in removed or pair['portrait'] in removed]
    own_pairs=[pair for pair in receipt['pairs'] if pair not in pairs_removed]
    with state.store.lock:
        receipts=[row for row in state.store.data.get(KEY,[]) if row['id']!=receipt['id']]
        if remaining:
            receipts.insert(0,{**receipt,'scenes':remaining,'pairs':own_pairs})
        changes={KEY:receipts}
        if pairs_removed:
            layout=Layouts.model_validate(state.store.data.get(PROFILE,{}))
            kept=[pair.model_dump() for pair in layout.pairs if pair.model_dump() not in pairs_removed]
            changes[PROFILE]={**layout.model_dump(),'pairs':kept}
        commit(state.store,**changes)


@router.delete('/{identifier}')
async def remove_kit(identifier:str,request:Request):
    state=local(request,True)
    async with state.obs.commands:
        receipt=_receipt(state,identifier)
        controls,call,_=await read_obs(state)
        if controls['collection']!=receipt['collection']:
            raise HTTPException(409,'Switch to this kit’s OBS scene collection before undoing it.')
        for scene in receipt['scenes']:
            items=(await call('GetSceneItemList',_scene_spec(scene)))['sceneItems']
            if await _visible(call,scene):
                raise HTTPException(409,'Switch away from the kit in program and preview before undoing it.')
            if scene_stamp(items)!=scene['stamp']:
                raise HTTPException(409,'This kit has OBS edits. Keep it or remove the edited scenes in OBS.')
        # A staged scene may have been added as a nested source in another off-air scene.
        names={row['name'] for row in receipt['scenes']}
        scene_collections=[({},controls['names'])]
        for canvas in controls['portrait']:
            scope={'canvasUuid':canvas['id']}
            listing=await call('GetSceneList',scope)
            scene_collections.append((scope,[row.get('sceneName') for row in listing.get('scenes',[])]))
        for scope,scene_names in scene_collections:
            for name in (value for value in scene_names if isinstance(value,str) and value not in names):
                rows=(await call('GetSceneItemList',{'sceneName':name,**scope})).get('sceneItems',[])
                if any(row.get('sourceName') in names for row in rows):
                    raise HTTPException(409,'Another scene uses this kit. Remove that reference in OBS before undoing the kit.')
        removed=set()
        try:
            for scene in reversed(receipt['scenes']):
                if await _visible(call,scene):
                    raise HTTPException(409,'OBS began showing a kit scene during undo. Leave the scene before continuing.')
                await call('RemoveScene',_scene_spec(scene))
                removed.add(scene['name'])
        finally:
            if removed:
                _save_removed_scenes(state,receipt,removed)
    return {'removed':identifier}


@router.get('/frame/{identifier}/{index}')
async def staged_frame(identifier:str,index:int,request:Request):
    state=local(request)
    receipt=_receipt(state,identifier)
    if not 0<=index<len(receipt['scenes']):
        raise HTTPException(404,'Choose a staged scene to preview.')
    controls,call,_=await read_obs(state)
    if controls['collection']!=receipt['collection']:
        raise HTTPException(409,'Open this kit’s original OBS collection to preview it.')
    scene=receipt['scenes'][index]
    spec=_scene_as_source(scene)
    result=await call('GetSourceScreenshot',{**spec,'imageFormat':'jpg','imageWidth':600,'imageHeight':600,
                                            'imageCompressionQuality':75})
    encoded=result.get('imageData','')
    if not isinstance(encoded,str) or not encoded.startswith(('data:image/jpeg;base64,','data:image/jpg;base64,')) or len(encoded)>1_048_576:
        raise HTTPException(502,'OBS did not provide a preview for this scene.')
    try:
        image=base64.b64decode(encoded.split(',',1)[1],validate=True)
    except binascii.Error:
        raise HTTPException(502,'OBS did not return a usable preview.') from None
    return Response(image,media_type='image/jpeg',headers={'Cache-Control':'no-store'})


@router.get('/art',response_class=HTMLResponse)
async def kit_art(request:Request,theme:Theme,role:Role,accent:Accent,title:Annotated[str,StringConstraints(max_length=48)]):
    local(request)
    return HTMLResponse(show_art(theme,role,accent,title),headers={'Cache-Control':'no-store',
        'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'",'X-Content-Type-Options':'nosniff'})

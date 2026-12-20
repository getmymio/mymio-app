"""Local OBS widgets and audio tools with an explicitly published output."""
from __future__ import annotations

from pathlib import Path
from time import monotonic, time
from typing import Annotated, Literal
from urllib.parse import urlsplit
import asyncio

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from pydantic import Field

from .launchpad_network import desktop
from .on_air_music import FORMATS, OnAirMusic
from .stream_intelligence import Strict, commit
from .stream_widget_tools import countdown_value

BASE = '/api/production/on-air'
router = APIRouter(prefix=BASE,tags=['On-air tools'])
KEY = 'on_air_tools'
ASSETS = Path(__file__).with_name('guest_assets')
NAMES = {'levels':'Audio levels','countdown':'Countdown','clock':'Clock','lower-third':'Lower third',
         'sponsor':'Sponsor card','viewers':'Viewer counts','now-playing':'Now playing'}
DIMENSIONS = {'levels':(820,260),'countdown':(640,280),'clock':(620,245),'lower-third':(860,225),
              'sponsor':(700,265),'viewers':(710,230),'now-playing':(690,200)}
SOURCES = {'mic':'Microphone','music':'Music','game':'Game','alerts':'Alerts'}
Kind = Literal['levels','countdown','clock','lower-third','sponsor','viewers','now-playing']
Role = Literal['mic','music','game','alerts']
Platform = Literal['twitch','youtube','kick']
TrackId = Annotated[str, Field(pattern=r'^[a-f0-9]{32}$')]
SourceName = Annotated[str, Field(max_length=256)]
NO_CACHE = {'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'}


class WidgetDesign(Strict):
    theme: Literal['ink','snow','clear'] = 'ink'
    accent: str = Field(default='#ef957f',pattern=r'^#[0-9a-fA-F]{6}$')
    align: Literal['left','center','right'] = 'left'
    scale: int = Field(default=100,ge=75,le=150)
    title: str = Field(default='',max_length=80)
    subtitle: str = Field(default='',max_length=145)
    seconds: int = Field(default=0,ge=0,le=3600)
    meter_style: Literal['bars','history'] = 'bars'
    clock_format: Literal['12-hour','24-hour'] = '24-hour'
    sources: dict[Role,SourceName] = Field(default_factory=dict,max_length=4)
    platforms: list[Platform] = Field(default_factory=lambda:['twitch','youtube','kick'],max_length=3)


class Display(Strict):
    visible: bool


class DeckAction(Strict):
    action: Literal['play','pause','resume','stop','next']
    track: TrackId | None = None


class DeckOptions(Strict):
    auto_next: bool


class Ducking(Strict):
    db: float | None = Field(default=12.,ge=2,le=30,allow_inf_nan=False)


class Reorder(Strict):
    direction: Literal['earlier','later']


class OnAirTools:
    def __init__(self,state):
        self.state = state
        self.music = OnAirMusic(self)
        self.live = {}

    @property
    def saved(self):
        return self.state.store.data.get(KEY) or {}

    def save(self,**update):
        with self.state.store.lock:
            commit(self.state.store,**{KEY:{**self.saved,**update}})

    def design(self,kind):
        raw = self.saved.get('widgets',{}).get(kind) or {'title':NAMES[kind]}
        return WidgetDesign.model_validate(raw).model_dump()

    def shown(self,kind):
        row = self.live.get(kind)
        if row and row['deadline'] is not None and row['deadline'] <= monotonic():
            self.live.pop(kind,None)
            return None
        return row

    def display(self,kind,visible):
        if not visible:
            self.live.pop(kind,None)
            return f'{NAMES[kind]} hidden.'
        style = self.design(kind)
        if kind=='levels' and not any(style['sources'].values()):
            raise HTTPException(409,'Choose an OBS audio input before showing the meter.')
        if kind in ('lower-third','sponsor') and not style['title'].strip():
            raise HTTPException(422,'Enter a title before showing this graphic.')
        if kind=='viewers' and not style['platforms']:
            raise HTTPException(422,'Choose a platform before showing viewer counts.')
        self.live[kind] = {'design':style,'deadline':monotonic()+style['seconds'] if style['seconds'] and kind in ('lower-third','sponsor') else None}
        return f'{NAMES[kind]} ready on its Browser Source.'

    def inventory(self):
        return {'widgets':{kind:{'design':self.design(kind),'visible':self.shown(kind) is not None,
                                'output':f'{BASE}/output/{kind}','size':DIMENSIONS[kind]} for kind in NAMES},
                'countdown':countdown_value(self.state.store),'music':self.music.snapshot()}

    async def levels(self, design):
        selected = design['sources']
        mixer = self.state.obs_audio_mixer
        if not any(selected.values()) or mixer.privacy_active:
            return {}
        try:
            view = await mixer.meters_snapshot()
        except (HTTPException,OSError,RuntimeError):
            return {}
        return {role:view['levels'][name] for role,name in selected.items() if name in view['levels']}

    async def output(self,kind):
        active = self.shown(kind)
        if not active:
            return {'visible':False}
        design = active['design']
        result = {'visible':True,'design':{key:design[key] for key in ('theme','accent','align','scale','title','subtitle','meter_style')}}
        if kind=='levels':
            levels = await self.levels(design)
            result.update(levels={role:{'label':SOURCES[role],'db':db} for role,db in levels.items()},visible=bool(levels))
        elif kind=='countdown':
            result.update(countdown=countdown_value(self.state.store),server_ms=round(time()*1000))
        elif kind=='clock':
            result['clock_format'] = design['clock_format']
        elif kind=='now-playing':
            track = self.music.output()
            result.update(track=track,visible=track is not None)
        elif kind=='viewers':
            try:
                async with asyncio.timeout(5):
                    counts = await self.state.show_recap.audience_counts()
            except (HTTPException,OSError,RuntimeError,TimeoutError):
                counts = {}
            selected = {platform:counts[platform] for platform in design['platforms'] if platform in counts}
            result.update(counts=selected,visible=bool(selected))
        if self.shown(kind) is not active:
            return {'visible':False}
        return result

    async def attach(self,kind,port):
        obs = self.state.obs
        name = 'Mymio · '+NAMES[kind]
        path = f'{BASE}/output/{kind}'
        url = f'http://127.0.0.1:{port}{path}'
        width,height = DIMENSIONS[kind]
        problem = 'OBS could not add the Browser Source. Copy its URL to set it up manually.'
        async with obs._action_lock:
            socket = obs._connected_socket()
            scene = await obs._program_scene(socket)
            if self.state.obs_audio_mixer.privacy_active:
                raise HTTPException(409,'Turn off Privacy Shield before adding a Browser Source.')
            response = await obs._request(socket,'GetInputList',{},problem)
            found = any(row.get('inputName')==name for row in response.get('inputs',[]) if isinstance(row,dict))
            if not found:
                await obs._request(socket,'CreateInput',{'sceneName':scene,'inputName':name,'inputKind':'browser_source',
                                   'sceneItemEnabled':True,'inputSettings':{'url':url,'width':width,'height':height,
                                   'shutdown':True}},problem)
            else:
                details = await obs._request(socket,'GetInputSettings',{'inputName':name},problem)
                try:
                    prior = urlsplit((details.get('inputSettings') or {}).get('url',''))
                    valid = prior.scheme=='http' and prior.hostname in ('localhost','127.0.0.1','::1') and prior.path==path
                except (TypeError,ValueError):
                    valid = False
                if details.get('inputKind')!='browser_source' or not valid:
                    raise HTTPException(409,'An unrelated OBS input is using this name. Add the link manually with another name.')
                if prior.geturl()!=url:
                    await obs._request(socket,'SetInputSettings',{'inputName':name,'inputSettings':{'url':url},'overlay':True},problem)
                if not any(row.get('sourceName')==name for row in await obs._scene_items(socket,scene)):
                    await obs._request(socket,'CreateSceneItem',{'sceneName':scene,'sourceName':name,'sceneItemEnabled':True},problem)
        return {'scene':scene,'name':name,'url':url}

    async def close(self):
        self.live.clear()
        await self.music.close()


def local(request, write=False):
    origin = request.headers.get('origin')
    if (not desktop(request) or write and request.headers.get('X-Mymio-Production-Tools')!='1'
            or origin is not None and origin not in request.app.state.allowed_origins):
        raise HTTPException(403,'Use the On-air tools on this Mymio computer.')
    return request.app.state.on_air_tools


def response(value):
    return JSONResponse(value,headers=NO_CACHE)


@router.get('')
async def status(request:Request):
    return response(local(request).inventory())


@router.get('/inputs')
async def input_names(request:Request):
    tools = local(request)
    snapshot = await tools.state.obs_audio_mixer.snapshot()
    return response({'connected':snapshot['connected'],'inputs':[row['name'] for row in snapshot['inputs']]})


@router.put('/widgets/{kind}')
async def save_widget(kind:Kind, body:WidgetDesign, request:Request):
    tools = local(request,True)
    tools.save(widgets={**tools.saved.get('widgets',{}),kind:body.model_dump()})
    return response(tools.inventory())


@router.post('/widgets/{kind}/display')
async def show_widget(kind:Kind,body:Display,request:Request):
    tools = local(request,True)
    return response({'message':tools.display(kind,body.visible),**tools.inventory()})


@router.post('/widgets/{kind}/obs')
async def add_browser_source(kind:Kind,request:Request):
    return response(await local(request,True).attach(kind,request.url.port or 8765))


@router.get('/output/{kind}')
async def browser_source(kind:Kind,request:Request):
    local(request)
    return FileResponse(ASSETS/'on-air-widget.html',headers={**NO_CACHE,
        'Content-Security-Policy':"default-src 'self'; object-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'"})


@router.get('/assets/{name}')
async def browser_asset(name:Literal['on-air-widget.css','on-air-widget.js'],request:Request):
    local(request)
    return FileResponse(ASSETS/name,headers=NO_CACHE)


@router.get('/output/{kind}/state')
async def browser_state(kind:Kind,request:Request):
    return response(await local(request).output(kind))


@router.get('/level-preview')
async def preview_levels(request:Request):
    tools = local(request)
    return response(await tools.levels(tools.design('levels')))


@router.get('/music')
async def deck(request:Request):
    return response(local(request).music.snapshot())


@router.post('/music/tracks',status_code=201)
async def add_track(request:Request,file:UploadFile=File()):
    try:
        return response(await local(request,True).music.add(file))
    finally:
        await file.close()


@router.get('/music/tracks/{identifier}/preview')
@router.head('/music/tracks/{identifier}/preview',include_in_schema=False)
async def track_preview(identifier:TrackId,request:Request):
    music = local(request).music
    row = music.find(identifier)
    path = music.path(row)
    if not path.is_file() or path.is_symlink():
        raise HTTPException(404,'This track is missing. Import it again.')
    return FileResponse(path,media_type=FORMATS[row['extension']],headers=NO_CACHE)


@router.delete('/music/tracks/{identifier}')
async def delete_track(identifier:TrackId,request:Request):
    return response(await local(request,True).music.remove(identifier))


@router.patch('/music/tracks/{identifier}')
async def reorder(identifier:TrackId,body:Reorder,request:Request):
    tools = local(request,True)
    rows = list(tools.music.rows())
    row = tools.music.find(identifier)
    index = rows.index(row)
    target = index+(-1 if body.direction=='earlier' else 1)
    if 0 <= target < len(rows):
        rows[index],rows[target] = rows[target],rows[index]
        tools.save(tracks=rows)
    return response(tools.music.snapshot())


@router.put('/music')
async def deck_options(body:DeckOptions,request:Request):
    tools = local(request,True)
    tools.save(auto_next=body.auto_next)
    return response(tools.music.snapshot())


@router.post('/music/obs')
async def add_media_source(request:Request):
    return response(await local(request,True).music.attach())


@router.post('/music/control')
async def control_music(body:DeckAction,request:Request):
    return response(await local(request,True).music.action(body.action,body.track))


@router.put('/music/ducking')
async def configure_ducking(body:Ducking,request:Request):
    return response(await local(request,True).music.ducking(body.db))

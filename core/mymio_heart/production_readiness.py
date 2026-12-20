"""Review OBS output routing and update authorized channel metadata."""
from __future__ import annotations

import asyncio
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import Field, field_validator

from .launchpad_network import desktop
from .stream_intelligence import Strict


router = APIRouter(prefix='/api/production/readiness', tags=['Go Live review'])


def workstation(request, write=False):
    if not desktop(request) or write and request.headers.get('x-mymio-production-tools') != '1':
        raise HTTPException(403, 'Open production controls on the Mymio computer.')
    return request.app.state


async def obs_read(obs, socket, kind, data=None):
    return await obs._request(socket, kind, data or {}, 'OBS could not confirm the requested information.')


def number(value):
    return value if type(value) in (int, float) and 0 <= value <= 1e12 else None


async def output_review(state):
    obs = state.obs
    main = await state.broadcast_outputs.snapshot()
    result = {'broadcast': main, 'scene': None, 'recording': None, 'render_lag': None, 'encode_lag': None,
              'cpu': None, 'fps': None, 'inputs': [], 'recording_tracks': None, 'live_track': None,
              'vod_track': None, 'diagnostic': None}
    try:
        socket = obs._connected_socket()
    except HTTPException:
        return result

    values = await asyncio.gather(*(obs_read(obs,socket,method) for method in
        ('GetCurrentProgramScene','GetRecordStatus','GetStats')),return_exceptions=True)
    scene,record,stats = [value if isinstance(value,dict) else {} for value in values]
    result.update(scene=scene.get('currentProgramSceneName'), recording=record.get('outputActive'),
                  render_lag=number(stats.get('renderSkippedFrames')), encode_lag=number(stats.get('outputSkippedFrames')),
                  cpu=number(stats.get('cpuUsage')), fps=number(stats.get('activeFps')))

    greenroom = getattr(state,'greenroom',None)
    if greenroom and result['scene']:
        try:
            info,routing = await asyncio.gather(greenroom.checks(),state.obs_audio_mixer.output_routing(socket))
            result['inputs'] = [{key:item.get(key) for key in ('name','muted','active','monitor','tracks')}
                                for item in info.get('inputs', []) if isinstance(item.get('name'),str)][:24]
            if routing:
                result.update(live_track=routing.get('stream_track'),recording_tracks=routing.get('recording_tracks'),
                              vod_track=routing.get('vod_track'))
        except (HTTPException, AttributeError):
            result['diagnostic'] = 'Open Greenroom to refresh the OBS audio checks.'
    return result


class ChannelChange(Strict):
    platform: Literal['twitch','youtube','kick']
    target: str = Field(min_length=1, max_length=80, pattern=r'^[\w-]+$')
    title: str = Field(min_length=1, max_length=140)
    category: str | None = Field(default=None, pattern=r'^[0-9]{1,12}$')
    tags: list[str] | None = Field(default=None, max_length=10)

    @field_validator('title')
    @classmethod
    def single_line(cls, value):
        value = value.strip()
        if not value or any(ord(char)<32 for char in value):
            raise ValueError('Enter a single-line stream title.')
        return value

    @field_validator('tags')
    @classmethod
    def valid_tags(cls,value):
        if value is not None and any(not tag or len(tag)>25 or any(char.isspace() or ord(char)<32 for char in tag) for tag in value):
            raise ValueError('Each tag needs 1–25 characters without spaces.')
        return value


def youtube_target(row, session):
    snippet = row.get('snippet') or {}
    return isinstance(snippet,dict) and snippet.get('channelId') == session.owner and isinstance(row.get('id'),str)


async def channel_details(service, platform):
    control = getattr(service,platform)
    session = control._current()
    base = {'platform':platform,'connected':bool(session),'write':False,'targets':[],'message':None}
    if not session:
        return {**base,'message':'Connect '+platform.title()+' in Streamer connections.'}
    try:
        if platform == 'twitch':
            row = (await control.execute('twitch_channel', {}))['channel'] or {}
            return {**base,'write':control.status()['capabilities']['channel_settings'],
                    'targets':[{'id':str(session.user_id),'title':row.get('title',''),'category':row.get('category_id'),
                                'label':row.get('display_name') or 'Twitch channel'}]}
        if platform == 'kick':
            reply = await control._api(session,'GET','/channels',{'broadcaster_user_id':str(session.user_id)})
            row = next((item for item in reply.get('data',[]) if item.get('broadcaster_user_id') == session.user_id), {})
            return {**base,'write':'channel:write' in session.scopes,
                    'targets':[{'id':str(session.user_id),'title':row.get('stream_title',''),
                                'category':str((row.get('category') or {}).get('id') or ''),'label':row.get('slug') or 'Kick channel'}]}
        reply = await control._api(session,'GET','liveBroadcasts',{'part':'id,snippet,status','broadcastType':'all','mine':'true','maxResults':15})
        rows = [{'id':row['id'],'title':row['snippet'].get('title',''),'category':None,
                 'label':row['snippet'].get('title','YouTube broadcast')} for row in reply.get('items',[])
                if youtube_target(row, session) and (row.get('status') or {}).get('lifeCycleStatus') in {'created','ready','testing','live'}]
        return {**base,'write':session.write,'targets':rows,'message':None if rows else 'Create an upcoming broadcast in YouTube Studio first.'}
    except HTTPException as error:
        return {**base,'message':str(error.detail)}


async def change_channel(service, value):
    control = getattr(service,value.platform)
    session = control._current()
    if not session:
        raise HTTPException(409, 'Reconnect this platform before applying changes.')
    if value.platform != 'youtube' and value.target != str(session.user_id):
        raise HTTPException(409, 'The connected account changed. Refresh the preview.')
    if value.platform == 'twitch':
        patch = {'title':value.title}
        if value.category:
            patch['category_id'] = value.category
        if value.tags is not None:
            patch['tags'] = value.tags
        return await control.execute('twitch_update_channel', patch)
    if value.platform == 'kick':
        if 'channel:write' not in session.scopes:
            raise HTTPException(403, 'Reconnect Kick with permission to edit channel details.')
        patch = {'stream_title':value.title}
        if value.category:
            patch['category_id'] = int(value.category)
        if value.tags is not None:
            patch['custom_tags'] = value.tags
        await control._api(session,'PATCH','/channels',body=patch)
        return {'message':'Kick accepted the update.'}
    if not session.write or len(value.title)>100:
        raise HTTPException(422, 'YouTube needs edit permission and a title of 100 characters or fewer.')
    async with control._requests:
        if control._current() is not session:
            raise HTTPException(409, 'The connected account changed. Refresh the preview.')
        result = await control._api(session,'GET','liveBroadcasts',{'part':'id,snippet,status','id':value.target})
        row = next((item for item in result.get('items',[]) if item.get('id') == value.target and youtube_target(item,session)),None)
        if not row or (row.get('status') or {}).get('lifeCycleStatus') not in {'created','ready','testing','live'}:
            raise HTTPException(409, 'Choose a current or upcoming broadcast owned by this account.')
        snippet = {'title':value.title}
        for key in ('scheduledStartTime','scheduledEndTime','description','categoryId'):
            if key in row['snippet']:
                snippet[key] = row['snippet'][key]
        if not snippet.get('scheduledStartTime'):
            raise HTTPException(409, 'This broadcast has no scheduled start time. Edit its details in YouTube Studio.')
        if value.category:
            snippet['categoryId'] = value.category
        saved = await control._api(session,'PUT','liveBroadcasts',{'part':'snippet'},{'id':value.target,'snippet':snippet})
        if saved.get('id') != value.target:
            raise HTTPException(502, 'YouTube could not confirm the update. Refresh before retrying.')
        if session.video_id == value.target:
            session.title = value.title
    return {'message':'YouTube accepted the update.'}


class OutputAction(Strict):
    program: str = Field(min_length=1,max_length=256)
    active: bool


@router.get('')
async def review(request: Request):
    return await output_review(workstation(request))


@router.get('/channels')
async def channels(request: Request):
    service = workstation(request).launchpad
    return await asyncio.gather(*(channel_details(service,key) for key in ('twitch','youtube','kick')))


@router.put('/channels')
async def update_channel(value: ChannelChange,request: Request):
    return await change_channel(workstation(request,True).launchpad,value)


@router.get('/categories/{platform}')
async def find_categories(platform: Literal['twitch','youtube','kick'],request: Request,query: str = Query(min_length=3,max_length=100)):
    control = getattr(workstation(request).launchpad,platform)
    session = control._current()
    if not session:
        raise HTTPException(409,'Connect this platform before looking up categories.')
    if platform=='twitch':
        return await control.execute('twitch_search_categories',{'query':query})
    if platform=='kick':
        reply = await control._api(session,'GET','/categories',{'name':query,'limit':20},version=2)
        data = reply.get('data') or {}
        rows = data if isinstance(data,list) else data.get('items',[])
        return {'categories':[{'id':str(row['id']),'name':row['name']} for row in rows[:20] if row.get('id') and row.get('name')]}
    result = await control._api(session,'GET','videoCategories',{'part':'id,snippet','regionCode':'GB'})
    return {'categories':[{'id':row['id'],'name':row['snippet']['title']} for row in result.get('items',[])
                          if (row.get('snippet') or {}).get('assignable') is True
                          and query.casefold() in row['snippet'].get('title','').casefold()][:20]}


@router.post('/output')
async def main_output(value: OutputAction,request: Request):
    state = workstation(request,True)
    obs = state.obs
    async with obs.commands:
        socket = obs._connected_socket()
        scene = await obs_read(obs,socket,'GetCurrentProgramScene')
        if scene.get('currentProgramSceneName') != value.program:
            raise HTTPException(409, 'The program scene changed. Review the stream again.')
        status = await obs_read(obs,socket,'GetStreamStatus')
        if type(status.get('outputActive')) is not bool or status.get('outputReconnecting'):
            raise HTTPException(409, 'Check the current stream in OBS before changing its output.')
        if status['outputActive'] != value.active:
            await obs_read(obs,socket,'StartStream' if value.active else 'StopStream')
            for _ in range(12):
                status = await obs_read(obs,socket,'GetStreamStatus')
                if status.get('outputActive') is value.active and not status.get('outputReconnecting'):
                    break
                await asyncio.sleep(.25)
            else:
                raise HTTPException(504, 'OBS is still changing the output. Refresh before trying again.')
    state.broadcast_outputs.last_obs=(None,0.0,{})
    return await output_review(state)

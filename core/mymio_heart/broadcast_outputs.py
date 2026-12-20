"""Broadcast monitoring, individually confirmed relay routes and local rehearsal."""
from __future__ import annotations

import asyncio
import json
import math
import time
from typing import Literal
from urllib.parse import urlencode, urlsplit
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field, SecretStr, ValidationError, field_validator

from .launchpad_network import desktop
from .donation_webhook_service import read_body
from .stream_intelligence import Strict, commit


router = APIRouter(prefix='/api/broadcast-outputs', tags=['Broadcast outputs'])
RESTREAM_SOCKET = 'wss://streaming.api.restream.io/ws'
RESTREAM_CHANNELS = 'https://api.restream.io/v2/user/channels'
RESTREAM_CHANNEL = 'https://api.restream.io/v2/user/channel'
RESTREAM_EVENTS = 'https://api.restream.io/v2/user/events'
EVENT_PLATFORMS = {5, 29, 49, 60, 61, 68, 72, 74, 78, 79, 80, 81, 82, 83}
ORIENTATIONS = {'horizontal': 'landscape', 'vertical': 'portrait'}


def watch_url(value):
    if not isinstance(value, str) or not value or len(value) > 512:
        return None
    try:
        url = urlsplit(value)
        if url.scheme == 'https' and url.hostname and not url.username and not url.password and '\\' not in value:
            return url.geturl()
    except ValueError:
        pass
    return None


class MainOutput(Strict):
    platform: Literal['twitch', 'youtube', 'kick', 'custom', 'relay'] = 'custom'
    watch_url: str = Field(default='', max_length=512)

    @field_validator('watch_url')
    @classmethod
    def secure_link(cls, value):
        value = value.strip()
        if value and not watch_url(value):
            raise ValueError('Use an HTTPS link to the broadcast or channel.')
        return value


class RelayConnect(Strict):
    token: SecretStr = Field(min_length=8, max_length=4096, repr=False)
    manage: bool = Field(default=False, strict=True)


class DestinationToggle(Strict):
    active: bool = Field(strict=True)
    confirm: Literal[True]


class EventRoute(Strict):
    channel_id: int = Field(strict=True, ge=1, le=2**53-1)
    orientation: Literal['landscape','portrait'] = 'landscape'
    title: str = Field(default='', max_length=100)
    privacy: Literal['private','unlisted','public'] = 'unlisted'
    confirm: Literal[True]


class RemoveEventRoute(Strict):
    confirm: Literal[True]


class PlannedRoute(Strict):
    id: int = Field(strict=True, ge=1, le=2**53-1)
    name: str = Field(min_length=1, max_length=120)
    orientation: Literal['landscape','portrait']


class OutputPlan(Strict):
    name: str = Field(min_length=1, max_length=80)
    routes: list[PlannedRoute] = Field(default_factory=list, max_length=24)

    @field_validator('name')
    @classmethod
    def name_required(cls, name):
        name = ' '.join(name.split())
        if not name:
            raise ValueError('Name this output preset.')
        return name

    @field_validator('routes')
    @classmethod
    def distinct(cls, routes):
        if len({row.id for row in routes}) != len(routes):
            raise ValueError('Choose each destination once.')
        return routes


def authorize(request, change=False):
    if not desktop(request) or change and request.headers.get('x-mymio-broadcast-outputs') != '1':
        raise HTTPException(403, 'Open broadcast outputs on the Mymio computer.')
    return request.app.state.broadcast_outputs


def obs_status(data):
    return ('reconnecting' if data.get('outputReconnecting') is True else
            'sending' if data.get('outputActive') is True else
            'offline' if data.get('outputActive') is False else 'unknown')


def safe_number(value):
    if type(value) is int:
        return value if 0 <= value <= 2 ** 53 - 1 else None
    return value if type(value) is float and math.isfinite(value) and 0 <= value <= 2 ** 53 - 1 else None


def provider_id(value):
    if not isinstance(value, str) or len(value)!=36:
        return None
    try:
        return str(UUID(value))
    except ValueError:
        return None


async def response_data(response):
    raw=bytearray()
    async for chunk in response.content.iter_chunked(8192):
        raw.extend(chunk)
        if len(raw)>1024*1024:
            raise ValueError('Restream returned too much data.')
    return json.loads(raw)


def clean_event(value):
    if not isinstance(value,dict) or not (identifier:=provider_id(value.get('id'))):
        return None
    destinations=[]
    if isinstance(rows:=value.get('destinations'),list):
        for row in rows[:100]:
            if not isinstance(row,dict) or not (route:=provider_id(row.get('id'))) or type(row.get('channelId')) is not int:
                continue
            reported=row.get('streamingOrientation')
            orientation=ORIENTATIONS.get(reported) if isinstance(reported,str) else None
            destinations.append({'id':route,'channel_id':row['channelId'],'orientation':orientation,
                                 'url':watch_url(row.get('externalUrl'))})
    return {'id':identifier,'title':str(value.get('title') or 'Scheduled broadcast')[:120],
            'status':value.get('status') if value.get('status') in ('upcoming','in-progress','finished') else 'unknown',
            'scheduled_at':safe_number(value.get('scheduledFor')),'destinations':destinations}


class BroadcastOutputs:
    def __init__(self, state):
        self.state = state
        self.relay = 'off'
        self.token = None
        self.manage = False
        self.denied = set()
        self.channels = {}
        self.outgoing = {}
        self.statuses = {}
        self.worker = None
        self.lock = asyncio.Lock()
        self.obs_lock = asyncio.Lock()
        self.last_obs = (None, 0.0, {})

    def main(self):
        return MainOutput.model_validate(self.state.store.data.get('broadcast_main_output', {})).model_dump()

    def plans(self):
        return self.state.store.data.get('broadcast_output_plans', [])

    def access_token(self):
        return self.token if self.relay=='connected' else None

    def settings(self):
        return {'manage':self.manage,'channel_controls':self.manage and 'channels' not in self.denied,
                'event_controls':self.manage and 'events' not in self.denied}

    async def obs(self):
        obs = self.state.obs
        async with self.obs_lock:
            try:
                connection = obs._connected_socket()
            except HTTPException:
                status = 'unknown' if obs.status == 'connected' else 'disconnected'
                return {'status': status, 'duration_ms': None, 'dropped_frames': None}
            previous, checked, result = self.last_obs
            if connection is previous and time.monotonic() - checked < 2:
                return result
            try:
                snapshot = await obs._request(connection, 'GetStreamStatus', {}, 'OBS could not report the primary output.')
            except HTTPException:
                snapshot = {}
            result = {'status': obs_status(snapshot),
                      'duration_ms': safe_number(snapshot.get('outputDuration')),
                      'dropped_frames': safe_number(snapshot.get('outputSkippedFrames'))}
            self.last_obs = connection, time.monotonic(), result
            return result

    def accept_event(self, item):
        if not isinstance(item, dict):
            return
        channel = item.get('channelId')
        created = safe_number(item.get('createdAt'))
        if type(channel) is not int or channel not in self.channels or created is None:
            return
        current = self.outgoing.get(channel)
        if current and (created < current['created'] or created == current['created'] and current.get('deleted')):
            return
        action = item.get('action')
        if action == 'deleteOutgoing':
            self.outgoing[channel] = {'status': 'offline', 'bitrate': None, 'created': created, 'deleted': True}
            self.statuses.pop(channel, None)
        elif action == 'updateOutgoing':
            values = item.get('streaming')
            if not isinstance(values, dict):
                return
            kind = values.get('status')
            status = {'CONNECTING':'connecting', 'CONNECTED':'sending', 'DISCONNECTED':'offline'}.get(kind) if isinstance(kind, str) else None
            if status is not None:
                if not current or current['created'] < created:
                    self.statuses.pop(channel, None)
                self.outgoing[channel] = {'status': status, 'bitrate': safe_number(values.get('bitrate')), 'created': created}
        elif action == 'updateStatuses' and current and current['created'] == created and current['status'] == 'sending':
            checked = safe_number(item.get('updatedAt'))
            last = self.statuses.get(channel, {}).get('checked', -1)
            if checked is not None and checked >= last and isinstance(item.get('online'), bool):
                self.statuses[channel] = {'online': item['online'], 'checked': checked}

    def destinations(self):
        now = time.time()
        result = []
        for channel, item in self.channels.items():
            output = self.outgoing.get(channel, {})
            status = self.statuses.get(channel, {})
            online = status.get('online') if 0 <= now - status.get('checked', 0) <= 120 else None
            result.append({**item, 'status': output.get('status', 'unknown') if self.relay == 'connected' else 'unknown',
                           'bitrate': output.get('bitrate') if self.relay == 'connected' else None,
                           'platform_live': online if self.relay == 'connected' else None})
        return result

    async def snapshot(self):
        result = await self.obs()
        return {'main': {**self.main(), **result}, 'restream': self.relay, 'destinations': self.destinations(),
                'relay_controls':self.settings(),'plans':self.plans()}

    def save_plan(self,value,identifier=None):
        with self.state.store.lock:
            plans=self.plans()
            old=next((row for row in plans if row['id']==identifier),None)
            if identifier and not old:
                raise HTTPException(404,'This output preset was removed.')
            if not old and len(plans)>=24:
                raise HTTPException(409,'Remove an unused output preset before adding another.')
            previous={row['id']:row['name'] for row in old['routes']} if old else {}
            routes=[]
            for route in value.routes:
                channel=self.channels.get(route.id)
                if not channel and route.id not in previous:
                    raise HTTPException(422,'Refresh or remove the unavailable destination before saving.')
                routes.append({'id':route.id,'name':channel['name'] if channel else previous[route.id],'orientation':route.orientation})
            saved={'id':identifier or uuid4().hex,'name':value.name,'routes':routes}
            commit(self.state.store,broadcast_output_plans=[saved if row is old else row for row in plans] if old else [*plans,saved])

    def delete_plan(self,identifier):
        with self.state.store.lock:
            plans=self.plans()
            if not any(row['id']==identifier for row in plans):
                raise HTTPException(404,'This output preset was removed.')
            commit(self.state.store,broadcast_output_plans=[row for row in plans if row['id']!=identifier])

    async def rehearsal(self,identifier):
        from .production_readiness import output_review

        plan=next((row for row in self.plans() if row['id']==identifier),None)
        if identifier and not plan:
            raise HTTPException(404,'Choose an existing output preset.')
        checked=await output_review(self.state)
        broadcast=checked['broadcast']
        main=broadcast['main']
        active=main['status']=='sending' or any(row['platform_live'] is True or row['status']=='sending' for row in broadcast['destinations'])
        rules=[]

        def add(title,state,detail):
            rules.append({'title':title,'state':state,'detail':detail})

        if checked['scene']:
            add('OBS program','ready',checked['scene'])
        else:
            add('OBS program','check','Connect OBS and select the scene you want to rehearse.')
        if active:
            add('On-air status','check','An output is already sending. Use OBS Studio Mode to prepare scene changes privately.')
        elif main['status']=='offline':
            add('On-air status','ready','The primary OBS output is off air.')
        else:
            add('On-air status','check','Mymio could not confirm the status of the primary output.')
        routed=[row['name'] for row in checked['inputs'] if checked['live_track'] in (row.get('tracks') or [])
                and row.get('muted') is False and row.get('active') is not False and row.get('monitor')!='monitor_only']
        if routed:
            add('Program audio','ready','Inputs on the live track: '+', '.join(routed[:6]))
        else:
            add('Program audio','check','Check the OBS live track and the input meters before going live.')
        if (checked['render_lag'] or 0)>0 or (checked['encode_lag'] or 0)>0:
            add('OBS performance','check','OBS reports skipped or missed frames since it started. Check for new frames during rehearsal.')
        elif checked['fps']:
            add('OBS performance','ready',f"OBS reports {checked['fps']:g} fps.")

        planned=plan['routes'] if plan else []
        destinations={row['id']:row for row in broadcast['destinations']}
        for intent in planned:
            row=destinations.get(intent['id'])
            expected=intent['orientation'].capitalize()
            if not row or broadcast['restream']!='connected':
                detail=f'{expected} planned. Connect the Restream account that owns this destination.'
            elif row.get('active') is False:
                detail=f'{expected} planned. This channel is disabled in Restream’s default routing.'
            else:
                detail=f'{expected} planned. Verify the assigned canvas in the Restream event or dashboard.'
            add(intent['name'],'check',detail)
        if broadcast['restream']=='connected' and not planned:
            add('Restream connection','ready',f"{len(destinations)} destinations. Open a preset to check planned routes.")
        portrait=any(row['orientation']=='portrait' for row in planned)
        if portrait and checked['scene']:
            from .production_portrait import snapshot as portrait_snapshot
            try:
                canvas=await portrait_snapshot(self.state)
                paired=next((row['portrait'] for row in canvas['settings']['pairs'] if row['landscape']==checked['scene']),None)
                if canvas['status']=='ready' and canvas.get('portrait') and (not paired or paired==canvas['portrait']):
                    add('Portrait canvas','ready',canvas['portrait'])
                else:
                    add('Portrait canvas','check',f'Select the paired OBS portrait scene {paired}.' if paired else 'Check the Aitum Vertical canvas in OBS.')
            except (AttributeError,HTTPException):
                add('Portrait canvas','check','Open Portrait production to check the OBS canvas.')
        frame=None
        if checked['scene'] and (production:=getattr(self.state,'obs_production',None)):
            try:
                frames=await production.frames()
                selected=frames.get('preview') or frames.get('program') or {}
                image=selected.get('image')
                if isinstance(image,str) and image.startswith(('data:image/jpeg;base64,','data:image/jpg;base64,','data:image/png;base64,')) and len(image)<=1024*1024:
                    frame={'name':selected['name'],'mode':'preview' if frames.get('preview') else 'program','image':image}
            except HTTPException:
                pass
        return {'rules':rules,'frame':frame,'has_active_output':active,'preset':plan['name'] if plan else None,'checked_at':time.time()}

    async def provider(self, method, path, *, scope=None, body=None):
        import aiohttp

        headers={'Authorization':f'Bearer {self.token}'}
        if body is not None:
            headers['Content-Type']='application/json'
        try:
            async with aiohttp.ClientSession() as client:
                async with client.request(method,path,headers=headers,json=body,allow_redirects=False,
                                          timeout=aiohttp.ClientTimeout(total=8)) as response:
                    if response.status in (401,403):
                        if scope:
                            self.denied.add(scope)
                        permission='channels.write' if scope=='channels' else 'stream.write' if scope=='events' else 'stream.read'
                        raise HTTPException(403,f'Restream denied access. Check the token’s {permission} permission.')
                    if response.status in (400,404,409,422):
                        raise HTTPException(response.status,'Restream could not apply or verify this route. Refresh the event or check it in Restream.')
                    if response.status==429:
                        raise HTTPException(429,'Restream is limiting requests. Wait briefly before retrying.')
                    if not 200<=response.status<300:
                        raise HTTPException(502,'Restream could not be reached. No change has been confirmed.')
                    return await response_data(response) if method=='GET' else None
        except (aiohttp.ClientError, OSError, ValueError, TimeoutError):
            raise HTTPException(502,'Restream did not confirm the request. Check the destination in Restream before trying again.') from None

    def provider_ready(self,scope=None):
        if not self.token or self.relay!='connected':
            raise HTTPException(409,'Connect Restream and wait for it to finish checking destinations.')
        if scope and (not self.manage or scope in self.denied):
            raise HTTPException(403,'Reconnect Restream with permission to change this destination.')

    async def change_channel(self,channel,value):
        async with self.lock:
            self.provider_ready('channels')
            if channel not in self.channels:
                raise HTTPException(404,'Restream no longer lists this destination.')
            await self.provider('PATCH',f'{RESTREAM_CHANNEL}/{channel}',scope='channels',body={'active':value.active})
            # A successful PATCH has no body. Keep the requested state separate from stream telemetry.
            if channel in self.channels:
                self.channels[channel].update(active=value.active)
        return await self.snapshot()

    async def events(self):
        async with self.lock:
            self.provider_ready()
            rows=await self.provider('GET',RESTREAM_EVENTS+'/upcoming?scheduled=true')
            if not isinstance(rows,list):
                return []
            return [event for row in rows[:50] if (event:=clean_event(row)) and event['status']=='upcoming']

    async def event(self,identifier):
        row=clean_event(await self.provider('GET',f'{RESTREAM_EVENTS}/{identifier}'))
        if not row or row['id']!=str(identifier):
            raise HTTPException(404,'This Restream event is unavailable.')
        return row

    async def add_route(self,identifier,value):
        async with self.lock:
            self.provider_ready('events')
            channel=self.channels.get(value.channel_id)
            platform=channel and channel.get('platform_id')
            if platform not in EVENT_PLATFORMS:
                raise HTTPException(422,'Manage this channel’s event assignment in Restream.')
            current=await self.event(identifier)
            if current['status']!='upcoming':
                raise HTTPException(409,'Choose an upcoming event to change its destinations.')
            if any(row['channel_id']==value.channel_id for row in current['destinations']):
                raise HTTPException(409,'This channel is already attached. Open Restream to change its existing orientation.')
            body={'channelId':value.channel_id,'streamingOrientation':'vertical' if value.orientation=='portrait' else 'horizontal'}
            if platform in (5,83):
                title=' '.join(value.title.split())
                if not title:
                    raise HTTPException(422,'Enter a title for this destination.')
                body['title']=title
                if platform==5:
                    body.update(privacyStatus=value.privacy,createEventPost=False)
            await self.provider('POST',f'{RESTREAM_EVENTS}/{identifier}/destinations',scope='events',body=body)

    async def remove_route(self,event_id,route_id):
        async with self.lock:
            self.provider_ready('events')
            current=await self.event(event_id)
            if current['status']!='upcoming':
                raise HTTPException(409,'Choose an upcoming event to change its destinations.')
            if not any(row['id']==str(route_id) for row in current['destinations']):
                raise HTTPException(404,'This destination is no longer attached to the event.')
            await self.provider('DELETE',f'{RESTREAM_EVENTS}/{event_id}/destinations/{route_id}',scope='events')

    async def connect(self, value):
        token = value.token.get_secret_value().strip()
        if not token or any(char.isspace() or ord(char) < 32 for char in token):
            raise HTTPException(422, 'Paste a valid Restream API access token.')
        async with self.lock:
            await self._close()
            self.token=token
            self.manage=value.manage
            self.relay = 'connecting'
            self.worker = asyncio.create_task(self._follow(token))

    async def _follow(self, token):
        try:
            import aiohttp
        except ImportError:
            self.relay = 'runtime_unavailable'
            return

        backoff = 3
        async with aiohttp.ClientSession() as client:
            while True:
                try:
                    async with client.get(RESTREAM_CHANNELS, headers={'Authorization': f'Bearer {token}'},
                                          timeout=aiohttp.ClientTimeout(total=7), allow_redirects=False) as response:
                        if response.status in (401, 403):
                            self.relay = 'credentials'
                            return
                        response.raise_for_status()
                        data = await response_data(response)
                    data = data.get('channels') if isinstance(data, dict) else data
                    if not isinstance(data, list):
                        raise ValueError
                    self.channels = {row['id']: {'id': row['id'], 'name': str(row.get('displayName') or 'Destination')[:120],
                        'url': watch_url(row.get('channelUrl') or row.get('url')),
                        'active':row['active'] if type(row.get('active')) is bool else None,
                        'platform_id':row['platformId'] if type(row.get('platformId')) is int else None,
                        'event_supported':type(row.get('platformId')) is int and row['platformId'] in EVENT_PLATFORMS}
                        for row in data[:100] if isinstance(row,dict) and type(row.get('id')) is int and 1<=row['id']<=2**53-1}
                    address = RESTREAM_SOCKET + '?' + urlencode({'accessToken': token})
                    # The API authenticates the websocket with a query parameter. Errors from
                    # this connection cannot be logged verbatim because they may include it.
                    async with asyncio.timeout(10):
                        connection = await client.ws_connect(address, heartbeat=30, max_msg_size=128 * 1024)
                    async with connection:
                        self.relay = 'connected'
                        backoff = 3
                        async for message in connection:
                            if message.type == aiohttp.WSMsgType.TEXT:
                                try:
                                    body = json.loads(message.data)
                                except ValueError:
                                    continue
                                for event in body if isinstance(body, list) else [body]:
                                    self.accept_event(event)
                except aiohttp.WSServerHandshakeError as error:
                    if error.status in (401, 403):
                        self.relay = 'credentials'
                        return
                except (aiohttp.ClientError, OSError, ValueError, TimeoutError):
                    pass
                self.outgoing.clear()
                self.statuses.clear()
                self.relay = 'reconnecting'
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 60)

    async def _close(self):
        if self.worker:
            self.worker.cancel()
            await asyncio.gather(self.worker, return_exceptions=True)
            self.worker = None
        self.relay = 'off'
        self.token=None
        self.manage=False
        self.denied.clear()
        self.channels.clear()
        self.outgoing.clear()
        self.statuses.clear()

    async def close(self):
        async with self.lock:
            await self._close()


@router.get('')
async def broadcasts(request: Request):
    return await authorize(request).snapshot()


@router.get('/rehearsal')
async def rehearse_outputs(request: Request,preset: str | None=None):
    return await authorize(request).rehearsal(preset)


@router.post('/presets')
async def create_output_preset(value:OutputPlan,request:Request):
    service=authorize(request,True)
    service.save_plan(value)
    return await service.snapshot()


@router.put('/presets/{identifier}')
async def update_output_preset(identifier:str,value:OutputPlan,request:Request):
    service=authorize(request,True)
    service.save_plan(value,identifier)
    return await service.snapshot()


@router.delete('/presets/{identifier}')
async def delete_output_preset(identifier:str,request:Request):
    service=authorize(request,True)
    service.delete_plan(identifier)
    return await service.snapshot()


@router.put('/main')
async def configure_main(body: MainOutput, request: Request):
    service = authorize(request, True)
    with service.state.store.lock:
        commit(service.state.store, broadcast_main_output=body.model_dump())
    return await service.snapshot()


@router.post('/restream')
async def connect_relay(request: Request):
    service = authorize(request, True)
    try:
        body = RelayConnect.model_validate_json(await read_body(request, 8192))
    except ValidationError:
        raise HTTPException(422, 'Paste a valid Restream API access token.') from None
    await service.connect(body)
    return await service.snapshot()


@router.delete('/restream')
async def disconnect_relay(request: Request):
    service = authorize(request, True)
    await service.close()
    return await service.snapshot()


@router.put('/restream/channels/{channel}')
async def change_restream_channel(channel:int,value:DestinationToggle,request:Request):
    return await authorize(request,True).change_channel(channel,value)


@router.get('/restream/events')
async def restream_events(request:Request):
    return await authorize(request).events()


@router.post('/restream/events/{event_id}/destinations',status_code=201)
async def add_restream_destination(event_id:UUID,value:EventRoute,request:Request):
    await authorize(request,True).add_route(event_id,value)
    return {'message':'Destination added to this Restream event.'}


@router.delete('/restream/events/{event_id}/destinations/{route_id}')
async def remove_restream_destination(event_id:UUID,route_id:UUID,value:RemoveEventRoute,request:Request):
    await authorize(request,True).remove_route(event_id,route_id)
    return {'message':'Destination removed from this Restream event.'}

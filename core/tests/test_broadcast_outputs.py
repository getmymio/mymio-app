import asyncio
import json
import time
from contextlib import asynccontextmanager
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import aiohttp
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from mymio_heart.broadcast_outputs import BroadcastOutputs, RESTREAM_CHANNEL, RESTREAM_CHANNELS, RESTREAM_EVENTS, RESTREAM_SOCKET, router
from mymio_heart.storage import Store


API = '/api/broadcast-outputs'
HEADERS = {'X-Mymio-Broadcast-Outputs': '1'}


class OBS:
    status = 'connected'

    def __init__(self):
        self.socket = object()
        self.snapshot = {'outputActive': True, 'outputReconnecting': False,
                         'outputDuration': 400, 'outputSkippedFrames': 2}
        self.requests = []

    def _connected_socket(self):
        if self.status != 'connected':
            raise HTTPException(409, 'Connect OBS first.')
        return self.socket

    async def _request(self, connection, command, data, _failure):
        assert connection is self.socket
        self.requests.append((command, data))
        return self.snapshot


def workspace(root, host='127.0.0.1'):
    @asynccontextmanager
    async def lifespan(app):
        try:
            yield
        finally:
            await app.state.broadcast_outputs.close()

    app = FastAPI(lifespan=lifespan)
    app.include_router(router)
    app.state.store = Store(root)
    app.state.obs = OBS()
    app.state.broadcast_outputs = BroadcastOutputs(app.state)
    return TestClient(app, client=(host, 53822))


def test_main_output_is_local_and_maps_obs_telemetry(tmp_path):
    with workspace(tmp_path, '192.0.2.52') as remote:
        assert remote.get(API).status_code == 403
        assert remote.put(API + '/main', headers=HEADERS, json={'platform': 'twitch'}).status_code == 403
        assert remote.post(API + '/restream', headers=HEADERS, json={'token': 'private-token'}).status_code == 403
        assert remote.delete(API + '/restream', headers=HEADERS).status_code == 403
    with workspace(tmp_path) as client:
        obs = client.app.state.obs
        assert client.put(API + '/main', json={'platform': 'twitch'}).status_code == 403
        assert client.post(API + '/restream', json={'token': 'private-token'}).status_code == 403
        assert client.delete(API + '/restream').status_code == 403

        saved = client.put(API + '/main', headers=HEADERS, json={
            'platform': 'twitch', 'watch_url': 'https://twitch.tv/example',
        })
        assert saved.status_code == 200
        assert saved.json()['main'] == {
            'platform': 'twitch', 'watch_url': 'https://twitch.tv/example',
            'status': 'sending', 'duration_ms': 400, 'dropped_frames': 2,
        }
        assert client.get(API).json()['main']['status'] == 'sending'
        assert obs.requests == [('GetStreamStatus', {})]

        obs.snapshot = {'outputActive': True, 'outputReconnecting': True,
                        'outputDuration': True, 'outputSkippedFrames': -1}
        obs.socket = object()
        reconnecting = client.get(API).json()['main']
        assert reconnecting['status'] == 'reconnecting'
        assert reconnecting['duration_ms'] is None and reconnecting['dropped_frames'] is None
        obs.snapshot = {'outputActive': False}
        obs.socket = object()
        assert client.get(API).json()['main']['status'] == 'offline'
        obs.status = 'disconnected'
        assert client.get(API).json()['main']['status'] == 'disconnected'
        assert client.put(API + '/main', headers=HEADERS, json={
            'platform': 'custom', 'watch_url': 'https://username:password@example.com',
        }).status_code == 422
    with workspace(tmp_path) as client:
        assert client.get(API).json()['main']['watch_url'] == 'https://twitch.tv/example'


def test_relay_events_ignore_stale_or_invalid_reports(tmp_path):
    with workspace(tmp_path) as client:
        service = client.app.state.broadcast_outputs
        now = int(time.time())
        service.relay = 'connected'
        service.channels = {12: {'id': 12, 'name': 'Twitch', 'url': 'https://twitch.tv/example'}}

        def send(action, created, **fields):
            service.accept_event({'action': action, 'channelId': 12, 'createdAt': created, **fields})

        start = now - 60
        send('updateOutgoing', start, streaming={'status': 'CONNECTED', 'bitrate': 3_000_000})
        send('updateStatuses', start, updatedAt=now - 5, online=True)
        send('updateStatuses', start, updatedAt=now - 10, online=False)
        send('updateOutgoing', start - 1, streaming={'status': 'DISCONNECTED'})
        send('updateOutgoing', start, streaming={'status': ['DISCONNECTED']})
        assert service.destinations()[0]['status'] == 'sending'
        assert service.destinations()[0]['bitrate'] == 3_000_000
        assert service.destinations()[0]['platform_live'] is True

        send('deleteOutgoing', start)
        send('updateOutgoing', start, streaming={'status': 'CONNECTED'})
        assert service.destinations()[0]['status'] == 'offline'
        assert service.destinations()[0]['platform_live'] is None

        send('updateOutgoing', start + 5, streaming={'status': 'CONNECTING'})
        send('deleteOutgoing', start)
        assert service.destinations()[0]['status'] == 'connecting'
        send('updateOutgoing', start + 5, streaming={'status': 'CONNECTED', 'bitrate': 10 ** 1000})
        assert service.destinations()[0]['status'] == 'sending'
        assert service.destinations()[0]['bitrate'] is None
        send('updateStatuses', start + 5, updatedAt=now - 121, online=True)
        assert service.destinations()[0]['platform_live'] is None
        service.relay = 'reconnecting'
        assert service.destinations()[0]['status'] == 'unknown'


def test_relay_connects_to_documented_endpoints_and_keeps_tokens_private(tmp_path, monkeypatch):
    token = 'oauth-test-private-12'
    provider_secret = 'provider-stream-key-private'
    rejected = 'x-short'
    requests = []

    class Connection:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def __aiter__(self):
            now = int(time.time())
            for event in ({'action': 'updateOutgoing', 'channelId': 42, 'createdAt': now - 10,
                           'streaming': {'status': 'CONNECTED', 'bitrate': 3_000_000}},
                          {'action': 'updateStatuses', 'channelId': 42, 'createdAt': now - 10,
                           'updatedAt': now, 'online': True}):
                yield SimpleNamespace(type=aiohttp.WSMsgType.TEXT, data=json.dumps(event))
            await asyncio.Event().wait()

    class Client:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        @asynccontextmanager
        async def get(self, path, *, headers, **_kwargs):
            requests.append(('get', path, headers))

            async def chunks(_size):
                yield json.dumps({'channels': [{'id': 42, 'displayName': 'YouTube',
                    'channelUrl': 'https://www.youtube.com/@example', 'streamKey': provider_secret}]}).encode()

            yield SimpleNamespace(status=200, raise_for_status=lambda: None, content=SimpleNamespace(iter_chunked=chunks))

        async def ws_connect(self, url, **_kwargs):
            requests.append(('socket', url))
            return Connection()

    monkeypatch.setattr(aiohttp, 'ClientSession', Client)
    with workspace(tmp_path) as client:
        bad = client.post(API + '/restream', headers=HEADERS, json={'token': rejected})
        assert bad.status_code == 422
        assert rejected not in bad.text

        connected = client.post(API + '/restream', headers=HEADERS, json={'token': token})
        assert connected.status_code == 200
        assert token not in connected.text

        async def wait_for_events():
            service = client.app.state.broadcast_outputs
            async with asyncio.timeout(2):
                while not service.destinations() or not service.destinations()[0]['platform_live']:
                    await asyncio.sleep(.01)

        client.portal.call(wait_for_events)
        status = client.get(API)
        assert token not in status.text and provider_secret not in status.text
        assert status.json()['destinations'] == [{
            'id': 42, 'name': 'YouTube', 'url': 'https://www.youtube.com/@example',
            'active': None, 'platform_id': None, 'event_supported': False,
            'status': 'sending', 'bitrate': 3_000_000, 'platform_live': True,
        }]
        assert requests[0] == ('get', RESTREAM_CHANNELS, {'Authorization': f'Bearer {token}'})
        socket_url = urlsplit(requests[1][1])
        assert socket_url._replace(query='').geturl() == RESTREAM_SOCKET
        assert parse_qs(socket_url.query) == {'accessToken': [token]}

        closed = client.delete(API + '/restream', headers=HEADERS).json()
        assert closed['restream'] == 'off' and closed['destinations'] == []
        saved = client.app.state.store.path.read_text(encoding='utf-8')
        assert token not in saved and provider_secret not in saved


def test_confirmed_route_changes_only_touch_the_owned_channel_or_upcoming_event(tmp_path, monkeypatch):
    event='2527849f-f961-4b1d-8ae0-8eae4f068327'
    route='8f3b1c2a-1d4e-4a9b-9c7d-2e5f6a7b8c9d'
    routes=[]
    requests=[]
    denied=False
    status='upcoming'

    class ProviderClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self,*_args):
            pass

        @asynccontextmanager
        async def request(self,method,path,headers,json,allow_redirects,**_kwargs):
            assert headers['Authorization']=='Bearer setup-secret'
            assert allow_redirects is False
            requests.append((method,path,json))
            body={'id':event,'status':status,'title':'Test show','destinations':routes}
            reply=200
            if method=='PATCH':
                reply=403 if denied else 204
            elif method=='POST':
                routes.append({'id':route,'channelId':42,'streamingOrientation':json['streamingOrientation'],'streamKey':'internal-key'})
                reply=201
            elif method=='DELETE':
                routes.clear()
                reply=204
            elif path==RESTREAM_EVENTS+'/upcoming?scheduled=true':
                body=[body]

            async def chunks(_size):
                from json import dumps
                yield dumps(body).encode()

            yield SimpleNamespace(status=reply,content=SimpleNamespace(iter_chunked=chunks))

    monkeypatch.setattr(aiohttp,'ClientSession',ProviderClient)
    with workspace(tmp_path) as client:
        service=client.app.state.broadcast_outputs
        service.relay='connected'
        service.token='setup-secret'
        service.channels={42:{'id':42,'name':'YouTube','url':None,'platform_id':5},7:{'id':7,'name':'Twitch','url':None,'platform_id':1}}
        channel=API+'/restream/channels/42'
        route_endpoint=API+f'/restream/events/{event}/destinations'
        value={'active':True,'confirm':True}
        assert client.put(channel,headers=HEADERS,json=value).status_code==403
        service.manage=True
        assert client.put(channel,json=value).status_code==403
        assert client.put(channel,headers=HEADERS,json={'active':True,'confirm':False}).status_code==422
        assert client.put(API+'/restream/channels/999',headers=HEADERS,json=value).status_code==404
        assert requests==[]
        assert client.put(channel,headers=HEADERS,json=value).raise_for_status().json()['destinations'][0]['active'] is True
        assert requests==[('PATCH',RESTREAM_CHANNEL+'/42',{'active':True})]
        assert client.get(API+'/restream/events').json()[0]['id']==event
        assert client.post(route_endpoint,headers=HEADERS,json={'channel_id':7,'confirm':True}).status_code==422
        assert client.post(route_endpoint,headers=HEADERS,json={'channel_id':42,'orientation':'portrait','title':'Own show','confirm':True}).status_code==201
        assert requests[-1]==('POST',f'{RESTREAM_EVENTS}/{event}/destinations',{
            'channelId':42,'streamingOrientation':'vertical','title':'Own show','privacyStatus':'unlisted','createEventPost':False})
        events=client.get(API+'/restream/events').raise_for_status()
        assert 'internal-key' not in events.text
        assert events.json()[0]['destinations'][0]['orientation']=='portrait'
        assert client.post(route_endpoint,headers=HEADERS,json={'channel_id':42,'title':'Own show','confirm':True}).status_code==409
        status='in-progress'
        assert client.request('DELETE',route_endpoint+'/'+route,headers=HEADERS,json={'confirm':True}).status_code==409
        status='upcoming'
        assert client.request('DELETE',route_endpoint+'/'+route,headers=HEADERS,json={'confirm':True}).status_code==200
        assert requests[-1]==('DELETE',f'{RESTREAM_EVENTS}/{event}/destinations/{route}',None)
        denied=True
        assert client.put(channel,headers=HEADERS,json={**value,'active':False}).status_code==403
        assert client.get(API).json()['relay_controls']=={'manage':True,'channel_controls':False,'event_controls':True}
        client.delete(API+'/restream',headers=HEADERS).raise_for_status()
        assert service.access_token() is None


def test_private_rehearsal_reads_obs_without_starting_or_changing_any_output(tmp_path):
    with workspace(tmp_path,'192.0.2.52') as client:
        assert client.get(API+'/rehearsal').status_code==403

    with workspace(tmp_path) as client:
        outputs=client.app.state.broadcast_outputs
        obs=client.app.state.obs
        obs.snapshot={'outputActive':False}
        client.app.state.obs_production=SimpleNamespace()

        async def read(connection,command,data,failure):
            assert command in ('GetStreamStatus','GetCurrentProgramScene','GetRecordStatus','GetStats')
            obs.requests.append((command,data))
            return {'GetStreamStatus':{'outputActive':False},'GetRecordStatus':{'outputActive':False},
                    'GetCurrentProgramScene':{'currentProgramSceneName':'Game'},'GetStats':{'activeFps':60}}[command]

        async def frames():
            return {'program':{'name':'Game','image':'data:image/jpeg;base64,abc'},
                    'preview':{'name':'Coming up','image':'data:image/jpeg;base64,abc'}}

        obs._request=read
        client.app.state.obs_production.frames=frames
        outputs.channels[42]={'id':42,'name':'YouTube','url':None}
        preset=client.post(API+'/presets',headers=HEADERS,json={'name':'Weekly show','routes':[{
            'id':42,'name':'Local fake name','orientation':'landscape'}]}).raise_for_status().json()['plans'][0]
        assert preset['routes']==[{'id':42,'name':'YouTube','orientation':'landscape'}]
        before=client.app.state.store.path.read_bytes()
        rehearsal=client.get(API+'/rehearsal',params={'preset':preset['id']}).raise_for_status().json()
        assert rehearsal['frame']['name']=='Coming up'
        assert rehearsal['has_active_output'] is False
        assert any(row['title']=='YouTube' and 'Connect the Restream account' in row['detail'] for row in rehearsal['rules'])
        assert any(row['title']=='OBS performance' and '60 fps' in row['detail'] for row in rehearsal['rules'])
        assert before==client.app.state.store.path.read_bytes()
        assert client.get(API+'/rehearsal',params={'preset':'missing'}).status_code==404
        obs.status='disconnected'
        offline=client.get(API+'/rehearsal').raise_for_status().json()
        assert offline['frame'] is None and offline['rules'][0]['state']=='check'

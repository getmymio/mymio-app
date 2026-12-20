import asyncio
from functools import partial
import time
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from mymio_heart.guest_room import GuestRoom
from mymio_heart.phone_camera import COOKIE, PHONE_TIMEOUT, SOURCE, SOURCE_URL, PhoneCamera, router
from mymio_heart.storage import Store


PATH = '/api/phone-camera'
PHONE_PATH = '/phone-camera-api'
HEADERS = {'X-Mymio-Phone-Camera':'1'}
HTTPS = 'https://phone.example.test'


class OBS:
    status = 'connected'

    def __init__(self):
        self.commands = asyncio.Lock()
        self.requests = []
        self.source = None
        self.offset = 0

    def _connected_socket(self):
        if self.status != 'connected':
            raise HTTPException(409, 'Connect OBS first.')
        return self

    async def _request(self, connection, method, args, message):
        self.requests.append((method,args))
        if method == 'GetCurrentProgramScene':
            return {'currentProgramSceneName':'Desktop show'}
        if method == 'GetInputList':
            return {'inputs':[{'inputName':SOURCE}] if self.source else []}
        if method == 'CreateInput':
            self.source = args['inputSettings']
        if method == 'GetInputSettings':
            return {'inputKind':'browser_source','inputSettings':self.source}
        if method == 'GetSceneItemList':
            return {'sceneItems':[{'sourceName':SOURCE}]}
        if method == 'GetInputAudioSyncOffset':
            return {'inputAudioSyncOffset':self.offset}
        if method == 'SetInputAudioSyncOffset':
            self.offset = args['inputAudioSyncOffset']
        return {}


def cameras(tmp_path):
    app = FastAPI()
    app.state.store = Store(tmp_path)
    app.state.obs = OBS()
    room = app.state.guest_room = GuestRoom(app.state,port=0)
    camera = app.state.phone_camera = PhoneCamera(app.state)
    check = SimpleNamespace(calls=0)

    async def listener():
        check.calls += 1

    room.ensure_capture_receiver = listener
    room.public_address = HTTPS
    app.include_router(router)
    return app,room.receiver(),room,camera,check


def phone_key(host,value=None):
    created = host.post(PATH+'/invite',headers=HEADERS,json=value or {}).raise_for_status().json()
    url = urlsplit(created['invite_url'])
    assert url.netloc == 'phone.example.test' and url.path == '/phone-camera/' and not url.query
    return created['camera']['id'],url.fragment


def pair(mobile,key):
    return mobile.post(PHONE_PATH+'/join',headers={'X-Mymio-Phone-Invite':key})


def test_pairing_is_one_time_expiring_and_separate_from_guest_credentials(tmp_path):
    app,receiver,room,camera,listener = cameras(tmp_path)
    with (TestClient(app,client=('127.0.0.1',50000)) as host,
          TestClient(app,client=('192.0.2.40',50001)) as remote,
          TestClient(receiver,base_url=HTTPS) as phone,
          TestClient(receiver,base_url=HTTPS) as other):
        assert host.post(PATH+'/invite',json={}).status_code == 403
        assert remote.get(PATH).status_code == 403
        assert phone.get(PATH+'/output/state').status_code == 404
        assert phone.get(PHONE_PATH+'/state').status_code == 404
        _,stale = phone_key(host)
        camera.camera.invite_until = time.time() - 1
        assert pair(phone,stale).status_code == 404
        ident,key = phone_key(host)
        assert listener.calls == 2
        assert key not in host.get(PATH).text
        assert phone.post('/guest-api/join',headers={'X-Guest-Ticket':key}).status_code == 404
        assert phone.post(PHONE_PATH+'/join',headers={'X-Mymio-Phone-Invite':key,'Sec-Fetch-Site':'cross-site'}).status_code == 403
        paired = pair(phone,key).raise_for_status()
        assert 'Secure' in paired.headers['set-cookie'] and 'HttpOnly' in paired.headers['set-cookie']
        assert 'Path=/phone-camera-api' in paired.headers['set-cookie']
        assert pair(other,key).status_code == 404
        assert phone.get(PHONE_PATH+'/state').raise_for_status().json() == {'paired':True,'microphone':False,'active':False}
        assert phone.get('/guest-api/room',headers={'X-Guest-Ticket':phone.cookies.get(COOKIE)}).status_code == 404
        page = phone.get('/phone-camera/').raise_for_status()
        assert 'display-capture=()' in page.headers['permissions-policy']
        assert '/phone-camera/phone-camera.js' in page.text
        assert key not in page.text
        assert room.capture_links_active()
        host.portal.call(partial(room.close,keep_receiver=room.capture_links_active()))
        assert room.public_address == HTTPS
        assert host.get(PATH).json()['camera']['id'] == ident
        assert host.delete(PATH+'/pair',headers=HEADERS).raise_for_status().json()['camera'] is None
        assert phone.get(PHONE_PATH+'/state').status_code == 404


def test_program_is_blank_until_preview_then_drops_and_requires_a_new_take(tmp_path):
    app,receiver,_,service,_ = cameras(tmp_path)
    with (TestClient(app,client=('127.0.0.1',50000)) as host, TestClient(receiver,base_url=HTTPS) as phone):
        identifier,key = phone_key(host,{'facing':'front','framing':'portrait','rotation':90,'fallback':'card'})
        pair(phone,key).raise_for_status()
        started = phone.post(PHONE_PATH+'/presence',json={'action':'start'}).raise_for_status().json()
        private = parse_qs(urlsplit(started['publisher']).query)
        assert private['facing'] == ['front'] and private['audiodevice'] == ['0'] and 'room' not in private
        path = PATH+'/output/state'
        assert host.get(path).json()['source'] is None
        preview = host.get(path+'?mode=preview').raise_for_status().json()
        assert preview['framing'] == 'portrait' and preview['rotation'] == 90
        assert parse_qs(urlsplit(preview['source']).query,keep_blank_values=True)['noaudio'] == ['']
        take = PATH+'/stage/take'
        value = {'identifier':identifier}
        health = {'identifier':identifier,'has_frame':True,'mode':'preview'}
        assert host.post(take,headers=HEADERS,json=value).status_code == 409
        assert host.post(PATH+'/output/health',json=health).status_code == 403
        assert host.post(PATH+'/output/health',headers=HEADERS,json=health).status_code == 204
        assert host.post(take,headers=HEADERS,json=value).raise_for_status().json()['camera']['on_air']
        assert host.get(path).json()['source']
        assert host.put(PATH+'/presentation',headers=HEADERS,json={'rotation':180}).status_code == 409
        take_number = host.get(path).json()['take']
        assert host.post(PATH+'/output/health',headers=HEADERS,json={**health,'mode':'program','has_frame':False,'take':take_number}).status_code == 204
        dropped = host.get(path).json()
        assert dropped['source'] is None and dropped['fallback'] == 'card'
        assert host.post(take,headers=HEADERS,json=value).status_code == 409
        assert host.post(PATH+'/output/health',headers=HEADERS,json=health).status_code == 204
        assert host.post(take,headers=HEADERS,json=value).status_code == 200
        host.post(PATH+'/output/health',headers=HEADERS,json={**health,'mode':'program','has_frame':False,'take':take_number}).raise_for_status()
        assert host.get(path).json()['source']
        service.camera.seen = time.monotonic()-PHONE_TIMEOUT-1
        assert host.get(path).json()['source'] is None
        assert phone.post(PHONE_PATH+'/presence',json={'action':'pulse'}).json() == {'active':False}
        resumed = phone.post(PHONE_PATH+'/presence',json={'action':'start'}).raise_for_status().json()
        assert resumed['active'] and not resumed['on_air']
        assert host.get(path).json()['source'] is None
        phone.post(PHONE_PATH+'/presence',json={'action':'stop'}).raise_for_status()
        assert host.get(path).json()['fallback'] == 'blank'


def test_audio_offset_verifies_only_the_managed_obs_source(tmp_path):
    app,_,_,_,_ = cameras(tmp_path)
    with TestClient(app,client=('127.0.0.1',50000)) as host:
        phone_key(host,{'microphone':True})
        obs = app.state.obs
        assert host.put(PATH+'/sync',headers=HEADERS,json={'milliseconds':120}).status_code == 409
        created = host.post(PATH+'/obs-source',headers=HEADERS).raise_for_status().json()
        assert created['camera']['obs_scene'] == 'Desktop show' and created['camera']['offset'] == 0
        assert obs.source == {'url':SOURCE_URL,'width':1280,'height':720,'reroute_audio':True}
        assert host.get(PATH+'/output/state').json()['source'] is None
        assert host.put(PATH+'/sync',headers=HEADERS,json={'milliseconds':120}).raise_for_status().json()['camera']['offset'] == 120
        assert ('SetInputAudioSyncOffset',{'inputName':SOURCE,'inputAudioSyncOffset':120}) in obs.requests
        assert ('StartStream',{}) not in obs.requests
        obs.source = {'url':'https://example.com/other-source','reroute_audio':True}
        assert host.put(PATH+'/sync',headers=HEADERS,json={'milliseconds':180}).status_code == 409
        assert obs.offset == 120

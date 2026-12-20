import asyncio
from io import BytesIO
from types import SimpleNamespace
import wave

from fastapi import FastAPI
from fastapi.testclient import TestClient

from mymio_heart import on_air_music
from mymio_heart.on_air_tools import OnAirTools, router
from mymio_heart.storage import Store


BASE = '/api/production/on-air'
HEADERS = {'X-Mymio-Production-Tools': '1'}


class OBS:
    status = 'connected'
    scene = 'Program'

    def __init__(self):
        self.socket = object()
        self.commands = asyncio.Lock()
        self._action_lock = asyncio.Lock()
        self.inputs = {}
        self.items = {}
        self.commands_sent = []
        self.media = 'OBS_MEDIA_STATE_STOPPED'

    def _connected_socket(self):
        return self.socket

    async def _program_scene(self, socket):
        assert socket is self.socket
        return self.scene

    async def _scene_items(self, socket, scene):
        assert socket is self.socket
        return [{'sourceName':name} for area,name in self.items if area==scene]

    async def _scene_source(self, socket, scene, name):
        assert socket is self.socket
        return list(self.items).index((scene,name)), self.items[(scene,name)]

    async def _set_visible(self, socket, scene, index, visible):
        assert socket is self.socket
        assert list(self.items)[index][0] == scene
        self.items[list(self.items)[index]]=visible

    async def _request(self,socket,method,data,failure):
        assert socket is self.socket
        self.commands_sent.append((method,data))
        if method=='GetInputList':
            return {'inputs':[{'inputName':name} for name in self.inputs]}
        if method=='GetInputSettings':
            return self.inputs[data['inputName']]
        if method=='SetInputSettings':
            self.inputs[data['inputName']]['inputSettings'].update(data['inputSettings'])
        if method in ('CreateInput','CreateSceneItem'):
            name = data.get('inputName') or data['sourceName']
            self.items[data['sceneName'],name] = data['sceneItemEnabled']
            if method=='CreateInput':
                self.inputs[name] = {key:data[key] for key in ('inputKind','inputSettings')}
        if method=='GetMediaInputStatus':
            return {'mediaState':self.media}
        if method=='TriggerMediaInputAction':
            action = data['mediaAction'].rsplit('_',1)[-1]
            self.media = {'RESTART':'OBS_MEDIA_STATE_PLAYING','PLAY':'OBS_MEDIA_STATE_PLAYING',
                          'PAUSE':'OBS_MEDIA_STATE_PAUSED','STOP':'OBS_MEDIA_STATE_STOPPED'}[action]
        return {}


class Mixer:
    def __init__(self):
        self.levels = {'Microphone USB':-11.2,'Private source':-3.}
        self.privacy_active = False
        self.duck = None
        self.config = {}

    async def meters_snapshot(self):
        return {'levels':self.levels}

    async def snapshot(self):
        return {'connected':True,'inputs':[{'name':name} for name in self.levels]}

    async def _collection(self,socket):
        return 'collection'

    def _settings(self,collection):
        return self.config

    def _save(self,collection,**change):
        self.config.update(change)


def workspace(path):
    app = FastAPI()
    app.include_router(router)
    app.state.allowed_origins = {'http://127.0.0.1:8765'}
    app.state.obs = OBS()
    app.state.obs_audio_mixer = Mixer()
    app.state.store = Store(path)
    app.state.on_air_tools = OnAirTools(app.state)

    async def viewers():
        return {'twitch':24,'youtube':0}

    app.state.show_recap = SimpleNamespace(audience_counts=viewers)
    return app


def waves():
    stream = BytesIO()
    with wave.open(stream,'wb') as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(8000)
        wav.writeframes(bytes(8000*2))
    return stream.getvalue()


def visible(client,kind,value=True):
    return client.post(f'{BASE}/widgets/{kind}/display',json={'visible':value},headers=HEADERS)


def output(client,kind):
    return client.get(f'{BASE}/output/{kind}/state').raise_for_status().json()


def test_widget_style_preview_does_not_publish_and_obs_add_is_idempotent(tmp_path):
    app = workspace(tmp_path)
    with TestClient(app,client=('127.0.0.1',55254),base_url='http://127.0.0.1:8765') as client:
        assert output(client,'lower-third') == {'visible':False}
        address = BASE+'/widgets/lower-third'
        assert client.put(address,json={'title':'PM host'}).status_code == 403
        assert client.put(address,headers={**HEADERS,'Origin':'https://example.net'},json={'title':'PM host'}).status_code == 403
        client.put(address,headers=HEADERS,json={'title':'PM host','subtitle':'Community show','accent':'#324fad'}).raise_for_status()
        assert output(client,'lower-third') == {'visible':False}
        visible(client,'lower-third').raise_for_status()
        assert output(client,'lower-third')['design']['title'] == 'PM host'
        client.put(address,headers=HEADERS,json={'title':'Edited offline'}).raise_for_status()
        assert output(client,'lower-third')['design']['title'] == 'PM host'
        for _ in range(2):
            created = client.post(address+'/obs',headers=HEADERS).raise_for_status().json()
            assert created['url'] == 'http://127.0.0.1:8765'+BASE+'/output/lower-third'
        assert len([method for method,data in app.state.obs.commands_sent if method=='CreateInput'])==1
        assert visible(client,'lower-third',False).status_code == 200
        assert output(client,'lower-third') == {'visible':False}
        doc=client.get(BASE+'/output/lower-third').raise_for_status()
        assert 'frame-ancestors' in doc.headers['Content-Security-Policy']
        assert doc.headers['Cache-Control']=='no-store'
        assert client.get(BASE+'/assets/on-air-widget.js').status_code==200
    with TestClient(app,client=('192.0.2.10',54321)) as remote:
        assert remote.get(BASE+'/output/lower-third/state').status_code == 403


def test_public_meters_only_expose_selected_inputs_and_known_audience_counts(tmp_path):
    app = workspace(tmp_path)
    with TestClient(app,client=('127.0.0.1',55254)) as client:
        assert visible(client,'levels').status_code==409
        client.put(BASE+'/widgets/levels',headers=HEADERS,json={
            'sources':{'mic':'Microphone USB','alerts':'Unreported input'},'meter_style':'history',
        }).raise_for_status()
        visible(client,'levels').raise_for_status()
        state = output(client,'levels')
        assert state['levels'] == {'mic':{'label':'Microphone','db':-11.2}}
        assert 'Private source' not in str(state)
        assert 'Microphone USB' not in str(state)
        app.state.obs_audio_mixer.privacy_active=True
        assert output(client,'levels')['visible'] is False
        visible(client,'viewers').raise_for_status()
        assert output(client,'viewers')['counts'] == {'twitch':24,'youtube':0}
        client.put(BASE+'/widgets/clock',headers=HEADERS,json={'clock_format':'12-hour'}).raise_for_status()
        visible(client,'clock').raise_for_status()
        assert output(client,'clock')['clock_format'] == '12-hour'


def test_playlist_uses_one_confirmed_obs_source_and_advances_after_end(tmp_path,monkeypatch):
    app = workspace(tmp_path)
    monkeypatch.setattr(on_air_music,'probe_audio',lambda _:1.)
    music = app.state.on_air_tools.music
    source = on_air_music.MUSIC_SOURCE
    with TestClient(app,client=('127.0.0.1',55254)) as client:
        assert client.post(BASE+'/music/obs',headers=HEADERS).status_code==409
        url = BASE+'/music/tracks'
        for title in ('First','Second'):
            data = client.post(url,headers=HEADERS,files={'file':(title+'.wav',waves(),'audio/wav')}).raise_for_status().json()
        first,second = [row['id'] for row in data['tracks']]
        assert client.get(f'{url}/{first}/preview',headers={'Range':'bytes=0-15'}).status_code==206
        assert client.post(BASE+'/music/control',headers=HEADERS,json={'action':'play','track':first}).status_code==409
        client.post(BASE+'/music/obs',headers=HEADERS).raise_for_status()
        assert app.state.obs.items[('Program',source)] is False
        assert client.get(BASE+'/music').json()['active'] is None
        player = BASE+'/music/control'
        client.post(player,headers=HEADERS,json={'action':'play','track':first}).raise_for_status()
        assert app.state.obs.items[('Program',source)] is True
        assert client.delete(f'{url}/{first}',headers=HEADERS).status_code==409
        visible(client,'now-playing').raise_for_status()
        assert output(client,'now-playing')['track'] == {'title':'First','phase':'playing'}

        async def playback_ended():
            app.state.obs.media = 'OBS_MEDIA_STATE_ENDED'
            music.observe(app.state.obs.socket,'MediaInputPlaybackEnded',{'inputName':source})
            await music.task

        client.portal.call(playback_ended)
        assert client.get(BASE+'/music').json()['active']==second
        assert output(client,'now-playing')['track']['title']=='Second'
        client.portal.call(music.observe,app.state.obs.socket,'SceneItemEnableStateChanged',
                           {'sceneName':'Program','sceneItemId':0,'sceneItemEnabled':False})
        assert output(client,'now-playing')['visible'] is False
        client.portal.call(music.observe,app.state.obs.socket,'SceneItemEnableStateChanged',
                           {'sceneName':'Program','sceneItemId':0,'sceneItemEnabled':True})
        assert client.put(BASE+'/music/ducking',headers=HEADERS,json={'db':12}).status_code==200
        assert app.state.obs_audio_mixer.config['duck']=={'source':source,'db':12.}
        client.post(player,headers=HEADERS,json={'action':'pause'}).raise_for_status()
        assert output(client,'now-playing')['track']['phase']=='paused'
        client.post(player,headers=HEADERS,json={'action':'stop'}).raise_for_status()
        assert output(client,'now-playing')['visible'] is False
        assert len(app.state.obs.inputs)==1

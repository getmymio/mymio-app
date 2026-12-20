"""Exercise OBS projectors, network fallback and timed media without a live stream."""
import asyncio
import io
import json
import time
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from mymio_heart import production_network
from mymio_heart.obs_production import ObsProduction
from mymio_heart.producer_monitor import router as monitor
from mymio_heart.production_media import ProductionMedia, router as playlist
from mymio_heart.production_network import NetworkSources, router as network
from mymio_heart.production_source_record import SHOWS, SourceRecords, router as recordings
from mymio_heart.show_highlights import _save_marker
from mymio_heart.storage import Store

HEADERS = {'X-Mymio-Production-Tools': '1'}
MEDIA = '/api/production/media-playlist'
FEEDS = '/api/production/network-sources'
MONITOR = '/api/production/monitor'


class OBS:
    def __init__(self):
        self.socket, self.commands = object(), asyncio.Lock()
        self.host, self.status = 'localhost', 'connected'
        self.program, self.collection = 'Desk', 'Show'
        self.studio = True
        self.calls = []
        self.inputs = {}
        self.items = {'Desk': {2: {'sourceName': 'Backup card', 'sourceUuid': 'backup', 'sceneItemId': 2, 'sceneItemEnabled': False}}, 'Media': {}}
        self.item_count = 100
        self.network_state = 'OBS_MEDIA_STATE_PLAYING'

    def _connected_socket(self):
        return self.socket

    async def scene_image(self, socket, source):
        return 'data:image/jpeg;base64,/9j/2Q=='

    async def _request(self, socket, command, value, failure):
        assert socket is self.socket
        self.calls.append((command, value.copy()))
        if command == 'GetSceneList':
            return {'currentProgramSceneName': self.program, 'currentPreviewSceneName': 'Media',
                    'scenes': [{'sceneName': name} for name in self.items]}
        if command == 'GetCurrentProgramScene':
            return {'currentProgramSceneName': self.program}
        if command == 'SetCurrentProgramScene':
            self.program = value['sceneName']
        if command == 'GetSceneCollectionList':
            return {'currentSceneCollectionName': self.collection}
        if command == 'GetStudioModeEnabled':
            return {'studioModeEnabled': self.studio}
        if command == 'GetSceneItemList':
            return {'sceneItems': list(self.items[value['sceneName']].values())}
        if command == 'GetMonitorList':
            return {'monitors': [{'monitorName': 'Second display', 'monitorIndex': 1, 'monitorWidth': 1920, 'monitorHeight': 1080}]}
        if command == 'GetInputKindList':
            return {'inputKinds': ['ffmpeg_source', 'ndi_source', 'image_source']}
        if command == 'GetInputList':
            return {'inputs': [{'inputName': row['sourceName']} for row in self.inputs.values()]}
        if command == 'GetVideoSettings':
            return {'baseWidth': 1920, 'baseHeight': 1080}
        if command == 'CreateInput':
            self.item_count += 1
            scene = value['sceneName']
            name = value['inputName']
            row = {'sourceName':name, 'sourceUuid':str(self.item_count), 'sceneItemId':self.item_count,
                   'sceneItemEnabled':value['sceneItemEnabled'], 'scene':scene, 'cursor':0,
                   'media':'OBS_MEDIA_STATE_PLAYING', 'local':value['inputSettings'].get('is_local_file'), 'mute':False}
            self.inputs[row['sourceUuid']] = self.items[scene][self.item_count] = row
            return {'sceneItemId': self.item_count, 'inputUuid': row['sourceUuid']}
        if command == 'SetSceneItemEnabled':
            self.items[value['sceneName']][value['sceneItemId']]['sceneItemEnabled'] = value['sceneItemEnabled']
        if command in {'GetMediaInputStatus', 'SetInputMute', 'GetInputMute', 'GetInputVolume', 'TriggerMediaInputAction', 'SetMediaInputCursor', 'RemoveInput'}:
            row = self.inputs[value['inputUuid']]
            if command == 'GetMediaInputStatus':
                if not row['local']:
                    return {'mediaState': self.network_state}
                if row['media'] == 'OBS_MEDIA_STATE_PLAYING':
                    row['cursor'] += 100
                return {'mediaState': row['media'], 'mediaCursor':row['cursor']}
            if command == 'SetInputMute':
                row['mute'] = value['inputMuted']
            if command == 'GetInputMute':
                return {'inputMuted': row['mute']}
            if command == 'GetInputVolume':
                return {'inputVolumeDb': -4}
            if command == 'SetMediaInputCursor':
                row['cursor'] = value['mediaCursor']
            if command == 'TriggerMediaInputAction':
                row['media'] = 'OBS_MEDIA_STATE_PAUSED' if value['mediaAction'].endswith('_PAUSE') else 'OBS_MEDIA_STATE_PLAYING'
            if command == 'RemoveInput':
                self.items[row['scene']].pop(row['sceneItemId'])
                self.inputs.pop(row['sourceUuid'])
        if command in {'GetStreamStatus','GetRecordStatus'}:
            return {'outputActive': command == 'GetStreamStatus'}
        if command == 'GetStats':
            return {'activeFps': 60, 'renderSkippedFrames': 3, 'outputSkippedFrames': 1}
        return {}


def workspace(tmp_path, client='127.0.0.1'):
    @asynccontextmanager
    async def lifespan(app):
        yield
        await app.state.production_network.close()
        await app.state.production_media.close()

    async def levels():
        return {'levels': {'Mic': -18}}

    app = FastAPI(lifespan=lifespan)
    app.include_router(playlist)
    app.include_router(network)
    app.include_router(monitor)
    app.include_router(recordings)
    state = app.state
    state.store, state.obs = Store(tmp_path), OBS()
    state.obs_production = ObsProduction(state)
    state.production_media = ProductionMedia(state)
    state.production_network = NetworkSources(state)
    state.source_records = SourceRecords(state)
    state.live_queue = SimpleNamespace(snapshot=lambda _: {'counts': {'held': 2},'active':None,'settings':{'paused':False},'scene':{}})
    state.obs_audio_mixer = SimpleNamespace(meters_snapshot=levels)
    return TestClient(app, client=(client,43833)), state


def wait_for(client, path, predicate, *, timeout=6):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = client.get(path).json()
        if predicate(result):
            return result
        time.sleep(.045)
    raise AssertionError(result)


def test_monitor_uses_native_projectors_and_only_shows_queue_counts(tmp_path):
    client, state = workspace(tmp_path)
    with client:
        status = client.get(MONITOR + '?meters=true').json()
        assert status['streaming'] and status['levels'] == {'Mic': -18} and status['queue'] == {'held': 2}
        assert client.get(MONITOR + '/projectors').json()['sources'] == ['Desk', 'Media']
        args = {'view': 'program', 'monitor': 1, 'monitor_name': 'Second display'}
        assert client.post(MONITOR+'/projector', json=args).status_code == 403
        assert client.post(MONITOR+'/projector', json={**args, 'monitor_name':'Changed'},headers=HEADERS).status_code == 409
        assert client.post(MONITOR+'/projector', json=args,headers=HEADERS).is_success
        assert state.obs.calls[-1] == ('OpenVideoMixProjector', {'monitorIndex':1, 'videoMixType':'OBS_WEBSOCKET_VIDEO_MIX_TYPE_PROGRAM'})
        state.obs.studio = False
        assert client.post(MONITOR+'/projector', json={'view':'preview'},headers=HEADERS).status_code == 409
        assert client.post(MONITOR+'/projector', json={'view':'source','source':'Desk'},headers=HEADERS).is_success


def test_network_source_never_echoes_address_and_switches_backup_by_item(tmp_path, monkeypatch):
    monkeypatch.setattr(production_network,'CHECK_INTERVAL',.08)
    client, state = workspace(tmp_path)
    with client:
        args = {'name':'Remote guest','scene':'Desk','collection':'Show','protocol':'rtsp','address':'rtsp://user:secret@local.test/live','backup_id':2}
        assert client.post(FEEDS, json={**args,'address':'file:///C:/private'},headers=HEADERS).status_code == 422
        result = client.post(FEEDS, json=args,headers=HEADERS)
        assert result.is_success and 'secret' not in result.text and 'secret' not in client.get(FEEDS).text
        url = f"{FEEDS}/{result.json()['id']}"
        assert not client.get(url+'/signal').json()['shown']
        for action, expected in [('show',(True,False)),('fallback',(False,True)),('show',(True,False))]:
            assert client.post(url+'/'+action,headers=HEADERS).is_success
            status=client.get(url+'/signal').json()
            assert (status['shown'],status['backup_shown']) == expected
        assert client.post(url+'/arm',headers=HEADERS).is_success
        state.obs.program='Media'
        result=wait_for(client,url+'/signal',lambda value:not value['armed'])
        assert result['shown'] and not result['backup_shown']
        assert 'disarmed' in result['message']
        state.obs.program='Desk'
        state.obs.network_state='OBS_MEDIA_STATE_ERROR'
        assert client.post(url+'/arm',headers=HEADERS).is_success
        result=wait_for(client,url+'/signal',lambda value:not value['armed'])
        assert not result['shown'] and result['backup_shown']
        assert state.obs.program=='Desk'
    remote, _ = workspace(tmp_path, '192.168.1.10')
    assert remote.get(FEEDS).status_code == 403


def test_playlist_seek_precedes_visibility_then_holds_for_manual_slide(tmp_path):
    client, state = workspace(tmp_path)
    identifier = 'a'*32
    folder = tmp_path / 'studio-video' / 'sources' / identifier
    folder.mkdir(parents=True)
    (folder/'source.media').write_bytes(b'fake media for OBS simulator')
    (folder/'source.json').write_text(json.dumps({'name':'Cue.mp4','duration':3,'width':640,'height':360}),encoding='utf-8')
    image = io.BytesIO()
    Image.new('RGBA',(10,10),'blue').save(image,'PNG')
    with client:
        upload = client.post(MEDIA+'/assets',files={'file':('Sponsor.png',image.getvalue(),'image/png')},headers=HEADERS)
        assert upload.status_code == 200
        slide = upload.json()['id']
        assert client.get(MEDIA+f'/preview/image/{slide}').content.startswith(b'\x89PNG')
        data = {'name':'Main show','scene':'Media','collection':'Show','finish':'return',
                'clips':[{'id':identifier,'kind':'recording','in_ms':500,'out_ms':800},
                         {'id':slide,'kind':'image','still_ms':500,'cue':'manual'}]}
        invalid = {'clips':[{**data['clips'][0],'out_ms':4000}]}
        assert client.post(MEDIA+'/lists',json={**data,**invalid},headers=HEADERS).status_code == 422
        saved = client.post(MEDIA+'/lists',json=data,headers=HEADERS)
        assert saved.is_success, saved.text
        request = {'identifier':saved.json()['id'],'expected_program':'Old scene'}
        assert client.post(MEDIA+'/play',json=request,headers=HEADERS).status_code == 409
        assert client.post(MEDIA+'/play',json={**request,'expected_program':'Desk'},headers=HEADERS).is_success
        wait_for(client,MEDIA,lambda value:(value['active'] or {}).get('phase')=='Next clip ready')
        actions = [command for command, _ in state.obs.calls]
        assert actions.index('SetMediaInputCursor') < actions.index('SetSceneItemEnabled')
        assert state.obs.program == 'Media'
        assert client.post(MEDIA+'/control/next', headers=HEADERS).is_success
        assert wait_for(client,MEDIA,lambda value:value['active'] is None)['message']=='Playlist finished.'
        assert state.obs.program == 'Desk' and not state.obs.items['Media']


def test_recording_alignment_includes_cue_cards_show_markers(tmp_path):
    client, state = workspace(tmp_path)
    state.store.data[SHOWS] = [{'id':'session','program':'video','takes':[],'imports':{},'start':1000,'end':1010}]
    for stamp, title, key, seconds in [(999,'Before',None,None),(1001,'Intro',None,None),(1005,'Game', 'session',3.25)]:
        _save_marker(state.store, title=title, kind='manual', created_at=datetime.fromtimestamp(stamp,timezone.utc).isoformat(),
                     recording_key=key, recording_seconds=seconds)
    with client:
        result = client.get('/api/production/source-records/session/alignment')
        assert result.is_success
        assert [(row['title'],row['seconds'],row['estimated']) for row in result.json()['markers']] == [
            ('Intro',1,True),('Game',3.25,False)]

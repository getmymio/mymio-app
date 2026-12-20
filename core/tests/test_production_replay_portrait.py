"""Exercise explicit program controls through their desktop routes."""
import asyncio
import copy
from contextlib import asynccontextmanager
import json
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import pytest

from mymio_heart import production_portrait, production_replay
from mymio_heart.obs import OBSRequestRejected
from mymio_heart.storage import Store


REPLAY = '/api/production/replay'
PORTRAIT = '/api/production/portrait'
CONTROL = {'X-Mymio-Production-Tools': '1'}
CLIP = 'a' * 32


class OBS:
    """Return protocol payloads and record destructive calls in order."""

    def __init__(self):
        self.status = 'connected'
        self.scene = 'Desk'
        self.scenes = ('Desk', 'Replay', 'Interview', 'Break')
        self.commands = asyncio.Lock()
        self.socket = object()
        self.calls = []
        self.media = 'OBS_MEDIA_STATE_PLAYING'
        self.aitum = True
        self.confirm_portrait = True
        self.portrait = 'Vertical desk'
        self.portrait_streaming = False
        self.portrait_recording = False

    def _connected_socket(self):
        if self.status != 'connected':
            raise HTTPException(409, 'OBS disconnected.')
        return self.socket

    def cut(self, scene):
        self.scene = scene
        self.production_replay.observe_event(self.socket, 'CurrentProgramSceneChanged', {'sceneName':scene})

    async def _request(self, socket, command, data, error):
        assert socket is self.socket
        self.calls.append((command, data))
        if command == 'GetCurrentProgramScene':
            return {'currentProgramSceneName':self.scene}
        if command == 'CreateInput':
            return {'sceneItemId':10}
        if command == 'GetVideoSettings':
            return {'baseWidth':1920, 'baseHeight':1080}
        if command == 'SetCurrentProgramScene':
            self.cut(data['sceneName'])
        elif command == 'GetMediaInputStatus':
            return {'mediaState': self.media}
        elif command == 'GetSourceScreenshot':
            return {'imageData':'data:image/jpeg;base64,/9j/2Q=='}
        elif command == 'CallVendorRequest':
            assert data['vendorName'] == 'aitum-vertical-canvas'
            if not self.aitum:
                raise OBSRequestRejected(409, error)
            request = data['requestType']
            requested = data['requestData']
            response = {'success':True}
            if request != 'switch_scene' and requested != {'width':1080,'height':1920}:
                return {'responseData':{'success':False}}
            if request == 'current_scene':
                response['scene'] = self.portrait
            elif request == 'get_scenes':
                response['scenes'] = [{'name':'Vertical desk'}, {'name':'Vertical interview'}, {'name':'Vertical desk'}]
            elif request == 'status':
                response.update(streaming=self.portrait_streaming, recording=self.portrait_recording)
            elif request == 'switch_scene':
                if self.confirm_portrait:
                    self.portrait = requested['scene']
            elif request == 'start_streaming':
                self.portrait_streaming = True
            else:
                raise AssertionError(f'Unexpected Aitum vendor command {request}')
            return {'responseData':response}
        elif command not in ('SetSceneItemTransform', 'RemoveInput'):
            raise AssertionError(f'Unexpected OBS command {command}')
        return {}


def workspace(folder, host='127.0.0.1'):
    @asynccontextmanager
    async def lifespan(app):
        try:
            yield
        finally:
            await app.state.production_replay.close()

    app = FastAPI(lifespan=lifespan)
    app.include_router(production_replay.router)
    app.include_router(production_portrait.router)
    app.state.store = Store(folder)
    app.state.obs = OBS()
    app.state.production_replay = production_replay.ReplayDesk(app.state)
    app.state.obs.production_replay = app.state.production_replay
    return TestClient(app, client=(host, 43833))


def capture(client, monkeypatch):
    store = client.app.state.store
    source = store.root / 'studio-video' / 'sources' / CLIP
    source.mkdir(parents=True)
    (source / 'source.media').write_bytes(b'fixture')
    (source / 'source.json').write_text(json.dumps({'id': CLIP}), encoding='utf-8')

    async def save(state, *, save):
        assert save and state is client.app.state
        return {'id':CLIP, 'name':'Winning play', 'duration':2.5, 'media_url':'/private-preview'}

    monkeypatch.setattr(production_replay, 'open_replay', save)
    client.post(REPLAY+'/capture', headers=CONTROL).raise_for_status()

    async def saved():
        await client.app.state.production_replay.capture

    client.portal.call(saved)


def test_share_one_input_with_independent_portrait_geometry(tmp_path):
    with workspace(tmp_path) as client:
        state = client.app.state
        obs = state.obs
        old_request = obs._request
        can_record = False
        landscape = {'sceneItemId':9,'sourceName':'Camera','sourceUuid':'camera-source','inputKind':'browser_source',
            'sceneItemEnabled':True,'sceneItemLocked':False,'sceneItemTransform':{
                'positionX':100,'positionY':150,'alignment':5,'width':800,'height':450,'sourceWidth':1920,'sourceHeight':1080}}
        portrait = []

        async def collection(_):
            return 'Main collection'

        async def request(socket, command, data, error):
            if command == 'GetSceneCollectionList':
                return {'currentSceneCollectionName':'Main collection'}
            if command == 'GetSceneList':
                return {'currentProgramSceneName':'Desk','scenes':[{'sceneName':name} for name in obs.scenes]}
            if command in ('GetStreamStatus','GetRecordStatus'):
                return {'outputActive':can_record}
            if command == 'GetSceneItemList':
                return {'sceneItems':[copy.deepcopy(landscape)] if data['sceneName']=='Desk' else copy.deepcopy(portrait)}
            if command == 'CreateSceneItem':
                assert data == {'sceneName':'Vertical desk','sourceName':'Camera','sceneItemEnabled':False}
                portrait.append({**copy.deepcopy(landscape),'sceneItemId':3,'sceneItemEnabled':False})
                portrait[0]['sceneItemTransform'].update(positionX=0,positionY=0)
                return {'sceneItemId':3}
            if command == 'SetSceneItemTransform':
                assert data['sceneName']=='Vertical desk' and data['sceneItemId']==3
                portrait[0]['sceneItemTransform'].update(data['sceneItemTransform'])
                return {}
            return await old_request(socket,command,data,error)

        obs._request = request
        state.obs_audio_mixer = SimpleNamespace(_collection=collection)
        pair = {'landscape':'Desk','portrait':'Vertical desk'}
        state.store.data['production_portrait'] = {'pairs':[pair]}
        path = PORTRAIT+'/match'
        initial = client.get(path,params=pair).raise_for_status().json()
        assert initial['rows'][0]['link_available']
        payload = {**pair,'item':9,'portrait_revision':initial['portrait_revision'],
                   'landscape_revision':initial['landscape_revision'],'action':'link'}
        can_record = True
        assert client.patch(path,json=payload,headers=CONTROL).status_code == 409
        can_record = False
        linked = client.patch(path,json=payload,headers=CONTROL).raise_for_status().json()
        assert not portrait[0]['sceneItemEnabled'] and linked['rows'][0]['portrait_id'] == 3
        assert client.patch(path,json=payload,headers=CONTROL).status_code == 409
        positioned = client.patch(path,json={**payload,'action':'copy_placement','portrait_revision':linked['portrait_revision']},
                                  headers=CONTROL).raise_for_status().json()
        assert positioned['rows'][0]['portrait']['x'] == 56.25
        assert positioned['rows'][0]['landscape']['x'] == 100


def test_portrait_cut_and_edits_are_scoped_and_leave_main_audio_tracks_alone(tmp_path):
    with workspace(tmp_path) as client:
        state = client.app.state
        obs = state.obs
        old_request = obs._request
        tracks = {str(i):i in (1,2,5) for i in range(1,7)}
        layers = [{'sceneItemId':7,'sourceName':'Webcam','sceneItemEnabled':True,'sceneItemLocked':False,'sceneItemTransform':{}}]
        live = False

        async def collection(_):
            return 'Main collection'

        async def routing(_):
            return {'stream_track':1,'vod_track':2,'recording_tracks':[3,4]}

        async def inputs(_, scene):
            assert scene is None
            return {'Mic':'mic-uuid'}, []

        async def request(socket, command, data, error):
            if command == 'GetInputAudioTracks':
                assert data == {'inputUuid':'mic-uuid'}
                return {'inputAudioTracks':tracks.copy()}
            if command == 'SetInputAudioTracks':
                assert data == {'inputUuid':'mic-uuid','inputAudioTracks':{'5':False}}
                tracks.update(data['inputAudioTracks'])
                return {}
            if command in ('GetStreamStatus','GetRecordStatus'):
                return {'outputActive':live}
            if command == 'GetSceneItemList':
                assert data['sceneName'] == 'Vertical interview'
                return {'sceneItems':layers}
            if command == 'SetSceneItemEnabled':
                assert data == {'sceneName':'Vertical interview','sceneItemId':7,'sceneItemEnabled':False}
                layers[0]['sceneItemEnabled'] = False
                return {}
            return await old_request(socket, command, data, error)

        obs._request = request
        state.obs_audio_mixer = SimpleNamespace(output_routing=routing,_collection=collection,_input_map=inputs)
        cut = {'scene':'Vertical interview','expected_current':'Vertical desk'}
        result = client.post(PORTRAIT+'/take/portrait-only',headers=CONTROL,json=cut).raise_for_status().json()
        assert result['portrait'] == 'Vertical interview' and result['landscape'] == 'Desk'
        assert not any(command == 'SetCurrentProgramScene' for command, _ in obs.calls)
        assert client.post(PORTRAIT+'/take/portrait-only',headers=CONTROL,json=cut).status_code == 409

        layer_response = client.get(PORTRAIT+'/layers',params={'scene':'Vertical interview'}).raise_for_status().json()
        edit = {'scene':'Vertical interview','item':7,'source':'Webcam','revision':layer_response['revision'],'action':'hide'}
        live = True
        assert client.patch(PORTRAIT+'/layers',headers=CONTROL,json=edit).status_code == 409
        assert layers[0]['sceneItemEnabled']
        live = False
        assert not client.patch(PORTRAIT+'/layers',headers=CONTROL,json=edit).raise_for_status().json()['layers'][0]['enabled']
        assert client.patch(PORTRAIT+'/layers',headers=CONTROL,json=edit).status_code == 409

        mix = client.get(PORTRAIT+'/audio').raise_for_status().json()
        assert mix['tracks'] == [5,6] and mix['inputs'] == [{'name':'Mic','enabled':[1,2,5]}]
        change = {'track':5,'name':'Mic','expected':True,'enabled':False,'collection':mix['collection'],'confirmed_in_aitum':True}
        assert client.patch(PORTRAIT+'/audio',headers=CONTROL,json={**change,'track':1}).status_code == 409
        assert client.patch(PORTRAIT+'/audio',headers=CONTROL,json=change).raise_for_status().json() == {'enabled':False}
        assert {int(track) for track,on in tracks.items() if on} == {1,2}


def test_capture_stays_private_until_explicit_take_and_auto_returns(tmp_path, monkeypatch):
    with workspace(tmp_path) as client:
        obs = client.app.state.obs
        capture(client, monkeypatch)
        queued = client.get(REPLAY).raise_for_status().json()
        assert queued['queue'][0]['preview'] == '/private-preview'
        assert queued['program'] == 'Desk' and queued['active'] is None
        assert not obs.calls

        play = {'id':CLIP, 'scene':'Replay', 'expected_program':'Desk'}
        assert client.post(REPLAY+'/play', json=play).status_code == 403
        assert client.post(REPLAY+'/play', headers=CONTROL, json={**play, 'expected_program':'Interview'}).status_code == 409
        assert not any(command == 'CreateInput' for command, _ in obs.calls)
        taken = client.post(REPLAY+'/play', headers=CONTROL, json=play).raise_for_status().json()
        assert taken['active'] == {'id':CLIP, 'scene':'Replay', 'previous':'Desk'}
        assert taken['program'] == 'Replay'
        request = next(payload for command, payload in obs.calls if command == 'CreateInput')
        assert request['inputKind'] == 'ffmpeg_source' and request['inputSettings']['is_local_file']
        assert client.delete(REPLAY+'/queue/'+CLIP, headers=CONTROL).status_code == 409

        async def end():
            obs.media = 'OBS_MEDIA_STATE_ENDED'
            await client.app.state.production_replay.monitor

        client.portal.call(end)
        status = client.get(REPLAY).raise_for_status().json()
        assert status['program'] == 'Desk' and status['active'] is None
        assert ('RemoveInput', {'inputName':request['inputName']}) in obs.calls


def test_replay_overlay_trims_privately_and_never_changes_program(tmp_path,monkeypatch):
    with workspace(tmp_path) as client:
        obs=client.app.state.obs
        capture(client,monkeypatch)
        request=obs._request

        async def extended_obs(socket, command, fields, error):
            if command in {'SetInputMute','SetInputVolume','SetSceneItemEnabled','SetMediaInputCursor','TriggerMediaInputAction'}:
                obs.calls.append((command,fields))
                return {}
            return await request(socket,command,fields,error)

        obs._request=extended_obs
        def encode(source,output,start,end,cancel):
            assert source.name=='source.media' and (start,end)==(200,1600)
            output.write_bytes(b'private replay')

        monkeypatch.setattr(production_replay,'encode_selection',encode)
        selection={'id':CLIP,'start_ms':200,'end_ms':1600}
        take={**selection,'expected_program':'Desk','position':'top_left','speed':75,'loop':True}
        assert client.post(REPLAY+'/overlay/take',headers=CONTROL,json=take).status_code==409
        assert client.post(REPLAY+'/overlay/prepare',headers=CONTROL,json=selection).status_code==200

        async def prepared():
            await client.app.state.production_replay.preparation

        client.portal.call(prepared)
        ready=client.get(REPLAY).raise_for_status().json()
        assert 'path' not in ready['prepared'][CLIP]
        assert client.get(ready['prepared'][CLIP]['preview']).content==b'private replay'
        assert not obs.calls

        response=client.post(REPLAY+'/overlay/take',headers=CONTROL,json=take).raise_for_status().json()
        assert response['active']['overlay'] and response['active']['duration_ms']==1400
        created=next(fields for command,fields in obs.calls if command=='CreateInput')
        assert created['sceneName']=='Desk' and not created['sceneItemEnabled']
        assert created['inputSettings']['looping'] and created['inputSettings']['speed_percent']==75
        names=[command for command,_ in obs.calls]
        assert names.index('SetInputMute')<names.index('SetSceneItemEnabled')
        assert client.post(REPLAY+'/overlay/control',headers=CONTROL,json={'action':'seek','value':1200}).status_code==200
        assert client.post(REPLAY+'/overlay/control',headers=CONTROL,json={'action':'seek','value':1600}).status_code==422
        assert client.post(REPLAY+'/return',headers=CONTROL).raise_for_status().json()['active'] is None
        assert obs.scene=='Desk' and not any(command=='SetCurrentProgramScene' for command,_ in obs.calls)
        assert any(command=='RemoveInput' for command,_ in obs.calls)


def test_manual_scene_overrides_replay_return_and_remote_cannot_take(tmp_path, monkeypatch):
    with workspace(tmp_path, host='192.0.2.51') as remote:
        assert remote.get(REPLAY).status_code == 403
        assert remote.post(REPLAY+'/capture', headers=CONTROL).status_code == 403
        assert remote.get(PORTRAIT).status_code == 403

    with workspace(tmp_path) as client:
        obs = client.app.state.obs
        capture(client, monkeypatch)
        client.post(REPLAY+'/play', headers=CONTROL, json={
            'id':CLIP, 'scene':'Replay', 'expected_program':'Desk',
        }).raise_for_status()

        async def change_scene():
            obs.cut('Interview')
            obs.media = 'OBS_MEDIA_STATE_ENDED'
            await client.app.state.production_replay.monitor

        client.portal.call(change_scene)
        state = client.get(REPLAY).raise_for_status().json()
        assert state['program'] == 'Interview' and state['active'] is None
        assert 'Automatic return was cancelled' in state['message']
        assert [payload['sceneName'] for name,payload in obs.calls if name == 'SetCurrentProgramScene'] == ['Replay']


@pytest.mark.parametrize('during_final_check', [False, True])
def test_switching_away_and_back_still_cancels_automatic_return(tmp_path, monkeypatch, during_final_check):
    with workspace(tmp_path) as client:
        obs = client.app.state.obs
        capture(client, monkeypatch)
        client.post(REPLAY+'/play', headers=CONTROL, json={
            'id':CLIP, 'scene':'Replay', 'expected_program':'Desk',
        }).raise_for_status()

        def switch_away_and_back():
            obs.cut('Interview')
            obs.cut('Replay')

        async def end():
            if during_final_check:
                request = obs._request
                program_reads = 0

                async def observe_program(socket, command, data, error):
                    nonlocal program_reads
                    if command == 'GetCurrentProgramScene':
                        program_reads += 1
                        if program_reads == 2:
                            switch_away_and_back()
                    return await request(socket, command, data, error)

                monkeypatch.setattr(obs, '_request', observe_program)
            else:
                switch_away_and_back()
            obs.media = 'OBS_MEDIA_STATE_ENDED'
            await client.app.state.production_replay.monitor

        client.portal.call(end)
        state = client.get(REPLAY).raise_for_status().json()
        assert state['program'] == 'Replay' and state['active'] is None
        assert 'Automatic return was cancelled' in state['message']
        assert [payload['sceneName'] for name,payload in obs.calls if name == 'SetCurrentProgramScene'] == ['Replay']
        assert any(name == 'RemoveInput' for name,_ in obs.calls)


def test_portrait_discovers_vendor_and_takes_verified_pair(tmp_path):
    with workspace(tmp_path) as client:
        obs = client.app.state.obs
        obs.aitum = False
        unavailable = client.get(PORTRAIT).raise_for_status().json()
        assert unavailable['status'] == 'unavailable' and 'Aitum Vertical' in unavailable['message']

        obs.aitum = True
        settings = {'pairs':[{'landscape':'Interview','portrait':'Vertical interview'}]}
        saved = client.put(PORTRAIT, headers=CONTROL, json=settings).raise_for_status().json()
        assert saved['status'] == 'ready'
        assert saved['portrait'] == 'Vertical desk'
        assert saved['portrait_scenes'] == ['Vertical desk', 'Vertical interview']
        assert client.put(PORTRAIT, headers=CONTROL, json={
            'pairs':settings['pairs']*2,
        }).status_code == 422
        assert client.get(PORTRAIT+'/preview/portrait?scene=Vertical%20interview').content == b'\xff\xd8\xff\xd9'

        command = {'landscape':'Interview','expected_portrait':'Vertical interview',
                   'current_landscape':'Desk','current_portrait':'Vertical desk'}
        assert client.post(PORTRAIT+'/take', json=command).status_code == 403
        assert client.post(PORTRAIT+'/take', headers=CONTROL, json={
            **command, 'expected_portrait':'Vertical desk',
        }).status_code == 409
        assert obs.scene == 'Desk' and obs.portrait == 'Vertical desk'
        assert not any(data.get('requestType') == 'switch_scene' for _, data in obs.calls)
        assert client.post(PORTRAIT+'/take', headers=CONTROL, json={
            **command, 'current_landscape':'Break',
        }).status_code == 409
        assert obs.portrait == 'Vertical desk'
        taken = client.post(PORTRAIT+'/take', headers=CONTROL, json=command).raise_for_status().json()
        assert (taken['landscape'], taken['portrait']) == ('Interview','Vertical interview')

        assert client.post(PORTRAIT+'/streaming/output', headers=CONTROL, json={
            'scene':'Vertical desk','active':True,
        }).status_code == 409
        started = client.post(PORTRAIT+'/streaming/output', headers=CONTROL, json={
            'scene':'Vertical interview','active':True,
        }).raise_for_status().json()
        assert started['streaming'] is True and started['recording'] is False

    with workspace(tmp_path) as reopened:
        assert reopened.get(PORTRAIT).raise_for_status().json()['settings']['pairs'] == settings['pairs']


def test_portrait_timeout_leaves_landscape_untouched(tmp_path):
    with workspace(tmp_path) as client:
        obs = client.app.state.obs
        obs.confirm_portrait = False
        client.put(PORTRAIT, headers=CONTROL, json={
            'pairs':[{'landscape':'Interview','portrait':'Vertical interview'}],
        }).raise_for_status()
        timed_out = client.post(PORTRAIT+'/take', headers=CONTROL, json={
            'landscape':'Interview','expected_portrait':'Vertical interview',
            'current_landscape':'Desk','current_portrait':'Vertical desk',
        })
        assert timed_out.status_code == 409
        assert 'did not confirm' in timed_out.json()['detail']
        assert obs.scene == 'Desk'
        assert not any(name == 'SetCurrentProgramScene' for name, _ in obs.calls)

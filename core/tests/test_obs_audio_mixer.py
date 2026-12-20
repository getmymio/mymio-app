import asyncio
from contextlib import asynccontextmanager
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from mymio_heart.obs import OBSRequestRejected
from mymio_heart.obs_audio_mixer import METER_EVENT, OBSAudioMixer, router
from mymio_heart.playback_receipts import router as playback_router
from mymio_heart.storage import Store


PATH = '/api/obs-audio-mixer'
HEADERS = {'X-Mymio-Audio-Mixer':'1'}


class FakeOBS:
    event_subscriptions = 23

    def __init__(self):
        self.commands = asyncio.Lock()
        self.status = 'connected'
        self.scene = 'Live'
        self.scenes = ['Live', 'Holding']
        self.collection = 'Interview'
        self.socket = self
        self.mixer = None
        self.calls = []
        self.failures = set()
        self.inputs = {
            'Mic':{'muted':False,'gain':-7.0,'monitor':'OBS_MONITORING_TYPE_NONE','tracks':{'1':True,'2':True}},
            'Music':{'muted':False,'gain':-4.0,'monitor':'OBS_MONITORING_TYPE_NONE','tracks':{'1':True}},
            'Already muted':{'muted':True,'gain':0.0,'monitor':'OBS_MONITORING_TYPE_NONE','tracks':{'1':True}},
        }
        self.visible = True

    def _connected_socket(self):
        if self.status != 'connected':
            raise HTTPException(409, 'Offline')
        return self.socket

    async def _program_scene(self, socket):
        return self.scene

    async def send(self, message):
        self.calls.append(('socket', message))

    def event(self, kind, data):
        self.mixer.observe_event(self.socket, kind, data)

    async def _request(self, socket, method, payload, error):
        assert socket is self.socket
        self.calls.append((method,payload))
        if method == 'GetSceneCollectionList':
            return {'currentSceneCollectionName':self.collection}
        if method == 'GetSpecialInputs':
            return {'mic1':'Mic'}
        if method == 'GetInputList':
            return {'inputs':[{'inputName':name,'inputUuid':'uuid-'+name} for name in self.inputs]}
        if method == 'GetSceneItemList':
            return {'sceneItems':[{'sourceName':'Camera','sourceUuid':'camera-uuid','inputKind':'camera',
                                   'sceneItemId':20,'sceneItemEnabled':self.visible}]}
        if method == 'SetSceneItemEnabled':
            assert payload['sceneItemId'] == 20
            self.visible = payload['sceneItemEnabled']
            self.event('SceneItemEnableStateChanged', payload)
            return {}
        if method == 'GetProfileParameter':
            values={('Output','Mode'):'Advanced',('AdvOut','VodTrackEnabled'):'true',('AdvOut','VodTrackIndex'):'3'}
            return {'parameterValue':values.get((payload['parameterCategory'],payload['parameterName']))}
        name = payload['inputName'] if 'inputName' in payload else payload['inputUuid'].removeprefix('uuid-')
        if name not in self.inputs or (method, name) in self.failures:
            raise OBSRequestRejected(409, error)
        row = self.inputs[name]
        if method == 'GetInputMute':
            return {'inputMuted':row['muted']}
        if method == 'GetInputVolume':
            return {'inputVolumeDb':row['gain']}
        if method == 'GetInputAudioMonitorType':
            return {'monitorType':row['monitor']}
        if method == 'GetInputAudioTracks':
            return {'inputAudioTracks':row['tracks']}
        if method == 'SetInputMute':
            row['muted'] = payload['inputMuted']
            self.event('InputMuteStateChanged', {'inputName':name,'inputMuted':row['muted']})
            return {}
        if method == 'SetInputVolume':
            row['gain'] = payload['inputVolumeDb']
            self.event('InputVolumeChanged', {'inputName':name,'inputVolumeDb':row['gain']})
            return {}
        if method == 'SetInputAudioMonitorType':
            row['monitor'] = payload['monitorType']
            return {}
        if method == 'SetInputAudioTracks':
            row['tracks'] = payload['inputAudioTracks']
            return {}
        raise AssertionError(method)


def workspace(root, host='127.0.0.1'):
    @asynccontextmanager
    async def lifespan(app):
        yield
        await app.state.obs_audio_mixer.close()

    async def routing(socket):
        return {'recording_tracks':[1, 2], 'stream_track':1}

    app = FastAPI(lifespan=lifespan)
    app.include_router(router)
    app.include_router(playback_router)
    state = app.state
    state.store = Store(root)
    state.obs = FakeOBS()
    state.greenroom = SimpleNamespace(_audio_outputs=routing)
    state.obs_audio_mixer = OBSAudioMixer(state)
    state.obs.mixer = state.obs_audio_mixer
    return TestClient(app, client=(host, 4555))


def snapshot(client):
    return client.get(PATH).raise_for_status().json()


def command(client, path, payload=None, method='POST'):
    return client.request(method, PATH+path, headers=HEADERS, json=payload)


def test_audio_controls_discover_tracks_and_validate_stale_edits(tmp_path):
    with workspace(tmp_path) as client:
        obs = client.app.state.obs
        before = snapshot(client)
        assert before['routing']=={'recording_tracks':[1, 2], 'stream_track':1, 'vod_track':3}
        assert before['inputs'][0]['name']=='Mic'
        body = {'collection':'Interview','desired':{'name':'Mic','gain_db':-10,'monitor':'both','tracks':[1,3]},
                'expected':{'name':'Mic','gain_db':-7,'monitor':'off','tracks':[1,2]}}
        assert client.patch(PATH+'/input',json=body).status_code==403
        assert command(client,'/input',body,method='PATCH').raise_for_status().json()['tracks']==[1,3]
        assert obs.inputs['Mic']['tracks']=={'1':True,'2':False,'3':True,'4':False,'5':False,'6':False}
        assert obs.inputs['Mic']['monitor']=='OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT'
        assert command(client,'/input',body,method='PATCH').status_code==409
    with workspace(tmp_path, '192.0.2.10') as client:
        assert client.get(PATH).status_code==403
        assert client.get(PATH+'/meters').status_code==403


def test_recall_is_per_scene_and_keeps_routing_during_automatic_switch(tmp_path):
    with workspace(tmp_path) as client:
        obs = client.app.state.obs
        payload = {'collection':'Interview','scene':'Live','sources':['Mic'],'automatic':True}
        assert command(client,'/preset',payload,method='PUT').raise_for_status().json()['Live']['automatic']
        obs.scene='Holding'
        obs.inputs['Mic']['gain']=-20
        obs.inputs['Mic']['tracks']={'2':True}
        assert command(client,'/preset/apply',{'collection':'Interview','scene':'Live'}).status_code==409

        async def on_air():
            obs.scene='Live'
            obs.event('CurrentProgramSceneChanged', {'sceneName':'Live'})
            await asyncio.gather(*obs.mixer.jobs)

        client.portal.call(on_air)
        assert obs.inputs['Mic']['gain']==-7
        assert obs.inputs['Mic']['tracks']=={'2':True}
        command(client,'/preset/apply',{'collection':'Interview','scene':'Live'}).raise_for_status()
        assert obs.inputs['Mic']['tracks']['1'] is True
    with workspace(tmp_path) as client:
        assert snapshot(client)['presets']['Live']['inputs'][0]['name']=='Mic'


def test_scene_fade_reaches_saved_gain_and_preserves_an_obs_edit(tmp_path):
    with workspace(tmp_path) as client:
        obs = client.app.state.obs
        payload = {'collection':'Interview','scene':'Live','sources':['Mic','Music'],'automatic':True,'fade_ms':250}
        assert command(client,'/preset',payload,method='PUT').raise_for_status().json()['Live']['fade_ms']==250
        obs.inputs['Mic']['gain']=-17
        obs.inputs['Music']['gain']=-14
        original_request = obs._request

        async def request(socket, method, payload, error):
            result = await original_request(socket, method, payload, error)
            if method=='SetInputVolume' and payload.get('inputUuid')=='uuid-Music':
                obs.inputs['Music']['gain']=-23
            return result

        obs._request=request
        result=command(client,'/preset/apply',{'collection':'Interview','scene':'Live'}).raise_for_status().json()
        mic_levels=[body['inputVolumeDb'] for method,body in obs.calls if method=='SetInputVolume'
                    and body.get('inputUuid')=='uuid-Mic']
        assert len(mic_levels)>1 and mic_levels==sorted(mic_levels) and mic_levels[-1]==-7
        assert obs.inputs['Music']['gain']==-23 and 'Music' in result['message']


def test_privacy_restores_only_its_own_changes_and_preserves_manual_edits(tmp_path):
    with workspace(tmp_path) as client:
        obs = client.app.state.obs
        result=command(client,'/privacy',{'collection':'Interview','scene':'Live','sources':['Mic','Already muted'],'visuals':[20]})
        assert result.raise_for_status().json()['privacy']['verified']
        assert obs.inputs['Mic']['muted'] and not obs.visible
        assert obs.mixer.privacy_active

        async def manual_override():
            for muted in (False, True):
                obs.inputs['Mic']['muted']=muted
                obs.event('InputMuteStateChanged', {'inputName':'Mic','inputMuted':muted})

        client.portal.call(manual_override)
        assert snapshot(client)['privacy']['changed_in_obs']==['Mic']
        command(client,'/privacy/restore').raise_for_status()
        assert obs.inputs['Mic']['muted'] and obs.inputs['Already muted']['muted']
        assert obs.visible and not obs.mixer.privacy_active


def test_interrupted_privacy_is_fail_closed_even_after_reconnecting(tmp_path):
    with workspace(tmp_path) as client:
        obs=client.app.state.obs
        command(client,'/privacy',{'collection':'Interview','scene':'Live','sources':['Mic']}).raise_for_status()

        async def disconnect():
            obs.status='reconnecting'
            obs.mixer.connection_lost()
            obs.status='connected'

        client.portal.call(disconnect)
        assert snapshot(client)['privacy']['interrupted']
        assert command(client,'/privacy/restore').status_code==409
        command(client,'/privacy/keep').raise_for_status()
        assert obs.inputs['Mic']['muted']


def test_open_shield_survives_heart_restart_without_automatic_restoration(tmp_path):
    with workspace(tmp_path) as client:
        command(client,'/privacy',{'collection':'Interview','scene':'Live','sources':['Mic'],'visuals':[20]}).raise_for_status()
        obs=client.app.state.obs
        assert obs.mixer.blocks_unmute('Mic') and obs.mixer.blocks_reveal('Live',20)
    with workspace(tmp_path) as reopened:
        obs=reopened.app.state.obs
        assert obs.calls==[] and obs.mixer.privacy_active
        assert snapshot(reopened)['privacy']['interrupted']
        assert command(reopened,'/privacy/restore').status_code==409
        command(reopened,'/privacy/keep').raise_for_status()
        assert not any(kind.startswith('Set') for kind,_ in obs.calls)
        assert not obs.mixer.privacy_active


def test_privacy_reports_partial_failure_and_meter_subscription_is_leased(tmp_path):
    with workspace(tmp_path) as client:
        obs=client.app.state.obs
        obs.failures.add(('SetInputMute','Mic'))
        payload={'collection':'Interview','scene':'Live','sources':['Mic'],'visuals':[20]}
        result=command(client,'/privacy',payload).raise_for_status().json()
        assert not result['privacy']['verified'] and result['privacy']['issues'] and not obs.visible
        assert client.get(PATH+'/meters').raise_for_status().json()['levels']=={}
        assert str(obs.event_subscriptions | METER_EVENT) in obs.calls[-1][1]

        async def signal():
            obs.event('InputVolumeMeters', {'inputs':[{'inputName':'Mic','inputLevelsMul':[[.25, .5, .8]]}]})

        client.portal.call(signal)
        assert client.get(PATH+'/meters').raise_for_status().json()['levels']['Mic']==-6


def test_ducking_only_consumes_accepted_receipts_and_keeps_a_manual_fader(tmp_path):
    with workspace(tmp_path) as client:
        state = client.app.state
        token = client.put('/api/live/playback/source', json={'enabled':True}).raise_for_status().json()['source_token']
        version = state.store.data['obs_playback_source']['version']
        captured = []
        state.live_captions = SimpleNamespace(observe_playback=lambda receipt, item:captured.append(receipt.state))
        state.live_queue=SimpleNamespace(find=lambda identifier:{'status':'delivering','delivered_at':'start','audio_status':'ready',
                                                                 '_playback_source':version,'audio_seconds':2})
        command(client,'/duck',{'collection':'Interview','source':'Music','db':8},method='PUT').raise_for_status()
        obs=state.obs

        def playback(phase,sequence,identifier='voice1'):
            return client.post('/api/live/playback/receipts',headers={'Authorization':f'Bearer {token}'},json={
                'alert_id':identifier,'delivery':'start','instance':'a'*36,'sequence':sequence,'state':phase,'muted':False})

        async def settle():
            await asyncio.gather(*obs.mixer.jobs)

        assert playback('playing',1).status_code==204
        client.portal.call(settle)
        assert obs.inputs['Music']['gain']==-12
        assert playback('playing',1).status_code==204
        assert captured==['playing']
        assert playback('ended',2).status_code==204
        client.portal.call(settle)
        assert obs.inputs['Music']['gain']==-4

        assert playback('playing',1,'voice2').status_code==204
        client.portal.call(settle)
        assert obs.inputs['Music']['gain']==-12

        async def adjust():
            obs.inputs['Music']['gain']=-9
            obs.event('InputVolumeChanged', {'inputName':'Music','inputVolumeDb':-9})

        client.portal.call(adjust)
        assert playback('ended',2,'voice2').status_code==204
        client.portal.call(settle)
        assert obs.inputs['Music']['gain']==-9

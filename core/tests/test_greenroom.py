"""Desktop rehearsal using the real Mymio OBS connection and an isolated OBS peer."""
import asyncio
from contextlib import contextmanager
import json
import time

from fastapi.testclient import TestClient
from websockets.asyncio.server import serve

from mymio_heart.obs import Connect


ROOT = '/api/greenroom'
DESKTOP = {'X-Mymio-Greenroom': '1'}
PAYLOAD = {'duration_seconds': 30}


class OBS:
    def __init__(self, directory):
        self.directory = directory
        self.file = directory / 'Test capture.mp4'
        self.streaming = False
        self.recording = False
        self.outputs_readable = True
        self.external_won = False
        self.pause = False
        self.ack_start = True
        self.calls = []
        self.socket = None

    async def handler(self, socket):
        self.socket = socket
        await socket.send(json.dumps({'op': 0, 'd': {}}))
        identify = json.loads(await socket.recv())['d']
        assert identify['eventSubscriptions'] & (1 << 6)
        await socket.send(json.dumps({'op': 2, 'd': {'negotiatedRpcVersion': 1}}))
        async for frame in socket:
            message = json.loads(frame)['d']
            kind = message['requestType']
            self.calls.append(kind)
            if not self.ack_start and kind == 'StartRecord':
                await self.set_recording(True)
                continue
            payload, accepted = await self.reply(kind, message.get('requestData', {}))
            await socket.send(json.dumps({'op': 7, 'd': {'requestId': message['requestId'], 'requestType': kind,
                'responseData': payload, 'requestStatus': {'result': accepted, 'code': 100 if accepted else 604}}}))

    async def event(self, kind, data):
        await self.socket.send(json.dumps({'op': 5, 'd': {'eventType': kind, 'eventData': data}}))

    async def set_recording(self, active):
        self.recording = active
        await self.event('RecordStateChanged', {'outputActive': active, 'outputPath': None if active else str(self.file),
            'outputState': 'OBS_WEBSOCKET_OUTPUT_STARTED' if active else 'OBS_WEBSOCKET_OUTPUT_STOPPED'})

    async def set_streaming(self, active):
        self.streaming = active
        await self.event('StreamStateChanged', {'outputActive': active,
            'outputState': 'OBS_WEBSOCKET_OUTPUT_STARTED' if active else 'OBS_WEBSOCKET_OUTPUT_STOPPED'})

    async def reply(self, kind, data):
        if kind == 'GetStreamStatus':
            payload = {'outputActive': self.streaming, 'outputReconnecting': False, 'outputSkippedFrames': 0,
                       'outputTotalFrames': 600, 'outputCongestion': 0}
            return payload, self.outputs_readable
        if kind == 'GetRecordStatus':
            return {'outputActive': self.recording, 'outputPaused': self.pause}, self.outputs_readable
        if kind == 'StartRecord':
            await self.set_recording(True)
            return {}, not self.external_won
        if kind == 'StopRecord':
            await self.set_recording(False)
            return {'outputPath': str(self.file)}, True
        if kind == 'GetProfileParameter':
            settings = {('Output', 'Mode'): 'Advanced', ('AdvOut', 'TrackIndex'): '1', ('AdvOut', 'RecType'): 'Standard',
                        ('AdvOut', 'RecFormat2'): 'mkv', ('AdvOut', 'RecTracks'): '3'}
            return {'parameterValue': settings.get((data['parameterCategory'], data['parameterName']))}, True
        mic = data.get('inputName') == 'Mic'
        results = {'GetSceneList': {'currentProgramSceneName': 'Show', 'scenes': [{'sceneName': 'Show'}]},
                   'GetRecordDirectory': {'recordDirectory': str(self.directory)},
                   'GetStats': {'activeFps': 60, 'outputSkippedFrames': 2, 'renderSkippedFrames': 1},
                   'GetInputList': {'inputs': [{'inputName': 'Mic'}, {'inputName': 'Game'}, {'inputName': 'Picture'}]},
                   'GetSceneItemList': {'sceneItems': [{'sourceName': 'Game'}, {'sourceName': 'Picture'}]},
                   'GetSpecialInputs': {'mic1': 'Mic'}, 'GetInputMute': {'inputMuted': mic},
                   'GetInputAudioTracks': {'inputAudioTracks': {'1': True, '2': not mic}},
                   'GetInputAudioMonitorType': {'monitorType': 'OBS_MONITORING_TYPE_NONE'},
                   'GetSourceActive': {'videoActive': True}, 'GetInputVolume': {'inputVolumeDb': -2.5}}
        return results[kind], not (kind == 'GetInputMute' and data['inputName'] == 'Picture')


class Prepared:
    def public(self):
        return {'filename': 'rehearsal.mp4', 'playback_url': '/private/playback', 'download_url': '/private/download'}


@contextmanager
def desktop(tmp_path, monkeypatch):
    from mymio_heart.app import create_app

    prepared = []

    async def prepare(data_dir, identifier, source):
        prepared.append((data_dir, identifier, source))
        return Prepared()

    monkeypatch.setattr('mymio_heart.greenroom_media.prepare_media', prepare)
    app = create_app(tmp_path / 'mymio')
    with TestClient(app, client=('127.0.0.1', 51000)) as client:
        directory = tmp_path / 'OBS'
        directory.mkdir()
        obs = OBS(directory)
        obs.file.write_bytes(b'OBS supplied this exact file')
        assert client.get(ROOT + '/status').json()['connected'] is False

        async def connect():
            server = await serve(obs.handler, '127.0.0.1', 0)
            await app.state.obs.connect(Connect(port=server.sockets[0].getsockname()[1]))
            async with asyncio.timeout(5):
                while app.state.obs.status != 'connected':
                    await asyncio.sleep(.005)
            return server

        server = client.portal.call(connect)
        try:
            yield client, obs, app.state, prepared
        finally:
            async def close():
                await app.state.greenroom.close()
                await app.state.obs.close()
                server.close()
                await server.wait_closed()

            client.portal.call(close)


def finish_status(client):
    expires = time.monotonic() + 5
    while time.monotonic() < expires:
        run = client.get(ROOT + '/status').json()['rehearsal']
        if run['status'] in {'ready', 'failed'}:
            return run
        time.sleep(.01)
    raise AssertionError('The rehearsal did not finish.')


def test_rehearsal_checks_record_stop_and_private_outputs(tmp_path, monkeypatch):
    with desktop(tmp_path, monkeypatch) as (client, obs, state, prepared):
        queue = client.get('/api/live/queue').json()
        checks = client.get(ROOT + '/checks').json()
        assert checks['scene'] == 'Show' and checks['broadcasting'] is False
        assert [(row['name'], row['muted'], row['tracks']) for row in checks['inputs']] == [('Mic', True, [1]), ('Game', False, [1, 2])]
        assert checks['stats']['fps'] == 60 and checks['stats']['render_skipped_frames'] == 1
        assert checks['routing'] == {'recording_tracks': [1, 2], 'stream_track': 1}
        assert next(row for row in checks['checks'] if row['id'] == 'stream_connection')['state'] == 'unknown'
        assert client.post(ROOT + '/rehearsals', json=PAYLOAD).status_code == 403
        result = client.post(ROOT + '/rehearsals', json=PAYLOAD, headers=DESKTOP)
        assert result.status_code == 201, result.text
        assert result.headers['cache-control'] == 'no-store'
        identifier = result.json()['rehearsal']['id']
        assert client.portal.call(state.greenroom.active_rehearsal_id) == identifier
        assert client.post(ROOT + '/rehearsals', json=PAYLOAD, headers=DESKTOP).status_code == 409
        stop = client.post(f'{ROOT}/rehearsals/{identifier}/stop', headers=DESKTOP)
        assert stop.status_code == 200
        completed = finish_status(client)
        assert completed['status'] == 'ready'
        assert completed['playback_url'] == '/private/playback'
        assert str(obs.directory) not in json.dumps(completed)
        assert prepared == [(state.store.root, identifier, str(obs.file.resolve()))]
        assert state.obs.studio_recordings.latest is None
        assert client.get('/api/live/queue').json() == queue
        assert obs.calls.count('StartRecord') == obs.calls.count('StopRecord') == 1
        assert 'StartStream' not in obs.calls


def test_rehearsal_blocks_active_and_unconfirmed_outputs(tmp_path, monkeypatch):
    with desktop(tmp_path, monkeypatch) as (client, obs, _, __):
        client.portal.call(obs.set_streaming, True)
        live = client.get(ROOT + '/checks').json()
        assert live['broadcasting'] is True and live['stats']['stream_total_frames'] == 600
        assert client.post(ROOT + '/rehearsals', json=PAYLOAD, headers=DESKTOP).status_code == 409
        client.portal.call(obs.set_streaming, False)
        obs.recording = True
        assert 'already recording' in client.post(ROOT + '/rehearsals', json=PAYLOAD, headers=DESKTOP).json()['detail']
        obs.recording, obs.outputs_readable = False, False
        assert 'could not confirm' in client.post(ROOT + '/rehearsals', json=PAYLOAD, headers=DESKTOP).json()['detail']
        assert 'StartRecord' not in obs.calls and 'StopRecord' not in obs.calls


def test_private_mix_sample_captures_obs_track_routing(tmp_path, monkeypatch):
    with desktop(tmp_path, monkeypatch) as (client, obs, _, __):
        reply = client.post(ROOT + '/rehearsals', headers=DESKTOP, json={'duration_seconds':10}).raise_for_status().json()
        sample = reply['rehearsal']
        assert sample['duration_seconds'] == 10
        assert sample['audio_routing'] == {'recording_tracks':[1,2], 'stream_track':1}
        client.post(f"{ROOT}/rehearsals/{sample['id']}/stop", headers=DESKTOP).raise_for_status()
        assert finish_status(client)['status'] == 'ready'
        assert 'StartStream' not in obs.calls


def test_watchdog_and_manual_obs_stop_reuse_the_confirmed_recording(tmp_path, monkeypatch):
    with desktop(tmp_path, monkeypatch) as (client, obs, state, prepared):
        timed = client.portal.call(state.greenroom.start, .05)['rehearsal']['id']
        assert finish_status(client)['status'] == 'ready'
        assert obs.calls.count('StopRecord') == 1
        result = client.post(ROOT + '/rehearsals', json=PAYLOAD, headers=DESKTOP)
        manually_stopped = result.json()['rehearsal']['id']
        client.portal.call(obs.set_recording, False)
        assert finish_status(client)['status'] == 'ready'
        assert obs.calls.count('StopRecord') == 1
        assert [row[1] for row in prepared] == [timed, manually_stopped]
        assert state.greenroom.rehearsal_media(timed) is None
        assert state.obs.studio_recordings.latest is None


def test_broadcast_during_rehearsal_withdraws_private_cues_and_finishes(tmp_path, monkeypatch):
    with desktop(tmp_path, monkeypatch) as (client, obs, state, _):
        identifier = client.post(ROOT + '/rehearsals', json=PAYLOAD, headers=DESKTOP).json()['rehearsal']['id']
        assert client.portal.call(state.greenroom.active_rehearsal_id) == identifier
        client.portal.call(obs.set_streaming, True)
        assert client.portal.call(state.greenroom.active_rehearsal_id) is None
        assert 'started streaming' in finish_status(client)['message']
        assert obs.calls.count('StopRecord') == 1
        assert obs.streaming and 'StopStream' not in obs.calls


def test_recording_won_by_another_controller_is_never_stopped(tmp_path, monkeypatch):
    with desktop(tmp_path, monkeypatch) as (client, obs, _, prepared):
        obs.external_won = True
        assert client.post(ROOT + '/rehearsals', json=PAYLOAD, headers=DESKTOP).status_code == 409
        assert client.get(ROOT + '/status').json()['rehearsal'] is None
        assert obs.recording and not prepared and 'StopRecord' not in obs.calls


def test_lost_start_ack_does_not_claim_a_recording(tmp_path, monkeypatch):
    with desktop(tmp_path, monkeypatch) as (client, obs, state, prepared):
        obs.ack_start = False
        monkeypatch.setattr(state.obs, 'timeout_seconds', .4)
        response = client.post(ROOT + '/rehearsals', json=PAYLOAD, headers=DESKTOP)
        assert response.status_code == 504 and 'Check OBS' in response.json()['detail']
        assert client.get(ROOT + '/status').json()['rehearsal'] is None
        assert obs.recording and not prepared and 'StopRecord' not in obs.calls


def test_lan_cannot_read_or_write_private_rehearsals(tmp_path):
    from mymio_heart.app import create_app

    with TestClient(create_app(tmp_path), client=('192.168.1.12', 51000)) as client:
        assert client.get(ROOT + '/status').status_code == 403
        assert client.get(ROOT + '/checks').status_code == 403
        assert client.post(ROOT + '/rehearsals', json=PAYLOAD, headers=DESKTOP).status_code == 403

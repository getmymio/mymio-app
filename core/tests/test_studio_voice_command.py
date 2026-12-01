import asyncio
from array import array
from io import BytesIO
from threading import Event
import wave

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from mymio_heart.app import create_app
from mymio_heart import studio_voice_command as voice

WS = '/ws/studio/obs/voice-command'
STATUS = '/api/studio/obs/voice-command'
HEADERS = {'origin':'http://127.0.0.1:8765'}
SILENCE = bytes(3200)


def tone(level):
    return array('h', [level, -level]*800).tobytes()


def test_endpoints_whole_utterances_and_calibrates_on_a_steady_fan():
    gate = voice.Utterances()
    assert not any(gate.feed(tone(370)) for _ in range(45))
    clips = [gate.feed(frame) for frame in [tone(1800)]*4+[tone(370)]*6]
    assert len([clip for clip in clips if clip]) == 1
    gate = voice.Utterances()
    # Conversational speech that exceeds the window must not be split and evaluated in fragments.
    frames = [tone(500+i%5*500) for i in range(54)]+[SILENCE]*5
    assert not any(gate.feed(frame) for frame in frames)
    assert any(gate.feed(frame) for frame in [tone(3200)]*5+[SILENCE]*5)


def test_desktop_origin_and_first_run_messages(tmp_path):
    app=create_app(tmp_path)
    with TestClient(app,client=('127.0.0.1',1234)) as client:
        readiness = client.get(STATUS).json()
        assert not readiness['armed'] and not readiness['ready']
        assert readiness['install_model_ids']==['whisper-tiny']
        for headers in ({},{'origin':'https://example.org'}):
            with pytest.raises(WebSocketDisconnect) as error:
                with client.websocket_connect(WS,headers=headers):
                    pass
            assert error.value.code==1008
        with client.websocket_connect(WS,headers=HEADERS) as socket:
            assert socket.receive_json()['fatal']
        assert client.get(STATUS).json()['armed'] is False


def test_built_in_recording_cue_is_a_short_pcm_wav(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        response = client.get(STATUS + '/cue').raise_for_status()
        assert response.headers['content-type'] == 'audio/wav'
        with wave.open(BytesIO(response.content), 'rb') as cue:
            assert cue.getnchannels() == 1
            assert cue.getsampwidth() == 2
            assert 0.25 < cue.getnframes() / cue.getframerate() < 3


def test_disarm_during_recognition_and_invalid_frames_release_the_mic(tmp_path,monkeypatch):
    app=create_app(tmp_path)
    entered, closed = Event(), Event()
    class Detector:
        def __init__(self,store): pass
        async def start(self): pass
        async def detect(self,pcm):
            entered.set()
            await asyncio.Future()
        async def close(self):
            closed.set()
    monkeypatch.setattr(voice,'VoiceDetector',Detector)
    monkeypatch.setattr(voice,'detector_status',lambda s:{'ready':True,'model_id':'whisper-tiny','install_model_ids':[]})
    with TestClient(app,client=('127.0.0.1',1234)) as client:
        monkeypatch.setattr(app.state.obs,'status','connected')
        with client.websocket_connect(WS+'?mode=record',headers=HEADERS) as first:
            assert first.receive_json()['type']=='ready'
            assert client.get(STATUS).json()['armed']
            with client.websocket_connect(WS,headers=HEADERS) as second:
                denied=second.receive_json()
                assert denied['fatal'] and 'another' in denied['message']
            for frame in [tone(2400)]*5+[SILENCE]*5:
                first.send_bytes(frame)
            assert entered.wait(2)
        assert closed.wait(2)
        assert not client.get(STATUS).json()['armed']
        with client.websocket_connect(WS+'?mode=record',headers=HEADERS) as socket:
            assert socket.receive_json()['type']=='ready'
            socket.send_text('record video')
            failure=socket.receive_json()
            assert failure['fatal'] and 'audio format' in failure['message']


def test_repeated_command_saves_once_and_errors_release_ownership(tmp_path,monkeypatch):
    app=create_app(tmp_path)
    calls=[]
    class Detector:
        def __init__(self,s): pass
        async def start(self): pass
        async def detect(self,pcm): return True
        async def close(self): pass
    async def active(): return {'active':True}
    def capture(state):
        calls.append(1)
        return asyncio.create_task(asyncio.sleep(.01,result={'id':'a'*32}))
    monkeypatch.setattr(voice,'VoiceDetector',Detector)
    monkeypatch.setattr(voice,'detector_status',lambda s:{'ready':True,'model_id':'whisper-tiny','install_model_ids':[]})
    monkeypatch.setattr(voice,'start_voice_replay',capture)
    with TestClient(app,client=('127.0.0.1',1234)) as client:
        monkeypatch.setattr(app.state.obs,'status','connected')
        monkeypatch.setattr(app.state.obs.replay,'status',active)
        for attempt in (1,2):
            with client.websocket_connect(WS,headers=HEADERS) as socket:
                assert socket.receive_json()['type']=='ready'
                for frame in [tone(2400)]*6+[SILENCE]*5:
                    socket.send_bytes(frame)
                if attempt==1:
                    assert socket.receive_json()['type']=='saving'
                    assert socket.receive_json()['type']=='saved'
                else:
                    socket.send_bytes(b'invalid')
                    assert socket.receive_json()['fatal']
        assert calls==[1]

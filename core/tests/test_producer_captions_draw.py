from array import array
import time
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from mymio_heart import guest_room, live_captions, producer_draw, studio_voice_command
from mymio_heart.storage import Store


CAPTIONS = '/api/production/captions'
DRAW = '/api/production/draw'
HEADERS = {'X-Mymio-Production-Tools': '1'}
ORIGIN = 'http://127.0.0.1:8765'
MARK = {'tool': 'arrow', 'color': 'yellow', 'width': 9, 'points': [{'x': .23, 'y': .4}, {'x': .68, 'y': .55}]}


@pytest.fixture
def host(tmp_path):
    app = FastAPI()
    app.state.allowed_origins = {ORIGIN}
    app.state.store = Store(tmp_path)
    app.state.obs_audio_mixer = SimpleNamespace(privacy_active=False)
    app.state.live_captions = live_captions.LiveCaptions(app.state)
    app.state.producer_draw = producer_draw.ProducerDraw(app.state)
    app.state.guest_room = guest_room.GuestRoom(app.state)
    app.include_router(live_captions.router)
    app.include_router(producer_draw.router)
    app.include_router(studio_voice_command.router)
    with TestClient(app, client=('127.0.0.1', 53112)) as client:
        yield client


def caption(client):
    return client.get(CAPTIONS+'/output/state').raise_for_status().json()['text']


def test_paired_speech_caption_respects_receipts_and_privacy(host):
    assert host.put(CAPTIONS,json={'alerts':True}).status_code == 403
    host.put(CAPTIONS,headers=HEADERS,json={'alerts':True,'position':'top'}).raise_for_status()
    state = host.app.state
    receipt = SimpleNamespace(alert_id='abc', delivery='start', muted=False, state='blocked')
    item = {'text':'Input is different', 'spoken_text':'[laughter] Cześć, Rogal!', '_audio_timing':{'audio_seconds': 6.}}
    assert caption(host) == ''
    state.live_captions.observe_playback(receipt, item)
    assert caption(host) == ''
    receipt.state='playing'
    state.live_captions.observe_playback(receipt, item)
    assert caption(host) == 'Cześć, Rogal!'
    state.obs_audio_mixer.privacy_active = True
    state.live_captions.privacy_changed()
    assert caption(host) == ''
    state.obs_audio_mixer.privacy_active = False
    assert caption(host) == ''
    receipt.state='playing'
    receipt.delivery='next'
    state.live_captions.observe_playback(receipt, item)
    assert caption(host) == 'Cześć, Rogal!'
    receipt.state='ended'
    state.live_captions.observe_playback(receipt, item)
    assert caption(host) == ''


def test_voice_socket_captions_and_exact_high_confidence_shortcut(host, monkeypatch):
    state=host.app.state
    phrases=iter((('Nie mów „Mymio zapisz”.',True), ('Mymio zapisz.',False), ('MYMIO, ZAPISZ!',True)))
    queued=[]

    class Recognizer:
        def __init__(self, _store, *, phrase, language):
            assert phrase is None and language == 'pl'
        async def start(self): pass
        async def close(self): pass
        async def detect(self, _pcm):
            text, confidence = next(phrases)
            return {'text':text, 'confidence':confidence}

    async def queue_capture():
        queued.append(True)

    state.production_replay=SimpleNamespace(queue_capture=queue_capture)
    monkeypatch.setattr(studio_voice_command, 'VoiceDetector', Recognizer)
    monkeypatch.setattr(studio_voice_command, 'detector_status', lambda _: {'ready':True,'model_id':'whisper-tiny'})
    host.put(CAPTIONS,headers=HEADERS,json={'language':'pl','microphone':True,'shortcuts_enabled':True,
        'shortcuts':[{'phrase':'Mymio zapisz','action':'queue_replay'}]}).raise_for_status()
    listen='/ws/studio/obs/voice-command?mode=captions'
    with host.websocket_connect(listen,headers={'origin':ORIGIN}) as socket:
        assert socket.receive_json()['type'] == 'ready'
        tone=array('h',[2400,-2400]*800).tobytes()

        def sentence():
            for frame in [tone]*5+[bytes(3200)]*5:
                socket.send_bytes(frame)
                time.sleep(.08)

        sentence()
        assert caption(host) == 'Nie mów „Mymio zapisz”.'
        sentence()
        assert not queued
        sentence()
        assert socket.receive_json()['type'] == 'shortcut'
        assert queued == [True]


def test_guest_cannot_draw_without_scoped_consent_and_output_is_private(host, monkeypatch):
    state=host.app.state
    session=guest_room.Session('a'*32, 'Ada')
    state.guest_room.sessions[session.id]=session
    state.guest_room.call_password='safe'
    state.guest_room.call_room='room'
    ref='/guest-api/draw'
    assert host.post(DRAW+'/stroke', json=MARK).status_code == 403
    host.post(DRAW+'/stroke', headers=HEADERS, json=MARK).raise_for_status()
    assert host.get(DRAW+'/output/state').json()['strokes'] == []
    with TestClient(state.guest_room.receiver()) as remote:
        assert remote.get('/guest/guest-draw.js').is_success
        assert remote.get(DRAW+'/output').status_code == 404
        join=remote.post('/guest-api/join',headers={'X-Guest-Ticket': session.invite}).raise_for_status().json()
        ticket={'X-Guest-Ticket':join['ticket']}
        assert remote.post(ref+'/stroke',headers=ticket,json=MARK).status_code == 403
        host.post(DRAW+'/access',headers=HEADERS,json={'guest_id':session.id,'duration_seconds':60}).raise_for_status()
        assert remote.post(ref+'/stroke',headers=ticket,json=MARK).status_code == 403
        assert remote.post(ref+'/access',headers=ticket,json={'enabled':True}).is_success
        before=remote.post(ref+'/stroke',headers=ticket,json=MARK).raise_for_status().json()
        assert len(before['strokes'])==2
        host.put(DRAW,headers=HEADERS,json={'ratio':'landscape','publish':True,'lifetime_seconds':60}).raise_for_status()
        output=host.get(DRAW+'/output/state').raise_for_status().json()
        assert len(output['strokes'])==2 and 'actor' not in output['strokes'][1]
        remote.post(ref+'/undo',headers=ticket).raise_for_status()
        assert len(host.get(DRAW+'/output/state').json()['strokes'])==1
        state.obs_audio_mixer.privacy_active = True
        assert host.get(DRAW+'/output/state').json()['strokes'] == []
        state.obs_audio_mixer.privacy_active = False
        now=time.monotonic()
        monkeypatch.setattr(producer_draw,'monotonic',lambda:now+61)
        assert remote.post(ref+'/stroke',headers=ticket,json=MARK).status_code == 403
        assert host.get(DRAW+'/output/state').json()['strokes'] == []

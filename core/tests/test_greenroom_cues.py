from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
import pytest

from mymio_heart.greenroom_cues import GreenroomCues, router

LOCAL = 'http://127.0.0.1:8765'
COMMAND = {'X-Mymio-Greenroom': '1'}
SOURCE = {'Origin': LOCAL}


class SimulatedRehearsal:
    identifier = None

    def owned_rehearsal_id(self):
        return self.identifier

    async def active_rehearsal_id(self):
        return self.identifier


def cue_app():
    app = FastAPI()
    app.include_router(router)
    app.state.allowed_origins = {LOCAL}
    app.state.greenroom = SimulatedRehearsal()
    app.state.store = SimpleNamespace(data={'live_settings': {
        'default_appearance_id': 'quiet',
        'appearances': [{'id': 'quiet', 'name': 'Quiet', 'appearance': {'accent': '#123456'}},
                        {'id': 'big', 'name': 'Big', 'appearance': {'accent': '#1234AB'}}],
        'rules': [{'min_amount': 25, 'appearance_id': 'big'}]},
        'donations': []})
    app.state.greenroom_cues = GreenroomCues(app.state)
    return app


def test_rehearsal_cues_use_saved_design_and_clear_when_rehearsal_ends():
    app = cue_app()
    with TestClient(app, client=('127.0.0.1', 54321)) as client:
        assert client.get('/api/greenroom/source').json() == {'connected': False}
        assert client.post('/api/greenroom/cues', headers=COMMAND, json={'kind': 'sound'}).status_code == 409
        with client.websocket_connect('/ws/greenroom-source', headers=SOURCE) as source:
            assert source.receive_json()['kind'] == 'heartbeat'
            assert client.get('/api/greenroom/source').json() == {'connected': True}
            assert client.post('/api/greenroom/cues', headers=COMMAND, json={'kind': 'chat'}).status_code == 409
            app.state.greenroom.identifier = 'recording'
            assert client.post('/api/greenroom/cues', json={'kind': 'sound'}).status_code == 403
            response = client.post('/api/greenroom/cues', headers=COMMAND, json={'kind': 'donation', 'amount': 30, 'currency': 'PLN'})
            assert response.status_code == 202
            cue = source.receive_json()
            assert cue['kind'] == 'donation'
            assert cue['donation']['appearance']['accent'] == '#1234AB'
            assert cue['donation']['currency'] == 'PLN'
            assert app.state.store.data['donations'] == []
            app.state.greenroom.identifier = None
            assert source.receive_json() == {'kind': 'clear'}


def test_rehearsal_source_is_loopback_and_origin_checked():
    app = cue_app()
    with TestClient(app, client=('192.0.2.20', 54321)) as client:
        assert client.get('/api/greenroom/source').status_code == 403
        assert client.post('/api/greenroom/cues', headers=COMMAND, json={'kind': 'chat'}).status_code == 403
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect('/ws/greenroom-source', headers=SOURCE):
                pytest.fail('Remote source accepted')
    with TestClient(app, client=('127.0.0.1', 54321)) as client:
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect('/ws/greenroom-source', headers={'Origin': 'https://example.test'}):
                pytest.fail('Unexpected origin accepted')

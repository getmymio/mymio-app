from contextlib import asynccontextmanager
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest
from starlette.websockets import WebSocketDisconnect

from mymio_heart.camera_studio import CameraRelay, router


ROOT = '/api/production/camera'


def workspace(host='127.0.0.1'):
    @asynccontextmanager
    async def lifespan(app):
        app.state.camera_relay = CameraRelay()
        app.state.obs = SimpleNamespace(status='connected', scenes=['Desk'])
        yield
        await app.state.camera_relay.close()

    app = FastAPI(lifespan=lifespan)
    app.include_router(router)
    return TestClient(app, client=(host, 5110))


def test_signaling_scopes_media_negotiation_and_notifies_disconnection():
    with workspace() as client, client.websocket_connect(ROOT + '/signal/view') as view:
        assert view.receive_json() == {'type':'ready','publishing':False}
        with client.websocket_connect(ROOT + '/signal/publish') as camera:
            assert camera.receive_json()['type'] == 'ready'
            assert view.receive_json() == {'type':'publisher','active':True}
            viewer = camera.receive_json()['peer']
            assert client.get(ROOT + '/status').json()['publishing']
            with client.websocket_connect(ROOT + '/signal/publish') as other:
                assert other.receive_json()['type'] == 'unavailable'
            camera.send_json({'type':'offer','peer':viewer,'sdp':'offered-video'})
            offer = view.receive_json()
            assert offer['type'] == 'offer' and offer['sdp'] == 'offered-video'
            view.send_json({'type':'answer','peer':'ignored','sdp':'viewer-answer'})
            assert camera.receive_json() == {'type':'answer','peer':viewer,'sdp':'viewer-answer'}
        assert view.receive_json() == {'type':'publisher','active':False}
        assert not client.get(ROOT + '/status').json()['publishing']


def test_camera_assets_and_origin_are_local():
    with workspace() as client:
        assert client.get(ROOT + '/preview/').status_code == 200
        assert client.get(ROOT + '/assets/camera.js').headers['content-type'].startswith('application/javascript')
        assert client.get(ROOT + '/assets/vision_wasm_internal.wasm').headers['content-type'] == 'application/wasm'
        with pytest.raises(WebSocketDisconnect), client.websocket_connect(ROOT + '/signal/publish', headers={'Origin':'https://example.net'}):
            pass
        assert client.post(ROOT + '/placement',json={'scene':'Desk'}).status_code == 403
    with workspace('192.168.1.20') as remote:
        assert remote.get(ROOT + '/output/').status_code == 403
        with pytest.raises(WebSocketDisconnect), remote.websocket_connect(ROOT + '/signal/view'):
            pass

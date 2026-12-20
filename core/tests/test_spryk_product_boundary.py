from contextlib import asynccontextmanager
from importlib import import_module

import pytest
from fastapi.testclient import TestClient


@pytest.fixture
def yap(tmp_path, monkeypatch):
    module = import_module('mymio_heart.app')

    @asynccontextmanager
    async def without_public_listener(application):
        application.state.desktop_browser_origin = module.LOCAL_ORIGIN
        yield

    monkeypatch.setattr(module, 'desktop_https', without_public_listener)
    # An existing installation can still contain these add-on files.
    live = tmp_path / 'live'
    for route in ('launchpad/board', 'trivioza/overlay', 'facecast', 'voices'):
        directory = live / route
        directory.mkdir(parents=True)
        (directory / 'index.html').write_text(route, encoding='utf-8')
    monkeypatch.setenv('MYMIO_LIVE_DIR', str(live))
    app = module.create_app(tmp_path / 'data')
    with TestClient(app, client=('127.0.0.1', 41000)) as client:
        yield client


def test_yap_keeps_live_speech_video_and_provider_surfaces(yap):
    assert yap.app.title == 'Yap! by Mymio'
    assert yap.get('/api/health').raise_for_status().json()['status'] == 'ok'
    assert yap.get('/api/profiles').raise_for_status().json() == []
    assert yap.get('/api/live/queue?view=summary').status_code == 200
    assert yap.get('/api/launchpad/youtube').status_code == 200
    assert yap.get('/live/facecast/index.html').text == 'facecast'
    assert yap.get('/live/voices/').text == 'voices'
    schema = yap.get('/openapi.json').raise_for_status().json()['paths']
    assert '/api/studio/video/sources' in schema
    assert any(path.startswith('/api/revoice') for path in schema)
    assert any(path.startswith('/api/sandbox') for path in schema)


def test_yap_retires_production_paths_and_background_workers(yap):
    for path in ('/live/launchpad/board/', '/live/cue-cards/', '/live/chat-lens/','/live/trivioza/'):
        response = yap.get(path).raise_for_status()
        assert 'Open Lyv! by Mymio' in response.text
        assert 'http://127.0.0.1:8780/' in response.text
    assert yap.get('/live/trivioza/overlay/').status_code == 204
    assert yap.get('/live/counter-overlay/').status_code == 204
    for path in ('/api/broadcast-schedule', '/api/launchpad/network','/api/production/transitions',
                 '/api/production/media-playlist', '/api/production/setups', '/api/cue-cards', '/api/chatbot/tools'):
        assert yap.get(path).status_code == 404
    assert yap.get('/api/streamer/widget?kind=recent').status_code == 200
    assert yap.get('/api/streamer/widget?kind=countdown').status_code == 410
    assert yap.post('/api/extensions/launchpad/install', headers={'X-Mymio-Launchpad':'1'}).status_code == 410
    add_ons = yap.get('/api/extensions').raise_for_status().json()['extensions']
    identifiers = {row['id'] for row in add_ons}
    assert {'studio','facecast-v1','akustia','revoice'} <= identifiers
    assert not {'launchpad','trivioza'} & identifiers
    for worker in ('broadcast_schedule','live_interactions','stream_automation','trivioza','show_recap','production_media'):
        assert not hasattr(yap.app.state, worker)

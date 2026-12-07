import json
from io import BytesIO
import time
from urllib.error import HTTPError

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
import pytest

from mymio_heart.app import create_app
from mymio_heart import extensions


ORIGIN = 'http://127.0.0.1:8765'
AUTH = {'Origin': ORIGIN, 'X-Mymio-Launchpad': '1'}
STUB = '''
class Game:
    def __init__(self, database, seed):
        import sqlite3
        with sqlite3.connect(database) as connection:
            connection.execute("create table if not exists trivioza_test (id integer)")
        self.phase = 'idle'
        self.accepted = []

    def catalog(self):
        return {'languages': ['en', 'pl', 'de', 'fr', 'it', 'sv', 'es']}

    def snapshot(self):
        return {'phase': self.phase, 'accepted': len(self.accepted)}

    def command(self, action, payload):
        self.phase = action
        return self.snapshot()

    def accept_chat(self, user, display, text, received_ms=None):
        if self.phase == 'open' and text == 'valid':
            self.accepted.append(user)
            return True
        return False

    def tick(self):
        return False

    def close(self):
        pass
'''


def test_trivioza_mounts_private_backend_and_read_only_twitch_feed(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53243)) as client:
        assert client.get('/trivioza').status_code == 404
        assert client.get('/api/trivioza/state').status_code == 404
        package = tmp_path / 'extensions' / 'trivioza' / 'release'
        for directory in ('site/overlay', 'backend', 'data'):
            (package / directory).mkdir(parents=True)
        (package / 'site/index.html').write_text('Trivioza controls', encoding='utf-8')
        (package / 'site/overlay/index.html').write_text('Trivioza overlay', encoding='utf-8')
        (package / 'backend/trivioza_runtime.py').write_text(STUB, encoding='utf-8')
        (package / 'data/seed.json.gz').write_bytes(b'fixture')
        (package / 'data/tv-references.json').write_text(json.dumps({'pl': {}}), encoding='utf-8')
        app.state.extensions.active['trivioza'] = ('0.1.0', package / 'site')
        assert client.get('/live/trivioza/').text == 'Trivioza controls'
        assert client.get('/trivioza').text == 'Trivioza overlay'
        assert client.get('/live/trivioza/backend/trivioza_runtime.py').status_code == 404
        assert client.get('/live/trivioza/data/seed.json.gz').status_code == 404
        catalog = client.get('/api/trivioza/catalog').json()
        assert len(catalog['languages']) == 7
        assert (tmp_path / 'trivioza/trivioza.db').is_file()
        assert 'trivioza' not in app.state.store.data
        assert client.post('/api/trivioza/control', json={'action': 'open'}).status_code == 403
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect('/ws/trivioza', headers={'Origin': 'https://example.com'}):
                pass
        with client.websocket_connect('/ws/trivioza', headers={'Origin': ORIGIN}) as stream:
            assert stream.receive_json()['phase'] == 'idle'
            opened = client.post('/api/trivioza/control', json={'action': 'open'}, headers=AUTH)
            assert opened.status_code == 200 and stream.receive_json()['phase'] == 'open'
            bot = app.state.chatbot_live
            provider = bot.provider('twitch')
            disconnected = provider.status()
            provider.status = lambda: {**disconnected, 'channel': {'id': 'c', 'login': 'channel'}}
            event = {'kind': 'chat', 'platform': 'twitch', 'id': 'evt-1', 'channel_id': 'c',
                     'user_id': 'viewer-1', 'user': 'Viewer', 'text': 'valid', 'login': 'viewer'}
            client.portal.call(bot.direct_events, event)
            until = time.monotonic() + 3
            while client.get('/api/trivioza/state').json()['accepted'] == 0 and time.monotonic() < until:
                time.sleep(.02)
            assert client.get('/api/trivioza/state').json()['accepted'] == 1
            assert stream.receive_json()['accepted'] == 1


def test_configured_overlay_origin_is_read_only(monkeypatch, tmp_path):
    origin = 'https://mymio.live'
    monkeypatch.setenv('MYMIO_TRIVIOZA_OVERLAY_ORIGIN', origin + '/')
    app = create_app(tmp_path)
    package = tmp_path / 'extensions' / 'trivioza' / 'release'
    for directory in ('site/overlay', 'backend', 'data'):
        (package / directory).mkdir(parents=True)
    (package / 'site/overlay/index.html').write_text('Trivioza overlay', encoding='utf-8')
    (package / 'site/overlay.js').write_text('export const overlay = true;', encoding='utf-8')
    (package / 'site/flags.svg').write_text('<svg xmlns="http://www.w3.org/2000/svg"/>', encoding='utf-8')
    (package / 'site/studio.js').write_text('export const studio = true;', encoding='utf-8')
    (package / 'backend/trivioza_runtime.py').write_text(STUB, encoding='utf-8')
    (package / 'data/seed.json.gz').write_bytes(b'fixture')
    (package / 'data/tv-references.json').write_text('{}', encoding='utf-8')
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53243)) as client:
        app.state.extensions.active['trivioza'] = ('0.1.2', package / 'site')
        public = {'Origin': origin, 'X-Mymio-Launchpad': '1'}
        assert client.get('/trivioza', headers=public).text == 'Trivioza overlay'
        assert client.get('/trivioza/overlay.js', headers=public).text == 'export const overlay = true;'
        assert client.get('/trivioza/flags.svg', headers=public).headers['content-type'] == 'image/svg+xml'
        assert client.get('/trivioza/studio.js').status_code == 404
        assert client.get('/trivioza/state', headers=public).json()['phase'] == 'idle'
        assert client.get('/trivioza/state', headers={'Origin': 'https://example.com'}).status_code == 403
        assert client.get('/api/trivioza/catalog', headers=public).status_code == 403
        assert client.get('/api/trivioza/catalog').json()['obs_origin'] == origin
        assert client.post('/api/trivioza/control', json={'action': 'open'}, headers=public).status_code == 403
        with client.websocket_connect('/trivioza/ws', headers=public) as overlay:
            assert overlay.receive_json()['phase'] == 'idle'
            assert client.post('/api/trivioza/control', json={'action': 'open'}, headers=AUTH).status_code == 200
            assert overlay.receive_json()['phase'] == 'open'
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect('/ws/trivioza', headers=public):
                pass


def test_official_packaged_manifest_falls_back_when_github_api_is_limited(monkeypatch):
    definition = extensions.CATALOG['trivioza']
    url = definition.repository + '/releases/download/v0.1.3/trivioza.zip'
    calls = []

    class GitHub:
        def open(self, request, timeout):
            calls.append(request.full_url)
            if request.full_url.startswith('https://api.github.com/'):
                raise HTTPError(request.full_url, 403, 'rate limited', None, None)
            return BytesIO(json.dumps({'tag_name': 'v0.1.3', 'assets': [{
                'name': 'trivioza.zip', 'browser_download_url': url, 'size': 42, 'digest': 'sha256:' + '1' * 64,
            }]}).encode())

    monkeypatch.setattr(extensions, 'build_opener', lambda *_: GitHub())
    release = extensions._release(definition)
    assert release.asset_url == url and release.size == 42 and release.digest == '1' * 64
    assert calls[-1] == definition.repository + '/releases/latest/download/trivioza-release.json'

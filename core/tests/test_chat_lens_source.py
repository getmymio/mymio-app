from datetime import datetime, timezone
from io import BytesIO
from types import SimpleNamespace
from zipfile import ZipFile

from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart import chat_lens_source as source


BASE = '/api/chat-lens'
LOCAL = ('127.0.0.1', 51002)
COMPANION = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
CONTROL = {'X-Mymio-Chat-Lens': '1'}


def begin(client):
    reply = client.post(BASE + '/session', json={'action': 'start'}, headers=CONTROL)
    assert reply.status_code == 200
    return {'Origin': COMPANION, 'Authorization': 'Bearer ' + reply.json()['code']}


def test_companion_scope_replay_and_disconnect(tmp_path, monkeypatch):
    clock = [200.0]
    monkeypatch.setattr(source, 'time', SimpleNamespace(monotonic=lambda: clock[0]))
    batch = {'platform': 'twitch', 'channel': 'demo', 'messages': [
        {'id': 'raw-id', 'user': 'Host', 'text': 'Round two starts at 20:30.', 'role': 'streamer'}]}
    with TestClient(create_app(tmp_path), client=LOCAL) as client:
        assert client.get(BASE + '/source').json()['status'] == 'waiting'
        assert client.post(BASE + '/session', json={'action': 'start'}).status_code == 403
        preflight = client.options(BASE + '/ingest', headers={'Origin': COMPANION, 'Access-Control-Request-Method': 'POST',
                                   'Access-Control-Request-Headers': 'authorization,content-type'})
        assert preflight.status_code == 204 and preflight.headers['Access-Control-Allow-Origin'] == COMPANION
        assert client.get(BASE + '/source', headers={'Origin': COMPANION}).status_code == 403
        assert client.post(BASE + '/ingest', json=batch).status_code == 401
        headers = begin(client)
        assert client.post(BASE + '/ingest', headers={**headers, 'Origin': 'https://example.test'}, json=batch).status_code == 403
        received = client.post(BASE + '/ingest', json={**batch, 'reading': False, 'messages': []}, headers=headers)
        assert received.status_code == 200 and received.headers['Access-Control-Allow-Origin'] == COMPANION
        assert client.get(BASE + '/source').json()['status'] == 'waiting'
        clock[0] += 1
        assert client.post(BASE + '/ingest', json=batch, headers=headers).json()['accepted'] == 1
        status = client.get(BASE + '/source').json()
        assert status['status'] == 'reading' and status['channel'] == 'demo'
        assert status['messages'][0]['role'] == 'broadcaster' and 'code' not in status
        assert client.get(BASE + '/source', params={'after': status['cursor']}).json()['messages'] == []
        assert client.post(BASE + '/ingest', json=batch, headers=headers).status_code == 429
        clock[0] += 1
        assert client.post(BASE + '/ingest', json=batch, headers=headers).json()['accepted'] == 0
        assert client.post(BASE + '/ingest', json={**batch, 'channel': 'other'}, headers=headers).status_code == 409
        clock[0] += source.HEARTBEAT_SECONDS + 1
        assert client.get(BASE + '/source').json()['status'] == 'waiting'
        assert client.post(BASE + '/session', headers=CONTROL, json={'action': 'stop'}).json()['status'] == 'stopped'
        assert client.get(BASE + '/source').json()['messages'] == []
        assert client.post(BASE + '/ingest', json=batch, headers=headers).status_code == 401
        assert 'Round two' not in str(client.app.state.store.data)


def test_connected_source_keeps_channels_separate(tmp_path):
    with TestClient(create_app(tmp_path), client=LOCAL) as client:
        feed = client.app.state.integrations.launchpad_feed
        for name in ('first', 'second'):
            feed.receive_chat({'data': {'v': 1, 'provider': 'twitch', 'event': 'message', 'id': name,
                               'channel': {'id': name, 'login': name}, 'author': {'name': 'Viewer'},
                               'text': f'Chat from {name}.', 'sent_at': datetime.now(timezone.utc).isoformat()}})
        source_status = client.get(BASE+'/source', params={'mode': 'connected'}).json()
        assert source_status['status'] == 'waiting' and not source_status['messages']
        assert {channel['channel'] for channel in source_status['channels']} == {'first', 'second'}
        selected = client.get(BASE+'/source', params={'mode': 'connected', 'channel': 'first', 'platform': 'twitch'}).json()
        assert [message['text'] for message in selected['messages']] == ['Chat from first.']


def test_no_lan_exposure(tmp_path):
    with TestClient(create_app(tmp_path), client=('192.0.2.30', 51002)) as client:
        assert client.get(BASE + '/source').status_code == 403
        assert client.get(BASE + '/extension').status_code == 403
        assert client.post(BASE + '/session', json={'action': 'start'}, headers=CONTROL).status_code == 403


def test_download_is_an_unpackable_companion(tmp_path):
    with TestClient(create_app(tmp_path), client=LOCAL) as client:
        result = client.get(BASE + '/extension')
        assert result.status_code == 200 and '.zip' in result.headers['Content-Disposition']
        with ZipFile(BytesIO(result.content)) as package:
            assert set(package.namelist()) == set(source.PACKAGE_FILES)
            assert b'activeTab' in package.read('manifest.json')

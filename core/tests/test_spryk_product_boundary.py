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
    for route in ('launchpad/board', 'trivioza/overlay', 'facecast', 'facecast-scoreboard', 'voices', 'stream-widget'):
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


def test_production_bookmarks_open_the_matching_lyv_workspace(yap):
    for path, destination in {
        '/live/launchpad/board/': '?mode=live#launchpad',
        '/cue-cards/': '?mode=live#cues',
        '/live/chat-lens/': '?mode=live#livedesk',
        '/live/trivioza/': 'live/trivioza/?mode=live',
        '/live/trivioza/index.html?mode=rehearsal': 'live/trivioza/?mode=rehearsal',
    }.items():
        response = yap.get(path, follow_redirects=False)
        assert response.status_code == 200
        assert f'href="http://mymio.localhost:8780/{destination}"' in response.text


def test_yap_shortcuts_open_lyv_without_forwarding_private_parameters(yap):
    for path, destination in {
        '/lyv/': '?mode=live',
        '/launchpad/?key=private': '?mode=live#launchpad',
        '/trivioza/studio/': 'live/trivioza/?mode=live',
        '/trivioza/studio?mode=rehearsal': 'live/trivioza/?mode=rehearsal',
    }.items():
        response = yap.get(path, headers={'Host': 'mymio.localhost:8765'}, follow_redirects=False)
        assert response.status_code == 307
        assert response.headers['location'] == 'http://mymio.localhost:8780/' + destination
        assert response.headers['referrer-policy'] == 'no-referrer'


def test_legacy_browser_sources_only_target_public_outputs(yap):
    for path, destination in {
        '/trivioza/': 'trivioza/?mode=live',
        '/live/trivioza/overlay/': 'trivioza/?mode=live',
        '/trivioza/overlay/index.html?mode=rehearsal': 'trivioza/?mode=rehearsal',
        '/live/counter-overlay/?id=wins_2': 'display?source=live&widget=counter&counter=wins_2',
        '/counter-overlay/?id=bad%26monitor%3D1': 'display?source=live&widget=counter',
        '/live/chat-overlay/?key=secret&monitor=1': 'display?source=live&widget=chat-feed',
        '/chat-overlay?mode=rehearsal': 'display?widget=chat-feed',
        '/stream-widget/?kind=countdown': 'display?source=live&widget=countdown',
    }.items():
        response = yap.get(path, follow_redirects=False)
        assert response.status_code == 307
        assert response.headers['location'] == 'http://mymio.localhost:8780/' + destination
        assert response.headers['referrer-policy'] == 'no-referrer'
        assert 'no-store' in response.headers['cache-control']
        assert not response.content


def test_facecast_and_activity_sources_stay_with_their_yap_feeds(yap):
    assert yap.get('/live/facecast-scoreboard/').text == 'facecast-scoreboard'
    assert yap.get('/live/stream-widget/?kind=activity&limit=3').text == 'stream-widget'
    assert yap.get('/api/streamer/widget?kind=activity&id=3').json() == {'activity': []}


ALERTS = '/api/lyv/alerts'
ASSIST = '/api/lyv/assist'
BRIDGE = {'Host': '127.0.0.1:8765', 'X-Lyv-Bridge': 'alerts-v1'}


def test_lyv_alert_control_shares_only_pause_and_mute_with_yap(yap):
    queue = yap.app.state.live_queue
    expected = {'product': 'Yap!', 'paused': False, 'muted': False}
    assert yap.get(ALERTS, headers=BRIDGE).raise_for_status().json() == expected
    for operation, paused, muted in (
        ('pause', True, False), ('mute', True, True), ('mute', True, True),
        ('resume', False, True), ('unmute', False, False),
    ):
        response = yap.post(ALERTS, headers=BRIDGE, json={'operation': operation})
        expected.update(paused=paused, muted=muted)
        assert response.raise_for_status().json() == expected
        assert 'no-store' in response.headers['cache-control']
        assert (queue.settings.paused, queue.muted) == (paused, muted)
        assert yap.get(ALERTS, headers=BRIDGE).raise_for_status().json() == expected
    for body in ({'operation': 'skip'}, {'operation': 'replay'}, {'operation': 'pause', 'id': '123'}, {}):
        assert yap.post(ALERTS, headers=BRIDGE, json=body).status_code == 422
    assert not queue.settings.paused and not queue.muted


def test_lyv_alert_control_rejects_browsers_nonlocal_peers_and_wrong_bridge(yap):
    for headers in (
        {'Host': BRIDGE['Host']}, {**BRIDGE, 'X-Lyv-Bridge': 'wrong'}, {**BRIDGE, 'Host': 'testserver'},
        {**BRIDGE, 'Origin': 'http://127.0.0.1:8765'}, {**BRIDGE, 'Origin': 'http://mymio.localhost:8780'},
        {**BRIDGE, 'Sec-Fetch-Site': 'same-origin'}, {**BRIDGE, 'X-Forwarded-For': '127.0.0.1'},
    ):
        for response in (yap.get(ALERTS, headers=headers), yap.post(ALERTS, headers=headers, json={'operation': 'pause'})):
            assert response.status_code == 403
            assert 'access-control-allow-origin' not in response.headers
    response = yap.options(ALERTS, headers={
        'Host': BRIDGE['Host'], 'Origin': 'http://127.0.0.1:8765',
        'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'X-Lyv-Bridge',
    })
    assert response.status_code == 403
    assert 'access-control-allow-origin' not in response.headers
    remote = TestClient(yap.app, client=('192.0.2.1', 41000))
    try:
        assert remote.post(ALERTS, headers=BRIDGE, json={'operation': 'pause'}).status_code == 403
    finally:
        remote.close()
    assert not yap.app.state.live_queue.settings.paused


def test_lyv_assist_only_drafts_private_text_with_the_local_runtime(yap, monkeypatch):
    from mymio_heart import chat

    calls = []
    store = yap.app.state.store
    before = list(store.data['live_alerts'])

    async def infer(owner, messages, mode, max_tokens, temperature, timeout):
        assert owner is store
        assert mode == 'reply' and max_tokens <= 128 and timeout <= 25
        assert [item['role'] for item in messages] == ['system', 'user']
        calls.append(messages[1]['content'])
        return {'text': '  Come play!\n  Say hello.  ', 'model_id': 'private-local-model'}

    monkeypatch.setattr(chat, '_infer', infer)
    prompt = 'Invite viewers to play.'
    response = yap.post(ASSIST, headers=BRIDGE, json={'prompt': prompt})
    assert response.raise_for_status().json() == {'product': 'Yap!', 'draft': 'Come play! Say hello.'}
    assert 'no-store' in response.headers['cache-control']
    assert calls == [prompt]
    assert store.data['live_alerts'] == before


def test_lyv_assist_rejects_unsafe_requests_and_busy_or_unavailable_workers(yap, monkeypatch):
    from mymio_heart import chat

    calls = []

    async def unavailable(*args, **kwargs):
        calls.append(True)
        raise RuntimeError('private-path-to-model')

    monkeypatch.setattr(chat, '_infer', unavailable)
    body = {'prompt': 'Suggest a stream cue'}
    for payload in ({'prompt': ' '}, {'prompt': 2}, {'prompt': 'A' * 601}, {**body, 'publish': True}, {}):
        assert yap.post(ASSIST, headers=BRIDGE, json=payload).status_code == 422
    for headers in ({}, {**BRIDGE, 'Origin': 'http://mymio.localhost:8765'}, {**BRIDGE, 'Host': 'testserver'}):
        assert yap.post(ASSIST, headers=headers, json=body).status_code == 403
    with chat._lock(yap.app.state.store):
        assert yap.post(ASSIST, headers=BRIDGE, json=body).status_code == 409
    assert not calls
    response = yap.post(ASSIST, headers=BRIDGE, json=body)
    assert response.status_code == 503 and 'private-path' not in response.text
    assert calls == [True]

    async def invalid_output(*args, **kwargs):
        return {'text': ' '}

    monkeypatch.setattr(chat, '_infer', invalid_output)
    assert yap.post(ASSIST, headers=BRIDGE, json=body).status_code == 503


def test_lyv_assist_uses_the_shared_local_worker_and_caps_its_output(yap, monkeypatch):
    from mymio_heart import chat

    def run_local(store, entry, messages, mode, max_tokens, temperature, timeout, **kwargs):
        assert chat._lock(store).locked()
        return {'text': 'Join us! ' * 60}

    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'test'))
    monkeypatch.setattr(chat, '_ready', lambda store, entry: False)
    monkeypatch.setattr(chat, '_run_local', run_local)
    body = {'prompt': 'A' * 600}
    assert yap.post(ASSIST, headers=BRIDGE, json=body).status_code == 503
    monkeypatch.setattr(chat, '_ready', lambda store, entry: True)
    result = yap.post(ASSIST, headers=BRIDGE, json=body).raise_for_status().json()
    assert result['draft'].startswith('Join us!')
    assert len(result['draft']) <= 280
    assert not chat._lock(yap.app.state.store).locked()


def test_yap_retires_production_paths_and_background_workers(yap):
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

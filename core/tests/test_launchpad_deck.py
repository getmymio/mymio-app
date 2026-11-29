from io import BytesIO
from zipfile import ZipFile

from fastapi.testclient import TestClient

from mymio_heart.app import create_app


def test_stream_deck_reads_sanitized_inventory_and_runs_a_button_from_a_saved_board(tmp_path):
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50001)) as client:
        headers = {'X-Mymio-Launchpad': '1'}
        assert client.get('/api/launchpad/deck/buttons').status_code == 403
        before = client.get('/api/launchpad/deck/buttons', headers=headers)
        assert before.headers['Cache-Control'] == 'no-store'
        assert 'Welcome alert' in [button['label'] for button in before.json()['boards'][0]['buttons']]
        assert 'Welcome to the stream!' not in before.text

        service = client.app.state.launchpad
        client.portal.call(service.command, 'save_board', {'revision': 0, 'tiles': [{
            'id': 'stream-deck-1', 'label': 'Pause from Stream Deck', 'color': 'green', 'icon': 'pause', 'sticky': True,
            'steps': [{'action': 'queue_pause', 'value': True}],
        }]})
        after = client.get('/api/launchpad/deck/buttons', headers=headers)
        assert after.json()['boards'][0]['buttons'] == [
            {'id': 'stream-deck-1', 'label': 'Pause from Stream Deck', 'sticky': True},
        ]
        assert client.post('/api/launchpad/run/stream-deck-1', headers=headers).is_success
        assert client.app.state.live_queue.settings.paused


def test_stream_deck_package_is_downloadable_only_from_desktop(tmp_path):
    application = create_app(tmp_path)
    with TestClient(application, client=('127.0.0.1', 50001)) as desktop:
        response = desktop.get('/api/launchpad/deck/plugin')
        assert response.is_success
        assert 'local.mymio.launchpad.streamDeckPlugin' in response.headers['Content-Disposition']
        with ZipFile(BytesIO(response.content)) as package:
            assert package.testzip() is None
            files = package.namelist()
            for path in ('manifest.json', 'plugin.mjs', 'inspector.html', 'inspector.js'):
                assert f'local.mymio.launchpad.sdPlugin/{path}' in files

    with TestClient(application, client=('192.0.2.10', 50001)) as remote:
        assert remote.get('/api/launchpad/deck/plugin').status_code == 403
        assert remote.get('/api/launchpad/deck/buttons', headers={'X-Mymio-Launchpad': '1'}).status_code == 403

def test_stream_deck_runs_larynx_fx_buttons_from_saved_board(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50001)) as client:
        calls = []
        async def perform(action, **kwargs):
            calls.append((action, kwargs))
            return 'OBS accepted the action.'
        monkeypatch.setattr(client.app.state.obs, 'perform', perform)
        service = client.app.state.launchpad
        client.portal.call(service.command, 'save_board', {'revision': 0, 'tiles': [
            {'id': 'robot', 'label': 'Robot', 'color': 'green', 'icon': 'voice', 'steps': [
                {'action': 'obs_larynx_preset', 'source': 'Mic', 'filter_name': 'Larynx-FX', 'preset': 1}]},
            {'id': 'bypass', 'label': 'FX bypass', 'color': 'blue', 'icon': 'voice', 'steps': [
                {'action': 'obs_larynx_bypass', 'source': 'Mic', 'filter_name': 'Larynx-FX'}]},
        ]})
        headers = {'X-Mymio-Launchpad': '1'}
        assert client.post('/api/launchpad/run/robot', headers=headers).is_success
        assert client.post('/api/launchpad/run/bypass', headers=headers).is_success
        assert calls == [('obs_larynx_preset', {'source': 'Mic', 'filter_name': 'Larynx-FX', 'preset': 1}),
                         ('obs_larynx_bypass', {'source': 'Mic', 'filter_name': 'Larynx-FX'})]


def test_stream_deck_gestures_share_board_state_and_keep_steps_private(tmp_path):
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50001)) as client:
        service = client.app.state.launchpad
        headers = {'X-Mymio-Launchpad': '1'}
        root = '/api/launchpad/deck'
        base = {'color': 'green', 'icon': 'pause'}
        pause = {'action': 'queue_pause', 'value': True}
        resume = {'action': 'queue_pause', 'value': False}
        client.portal.call(service.command, 'save_board', {'revision': 0, 'tiles': [
            {**base, 'id': 'temporary-pause', 'label': 'Temporary pause', 'behavior': 'momentary',
             'steps': [pause], 'alternate_steps': [resume]},
            {**base, 'id': 'toggle-pause', 'label': 'Toggle delivery', 'behavior': 'toggle',
             'steps': [pause], 'primary_option_label': 'Pause', 'toggle_options': [{'label': 'Resume', 'steps': [resume]}]},
        ]})
        assert client.get(f'{root}/button/toggle-pause').status_code == 403
        toggle = client.get(f'{root}/button/toggle-pause', headers=headers)
        assert toggle.headers['Cache-Control'] == 'no-store'
        assert toggle.json()['button'] == {'id': 'toggle-pause', 'label': 'Toggle delivery', 'sticky': False,
                                          'behavior': 'toggle', 'options': ['Pause', 'Resume'], 'next_option': 0}
        assert client.post('/api/launchpad/run/toggle-pause', headers=headers).json()['next_option'] == 1
        assert client.get(f'{root}/button/toggle-pause', headers=headers).json()['button']['next_option'] == 1
        assert client.post('/api/launchpad/run/toggle-pause', headers=headers).json()['next_option'] == 0
        press = {'tile_id': 'temporary-pause', 'gesture': 'press', 'activation_id': 'physical-key-1'}
        assert client.post(f'{root}/gesture', json=press).status_code == 403
        assert client.post(f'{root}/gesture', headers=headers, json=press).is_success
        assert client.app.state.live_queue.settings.paused
        assert client.post(f'{root}/gesture', headers=headers, json={**press, 'gesture': 'release'}).is_success
        assert not client.app.state.live_queue.settings.paused

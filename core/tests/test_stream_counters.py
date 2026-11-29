import asyncio
from functools import partial

from fastapi.testclient import TestClient

from mymio_heart.app import create_app


DESKTOP = {'Origin': 'http://127.0.0.1:8765', 'X-Mymio-Launchpad': '1'}
PATH = '/api/streamer/counters'


def workstation(path):
    return TestClient(create_app(path), client=('127.0.0.1', 60531))


def test_counter_actions_update_saved_state_and_obs_widget(tmp_path):
    with workstation(tmp_path) as desktop:
        assert desktop.get(PATH).json() == {'counters': []}
        assert desktop.post(PATH, json={'name': 'Wins'}).status_code == 403
        created = desktop.post(PATH, json={'name': 'Quest wins', 'value': 2}, headers=DESKTOP)
        assert created.status_code == 201
        counter = created.json()['counter']
        assert (counter['name'], counter['slug'], counter['value']) == ('Quest wins', 'quest-wins', 2)
        path = f'{PATH}/{counter["id"]}'
        with desktop.websocket_connect(f'/ws/widgets?kind=counter&id={counter["id"]}', headers=DESKTOP) as obs:
            assert obs.receive_json() == {'type': 'widget', 'value': {'counter': {'name': 'Quest wins', 'value': 2}}}
            desktop.portal.call(desktop.app.state.launchpad.command, 'save_board', {'revision': 0, 'tiles': [{
                'id': 'count-win', 'label': 'Add result', 'color': 'violet', 'icon': 'play',
                'steps': [{'action': 'counter_adjust', 'counter_id': counter['id'], 'operation': 'add', 'amount': 3}],
            }]})
            assert desktop.post('/api/launchpad/run/count-win', headers=DESKTOP).is_success
            assert obs.receive_json()['value'] == {'counter': {'name': 'Quest wins', 'value': 5}}
            stale = desktop.post(path+'/adjust', json={'operation': 'set', 'amount': 50, 'expected_value': 2}, headers=DESKTOP)
            assert stale.status_code == 409
            changed = desktop.patch(path, json={'name': 'Quest victories'}, headers=DESKTOP).json()['counter']
            assert changed['slug'] == 'quest-wins'
            assert obs.receive_json()['value'] == {'counter': {'name': 'Quest victories', 'value': 5}}
            assert desktop.post(path+'/adjust', json={'operation': 'reset'}, headers=DESKTOP).json()['counter']['value'] == 0
            assert obs.receive_json()['value'] == {'counter': {'name': 'Quest victories', 'value': 0}}
            assert desktop.post(path+'/adjust', json={'operation': 'set', 'amount': 2000}, headers=DESKTOP).is_success
            assert obs.receive_json()['value'] == {'counter': {'name': 'Quest victories', 'value': 2000}}

    with workstation(tmp_path) as restarted:
        assert restarted.get(PATH).json()['counters'] == [changed | {'value': 2000}]
        with restarted.websocket_connect(f'/ws/widgets?kind=counter&id={counter["id"]}', headers=DESKTOP) as obs:
            assert obs.receive_json()['value']['counter']['value'] == 2000
            assert restarted.delete(path, headers=DESKTOP).is_success
            assert obs.receive_json()['value'] == {'counter': None}


def test_concurrent_launchpad_style_adjustments_preserve_each_increment(tmp_path, monkeypatch):
    with workstation(tmp_path) as desktop:
        counter = desktop.post(PATH, json={'name': 'Attempts'}, headers=DESKTOP).json()['counter']
        service = desktop.app.state.stream_counters

        async def increment_together():
            return await asyncio.gather(*(service.adjust(counter['id'], operation='add', amount=1) for _ in range(8)))

        results = desktop.portal.call(increment_together)
        assert {reply['counter']['value'] for reply in results} == set(range(1, 9))
        assert desktop.get(PATH).json()['counters'][0]['value'] == 8
        assert desktop.post(PATH, json={'name': 'attempts'}, headers=DESKTOP).status_code == 409
        path = f'{PATH}/{counter["id"]}/adjust'
        assert desktop.post(path, json={'operation': 'add', 'amount': True}, headers=DESKTOP).status_code == 422
        assert desktop.post(path, json={'operation': 'add', 'amount': 999_999_999}, headers=DESKTOP).status_code == 409
        assert desktop.get(PATH).json()['counters'][0]['value'] == 8
        def fail_save():
            raise OSError('disk full')

        with monkeypatch.context() as failed_storage:
            failed_storage.setattr(service.store, 'save', fail_save)
            assert desktop.post(path, json={'operation': 'add', 'amount': 1}, headers=DESKTOP).status_code == 503
            assert desktop.get(PATH).json()['counters'][0]['value'] == 8


def test_chat_counter_is_read_only_rate_limited_and_supports_existing_commands(tmp_path):
    with workstation(tmp_path) as desktop:
        desktop.post(PATH, json={'name': 'Deaths', 'value': 1234}, headers=DESKTOP)
        settings = desktop.get('/api/chatbot/tools').json()['settings']
        command = {'name': 'stats', 'response': '{user}, deaths {counter.deaths}!'}
        configured = desktop.put('/api/chatbot/tools', json={**settings, 'enabled': True, 'commands': [command]}, headers=DESKTOP)
        assert configured.is_success
        tools = desktop.app.state.chatbot_tools
        receive = partial(tools.handle_chat, 'twitch', 'chan', 'viewer', 'Sam')
        assert desktop.portal.call(receive, '!counter deaths') == (True, 'Deaths: 1,234')
        assert desktop.portal.call(receive, '!counter deaths') == (True, None)
        assert desktop.portal.call(receive, '!stats') == (True, 'Sam, deaths 1,234!')
        assert desktop.portal.call(receive, '!counter deaths +1') == (False, None)
        assert desktop.get(PATH).json()['counters'][0]['value'] == 1234

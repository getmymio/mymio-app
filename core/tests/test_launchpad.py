import asyncio
from copy import deepcopy

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.chat import QUESTIONS
from mymio_heart.launchpad import MAX_BOARDS, MAX_TILES_PER_BOARD


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50001)) as session:
        yield session


def call(client, operation, **data):
    return client.portal.call(client.app.state.launchpad.command, operation, data)


def snapshot(client):
    return client.portal.call(client.app.state.launchpad.snapshot)


def button(*steps):
    return {'id': 'my-macro', 'label': 'My macro', 'color': 'violet',
            'icon': 'play', 'shortcut': 'm', 'steps': list(steps)}


def test_cue_cards_macro_moves_show_without_exposing_the_private_plan(client):
    headers = {'X-Mymio-Cue-Cards': '1'}
    plan = client.post('/api/cue-cards/plans', headers=headers, json={'revision': 0, 'title': 'Private show', 'cues': [
        {'id': 'intro', 'title': 'Intro', 'notes': 'Private producer notes'},
        {'id': 'questions', 'title': 'Questions', 'seconds': 30},
    ]}).json()
    started = client.post('/api/cue-cards/run', headers=headers, json={'revision': plan['revision'], 'action': 'start',
                          'plan_id': plan['saved_plan_id']}).json()
    client.post('/api/cue-cards/questions', headers=headers, json={'action': 'add', 'revision': started['revision'], 'text': 'Private pin'}).raise_for_status()

    next_tile = button({'action': 'cue_step', 'direction': 'next'})
    previous_tile = {**button({'action': 'cue_step', 'direction': 'previous'}), 'id': 'back', 'shortcut': 'b'}
    call(client, 'save_board', revision=0, tiles=[next_tile, previous_tile])
    state = snapshot(client)
    assert state['cue_cards_controls'] is True
    assert state['board']['tiles'][0]['steps'] == next_tile['steps']
    assert 'Private producer notes' not in str(state)
    assert 'Private pin' not in str(state)
    assert 'Private show' not in str(state)

    tool = client.app.state.launchpad
    with pytest.raises(HTTPException, match='single poll or prediction'):
        client.portal.call(lambda: tool.command('run_tile', {'tile_id': next_tile['id']}, role='moderator'))
    assert client.get('/api/cue-cards').json()['run']['cue_id'] == 'intro'

    next_result = call(client, 'run_tile', tile_id=next_tile['id'])
    assert next_result == {'message': 'Moved to the next cue.', 'steps': [{'message': 'Moved to the next cue.'}]}
    assert client.get('/api/cue-cards').json()['run']['cue_id'] == 'questions'
    previous_result = call(client, 'run_tile', tile_id=previous_tile['id'])
    assert previous_result == {'message': 'Moved to the previous cue.', 'steps': [{'message': 'Moved to the previous cue.'}]}
    assert client.get('/api/cue-cards').json()['run']['cue_id'] == 'intro'


def test_cue_cards_macro_explains_when_no_run_is_active(client):
    tile = button({'action': 'cue_step', 'direction': 'next'})
    call(client, 'save_board', revision=0, tiles=[tile])
    response = client.post('/api/launchpad/run/my-macro', headers={'X-Mymio-Launchpad': '1'})
    assert response.status_code == 409
    assert 'Start a show in Cue Cards first.' in response.json()['detail']


def test_launchpad_media_playlist_uses_operator_scope_and_safe_choices(client, monkeypatch):
    from mymio_heart.production_media import KEY, Playback

    state = client.app.state
    media = state.production_media
    obs = state.obs
    identifier = 'a' * 32
    state.store.data[KEY] = {identifier:{'name':'Sponsor break','scene':'Media','collection':'Show',
                                        'clips':[{'private_asset':'Never project this asset'}]}}
    state_summary = snapshot(client)
    assert state_summary['media_playlists'] == [{'id':identifier,'name':'Sponsor break'}]
    assert 'Never project this asset' not in str(state_summary)
    play = button({'action':'media_playlist','operation':'play','playlist_id':identifier})
    advance = {**button({'action':'media_playlist','operation':'next'}),'id':'playlist-next','shortcut':'n'}
    call(client,'save_board',revision=0,tiles=[play,advance])
    endpoint = '/api/launchpad/run/my-macro'
    header = {'X-Mymio-Launchpad':'1'}
    assert client.post(endpoint,headers=header).status_code == 409
    with pytest.raises(HTTPException,match='single poll or prediction'):
        client.portal.call(lambda:state.launchpad.command('run_tile',{'tile_id':play['id']},role='moderator'))
    assert client.post(endpoint).status_code == 403
    socket = object()
    scene = 'Live'
    start_calls = []

    async def request(socket_arg, kind, data, error):
        assert socket_arg is socket
        if kind == 'GetCurrentProgramScene':
            return {'currentProgramSceneName':scene}
        assert kind == 'GetSceneCollectionList'
        return {'currentSceneCollectionName':'Show'}

    async def start(payload):
        start_calls.append(payload.model_dump())
        media.active = Playback(socket,'Show','Live','Media',identifier,2)
        media.active.phase = 'Paused'
        media.active.paused = True

    with monkeypatch.context() as mock:
        mock.setattr(obs,'status','connected')
        mock.setattr(obs,'_connected_socket',lambda:socket)
        mock.setattr(obs,'_request',request)
        mock.setattr(media,'start',start)
        assert client.post(endpoint,headers=header).raise_for_status().json()['message']=='Preparing the playlist from its first clip.'
        assert start_calls == [{'identifier':identifier,'expected_program':'Live','index':0}]
        scene = 'Other scene'
        response = client.post('/api/launchpad/run/playlist-next',headers=header)
        assert response.status_code == 409 and not media.active.skip
        scene = 'Live'
        assert client.post('/api/launchpad/run/playlist-next',headers=header).status_code == 200
        assert media.active.skip and not media.active.paused


@pytest.mark.parametrize(('behavior', 'gesture'), [('hold', 'hold'), ('double_tap', 'double_tap')])
def test_launchpad_gesture_runs_only_its_configured_sequence(client, behavior, gesture):
    tile = {**button({'action': 'queue_pause', 'value': True}), 'behavior': behavior,
            'alternate_steps': [{'action': 'queue_mute', 'value': True}]}
    call(client, 'save_board', revision=0, tiles=[tile])

    call(client, 'run_tile', tile_id=tile['id'], gesture=gesture)
    assert snapshot(client)['queue']['muted']
    assert not snapshot(client)['queue']['paused']
    call(client, 'run_tile', tile_id=tile['id'])
    assert snapshot(client)['queue']['paused']
    with pytest.raises(HTTPException, match='does not use that gesture'):
        call(client, 'run_tile', tile_id=tile['id'], gesture='hold' if gesture == 'double_tap' else 'double_tap')


def test_launchpad_toggle_cycles_across_clients_and_restarts(client):
    tile = {**button({'action': 'queue_pause', 'value': True}), 'behavior': 'toggle',
            'primary_option_label': 'Pause', 'toggle_options': [
                {'label': 'Resume', 'steps': [{'action': 'queue_pause', 'value': False}]},
                {'label': 'Mute', 'steps': [{'action': 'queue_mute', 'value': True}]},
            ]}
    call(client, 'save_board', revision=0, tiles=[tile])
    assert snapshot(client)['toggle_positions'] == {tile['id']: 0}
    headers = {'X-Mymio-Launchpad': '1'}
    response = client.post('/api/launchpad/run/my-macro', headers=headers)
    assert response.json()['next_option'] == 1
    assert snapshot(client)['queue']['paused']
    call(client, 'save_board', revision=1, tiles=[{**tile, 'label': 'Different button title'}])
    assert snapshot(client)['toggle_positions'] == {tile['id']: 1}

    with TestClient(create_app(client.app.state.store.root), client=('127.0.0.1', 50001)) as restarted:
        assert snapshot(restarted)['toggle_positions'] == {tile['id']: 1}
        assert call(restarted, 'run_tile', tile_id=tile['id'])['next_option'] == 2
        state = snapshot(restarted)
        assert not state['queue']['paused'] and not state['queue']['muted']
        assert call(restarted, 'run_tile', tile_id=tile['id'])['next_option'] == 0
        state = snapshot(restarted)
        assert state['queue']['muted'] and state['toggle_positions'] == {tile['id']: 0}


def test_launchpad_toggle_stays_on_failed_option_and_resets_when_actions_change(client):
    tile = {**button({'action': 'queue_pause', 'value': True}), 'behavior': 'toggle',
            'primary_option_label': 'Pause', 'toggle_options': [
                {'label': 'Missing counter', 'steps': [
                    {'action': 'counter_adjust', 'counter_id': 'removed-counter', 'operation': 'add', 'amount': 1}]}]}
    call(client, 'save_board', revision=0, tiles=[tile])
    assert call(client, 'run_tile', tile_id=tile['id'])['next_option'] == 1
    with pytest.raises(HTTPException, match='counter'):
        call(client, 'run_tile', tile_id=tile['id'])
    assert snapshot(client)['toggle_positions'] == {tile['id']: 1}
    edited = {**tile, 'toggle_options': [{'label': 'Resume', 'steps': [{'action': 'queue_pause', 'value': False}]}]}
    call(client, 'save_board', revision=1, tiles=[edited])
    assert snapshot(client)['toggle_positions'] == {tile['id']: 0}


@pytest.mark.parametrize(('action', 'group', 'key'), [
    ('queue_pause', 'queue', 'paused'),
    ('queue_mute', 'queue', 'muted'),
    ('chatbot_enabled', 'chatbot', 'enabled'),
    ('automations_enabled', 'stream_tools', 'automations_enabled'),
])
def test_launchpad_live_switch_reads_shared_state_each_time(client, action, group, key):
    if action == 'chatbot_enabled':
        bot = client.app.state.chatbot_live
        client.portal.call(bot.configure, bot.settings.model_copy(update={'platforms': ['kick']}))
    tile = button({'action': action, 'value': 'toggle'})
    call(client, 'save_board', revision=0, tiles=[tile])

    call(client, action, value=True)
    assert snapshot(client)[group][key] is True
    call(client, 'run_tile', tile_id=tile['id'])
    assert snapshot(client)[group][key] is False

    # An independent setter can change the state since the tile last ran.
    call(client, action, value=True)
    response = client.post(f"/api/launchpad/run/{tile['id']}", headers={'X-Mymio-Launchpad': '1'})
    assert response.status_code == 200
    state = snapshot(client)
    assert state[group][key] is False
    assert state['live_state_buttons'] is True
    assert tile['id'] not in state['toggle_positions']


def test_launchpad_queue_toggle_does_not_override_a_scene_pause(client):
    queue = client.app.state.live_queue
    queue.scene_policy = lambda: {'paused': True, 'message': 'OBS scene is paused.'}
    tile = button({'action': 'queue_pause', 'value': 'toggle'})
    call(client, 'save_board', revision=0, tiles=[tile])

    assert client.post('/api/live/queue/pause').status_code == 200
    call(client, 'run_tile', tile_id=tile['id'])
    state = snapshot(client)['queue']
    assert state['paused'] is False
    assert state['scene_paused'] is True


def test_launchpad_momentary_keeps_original_release_and_accepts_it_once(client):
    tile = {**button({'action': 'queue_pause', 'value': True}), 'behavior': 'momentary',
            'alternate_steps': [{'action': 'queue_pause', 'value': False}]}
    call(client, 'save_board', revision=0, tiles=[tile])
    with pytest.raises(HTTPException, match='Press and release'):
        call(client, 'run_tile', tile_id=tile['id'])
    activation = {'tile_id': tile['id'], 'activation_id': 'hold-1'}
    call(client, 'run_tile', **activation)
    assert snapshot(client)['queue']['paused']

    async def other_device_cannot_release():
        service = client.app.state.launchpad
        await service.command('run_tile', {**activation, 'gesture': 'release'}, owner=object())

    client.portal.call(other_device_cannot_release)
    assert snapshot(client)['queue']['paused']
    call(client, 'save_board', revision=1, tiles=[])
    assert call(client, 'run_tile', **activation, gesture='release')['released']
    assert not snapshot(client)['queue']['paused']
    assert call(client, 'run_tile', **activation, gesture='release')['message'] == 'This button is already released.'


def test_launchpad_momentary_releases_after_the_fallback_timeout(client, monkeypatch):
    monkeypatch.setattr('mymio_heart.launchpad.MOMENTARY_TIMEOUT', .05)
    tile = {**button({'action': 'queue_pause', 'value': True}), 'behavior': 'momentary',
            'alternate_steps': [{'action': 'queue_pause', 'value': False}]}
    call(client, 'save_board', revision=0, tiles=[tile])
    activate = {'tile_id': tile['id'], 'activation_id': 'held-key'}
    call(client, 'run_tile', **activate)

    async def wait_for_release():
        service = client.app.state.launchpad
        async with asyncio.timeout(2):
            while service.momentaries:
                await asyncio.sleep(.01)

    client.portal.call(wait_for_release)
    assert not snapshot(client)['queue']['paused']
    assert call(client, 'run_tile', **activate)['released']
    assert not snapshot(client)['queue']['paused']


def test_launchpad_momentary_serializes_press_and_release_while_a_step_is_running(client, monkeypatch):
    tile = {**button({'action': 'queue_pause', 'value': True}), 'behavior': 'momentary',
            'alternate_steps': [{'action': 'queue_pause', 'value': False}]}
    call(client, 'save_board', revision=0, tiles=[tile])
    service = client.app.state.launchpad
    perform = service._perform

    async def concurrent_gestures():
        started, finish = asyncio.Event(), asyncio.Event()
        phases = []

        async def step(action):
            if action.value:
                started.set()
                await finish.wait()
            phases.append(action.value)
            return await perform(action)

        monkeypatch.setattr(service, '_perform', step)
        data = {'tile_id': tile['id'], 'activation_id': 'quick-release'}
        press = asyncio.create_task(service.command('run_tile', data))
        await started.wait()
        release = asyncio.create_task(service.command('run_tile', {**data, 'gesture': 'release'}))
        await asyncio.sleep(0)
        assert not release.done()
        finish.set()
        results = await asyncio.gather(press, release)
        assert results[-1]['released']
        assert phases == [True, False]

    client.portal.call(concurrent_gestures)
    assert not snapshot(client)['queue']['paused']


def test_launchpad_validates_all_behavior_branches(client):
    tile = button({'action': 'queue_pause', 'value': True})
    with pytest.raises(ValueError, match='both parts'):
        call(client, 'save_board', revision=0, tiles=[{**tile, 'behavior': 'momentary'}])
    with pytest.raises(ValueError, match='30 seconds'):
        call(client, 'save_board', revision=0, tiles=[{**tile, 'behavior': 'hold',
             'alternate_steps': [{'action': 'wait', 'seconds': 15}] * 3}])
    with pytest.raises(ValueError, match='different name'):
        call(client, 'save_board', revision=0, tiles=[{**tile, 'behavior': 'toggle',
             'primary_option_label': 'Pause', 'toggle_options': [{'label': 'PAUSE', 'steps': tile['steps']}]}])


def test_prompted_poll_keeps_provider_settings_and_requires_new_form_answers(client, monkeypatch):
    calls = []

    async def start_poll(op, payload):
        calls.append((op, payload))
        return {'message': 'Poll started.'}

    service = client.app.state.launchpad
    monkeypatch.setattr(service.twitch, 'execute', start_poll)
    settings = {'target': 'twitch', 'platform': 'twitch', 'duration': 120}
    step = {'action': 'chatbot_poll_prompt', 'settings': settings}
    tile = {**button(step), 'behavior': 'prompt'}
    with pytest.raises(ValueError, match='Ask for input'):
        call(client, 'save_board', revision=0, tiles=[button(step)])
    with pytest.raises(ValueError, match='one Create a poll'):
        call(client, 'save_board', revision=0, tiles=[{**tile, 'steps': [step, step]}])
    call(client, 'save_board', revision=0, tiles=[tile])
    state = snapshot(client)
    assert state['input_buttons'] is True and state['board']['tiles'] == [tile | {'sticky': False}]
    headers = {'X-Mymio-Launchpad': '1'}
    response = client.post('/api/launchpad/deck/gesture', headers=headers, json={'tile_id': tile['id']})
    assert response.status_code == 422 and 'enter a poll question' in response.json()['detail']
    for choices, error in [(['Yes'], 'at least 2'), (['Yes', 'yes'], 'different name'),
                           (['Yes', 'B' * 26], 'up to 25 characters')]:
        with pytest.raises(ValueError, match=error):
            call(client, 'run_tile', tile_id=tile['id'], prompt={'title': 'Ready?', 'choices': choices})
    with pytest.raises(ValueError, match='extra|Extra'):
        call(client, 'run_tile', tile_id=tile['id'], prompt={'title': 'Ready?', 'choices': ['Yes', 'No'], 'duration': 15})
    assert not calls

    prompt = {'title': '  Gramy dalej?  ', 'choices': [' Tak ', 'Nie', 'Jeszcze chwila']}
    assert call(client, 'run_tile', tile_id=tile['id'], prompt=prompt)['message'] == 'Poll started.'
    assert calls == [('twitch_create_poll', {'title': 'Gramy dalej?', 'choices': ['Tak', 'Nie', 'Jeszcze chwila'], 'duration': 120})]
    assert snapshot(client)['board']['tiles'] == state['board']['tiles']
    call(client, 'save_board', revision=1, tiles=[button({'action': 'queue_pause', 'value': True})])
    with pytest.raises(HTTPException, match='changed while the poll was open'):
        call(client, 'run_tile', tile_id=tile['id'], prompt=prompt)
    assert not snapshot(client)['queue']['paused']


def test_launchpad_larynx_cycle_and_filter_picker_use_obs(client, monkeypatch):
    obs = client.app.state.obs
    requests = []

    async def filters(source):
        requests.append(source)
        return {'filters': ['Voice effect']}

    async def perform(action, **params):
        requests.append((action, params))
        return 'Larynx-FX effect changed.'

    monkeypatch.setattr(obs, 'larynx_filters', filters)
    monkeypatch.setattr(obs, 'perform', perform)
    assert snapshot(client)['larynx_fx_controls'] is True
    assert call(client, 'obs_larynx_filters', source='Mic') == {'filters': ['Voice effect']}
    cycle = {'action': 'obs_larynx_cycle', 'source': 'Mic', 'filter_name': 'Voice effect',
             'presets': [11, 2, 40], 'direction': 'previous'}
    call(client, 'save_board', revision=0, tiles=[button(cycle)])
    assert call(client, 'run_tile', tile_id='my-macro')['message'] == 'Larynx-FX effect changed.'
    assert requests == ['Mic', ('obs_larynx_cycle', {'source': 'Mic', 'filter_name': 'Voice effect',
                                                   'presets': [11, 2, 40], 'direction': 'previous'})]
    for invalid in ([0], [4, 4], [0, 41], [False, 5]):
        with pytest.raises(ValueError, match='effect|preset'):
            call(client, 'save_board', revision=1, tiles=[button({**cycle, 'presets': invalid})])


def test_launchpad_temporary_larynx_action_is_only_available_on_momentary_press(client):
    effect = {'action': 'obs_larynx_temporary', 'source': 'Mic', 'bypass': True}
    with pytest.raises(ValueError, match='under On press'):
        call(client, 'save_board', revision=0, tiles=[button(effect)])
    with pytest.raises(ValueError, match='under On press'):
        call(client, 'save_board', revision=0, tiles=[{**button({'action': 'queue_pause', 'value': True}),
             'behavior': 'momentary', 'alternate_steps': [effect]}])
    with pytest.raises(ValueError, match='one temporary'):
        call(client, 'save_board', revision=0, tiles=[{**button(effect, effect), 'behavior': 'momentary'}])
    result = call(client, 'save_board', revision=0, tiles=[{**button(effect), 'behavior': 'momentary'}])
    [saved] = result['board']['tiles']
    assert 'alternate_steps' not in saved and saved['steps'][0]['preset'] is None


def test_launchpad_push_to_mute_restores_on_momentary_release(client, monkeypatch):
    obs = client.app.state.obs
    handle = object()
    calls = []

    async def begin(**params):
        calls.append(params)
        return handle

    async def restore(hold):
        calls.append(hold)
        return 'Original microphone state restored.'

    monkeypatch.setattr(obs, 'begin_mute_hold', begin)
    monkeypatch.setattr(obs, 'restore_mute_hold', restore)
    action = {'action': 'obs_mute_temporary', 'source': 'My Mic', 'value': True}
    with pytest.raises(ValueError, match='under On press'):
        call(client, 'save_board', revision=0, tiles=[button(action)])
    tile = {**button(action), 'behavior': 'momentary'}
    call(client, 'save_board', revision=0, tiles=[tile])
    assert snapshot(client)['obs_mute_restore'] is True
    activation = {'tile_id': tile['id'], 'activation_id': 'push-to-mute-1'}
    call(client, 'run_tile', **activation)
    release = call(client, 'run_tile', **activation, gesture='release')
    assert release['released'] is True and release['message'] == 'Original microphone state restored.'
    assert calls == [{'source': 'My Mic', 'value': True}, handle]


@pytest.mark.parametrize('release', ['command', 'disconnect', 'failed-press', 'standalone'])
def test_launchpad_larynx_hold_restores_once_on_release(client, monkeypatch, release):
    obs = client.app.state.obs
    handle = object()
    actions = []

    async def begin(**params):
        actions.append(('begin', params))
        return handle

    async def restore(value):
        assert value is handle
        assert client.app.state.live_queue.settings.paused == (release != 'standalone')
        actions.append('restore')
        return 'Larynx-FX restored.'

    monkeypatch.setattr(obs, 'begin_larynx_hold', begin)
    monkeypatch.setattr(obs, 'restore_larynx_hold', restore)
    effect = {'action': 'obs_larynx_temporary', 'source': 'Mic', 'preset': 11, 'bypass': False}
    steps = [effect]
    if release != 'standalone':
        steps.append({'action': 'queue_pause', 'value': True})
    if release == 'failed-press':
        steps.append({'action': 'counter_adjust', 'counter_id': 'removed-counter', 'operation': 'add', 'amount': 1})
    tile = {**button(*steps), 'behavior': 'momentary'}
    if release != 'standalone':
        tile['alternate_steps'] = [{'action': 'queue_pause', 'value': False}]
    call(client, 'save_board', revision=0, tiles=[tile])

    with client.websocket_connect('/ws/launchpad', headers={'origin': 'http://127.0.0.1:8765'}) as ws:
        assert ws.receive_json()['type'] == 'state'

        def gesture(identifier, kind):
            ws.send_json({'type': 'command', 'id': identifier, 'op': 'run_tile',
                          'data': {'tile_id': tile['id'], 'activation_id': 'hold-fx', 'gesture': kind}})
            while (packet := ws.receive_json())['type'] != 'reply':
                pass
            assert packet['id'] == identifier
            return packet

        assert gesture('down', 'press')['ok'] == (release != 'failed-press')
        if release in ('command', 'standalone'):
            reply = gesture('up', 'release')
            assert reply['ok'] and reply['result']['released']
            messages = ['Larynx-FX restored.']
            if release == 'command':
                messages.append('Upcoming alerts resumed.')
            assert [step['message'] for step in reply['result']['steps']] == messages
            assert gesture('up-again', 'release')['result']['message'] == 'This button is already released.'

    async def wait_for_release():
        async with asyncio.timeout(2):
            while client.app.state.launchpad.momentaries:
                await asyncio.sleep(.01)

    client.portal.call(wait_for_release)
    assert not snapshot(client)['queue']['paused']
    assert actions == [('begin', {'source': 'Mic', 'filter_name': 'Larynx-FX (Voice Effects)',
                                  'preset': 11, 'bypass': False}), 'restore']


def test_streamelements_actions_send_only_the_validated_twitch_command(client, monkeypatch):
    messages = []

    async def execute(operation, data):
        messages.append((operation, data['message']))
        return {'message': 'Sent to Twitch.'}

    monkeypatch.setattr(client.app.state.launchpad.twitch, 'execute', execute)
    call(client, 'se_alert', verb='skip')
    call(client, 'se_command', verb='edit', name='!schedule', response='Every Friday')
    with pytest.raises(ValueError):
        call(client, 'se_alert', verb='skip\n!unrelated')
    assert messages == [('twitch_send_chat', '!alerts skip'),
                        ('twitch_send_chat', '!command edit !schedule Every Friday')]


def test_board_revisions_and_clear_value_survive_restart(client):
    board = call(client, 'save_board', revision=0, tiles=[
        button({'action': 'quick_voice', 'profile_id': None},
               {'action': 'quick_persona', 'persona_id': None}),
    ])['board']
    assert board == snapshot(client)['board']
    assert board['tiles'][0]['steps'][0]['profile_id'] is None
    with pytest.raises(HTTPException, match='board changed'):
        call(client, 'save_board', revision=0, tiles=[])
    duplicate = {**deepcopy(board['tiles'][0]), 'id': 'second', 'shortcut': 'M'}
    with pytest.raises(ValueError, match='keyboard shortcut'):
        call(client, 'save_board', revision=1, tiles=[*board['tiles'], duplicate])
    with pytest.raises(ValueError, match='wait for up to'):
        call(client, 'save_board', revision=1, tiles=[button(
            *[{'action': 'wait', 'seconds': 15}] * 3,
        )])
    assert call(client, 'run_tile', tile_id='my-macro')['message'] == '2 steps completed.'
    data_dir = client.app.state.store.root
    with TestClient(create_app(data_dir)) as restarted:
        assert snapshot(restarted)['board'] == board


def test_legacy_board_migrates_all_tiles_without_rewriting_on_read(client):
    store = client.app.state.store
    tiles = [{**button({'action': 'queue_pause', 'value': True}), 'id': f'old-{i}',
              'shortcut': '7' if i == 47 else None} for i in range(48)]
    legacy = {'revision': 7, 'tiles': tiles}
    store.data['launchpad_board'] = deepcopy(legacy)
    store.save()
    state = snapshot(client)
    boards = state['boards']
    assert state['board'] == boards[0]
    assert [(b['id'], b['name']) for b in boards] == [
        ('main', 'Main'), *[(f'main-{i}', f'Main {i}') for i in range(2, 7)]]
    assert all(len(b['tiles']) == 8 and b['revision'] == 7 for b in boards)
    assert [tile for b in boards for tile in b['tiles']] == [{**tile, 'sticky': False} for tile in tiles]
    assert 'launchpad_boards' not in store.data
    assert store.data['launchpad_board'] == legacy
    headers = {'X-Mymio-Launchpad': '1'}
    assert client.post('/api/launchpad/run/old-47', headers=headers).status_code == 200
    assert snapshot(client)['queue']['paused']

    renamed = call(client, 'rename_board', board_id='main-6', revision=7, name=' Final cues ')['board']
    assert renamed == {**boards[-1], 'revision': 8, 'name': 'Final cues'}
    assert 'launchpad_board' not in store.data
    with TestClient(create_app(store.root), client=('127.0.0.1', 50001)) as restarted:
        assert snapshot(restarted)['boards'] == [*boards[:-1], renamed]
        assert restarted.post('/api/launchpad/run/old-47', headers=headers).status_code == 200


def test_named_boards_isolate_revisions_shortcuts_and_enforce_limits(client):
    main = snapshot(client)['board']
    assert main['name'] == 'Main'
    assert main['id'] == 'main'
    secondary = call(client, 'create_board', name='Audio')['board']
    assert secondary == {'id': secondary['id'], 'name': 'Audio', 'revision': 0, 'tiles': []}
    with pytest.raises(HTTPException, match='already uses that name'):
        call(client, 'create_board', name=' AUDIO ')
    with pytest.raises(ValueError):
        call(client, 'create_board', name='   ')
    cue = button({'action': 'queue_pause', 'value': False})
    first = call(client, 'save_board', revision=0, tiles=[cue])['board']
    with pytest.raises(HTTPException, match='already used on another board'):
        call(client, 'save_board', board_id=secondary['id'], revision=0, tiles=[cue])
    own_cue = {**cue, 'id': 'audio-cue'}
    second = call(client, 'save_board', board_id=secondary['id'], revision=0, tiles=[own_cue])['board']
    assert snapshot(client)['boards'] == [first, second]
    with pytest.raises(HTTPException, match='board changed'):
        call(client, 'rename_board', board_id=second['id'], revision=0, name='Stale')
    with pytest.raises(HTTPException, match='board changed'):
        call(client, 'delete_board', board_id=second['id'], revision=0)
    with pytest.raises(HTTPException, match='already uses that name'):
        call(client, 'rename_board', board_id=second['id'], revision=1, name='Main')
    with pytest.raises(ValueError, match='at most 12'):
        call(client, 'save_board', board_id=second['id'], revision=1, tiles=[
            {**cue, 'id': f'button-{i}', 'shortcut': None} for i in range(MAX_TILES_PER_BOARD + 1)])
    assert call(client, 'delete_board', board_id=main['id'], revision=1)['board'] == second
    assert snapshot(client)['board'] == second
    with pytest.raises(HTTPException, match='was removed'):
        call(client, 'save_board', board_id=main['id'], revision=1, tiles=[])
    with pytest.raises(HTTPException, match='at least one board'):
        call(client, 'delete_board', board_id=second['id'], revision=1)
    for index in range(1, MAX_BOARDS):
        call(client, 'create_board', name=f'Board {index}')
    with pytest.raises(HTTPException, match='up to 24'):
        call(client, 'create_board', name='Extra')
    assert len(snapshot(client)['boards']) == MAX_BOARDS


def test_twelve_buttons_stay_on_the_same_named_board_after_restart(client):
    board = call(client, 'create_board', name='Tablet cues')['board']
    cue = button({'action': 'queue_pause', 'value': True})
    tiles = [{**cue, 'id': f'tablet-{i}', 'shortcut': None} for i in range(12)]
    saved = call(client, 'save_board', board_id=board['id'], revision=0, tiles=tiles)['board']
    with TestClient(create_app(client.app.state.store.root), client=('127.0.0.1', 50001)) as restarted:
        boards = snapshot(restarted)['boards']
        assert len(boards) == 2 and boards[1] == saved
        assert boards[1]['tiles'] == [{**tile, 'sticky': False} for tile in tiles]
        assert restarted.post('/api/launchpad/run/tablet-11', headers={'X-Mymio-Launchpad': '1'}).is_success


def test_sticky_button_has_one_owner_and_survives_owner_deletion(client):
    cue = button({'action': 'queue_pause', 'value': True})
    sticky = {**cue, 'id': 'global-pause', 'sticky': True}
    private = {**cue, 'id': 'private', 'shortcut': None}
    owner = call(client, 'save_board', revision=0, tiles=[private, sticky])['board']
    target = call(client, 'create_board', name='Aftershow')['board']
    assert target['tiles'] == []
    before = snapshot(client)['boards']
    assert before == [owner, target]
    with TestClient(create_app(client.app.state.store.root), client=('127.0.0.1', 50001)) as restarted:
        assert snapshot(restarted)['boards'] == before
        returned = call(restarted, 'delete_board', board_id=owner['id'], revision=owner['revision'])['board']
        assert returned == {**target, 'revision': target['revision'] + 1, 'tiles': [sticky]}
        assert snapshot(restarted)['boards'] == [returned]
        headers = {'X-Mymio-Launchpad': '1'}
        assert restarted.post('/api/launchpad/run/global-pause', headers=headers).is_success
        assert restarted.post('/api/launchpad/run/private', headers=headers).status_code == 404
        with pytest.raises(HTTPException, match='board changed'):
            call(restarted, 'save_board', board_id=target['id'], revision=target['revision'], tiles=[])


def test_sticky_capacity_and_shortcuts_are_checked_on_every_board(client):
    cue = button({'action': 'queue_pause', 'value': False})
    pinned = {**cue, 'id': 'pinned', 'shortcut': 'p', 'sticky': True}
    secondary = call(client, 'create_board', name='Cues')['board']
    full = [{**cue, 'id': f'local-{i}', 'shortcut': 'P' if i == 0 else None} for i in range(12)]
    call(client, 'save_board', board_id=secondary['id'], revision=0, tiles=full)
    with pytest.raises(HTTPException, match='Cues.*exceed 12'):
        call(client, 'save_board', revision=0, tiles=[pinned])
    call(client, 'save_board', board_id=secondary['id'], revision=1, tiles=full[:11])
    with pytest.raises(HTTPException, match='keyboard shortcut.*p.*Cues'):
        call(client, 'save_board', revision=0, tiles=[pinned])
    call(client, 'save_board', board_id=secondary['id'], revision=2, tiles=full[1:])
    call(client, 'save_board', revision=0, tiles=[pinned])
    with pytest.raises(HTTPException, match='Cues.*exceed 12'):
        call(client, 'save_board', board_id=secondary['id'], revision=3, tiles=full)
    call(client, 'save_board', revision=1, tiles=[{**pinned, 'sticky': False}])
    call(client, 'save_board', board_id=secondary['id'], revision=3, tiles=full)
    assert snapshot(client)['board']['tiles'][0]['sticky'] is False


def test_sticky_limit_counts_owners_across_boards(client):
    cue = {**button({'action': 'queue_pause', 'value': True}), 'sticky': True, 'shortcut': None}
    call(client, 'save_board', revision=0, tiles=[{**cue, 'id': f'pinned-{i}'} for i in range(8)])
    secondary = call(client, 'create_board', name='Intro')['board']
    with pytest.raises(HTTPException, match='8 sticky buttons'):
        call(client, 'save_board', board_id=secondary['id'], revision=0, tiles=[cue])
    assert snapshot(client)['boards'][1] == secondary


def test_board_storage_failure_preserves_legacy_and_named_state(client, monkeypatch):
    store = client.app.state.store
    store.data['launchpad_board'] = {'revision': 4, 'tiles': []}
    legacy = snapshot(client)['boards']
    assert legacy == [{'id': 'main', 'name': 'Main', 'revision': 4, 'tiles': []}]

    def storage_failure():
        raise OSError('Storage is full')

    with monkeypatch.context() as patch:
        patch.setattr(store, 'save', storage_failure)
        with pytest.raises(HTTPException, match='could not be saved'):
            call(client, 'create_board', name='Talk')
    assert 'launchpad_boards' not in store.data
    assert store.data['launchpad_board'] == {'revision': 4, 'tiles': []}
    second = call(client, 'create_board', name='Talk')['board']
    with monkeypatch.context() as patch:
        patch.setattr(store, 'save', storage_failure)
        with pytest.raises(HTTPException, match='could not be saved'):
            call(client, 'delete_board', board_id=second['id'], revision=0)
    assert snapshot(client)['boards'] == [*legacy, second]


def test_manual_alert_uses_real_queue_review_and_stays_out_of_totals(client):
    assert client.put('/api/live/queue/settings', json={'paused': True, 'review_mode': 'manual'}).status_code == 200
    response = call(client, 'trigger_alert', text='Dziękuję za stream!', amount=2.5, currency='PLN')
    alert_id = response['alert']['id']
    assert response['alert']['is_test']

    async def held():
        async with asyncio.timeout(5):
            while True:
                pad = await client.app.state.launchpad.snapshot()
                if pad['queue']['items'][0]['status'] == 'held':
                    return pad
                await asyncio.sleep(.02)

    current = client.portal.call(held)
    assert current['queue']['items'][0]['id'] == alert_id
    assert current['dashboard']['totals'] == []
    assert call(client, 'review_alert', alert_id=alert_id, decision='approve')['alert']['status'] == 'queued'
    assert call(client, 'review_alert', alert_id=alert_id, decision='approve')['alert']['status'] == 'queued'
    assert snapshot(client)['queue']['counts']['queued'] == 1


def test_button_reports_partial_failure_and_refuses_arbitrary_steps(client):
    call(client, 'save_board', revision=0, tiles=[
        button({'action': 'queue_pause', 'value': True}, {'action': 'obs_scene', 'scene': 'Game'},
               {'action': 'queue_pause', 'value': False}),
    ])
    with pytest.raises(HTTPException, match='Step 2 of 3 failed.*Earlier steps already ran'):
        call(client, 'run_tile', tile_id='my-macro')
    assert snapshot(client)['queue']['paused']
    with pytest.raises(ValueError):
        call(client, 'save_board', revision=1, tiles=[button({'action': 'shell', 'script': 'do anything'})])
    with pytest.raises(ValueError, match='not available'):
        call(client, 'wait', seconds=1)


def test_quick_controls_share_live_settings_without_clearing_voice_rules(client):
    store = client.app.state.store
    store.data['profiles'].append({'id': 'voice-1', 'name': 'My voice'})
    assert client.put('/api/live/settings', json={'banned_words': ['unsafe']}).status_code == 200
    call(client, 'quick_voice', profile_id='voice-1')
    live = client.get('/api/live/settings').json()
    assert live['default_profile_id'] == 'voice-1'
    assert live['banned_words'] == ['unsafe']

    answers = {row['id']: 'Sometimes I tell stories.' if i == 0 else '' for i, row in enumerate(QUESTIONS)}
    persona = client.post('/api/chat/personas', json={'name': 'Host', 'language': 'pl', 'answers': answers})
    assert persona.status_code == 201
    identifier = persona.json()['id']
    call(client, 'quick_persona', persona_id=identifier, enabled=True)
    assert snapshot(client)['quick']['persona_enabled']
    assert client.get('/api/chat/settings').json()['language'] == 'pl'
    call(client, 'quick_persona', persona_id=None, enabled=False, use_current=True)
    assert snapshot(client)['quick']['persona_id'] == identifier
    assert not snapshot(client)['quick']['persona_enabled']


def test_launchpad_persona_toggle_requires_and_keeps_current_persona(client):
    tile = button({'action': 'quick_persona', 'persona_id': None, 'use_current': True, 'enabled': 'toggle'})
    call(client, 'save_board', revision=0, tiles=[tile])
    with pytest.raises(HTTPException, match='Choose a saved persona'):
        call(client, 'run_tile', tile_id=tile['id'])
    with pytest.raises(ValueError, match='current persona'):
        call(client, 'quick_persona', persona_id='specific-persona', enabled='toggle')

    response = client.post('/api/chat/personas', json={'name': 'Host', 'language': 'en',
                                                       'answers': {row['id']: 'A stream regular.' for row in QUESTIONS}})
    assert response.status_code == 201
    persona = response.json()
    call(client, 'quick_persona', persona_id=persona['id'], enabled=True)
    assert call(client, 'run_tile', tile_id=tile['id'])['message'] == 'Persona replies paused.'
    assert snapshot(client)['quick']['persona_enabled'] is False
    assert call(client, 'run_tile', tile_id=tile['id'])['message'] == 'Persona replies enabled.'
    state = snapshot(client)['quick']
    assert state['persona_enabled'] is True
    assert state['persona_id'] == persona['id']


def test_loopback_hardware_button_and_live_socket_share_board(client):
    headers = {'origin': 'http://127.0.0.1:8765'}
    with client.websocket_connect('/ws/launchpad', headers=headers) as ws:
        state = ws.receive_json()
        assert state['type'] == 'state'
        assert any(tile['id'] == 'pause' for tile in state['state']['board']['tiles'])
        assert client.post('/api/launchpad/run/pause').status_code == 403
        response = client.post('/api/launchpad/run/pause', headers={'X-Mymio-Launchpad': '1'})
        assert response.status_code == 200
        assert ws.receive_json()['state']['queue']['paused']
        ws.send_json({'type': 'command', 'id': 'create', 'op': 'create_board', 'data': {'name': 'Live cues'}})
        # The command receipt and the shared state feed can arrive in either order.
        packets = [ws.receive_json(), ws.receive_json()]
        reply = next(packet for packet in packets if packet['type'] == 'reply')
        updated = next(packet for packet in packets if packet['type'] == 'state')['state']
        assert reply['ok'] and reply['result']['board'] == updated['boards'][1]
        assert updated['board'] == updated['boards'][0]
        assert updated['boards'][1]['name'] == 'Live cues'
        ws.close()

        async def wait_for_disconnect():
            async with asyncio.timeout(2):
                while client.app.state.launchpad_connection.sockets.subscribers:
                    await asyncio.sleep(.01)

        client.portal.call(wait_for_disconnect)

import asyncio
from copy import deepcopy
import json
import wave

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart import chat, donation_analysis, processing_presets as presets, speech_expression
from mymio_heart.schemas import LiveAppearance
from omni_fixtures import install_omni_checkpoint


@pytest.fixture
def client(tmp_path, monkeypatch):
    from mymio_heart import engine
    monkeypatch.setattr(engine, 'engine_available', lambda: True)
    with TestClient(create_app(tmp_path)) as value:
        yield value


def package(client):
    value = client.get('/api/processing-presets').json()['current']
    value['review']['mode'] = 'off'
    value['speech']['mode'] = 'natural'
    value['analysis']['enabled'] = False
    return value


def saved_voice(store, **settings):
    checkpoint = install_omni_checkpoint(store, 'fixture-base')
    path = store.root / 'everyday.wav'
    with wave.open(str(path), 'wb') as recording:
        recording.setparams((1, 2, 24000, 0, 'NONE', ''))
        recording.writeframes(b'\0\0' * 24000)
    store.data['references'] = [{'id':'everyday', 'name':'Everyday take', 'path':str(path), 'transcript':'Hello.'}]
    store.data['profiles'] = [{'id':'voice', 'name':'Fixture', 'reference_id':'everyday',
                               'checkpoint_id':checkpoint['id'], 'speed':1, **settings}]


def create(client, value=None, name='My cleanup'):
    response = client.post('/api/processing-presets', json={'name': name, 'settings': value or package(client)})
    assert response.status_code == 201, response.text
    return next(row for row in response.json()['presets'] if not row['builtin'] and row['name'] == name)


def test_listing_presets_is_read_only_and_does_not_initialize_persona_or_models(client):
    store = client.app.state.store
    before = store.path.read_bytes()
    response = client.get('/api/processing-presets')
    assert response.status_code == 200
    assert len(response.json()['presets']) == 4
    assert response.json()['active'] is None
    assert store.path.read_bytes() == before
    assert client.app.state.engine.model is None
    assert 'processing_presets' not in store.data


@pytest.mark.parametrize('extra', ['chat', 'actions', 'text', 'user', 'amount', 'credentials'])
def test_persona_and_test_data_cannot_be_stored_in_processing_settings(client, extra):
    value = package(client)
    value[extra] = 'PRIVATE'
    response = client.post('/api/processing-presets', json={'name': 'Invalid', 'settings': value})
    assert response.status_code == 422
    assert 'processing_presets' not in client.app.state.store.data


def test_custom_create_update_delete_and_builtin_readonly(client):
    row = create(client)
    response = client.put('/api/processing-presets/' + row['id'], json={'name': 'Renamed', 'description': 'Useful options', 'settings': row['settings']})
    assert response.status_code == 200
    assert next(item for item in response.json()['presets'] if item['id'] == row['id'])['name'] == 'Renamed'
    assert client.put('/api/processing-presets/original-reading', json={'name': 'No', 'settings': row['settings']}).status_code == 403
    assert client.delete('/api/processing-presets/original-reading').status_code == 403
    assert client.delete('/api/processing-presets/' + row['id']).status_code == 200
    assert all(item['builtin'] for item in client.get('/api/processing-presets').json()['presets'])


def test_save_does_not_apply_or_touch_persona_and_duplicate_names_are_clear(client):
    store = client.app.state.store
    before = deepcopy(store.data)
    create(client)
    assert all(store.data.get(key) == value for key, value in before.items())
    assert client.post('/api/processing-presets', json={'name': 'my CLEANUP', 'settings': package(client)}).status_code == 409
    assert not client.get('/api/processing-presets').json()['active']


def test_apply_updates_only_processing_and_future_policy_and_marks_changes(client):
    store = client.app.state.store
    store.data['chat_settings'] = {'enabled': True, 'language': 'pl', 'persona_id': 'PERSONA_PRIVATE'}
    store.data['chat_actions'] = {'unchanged': 'ACTION_PRIVATE'}
    store.data['live_queue_settings'].update(paused=True, cooldown_seconds=7, max_pending=42)
    value = package(client)
    value['analysis'].update(enabled=True, symbol_mode='skip', emoji_mode='speak')
    value['speech'].update(speed=1.2, quality='fast')
    value['display_seconds'] = 11
    value['appearance']['accent'] = '#123456'
    persona, actions = deepcopy(store.data['chat_settings']), deepcopy(store.data['chat_actions'])
    row = create(client, value)
    response = client.post('/api/processing-presets/' + row['id'] + '/apply')
    assert response.status_code == 200, response.text
    assert response.json()['active'] == {'id': row['id'], 'name': row['name'], 'modified': False}
    assert store.data['chat_settings'] == persona and store.data['chat_actions'] == actions
    assert store.data['live_queue_settings']['paused'] is True
    assert store.data['live_queue_settings']['cooldown_seconds'] == 7 and store.data['live_queue_settings']['max_pending'] == 42
    assert store.data['live_appearance']['accent'] == '#123456'
    assert store.data['donation_analysis_settings']['symbol_mode'] == 'skip'
    store.data['donation_analysis_settings']['symbol_mode'] = 'speak'
    assert client.get('/api/processing-presets').json()['active']['modified'] is True


def test_updating_an_applied_definition_marks_modified_and_rename_uses_current_name(client):
    row = create(client)
    assert client.post('/api/processing-presets/' + row['id'] + '/apply').status_code == 200
    value = row['settings']
    value['display_seconds'] = 12
    response = client.put('/api/processing-presets/' + row['id'], json={'name': 'New name', 'settings': value})
    assert response.json()['active'] == {'id': row['id'], 'name': 'New name', 'modified': True}
    previous = presets.current_settings(client.app.state.store)
    deleted = client.delete('/api/processing-presets/' + row['id'])
    assert deleted.json()['active'] is None and deleted.json()['current'] == previous


def test_missing_required_model_blocks_apply_atomically_but_can_be_saved(client, monkeypatch):
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'fixture'))
    value = package(client)
    value['analysis'].update(enabled=True, repair_diacritics=True, model_id='missing-model')
    row = create(client, value)
    assert row['issues']
    before = deepcopy(client.app.state.store.data)
    response = client.post('/api/processing-presets/' + row['id'] + '/apply')
    assert response.status_code == 409
    assert client.app.state.store.data == before


def test_unused_ai_model_does_not_block_natural_deterministic_reading(client, monkeypatch):
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (False, None))
    row = create(client)
    assert row['issues'] == []
    assert client.post('/api/processing-presets/' + row['id'] + '/apply').status_code == 200


@pytest.mark.parametrize('pattern', ['[', 'x' * 251])
def test_invalid_filter_is_editable_as_draft_but_cannot_break_live_admission(client, pattern):
    value = package(client)
    value['filters']['patterns'] = [pattern]
    row = create(client, value)
    assert any(issue['code'] == 'invalid_filter' for issue in row['issues'])
    before = deepcopy(client.app.state.store.data)
    response = client.post('/api/processing-presets/' + row['id'] + '/apply')
    assert response.status_code == 409
    assert client.app.state.store.data == before


def test_preset_save_failure_rolls_back_library_and_live_apply(client, monkeypatch):
    row = create(client)
    store = client.app.state.store
    before = deepcopy(store.data)
    def fail():
        raise OSError('Disk unavailable')
    monkeypatch.setattr(store, 'save', fail)
    assert client.post('/api/processing-presets/' + row['id'] + '/apply').status_code == 503
    assert store.data == before
    assert client.post('/api/processing-presets', json={'name': 'Other', 'settings': row['settings']}).status_code == 503
    assert store.data == before


def test_null_voice_preserves_current_default_even_without_routing(client):
    store = client.app.state.store
    saved_voice(store)
    store.data['live_settings']['default_profile_id'] = 'voice'
    value = package(client)
    value['profile_id'] = None
    value['filters']['default_profile_id'] = None
    value['routing'] = False
    row = create(client, value)
    response = client.post('/api/processing-presets/' + row['id'] + '/apply')
    assert response.status_code == 200 and response.json()['active']['modified'] is False
    assert store.data['live_settings']['default_profile_id'] == 'voice'
    store.data['live_queue_settings'].update(paused=True)
    tip = client.post('/api/donations', json={'user': 'Viewer', 'text': 'Hello'}).json()
    assert tip['profile_id'] == 'voice'


def test_apply_backfills_pending_policy_without_touching_history_money_or_status(client):
    store = client.app.state.store
    store.data['live_queue_settings'].update(paused=True, review_mode='manual')
    old = client.post('/api/donations', json={'user': 'Viewer', 'text': 'Keep me', 'amount': 5}).json()
    history = deepcopy(store.data['donations'])
    value = package(client)
    value['analysis'].update(enabled=True, symbol_mode='skip')
    row = create(client, value)
    assert client.post('/api/processing-presets/' + row['id'] + '/apply').status_code == 200
    item = client.app.state.live_queue.find(old['id'])
    assert item['status'] == old['status'] and item['amount'] == old['amount'] and item['text'] == old['text']
    assert item['_processing_settings']['analysis']['enabled'] is False
    assert item['_processing_settings']['review']['mode'] == 'manual'
    assert store.data['donations'] == history
    assert 'appearance' not in item['_processing_settings']
    assert 'rules' not in item['_processing_settings']['filters']
    fresh = client.post('/api/donations', json={'user': 'Viewer', 'text': 'New message'}).json()
    assert client.app.state.live_queue.find(fresh['id'])['_processing_settings']['analysis']['symbol_mode'] == 'skip'


def test_applying_during_classifier_wait_keeps_old_review_policy(client):
    app = client.app
    store = app.state.store
    store.data['live_queue_settings'].update(paused=True, review_mode='llm')
    entered, release = client.portal.call(asyncio.Event), client.portal.call(asyncio.Event)
    async def classify(*args):
        entered.set()
        await release.wait()
        return {'available': False, 'decision': 'hold', 'reason': 'Old review needs approval.'}
    app.state.live_queue.classifier = classify
    old = client.post('/api/donations', json={'user': 'Viewer', 'text': 'Pending review'}).json()
    client.portal.call(entered.wait)
    row = create(client)
    assert client.post('/api/processing-presets/' + row['id'] + '/apply').status_code == 200
    client.portal.call(release.set)
    async def settled():
        async with asyncio.timeout(3):
            while app.state.live_queue.find(old['id'])['status'] == 'reviewing':
                await asyncio.sleep(.01)
    client.portal.call(settled)
    assert app.state.live_queue.find(old['id'])['status'] == 'held'


def test_auto_expression_availability_uses_the_actual_resolver(client, monkeypatch):
    value = package(client)
    value['speech']['mode'] = 'automatic'
    value['expression']['enabled'] = True
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'fixture'))
    monkeypatch.setattr(speech_expression, '_model', lambda *args: {'id': 'validated-auto'})
    monkeypatch.setattr(presets, '_ready_model', lambda store, identifier, language: {'id': identifier} if identifier == 'validated-auto' else None)
    row = create(client, value)
    assert row['issues'] == []


def test_polish_builtin_keeps_automatic_selection_but_custom_model_stays_exact(client, monkeypatch):
    store = client.app.state.store
    store.data['donation_analysis_settings'] = {**donation_analysis.AnalysisSettings().model_dump(), 'model_id': 'qwen3-small'}
    monkeypatch.setattr(chat, '_ready', lambda _, entry: entry['id'] == 'bielik-1.5b-v3-q4')
    rows = client.get('/api/processing-presets').json()['presets']
    polish = next(row for row in rows if row['id'] == 'polish-cleanup')['settings']
    assert polish['analysis']['model_id'] == 'auto'
    assert donation_analysis._selected_model(store, polish['analysis'], polish['language'])['id'] == 'bielik-1.5b-v3-q4'
    row = create(client)
    assert row['settings']['analysis']['model_id'] == 'qwen3-small'


def test_saved_speech_controls_reach_the_live_synthesis_request(client):
    store, queue = client.app.state.store, client.app.state.live_queue
    saved_voice(store, generation={'num_step':64, 'seed':42})
    store.data['live_settings']['default_profile_id'] = 'voice'
    value = package(client)
    value.update(language='pl')
    value['analysis'].update(enabled=True, symbol_mode='skip')
    value['speech'].update(speed=1.4, quality='fast', generation={'seed': 123, 'num_step': 64})
    row = create(client, value)
    assert client.post('/api/processing-presets/' + row['id'] + '/apply').status_code == 200
    calls = []
    async def speak(payload):
        calls.append(payload.model_dump(exclude_none=True))
        return {'audio_url': '/api/audio/test.wav', 'duration': .1, 'sample_rate': 24000}
    queue.speak = speak
    queue.sleep = lambda seconds: asyncio.sleep(0)
    response = client.post('/api/donations', json={'user': 'Viewer', 'text': 'Hello # friend'})
    assert response.status_code == 202
    async def finished():
        async with asyncio.timeout(3):
            while not calls:
                await asyncio.sleep(.01)
    client.portal.call(finished)
    assert calls[0]['speed'] == 1.4
    assert calls[0]['generation']['num_step'] == 16 and calls[0]['generation']['seed'] == 123
    assert calls[0]['generation']['language_id'] == 'pl'
    assert '#' not in calls[0]['text']


def test_queue_preferences_apply_only_to_future_admission_and_keep_pause_and_old_timing(client):
    store = client.app.state.store
    store.data['live_queue_settings'].update(paused=True, review_mode='manual', cooldown_seconds=7, max_pending=100)
    old = client.post('/api/donations', json={'user': 'Viewer', 'text': 'Waiting for review'}).json()
    history = deepcopy(store.data['donations'])
    value = package(client)
    value['queue'] = {'cooldown_seconds': 3.5, 'max_pending': 2}
    row = create(client, value)
    response = client.post('/api/processing-presets/' + row['id'] + '/apply')
    assert response.status_code == 200 and response.json()['active']['modified'] is False
    assert store.data['live_queue_settings']['paused'] is True
    assert store.data['live_queue_settings']['cooldown_seconds'] == 3.5
    assert store.data['live_queue_settings']['max_pending'] == 2
    assert client.app.state.live_queue.find(old['id'])['cooldown_seconds'] == 7
    assert client.app.state.live_queue.find(old['id'])['status'] == 'held'
    assert store.data['donations'] == history
    fresh = client.post('/api/donations', json={'user': 'Viewer', 'text': 'New alert'}).json()
    assert fresh['status'] == 'queued' and fresh['cooldown_seconds'] == 3.5
    full = client.post('/api/donations', json={'user': 'Viewer', 'text': 'Queue is full'}).json()
    assert full['status'] == 'rejected'
    assert client.app.state.live_queue.find(old['id'])['status'] == 'held'


def test_legacy_missing_or_null_queue_options_keep_existing_values_and_expand_read_only(client):
    store = client.app.state.store
    store.data['live_queue_settings'].update(paused=True, cooldown_seconds=9, max_pending=42)
    value = package(client)
    value.pop('queue')
    row = create(client, value)
    # Simulate a definition saved before this schema was added.
    store.data[presets.KEY][0]['settings'].pop('queue')
    store.save()
    before = store.path.read_bytes()
    listed = client.get('/api/processing-presets').json()
    assert store.path.read_bytes() == before
    expanded = next(item for item in listed['presets'] if item['id'] == row['id'])
    assert expanded['settings']['queue'] == {'cooldown_seconds': None, 'max_pending': None}
    response = client.post('/api/processing-presets/' + row['id'] + '/apply')
    assert response.status_code == 200 and response.json()['active']['modified'] is False
    assert response.json()['current']['queue'] == {'cooldown_seconds': 9, 'max_pending': 42}
    store.data['live_queue_settings']['cooldown_seconds'] = 10
    assert client.get('/api/processing-presets').json()['active']['modified'] is True


@pytest.mark.parametrize('queue', [
    {'cooldown_seconds': -1}, {'cooldown_seconds': 61}, {'max_pending': 0},
    {'max_pending': 201}, {'max_pending': 1.5}, {'paused': False},
])
def test_invalid_or_operational_queue_options_cannot_be_saved(client, queue):
    value = package(client)
    value['queue'] = queue
    assert client.post('/api/processing-presets', json={'name': 'Invalid queue', 'settings': value}).status_code == 422


def test_all_nested_processing_options_survive_save_reload_and_live_apply(client, tmp_path, monkeypatch):
    store = client.app.state.store
    store.data['live_queue_settings']['paused'] = True
    saved_voice(store)
    store.data['alert_sounds'] = [{'id':'intro','name':'Intro','duration':1,'audio_url':'/api/live/sounds/intro/audio'}]
    value = package(client)
    value.update(language='pl', profile_id='voice', routing=False, mapped_appearance=False, display_seconds=14,
                 queue={'cooldown_seconds': 6, 'max_pending': 73})
    value['analysis'].update(enabled=True, language='sv', repair_diacritics=True, repair_spaces=True, express_reactions=True,
        model_id='repair-specialist', timeout_seconds=17, punctuation_mode='speak', symbol_mode='skip',
        emoji_mode='reaction', emoticon_mode='skip', seven_tv_mode='speak', seven_tv_pronunciations={'KEKW': 'śmiech'},
        replacements=[{'find': 'Mymio', 'replace': 'majmio'}])
    appearance = LiveAppearance(avatar='human', visualizer='circle', typography='comic', accent='#112233', width=900, height=600,
        position_x=23, position_y=65, background_color='#334455', background_opacity=.3, font_family='mono', motion='reduced',
        align='left', font_size=32, enter_animation='pop', exit_animation='slide', text_animation='typewriter', enter_ms=500, exit_ms=600,
        custom_assets=['data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZK1sAAAAASUVORK5CYII=']).model_dump()
    value['appearance'] = appearance
    value['filters'].update(filtering_enabled=True, banned_words=['spoiler'], patterns=['secret[0-9]+'], filter_mode='reject',
        special_char_mode='block_list', special_characters='#@', default_profile_id='voice',
        appearances=[{'id': 'box', 'name': 'My alternate box', 'appearance': appearance}], default_appearance_id='box', alert_sound_id='intro',
        rules=[{'min_amount': 20, 'command': '!voice', 'tier': 'vip', 'profile_id': 'voice', 'appearance_id': 'box',
                'sound_id':'intro', 'sound_mode':'custom', 'display_seconds':12, 'cooldown_seconds':4}])
    value['review'] = {'mode': 'llm', 'model_id': 'review-specialist'}
    value['expression'].update(enabled=True, model_selection='manual', model_id='emotion-specialist', donation_language='de', max_segments=19, timeout_seconds=16)
    value['speech'].update(mode='automatic', quality='profile', speed=1.25, generation=complete_generation())
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'fixture'))
    monkeypatch.setattr(presets, '_ready_model', lambda store, identifier, language: {'id': identifier} if identifier else None)
    monkeypatch.setattr(donation_analysis, '_selected_model', lambda store, settings, language: {'id': settings['model_id']})
    monkeypatch.setattr(speech_expression, '_model', lambda store, settings, language: {'id': settings['model_id']})
    row = create(client, value, 'Every processing option')
    assert row['settings'] == value
    # Reload through a new metadata owner, rather than only asserting a POST echo.
    from mymio_heart.storage import Store
    restarted = Store(tmp_path)
    loaded = next(item for item in presets.library(restarted)['presets'] if item['id'] == row['id'])
    assert loaded['settings'] == value
    response = client.post('/api/processing-presets/' + row['id'] + '/apply')
    assert response.status_code == 200, response.text
    assert response.json()['current'] == value
    assert response.json()['active']['modified'] is False
    assert store.data['live_queue_settings']['paused'] is True
    assert not store.data.get('chat_personas') and not store.data.get('chat_actions')


def complete_generation():
    return {'num_step': 48, 'seed': 345, 'denoise': False, 'guidance_scale': 1.7, 't_shift': .3,
        'position_temperature': 4.5, 'class_temperature': .3, 'layer_penalty_factor': 4.2,
        'preprocess_prompt': False, 'postprocess_output': False, 'pad_duration': .2, 'fade_duration': .25,
        'audio_chunk_duration': 12, 'audio_chunk_threshold': 24, 'duration': 2.5,
        'language_id': 'fr', 'instruct': 'warm conversation', 'normalize_text': True}


@pytest.mark.parametrize('quality,steps', [('profile', 48), ('fast', 16), ('balanced', 32)])
def test_every_native_generation_option_reaches_live_synthesis_with_documented_overrides(client, quality, steps):
    store, queue = client.app.state.store, client.app.state.live_queue
    saved_voice(store)
    store.data['live_settings']['default_profile_id'] = 'voice'
    value = package(client)
    value.update(language='pl')
    value['speech'].update(quality=quality, generation=complete_generation())
    value['queue'] = {'cooldown_seconds': 0, 'max_pending': 5}
    row = create(client, value)
    assert client.post('/api/processing-presets/' + row['id'] + '/apply').status_code == 200
    calls = []
    async def speak(payload):
        calls.append(payload.model_dump(exclude_none=True))
        return {'audio_url': '/api/audio/test.wav', 'duration': .1, 'sample_rate': 24000}
    queue.speak = speak
    queue.sleep = lambda seconds: asyncio.sleep(0)
    assert client.post('/api/donations', json={'user': 'Viewer', 'text': 'Cześć wszystkim'}).status_code == 202
    async def finished():
        async with asyncio.timeout(3):
            while not calls:
                await asyncio.sleep(.01)
    client.portal.call(finished)
    assert calls[0]['generation'] == {**complete_generation(), 'language_id': 'pl', 'num_step': steps}


def test_sandbox_config_includes_current_queue_defaults_without_pause_or_writes(client):
    store = client.app.state.store
    store.data['live_queue_settings'].update(paused=True, cooldown_seconds=4, max_pending=68)
    store.save()
    before = store.path.read_bytes()
    response = client.get('/api/sandbox/config')
    assert response.status_code == 200
    assert response.json()['defaults']['queue'] == {'cooldown_seconds': 4, 'max_pending': 68}
    assert store.path.read_bytes() == before


def test_preflight_checks_inherited_routed_voices_only_and_preserves_visual_only(client):
    store = client.app.state.store
    assert client.get('/api/live/voice-readiness').json()['profile_ids'] == []
    saved_voice(store)
    store.data['live_settings']['default_profile_id'] = 'voice'
    assert client.get('/api/live/voice-readiness').json()['issues'] == []
    store.data['references'][0]['path'] = str(store.root / 'deleted.wav')
    store.data['profiles'][0]['checkpoint_id'] = 'missing-model'
    value = package(client)
    # No explicit voice in the draft retains the currently selected Live voice.
    value['filters']['default_profile_id'] = None
    row = create(client, value)
    codes = {'unavailable_recording', 'missing_voice_model'}
    assert {issue['code'] for issue in row['issues']} == codes
    assert {issue['code'] for issue in client.get('/api/live/voice-readiness').json()['issues']} == codes
    assert client.post('/api/processing-presets/' + row['id'] + '/apply').status_code == 409
    store.data['live_settings']['default_profile_id'] = None
    value['filters']['rules'] = [{'profile_id':'voice','min_amount':10}]
    value['routing'] = False
    visual = create(client, value, 'Visual only')
    assert not visual['issues']
    assert client.post('/api/processing-presets/' + visual['id'] + '/apply').status_code == 200
    assert not client.get('/api/live/voice-readiness').json()['profile_ids']


def test_preflight_and_preset_reject_changed_weights_of_the_same_size(client):
    store = client.app.state.store
    saved_voice(store)
    store.data['live_settings']['default_profile_id'] = 'voice'
    assert client.get('/api/live/voice-readiness').json()['issues'] == []
    checkpoint = store.find('checkpoints', store.find('profiles', 'voice')['checkpoint_id'])
    from pathlib import Path
    path = Path(checkpoint['path']) / 'model.safetensors'
    original = path.read_bytes()
    path.write_bytes(bytes([original[0] ^ 1]) + original[1:])
    assert [row['code'] for row in client.get('/api/live/voice-readiness').json()['issues']] == ['missing_voice_model']
    preset = create(client)
    assert client.post('/api/processing-presets/' + preset['id'] + '/apply').status_code == 409


def test_live_checks_the_recording_selected_for_its_language(client):
    store = client.app.state.store
    saved_voice(store)
    original = store.data['references'][0]
    other = {**original, 'id': 'english', 'language_id': 'en', 'name': 'English take',
             'path': str(store.root / 'missing.wav')}
    original['language_id'] = 'pl'
    store.data['references'] = [original, other]
    store.data['profiles'][0].update(reference_id='english', samples=[
        {'reference_id': 'everyday', 'emotion': 'neutral', 'speech_type': 'normal'},
        {'reference_id': 'english', 'emotion': 'neutral', 'speech_type': 'normal'},
    ])
    store.data['live_settings']['default_profile_id'] = 'voice'
    store.data['speech_expression_settings'] = {'donation_language': 'pl'}
    assert client.get('/api/live/voice-readiness').json()['issues'] == []
    for mode in ('natural', 'automatic'):
        store.data['live_processing_settings'] = {'language': 'pl', 'speech': {'mode': mode}}
        assert client.get('/api/live/voice-readiness').json()['issues'] == []
    store.data['live_processing_settings'] = {'language': 'en', 'speech': {'mode': 'natural'}}
    assert [row['code'] for row in client.get('/api/live/voice-readiness').json()['issues']] == ['unavailable_recording']


def test_live_checks_omnivoice_runtime_separately_from_the_saved_model(client, monkeypatch):
    from mymio_heart import engine

    store = client.app.state.store
    saved_voice(store)
    store.data['live_settings']['default_profile_id'] = 'voice'
    monkeypatch.setattr(engine, 'engine_available', lambda: False)
    assert [row['code'] for row in client.get('/api/live/voice-readiness').json()['issues']] == ['missing_voice_runtime']


@pytest.mark.parametrize('quality,steps,guidance', [('profile',10,2.5), ('fast',16,2), ('balanced',32,2)])
def test_live_quality_changes_cpu10_as_a_unit_and_keeps_other_controls(client, quality, steps, guidance):
    from mymio_heart.live_queue import _prepare_speech
    store = client.app.state.store
    generation = {'experimental_preset':'cpu10', 'num_step':10, 'guidance_scale':2.5, 'seed':133, 'normalize_text':True}
    saved_voice(store, generation=generation)
    value = package(client)
    value['speech']['quality'] = quality
    row = create(client, value)
    assert client.post('/api/processing-presets/'+row['id']+'/apply').status_code == 200
    alert = presets.capture_alert(store, {'text':'Cześć!', 'profile_id':'voice', 'kind':'donation'})
    _, _, request = client.portal.call(_prepare_speech, presets.alert_store(store, alert), alert)
    native = request.generation
    assert (native.num_step,native.guidance_scale,native.seed,native.normalize_text) == (steps,guidance,133,True)
    assert native.experimental_preset == ('cpu10' if quality == 'profile' else None)
    assert store.find('profiles','voice')['generation'] == generation


@pytest.mark.parametrize('cleanup', [False, True])
def test_live_reply_speech_and_take_follow_persona_language_even_without_cleanup(client, cleanup):
    from mymio_heart.live_queue import _prepare_speech
    from mymio_heart.donation_flow import begin_analysis
    store = client.app.state.store
    saved_voice(store, generation={'language_id':'pl'})
    primary = store.data['references'][0]
    primary['language_id'] = 'pl'
    store.data['references'].append({**primary, 'id':'swedish', 'language_id':'sv'})
    store.data['profiles'][0]['samples'] = [{'reference_id':ref} for ref in ('everyday','swedish')]
    value = package(client)
    value['language'] = 'pl'
    value['analysis'].update(enabled=cleanup, repair_diacritics=False, repair_spaces=False)
    row = create(client, value)
    assert client.post('/api/processing-presets/'+row['id']+'/apply').status_code == 200
    item = presets.capture_alert(store, {'text':'Tack för hjälpen!', 'source':'assistant','kind':'reply','profile_id':'voice',
                                         '_review_context':{'language':'sv','model_id':None}})
    assert item['_processing_settings']['speech_language'] == 'sv'
    item = begin_analysis(store, item, item['text'])
    plan, _, request = client.portal.call(_prepare_speech, presets.alert_store(store,item), item)
    assert plan['language'] == request.generation.language_id == 'sv'
    assert request.reference_id == 'swedish'

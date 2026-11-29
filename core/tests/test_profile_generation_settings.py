"""Per-voice inference controls are metadata edits, never model operations."""
from copy import deepcopy

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart.schemas import GenerationOptions, SynthesisRequest, TimelineRequest
from pydantic import ValidationError


@pytest.fixture
def client(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as session:
        store = session.app.state.store
        original = {'id': 'first', 'name': 'Mój głos', 'reference_id': 'primary',
            'checkpoint_id': 'omnivoice', 'speed': 1.1,
            'generation': {'num_step': 48, 'seed': 123, 'language_id': 'pl'},
            'samples': [{'reference_id': 'happy', 'emotion': 'happy', 'speech_type': 'conversation'}],
            'import_completion': {'status': 'pending_review', 'provenance': 'kept'},
            'request_id': 'a' * 32, 'custom_metadata': {'preserve': ['all', 'fields']}}
        store.data['profiles'] = [deepcopy(original), {**deepcopy(original), 'id': 'second', 'name': 'Another voice'}]
        store.data['live_settings']['default_profile_id'] = 'first'
        store.save()

        def forbidden(*args, **kwargs):
            pytest.fail('Settings metadata edits must not synthesize, train, infer or download.')

        monkeypatch.setattr(session.app.state.engine, 'synthesize', forbidden)
        monkeypatch.setattr(session.app.state.engine, 'synthesize_segments', forbidden)
        monkeypatch.setattr('mymio_heart.chat._infer', forbidden)
        monkeypatch.setattr('mymio_heart.chat._download', forbidden)
        monkeypatch.setattr('mymio_heart.chat._download_model', forbidden)
        yield session


def path(identifier='first'):
    return '/api/profiles/' + identifier + '/generation'


def settings(value):
    return {key: value[key] for key in ('generation', 'speed')}


def test_get_returns_controls_without_default_persistence_or_model_work(client, monkeypatch):
    store = client.app.state.store
    before, persisted = deepcopy(store.data), store.path.read_bytes()
    with monkeypatch.context() as read_only:
        read_only.setattr(store, 'save', lambda: pytest.fail('Reading controls must not write metadata.'))
        response = client.get(path())
    assert response.status_code == 200, response.text
    value = response.json()
    assert value == {'profile_id': 'first', 'name': 'Mój głos', 'speed': 1.1,
                     'generation': GenerationOptions(num_step=48, seed=123, language_id='pl').model_dump()}
    assert store.data == before and store.path.read_bytes() == persisted


def test_patch_changes_only_selected_voice_controls_and_preserves_all_other_fields(client):
    store = client.app.state.store
    before = deepcopy(store.data)
    snapshot = client.get(path()).json()
    generation = {**snapshot['generation'], 'num_step': 64, 'guidance_scale': 2.5}
    response = client.patch(path(), json={'generation': generation, 'speed': 1.2,
                                          'expected_settings': settings(snapshot)})
    assert response.status_code == 200, response.text
    assert response.json() == {**snapshot, 'generation': generation, 'speed': 1.2}
    first, second = store.data['profiles']
    assert first == {**before['profiles'][0], 'generation': generation, 'speed': 1.2}
    assert second == before['profiles'][1]
    assert {key: value for key, value in store.data.items() if key != 'profiles'} == {
        key: value for key, value in before.items() if key != 'profiles'}
    assert client.get(path()).json() == response.json()
    assert 'Mój głos' in store.path.read_text('utf-8')


def test_partial_patch_keeps_omitted_controls_and_null_explicitly_restores_defaults(client):
    store = client.app.state.store
    original = deepcopy(store.find('profiles', 'first'))
    speed_only = client.patch(path(), json={'speed': .95})
    assert speed_only.status_code == 200
    assert store.find('profiles', 'first') == {**original, 'speed': .95}
    restored = client.patch(path(), json={'generation': None, 'expected_settings': settings(speed_only.json())})
    assert restored.status_code == 200 and restored.json()['generation'] is None
    assert store.find('profiles', 'first') == {**original, 'speed': .95, 'generation': None}
    explicit = client.patch(path(), json={'generation': {'seed': 99}})
    assert explicit.status_code == 200
    assert explicit.json()['generation']['seed'] == 99 and explicit.json()['generation']['num_step'] == 32
    assert explicit.json()['speed'] == .95


def test_noop_with_canonical_expected_controls_does_not_write_or_materialize_defaults(client, monkeypatch):
    store = client.app.state.store
    before, persisted = deepcopy(store.data), store.path.read_bytes()
    snapshot = client.get(path()).json()
    with monkeypatch.context() as read_only:
        read_only.setattr(store, 'save', lambda: pytest.fail('A settings no-op should not save.'))
        response = client.patch(path(), json={**settings(snapshot), 'expected_settings': settings(snapshot)})
    assert response.status_code == 200 and response.json() == snapshot
    assert store.data == before and store.path.read_bytes() == persisted


def test_changed_settings_conflict_preserves_draft_and_latest_saved_voice(client):
    snapshot = client.get(path()).json()
    assert client.patch(path(), json={'speed': .8}).status_code == 200
    store = client.app.state.store
    before, persisted = deepcopy(store.data), store.path.read_bytes()
    response = client.patch(path(), json={'generation': None, 'speed': 1.2,
                                          'expected_settings': settings(snapshot)})
    assert response.status_code == 409 and 'Reload' in response.json()['detail']
    assert store.data == before and store.path.read_bytes() == persisted


@pytest.mark.parametrize('failure', [OSError('Not enough disk space'), ValueError('A metadata serialization problem')])
def test_metadata_save_failure_rolls_back_in_memory_and_disk(client, monkeypatch, failure):
    store = client.app.state.store
    before, persisted = deepcopy(store.data), store.path.read_bytes()
    def disk_full():
        raise failure
    with monkeypatch.context() as unavailable:
        unavailable.setattr(store, 'save', disk_full)
        response = client.patch(path(), json={'speed': 1.3, 'generation': None})
    assert response.status_code == 503 and 'previous settings and recordings are kept' in response.json()['detail']
    assert store.data == before and store.path.read_bytes() == persisted
    assert client.patch(path(), json={'speed': 1.3, 'generation': None}).status_code == 200


def test_settings_guard_does_not_overwrite_a_concurrent_voice_rename_or_sample_edit(client):
    store = client.app.state.store
    snapshot = client.get(path()).json()
    current = store.find('profiles', 'first')
    current.update(name='A newer name', reference_id='new-primary', samples=[])
    store.save()
    before = deepcopy(current)
    response = client.patch(path(), json={'speed': 1.2, 'expected_settings': settings(snapshot)})
    assert response.status_code == 200 and response.json()['name'] == 'A newer name'
    assert store.find('profiles', 'first') == {**before, 'speed': 1.2}


@pytest.mark.parametrize('body', [
    {}, {'expected_settings': {'generation': None, 'speed': 1}},
    {'speed': None}, {'speed': True}, {'speed': '1.1'}, {'speed': .49}, {'speed': 2.01},
    {'speed': 'NaN'}, {'speed': 'Infinity'},
    {'generation': {'num_step': 0}}, {'generation': {'num_step': 129}},
    {'generation': {'audio_chunk_duration': 45, 'audio_chunk_threshold': 30}},
    {'generation': {'experimental_preset': 'cpu10', 'num_step': 32}},
    {'generation': {'gain': 2}}, {'generation': False},
    {'speed': 1.2, 'name': 'Unwanted rename'},
    {'speed': 1.2, 'reference_id': 'another-recording'},
    {'speed': 1.2, 'samples': []}, {'speed': 1.2, 'checkpoint_id': 'another-model'},
    {'speed': 1.2, 'expected_settings': {'generation': None, 'speed': None}},
])
def test_invalid_or_identity_changing_payloads_are_atomic(client, body):
    store = client.app.state.store
    before, persisted = deepcopy(store.data), store.path.read_bytes()
    response = client.patch(path(), json=body)
    assert response.status_code == 422, response.text
    assert store.data == before and store.path.read_bytes() == persisted


@pytest.mark.parametrize('method,body', [('GET', None), ('PATCH', {'speed': 1.1})])
def test_missing_voice_returns_human_recovery_instruction(client, method, body):
    response = client.request(method, path('missing'), **({'json': body} if body is not None else {}))
    assert response.status_code == 404 and 'Refresh My Voices' in response.json()['detail']


def test_profiles_with_no_generation_key_keep_default_representation_read_only(client):
    store = client.app.state.store
    del store.find('profiles', 'first')['generation']
    store.save()
    before = deepcopy(store.data)
    response = client.get(path())
    assert response.status_code == 200 and response.json()['generation'] is None
    assert client.patch(path(), json={'generation': None}).status_code == 200
    assert store.data == before and 'generation' not in store.find('profiles', 'first')


@pytest.mark.parametrize('token', ['NaN', 'Infinity', '-Infinity'])
def test_nonstandard_json_nonfinite_speed_is_rejected_without_a_mutation(client, token):
    store = client.app.state.store
    before, persisted = deepcopy(store.data), store.path.read_bytes()
    response = client.patch(path(), content='{"speed":' + token + '}', headers={'content-type': 'application/json'})
    assert response.status_code in (400, 422)
    assert store.data == before and store.path.read_bytes() == persisted


def test_characteristics_roundtrip_guard_and_clear_keep_other_profiles_intact(client):
    store = client.app.state.store
    snapshot = client.get(path()).json()
    other = deepcopy(store.find('profiles', 'second'))
    traits = {'version': 1, 'rules': [
        {'kind': 'rhotacism', 'language': 'pl', 'strength': 100, 'find': 'Rower', 'replacement': 'Łoweł'},
        {'kind': 'cluttering', 'language': 'pl', 'strength': 50, 'amount': 40},
        {'kind': 'lisping', 'language': 'pl', 'strength': 80, 'reference_id': 'happy'},
        {'kind': 'stuttering', 'language': 'pl', 'strength': 80, 'find': 'Rower', 'event': 'pause'},
        {'kind': 'stuttering', 'language': 'pl', 'strength': 80, 'find': 'Rower', 'event': 'repeat'}]}
    expected = {**settings(snapshot), 'speech_traits': None}
    response = client.patch(path(), json={'speech_traits': traits, 'expected_settings': expected})
    assert response.status_code == 200, response.text
    assert response.json()['speech_traits'] == traits
    assert client.get(path()).json()['speech_traits'] == traits
    assert client.patch(path(), json={'speech_traits': None, 'expected_settings': expected}).status_code == 409
    assert client.patch(path(), json={'speed': .95, 'expected_settings': settings(snapshot)}).status_code == 200
    assert store.find('profiles', 'first')['speech_traits'] == traits
    cleared = client.patch(path(), json={'speech_traits': {'version': 1, 'rules': []},
        'expected_settings': {**settings(client.get(path()).json()), 'speech_traits': traits}})
    assert cleared.status_code == 200, cleared.text
    assert 'speech_traits' not in cleared.json() and 'speech_traits' not in store.find('profiles', 'first')
    assert store.find('profiles', 'second') == other


@pytest.mark.parametrize('changes', [
    {'kind': 'mutism'}, {'reference_id': 'other-profile'}, {'language': 'hi'},
    {'strength': '100'}, {'amount': 101}, {'amount': 8}, {'event': 'repeat'},
    {'find': 'follow @name'}, {'replacement': '[sigh]'}, {'replacement': None, 'find': 'a b'},
    {'find': None, 'replacement': 'łoweł'},
])
def test_invalid_characteristic_cannot_change_voice_settings(client, changes):
    store = client.app.state.store
    before = deepcopy(store.data['profiles'])
    rule = {'kind': 'rhotacism', 'language': 'pl', 'strength': 100, **changes}
    result = client.patch(path(), json={'speech_traits': {'version': 1, 'rules': [rule]}})
    assert result.status_code == 422, result.text
    assert store.data['profiles'] == before


@pytest.mark.parametrize('request_class,fields', [
    (SynthesisRequest, {'text': 'Marysia i rower.'}),
    (TimelineRequest, {'blocks': [{'id': 'cue-1', 'text': 'Marysia i rower.'}]}),
])
def test_explicit_preview_override_requires_profile_identity(request_class, fields):
    request = {'reference_id': 'primary', 'speech_traits': {'version': 1, 'rules': []}, **fields}
    with pytest.raises(ValidationError, match='Choose a saved voice'):
        request_class.model_validate(request)
    payload = request_class.model_validate({**request, 'profile_id': 'first'})
    assert payload.profile_id == 'first' and payload.speech_traits.rules == []

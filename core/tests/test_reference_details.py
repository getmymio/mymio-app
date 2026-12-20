"""Recording repair changes metadata only, with atomic snapshot semantics."""
import hashlib
import wave

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from omni_fixtures import install_omni_checkpoint

from mymio_heart import catalog, expressive_speech, reference_details
from mymio_heart.storage import Store


@pytest.fixture
def recording(tmp_path, monkeypatch):
    store = Store(tmp_path)
    audio = tmp_path / 'owned.wav'
    with wave.open(str(audio), 'wb') as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(24000)
        output.writeframes(b'\x00\x00' * 240)
    original = {'id': 'recording', 'name': 'Old name', 'transcript': '', 'path': str(audio),
                'url': '/api/references/recording/audio', 'duration': 0.01, 'emotion': 'happy',
                'speech_type': 'whisper', 'label': 'Soft happiness', 'created_at': '2026-11-04T00:00:00+00:00'}
    store.add('references', original)
    install_omni_checkpoint(store, 'model')
    store.add('profiles', {'id': 'profile', 'name': 'Saved voice', 'reference_id': 'recording', 'checkpoint_id': 'model',
        'samples': [{'reference_id': 'recording', 'emotion': 'happy', 'speech_type': 'whisper', 'label': 'My soft voice'}]})
    monkeypatch.setattr(expressive_speech, 'speech_generation_capabilities', lambda: {'available': True})
    app = FastAPI()
    app.state.store = store
    app.include_router(reference_details.router)
    app.include_router(expressive_speech.router)
    with TestClient(app) as client:
        yield client, store, audio, original


def test_patch_preserves_audio_labels_ids_and_profiles_and_survives_restart(recording):
    client, store, audio, original = recording
    before_audio = hashlib.sha256(audio.read_bytes()).hexdigest()
    before_profiles = store.data['profiles'].copy()
    response = client.patch('/api/references/recording', json={'name': '  New name  ', 'transcript': '  Zażółć gęślą jaźń.\nTack!  '})
    assert response.status_code == 200
    public = response.json()
    assert public['name'] == 'New name' and public['transcript'] == '  Zażółć gęślą jaźń.\nTack!  '
    assert 'path' not in public
    for field in ('id', 'url', 'duration', 'emotion', 'speech_type', 'label', 'created_at'):
        assert public[field] == original[field]
    assert store.data['profiles'] == before_profiles
    assert hashlib.sha256(audio.read_bytes()).hexdigest() == before_audio
    assert store.find('references', 'recording')['path'] == original['path']
    saved = Store(store.root).find('references', 'recording')
    assert saved['name'] == 'New name' and saved['transcript'] == public['transcript']


def test_old_reference_and_list_snapshots_remain_immutable_during_edit(recording):
    client, store, _, original = recording
    owned_list = store.data['references']
    inflight_reference = store.find('references', 'recording')
    assert inflight_reference is original
    response = client.patch('/api/references/recording', json={'name': 'Future name', 'transcript': 'Future transcript.'})
    assert response.status_code == 200
    assert store.data['references'] is not owned_list
    assert store.find('references', 'recording') is not inflight_reference
    assert owned_list == [original] and inflight_reference['name'] == 'Old name' and inflight_reference['transcript'] == ''


def test_performance_preference_is_a_reversible_recording_only_edit(recording):
    client, store, audio, original = recording
    before = audio.read_bytes()
    assert reference_details.public_reference(original)['preserve_performance'] is False
    for enabled in (True, False):
        response = client.patch('/api/references/recording', json={'preserve_performance': enabled})
        assert response.status_code == 200
        assert response.json()['preserve_performance'] is enabled
        saved = Store(store.root).find('references', 'recording')
        assert saved == {**original, 'preserve_performance': enabled}
        assert audio.read_bytes() == before
    assert 'preserve_performance' not in original


def test_editing_the_transcript_keeps_saved_performance_preference(recording):
    client, store, _, _ = recording
    assert client.patch('/api/references/recording', json={'preserve_performance': True}).status_code == 200
    response = client.patch('/api/references/recording', json={'name': 'New recording name', 'transcript': 'Ruszaj!'})
    assert response.json()['preserve_performance'] is True
    for unsupported in ('false', 0, None):
        assert client.patch('/api/references/recording', json={'preserve_performance': unsupported}).status_code == 422
    assert store.find('references', 'recording')['preserve_performance'] is True


def test_only_recording_changes_that_affect_speech_notify_the_live_queue(recording):
    from types import SimpleNamespace

    client, store, _, original = recording
    original['transcript'] = 'Recorded words.'
    store.add('profiles', {'id': 'style-user', 'reference_id': 'another', 'samples': [{'reference_id': 'recording'}]})
    store.add('profiles', {'id': 'unrelated', 'reference_id': 'another'})
    changes = []
    client.app.state.live_queue = SimpleNamespace(voice_changed=changes.append)
    assert client.patch('/api/references/recording', json={'name': 'New label', 'transcript': 'Recorded words.'}).status_code == 200
    assert changes == []
    assert client.patch('/api/references/recording', json={'language_id': 'pl'}).status_code == 200
    assert changes == ['profile', 'style-user']


def test_transcript_repair_makes_new_plan_ready_without_running_asr_or_rendering(recording, monkeypatch):
    client, store, audio, _ = recording
    async def forbidden(*args, **kwargs):
        pytest.fail('Reference editing/planning must not render or transcribe audio')
    client.app.state.render_speech = forbidden
    client.app.state.submit_timeline = forbidden
    query = {'text': 'Hello!', 'profile_id': 'profile', 'mode': 'natural'}
    assert client.post('/api/speech-expression/plan', json=query).json()['readiness']['missing_transcripts'] == ['recording']
    assert client.patch('/api/references/recording', json={'name': 'Repaired voice', 'transcript': 'Exact recorded words.'}).status_code == 200
    after = client.post('/api/speech-expression/plan', json=query)
    assert after.status_code == 200 and after.json()['readiness']['renderable']
    assert after.json()['readiness']['missing_transcripts'] == []
    assert store.data['jobs'] == [] and store.data['donations'] == []


@pytest.mark.parametrize('body', [{}, {'name': 'A'}, {'transcript': 'Exact words'},
    {'name': ' ', 'transcript': 'Exact words'}, {'name': 'A', 'transcript': '  '},
    {'name': 'x' * 81, 'transcript': 'Text'}, {'name': 'A', 'transcript': 'x' * 5001},
    {'name': True, 'transcript': 'Text'}, {'name': 'A', 'transcript': 5},
    {'name': 'A', 'transcript': 'Text', 'path': 'outside.wav'},
    {'name': 'A', 'transcript': 'Text', 'emotion': 'sad'},
    {'name': 'A\nB', 'transcript': 'Text'}, {'name': 'A', 'transcript': 'Bad\0text'}])
def test_invalid_or_unknown_fields_do_not_change_metadata_or_audio(recording, body):
    client, store, audio, original = recording
    previous, disk, raw = store.data['references'], store.path.read_bytes(), audio.read_bytes()
    assert client.patch('/api/references/recording', json=body).status_code == 422
    assert store.data['references'] is previous and previous == [original]
    assert store.path.read_bytes() == disk and audio.read_bytes() == raw


def test_missing_and_invalid_ids_do_not_create_references(recording):
    client, store, _, _ = recording
    value = {'name': 'Name', 'transcript': 'Exact words.'}
    assert client.patch('/api/references/missing', json=value).status_code == 404
    assert client.patch('/api/references/bad.identifier', json=value).status_code == 400
    assert len(store.data['references']) == 1


def test_failed_save_restores_exact_list_record_and_previous_file(recording, monkeypatch):
    client, store, audio, original = recording
    previous, disk, raw = store.data['references'], store.path.read_bytes(), audio.read_bytes()
    def failed():
        raise OSError('Fixture disk failure')
    monkeypatch.setattr(store, 'save', failed)
    response = client.patch('/api/references/recording', json={'name': 'Lost edit', 'transcript': 'Do not save this.'})
    assert response.status_code == 503
    assert store.data['references'] is previous and store.find('references', 'recording') is original
    assert original['name'] == 'Old name' and original['transcript'] == ''
    assert store.path.read_bytes() == disk and audio.read_bytes() == raw

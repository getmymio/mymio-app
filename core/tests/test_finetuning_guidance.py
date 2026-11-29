"""Guided fine-tuning checks use real local PCM and never load a speech model."""
import array
import io
import json
import wave
from copy import deepcopy

from fastapi.testclient import TestClient
from pydantic import ValidationError
import pytest

from mymio_heart.app import create_app
from mymio_heart.schemas import TrainingRequest
from mymio_heart.training_checks import LANGUAGE_CODES, dataset_readiness
from mymio_heart.request_receipts import RequestReceipt, fingerprint
from mymio_heart.train_worker import build_training_config


def wav(value=1000, seconds=1):
    output = io.BytesIO()
    with wave.open(output, 'wb') as audio:
        audio.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
        audio.writeframes(array.array('h', [value] * (8000 * seconds)).tobytes())
    return output.getvalue()


def reference(client, text, language=None, value=1000):
    data = {'name': 'Recorded sample', 'transcript': text}
    if language is not None:
        data['language_id'] = language
    result = client.post('/api/references', data=data, files={'file': ('sample.wav', wav(value), 'audio/wav')})
    assert result.status_code == 201, result.text
    return result.json()


def test_lo_ra_preflight_uses_saved_speaker_and_speech_evidence(tmp_path):
    path = tmp_path / 'sample.wav'
    path.write_bytes(wav())
    rows = [{'id': str(i), 'name': f'Recording {i}', 'path': str(path),
             'transcript': f'This recording has sentence number {i}.'} for i in range(3)]
    assert dataset_readiness(rows)['ready']
    rows[0]['speaker_check'] = {'status': 'multiple_speakers'}
    held = {**rows[1], 'speaker_check': {'speech_activity': {'status': 'no_speech'}}}
    result = dataset_readiness(rows, held=[held])
    assert not result['ready']
    assert {issue['code'] for issue in result['issues'] if issue['severity'] == 'error'} == {'multiple_speakers', 'no_speech'}


@pytest.mark.parametrize('language', ['en', 'pl', 'de', 'fr', 'it', 'sv', 'es', 'nl', 'uk'])
def test_training_languages_are_from_pinned_complete_omnivoice_index(language):
    assert len(LANGUAGE_CODES) == 646
    assert TrainingRequest(name='Voice', language_id=language).language_id == language


@pytest.mark.parametrize('fields', [
    {'language_id': 'imaginary'}, {'lora_r': 0}, {'lora_r': 65}, {'lora_r': True},
    {'lora_alpha': 0}, {'lora_alpha': 129}, {'lora_dropout': -.1}, {'lora_dropout': .31},
    {'learning_rate': 0}, {'learning_rate': .01}, {'learning_rate': float('nan')},
])
def test_invalid_adapter_controls_do_not_reach_native_training(fields):
    with pytest.raises(ValidationError):
        TrainingRequest(name='Voice', **fields)


def test_cpu_preflight_reports_duplicate_polish_transcripts_without_mutation_or_model_load(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        refs = [reference(client, text) for text in ['Cześć, świecie!', 'CZEŚĆ ŚWIECIE.', 'Cześć świecie?']]
        store = client.app.state.store
        before = deepcopy(store.data)
        original_bytes = {item['id']: (tmp_path / 'references' / (item['id'] + '.wav')).read_bytes() for item in refs}
        monkeypatch.setattr('mymio_heart.app.engine_available', lambda: (_ for _ in ()).throw(AssertionError('Preflight loaded model')))
        response = client.post('/api/training/preflight', json={'name': 'Polish voice', 'language_id': 'pl', 'reference_ids': [item['id'] for item in refs]})
        assert response.status_code == 200, response.text
        result = response.json()
        assert not result['ready'] and result['clip_count'] == 3 and result['distinct_transcripts'] == 1
        assert result['duplicate_transcripts'] == 2 and result['duration_seconds'] == 3
        assert result['language_ids'] == ['pl'] and result['unknown_language_count'] == 0
        assert any(issue['code'] == 'too_few_distinct_transcripts' for issue in result['issues'])
        assert all(item['quality']['rms_dbfs'] < 0 for item in result['samples'])
        assert store.data == before and not store.data['jobs']
        assert original_bytes == {item['id']: (tmp_path / 'references' / (item['id'] + '.wav')).read_bytes() for item in refs}


def test_preflight_checks_actual_audio_and_preserves_explicit_language_labels(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        refs = [reference(client, 'First different sentence.', 'pl', 32767),
                reference(client, 'Another varied sentence.', None),
                reference(client, 'Third exact recording.', 'fr')]
        response = client.post('/api/training/preflight', json={'name': 'Mixed voice', 'language_id': 'de', 'reference_ids': [item['id'] for item in refs]})
        assert response.status_code == 200, response.text
        result = response.json()
        assert result['ready'] and result['language_ids'] == ['de', 'fr', 'pl']
        assert [item['language_id'] for item in result['samples']] == ['pl', 'de', 'fr']
        assert {'mixed_languages', 'audio_quality', 'short_dataset'} <= {issue['code'] for issue in result['issues']}
        assert result['samples'][0]['quality']['clipped_fraction'] == 1


def test_silent_audio_is_blocked_even_with_three_different_transcripts(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        # Old library entries can predate upload admission checks. Training
        # must inspect their actual PCM too, independently of that newer gate.
        store = client.app.state.store
        refs = []
        for index in range(3):
            identifier = f'legacy-silent-{index}'
            path = store.file('references', identifier, 'wav')
            path.write_bytes(wav(value=0))
            refs.append(store.add('references', {'id': identifier, 'name': f'Legacy recording {index}',
                'path': str(path), 'duration': 1, 'transcript': f'Different words number {index}.'}))
        result = client.post('/api/training/preflight', json={'name': 'Silent voice', 'reference_ids': [item['id'] for item in refs]}).json()
        assert not result['ready'] and result['distinct_transcripts'] == 3
        assert sum(item['code'] == 'invalid_audio' for item in result['issues']) == 3


def test_import_keeps_per_segment_language_and_default_for_other_segments(tmp_path):
    manifest = json.dumps({'segments': [
        {'start': 0, 'end': 1, 'text': 'Pierwsze polskie zdanie.', 'language_id': 'pl'},
        {'start': 1, 'end': 2, 'text': 'Ein anderer deutscher Satz.'},
        {'start': 2, 'end': 3, 'text': 'Une phrase française.', 'language_id': 'fr'},
    ]}, ensure_ascii=False).encode('utf-8')
    with TestClient(create_app(tmp_path)) as client:
        response = client.post('/api/training/datasets', data={'name': 'Multilingual recording', 'language_id': 'de'},
            files={'file': ('session.wav', wav(seconds=3), 'audio/wav'), 'manifest': ('session.json', manifest, 'application/json')})
        assert response.status_code == 201, response.text
        dataset = response.json()
        assert dataset['language_id'] == 'de'
        assert [item['language_id'] for item in dataset['clips']] == ['pl', 'de', 'fr']
        result = client.post('/api/training/preflight', json={'name': 'New adapter', 'language_id': 'en', 'dataset_ids': [dataset['id']]}).json()
        assert result['ready']
        assert [item['language_id'] for item in result['samples']] == ['pl', 'de', 'fr']


@pytest.mark.parametrize('endpoint', ['/api/references', '/api/training/datasets'])
def test_language_participates_in_upload_receipt_identity(tmp_path, endpoint):
    with TestClient(create_app(tmp_path)) as client:
        payload = {'name': 'One sample', 'transcript': 'Exact recording.', 'request_id': 'a' * 32, 'language_id': 'pl'}
        first = client.post(endpoint, data=payload, files={'file': ('sample.wav', wav(), 'audio/wav')})
        assert first.status_code == 201, first.text
        same = client.post(endpoint, data=payload, files={'file': ('sample.wav', wav(), 'audio/wav')})
        assert same.json()['id'] == first.json()['id']
        changed = client.post(endpoint, data={**payload, 'language_id': 'en'}, files={'file': ('sample.wav', wav(), 'audio/wav')})
        assert changed.status_code == 409


def test_missing_and_outside_workspace_audio_never_pass_preflight(tmp_path):
    with TestClient(create_app(tmp_path / 'workspace')) as client:
        store = client.app.state.store
        outside = tmp_path / 'outside.wav'
        outside.write_bytes(wav())
        store.add('references', {'id': 'outside', 'name': 'Outside', 'path': str(outside), 'transcript': 'Different words.'})
        result = client.post('/api/training/preflight', json={'name': 'Voice', 'reference_ids': ['outside']})
        assert result.status_code == 400 and 'workspace' in result.json()['detail']
        assert client.post('/api/training/preflight', json={'name': 'Voice', 'reference_ids': ['missing']}).status_code == 400


def test_failed_audio_reads_do_not_disclose_local_file_paths(tmp_path, monkeypatch):
    private = tmp_path / 'private-user-folder' / 'unreadable.wav'
    monkeypatch.setattr('mymio_heart.training_data.inspect_wav', lambda *_args, **_kwargs: (_ for _ in ()).throw(PermissionError(f'Access denied: {private}')))
    result = dataset_readiness([{'id': 'clip', 'name': 'Saved recording', 'path': str(private), 'transcript': 'Different exact words.'}])
    assert not result['ready']
    assert 'private-user-folder' not in json.dumps(result)
    assert any('file permissions' in issue['message'] for issue in result['issues'])


def test_old_training_receipts_keep_their_original_fingerprint_after_new_defaults(tmp_path, monkeypatch):
    previous_payload = {'name': 'An earlier voice', 'checkpoint_id': 'omnivoice', 'reference_ids': [], 'dataset_ids': [], 'epochs': 10}
    with TestClient(create_app(tmp_path)) as client:
        with RequestReceipt(client.app.state.store, 'training', 'a' * 32) as receipt:
            receipt.append('jobs', {'id': 'earlier-complete-job', 'kind': 'training', 'status': 'complete'},
                           fingerprint(previous_payload), 'Fixture save failed.')
        monkeypatch.setattr('mymio_heart.app.engine_available', lambda: False)
        response = client.post('/api/training', json={**previous_payload, 'request_id': 'a' * 32})
        assert response.status_code == 202, response.text
        assert response.json()['id'] == 'earlier-complete-job'
        assert client.post('/api/training', json={**previous_payload, 'request_id': 'a' * 32, 'lora_r': 32}).status_code == 409


def test_job_admission_rechecks_readiness_before_creating_a_training_folder(tmp_path, monkeypatch):
    from omni_fixtures import install_omni_checkpoint
    with TestClient(create_app(tmp_path)) as client:
        refs = [reference(client, 'One repeated sentence.') for _ in range(3)]
        install_omni_checkpoint(client.app.state.store, 'omnivoice')
        monkeypatch.setattr('mymio_heart.app.engine_available', lambda: True)
        monkeypatch.setattr('mymio_heart.app.runtime_capabilities', lambda *_: {'training_available': True, 'device': 'cuda'})
        response = client.post('/api/training', json={'name': 'Bad dataset', 'reference_ids': [item['id'] for item in refs]})
        assert response.status_code == 400, response.text
        assert 'different transcripts' in response.json()['detail']
        assert not client.app.state.store.data['jobs']
        assert not list((tmp_path / 'training').iterdir())


def test_native_lora_configuration_uses_bounded_controls_and_keeps_adapter_training(tmp_path):
    pytest.importorskip('omnivoice.training.config')
    base = tmp_path / 'base'
    base.mkdir()
    (base / 'config.json').write_text(json.dumps({'audio_vocab_size': 1025, 'audio_mask_id': 1024,
        'num_audio_codebook': 8, 'audio_codebook_weights': [8,8,6,6,4,4,2,2]}), encoding='utf-8')
    config = build_training_config({'name': 'Test adapter', 'epochs': 2, 'lora_r': 8, 'lora_alpha': 16,
        'lora_dropout': .1, 'learning_rate': .00005}, 5, base, tmp_path, bf16=False)
    assert config.use_lora and config.steps == 10
    assert (config.lora_r, config.lora_alpha, config.lora_dropout, config.learning_rate) == (8, 16, .1, .00005)
    assert config.lora_modules_to_save == ['audio_embeddings', 'audio_heads']
    assert config.attn_implementation == 'sdpa' and config.resume_from_checkpoint is None

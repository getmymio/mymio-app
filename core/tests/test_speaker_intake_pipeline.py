"""A human label or preview fallback cannot bypass an internal voice conflict."""
import hashlib
from pathlib import Path

from fastapi import HTTPException
import pytest

from mymio_heart.voice_import_publish import _candidate
from test_voice_import_publish import prepared
from test_api import client, wav_bytes
from test_voice_import_backend import workspace, ready, review_payload


def proof(row, status):
    return {'version': 1, 'status': status,
            'verified_file_sha256': hashlib.sha256(Path(row['path']).read_bytes()).hexdigest()}


def test_known_dialogue_is_blocked_even_after_review_and_persona_assignment(prepared):
    store, record = prepared
    row = record['candidates'][0]
    row['speaker_purity'] = proof(row, 'multiple_speakers')
    assert row['reviewed'] and row['persona_id']
    for publication in (False, True):
        with pytest.raises(HTTPException, match='Different voices') as error:
            _candidate(store, record, row['id'], publication=publication)
        assert error.value.status_code == 422


def test_legacy_preview_also_checks_actual_clip_when_tools_exist(prepared, monkeypatch):
    store, record = prepared
    row = record['candidates'][0]
    observed = []
    def check(actual_store, path, **kwargs):
        observed.append((actual_store, path, kwargs))
        return proof(row, 'multiple_speakers')
    monkeypatch.setattr('mymio_heart.reference_speaker_check.check_reference_speakers', check)
    with pytest.raises(HTTPException, match='Different voices'):
        _candidate(store, record, row['id'])
    assert observed[0][0] is store and observed[0][2]['required'] is False


def test_uncertain_evidence_requires_explicit_listening_review(prepared):
    store, record = prepared
    row = record['candidates'][0]
    row['speaker_purity'] = proof(row, 'uncertain')
    row['reviewed'] = False
    with pytest.raises(HTTPException, match='Listen to the entire reference'):
        _candidate(store, record, row['id'])
    row['reviewed'] = True
    assert _candidate(store, record, row['id'])[0]['speaker_purity']['status'] == 'uncertain'


def test_trimmed_audio_needs_new_receipt_instead_of_reusing_old_conflict(prepared, monkeypatch):
    store, record = prepared
    row = record['candidates'][0]
    row['speaker_purity'] = {'version': 1, 'status': 'multiple_speakers', 'verified_file_sha256': 'a' * 64}
    row['_speaker_evidence_stale'] = True
    row['_automated_evidence_stale'] = True
    calls = []
    def check(*args, **kwargs):
        calls.append(kwargs)
        return proof(row, 'single_speaker')
    monkeypatch.setattr('mymio_heart.reference_speaker_check.check_reference_speakers', check)
    result = _candidate(store, record, row['id'])[0]
    assert calls[0]['required'] is True
    assert result['speaker_purity']['status'] == 'single_speaker'
    assert result['_speaker_evidence_stale'] is False
    assert result['_automated_evidence_stale'] is True


def test_current_single_speaker_receipt_needs_no_extra_inference(prepared, monkeypatch):
    store, record = prepared
    row = record['candidates'][0]
    row['speaker_purity'] = proof(row, 'single_speaker')
    monkeypatch.setattr('mymio_heart.reference_speaker_check.check_reference_speakers',
        lambda *args, **kwargs: pytest.fail('Verified unchanged reference should not start a worker.'))
    assert _candidate(store, record, row['id'])[0]['speaker_purity'] == row['speaker_purity']


def test_uploaded_dialogue_is_rejected_before_becoming_reference(client, monkeypatch):
    monkeypatch.setattr('mymio_heart.reference_speaker_check.check_reference_speakers',
        lambda *args, **kwargs: {'version': 1, 'status': 'multiple_speakers'})
    result = client.post('/api/references', files={'file': ('dialogue.wav', wav_bytes(), 'audio/wav')})
    assert result.status_code == 400 and 'Different voices' in result.json()['detail']
    assert client.get('/api/references').json() == []
    assert not list((client.app.state.store.root / 'references').iterdir())


def test_saved_trim_is_rechecked_and_transcript_edit_keeps_the_new_audio_proof(workspace, monkeypatch):
    from mymio_heart.voice_import import Review
    app, store, manager = workspace
    record = ready(manager)
    row = record['candidates'][0]
    row['speaker_purity'] = proof(row, 'multiple_speakers')
    manager.save(record)
    calls = []
    def check(actual_store, path, **kwargs):
        calls.append(Path(path))
        return {'version': 1, 'status': 'single_speaker',
                'verified_file_sha256': hashlib.sha256(Path(path).read_bytes()).hexdigest()}
    monkeypatch.setattr('mymio_heart.reference_speaker_check.check_reference_speakers', check)
    updated = manager.review(record['id'], Review(**review_payload(record, start=2, end=4.5, reviewed=True)))
    first = updated['candidates'][0]
    assert len(calls) == 1 and calls[0] == Path(first['path'])
    assert first['speaker_purity']['status'] == 'single_speaker'
    assert first['_speaker_evidence_stale'] is False and first['reviewed'] is False
    checked = manager.review(record['id'], Review(**review_payload(updated, transcript='Exact clipped sentence.', reviewed=True)))
    assert checked['candidates'][0]['reviewed'] is True
    assert checked['candidates'][0]['speaker_purity'] == first['speaker_purity']
    assert len(calls) == 1

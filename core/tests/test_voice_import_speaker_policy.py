"""A persona label or listening click cannot certify a multi-voice reference."""
from copy import deepcopy
import hashlib
from pathlib import Path
import threading

import pytest

from mymio_heart.voice_import_assessment import assess_import
from mymio_heart.voice_import_assessment_cache import DetailAssessmentCache
from test_voice_import_assessment import prepared, _wav


def checked(record, status='single_speaker'):
    record.setdefault('capabilities', {})['speaker_purity'] = True
    candidate = record['candidates'][0]
    candidate['speaker_purity'] = {'version': 1, 'status': status,
        'verified_file_sha256': hashlib.sha256(Path(candidate['path']).read_bytes()).hexdigest()}
    return candidate


def purity_check(result):
    score = result['candidates'][0]['readiness_score']
    speaker = next(component for component in score['components'] if component['id'] == 'speaker')
    return next(check for check in speaker['checks'] if check['id'] == 'single_speaker_reference')


def test_current_single_speaker_supports_auto_acceptance_without_claiming_human_review(prepared):
    store, record = prepared
    checked(record)
    result = assess_import(store, record)
    assert result['ready_ids'] == ['sample'] and result['ready_to_test_ids'] == ['sample']
    assert result['manual_ready_ids'] == []
    assert purity_check(result)['status'] == 'passed'
    assert result['completion']['status'] == 'completed_pending_review'
    assert result['candidates'][0]['readiness_score']['value'] == 100


@pytest.mark.parametrize('reviewed', [False, True])
def test_measured_multiple_voices_never_become_testable_or_saveable_after_persona_review(prepared, reviewed):
    store, record = prepared
    candidate = checked(record, 'multiple_speakers')
    candidate.update(reviewed=reviewed, persona_id='persona-two', classification='suggested_clean')
    record['personas'].append({'id': 'persona-two', 'name': 'Renamed persona'})
    result = assess_import(store, record)
    assert not result['ready_ids'] and not result['ready_to_test_ids'] and not result['manual_ready_ids']
    row = result['candidates'][0]
    assert not row['manual_ready'] and row['id'] in result['rejected_ids']
    issue = next(issue for issue in row['issues'] if issue['code'] == 'multiple_speakers')
    assert issue['action'] == 'trim_reference' and 'speaker change' in issue['message']
    assert purity_check(result)['status'] == 'failed'
    assert not result['completion']['technical_complete']


def test_uncertain_speaker_check_requires_explicit_listening_and_never_becomes_acoustic_pass(prepared):
    store, record = prepared
    candidate = checked(record, 'uncertain')
    initial = assess_import(store, record)
    assert not initial['ready_ids'] and not initial['ready_to_test_ids'] and not initial['manual_ready_ids']
    assert purity_check(initial)['status'] == 'unknown'
    candidate['reviewed'] = True
    reviewed = assess_import(store, record)
    assert not reviewed['ready_ids']
    assert reviewed['ready_to_test_ids'] == ['sample'] and reviewed['manual_ready_ids'] == ['sample']
    issue = next(issue for issue in reviewed['candidates'][0]['issues'] if issue['code'] == 'speaker_check_uncertain')
    assert issue['message'] == 'Speaker check uncertain; accepted after listening.'
    assert issue['blocking_for_auto'] is True
    assert purity_check(reviewed)['status'] == 'unknown'
    assert reviewed['candidates'][0]['readiness_score']['value'] < 100
    assert reviewed['completion']['human_reviewed'] is True


@pytest.mark.parametrize('kind', ['missing', 'wrong_hash', 'replaced_audio', 'edited'])
def test_missing_or_stale_acoustic_check_cannot_be_overridden_by_listening_click(prepared, kind):
    store, record = prepared
    candidate = checked(record)
    candidate['reviewed'] = True
    if kind == 'missing':
        candidate.pop('speaker_purity')
    elif kind == 'wrong_hash':
        candidate['speaker_purity']['verified_file_sha256'] = 'f' * 64
    elif kind == 'replaced_audio':
        _wav(Path(candidate['path']), amplitude=7000)
    else:
        candidate['_speaker_evidence_stale'] = True
    result = assess_import(store, record)
    assert not result['ready_ids'] and not result['manual_ready_ids'] and not result['ready_to_test_ids']
    assert purity_check(result)['status'] == 'unknown'
    assert any(issue['code'] == 'speaker_check_stale' for issue in result['candidates'][0]['issues'])


def test_transcript_only_edit_keeps_current_audio_proof_and_explicit_manual_review(prepared):
    store, record = prepared
    candidate = checked(record)
    candidate.update(transcript='A corrected exact transcript.', _automated_evidence_stale=True, reviewed=True)
    result = assess_import(store, record)
    row = result['candidates'][0]
    assert row['speaker_purity_current'] is True
    assert purity_check(result)['status'] == 'passed'
    assert result['manual_ready_ids'] == ['sample']
    assert result['ready_ids'] == []  # Earlier transcript evidence stays stale.
    assert not any(issue['code'] == 'speaker_check_stale' for issue in row['issues'])
    assert any(issue['code'] == 'edited_sample' for issue in row['issues'])


def test_candidate_receipt_alone_activates_gate_without_record_capability(prepared):
    store, record = prepared
    checked(record, 'multiple_speakers')
    record.pop('capabilities')
    result = assess_import(store, record)
    assert not result['ready_ids'] and not result['manual_ready_ids'] and not result['ready_to_test_ids']


def test_legacy_evidence_retains_existing_review_policy_without_fabricated_purity_pass(prepared):
    store, record = prepared
    result = assess_import(store, record)
    assert result['ready_ids'] == ['sample']
    speaker = next(component for component in result['candidates'][0]['readiness_score']['components'] if component['id'] == 'speaker')
    assert not any(check['id'] == 'single_speaker_reference' for check in speaker['checks'])
    assert next(check for check in speaker['checks'] if check['id'] == 'known_persona')['label'] == 'Provisional speaker group is assigned'


def test_read_assessment_cache_invalidates_when_only_purity_evidence_changes(prepared):
    store, record = prepared
    store.lock = threading.RLock()
    candidate = checked(record)
    cache = DetailAssessmentCache(store, object())
    before = deepcopy(record)
    assert cache.get(record)['ready_ids'] == ['sample']
    assert record == before
    candidate['speaker_purity']['status'] = 'multiple_speakers'
    result = cache.get(record)
    assert not result['ready_ids'] and not result['ready_to_test_ids']
    assert cache.entry_count == 2

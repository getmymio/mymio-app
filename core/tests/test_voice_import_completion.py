"""Completion is evidence plus an explicit, exact-recording listening decision."""
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import shutil

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
import pytest

from mymio_heart import voice_import as imports
from mymio_heart.storage import Store
from mymio_heart.voice_import_assessment import assess_import
from mymio_heart.voice_import_completion import profiles_with_completion
from test_voice_import_assessment import prepared, _wav


def test_technical_pass_is_complete_but_never_human_approved(prepared):
    store, record = prepared
    before = deepcopy(record), deepcopy(store.data)
    result = assess_import(store, record)
    assert result['version'] == 3 and result['ready_ids'] == ['sample']
    assert result['completion']['status'] == 'completed_pending_review'
    assert result['completion']['label'] == 'Voice completed — pending review'
    assert not result['completion']['human_reviewed']
    voice = result['per_voice'][0]
    assert (voice['persona_id'], voice['language_id']) == ('persona-one', 'pl')
    score = voice['readiness_score']
    assert score['value'] == 100 and score['passed_checks'] == score['total_checks']
    assert score['failed_checks'] == score['unknown_checks'] == 0
    assert sum(component['total_checks'] for component in score['components']) == score['total_checks']
    assert (record, store.data) == before


def test_missing_analysis_is_unknown_not_a_fabricated_quality_pass(prepared):
    store, record = prepared
    record['candidates'][0]['analysis_evidence']['checks'] = {}
    result = assess_import(store, record)
    voice = result['per_voice'][0]
    assert voice['completion']['status'] == 'needs_attention'
    assert voice['readiness_score']['unknown_checks'] >= 10
    assert voice['readiness_score']['value'] < 100
    assert not result['ready_ids']


@pytest.mark.parametrize('field', ['master_path', 'path'])
def test_missing_actual_audio_is_unscored_not_zero_quality(prepared, field):
    store, record = prepared
    path = record['master_path'] if field == 'master_path' else record['candidates'][0]['path']
    Path(path).unlink()
    result = assess_import(store, record)
    assert result['per_voice'][0]['readiness_score']['value'] is None
    assert result['per_voice'][0]['readiness_score']['not_scored_reason']
    assert not result['per_voice'][0]['completion']['technical_complete']


@pytest.mark.parametrize('state,status', [('queued', 'processing'), ('running', 'processing'), ('cancelling', 'processing'), ('failed', 'failed'), ('cancelled', 'failed')])
def test_incomplete_jobs_cannot_become_complete_even_if_all_sample_checks_pass(prepared, state, status):
    store, record = prepared
    record['status'] = state
    result = assess_import(store, record)
    assert result['per_voice'][0]['completion']['status'] == status
    assert result['per_voice'][0]['readiness_score']['value'] is None
    assert not result['per_voice'][0]['completion']['technical_complete']


def test_persona_languages_keep_independent_scores_and_statuses(prepared):
    store, record = prepared
    english = deepcopy(record['candidates'][0])
    english.update(id='english', language_id='en', classification='needs_review', reasons=['Some recognized words are uncertain.'])
    english['analysis_evidence']['checks']['transcript_agreement'] = False
    record['candidates'].append(english)
    result = assess_import(store, record)
    voices = {voice['language_id']: voice for voice in result['per_voice']}
    assert set(voices) == {'pl', 'en'}
    assert voices['pl']['completion']['status'] == 'completed_pending_review'
    assert voices['en']['completion']['status'] == 'needs_attention'
    assert voices['pl']['readiness_score']['value'] > voices['en']['readiness_score']['value']
    assert len(result['per_persona'][0]['voices']) == 2


def test_stale_automated_evidence_never_creates_approval(prepared):
    store, record = prepared
    record['candidates'][0]['_automated_evidence_stale'] = True
    result = assess_import(store, record)
    voice = result['per_voice'][0]
    assert voice['completion']['status'] == 'needs_attention'
    assert not voice['completion']['human_reviewed'] and not result['ready_ids']
    assert voice['readiness_score']['unknown_checks'] >= 9


def test_legacy_perfect_evidence_cannot_accept_a_dangling_phrase(prepared):
    store, record = prepared
    record['candidates'][0]['transcript'] = 'Never underestimate the-'
    result = assess_import(store, record)
    assert not result['ready_ids'] and not result['selected_ready_ids']
    voice = result['per_voice'][0]
    assert voice['readiness_score']['value'] < 100
    assert voice['completion']['status'] == 'needs_attention'
    assert any(issue['code'] == 'phrase_boundary' and issue['action'] == 'trim_reference' for issue in voice['blockers'])


@pytest.fixture
def saved(prepared):
    seed, record = prepared
    store = Store(seed.root)
    sample = record['candidates'][0]
    path = store.file('references', 'saved-reference', 'wav')
    shutil.copyfile(sample['path'], path)
    reference = {'id': 'saved-reference', 'name': 'Saved Polish take', 'path': str(path),
        'transcript': sample['transcript'], 'language_id': sample['language_id'], 'duration': 4.84,
        'provenance': {'kind': 'voice-import', 'import_id': record['id'], 'candidate_id': sample['id'],
            'content_sha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'variant': 'original',
            'source_start': sample.get('source_start'), 'source_end': sample.get('source_end'),
            'human_reviewed': False, 'verification_source': 'automated_checks'}}
    profile = {'id': 'saved-profile', 'name': 'Saved Polish voice', 'reference_id': reference['id'],
        'checkpoint_id': 'omnivoice', 'samples': []}
    store.data['references'] = [reference]
    store.data['profiles'] = [profile]
    store.save()
    record['revision'] = 1
    record['publication'] = {'profile_ids': [profile['id']]}
    app = FastAPI()
    manager = app.state.voice_import = imports.VoiceImportManager(store, app)
    app.state.store = store
    manager.save(record)
    app.include_router(imports.router)
    @app.exception_handler(ValueError)
    async def invalid(request: Request, error):
        return JSONResponse({'detail': str(error)}, 422)
    return app, store, manager, record, reference, profile


def review_body(manager, record, *, reviewed=True):
    item = profiles_with_completion(manager)[0]['import_completion']
    return {'revision': item['review_revision'], 'profile_id': 'saved-profile',
        'review_token': item['review_token'], 'reviewed': reviewed,
        'listened_reference': reviewed, 'checked_transcript': reviewed, 'checked_language': reviewed}


def test_review_checks_normalized_and_original_files_independently(saved):
    _, store, manager, _, reference, _ = saved
    original = Path(reference['path'])
    prepared_path = original.with_name('prepared-take.wav')
    data = bytearray(original.read_bytes())
    data[-1] ^= 1
    prepared_path.write_bytes(data)
    reference.update(original_path=str(original), path=str(prepared_path),
                     normalization={'prepared_sha256': hashlib.sha256(data).hexdigest()})
    assert profiles_with_completion(manager)[0]['import_completion']['review_token']
    data[-2] ^= 1
    prepared_path.write_bytes(data)
    stale = profiles_with_completion(manager)[0]['import_completion']
    assert stale['review_token'] is None and 'prepared playback' in stale['completion']['summary']


def test_saved_style_route_validates_revision_and_cannot_replace_default(saved):
    app, store, manager, record, _, profile = saved
    path = manager.folder(record['id'])/'clips'/'performance.wav'
    _wav(path, amplitude=8500)
    record['candidates'].append({**record['candidates'][0], 'id':'performance','path':str(path),'start':6.,'end':10.84})
    manager.save(record)
    with TestClient(app) as client:
        route = f'/api/voice-import/imports/{record["id"]}/style-takes'
        body = {'revision': record['revision'], 'profile_id': profile['id'], 'candidate_id': record['candidates'][0]['id'],
                'speech_type':'chant', 'emotion':'neutral', 'transcript':'Jeszcze raz!', 'language_id':'pl', 'reviewed':True}
        assert client.post(route,json={**body,'revision':0}).status_code == 409
        assert client.post(route,json={**body,'reviewed':'true'}).status_code == 422
        result = client.post(route,json=body)
        assert result.status_code == 422 and 'already the default' in result.json()['detail']
        body['candidate_id'] = 'performance'
        first = client.post(route,json=body)
        assert first.status_code == 200, first.text
        assert client.post(route,json=body).json() == {**first.json(), 'reused':True}
        current = store.find('profiles',profile['id'])
        assert current['reference_id'] == profile['reference_id']
        assert current['samples'][-1]['speech_type'] == 'chant'
        completion = assess_import(store,manager.record(record['id']))['profile_completions'][profile['id']]
        assert completion['primary_candidate_id'] == 'sample' and completion['sample_candidate_ids'] == ['sample','performance']


def test_saved_auto_voice_is_pending_with_reusable_read_only_cached_projection(saved, monkeypatch):
    app, store, manager, record, reference, profile = saved
    from mymio_heart import voice_import_assessment
    original = voice_import_assessment.assess_import
    calls = []
    def counted(*args):
        calls.append(True)
        return original(*args)
    monkeypatch.setattr(voice_import_assessment, 'assess_import', counted)
    before = store.path.read_bytes(), (manager.folder(record['id'])/'import.json').read_bytes()
    first, second = profiles_with_completion(manager), profiles_with_completion(manager)
    assert first == second and len(calls) == 1
    item = first[0]['import_completion']
    assert item['completion']['status'] == 'completed_pending_review'
    assert item['readiness_score']['value'] == 100 and item['review_token']
    assert not item['review']['reviewed']
    assert before == (store.path.read_bytes(), (manager.folder(record['id'])/'import.json').read_bytes())


def test_library_projection_reads_all_primary_references_once_and_skips_unused_audio(saved, monkeypatch):
    app, store, manager, record, reference, profile = saved
    second = deepcopy(record['candidates'][0])
    second.update(id='second-primary', language_id='en', transcript='Another complete spoken reference.')
    second_path = Path(second['path']).with_name('second-primary.wav')
    _wav(second_path, amplitude=7000)
    second['path'] = str(second_path)
    unused = deepcopy(second)
    unused.update(id='unused-alternative', transcript='An unused passage that should not slow down the library.')
    unused_path = Path(second['path']).with_name('unused-alternative.wav')
    _wav(unused_path)
    unused['path'] = str(unused_path)
    record['candidates'].extend([second, unused])
    other_ref = deepcopy(reference)
    other_path = store.file('references', 'other-reference', 'wav')
    shutil.copyfile(second_path, other_path)
    other_ref.update(id='other-reference', path=str(other_path), transcript=second['transcript'], language_id='en')
    other_ref['provenance'].update(candidate_id=second['id'], content_sha256=hashlib.sha256(other_path.read_bytes()).hexdigest())
    store.data['references'].append(other_ref)
    store.data['profiles'].append({**deepcopy(profile), 'id': 'other-profile', 'reference_id': other_ref['id']})
    record['publication']['profile_ids'].append('other-profile')
    manager.save(record)
    from mymio_heart import voice_import_assessment, voice_import_completion
    inspect, calls, inspected = voice_import_assessment.inspect_wav, [], []
    original_assess = voice_import_assessment.assess_import
    def spy(path, **kwargs):
        inspected.append(Path(path).resolve())
        return inspect(path, **kwargs)
    def counted(*args):
        calls.append(deepcopy(args[1]))
        return original_assess(*args)
    monkeypatch.setattr(voice_import_assessment, 'inspect_wav', spy)
    monkeypatch.setattr(voice_import_completion, 'inspect_wav', spy)
    monkeypatch.setattr(voice_import_assessment, 'assess_import', counted)
    first = profiles_with_completion(manager)
    assert len(first) == 2 and len(calls) == 1
    assert {row['id'] for row in calls[0]['candidates']} == {'sample', 'second-primary'}
    assert second_path.resolve() in inspected and Path(record['candidates'][0]['path']).resolve() in inspected
    assert unused_path.resolve() not in inspected
    assert all(row['import_completion']['readiness_score']['value'] == 100 for row in first)
    inspected.clear()
    assert profiles_with_completion(manager) == first
    assert not inspected and len(calls) == 1
    # Warm primary projections still observe saved-copy deletion; filtering
    # alternatives must not make an old approval or score survive missing PCM.
    other_path.unlink()
    missing = profiles_with_completion(manager)
    changed = next(row for row in missing if row['id'] == 'other-profile')['import_completion']
    assert changed['completion']['status'] == 'needs_attention' and changed['readiness_score']['value'] is None
    assert unused_path.resolve() not in inspected


def test_explicit_confirm_then_withdraw_and_idempotent_retry_never_republishes(saved):
    app, store, manager, record, reference, profile = saved
    original_metadata = store.path.read_bytes()
    original_candidate = deepcopy(record['candidates'][0])
    with TestClient(app) as client:
        body = review_body(manager, record)
        route = f'/api/voice-import/imports/{record["id"]}/voice-review'
        response = client.post(route, json=body)
        assert response.status_code == 200, response.text
        result = response.json()['import_completion']
        assert result['completion']['status'] == 'ready_to_use'
        assert result['review']['valid'] and result['review']['reviewed']
        assert result['review_revision'] == 2
        current = (manager.folder(record['id'])/'import.json').read_bytes()
        repeated = client.post(route, json=body)
        assert repeated.status_code == 200 and repeated.json() == response.json()
        assert current == (manager.folder(record['id'])/'import.json').read_bytes()
        withdraw = review_body(manager, record, reviewed=False)
        response = client.post(route, json=withdraw)
        assert response.status_code == 200
        assert response.json()['import_completion']['completion']['status'] == 'completed_pending_review'
        assert not response.json()['import_completion']['review']['reviewed']
    saved_record = manager.record(record['id'])
    assert saved_record['candidates'][0] == original_candidate
    assert store.path.read_bytes() == original_metadata
    assert len(store.data['references']) == len(store.data['profiles']) == 1


@pytest.mark.parametrize('checkpoint_id', ['omnivoice', 'fish-drama3'])
def test_clone_audition_is_independent_and_bound_to_saved_settings(saved, checkpoint_id):
    app, store, manager, record, reference, profile = saved
    profile['checkpoint_id'] = checkpoint_id
    audio_id = 'a' * 32
    route = f'/api/voice-import/imports/{record["id"]}'

    async def render(request):
        assert request.reference_id == reference['id'] and request.profile_id == profile['id']
        assert request.checkpoint_id == checkpoint_id
        assert request.generation.language_id == reference['language_id']
        assert not request.align_words
        shutil.copyfile(reference['path'], store.file('audio', audio_id, 'wav'))
        return {'id': audio_id, 'audio_url': f'/api/audio/{audio_id}.wav'}

    app.state.render_speech = render
    with TestClient(app) as client:
        body = review_body(manager, record)
        response = client.post(route + '/voice-review', json=body)
        assert response.status_code == 200 and response.json()['import_completion']['clone_review']['auditioned'] is False
        response = client.post(route + '/saved-voice-preview', json={
            'profile_id': profile['id'], 'review_token': body['review_token'], 'text': 'Cześć, to jest nowa próba.',
        })
        assert response.status_code == 200, response.text
        audition_id = response.json()['clone_preview_id']
        review = {**review_body(manager, record), 'clone_preview_id': audition_id}
        assert client.post(route + '/voice-review', json={**review, 'clone_preview_id': 'forged'}).status_code == 409
        response = client.post(route + '/voice-review', json=review)
        assert response.status_code == 200 and response.json()['import_completion']['clone_review']['auditioned'] is True
        assert client.post(route + '/voice-review', json=review).json() == response.json()
        profile['speed'] = 1.12
        changed = profiles_with_completion(manager)[0]['import_completion']
        assert changed['review']['reviewed'] and changed['clone_review']['auditioned'] is False
        stale = client.post(route + '/voice-review', json={**review, 'revision': changed['review_revision']})
        assert stale.status_code == 409


@pytest.mark.parametrize('flag', ['listened_reference', 'checked_transcript', 'checked_language'])
def test_confirmation_requires_each_explicit_attestation(saved, flag):
    app, store, manager, record, reference, profile = saved
    body = review_body(manager, record)
    body[flag] = False
    before = (manager.folder(record['id'])/'import.json').read_bytes()
    with TestClient(app) as client:
        response = client.post(f'/api/voice-import/imports/{record["id"]}/voice-review', json=body)
    assert response.status_code == 422 and 'voice_reviews' not in manager.record(record['id'])
    assert (manager.folder(record['id'])/'import.json').read_bytes() == before


@pytest.mark.parametrize('change', ['reference_words', 'reference_language', 'saved_audio', 'sample_audio', 'profile_association', 'source_missing', 'reference_missing', 'revision'])
def test_stale_snapshot_cannot_confirm_a_different_or_missing_voice(saved, change):
    app, store, manager, record, reference, profile = saved
    body = review_body(manager, record)
    if change == 'reference_words':
        reference['transcript'] = 'Changed words.'
    elif change == 'reference_language':
        reference['language_id'] = 'en'
    elif change == 'saved_audio':
        _wav(Path(reference['path']), amplitude=7000)
    elif change == 'sample_audio':
        _wav(Path(record['candidates'][0]['path']), amplitude=8000)
    elif change == 'profile_association':
        profile['reference_id'] = 'unrelated-reference'
    elif change == 'source_missing':
        Path(record['master_path']).unlink()
    elif change == 'reference_missing':
        Path(reference['path']).unlink()
    elif change == 'revision':
        record['revision'] += 1
        manager.save(record)
    with TestClient(app) as client:
        response = client.post(f'/api/voice-import/imports/{record["id"]}/voice-review', json=body)
    assert response.status_code in (404, 409), response.text
    assert 'voice_reviews' not in manager.record(record['id'])


def test_confirmed_review_is_invalidated_by_later_audio_change_and_warm_cache_rechecks(saved):
    app, store, manager, record, reference, profile = saved
    body = review_body(manager, record)
    with TestClient(app) as client:
        response = client.post(f'/api/voice-import/imports/{record["id"]}/voice-review', json=body)
    assert response.status_code == 200
    assert profiles_with_completion(manager)[0]['import_completion']['completion']['status'] == 'ready_to_use'
    _wav(Path(reference['path']), amplitude=9000)
    result = profiles_with_completion(manager)[0]['import_completion']
    assert result['completion']['status'] == 'needs_attention'
    assert not result['completion']['human_reviewed'] and not result['review']['valid']
    assert result['readiness_score']['value'] is None and result['review_token'] is None


def test_api_labels_are_real_utf8_not_windows_ansi_roundtrip(saved):
    app, store, manager, record, reference, profile = saved
    with TestClient(app) as client:
        response = client.get(f'/api/voice-import/imports/{record["id"]}')
    assert response.status_code == 200
    label = response.json()['assessment']['completion']['label']
    assert label == 'Voice completed — pending review'
    assert r'\u2014' in json.dumps(label, ensure_ascii=True)
    assert b'\xe2\x80\x94' in response.content

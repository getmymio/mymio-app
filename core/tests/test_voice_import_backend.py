import asyncio
from copy import deepcopy
import hashlib
import io
import json
from pathlib import Path
import struct
import sys
import threading
import time
import wave
import zipfile

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
import pytest

from mymio_heart.storage import Store
from mymio_heart import voice_import as imports
from mymio_heart.voice_import_source import (ImportCancelled, atomic_json, check_range,
    contained, cut_wav, run_process, youtube_url)
from mymio_heart import voice_import_source as source_tools

REAL_READY = imports.VoiceImportManager._ready


def wav(path, seconds=12):
    with wave.open(str(path), 'wb') as handle:
        handle.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
        handle.writeframes(struct.pack('<h', 700) * int(16000*seconds))


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    store = Store(tmp_path)
    app = FastAPI()
    app.state.store = store
    app.state.voice_import = imports.VoiceImportManager(store, app)
    app.include_router(imports.router)
    @app.exception_handler(ValueError)
    async def invalid(request: Request, error):
        return JSONResponse({'detail': str(error)}, 422)
    monkeypatch.setattr(imports.VoiceImportManager, 'python', lambda self: Path(sys.executable))
    monkeypatch.setattr(imports.VoiceImportManager, 'youtube_python', lambda self: Path(sys.executable))
    monkeypatch.setattr(imports.VoiceImportManager, '_ready', lambda *args, **kwargs: None)
    return app, store, app.state.voice_import


def ready(value):
    identifier = 'import-one'
    folder = value.folder(identifier)
    folder.mkdir(parents=True)
    master = folder / 'master.wav'
    wav(master)
    row = {'id': identifier, 'job_id': 'job-one', 'source_id': 'source-one', 'source': {'id': 'source-one', 'title': 'Local recording'},
           'start': 0, 'end': 12, 'duration': 12, 'source_offset': 42, 'options': imports.Options().model_dump(),
           'status': 'complete', 'stage': 'Ready', 'progress': 100, 'eta_seconds': 0, 'message': 'Ready', 'created_at': '2026-11-13',
           'revision': 1, 'master_path': str(master), '_directory': str(folder), 'operation_id': 'operation-one',
           'personas': [], 'candidates': [], 'passages': [], 'gaps': [], 'overlaps': [], 'warnings': [], 'waveform': []}
    result = {'candidates': [
        {'id': 'sample-one', 'start': 1, 'end': 5, 'parent_start': 0, 'parent_end': 8, 'text': 'Cześć wszystkim.',
         'language_id': 'pl', 'speaker_id': 'speaker-one', 'status': 'suggested_clean', 'recommended': True, 'quality': {'rms_db': -20}},
        {'id': 'sample-two', 'start': 8, 'end': 11, 'parent_start': 8, 'parent_end': 12, 'text': 'Hello.',
         'language_id': 'en', 'speaker_id': 'speaker-one', 'status': 'suggested_clean', 'quality': {'rms_db': -18}}],
        'gaps': [{'start': 5, 'end': 8}], 'passages': [{'start': 0, 'end': 12, 'speaker_id': 'speaker-one'}],
        'sentences': [{'id': 'sentence-one', 'start': 0, 'end': 10, 'speaker_id': 'speaker-one', 'text': 'A whole sentence.'}],
        'clean_regions': [{'start': 0, 'end': 12}],
        'whole_source_clean': True, 'overlaps': [], 'waveform': [.1, .2]}
    row = value._result(row, result)
    value.save(row)
    return row


def review_payload(record, **patch):
    fields = set(imports.CandidateEdit.model_fields)
    values = [{key: row[key] for key in fields if key in row} for row in record['candidates']]
    values[0].update(patch)
    return {'revision': record['revision'], 'personas': record['personas'], 'candidates': values}


def test_uncertain_cleanup_preserves_the_original_and_keeps_both_auditions(workspace, monkeypatch):
    app, _, value = workspace
    record = ready(value)
    sample = record['candidates'][0]
    sample.update(classification='contaminated', _original_classification='contaminated')
    original = Path(sample['path']).read_bytes()
    value.save(record)

    def analyse(_, record, event, *, action, **request):
        assert action == 'enhance'
        wav(Path(request['output_path']), seconds=4)
        return {'timestamp_mapping_verified': False, 'alignment_confidence': .41}

    monkeypatch.setattr(imports.VoiceImportManager, '_analyse', analyse)
    monkeypatch.setattr('mymio_heart.vulkan_backend.available_host_bytes', lambda: None)
    route = f'/api/voice-import/imports/{record["id"]}'
    with TestClient(app) as client:
        response = client.post(route + '/enhance', json={'candidate_id': sample['id'], 'strength': 12})
        assert response.status_code == 202, response.text
        for _ in range(100):
            updated = client.get(route).json()
            if updated['status'] not in imports.ACTIVE:
                break
            time.sleep(.02)
        assert updated['status'] == 'complete', updated
        result = updated['candidates'][0]
        assert result['variant'] == 'original' and result['classification'] == 'contaminated'
        assert result['enhancement']['timestamp_mapping_verified'] is False
        assert client.get(result['enhanced_url']).content[:4] == b'RIFF'
        change = client.put(route + '/review', json=review_payload(updated, variant='enhanced'))
        assert change.status_code == 422 and 'source timing' in change.text
    assert Path(sample['path']).read_bytes() == original


def test_source_cleanup_preserves_original_and_returns_review_only_references(workspace, monkeypatch):
    app, _, value = workspace
    parent = ready(value)
    master = Path(parent['master_path'])
    original_hash = hashlib.sha256(master.read_bytes()).hexdigest()
    parent.update(candidates=[], start=42., end=54., sha256=original_hash,
                  source={**parent['source'], 'kind': 'upload', 'duration': 80.})
    value.save(parent)
    calls = []
    def analyse(_, record, event, *, action, **request):
        calls.append((action, record['source_offset']))
        assert event.is_set() is False
        source = Path(request['source_path'])
        assert source.name == 'original.wav'
        output = Path(request['output_path'])
        with wave.open(str(source), 'rb') as stream:
            assert stream.getnframes() == 6 * 16000
        wav(output, seconds=6)
        return {'source_cleanup': {'timestamp_mapping_verified': True, 'warnings': []},
                'candidates': [{'id': 'recovered', 'start': 1., 'end': 5., 'text': 'Check this voice.',
                                'language_id': 'en', 'speaker_id': 'speaker-one', 'status': 'suggested_clean',
                                'reasons': [], 'analysis_evidence': {'flags': []}, 'recommended': True, 'selected': True}]}
    monkeypatch.setattr(imports.VoiceImportManager, '_analyse', analyse)
    monkeypatch.setattr('mymio_heart.vulkan_backend.available_host_bytes', lambda: None)
    route = f'/api/voice-import/imports/{parent["id"]}'
    payload = {'revision': 1, 'start': 43., 'end': 49., 'request_id': 'f' * 32}
    with TestClient(app) as client:
        first = client.post(route + '/recover-cleanup', json=payload)
        assert first.status_code == 202, first.json()
        child = first.json()['id']
        replay = client.post(route + '/recover-cleanup', json=payload)
        assert replay.status_code == 202 and replay.json()['id'] == child
        child_route = f'/api/voice-import/imports/{child}'
        for _ in range(100):
            result = client.get(child_route).json()
            if result['status'] not in imports.ACTIVE:
                break
            time.sleep(.02)
        assert result['status'] == 'complete', result
        assert calls == [('recover_cleanup', 43.)]
        assert result['source_cleanup']['parent_import_id'] == parent['id']
        recovered = result['candidates'][0]
        assert recovered['source_start'] == 44. and recovered['source_end'] == 48.
        assert recovered['classification'] == 'needs_review' and not recovered['selected']
        assert recovered['analysis_evidence']['requires_review'] is True
        assert client.get(result['source_cleanup']['original_url']).content[:4] == b'RIFF'
        exported = client.get(child_route + '/export')
        with zipfile.ZipFile(io.BytesIO(exported.content)) as archive:
            assert {'source/master.wav', 'source/original.wav'} <= set(archive.namelist())
        assert 'source_cleanup' not in client.get(route).json()
    assert hashlib.sha256(master.read_bytes()).hexdigest() == original_hash


def test_source_cleanup_refuses_an_overlap_and_unbounded_audio(workspace):
    app, _, value = workspace
    parent = ready(value)
    parent.update(candidates=[], start=42., end=54., source={**parent['source'], 'kind': 'upload'},
                  sha256=hashlib.sha256(Path(parent['master_path']).read_bytes()).hexdigest(),
                  overlaps=[{'start': 3., 'end': 4.}])
    value.save(parent)
    route = f'/api/voice-import/imports/{parent["id"]}/recover-cleanup'
    payload = {'revision': 1, 'start': 43., 'end': 49., 'request_id': 'f' * 32}
    with TestClient(app) as client:
        blocked = client.post(route, json=payload)
        assert blocked.status_code == 422
        assert 'overlapping voices' in blocked.json()['detail']
        too_long = client.post(route, json={**payload, 'end': 75.})
        assert too_long.status_code == 422
    assert len(value.listing()) == 1


def test_import_cpu_budget_caps_worker_without_changing_saved_job_options(workspace, monkeypatch):
    _, store, manager = workspace
    record = ready(manager)
    record['options']['cpu_threads'] = 8
    manager.save(record)
    store.data['model_memory_settings'] = {'audio_cpu_threads': 1}
    monkeypatch.setattr('mymio_heart.audio_hardware.cpu_count', lambda: 8)
    caps = []

    def worker(command, **kwargs):
        body = json.loads(Path(command[command.index('--request') + 1]).read_text('utf-8'))
        caps.append(body['options']['cpu_threads'])
        Path(command[command.index('--output') + 1]).write_text('{}', 'utf-8')

    monkeypatch.setattr(imports, 'run_process', worker)
    assert manager._analyse(record, threading.Event()) == {}
    store.data['model_memory_settings']['audio_cpu_threads'] = 4
    saved = manager.record(record['id'])
    assert manager._analyse(saved, threading.Event()) == {}
    assert caps == [1, 4] and saved['options']['cpu_threads'] == 8


def test_reviewed_media_reference_can_use_the_auditioned_level(workspace):
    app, store, value = workspace
    record = ready(value)
    candidate = record['candidates'][0]
    original = Path(candidate['path']).read_bytes()
    base = '/api/voice-import/imports/import-one'
    with TestClient(app) as client:
        audible = client.post(base+'/candidates/sample-one/loudness-audition')
        assert audible.status_code == 200 and audible.headers['content-type'] == 'audio/wav'
        assert float(audible.headers['x-mymio-gain-db']) == 6
        assert not store.data['references']
        reviewed = client.put(base+'/review',json=review_payload(record,louder_reference=True,reviewed=True,selected=True))
        assert reviewed.status_code == 200, reviewed.text
        assert reviewed.json()['candidates'][0]['louder_reference']
        result = client.post(base+'/publish',json={'revision':reviewed.json()['revision'],'selected_ids':['sample-one'],
                             'profile_names':{},'default_languages':{},'request_id':'f'*32})
        assert result.status_code == 200, result.text
        ref = store.data['references'][0]
        assert Path(ref['path']).read_bytes() == audible.content
        assert Path(ref['original_path']).read_bytes() == original
        record = value.record(record['id'])
        trimmed = client.put(base+'/review',json=review_payload(record,end=4.5,louder_reference=True))
        assert trimmed.status_code == 200, trimmed.text
        assert trimmed.json()['candidates'][0]['louder_reference'] is False


def _runtime_ready(_store, **_):
    return {'ready': True, 'packages_ready': True, 'installing': False, 'models': [
        {'id': item, 'ready': True} for item in ('silero-vad', 'yamnet', 'sherpa-diarization', 'whisper-base')]}


def _passing_analysis():
    from mymio_heart.voice_import_assessment import EVIDENCE_CHECKS
    return {'candidates': [{'id': 'candidate-one', 'start': 1, 'end': 5, 'parent_start': 0, 'parent_end': 12,
        'text': 'Cześć wszystkim. To jest próbka głosu.', 'language_id': 'pl', 'speaker_id': 'persona-one',
        'status': 'suggested_clean', 'recommended': True,
        'analysis_evidence': {'checks': {key: True for key in EVIDENCE_CHECKS}, 'requires_review': False}}],
        'extraction_summary': {'technically_ready_count': 1}}


def _wait_import(client, identifier):
    for _ in range(300):
        result = client.get('/api/voice-import/imports/'+identifier).json()
        if result['status'] not in imports.ACTIVE:
            return result
        time.sleep(.01)
    raise AssertionError('The bounded test import did not stop.')


def test_reading_old_complete_import_returns_current_guidance_without_rewriting_review(workspace, monkeypatch):
    from mymio_heart import voice_import_assessment
    app, store, manager = workspace
    record = ready(manager)
    record['assessment'] = {'version': 0, 'summary': 'An older stored explanation.'}
    record['publication'] = {'profile_ids': ['already-saved'], 'request_id': 'a'*32}
    manager.save(record)
    import_file = manager.folder(record['id']) / 'import.json'
    before_import, before_library = import_file.read_bytes(), store.path.read_bytes()
    seen = []
    def current(actual_store, actual_record):
        assert actual_store.root == store.root and actual_record['id'] == record['id']
        seen.append(True)
        return {'version': 2, 'summary': 'Check the uncertain words in one recommended sample.'}
    monkeypatch.setattr(voice_import_assessment, 'assess_import', current)
    with TestClient(app) as client:
        response = client.get('/api/voice-import/imports/' + record['id'])
        repeated = client.get('/api/voice-import/imports/' + record['id'])
    assert response.status_code == 200 and seen == [True]
    assert repeated.status_code == 200 and repeated.json() == response.json()
    assert response.json()['assessment']['version'] == 2
    assert response.json()['publication'] == record['publication']
    assert import_file.read_bytes() == before_import and store.path.read_bytes() == before_library


def test_cached_get_guidance_never_authorizes_post_assess_publish_or_preview(workspace, monkeypatch):
    from mymio_heart import voice_import_assessment
    app, store, manager = workspace
    record = ready(manager)
    calls = []
    def current(_store, _record):
        calls.append(True)
        return {'version': 2, 'ready_ids': ['sample-one'] if len(calls) == 1 else [], 'summary': 'Read-only guidance.'}
    monkeypatch.setattr(voice_import_assessment, 'assess_import', current)
    with TestClient(app) as client:
        first = client.get('/api/voice-import/imports/' + record['id'])
        second = client.get('/api/voice-import/imports/' + record['id'])
        assert first.json()['assessment']['ready_ids'] == second.json()['assessment']['ready_ids'] == ['sample-one']
        assert len(calls) == 1
        publication = client.post('/api/voice-import/imports/import-one/publish', json={
            'revision': record['revision'], 'selected_ids': ['sample-one'], 'request_id': 'b'*32, 'accept_automated': True})
        assert publication.status_code == 422 and len(calls) == 2
        assert not store.data['references'] and not store.data['profiles']
        refreshed = client.post('/api/voice-import/imports/import-one/assess')
        assert refreshed.status_code == 200 and len(calls) == 3
        assert refreshed.json()['assessment']['ready_ids'] == []
        Path(record['candidates'][0]['path']).unlink()
        private = client.post('/api/voice-import/imports/import-one/preview', json={'candidate_id': 'sample-one', 'text': 'Prywatny test.'})
        assert private.status_code == 422 and 'unavailable' in private.json()['detail']


def test_prepare_url_automatic_flow_is_durable_and_never_forges_listening(workspace, monkeypatch):
    from mymio_heart import voice_import_runtime
    app, store, value = workspace
    monkeypatch.setattr(voice_import_runtime, 'status', _runtime_ready)
    monkeypatch.setattr(imports, 'inspect_youtube', lambda *_args, **_kw: {'kind': 'youtube', 'video_id': '9L0HzzrE-ck',
        'url': 'https://www.youtube.com/watch?v=9L0HzzrE-ck', 'title': 'Polski głos', 'duration': 12})
    def acquire(_python, source, folder, first, last, **_kw):
        assert first == 0 and last == 12
        master = folder / 'master.wav'
        wav(master)
        return {'master_path': str(master), 'duration': 12, 'source_offset': 0, 'sha256': 'a'*64}
    monkeypatch.setattr(imports, 'acquire_master', acquire)
    monkeypatch.setattr(value, '_analyse', lambda *_args, **_kw: _passing_analysis())
    payload = {'url': 'https://youtu.be/9L0HzzrE-ck', 'request_id': 'a'*32, 'create_automatically': True}
    with TestClient(app) as client:
        response = client.post('/api/voice-import/prepare', json=payload)
        assert response.status_code == 202
        identifier = response.json()['id']
        record = _wait_import(client, identifier)
        assert record['status'] == 'complete', record
        assert record['assessment']['ready_ids'] == ['candidate-one']
        assert record['candidates'][0]['selected'] and not record['candidates'][0]['reviewed']
        assert record['extraction_summary']['technically_ready_count'] == 1
        assert record['publication']['verification_source'] == 'automated_checks'
        assert store.data['references'][-1]['provenance']['human_reviewed'] is False
        assert store.data['profiles'][-1]['generation']['language_id'] == 'pl'
        replay = client.post('/api/voice-import/prepare', json=payload)
        assert replay.status_code == 202 and replay.json()['id'] == identifier
        events = client.get(f'/api/voice-import/imports/{identifier}/logs').json()['events']
        assert {row['event'] for row in events} >= {'preparation_queued', 'source_inspected', 'source_acquired', 'analysis_completed'}


def test_prepare_retains_completed_review_after_automatic_publish_is_refused(workspace, monkeypatch):
    from mymio_heart import voice_import_publish, voice_import_runtime

    app, store, manager = workspace
    monkeypatch.setattr(voice_import_runtime, 'status', _runtime_ready)
    monkeypatch.setattr(imports, 'inspect_youtube', lambda *args, **kwargs: {'kind': 'youtube', 'video_id': '9L0HzzrE-ck',
        'url': 'https://www.youtube.com/watch?v=9L0HzzrE-ck', 'title': 'Polski głos', 'duration': 12})

    def acquire(_python, _source, folder, *_args, **_kwargs):
        master = folder / 'master.wav'
        wav(master)
        return {'master_path': str(master), 'duration': 12, 'source_offset': 0, 'sha256': 'a' * 64}

    monkeypatch.setattr(imports, 'acquire_master', acquire)
    monkeypatch.setattr(manager, '_analyse', lambda *args, **kwargs: _passing_analysis())
    publish = voice_import_publish.publish_import

    def refused(*_args, **_kwargs):
        raise HTTPException(503, 'The library could not be saved.')

    monkeypatch.setattr(voice_import_publish, 'publish_import', refused)
    with TestClient(app) as client:
        response = client.post('/api/voice-import/prepare', json={'url': 'https://youtu.be/9L0HzzrE-ck',
            'request_id': 'a' * 32, 'create_automatically': True})
        assert response.status_code == 202
        identifier = response.json()['id']
        result = _wait_import(client, identifier)
        assert result['status'] == 'complete' and result['stage'] == 'Ready for review'
        assert 'Automatic voice creation stopped' in result['message']
        assert result['assessment']['ready_ids'] == ['candidate-one']
        assert not result.get('publication') and not store.data['profiles']
        events = client.get(f'/api/voice-import/imports/{identifier}/logs').json()['events']
        assert 'automatic_publication_deferred' in {event['event'] for event in events}
        monkeypatch.setattr(voice_import_publish, 'publish_import', publish)
        saved = client.post(f'/api/voice-import/imports/{identifier}/publish', json={'revision': result['revision'],
            'selected_ids': ['candidate-one'], 'request_id': 'b' * 32, 'accept_automated': True})
        assert saved.status_code == 200 and len(saved.json()['profiles']) == 1


def test_automatic_creation_tries_another_eligible_take_after_final_audio_check(workspace, monkeypatch):
    from mymio_heart import voice_import_publish, voice_import_runtime
    app, store, manager = workspace
    monkeypatch.setattr(voice_import_runtime, 'status', _runtime_ready)
    monkeypatch.setattr(imports, 'inspect_youtube', lambda *args, **kwargs: {'kind': 'youtube', 'video_id': '9L0HzzrE-ck',
        'url': 'https://www.youtube.com/watch?v=9L0HzzrE-ck', 'title': 'Polski głos', 'duration': 12})

    def acquire(_python, _source, folder, *_args, **_kwargs):
        master = folder / 'master.wav'
        wav(master)
        return {'master_path': str(master), 'duration': 12, 'source_offset': 0, 'sha256': 'a' * 64}

    analysis = _passing_analysis()
    first = analysis['candidates'][0]
    analysis['candidates'].append({**first, 'id': 'candidate-two', 'start': 6, 'end': 10, 'recommended': False})
    monkeypatch.setattr(imports, 'acquire_master', acquire)
    monkeypatch.setattr(manager, '_analyse', lambda *args, **kwargs: analysis)
    prepare = voice_import_publish._prepare_take

    def check(store, candidate, source, cancelled):
        if candidate['id'] == 'candidate-one':
            raise voice_import_publish.PreparedVoiceNeedsReview('The prepared recording contains multiple voices.', hard=True)
        return prepare(store, candidate, source, cancelled)

    monkeypatch.setattr(voice_import_publish, '_prepare_take', check)
    with TestClient(app) as client:
        response = client.post('/api/voice-import/prepare', json={'url': 'https://youtu.be/9L0HzzrE-ck',
            'request_id': 'b' * 32, 'create_automatically': True})
        assert response.status_code == 202
        result = _wait_import(client, response.json()['id'])
        assert result['publication']['candidate_ids'] == ['candidate-two']
        assert result['assessment']['ready_to_test_ids'] == ['candidate-two']
        blocked = next(row for row in result['assessment']['candidates'] if row['id'] == 'candidate-one')
        assert any(issue['code'] == 'prepared_audio_review' for issue in blocked['issues'])
        assert len(store.data['profiles']) == 1


def test_prepare_failure_has_actionable_private_diagnostics_and_export(workspace, monkeypatch):
    from mymio_heart import voice_import_runtime
    app, store, value = workspace
    monkeypatch.setattr(voice_import_runtime, 'status', _runtime_ready)
    def failed(*_args, **_kw):
        raise source_tools.MediaToolError('youtube_media_denied', 'YouTube refused the media download. Retry or upload a local file.',
            'HTTP 403 https://video.example/signed?token=secret\nAuthorization: Bearer hidden')
    monkeypatch.setattr(imports, 'inspect_youtube', failed)
    with TestClient(app) as client:
        response = client.post('/api/voice-import/prepare', json={'url': 'https://youtu.be/9L0HzzrE-ck'})
        assert response.status_code == 202
        identifier = response.json()['id']
        record = _wait_import(client, identifier)
        assert record['status'] == 'failed' and record['failure']['reason_code'] == 'youtube_media_denied'
        assert record['assessment']['status'] == 'failed'
        job = next(row for row in store.data['jobs'] if row['id'] == record['job_id'])
        assert job['reason_code'] == 'youtube_media_denied' and 'Retry' in job['safe_detail']
        exported = client.get(f'/api/voice-import/imports/{identifier}/diagnostics')
        assert exported.status_code == 200
        with zipfile.ZipFile(io.BytesIO(exported.content)) as archive:
            tail = archive.read('diagnostics/last-failure.txt').decode()
            assert 'secret' not in tail and 'hidden' not in tail and 'HTTP 403' in tail
            assert json.loads(archive.read('stage-log.json'))[-1]['event'] == 'import_failed'


def test_prepare_missing_tools_requires_explicit_install_authorization(workspace, monkeypatch):
    from mymio_heart import voice_import_runtime
    app, store, value = workspace
    monkeypatch.setattr(voice_import_runtime, 'status', lambda _, **_kwargs: {'packages_ready': False, 'models': [], 'installing': False})
    monkeypatch.setattr(value, '_ready', lambda options: REAL_READY(value, options))
    with TestClient(app) as client:
        response = client.post('/api/voice-import/prepare', json={'url': 'https://youtu.be/9L0HzzrE-ck'})
        assert response.status_code == 409 and not value.listing()


def test_prepare_receipt_replays_while_its_tool_installation_is_active(workspace, monkeypatch):
    from mymio_heart import voice_import_runtime
    _app, _store, value = workspace
    installing = []
    monkeypatch.setattr(voice_import_runtime, 'status', lambda _, **_kwargs: {'installing': bool(installing), 'packages_ready': False, 'models': []})
    monkeypatch.setattr(value, '_launch', lambda *_args, **_kw: installing.append(True))
    payload = imports.PrepareImport(url='https://youtu.be/9L0HzzrE-ck', install_missing=True, request_id='f'*32)
    first = value.prepare(payload)
    second = value.prepare(payload)
    assert first['id'] == second['id'] and len(value.listing()) == 1


def test_edited_transcript_invalidates_automatic_readiness(workspace):
    from mymio_heart.voice_import_assessment import assess_import, EVIDENCE_CHECKS
    from mymio_heart.voice_import_publish import publish_import
    app, store, value = workspace
    record = ready(value)
    candidate = record['candidates'][0]
    candidate['analysis_evidence'] = {'checks': {key: True for key in EVIDENCE_CHECKS}, 'requires_review': False}
    value.save(record)
    assert candidate['id'] in assess_import(store, record)['ready_ids']
    edited = value.review(record['id'], imports.Review(**review_payload(record, transcript='Different words.', reviewed=True)))
    assert edited['candidates'][0]['reviewed']
    assert edited['candidates'][0]['_automated_evidence_stale']
    assert candidate['id'] not in edited['assessment']['ready_ids']
    with pytest.raises(Exception) as failure:
        publish_import(store, edited, [candidate['id']], {}, {}, 'e'*32, automated_acceptance=True)
    assert failure.value.status_code == 422


def test_short_youtube_download_retries_fresh_audio_and_keeps_rounded_tail(tmp_path, monkeypatch):
    calls, attempts = [], []
    source = {'kind': 'youtube', 'duration': 25, 'channels': 1,
              'url': 'https://www.youtube.com/watch?v=9L0HzzrE-ck'}
    monkeypatch.setattr(source_tools, 'ffmpeg_tool', lambda *_args, **_kw: 'ffmpeg')
    def run(command, **_kw):
        calls.append(command)
        if 'yt_dlp' in command:
            attempts.append(True)
            assert '--download-sections' not in command
            if len(attempts) == 1:
                raise source_tools.MediaToolError('youtube_media_denied', 'YouTube refused this media address.', '403 https://signed.invalid/private')
            wav(Path(command[command.index('--output')+1]).with_suffix('.wav'), 25.061)
        else:
            assert '-t' not in command
            wav(Path(command[-1]), 25.061)
        return ''
    monkeypatch.setattr(source_tools, 'run_process', run)
    result = source_tools.acquire_master(Path(sys.executable), source, tmp_path, 0, 25)
    assert len(attempts) == 2 and result['duration'] == 25.061
    assert result['acquisition'] == {'strategy': 'whole-short-audio', 'attempts': 2,
        'acquired_duration': 25.061, 'complete_stream': True, 'range_origin': 'source-zero'}
    diagnostic = (tmp_path / 'diagnostics' / 'download-attempt-1.txt').read_text('utf-8')
    assert '403' in diagnostic and 'signed.invalid' not in diagnostic


def test_partial_short_youtube_falls_back_to_whole_audio_and_local_crop(tmp_path, monkeypatch):
    commands = []
    monkeypatch.setattr(source_tools, 'ffmpeg_tool', lambda *_args, **_kw: 'ffmpeg')
    def run(command, **_kw):
        commands.append(command)
        if 'yt_dlp' in command:
            if '--download-sections' in command:
                raise source_tools.MediaToolError('network_transient', 'The connection was interrupted.')
            wav(Path(command[command.index('--output')+1]).with_suffix('.wav'), 25)
        else:
            assert '-ss' not in command
            assert command[command.index('-af')+1] == 'asettb=expr=1/sr,asetpts=N,atrim=start=5.000000000:end=15.000000000,asetpts=PTS-STARTPTS'
            assert command[command.index('-t')+1] == '10.000000000'
            wav(Path(command[-1]), 10)
        return ''
    monkeypatch.setattr(source_tools, 'run_process', run)
    result = source_tools.acquire_master(Path(sys.executable), {'kind': 'youtube', 'duration': 25,
        'url': 'https://www.youtube.com/watch?v=9L0HzzrE-ck'}, tmp_path, 5, 15)
    assert result['duration'] == 10 and result['source_offset'] == 5
    assert result['acquisition']['strategy'] == 'whole-short-audio' and len(commands) == 3


@pytest.mark.parametrize(('suffix', 'seconds'), [('?t=19.59', 19.59), ('?start=63', 63),
    ('#t=1h2m3s', 3723), ('?t=bad&start=8s', 8), ('?t=2m#t=4m', 120), ('?list=playlist', 0)])
def test_link_start_applies_to_prepare_unless_explicitly_overridden(suffix, seconds):
    url = 'https://youtu.be/igCzUJxCOgs' + suffix
    assert source_tools.youtube_start(url) == seconds
    assert (imports.PrepareImport(url=url).start or 0) == seconds
    assert imports.PrepareImport(url=url, start=0).start == 0
    assert imports.PrepareImport(url=url).url == 'https://www.youtube.com/watch?v=igCzUJxCOgs'


def test_youtube_zero_origin_crop_preserves_exact_pcm_frames(tmp_path, monkeypatch):
    import random
    # Wideband content makes a one-sample shift distinguishable.
    samples = random.Random(1234).randbytes(2 * 32000)
    monkeypatch.setattr(source_tools, '_ytdlp', lambda _: ['yt_dlp'])
    original = source_tools.run_process
    def download(command, **kwargs):
        if command[0] == 'yt_dlp':
            assert command[command.index('--download-sections')+1] == '*0.000000-1.837500'
            with wave.open(str(Path(command[command.index('--output')+1]).with_suffix('.wav')), 'wb') as out:
                out.setparams((1, 2, 16000, 0, 'NONE', ''))
                out.writeframes(samples)
            return ''
        return original(command, **kwargs)
    monkeypatch.setattr(source_tools, 'run_process', download)
    info = source_tools.acquire_master(None, {'kind':'youtube', 'duration':3700, 'channels':1,
        'url':'https://www.youtube.com/watch?v=igCzUJxCOgs'}, tmp_path, .3125, 1.5875)
    with wave.open(info['master_path']) as out:
        assert out.readframes(out.getnframes()) == samples[2*5000:2*25400]
    assert info['acquisition']['range_origin'] == 'source-zero'


def test_late_youtube_range_refuses_rebased_packets_without_full_download(tmp_path, monkeypatch):
    commands = []
    (tmp_path/'acquired.m4a').write_bytes(b'previous compressed source')
    (tmp_path/'download.pending').mkdir()
    (tmp_path/'download.pending'/'acquired.webm.part').write_bytes(b'interrupted download')
    monkeypatch.setattr(source_tools, '_ytdlp', lambda _: ['yt_dlp'])
    def download(command, **kwargs):
        commands.append(command)
        if command[0] == 'yt_dlp':
            wav(Path(command[command.index('--output')+1]).with_suffix('.wav'), 10)
            return ''
        return 'audio frame pts_time:0.000'
    monkeypatch.setattr(source_tools, 'run_process', download)
    with pytest.raises(source_tools.MediaToolError) as failed:
        source_tools.acquire_master(None, {'kind':'youtube','duration':4000,
            'url':'https://www.youtube.com/watch?v=igCzUJxCOgs'}, tmp_path, 450, 456)
    assert failed.value.reason_code == 'range_origin_unverified'
    assert commands[0][commands[0].index('--download-sections')+1] == '*448.000000-456.250000'
    assert len(commands) == 2 and not (tmp_path/'master.wav').exists()
    assert (tmp_path/'acquired.m4a').read_bytes() == b'previous compressed source'
    assert not (tmp_path/'download.pending').exists()


def test_rebased_youtube_excerpt_retries_using_bounded_zero_prefix(tmp_path, monkeypatch):
    commands = []
    monkeypatch.setattr(source_tools, '_ytdlp', lambda _: ['yt_dlp'])
    def download(command, **kwargs):
        if command[0] == 'yt_dlp':
            commands.append(command[command.index('--download-sections')+1])
            wav(Path(command[command.index('--output')+1]).with_suffix('.wav'), 10)
            return ''
        return 'audio frame pts_time:0.000'
    monkeypatch.setattr(source_tools, 'run_process', download)
    monkeypatch.setattr(source_tools, '_decode_audio',
                        lambda source, folder, media, start, end, acquisition, cancel, **opts:
                        {'source_offset': start, 'acquisition': acquisition})
    result = source_tools.acquire_master(None, {'kind': 'youtube', 'duration': 4000,
        'url': 'https://www.youtube.com/watch?v=igCzUJxCOgs'}, tmp_path, 120, 126)
    assert commands == ['*118.000000-126.250000', '*0.000000-126.250000']
    assert result == {'source_offset': 120, 'acquisition': {'strategy': 'selected-range', 'attempts': 2, 'range_origin': 'source-zero'}}


def test_prepare_cancel_during_authorized_install_and_retry_keep_consent(workspace, monkeypatch):
    from mymio_heart import voice_import_runtime
    app, store, value = workspace
    installed, installs = set(), []
    monkeypatch.setattr(voice_import_runtime, 'status', lambda _store, **_: {'packages_ready': 'packages' in installed,
        'models': [{'id': item, 'ready': True} for item in installed], 'installing': False})
    async def install(_app, model_ids, event, progress, *, import_id, import_limit):
        assert import_limit == 2
        installs.append(model_ids)
        if len(installs) == 1:
            while not event.is_set():
                await asyncio.sleep(.01)
            raise InterruptedError('Cancelled installation.')
        installed.update(['packages', *model_ids])
    monkeypatch.setattr(voice_import_runtime, 'prepare_for_import', install)
    monkeypatch.setattr(imports, 'inspect_youtube', lambda *_args, **_kw: {'kind': 'youtube', 'video_id': '9L0HzzrE-ck',
        'url': 'https://www.youtube.com/watch?v=9L0HzzrE-ck', 'title': 'Test', 'duration': 12})
    def acquire(_python, _source, folder, _first, _last, **_kw):
        wav(folder / 'master.wav')
        return {'master_path': str(folder / 'master.wav'), 'duration': 12}
    monkeypatch.setattr(imports, 'acquire_master', acquire)
    monkeypatch.setattr(value, '_analyse', lambda *_args, **_kw: _passing_analysis())
    with TestClient(app) as client:
        response = client.post('/api/voice-import/prepare', json={'url': 'https://youtu.be/9L0HzzrE-ck', 'install_missing': True})
        identifier = response.json()['id']
        for _ in range(100):
            if installs:
                break
            time.sleep(.01)
        assert installs
        assert client.post(f'/api/voice-import/imports/{identifier}/cancel').status_code == 202
        assert _wait_import(client, identifier)['status'] == 'cancelled'
        assert client.post(f'/api/voice-import/imports/{identifier}/retry').status_code == 202
        result = _wait_import(client, identifier)
        assert result['status'] == 'complete' and installs[:2] == [[], []] and len(installs) == 3
        assert set(installs[-1]) == {'silero-vad', 'yamnet', 'sherpa-diarization', 'whisper-base'}


def test_unavailable_youtube_does_not_download_acoustic_models(workspace, monkeypatch):
    from mymio_heart import voice_import_runtime
    app, _, _ = workspace
    calls = []
    monkeypatch.setattr(voice_import_runtime, 'status', lambda _, **_kwargs: {'packages_ready':True,'models':[]})
    async def install(*args, **kwargs):
        calls.append('models')
    def unavailable(*args, **kwargs):
        raise source_tools.MediaToolError('youtube_media_denied', 'This video is unavailable.')
    monkeypatch.setattr(voice_import_runtime, 'prepare_for_import', install)
    monkeypatch.setattr(imports, 'inspect_youtube', unavailable)
    with TestClient(app) as client:
        receipt = client.post('/api/voice-import/prepare', json={'url':'https://youtu.be/igCzUJxCOgs','install_missing':True})
        failed = _wait_import(client, receipt.json()['id'])
        assert failed['failure']['reason_code'] == 'youtube_media_denied' and calls == []


def test_prepare_ambiguous_youtube_requires_choice_without_acquiring(workspace, monkeypatch):
    from mymio_heart import voice_import_runtime
    app, _, _ = workspace
    monkeypatch.setattr(voice_import_runtime, 'status', _runtime_ready)
    source = {'kind': 'youtube', 'video_id': 'igCzUJxCOgs', 'title': 'Voice', 'duration': 22,
              'url': 'https://www.youtube.com/watch?v=igCzUJxCOgs', 'audio_track_version': 2,
              'audio_tracks': [{'index': 0, 'format_id': 'native', 'role': 'original'},
                               {'index': 1, 'format_id': 'dub', 'role': 'dubbed'}]}
    monkeypatch.setattr(imports, 'inspect_youtube', lambda *args, **kwargs: source)
    called = []
    monkeypatch.setattr(imports, 'acquire_master', lambda *_args, **_kwargs: called.append('download'))
    with TestClient(app) as client:
        receipt = client.post('/api/voice-import/prepare', json={'url': source['url']})
        assert receipt.status_code == 202
        identifier = receipt.json()['id']
        failed = _wait_import(client, identifier)
        assert failed['failure']['reason_code'] == 'source_track_selection_required'
        assert failed['source_id'] == failed['source']['id'] and len(failed['source']['audio_tracks']) == 2
        assert client.post(f'/api/voice-import/imports/{identifier}/retry').status_code == 409
        assert client.delete(f"/api/voice-import/sources/{failed['source_id']}").status_code == 409
        assert called == []


def test_reanalysis_reuses_matching_decoded_source_only(workspace, monkeypatch):
    from mymio_heart import voice_import_runtime
    app, _, value = workspace
    monkeypatch.setattr(voice_import_runtime, 'status', _runtime_ready)
    source = {'kind': 'youtube', 'video_id': 'igCzUJxCOgs', 'title': 'Voice', 'duration': 12.,
              'url': 'https://www.youtube.com/watch?v=igCzUJxCOgs'}
    monkeypatch.setattr(imports, 'inspect_youtube', lambda *args, **kwargs: source)
    acquisitions = []
    def acquire(_python, _source, folder, first, last, **_kwargs):
        acquisitions.append((first, last))
        target = folder/'master.wav'
        wav(target, last-first)
        return {'duration': last-first, 'source_offset': first, 'master_path': str(target),
                'sha256': hashlib.sha256(target.read_bytes()).hexdigest(),
                'acquisition': {'strategy': 'selected-range', 'range_origin': 'source-zero'}}
    monkeypatch.setattr(imports, 'acquire_master', acquire)
    monkeypatch.setattr(value, '_analyse', lambda *_args, **_kw: _passing_analysis())
    with TestClient(app) as client:
        first = client.post('/api/voice-import/prepare', json={'url': source['url']})
        original = _wait_import(client, first.json()['id'])
        assert original['status'] == 'complete'
        second = client.post('/api/voice-import/prepare', json={'source_id': original['source_id'],
                             'start': 0, 'end': 12, 'options': {'language': 'pl'}})
        repeated = _wait_import(client, second.json()['id'])
        assert repeated['status'] == 'complete' and repeated['acquisition']['reused_import_id'] == original['id']
        path = value.folder(original['id'])/'master.wav'
        with path.open('ab') as replacement:
            replacement.write(b'changed')
        # Only the tampered candidate remains, so a new copy must be acquired.
        assert client.delete(f"/api/voice-import/imports/{repeated['id']}").status_code == 200
        third = client.post('/api/voice-import/prepare', json={'source_id': original['source_id'], 'start': 0, 'end': 12})
        final = _wait_import(client, third.json()['id'])
        assert final['status'] == 'complete' and 'reused_import_id' not in final['acquisition']
        assert acquisitions == [(0, 12), (0, 12)]


@pytest.mark.parametrize('tampered', [False, True])
def test_offline_retry_reuses_only_verified_master(workspace, monkeypatch, tampered):
    from mymio_heart import voice_import_runtime
    app, _, manager = workspace
    calls = []
    monkeypatch.setattr(voice_import_runtime, 'status', _runtime_ready)
    def inspect(*args, **kwargs):
        calls.append('inspect')
        if calls.count('inspect') > 1:
            raise source_tools.MediaToolError('network_transient', 'The source is offline.')
        return {'kind':'youtube','video_id':'igCzUJxCOgs','title':'Voice','duration':22,
                'url':'https://www.youtube.com/watch?v=igCzUJxCOgs'}
    def acquire(_, source, folder, first, last, **kwargs):
        calls.append('decode')
        assert (first,last) == (10,22)
        p = folder/'master.wav'
        wav(p)
        return {'master_path':str(p),'sha256':hashlib.sha256(p.read_bytes()).hexdigest(),'source_offset':first,
                'duration':12,'acquisition':{'range_origin':'source-zero','strategy':'selected-range'}}
    def analyze(*args, **kwargs):
        calls.append('analyse')
        if calls.count('analyse') == 1:
            raise ValueError('Interrupted after decoding.')
        return _passing_analysis()
    monkeypatch.setattr(imports,'inspect_youtube',inspect)
    monkeypatch.setattr(imports,'acquire_master',acquire)
    monkeypatch.setattr(manager,'_analyse',analyze)
    with TestClient(app) as client:
        receipt = client.post('/api/voice-import/prepare',json={'url':'https://youtu.be/igCzUJxCOgs?t=10'})
        identifier = receipt.json()['id']
        assert _wait_import(client,identifier)['status'] == 'failed'
        if tampered:
            with (manager.folder(identifier)/'master.wav').open('ab') as f:
                f.write(b'changed')
        else:
            # With an intact master, neither a separate source record nor
            # another 256 MiB YouTube download reservation is required.
            source_id = manager.record(identifier)['source_id']
            (manager.root/'sources'/source_id/'source.json').unlink()
            disk = imports.shutil.disk_usage(manager.store.root)
            monkeypatch.setattr(imports.shutil,'disk_usage',lambda _:disk._replace(free=150*1024*1024))
        assert client.post(f'/api/voice-import/imports/{identifier}/retry').status_code == 202
        result = _wait_import(client,identifier)
        assert result['status'] == ('failed' if tampered else 'complete')
        assert calls == ['inspect','decode','analyse','inspect' if tampered else 'analyse']


def test_failed_job_registration_can_retry_same_request_and_cancel_orphan(workspace, monkeypatch):
    from mymio_heart import voice_import_runtime
    app, _, manager = workspace
    original = manager._job
    launches = []
    monkeypatch.setattr(voice_import_runtime,'status',_runtime_ready)
    def fail_create(*args, **kwargs):
        raise OSError('simulated transient ledger failure')
    monkeypatch.setattr(manager,'_job',fail_create)
    monkeypatch.setattr(manager,'_launch',lambda *args, **kwargs: launches.append(args[0]))
    body = {'url':'https://youtu.be/igCzUJxCOgs','request_id':'3'*32}
    with TestClient(app) as client:
        failed = client.post('/api/voice-import/prepare',json=body)
        assert failed.status_code == 503 and not manager.listing() and not launches
        monkeypatch.setattr(manager,'_job',original)
        receipt = client.post('/api/voice-import/prepare',json=body)
        assert receipt.status_code == 202 and launches == [receipt.json()['id']]
        stopped = client.post(f"/api/voice-import/imports/{receipt.json()['id']}/cancel")
        assert stopped.status_code == 202 and stopped.json()['status'] == 'cancelled'


def test_completed_import_survives_jobs_storage_failure_and_restart(workspace, monkeypatch):
    from mymio_heart import voice_import_runtime
    app, store, manager = workspace
    monkeypatch.setattr(voice_import_runtime, 'status', _runtime_ready)
    monkeypatch.setattr(imports,'inspect_youtube',lambda *a,**k:{'kind':'youtube','video_id':'igCzUJxCOgs',
        'title':'Source','duration':12,'url':'https://www.youtube.com/watch?v=igCzUJxCOgs'})
    def decode(_, source, folder, first, last, **kwargs):
        p = folder/'master.wav'
        wav(p)
        return {'master_path':str(p),'duration':12,'source_offset':first,'sha256':hashlib.sha256(p.read_bytes()).hexdigest()}
    original = manager._job
    def sync_job(row, **kwargs):
        if row['status'] == 'complete':
            raise OSError('simulated failure to persist final Jobs entry')
        return original(row,**kwargs)
    monkeypatch.setattr(imports,'acquire_master',decode)
    monkeypatch.setattr(manager,'_analyse',lambda *a,**k:_passing_analysis())
    monkeypatch.setattr(manager,'_job',sync_job)
    with TestClient(app) as client:
        receipt = client.post('/api/voice-import/prepare',json={'url':'https://youtu.be/igCzUJxCOgs'})
        record = _wait_import(client,receipt.json()['id'])
        assert record['status'] == 'complete' and not record.get('failure')
    job = next(j for j in store.data['jobs'] if j['id'] == record['job_id'])
    assert job['status'] != 'complete'
    recovered = imports.VoiceImportManager(store)
    assert recovered.record(record['id'])['status'] == 'complete'
    assert next(j for j in store.data['jobs'] if j['id'] == job['id'])['status'] == 'complete'


def test_assessment_rejects_unsupported_language_and_allows_only_explicit_fx(workspace):
    from mymio_heart.voice_import_assessment import assess_import, EVIDENCE_CHECKS
    _app, store, value = workspace
    record = ready(value)
    candidate = record['candidates'][0]
    evidence = {'checks': {key: True for key in EVIDENCE_CHECKS}, 'requires_review': True,
                'only_voice_effects_review': True, 'allow_voice_effects': True}
    candidate.update(classification='needs_review', analysis_evidence=evidence, voice_effects=True)
    assert candidate['id'] in assess_import(store, record)['ready_ids']
    record['options']['allow_voice_effects'] = False
    assert candidate['id'] not in assess_import(store, record)['ready_ids']
    record['options']['allow_voice_effects'] = True
    candidate['language_id'] = 'zz'
    assert candidate['id'] not in assess_import(store, record)['ready_to_test_ids']


@pytest.mark.parametrize('seconds', [.026, .06, .18, .2, .26, .28, .294])
def test_short_measured_speech_is_retained_without_rejecting_valid_samples(workspace, seconds):
    app, _store, value = workspace
    record = ready(value)
    before = Path(record['master_path']).read_bytes()
    result = _passing_analysis()
    result['candidates'].append({'id': 'short-word', 'start': 6, 'end': 6+seconds,
        'text': 'One.', 'speaker_id': 'persona-one', 'language_id': 'en', 'status': 'needs_review'})
    row = value._result(record, result)
    assert [item['id'] for item in row['candidates']] == ['candidate-one']
    assert not (value.folder(record['id']) / 'clips' / 'short-word.wav').exists()
    fragment = row['unreferenced_fragments'][0]
    assert fragment['id'] == 'short-word' and fragment['transcript'] == 'One.'
    assert fragment['source_start'] == 48 and fragment['duration'] == pytest.approx(seconds)
    assert not fragment['cloning_reference_eligible'] and not fragment['selected'] and not fragment['reviewed']
    assert row['extraction_summary']['unreferenced_fragment_count'] == 1
    assert Path(record['master_path']).read_bytes() == before
    value.save(row)
    with TestClient(app) as client:
        assert client.get('/api/voice-import/imports/import-one').json()['unreferenced_fragments'][0]['id'] == 'short-word'
        exported = client.get('/api/voice-import/imports/import-one/export')
        with zipfile.ZipFile(io.BytesIO(exported.content)) as archive:
            assert json.loads(archive.read('analysis.json'))['unreferenced_fragments'][0]['transcript'] == 'One.'
            assert archive.read('source/master.wav') == before


def test_explicit_worker_unreferenced_fragments_are_preserved(workspace):
    _app, _store, value = workspace
    record = ready(value)
    result = _passing_analysis()
    result['unreferenced_fragments'] = [{'id': 'word-fragment', 'start': 8, 'end': 8.26, 'text': 'One.',
        'speaker_id': 'persona-one', 'language_id': 'en', 'reason': 'Too short; retained in the parent recording.'}]
    row = value._result(record, result)
    assert len(row['candidates']) == 1 and len(row['unreferenced_fragments']) == 1
    assert row['unreferenced_fragments'][0]['reason'] == 'Too short; retained in the parent recording.'


@pytest.mark.parametrize('start,end', [(2, 1), (-.1, .2), (1, 99), (float('nan'), 5), (1, float('inf'))])
def test_invalid_measured_speech_still_rejects_normalization(workspace, start, end):
    _app, _store, value = workspace
    record = ready(value)
    result = _passing_analysis()
    result['candidates'][0].update(start=start, end=end)
    with pytest.raises(source_tools.MediaToolError) as failure:
        value._result(record, result)
    assert failure.value.reason_code == 'invalid_analysis_candidate'
    assert 'candidate-one' in str(failure.value) and 'raw result is kept' in str(failure.value)


def test_failed_normalization_retains_exact_worker_request_and_result(workspace, monkeypatch):
    app, _store, value = workspace
    record = ready(value)
    record.update(status='queued', source_offset=record['start'],
                  sha256=hashlib.sha256(Path(record['master_path']).read_bytes()).hexdigest())
    value.save(record)
    result = _passing_analysis()
    result['candidates'][0].update(start=1, end=99, text='PRIVATE_EXACT_TRANSCRIPT')
    def analyse(row, _event, **_kw):
        atomic_json(value.folder(row['id']) / 'worker-request.json', {'source_path': row['master_path'], 'options': row['options']})
        atomic_json(value.folder(row['id']) / 'worker-result.json', result)
        return result
    monkeypatch.setattr(value, '_analyse', analyse)
    with TestClient(app) as client:
        client.portal.call(value._run, record['id'], threading.Event(), 'analyse', {})
        failed = client.get('/api/voice-import/imports/import-one').json()
        assert failed['status'] == 'failed' and failed['failure']['reason_code'] == 'invalid_analysis_candidate'
        assert 'candidate-one' in failed['message'] and '98.000000s' in failed['message']
        assert 'PRIVATE_EXACT_TRANSCRIPT' not in failed['message']
    diagnostics = value.folder(record['id']) / 'diagnostics'
    request = list(diagnostics.glob('failed-*-worker-request.json'))
    output = list(diagnostics.glob('failed-*-worker-result.json'))
    assert len(request) == len(output) == 1
    assert json.loads(output[0].read_text('utf-8')) == result
    assert json.loads(request[0].read_text('utf-8'))['source_path'] == record['master_path']
    assert request[0].name.split('-worker')[0] == output[0].name.split('-worker')[0]
    assert Path(record['master_path']).is_file()


def test_review_accepts_all_34_provisional_groups_without_increasing_publish_limits(workspace):
    app, _store, value = workspace
    record = ready(value)
    record['personas'].extend({'id': f'suggested-{index}', 'name': f'Persona {index+2}'} for index in range(33))
    assert len(record['personas']) == 34
    value.save(record)
    with TestClient(app) as client:
        payload = review_payload(record, reviewed=True)
        response = client.put('/api/voice-import/imports/import-one/review', json=payload)
        assert response.status_code == 200, response.text
        assert len(response.json()['personas']) == 34
        assert response.json()['candidates'][0]['reviewed']
        payload['revision'] = response.json()['revision']
        payload['personas'] = [{'id': f'group-{index}', 'name': f'Persona {index}'} for index in range(257)]
        oversized = client.put('/api/voice-import/imports/import-one/review', json=payload)
        assert oversized.status_code == 422
        assert value.record('import-one')['revision'] == response.json()['revision']


@pytest.mark.parametrize('url', ['http://youtube.com/watch?v=dQw4w9WgXcQ', 'https://youtube.com.evil.test/watch?v=dQw4w9WgXcQ',
    'https://user:secret@youtube.com/watch?v=dQw4w9WgXcQ', 'https://youtube.com/playlist?list=abc',
    'https://127.0.0.1/watch?v=dQw4w9WgXcQ', 'https://youtube.com/watch?v=bad;whoami'])
def test_only_canonical_single_video_links_reach_downloader(url):
    with pytest.raises(ValueError):
        youtube_url(url)


@pytest.mark.parametrize('url', ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=ignored',
    'https://youtu.be/dQw4w9WgXcQ?t=42', 'https://youtube.com/shorts/dQw4w9WgXcQ'])
def test_supported_links_discard_untrusted_query_and_normalize_identifier(url):
    assert youtube_url(url) == ('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'dQw4w9WgXcQ')


def test_range_limit_is_selected_range_not_entire_video():
    check_range({'duration': 10000}, 900, 1260)
    for start, end in [(0, 361), (1, 1), (-1, 10), (9999, 10001), (0, float('inf'))]:
        with pytest.raises(ValueError):
            check_range({'duration': 10000}, start, end)


def test_lossless_frame_cut_preserves_master_and_source_frame_boundaries(tmp_path):
    source, output = tmp_path / 'source.wav', tmp_path / 'clip.wav'
    wav(source)
    before = source.read_bytes()
    first, last = cut_wav(source, output, 1.00001, 4.00002)
    assert source.read_bytes() == before
    assert first == 1 and last == 4
    with wave.open(str(output)) as result:
        assert result.getnframes() == 48000 and result.getframerate() == 16000


def test_read_routes_do_not_create_recordings_or_leak_private_paths(workspace):
    app, store, manager = workspace
    record = ready(manager)
    before = deepcopy(store.data)
    with TestClient(app) as client:
        response = client.get('/api/voice-import/imports/' + record['id'])
        assert response.status_code == 200
        value = response.json()
        assert str(store.root) not in response.text and 'master_path' not in value and '_directory' not in value
        assert value['candidates'][0]['transcript'] == 'Cześć wszystkim.'
        assert value['whole_source_clean'] is True
        assert value['candidates'][0]['source_start'] == 43
        assert len(value['personas']) == 1
        assert client.get('/api/voice-import/imports').json()['imports'][0]['id'] == record['id']
    assert store.data == before


def test_overlap_cannot_be_approved_by_forging_persona_or_classification(workspace):
    app, store, manager = workspace
    record = ready(manager)
    record['overlaps'] = [{'start': 2, 'end': 3}]
    manager.save(record)
    payload = review_payload(record, reviewed=True, selected=True)
    with TestClient(app) as client:
        response = client.put('/api/voice-import/imports/import-one/review', json=payload)
        assert response.status_code == 200
        candidate = response.json()['candidates'][0]
        assert candidate['classification'] == 'mixed' and candidate['selected'] is False and candidate['persona_id'] is None
        payload['candidates'][0]['classification'] = 'suggested_clean'
        assert client.put('/api/voice-import/imports/import-one/review', json=payload).status_code == 422


def test_review_can_merge_personas_and_preserves_explicit_mixed_language(workspace):
    app, store, manager = workspace
    record = ready(manager)
    payload = review_payload(record, language_id='mixed')
    payload['personas'] = [{'id': 'merged', 'name': 'My character'}]
    for row in payload['candidates']:
        row['persona_id'] = 'merged'
    with TestClient(app) as client:
        response = client.put('/api/voice-import/imports/import-one/review', json=payload)
        assert response.status_code == 200
        assert response.json()['candidates'][0]['language_id'] == 'mixed'
        assert all(row['persona_id'] == 'merged' for row in response.json()['candidates'])
        assert client.put('/api/voice-import/imports/import-one/review', json=payload).status_code == 409


def test_bad_later_review_row_does_not_mutate_prior_audio_or_metadata(workspace):
    app, store, manager = workspace
    record = ready(manager)
    path = Path(record['candidates'][0]['path'])
    before, saved = path.read_bytes(), (manager.folder(record['id']) / 'import.json').read_bytes()
    payload = review_payload(record, start=2, end=6)
    payload['candidates'][1]['end'] = 99
    with TestClient(app) as client:
        assert client.put('/api/voice-import/imports/import-one/review', json=payload).status_code == 422
    assert path.read_bytes() == before
    assert (manager.folder(record['id']) / 'import.json').read_bytes() == saved
    assert not list((manager.folder(record['id']) / 'clips').glob('*.r*.wav'))


def test_adjusting_bounds_writes_new_audio_and_keeps_source_timestamps(workspace):
    app, store, manager = workspace
    record = ready(manager)
    path = Path(record['candidates'][0]['path'])
    before = path.read_bytes()
    with TestClient(app) as client:
        response = client.put('/api/voice-import/imports/import-one/review', json=review_payload(record, start=2, end=6, transcript='Dokładny tekst.', reviewed=True))
        assert response.status_code == 200
        row = response.json()['candidates'][0]
        assert row['source_start'] == 44 and row['source_end'] == 48
        assert row['transcript'] == 'Dokładny tekst.'
        assert row['reviewed'] is False
        assert row['classification'] == 'needs_review'
        assert row['quality']['measurement_scope'] == 'current_clip'
        assert row['language_confidence'] is None
        response = client.get(row['audio_url'])
        assert response.status_code == 200
        with wave.open(io.BytesIO(response.content)) as audio:
            assert audio.getnframes() == 64000
    assert path.read_bytes() == before
    assert manager.record('import-one')['candidates'][0]['path'] != str(path)


def test_export_groups_actual_reviewed_audio_by_persona_and_language(workspace):
    app, store, manager = workspace
    record = ready(manager)
    with TestClient(app) as client:
        source_export = client.get('/api/voice-import/imports/import-one/export')
        assert source_export.status_code == 200
        with zipfile.ZipFile(io.BytesIO(source_export.content)) as archive:
            assert archive.read('samples.jsonl').strip() == b''
            assert 'source/master.wav' in archive.namelist()
        response = client.put('/api/voice-import/imports/import-one/review', json=review_payload(record, selected=True, reviewed=True))
        assert response.status_code == 200
        response = client.get('/api/voice-import/imports/import-one/export')
        assert response.status_code == 200
        with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
            assert 'speaker-one/pl/sample-one.wav' in archive.namelist()
            assert 'source/master.wav' in archive.namelist()
            assert 'passages/speaker-one/passage-0001.wav' in archive.namelist()
            assert 'sentences/speaker-one/sentence-one.wav' in archive.namelist()
            assert 'source-assets.json' in archive.namelist()
            row = json.loads(archive.read('samples.jsonl').decode('utf-8').strip())
            assert row['text'] == 'Cześć wszystkim.' and row['source_start'] == 43
    assert not store.data['references'] and not store.data['profiles']
    assert not list((manager.root / 'exports').glob('*.zip'))


def test_audio_endpoint_rejects_unowned_paths(workspace, tmp_path):
    app, store, manager = workspace
    record = ready(manager)
    outside = tmp_path / 'other.wav'
    wav(outside)
    record['candidates'][0]['path'] = str(outside)
    manager.save(record)
    with TestClient(app) as client:
        assert client.get('/api/voice-import/imports/import-one/audio?kind=candidate&id=sample-one').status_code == 422


def test_restart_marks_only_own_active_work_interrupted(workspace):
    app, store, manager = workspace
    record = ready(manager)
    record['status'] = 'running'
    manager.save(record)
    before = deepcopy(store.data)
    recovered = imports.VoiceImportManager(store)
    assert recovered.record(record['id'])['status'] == 'failed'
    assert recovered.record(record['id'])['master_path'] == record['master_path']
    assert store.data == before


def test_owned_process_cancellation_waits_for_shutdown():
    cancelled = threading.Event()
    timer = threading.Timer(.25, cancelled.set)
    timer.start()
    started = time.monotonic()
    try:
        with pytest.raises(ImportCancelled):
            run_process([sys.executable, '-c', 'import time; time.sleep(30)'], timeout=5, cancel=cancelled)
    finally:
        timer.cancel()
    assert time.monotonic()-started < 5


def test_owned_process_timeout_and_output_budget_are_enforced():
    with pytest.raises(TimeoutError):
        run_process([sys.executable, '-c', 'import time; time.sleep(30)'], timeout=.2)
    with pytest.raises(ValueError, match='too much'):
        run_process([sys.executable, '-c', 'print("x"*1000)'], timeout=5, max_output=50)


def test_start_idempotency_and_cancelled_queue_never_runs_analysis(workspace, monkeypatch):
    app, store, manager = workspace
    source = {'id': 'source', 'kind': 'upload', 'duration': 600, 'title': 'Long local file'}
    atomic_json(manager.root / 'sources' / source['id'] / 'source.json', source)
    called = []
    monkeypatch.setattr(manager, '_analyse', lambda *args, **kwargs: called.append(True))
    async def exercise():
        await manager.slots.acquire()
        try:
            payload = imports.StartImport(source_id='source', start=100, end=300, request_id='a'*32)
            row = manager.start(payload)
            assert row['warnings'] and manager.start(payload)['id'] == row['id']
            assert len(store.data['jobs']) == 1
            with pytest.raises(Exception):
                manager.start(imports.StartImport(source_id='source', start=100, end=301, request_id='a'*32))
            await manager.cancel(row['id'])
        finally:
            manager.slots.release()
        await asyncio.gather(*list(manager.tasks.values()))
        assert manager.record(row['id'])['status'] == 'cancelled'
        assert store.data['jobs'][0]['status'] == 'cancelled'
        assert not called
    asyncio.run(exercise())


def test_remove_import_keeps_saved_voices_and_original_uploaded_source(workspace):
    app, store, manager = workspace
    record = ready(manager)
    store.data['references'].append({'id': 'existing-reference'})
    store.data['profiles'].append({'id': 'existing-profile'})
    with TestClient(app) as client:
        response = client.delete('/api/voice-import/imports/import-one')
        assert response.status_code == 200 and response.json()['saved_voices_kept'] is True
    assert store.data['references'] == [{'id': 'existing-reference'}]
    assert store.data['profiles'] == [{'id': 'existing-profile'}]
    assert not manager.folder(record['id']).exists()


def test_bundled_ffmpeg_inspects_m4a_without_requiring_ffprobe(tmp_path, monkeypatch):
    source, compressed = tmp_path / 'source.wav', tmp_path / 'source.m4a'
    wav(source, 2)
    binary = source_tools.ffmpeg_tool('ffmpeg')
    run_process([binary, '-v', 'error', '-y', '-i', str(source), '-c:a', 'aac', str(compressed)])
    original = source_tools.ffmpeg_tool
    monkeypatch.setattr(source_tools, 'ffmpeg_tool', lambda name, **kwargs: None if name == 'ffprobe' else original(name, **kwargs))
    result = source_tools.inspect_media(compressed)
    assert 1.9 <= result['duration'] <= 2.1
    assert result['codec'] == 'aac' and result['sample_rate'] == 16000 and result['channels'] == 1


def test_local_multi_track_defaults_and_partial_ranges_use_source_clock(workspace,tmp_path,monkeypatch):
    import random
    from mymio_heart import voice_import_runtime
    app, _, manager = workspace
    source = tmp_path/'delayed.mkv'
    early, late = tmp_path/'early.wav', tmp_path/'late.wav'
    rate = 16000
    wav(early, 4)
    samples = random.Random(58).randbytes(2*rate*2)
    with wave.open(str(late),'wb') as out:
        out.setparams((1,2,rate,0,'NONE',''))
        out.writeframes(samples)
    ffmpeg = source_tools.ffmpeg_tool('ffmpeg')
    run_process([ffmpeg,'-nostdin','-v','error','-f','lavfi','-i','color=s=64x64:r=10:d=6',
                 '-i',str(early),'-itsoffset','1.5','-i',str(late),'-map','0:v','-map','1:a','-map','2:a',
                 '-c:v','libx264','-c:a','copy',str(source)])
    monkeypatch.setattr(source_tools,'ffmpeg_tool',lambda name, **kw: ffmpeg if name=='ffmpeg' else None)
    monkeypatch.setattr(voice_import_runtime,'status',_runtime_ready)
    monkeypatch.setattr(manager,'_analyse',lambda *args, **kwargs:{'candidates':[]})
    with TestClient(app) as client:
        response = client.post('/api/voice-import/sources/upload',files={'file':('two.mkv',source.read_bytes())})
        assert response.status_code == 201, response.text
        inspected = response.json()
        bounds = [(row['start_time'],row['end_time']) for row in inspected['audio_tracks']]
        assert inspected['duration']==6 and bounds==[(0.,4.),(1.5,3.5)]
        legacy = manager.source(inspected['id'])
        for field in ('audio_tracks','track_timing_version','audio_start','audio_end'):
            legacy.pop(field,None)
        atomic_json(manager.root/'sources'/inspected['id']/'source.json',legacy)
        for choice,expected in [({},(1.5,3.5)),({'start':0,'end':6},(1.5,3.5)),({'start':2.,'end':2.75},(2.,2.75))]:
            result = client.post('/api/voice-import/prepare',json={'source_id':inspected['id'],'audio_track':1,**choice})
            detail = _wait_import(client,result.json()['id'])
            assert detail['status']=='complete',detail['message']
            assert (detail['start'],detail['end'])==expected and detail['source_offset']==expected[0]
            assert detail['source']['audio_start']==1.5 and detail['source']['audio_end']==3.5
            assert manager.source(inspected['id'])['audio_tracks'][1]['end_time']==3.5
            assert any('audio track' in item for item in detail['warnings'])
            with wave.open(str(manager.folder(detail['id'])/'master.wav')) as master:
                first,last=[2*round((t-1.5)*rate) for t in expected]
                assert master.readframes(master.getnframes()) == samples[first:last]


def test_actual_upload_range_decode_job_and_audio_review_without_publishing(workspace, tmp_path, monkeypatch):
    app, store, manager = workspace
    source = tmp_path / 'original.wav'
    wav(source)
    before = source.read_bytes()
    def analysis(record, event, **kwargs):
        assert Path(record['master_path']).is_file()
        return {'whole_source_clean': True, 'clean_regions': [{'start': 0, 'end': 9}],
                'candidates': [{'id': 'speech', 'start': 0, 'end': 8, 'parent_start': 0, 'parent_end': 9,
                                'text': 'Dokładny polski tekst.', 'language_id': 'pl', 'speaker_id': 'persona-1',
                                'status': 'suggested_clean', 'recommended': True}], 'waveform': [.1]*100}
    monkeypatch.setattr(manager, '_analyse', analysis)
    with TestClient(app) as client:
        response = client.post('/api/voice-import/sources/upload', files={'file': ('polski.wav', before, 'audio/wav')})
        assert response.status_code == 201, response.text
        assert '_path' not in response.json()
        source_id = response.json()['id']
        response = client.post('/api/voice-import/imports', json={'source_id': source_id, 'start': 1.5, 'end': 10.5})
        assert response.status_code == 202, response.text
        identifier = response.json()['id']
        for _ in range(100):
            record = client.get('/api/voice-import/imports/' + identifier).json()
            if record['status'] not in imports.ACTIVE:
                break
            time.sleep(.05)
        assert record['status'] == 'complete', record
        assert record['whole_source_clean'] is True
        assert record['candidates'][0]['source_start'] == 1.5
        assert record['candidates'][0]['source_end'] == 9.5
        assert client.get(record['candidates'][0]['audio_url']).status_code == 200
        assert store.data['jobs'][0]['status'] == 'complete'
        assert not store.data['references'] and not store.data['profiles']
    assert source.read_bytes() == before


def test_runtime_install_and_missing_selected_model_block_before_new_job(workspace, monkeypatch):
    app, store, manager = workspace
    from mymio_heart import voice_import_runtime
    state = {'installing': True, 'packages_ready': True, 'models': []}
    monkeypatch.setattr(voice_import_runtime, 'status', lambda _, **_kwargs: state)
    with pytest.raises(Exception, match='installed'):
        REAL_READY(manager, imports.Options(asr_model='tiny').model_dump())
    state['installing'] = False
    with pytest.raises(Exception) as error:
        REAL_READY(manager, imports.Options(asr_model='tiny').model_dump())
    assert error.value.status_code == 409 and 'whisper-tiny' in error.value.detail['missing_models']
    assert not store.data['jobs']


def test_removing_an_import_keeps_a_source_used_by_another_import(workspace):
    app, store, manager = workspace
    record = ready(manager)
    source_folder = manager.root / 'sources' / record['source_id']
    source_folder.mkdir(parents=True)
    marker = source_folder / 'source.bin'
    marker.write_bytes(b'owned source')
    other = {**record, 'id': 'other-import'}
    manager.save(other)
    result = manager.remove(record['id'])
    assert result['source_removed'] is False and marker.read_bytes() == b'owned source'
    result = manager.remove(other['id'])
    assert result['source_removed'] is True and not source_folder.exists()


def test_upload_retries_reuse_content_source_without_duplicate_large_files(workspace, tmp_path, monkeypatch):
    app, store, manager = workspace
    source = tmp_path / 'speech.wav'
    wav(source, 1)
    with TestClient(app) as client:
        first = client.post('/api/voice-import/sources/upload', files={'file': ('speech.wav', source.read_bytes(), 'audio/wav')})
        monkeypatch.setattr(imports, 'MAX_SOURCE_RECORDS', 1)
        second = client.post('/api/voice-import/sources/upload', files={'file': ('renamed.wav', source.read_bytes(), 'audio/wav')})
        assert first.status_code == second.status_code == 201
        assert first.json()['id'] == second.json()['id']
        wav(source, 2)
        assert client.post('/api/voice-import/sources/upload',
            files={'file':('new.wav', source.read_bytes(),'audio/wav')}).status_code == 409
    assert len(list((manager.root / 'sources').glob('*/source.bin'))) == 1


def test_all_three_audio_levels_are_materialized_and_whole_clean_master_is_reused(workspace):
    app, store, manager = workspace
    record = ready(manager)
    assert record['clean_regions'][0]['path'] == record['master_path']
    with TestClient(app) as client:
        for collection in ('clean_regions', 'passages', 'sentences'):
            response = client.get(record[collection][0]['audio_url'])
            assert response.status_code == 200
            with wave.open(io.BytesIO(response.content)) as audio:
                assert audio.getnframes() > 0


def test_concurrent_exports_own_separate_archives_and_block_source_removal(workspace, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    app, store, manager = workspace
    record = ready(manager)
    row = record['candidates'][0]
    row.update(selected=True, reviewed=True)
    manager.save(record)
    entered, release = threading.Event(), threading.Event()
    original = imports.zipfile.ZipFile
    def gated(*args, **kwargs):
        if args and str(args[0]).endswith('.pending.zip'):
            entered.set()
            assert release.wait(5)
        return original(*args, **kwargs)
    monkeypatch.setattr(imports.zipfile, 'ZipFile', gated)
    with TestClient(app) as client, ThreadPoolExecutor(max_workers=2) as executor:
        first = executor.submit(client.get, '/api/voice-import/imports/import-one/export')
        second = executor.submit(client.get, '/api/voice-import/imports/import-one/export')
        assert entered.wait(5)
        assert client.delete('/api/voice-import/imports/import-one').status_code == 409
        release.set()
        for future in (first, second):
            response = future.result(10)
            assert response.status_code == 200
            with original(io.BytesIO(response.content)) as archive:
                assert 'samples.jsonl' in archive.namelist()
    assert not list((manager.root / 'exports').glob('*.zip'))
    assert not manager.exporting['import-one']


def test_changed_boundaries_drop_stale_word_and_language_evidence(workspace):
    app, store, manager = workspace
    record = ready(manager)
    row = record['candidates'][0]
    row.update(words=[{'start': 1, 'end': 2, 'word': 'removed'}, {'start': 3, 'end': 4, 'word': 'kept'},
                      {'start': 4.9, 'end': 5.5, 'word': 'partly_cut'}],
               language_spans=[{'start': 1, 'end': 4, 'language_id': 'pl'}, {'start': 5.5, 'end': 7, 'language_id': 'en'}],
               language_confidence=.99, quality={'rms_dbfs': -999, 'dc_offset': 99}, reviewed=True)
    manager.save(record)
    updated = manager.review(record['id'], imports.Review(**review_payload(record, start=2.5, end=5, reviewed=True)))
    candidate = updated['candidates'][0]
    assert candidate['reviewed'] is False and candidate['words'] == [{'start': 3, 'end': 4, 'word': 'kept'}]
    assert candidate['language_spans'] == [{'start': 2.5, 'end': 4, 'language_id': 'pl'}]
    assert candidate['quality']['rms_dbfs'] > -999 and abs(candidate['quality']['dc_offset']) < 1
    assert any('Boundaries changed' in reason for reason in candidate['reasons'])


def test_selected_channel_reference_and_published_voice_do_not_cancel(workspace):
    from mymio_heart.voice_import_publish import publish_import
    import array
    app, store, manager = workspace
    record = ready(manager)
    master = Path(record['master_path'])
    with wave.open(str(master), 'wb') as output:
        output.setparams((2, 2, 16000, 0, 'NONE', 'not compressed'))
        output.writeframes(struct.pack('<hhhh', 4000, -4000, -4000, 4000) * (16000*12//2))
    immutable = master.read_bytes()
    row = manager._result(record, {'channel_analysis': {'method': 'single-channel', 'channel': 0, 'correlation': -1},
        'candidates': [{'id': 'single-channel', 'start': 1, 'end': 5, 'parent_start': 0, 'parent_end': 8,
                        'speaker_id': 'persona-one', 'text': 'Dokładny tekst.', 'language_id': 'pl', 'status': 'suggested_clean'}]})
    candidate = row['candidates'][0]
    candidate.update(reviewed=True, selected=True)
    result = publish_import(store, row, [candidate['id']], {'persona-one': 'Phase-safe voice'}, {'persona-one': 'pl'}, 'a'*32)
    saved = store.find('references', result['references'][0]['id'])
    with wave.open(saved['path']) as audio:
        assert audio.getnchannels() == 1
        values = array.array('h', audio.readframes(audio.getnframes()))
        assert max(map(abs, values)) == 4000
    assert master.read_bytes() == immutable


def test_large_native_working_set_rejects_before_job_admission(workspace, monkeypatch):
    from collections import namedtuple
    app, store, manager = workspace
    source = {'id': 'huge', 'kind': 'upload', 'duration': 360, 'sample_rate': 192000, 'channels': 2}
    atomic_json(manager.root / 'sources' / 'huge' / 'source.json', source)
    usage = namedtuple('usage', 'total used free')
    monkeypatch.setattr(imports.shutil, 'disk_usage', lambda _: usage(2_000_000_000, 1_800_000_000, 200_000_000))
    assert manager.working_set(source, 360) > 1_500_000_000
    with pytest.raises(Exception) as error:
        manager.start(imports.StartImport(source_id='huge', start=0, end=360))
    assert error.value.status_code == 507
    assert not store.data['jobs'] and not manager.listing()


def test_unused_source_delete_and_quota_keep_used_source_protected(workspace, tmp_path, monkeypatch):
    app, store, manager = workspace
    record = ready(manager)
    folder = manager.root / 'sources' / record['source_id']
    folder.mkdir(parents=True)
    atomic_json(folder / 'source.json', {'id': record['source_id'], 'kind': 'upload', 'created_at': '2026-11-13'})
    (folder / 'source.bin').write_bytes(b'12345')
    monkeypatch.setattr(imports, 'MAX_SOURCE_UPLOAD_BYTES', 4)
    with TestClient(app) as client:
        assert client.get('/api/voice-import/sources').json()['sources'][0]['in_use'] is True
        assert client.delete('/api/voice-import/sources/' + record['source_id']).status_code == 409
        response = client.post('/api/voice-import/sources/upload', files={'file': ('test.wav', b'123', 'audio/wav')})
        assert response.status_code == 409
        assert len(list((manager.root / 'sources').glob('*/source.bin'))) == 1
        assert client.delete('/api/voice-import/imports/import-one').status_code == 200
        assert not folder.exists()


def test_private_preview_cancellation_joins_native_worker_before_reference_cleanup(workspace):
    from types import SimpleNamespace
    from mymio_heart.voice_import_publish import preview_import
    from mymio_heart.engine import SpeechCancelled, _private_references
    from mymio_heart.speech_scheduler import SpeechScheduler
    app, store, manager = workspace
    record = ready(manager)
    entered, stopped = threading.Event(), threading.Event()
    observed = {}
    class Native:
        def synthesize(self, text, reference_id, checkpoint_id, speed, generation, *, cancelled, align_words):
            reference = _private_references.get()[reference_id]
            observed['path'] = Path(reference['path'])
            assert observed['path'].is_file() and generation['num_step'] == 16
            entered.set()
            while not cancelled.wait(.01):
                pass
            assert observed['path'].is_file(), 'Cleanup must wait until native inference releases its input.'
            stopped.set()
            raise SpeechCancelled('Cancelled test native worker')
    before = store.path.read_bytes()
    async def exercise():
        application = SimpleNamespace(state=SimpleNamespace(store=store, engine=Native(),
            synthesis_slots=asyncio.Semaphore(1), engine_access=asyncio.Lock()))
        application.state.speech_scheduler = SpeechScheduler(application.state.engine_access)
        task = asyncio.create_task(preview_import(application, record, 'sample-one', 'Prywatny test anulowania.'))
        assert await asyncio.to_thread(entered.wait, 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    asyncio.run(exercise())
    assert stopped.is_set() and not observed['path'].exists()
    assert store.path.read_bytes() == before
    assert not store.data['references'] and not store.data['profiles']


def test_opt_in_preview_checks_the_exact_owned_wav_after_speech_releases_engine(workspace, monkeypatch):
    from mymio_heart import voice_import_preview_measurement
    from mymio_heart.engine import _private_references
    from mymio_heart.speech_scheduler import SpeechScheduler
    app, store, manager = workspace
    record = ready(manager)
    observed = {}

    def render(text, reference_id, checkpoint_id, speed, generation, **kwargs):
        observed['engine'] = checkpoint_id, generation
        observed['reference'] = Path(_private_references.get()[reference_id]['path'])
        observed['reference_bytes'] = observed['reference'].read_bytes()
        identifier = 'f' * 32
        wav(store.file('audio', identifier, 'wav'), seconds=2)
        return {'id': identifier, 'audio_url': f'/api/audio/{identifier}.wav'}

    async def measure(owner, folder, result, reference, text, language, cancel):
        assert owner is manager and not app.state.engine_access.locked()
        assert reference == observed['reference'] and reference.read_bytes() == observed['reference_bytes']
        assert text == 'Cześć, to mój test.' and language == 'pl'
        assert store.file('audio', result['id'], 'wav').is_file() and not cancel.is_set()
        observed['checked'] = result['checkpoint_id']
        return {'status': 'complete', 'recognition': {'exact_normalized_match': True}}

    monkeypatch.setattr(voice_import_preview_measurement, 'measure_import_preview', measure)
    with TestClient(app) as client:
        async def initialize():
            from types import SimpleNamespace
            app.state.engine = SimpleNamespace(synthesize=render)
            app.state.engine_access = asyncio.Lock()
            app.state.synthesis_slots = asyncio.Semaphore(1)
            app.state.speech_scheduler = SpeechScheduler(app.state.engine_access)
        client.portal.call(initialize)
        url = f"/api/voice-import/imports/{record['id']}/preview"
        payload = {'candidate_id': 'sample-one', 'text': 'Cześć, to mój test.'}
        plain = client.post(url, json=payload)
        assert plain.status_code == 200 and 'measurement' not in plain.json() and 'checked' not in observed
        assert plain.json()['checkpoint_id'] == 'omnivoice' and plain.json()['generation_steps'] == 16
        response = client.post(url, json={**payload, 'measure': True})
        assert response.status_code == 200, response.text
        assert response.json()['measurement'] == {'status': 'complete', 'recognition': {'exact_normalized_match': True}}
        assert observed['checked'] == 'omnivoice'
        fish = client.post(url, json={**payload, 'checkpoint_id': 'fish-drama3', 'seed': 101, 'measure': True})
        assert fish.status_code == 200, fish.text
        result = fish.json()
        assert result['checkpoint_id'] == 'fish-drama3' and result['generation_steps'] is None
        assert observed['engine'] == ('fish-drama3', {'language_id': 'pl', 'seed': 101})
        unknown = client.post(url, json={**payload, 'checkpoint_id': 'unknown-engine'})
        assert unknown.status_code == 422
    assert observed['checked'] == 'fish-drama3' and not observed['reference'].exists()


def test_partial_publication_persists_both_batches_and_replays_old_revision(workspace):
    app, store, manager = workspace
    record = ready(manager)
    left, right = record['candidates']
    record['personas'].append({'id': 'other', 'name': 'Second speaker'})
    right['persona_id'] = 'other'
    for candidate in (left, right):
        candidate.update(reviewed=True, selected=True)
    manager.save(record)
    url = '/api/voice-import/imports/' + record['id']
    with TestClient(app) as client:
        first = {'request_id': '1'*32, 'revision': record['revision'], 'selected_ids': [left['id']]}
        response = client.post(url+'/publish', json=first)
        assert response.status_code == 200, response.text
        first_id = response.json()['profiles'][0]['id']
        # A later saved review is independent of the previously published speaker.
        current = manager.record(record['id'])
        current['revision'] += 1
        manager.save(current)
        second = {**first, 'request_id': '2'*32, 'revision': current['revision'], 'selected_ids': [right['id']],
                  'checkpoint_id': 'fish-drama3'}
        response = client.post(url+'/publish', json=second)
        assert response.status_code == 200, response.text
        second_id = response.json()['profiles'][0]['id']
        assert response.json()['profiles'][0]['checkpoint_id'] == 'fish-drama3'
        assert first_id != second_id
        replay = client.post(url+'/publish', json=first)
        assert replay.status_code == 200 and replay.json()['reused']
        conflict = client.post(url+'/publish', json={**second, 'request_id': '3'*32})
        assert conflict.status_code == 409
        history = client.get(url).json()['publication']
        assert history['profile_ids'] == [first_id, second_id]
        assert history['candidate_ids'] == sorted([left['id'], right['id']])
        assert [batch['request_id'] for batch in history['batches']] == [first['request_id'], second['request_id']]
        assert history['request_id'] == second['request_id']
        assert len(store.data['references']) == len(store.data['profiles']) == 2
        # An older workspace may only remember the most recent batch.
        current = manager.record(record['id'])
        current['publication'] = {'request_id': second['request_id'], 'profile_ids': [second_id]}
        manager.save(current)
        recovered = client.get(url).json()['publication']
        assert set(recovered['profile_ids']) == {first_id, second_id}
        assert recovered['candidate_ids'] == history['candidate_ids']


@pytest.mark.parametrize('queued', [True, False])
def test_private_preview_http_disconnect_releases_reservation(workspace, queued):
    from mymio_heart.engine import SpeechCancelled
    from mymio_heart.speech_scheduler import SpeechScheduler
    app, store, manager = workspace
    ready(manager)
    native_entered, stopped = threading.Event(), threading.Event()
    class Native:
        def synthesize(self, *args, cancelled, **kwargs):
            native_entered.set()
            if not cancelled.wait(3):
                raise AssertionError('The disconnected client left inference running.')
            stopped.set()
            raise SpeechCancelled('stopped')

    async def exercise():
        server = app.state
        server.engine = Native()
        server.synthesis_slots, server.engine_access = asyncio.Semaphore(1), asyncio.Lock()
        server.speech_scheduler = SpeechScheduler(server.engine_access)
        if queued:
            await server.engine_access.acquire()
        body = json.dumps({'candidate_id':'sample-one','text':'Test kontrolny.'}).encode()
        http_request = asyncio.Queue()
        await http_request.put({'type':'http.request','body':body,'more_body':False})
        scope = {'type':'http','asgi':{'version':'3.0'},'http_version':'1.1','method':'POST',
                 'path':'/api/voice-import/imports/import-one/preview','query_string':b'',
                 'headers':[(b'content-type',b'application/json')],'scheme':'http','root_path':''}
        replies = []
        async def send(message):
            replies.append(message)
        task = asyncio.create_task(app(scope,http_request.get,send))
        try:
            async with asyncio.timeout(4):
                while not (server.synthesis_slots.locked() if queued else native_entered.is_set()):
                    await asyncio.sleep(.005)
            await http_request.put({'type':'http.disconnect'})
            await asyncio.wait_for(task, 2)
            assert replies[0]['status'] == 499
            assert manager.previewing.get('import-one',0) == 0 and not server.synthesis_slots.locked()
            assert not native_entered.is_set() if queued else stopped.is_set() and not server.engine_access.locked()
        finally:
            if queued:
                server.engine_access.release()
            if not task.done():
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)
    asyncio.run(exercise())


def test_private_preview_rechecks_training_after_queued_admission(workspace):
    from fastapi import HTTPException
    from mymio_heart.speech_scheduler import SpeechScheduler
    from mymio_heart.voice_import_publish import preview_import

    app, store, manager = workspace
    record = ready(manager)

    async def exercise():
        app.state.engine_access = asyncio.Lock()
        app.state.synthesis_slots = asyncio.Semaphore(1)
        app.state.speech_scheduler = SpeechScheduler(app.state.engine_access)
        async with app.state.engine_access:
            task = asyncio.create_task(preview_import(app, record, 'sample-one', 'Preview.'))
            async with asyncio.timeout(3):
                while not app.state.speech_scheduler.members:
                    await asyncio.sleep(.005)
            store.data['jobs'].append({'kind': 'training', 'status': 'queued'})
        with pytest.raises(HTTPException, match='Voice training') as busy:
            await task
        assert busy.value.status_code == 409
        assert app.state.speech_scheduler.members == 0
        assert not app.state.engine_access.locked()
        assert not any((manager.folder(record['id']) / 'previews').iterdir())

    asyncio.run(exercise())


def test_http_preview_protects_owned_input_from_concurrent_workspace_removal(workspace, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from mymio_heart import voice_import_publish
    app, store, manager = workspace
    ready(manager)
    entered, release = threading.Event(), threading.Event()
    observed = {}
    async def native_preview(application, record, candidate_id, text):
        # Represent the helper's immutable input and its queued/native lifetime.
        path = manager.folder(record['id']) / 'previews' / 'owned.wav'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(Path(record['candidates'][0]['path']).read_bytes())
        observed['path'] = path
        entered.set()
        try:
            assert await asyncio.to_thread(release.wait, 5)
            assert path.is_file(), 'Concurrent deletion must not remove queued/native preview input.'
            return {'private': True, 'candidate_id': candidate_id}
        finally:
            path.unlink(missing_ok=True)
    monkeypatch.setattr(voice_import_publish, 'preview_import', native_preview)
    with TestClient(app) as client, ThreadPoolExecutor(max_workers=1) as executor:
        pending = executor.submit(client.post, '/api/voice-import/imports/import-one/preview',
            json={'candidate_id': 'sample-one', 'text': 'Prywatny test.'})
        assert entered.wait(5)
        assert manager.previewing['import-one'] == 1
        assert client.delete('/api/voice-import/imports/import-one').status_code == 409
        assert observed['path'].exists()
        release.set()
        assert pending.result(10).status_code == 200
        assert manager.previewing['import-one'] == 0 and not observed['path'].exists()
        assert client.delete('/api/voice-import/imports/import-one').status_code == 200

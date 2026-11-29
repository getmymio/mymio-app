"""Voice packages use owned jobs, portable audio, and atomic library publication."""
from __future__ import annotations

from copy import deepcopy
import asyncio
import hashlib
import io
import json
import math
from pathlib import Path
import struct
import threading
import time
import wave
import zipfile

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app


def recording_bytes(frequency=170):
    rate, count = 24000, 24000
    samples = [round(5500 * math.sin(2 * math.pi * (frequency + index / 4000) * index / rate)
                     + 1200 * math.sin(2 * math.pi * 421 * index / rate)) for index in range(count)]
    stream = io.BytesIO()
    with wave.open(stream, 'wb') as output:
        output.setparams((1, 2, rate, 0, 'NONE', 'not compressed'))
        output.writeframes(struct.pack('<' + 'h' * count, *samples))
    return stream.getvalue()


@pytest.fixture
def library(tmp_path, monkeypatch):
    from mymio_heart import reference_preparation, reference_speaker_check
    preparation, speakers = [], []

    def prepare(store, source, *, cancelled=None):
        preparation.append(Path(source).read_bytes())
        return {'path': str(source), 'original_path': str(source),
                'normalization': {'changed': False, 'stage': 'clip-ingestion', 'original_preserved': True}}

    def verify(store, source, *, cancelled=None, required=False):
        speakers.append(Path(source).read_bytes())
        return {'version': 1, 'status': 'single_speaker', 'verified_single_speaker': True,
                'verified_file_sha256': hashlib.sha256(Path(source).read_bytes()).hexdigest()}

    monkeypatch.setattr(reference_preparation, 'prepare_reference_clip', prepare)
    monkeypatch.setattr(reference_speaker_check, 'check_reference_speakers', verify)
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        for identifier, emotion, frequency in [('neutral', 'neutral', 170), ('happy', 'happy', 220)]:
            path = store.file('references', identifier, 'wav')
            path.write_bytes(recording_bytes(frequency))
            store.add('references', {'id': identifier, 'name': f'Mój głos · {emotion}', 'path': str(path),
                'original_path': str(path), 'transcript': 'Cześć, dziękuję za wspólny wieczór.',
                'duration': 1, 'language_id': 'pl', 'emotion': emotion, 'speech_type': 'normal',
                'url': f'/api/references/{identifier}/audio'})
        store.add('profiles', {'id': 'polish', 'name': 'Mój głos', 'reference_id': 'neutral',
            'checkpoint_id': 'omnivoice', 'speed': 1.08,
            'generation': {'language_id': 'pl', 'num_step': 32, 'seed': 49},
            'samples': [{'reference_id': 'neutral', 'emotion': 'neutral', 'speech_type': 'normal', 'label': 'Everyday', 'language_id': 'pl'},
                        {'reference_id': 'happy', 'emotion': 'happy', 'speech_type': 'normal', 'label': 'Radość', 'language_id': 'pl'}]})
        store.add('profiles', {'id': 'other', 'name': 'Another voice', 'reference_id': 'neutral',
                               'checkpoint_id': 'omnivoice', 'speed': 1, 'samples': []})
        yield client, store, preparation, speakers


def finished(client, identifier, timeout=8):
    deadline = time.monotonic() + timeout
    snapshots = []
    while time.monotonic() < deadline:
        response = client.get(f'/api/jobs/{identifier}')
        assert response.status_code == 200
        job = response.json()
        snapshots.append(job)
        if job['status'] not in ('queued', 'running'):
            return job, snapshots
        threading.Event().wait(.01)
    pytest.fail(f'Voice package job did not settle: {snapshots[-1] if snapshots else identifier}')


def export_zip(client, profile_ids=None, request_id=None):
    payload = {'profile_ids': ['polish'] if profile_ids is None else profile_ids}
    if request_id:
        payload['request_id'] = request_id
    response = client.post('/api/voice-packages/export', json=payload)
    assert response.status_code == 202, response.text
    job, snapshots = finished(client, response.json()['id'])
    assert job['status'] == 'complete', job
    download = client.get(f"/api/voice-packages/exports/{job['id']}")
    assert download.status_code == 200, download.text
    return job, download, snapshots


def import_zip(client, package, request_id=None):
    return client.post('/api/voice-packages/import', files={'file': ('voices.zip', package, 'application/zip')},
                       data={'request_id': request_id} if request_id else {})


def test_selected_voice_export_is_portable_json_and_real_wav_without_loading_models(library, monkeypatch):
    client, store, preparation, speakers = library
    original_profiles, original_references = deepcopy(store.data['profiles']), deepcopy(store.data['references'])

    def forbidden(*args, **kwargs):
        pytest.fail('Exporting existing recordings must not load speech models.')

    monkeypatch.setattr(client.app.state.engine, '_load', forbidden)
    job, response, snapshots = export_zip(client)
    assert response.headers['content-type'].startswith('application/zip')
    assert 'attachment;' in response.headers['content-disposition']
    assert str(store.root) not in json.dumps(job, ensure_ascii=False)
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        assert len([name for name in archive.namelist() if name.endswith('.wav')]) == 2
        json_files = [archive.read(name).decode('utf-8') for name in archive.namelist() if name.endswith('.json')]
        assert json_files and any('Mój głos' in text for text in json_files)
        assert not any('Another voice' in text or str(store.root) in text for text in json_files)
        for name in archive.namelist():
            if name.endswith('.wav'):
                with wave.open(io.BytesIO(archive.read(name)), 'rb') as source:
                    assert source.getframerate() == 24000 and source.getnframes() == 24000
    assert store.data['profiles'] == original_profiles and store.data['references'] == original_references
    assert not preparation and not speakers
    assert all(row.get('progress') is None or 0 <= row['progress'] <= 100 for row in snapshots)


def test_import_roundtrip_creates_new_ids_preserving_language_samples_and_controls(library):
    client, store, preparation, speakers = library
    originals = deepcopy(store.data['profiles'])
    _, archive, _ = export_zip(client)
    response = import_zip(client, archive.content)
    assert response.status_code == 202, response.text
    job, _ = finished(client, response.json()['id'])
    assert job['status'] == 'complete', job
    assert str(store.root) not in json.dumps(job, ensure_ascii=False)
    new_profiles = [item for item in store.data['profiles'] if item['id'] not in {row['id'] for row in originals}]
    assert len(new_profiles) == 1 and len(store.data['references']) == 4
    voice = new_profiles[0]
    assert voice['name'] == 'Mój głos (imported)' and voice['speed'] == 1.08
    assert voice['generation']['language_id'] == 'pl' and voice['generation']['seed'] == 49
    assert {sample['emotion'] for sample in voice['samples']} == {'neutral', 'happy'}
    assert {sample['label'] for sample in voice['samples']} == {'Everyday', 'Radość'}
    assert all(sample['language_id'] == 'pl' for sample in voice['samples'])
    assert voice['reference_id'] not in ('neutral', 'happy')
    assert all(sample['reference_id'] not in ('neutral', 'happy') for sample in voice['samples'])
    assert store.data['profiles'][:len(originals)] == originals
    assert len(preparation) == len(speakers) == 2
    assert {hashlib.sha256(value).hexdigest() for value in preparation} == {
        hashlib.sha256(store.file('references', identifier, 'wav').read_bytes()).hexdigest()
        for identifier in ('neutral', 'happy')}


def test_safe_retries_reuse_job_and_never_duplicate_imported_voices(library):
    client, store, _, _ = library
    identifier = 'a' * 32
    first, archive, _ = export_zip(client, request_id=identifier)
    second, _, _ = export_zip(client, request_id=identifier)
    assert first['id'] == second['id']
    upload = import_zip(client, archive.content, request_id='b' * 32)
    assert upload.status_code == 202
    imported, _ = finished(client, upload.json()['id'])
    assert imported['status'] == 'complete'
    count = len(store.data['profiles'])
    repeated = import_zip(client, archive.content, request_id='b' * 32)
    assert repeated.status_code == 202 and repeated.json()['id'] == imported['id']
    settled, _ = finished(client, repeated.json()['id'])
    assert settled['status'] == 'complete' and len(store.data['profiles']) == count


def test_bad_zip_fails_with_readable_status_and_keeps_the_existing_library(library):
    client, store, _, _ = library
    profiles, references = deepcopy(store.data['profiles']), deepcopy(store.data['references'])
    before_files = {path.name for path in (store.root / 'references').iterdir()}
    response = import_zip(client, b'This is not a ZIP archive.')
    assert response.status_code == 202, response.text
    job, _ = finished(client, response.json()['id'])
    assert job['status'] == 'failed'
    assert any(word in job['message'].lower() for word in ('zip', 'package', 'archive'))
    assert 'Traceback' not in job['message'] and str(store.root) not in job['message']
    assert store.data['profiles'] == profiles and store.data['references'] == references
    assert {path.name for path in (store.root / 'references').iterdir()} == before_files


def test_export_download_is_not_a_general_filesystem_endpoint(library):
    client, store, _, _ = library
    assert client.get('/api/voice-packages/exports/missing').status_code == 404
    response = import_zip(client, b'bad ZIP')
    job, _ = finished(client, response.json()['id'])
    assert client.get(f"/api/voice-packages/exports/{job['id']}").status_code == 404
    assert client.get('/api/voice-packages/exports/..%2Fmetadata.json').status_code in (400, 404, 422)


def test_import_rechecks_speakers_and_rejects_all_rows_if_one_recording_is_mixed(library, monkeypatch):
    from mymio_heart import reference_speaker_check
    client, store, _, _ = library
    _, archive, _ = export_zip(client)
    profiles, references = deepcopy(store.data['profiles']), deepcopy(store.data['references'])
    originals = {path.name: path.read_bytes() for path in (store.root / 'references').iterdir()}
    checked = []

    def detect_mixing(workspace, source, **kwargs):
        checked.append(Path(source).read_bytes())
        return {'version': 1, 'status': 'multiple_speakers' if len(checked) == 2 else 'single_speaker',
                'verified_file_sha256': hashlib.sha256(checked[-1]).hexdigest()}

    monkeypatch.setattr(reference_speaker_check, 'check_reference_speakers', detect_mixing)
    response = import_zip(client, archive.content)
    assert response.status_code == 202
    job, _ = finished(client, response.json()['id'])
    assert job['status'] == 'failed' and len(checked) == 2
    assert any(word in job['message'].lower() for word in ('speaker', 'voices', 'person'))
    assert store.data['profiles'] == profiles and store.data['references'] == references
    assert {path.name: path.read_bytes() for path in (store.root / 'references').iterdir()} == originals


def test_cancellation_joins_export_worker_and_keeps_only_one_active_transfer(library, monkeypatch):
    from mymio_heart import voice_package_api
    client, store, _, _ = library
    started, released = threading.Event(), threading.Event()

    def slow_export(*args, **kwargs):
        try:
            kwargs['progress'](12, 'Packing your recordings.', {'completed_items': 0, 'total_items': 2})
            started.set()
            if not kwargs['cancelled'].wait(5):
                raise AssertionError('The test export was not stopped.')
            # Cancellation racing a progress report must remain cancellation,
            # rather than turning into a generic worker failure.
            kwargs['progress'](99, 'Finishing the voice package.', {})
            raise voice_package_api.VoicePackageCancelled()
        finally:
            released.set()

    monkeypatch.setattr(voice_package_api, 'export_package', slow_export)
    response = client.post('/api/voice-packages/export', json={'profile_ids': ['polish']})
    assert response.status_code == 202 and started.wait(5)
    identifier = response.json()['id']
    while_running = client.get(f'/api/jobs/{identifier}').json()
    assert while_running['status'] == 'running' and while_running['progress'] == 12
    duplicate = client.post('/api/voice-packages/export', json={'profile_ids': ['other']})
    assert duplicate.status_code == 409 and 'already' in duplicate.json()['detail'].lower()
    stopped = client.post(f'/api/voice-packages/jobs/{identifier}/cancel')
    assert stopped.status_code == 200 and stopped.json()['status'] == 'cancelled'
    assert released.is_set() and identifier not in client.app.state.voice_packages.controls
    assert client.get(f'/api/voice-packages/exports/{identifier}').status_code == 409
    assert len(store.data['profiles']) == 2


def test_cancellation_after_atomic_import_publication_reports_success(library, monkeypatch):
    from mymio_heart import voice_package_api
    client, store, _, _ = library
    _, archive, _ = export_zip(client)
    original_import = voice_package_api.import_package
    committed = threading.Event()

    def pause_after_commit(*args, **kwargs):
        result = original_import(*args, **kwargs)
        committed.set()
        if not kwargs['cancelled'].wait(5):
            raise AssertionError('The test import was not stopped after publication.')
        return result

    monkeypatch.setattr(voice_package_api, 'import_package', pause_after_commit)
    response = import_zip(client, archive.content)
    assert response.status_code == 202 and committed.wait(5)
    identifier = response.json()['id']
    assert len(store.data['profiles']) == 3
    stopped = client.post(f'/api/voice-packages/jobs/{identifier}/cancel')
    assert stopped.status_code == 200 and stopped.json()['status'] == 'complete'
    assert stopped.json()['progress'] == 100 and len(store.data['profiles']) == 3


def test_import_metadata_failure_restores_original_rows_and_removes_owned_wavs(library, monkeypatch):
    client, store, _, _ = library
    _, archive, _ = export_zip(client)
    profiles, references = deepcopy(store.data['profiles']), deepcopy(store.data['references'])
    originals = {path.name: path.read_bytes() for path in (store.root / 'references').iterdir()}
    original_save = store.save

    def fail_new_library():
        if len(store.data['profiles']) > len(profiles):
            raise OSError('Fixture metadata storage failure')
        return original_save()

    monkeypatch.setattr(store, 'save', fail_new_library)
    response = import_zip(client, archive.content)
    assert response.status_code == 202
    job, _ = finished(client, response.json()['id'])
    assert job['status'] == 'failed' and 'kept' in job['message'].lower()
    assert store.data['profiles'] == profiles and store.data['references'] == references
    assert {path.name: path.read_bytes() for path in (store.root / 'references').iterdir()} == originals


def test_oversized_upload_is_rejected_before_starting_a_job(library, monkeypatch):
    from mymio_heart import voice_package_api
    client, store, _, _ = library
    before = len(store.data['jobs'])
    monkeypatch.setattr(voice_package_api, 'MAX_UPLOAD', 64)
    response = import_zip(client, b'x' * 65)
    assert response.status_code == 413 and 'size' in response.json()['detail'].lower()
    assert len(store.data['jobs']) == before and len(store.data['profiles']) == 2


def test_streamed_multipart_body_is_bounded_without_content_length(library, monkeypatch):
    from mymio_heart import voice_package_api
    client, store, _, _ = library
    monkeypatch.setattr(voice_package_api, 'MAX_UPLOAD', 64)

    def chunks():
        yield b'--package\r\nContent-Disposition: form-data; name="file"; filename="voices.zip"\r\nContent-Type: application/zip\r\n\r\n'
        for _ in range(17):
            yield b'x' * 65536
        yield b'\r\n--package--\r\n'

    response = client.post('/api/voice-packages/import', content=chunks(),
                           headers={'Content-Type': 'multipart/form-data; boundary=package'})
    assert response.status_code == 413 and 'ZIP' in response.json()['detail']
    assert not store.data['jobs'] and len(store.data['profiles']) == 2


def test_history_write_failure_does_not_leave_transfer_running_forever(library, monkeypatch):
    from mymio_heart import voice_package_api
    client, store, _, _ = library
    started, release = threading.Event(), threading.Event()

    def progressing_export(*args, **kwargs):
        started.set()
        if not release.wait(5):
            raise AssertionError('The fixture worker was not released.')
        kwargs['progress'](60, 'Packing your voice recordings.', {})
        raise AssertionError('The fixture should encounter the history failure.')

    monkeypatch.setattr(voice_package_api, 'export_package', progressing_export)
    response = client.post('/api/voice-packages/export', json={'profile_ids': ['polish']})
    assert response.status_code == 202 and started.wait(5)

    def read_only_history():
        raise OSError('Fixture history is read-only')

    monkeypatch.setattr(store, 'save', read_only_history)
    release.set()
    job, _ = finished(client, response.json()['id'])
    assert job['status'] == 'failed'
    assert 'history' in job['message'].lower() and 'permissions' in job['message'].lower()
    assert job['id'] not in client.app.state.voice_packages.controls
    assert len(store.data['profiles']) == 2


def test_repeated_task_cancellation_cannot_release_files_before_native_worker_joins(library, monkeypatch):
    from mymio_heart import voice_package_api
    client, _, _, _ = library
    started, release, worker_finished = threading.Event(), threading.Event(), threading.Event()

    def bounded_native_work(*args, **kwargs):
        try:
            started.set()
            if not release.wait(5):
                raise AssertionError('The fixture native worker was not released.')
            raise voice_package_api.VoicePackageCancelled()
        finally:
            worker_finished.set()

    monkeypatch.setattr(voice_package_api, 'export_package', bounded_native_work)
    response = client.post('/api/voice-packages/export', json={'profile_ids': ['polish']})
    assert response.status_code == 202 and started.wait(5)
    identifier = response.json()['id']
    manager = client.app.state.voice_packages
    task = manager.controls[identifier]['task']

    async def interrupt_twice():
        task.cancel()
        await asyncio.sleep(.01)
        task.cancel()
        await asyncio.sleep(.02)
        return task.done(), identifier in manager.controls

    try:
        done, controlled = client.portal.call(interrupt_twice)
        assert not done and controlled, 'Native work must finish before its owned files/control are released.'
        assert not worker_finished.is_set()
    finally:
        release.set()
    job, _ = finished(client, identifier)
    assert worker_finished.is_set() and job['status'] == 'cancelled'

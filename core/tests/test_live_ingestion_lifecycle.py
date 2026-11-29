"""The Live importer keeps audio, approvals and progress usable through cleanup."""
import io
import json
from pathlib import Path
import threading
import time
import wave
from zipfile import ZipFile

from fastapi.testclient import TestClient

from mymio_heart.voice_import import VoiceImportManager
from mymio_heart.voice_import_completion import profiles_with_completion
from mymio_heart.voice_import_worker import background_progress
from mymio_heart.voice_import_source import atomic_json
from test_voice_import_backend import ready, workspace
from test_voice_import_completion import prepared, review_body, saved


def test_removed_workspace_keeps_exact_review_and_allows_new_decision(saved):
    app, store, manager, record, reference, profile = saved
    route = '/api/voice-import/imports/'+record['id']
    with TestClient(app) as client:
        confirm = review_body(manager, record)
        assert client.post(route+'/voice-review', json=confirm).is_success
        # Simulate a decision saved by a version that kept it only with the source.
        (store.root/'references/reviews/saved-profile.json').unlink()
        assert client.delete(route).is_success
        restarted = app.state.voice_import = VoiceImportManager(store, app)
        detached = profiles_with_completion(restarted)[0]['import_completion']
        assert detached['source_available'] is False
        assert detached['review']['reviewed'] and detached['review_token'] == confirm['review_token']
        assert detached['readiness_score']['value'] is None
        withdrawal = review_body(restarted, record, reviewed=False)
        change = client.post(route+'/voice-review', json=withdrawal)
        assert change.is_success and not change.json()['import_completion']['review']['reviewed']
        assert client.post(route+'/voice-review', json=withdrawal).json() == change.json()
        assert client.post(route+'/voice-review', json=confirm).status_code == 409
        assert client.post(route+'/voice-review', json=review_body(restarted, record)).is_success
        with Path(reference['path']).open('ab') as out:
            out.write(b'changed')
        assert not profiles_with_completion(restarted)[0]['import_completion']['review_token']
        assert client.post(route+'/voice-review', json=confirm).status_code == 409


def test_previously_removed_import_can_be_reviewed_from_saved_wav(saved):
    app, store, manager, record, reference, _profile = saved
    sample = record['candidates'][0]
    reference['provenance'].update(persona_id=sample['persona_id'], classification=sample['classification'])
    (manager.folder(record['id'])/'import.json').unlink()
    body = review_body(manager, record)
    assert body['review_token']
    with TestClient(app) as client:
        result = client.post('/api/voice-import/imports/'+record['id']+'/voice-review', json=body)
        assert result.is_success and result.json()['import_completion']['review']['reviewed']


def test_history_and_support_archives_exclude_private_text_and_wav(workspace, monkeypatch):
    app, _store, manager = workspace
    record = ready(manager)
    record['candidates'][0]['transcript'] = 'private words for the model'
    record['source']['url'] = 'https://example.invalid/private'
    manager.save(record)
    with TestClient(app) as client:
        summary = client.get('/api/voice-import/imports?view=summary&limit=1').json()
        assert summary['total'] == 1 and 'candidates' not in summary['imports'][0]
        assert 'private words' not in json.dumps(summary)
        assert client.get('/api/voice-import/imports?view=summary&offset=1').json()['imports'] == []
        with ZipFile(io.BytesIO(client.get('/api/voice-import/imports/import-one/diagnostics').content)) as support:
            assert set(support.namelist()) == {'diagnostics.json', 'stage-log.json'}
            for name in support.namelist():
                assert b'private' not in support.read(name)
        # A passage stays seekable and exportable without a permanently duplicated WAV.
        assert 'path' not in record['passages'][0] and 'path' not in record['sentences'][0]
        ranged = client.get(record['sentences'][0]['audio_url'], headers={'Range': 'bytes=0-43'})
        assert ranged.status_code == 206 and ranged.content.startswith(b'RIFF')
        estimate = client.get('/api/voice-import/imports/import-one').json()['export_estimate']
        with ZipFile(io.BytesIO(client.get('/api/voice-import/imports/import-one/export').content)) as archive:
            wavs = [entry for entry in archive.infolist() if entry.filename.endswith('.wav')]
            assert estimate == {'wav_files': len(wavs), 'wav_bytes': sum(entry.file_size for entry in wavs)}
            with wave.open(io.BytesIO(archive.read('sentences/speaker-one/sentence-one.wav'))) as clip:
                assert clip.getnframes() == clip.getframerate()*10
        assert manager.previewing['import-one'] == 0
        assert not (manager.folder('import-one')/'sentences').exists()


def test_counted_progress_keeps_final_item_and_fewer_writes(workspace, monkeypatch):
    _app, _store, manager = workspace
    record = ready(manager)
    record['status'] = 'running'
    manager.save(record)
    clock = [100.]
    monkeypatch.setattr('mymio_heart.voice_import.time', type('Clock', (), {'monotonic': lambda: clock[0]}))
    updates = []
    monkeypatch.setattr(manager, '_job', lambda row: updates.append(dict(row)))
    for item in range(1, 21):
        manager.progress(record['id'], 'Transcribing', completed=item, total=20)
        clock[0] += .15
    assert 2 < len(updates) < 8
    assert any((row.get('eta_seconds') or 0) > 0 for row in updates)
    assert updates[-1]['progress'] == 100 and updates[-1]['eta_seconds'] == 0
    manager.progress(record['id'], 'Checking speakers')
    assert updates[-1]['progress'] is None and updates[-1]['progress_total'] is None


def test_analysis_yields_and_resumes_at_a_worker_boundary(tmp_path, monkeypatch):
    # Keep the test runner's scheduler settings unchanged.
    import mymio_heart.voice_import_worker as worker
    monkeypatch.setattr(worker, 'os', type('OS', (), {'name': 'posix', 'nice': lambda n: None}))
    stages = []
    monkeypatch.setattr(worker, 'progress', lambda stage, values=None: stages.append(stage))
    pause = tmp_path/'live.pause'
    pause.touch()
    report = background_progress({'pause_file': str(pause)})
    task = threading.Thread(target=report, args=('transcription', {'completed': 1, 'total': 4}))
    task.start()
    try:
        deadline = time.monotonic()+2
        while not stages and time.monotonic() < deadline:
            time.sleep(.01)
        assert stages == ['Waiting for live speech'] and pause.with_suffix('.paused').is_file()
    finally:
        pause.unlink()
        task.join(2)
    assert stages[-1] == 'transcription' and not task.is_alive() and not pause.with_suffix('.paused').exists()


def test_temporary_windows_sharing_violation_preserves_manifest(tmp_path, monkeypatch):
    manifest = tmp_path/'import.json'
    atomic_json(manifest, {'status': 'running'})
    real = Path.replace
    attempts = []
    def shared(path, destination):
        attempts.append(path)
        if len(attempts) == 1:
            error = PermissionError('temporarily in use')
            error.winerror = 32
            raise error
        return real(path, destination)
    monkeypatch.setattr(Path, 'replace', shared)
    atomic_json(manifest, {'status':'complete'})
    assert len(attempts) == 2
    assert json.loads(manifest.read_text('utf-8')) == {'status':'complete'}

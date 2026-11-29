"""Private Live reviews expose measured signal ahead of optional CPU checks."""
import io
import json
from pathlib import Path
import threading
import time
import wave

import pytest
from fastapi.testclient import TestClient

from mymio_heart import audio_review
from mymio_heart.app import create_app
from mymio_heart.storage import Store
from test_audio_review_api import settled, upload, wav_bytes


def wait_for_signal(client, job_id):
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        job = client.get('/api/jobs/' + job_id).json()
        if job.get('signal_ready'):
            return job
        assert job['status'] in audio_review.ACTIVE, job
        threading.Event().wait(.01)
    pytest.fail('The quick signal measurements were not published.')


def test_detailed_review_yields_its_cpu_worker_and_removes_pause_files(tmp_path, monkeypatch):
    from mymio_heart import voice_import_runtime, voice_import_source

    busy = threading.Event()
    busy.set()
    store = Store(tmp_path / 'workspace')
    store.data['model_memory_settings'] = {'audio_cpu_threads': 1}
    review = tmp_path / 'review'
    review.mkdir()
    monkeypatch.setattr(voice_import_runtime, '_receipt', lambda store: object())
    monkeypatch.setattr(voice_import_runtime, 'runtime_python', lambda store: 'private-cpu-runtime')
    def worker(command, *, pause_status, **kwargs):
        request = json.loads(Path(command[command.index('--request') + 1]).read_text('utf-8'))
        assert request['options']['cpu_threads'] == 1
        pause = Path(request['pause_file'])
        assert pause.is_file()
        ack = pause.with_suffix('.paused')
        ack.touch()
        assert pause_status()
        busy.clear()
        pause_status()
        assert not pause.exists()
        Path(command[command.index('--result') + 1]).write_text('{"version":1}', 'utf-8')

    monkeypatch.setattr(voice_import_source, 'run_process', worker)
    result = audio_review.run_audio_analysis(store, review, {'context': {}},
        audio_review.AnalyseRequest(detailed=True), lambda *args: None, threading.Event(), speech_busy=busy.is_set)
    assert result == {'version': 1}
    assert list(review.iterdir()) == []


def test_signal_is_published_before_detail_and_is_independent_of_queued_model_checks(tmp_path, monkeypatch):
    started, release = threading.Event(), threading.Event()
    scans, detailed = [], []
    measure = audio_review.measure_signal

    def count_scan(store, folder, session, progress, cancelled):
        scans.append(session['id'])
        return measure(store, folder, session, progress, cancelled)

    def wait_for_detail(store, folder, session, payload, progress, cancelled, *, quick_report, speech_busy):
        detailed.append(session['id'])
        assert quick_report['waveform']['peaks']
        assert quick_report['reference']['duration'] == .5
        started.set()
        assert release.wait(8)
        return {**quick_report, 'detailed': {'speech': {'intervals': [[0, 1]]}}}

    monkeypatch.setattr(audio_review, 'measure_signal', count_scan)
    monkeypatch.setattr(audio_review, 'run_audio_analysis', wait_for_detail)
    with TestClient(create_app(tmp_path / 'private-data')) as client:
        store = client.app.state.store
        first = upload(client, settle=False)
        try:
            assert started.wait(8)
            second = upload(client, settle=False)
            second_job = second['analysis_job']['id']
            assert wait_for_signal(client, second_job)['status'] == 'running'
            assert detailed == [first['id']]
            assert scans == [first['id'], second['id']]
            for review in (first, second):
                item = client.get('/api/audio-review/sessions/' + review['id']).json()
                assert item['analysis']['stage'] == 'signal'
                assert item['analysis']['waveform']['duration'] == 1.
                assert all(tool['id'] == 'signal' for tool in item['analysis']['tools'])
                assert item['analysis_job']['signal_ready']

            url = '/api/audio-review/sessions/' + first['id']
            # This editor opened before the waveform appeared.
            note = {'id': 'moment', 'issue_id': 'gap_long', 'start': .2, 'end': .42, 'note': 'W tej chwili.'}
            body = {'revision': 0, 'notes_revision': 0, 'issues': [note]}
            saved = client.put(url + '/issues', json=body)
            assert saved.status_code == 200, saved.text
            assert saved.json()['notes_revision'] == 1
            assert client.put(url + '/issues', json=body).status_code == 409

            cancelled = client.post('/api/audio-review/jobs/' + second_job + '/cancel')
            assert cancelled.status_code == 200 and cancelled.json()['status'] == 'cancelled'
            partial = client.get('/api/audio-review/sessions/' + second['id']).json()
            assert partial['analysis']['stage'] == 'signal' and partial['active_job'] is None
        finally:
            release.set()
        assert settled(client, first['analysis_job']['id'])['status'] == 'complete'
        finished = client.get(url).json()
        assert finished['analysis']['stage'] == 'complete' and finished['analysis']['detailed']
        assert finished['issues'][0]['note'] == note['note']
        assert finished['notes_revision'] == 1
        assert finished['revision'] > saved.json()['revision']
        # Saving from a partially loaded page stays valid if just the model stage completed.
        assert client.put(url + '/issues', json={**body, 'revision': saved.json()['revision'],
                                                'notes_revision': 1}).status_code == 200
        assert detailed == [first['id']]
        assert not store.data['donations']


def test_failed_optional_worker_keeps_signal_and_failed_repeat_retains_last_complete_result(tmp_path, monkeypatch):
    def fail_detail(*args, **kwargs):
        assert kwargs['quick_report']['signal']
        raise RuntimeError('The optional model stopped. Retry detailed checks.')

    monkeypatch.setattr(audio_review, 'run_audio_analysis', fail_detail)
    with TestClient(create_app(tmp_path / 'private-data')) as client:
        session = upload(client, settle=False)
        url = '/api/audio-review/sessions/' + session['id']
        assert settled(client, session['analysis_job']['id'])['status'] == 'failed'
        partial = client.get(url).json()
        assert partial['analysis']['stage'] == 'signal' and partial['active_job'] is None
        assert partial['analysis']['waveform']['duration'] == 1.

        def success(*args, quick_report, speech_busy):
            return {**quick_report, 'detailed': {'speech': {'intervals': [[0, 1]]}}}

        monkeypatch.setattr(audio_review, 'run_audio_analysis', success)
        retry = client.post(url + '/analyse', json={'detailed': True})
        assert settled(client, retry.json()['id'])['status'] == 'complete'
        finished = client.get(url).json()
        assert finished['analysis']['stage'] == 'complete'
        monkeypatch.setattr(audio_review, 'run_audio_analysis', fail_detail)
        retry = client.post(url + '/analyse', json={'detailed': True})
        assert settled(client, retry.json()['id'])['status'] == 'failed'
        failed_repeat = client.get(url).json()
        assert failed_repeat['analysis'] == finished['analysis']
        assert failed_repeat['revision'] == finished['revision']


def test_integrity_failure_withdraws_early_measurements_for_the_changed_wav(tmp_path, monkeypatch):
    started, release = threading.Event(), threading.Event()

    def replace_source(store, folder, session, payload, progress, cancelled, *, quick_report, speech_busy):
        started.set()
        assert release.wait(8)
        (folder / 'generated.wav').write_bytes(wav_bytes(.8))
        return quick_report

    monkeypatch.setattr(audio_review, 'run_audio_analysis', replace_source)
    with TestClient(create_app(tmp_path / 'private-data')) as client:
        session = upload(client, settle=False)
        url = '/api/audio-review/sessions/' + session['id']
        try:
            assert started.wait(8)
            partial = client.get(url).json()
            assert partial['analysis']['stage'] == 'signal'
            note = {'id': 'moment', 'issue_id': 'gap_long', 'start': .2, 'end': .42}
            assert client.put(url + '/issues', json={'notes_revision': 0, 'issues': [note]}).status_code == 200
        finally:
            release.set()
        job = settled(client, session['analysis_job']['id'])
        assert job['status'] == 'failed' and job['signal_ready'] is False
        result = client.get(url).json()
        assert result['analysis'] is None and result['recommendation'] is None
        assert result['issues'][0]['id'] == note['id']


def test_long_pcm24_preview_and_completed_review_agree_on_waveform_time(tmp_path, monkeypatch):
    started, release = threading.Event(), threading.Event()
    real_worker = audio_review.run_audio_analysis
    def check_detail(*args, **kwargs):
        started.set()
        assert release.wait(8)
        return real_worker(*args, **kwargs)

    monkeypatch.setattr(audio_review, 'run_audio_analysis', check_detail)
    rate, duration, marked = 16000, 45, 30.
    samples = bytearray(3 * rate * duration)
    offset = round(marked * rate) * 3
    samples[offset:offset+3] = (7_000_000).to_bytes(3, 'little', signed=True)
    stream = io.BytesIO()
    with wave.open(stream, 'wb') as wav:
        wav.setparams((1, 3, rate, 0, 'NONE', 'not compressed'))
        wav.writeframes(samples)
    with TestClient(create_app(tmp_path / 'private-data')) as client:
        response = client.post('/api/audio-review/sessions', files={'generated': ('long-24.wav', stream.getvalue(), 'audio/wav')})
        assert response.status_code == 201, response.text
        session = response.json()
        url = '/api/audio-review/sessions/' + session['id']
        try:
            assert started.wait(8)
            waveform = client.get(url).json()['analysis']['waveform']
            peaks = waveform['peaks']
            position = peaks.index(max(peaks)) * waveform['resolution_seconds']
            assert position == pytest.approx(marked, abs=waveform['resolution_seconds'])
        finally:
            release.set()
        assert settled(client, session['analysis_job']['id'])['status'] == 'complete'
        assert client.get(url).json()['analysis']['waveform'] == waveform

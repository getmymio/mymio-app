"""Private-store API tests: reviews preserve audio and never install a model implicitly."""
from __future__ import annotations

import asyncio
from copy import deepcopy
import hashlib
import io
import json
import math
from pathlib import Path
import struct
import threading
import time
import wave

from fastapi.testclient import TestClient
import pytest

from mymio_heart import audio_review, chat
from mymio_heart.app import create_app

REAL_ANALYSIS = audio_review.run_audio_analysis


def wav_bytes(seconds=1, rate=16000):
    count = round(seconds * rate)
    stream = io.BytesIO()
    with wave.open(stream, 'wb') as target:
        target.setparams((1, 2, rate, 0, 'NONE', 'not compressed'))
        target.writeframes(struct.pack('<' + 'h' * count,
            *(round(4000 * math.sin(2 * math.pi * 181 * i / rate)) for i in range(count))))
    return stream.getvalue()


def simple_analysis(store, folder, session, payload, progress, cancelled, *, quick_report=None, speech_busy=None):
    assert folder.resolve().is_relative_to(store.root.resolve())
    progress('signal', {'progress': 20})
    return {'version': 1, 'duration': session['generated']['duration'], 'sample_rate': 16000,
            'flags': [], 'tools': [{'id': 'signal', 'status': 'complete'}], 'signal': {'peak_dbfs': -18}}


@pytest.fixture
def review_client(tmp_path, monkeypatch):
    # Every test uses an isolated Store. Stub analysis only, not API admission,
    # persistence, job ownership, revision checks or lifecycle cleanup.
    monkeypatch.setattr(audio_review, 'run_audio_analysis', simple_analysis)
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'test runtime'))
    with TestClient(create_app(tmp_path / 'private-data')) as client:
        yield client, client.app.state.store


def settled(client, identifier, timeout=6):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = client.get('/api/jobs/' + identifier)
        assert result.status_code == 200, result.text
        job = result.json()
        if job['status'] not in ('queued', 'running'):
            return job
        threading.Event().wait(.01)
    pytest.fail('The private audio review task did not finish.')


def test_local_preview_is_copied_without_reupload_with_an_optional_reference(review_client):
    client, store = review_client
    audio = wav_bytes()
    source = store.file('audio', 'local-preview', 'wav')
    source.write_bytes(audio)
    context = {'source_preview_id': 'local-preview', 'expected_text': 'Dziękuję.'}
    assert client.get('/api/audio-review/config').json()['capabilities']['local_preview_copy']
    response = client.post('/api/audio-review/sessions', data={'context': json.dumps(context)},
                           files={'reference': ('original.wav', wav_bytes(.5), 'audio/wav')})
    assert response.status_code == 201, response.text
    session = response.json()
    assert settled(client, session['analysis_job']['id'])['status'] == 'complete'
    assert session['context']['source_preview_id'] == 'local-preview'
    assert session['reference']['duration'] == .5
    source.unlink()
    assert client.get(session['generated']['audio_url']).content == audio
    missing = client.post('/api/audio-review/sessions', data={'context': json.dumps(context)})
    assert missing.status_code == 404 and 'upload' in missing.json()['detail'].lower()
    assert client.post('/api/audio-review/sessions').status_code == 422


def upload(client, *, context=None, reference=True, name='generated.wav', settle=True):
    files = {'generated': (name, wav_bytes(), 'audio/wav')}
    if reference:
        files['reference'] = ('reference.wav', wav_bytes(.5), 'audio/wav')
    result = client.post('/api/audio-review/sessions', files=files,
                         data={'context': json.dumps(context or {}, ensure_ascii=False)})
    assert result.status_code == 201, result.text
    session = result.json()
    if settle and session.get('analysis_job'):
        assert settled(client, session['analysis_job']['id'])['status'] == 'complete'
        session = client.get('/api/audio-review/sessions/' + session['id']).json()
    return session


def annotate(client, session, code='digital_artifact', **overrides):
    issue = {'id': 'note-one', 'issue_id': code, 'start': .2, 'end': .4,
             'note': 'W tym miejscu głos brzmi nienaturalnie.', **overrides}
    return client.put('/api/audio-review/sessions/' + session['id'] + '/issues',
                      json={'revision': session['revision'], 'issues': [issue]})


def recommendations(client, session, **options):
    response = client.post('/api/audio-review/sessions/' + session['id'] + '/recommend', json={'use_model': False, **options})
    assert response.status_code == 202, response.text
    return settled(client, response.json()['id'])


def test_fish_review_resolves_the_saved_voice_before_validating_its_original_controls(review_client):
    client, store = review_client
    store.add('profiles', {'id': 'voice', 'checkpoint_id': 'fish-drama3'})
    session = upload(client, context={'profile_id': 'voice', 'speed': .95, 'settings_known': True})
    assert session['context']['checkpoint_id'] == 'fish-drama3'
    assert annotate(client, session, 'pacing_slow').is_success
    proposal = recommendations(client, session)['result']
    assert proposal['base_settings_known'] and proposal['speed'] == 1


def test_fish_review_remembers_the_rendered_engine_when_saved_voice_has_changed(review_client):
    client, store = review_client
    store.add('profiles', {'id': 'voice', 'checkpoint_id': 'omnivoice'})
    session = upload(client, context={'profile_id': 'voice', 'checkpoint_id': 'fish-drama3',
                                      'settings_known': True, 'speed': 1.0})
    saved = annotate(client, session, 'pacing_slow')
    assert saved.status_code == 200
    proposal = recommendations(client, saved.json())['result']
    assert proposal['checkpoint_id'] == session['context']['checkpoint_id'] == 'fish-drama3'
    assert proposal['speed'] == 1.05
    assert [change['key'] for change in proposal['changes']] == ['speed']


def test_upload_basic_job_keeps_originals_and_uses_safe_local_names(review_client, tmp_path):
    client, store = review_client
    original = tmp_path / 'user-original.wav'
    original.write_bytes(wav_bytes())
    before = original.read_bytes()
    context = {'expected_text': 'Cześć wszystkim! Dziękuję za wspólny wieczór.', 'language': 'pl'}
    session = upload(client, context=context, name='../../outside/generated.wav')
    assert session['analysis_job']['status'] == 'complete'
    assert session['active_job'] is None and session['analysis']['signal']['peak_dbfs'] == -18
    assert session['generated']['name'] == 'generated.wav'
    assert session['context']['expected_text'] == context['expected_text']
    assert original.read_bytes() == before
    for kind, expected in (('generated', before), ('reference', wav_bytes(.5))):
        response = client.get(f"/api/audio-review/sessions/{session['id']}/{kind}.wav")
        assert response.status_code == 200 and response.content == expected
        assert response.headers['cache-control'] == 'no-store'
        assert session[kind]['sha256'] == hashlib.sha256(expected).hexdigest()
    assert list((store.root / 'audio-review' / session['id']).glob('*.part')) == []
    assert not (store.root.parent / 'outside').exists()


def test_real_basic_measurements_complete_through_the_api_without_models(review_client, monkeypatch):
    client, store = review_client
    monkeypatch.setattr(audio_review, 'run_audio_analysis', REAL_ANALYSIS)
    monkeypatch.setattr(chat, '_download', lambda *args, **kwargs: pytest.fail('Basic checks must not download a model.'))
    session = upload(client)
    analysis = session['analysis']
    assert analysis['audio_modified'] is False and analysis['downloads'] == 0
    assert analysis['requires_listening'] is True and analysis['emotion_verified'] is False
    assert analysis['duration'] == 1 and analysis['sample_rate'] == 16000
    assert analysis['waveform'] and analysis['signal'] and isinstance(analysis['flags'], list)
    assert any(tool['id'] == 'signal' and tool['status'] == 'complete' for tool in analysis['tools'])
    assert client.get(f"/api/audio-review/sessions/{session['id']}/generated.wav").content == wav_bytes()


def test_rules_use_annotations_and_explicitly_mark_unknown_original_settings(review_client):
    client, store = review_client
    session = upload(client)
    response = annotate(client, session)
    assert response.status_code == 200, response.text
    updated = response.json()
    job = recommendations(client, updated)
    assert job['status'] == 'complete', job
    proposal = job['result']
    assert proposal['source'] == 'rules' and proposal['untested'] is True
    assert proposal['base_settings_known'] is False and proposal['can_apply'] is False
    assert proposal['requires_confirmation'] is True
    assert proposal['changes'][0]['before'] is None
    assert proposal['based_on_revision'] == updated['revision'] and proposal['stale'] is False
    latest = client.get('/api/audio-review/sessions/' + session['id']).json()
    assert latest['recommendation'] == proposal
    assert latest['context']['settings_known'] is False
    assert latest['context'].get('generation') is None
    assert latest['issues'][0]['note'] == 'W tym miejscu głos brzmi nienaturalnie.'


@pytest.mark.parametrize('context', [
    {'generation': {'seed': 123}, 'settings_known': True},
    {'speed': 1, 'settings_known': False},
])
def test_unconfirmed_speed_is_never_tuned_in_live_review(review_client, context):
    client, _ = review_client
    session = upload(client, context=context)
    updated = annotate(client, session, 'pacing_fast').json()
    plan = recommendations(client, updated)['result']
    assert plan['speed_known'] is False
    assert 'speed' not in {change['key'] for change in plan['changes']}


def test_restored_review_keeps_original_sandbox_preview_id(review_client):
    client, _ = review_client
    session = upload(client, context={'source_preview_id': 'original-preview_1'})
    restored = client.get('/api/audio-review/sessions/' + session['id']).json()
    assert restored['context']['source_preview_id'] == 'original-preview_1'


def test_audio_integrity_checks_run_off_the_live_event_loop(review_client, monkeypatch):
    client, _ = review_client
    manager = client.app.state.audio_review
    verify = manager._verify_audio
    checked = []

    def check(folder, session):
        with pytest.raises(RuntimeError, match='no running event loop'):
            asyncio.get_running_loop()
        verify(folder, session)
        checked.append(session['id'])

    monkeypatch.setattr(manager, '_verify_audio', check)
    session = upload(client)
    assert recommendations(client, session)['status'] == 'complete'
    assert checked == [session['id']] * 4


def test_known_settings_remain_unchanged_and_cpu10_candidate_is_separate(review_client):
    client, store = review_client
    context = {'settings_known': True, 'language': 'pl', 'generation': {
        'num_step': 10, 'guidance_scale': 2.5, 'experimental_preset': 'cpu10',
        'seed': 123, 'language_id': 'pl'}, 'speed': 1.08}
    session = upload(client, context=context)
    original = deepcopy(session['context'])
    updated = annotate(client, session).json()
    job = recommendations(client, updated)
    assert job['status'] == 'complete' and job['result']['generation']['num_step'] == 32
    assert 'experimental_preset' not in job['result']['generation']
    latest = client.get('/api/audio-review/sessions/' + session['id']).json()
    assert latest['context'] == original
    assert job['result']['generation']['seed'] == 123
    assert job['result']['generation']['language_id'] == 'pl'
    assert job['result']['speed'] == 1.08


@pytest.mark.parametrize('changes', [
    {'issue_id': 'invented_gain_knob'}, {'start': -.1}, {'end': 1.2},
    {'start': .8, 'end': .2}, {'note': 'bad\0note'}, {'extra': True},
])
def test_annotations_reject_unknown_choices_invalid_ranges_and_extra_fields(review_client, changes):
    client, store = review_client
    session = upload(client)
    result = annotate(client, session, **changes)
    assert result.status_code == 422, result.text
    assert client.get('/api/audio-review/sessions/' + session['id']).json()['issues'] == []


def test_annotations_check_revision_and_unique_note_ids(review_client):
    client, store = review_client
    session = upload(client)
    saved = annotate(client, session).json()
    assert saved['revision'] > session['revision']
    assert annotate(client, session, note='A stale edit').status_code == 409
    issue = saved['issues'][0]
    duplicate = {key: value for key, value in issue.items() if key != 'source'}
    response = client.put('/api/audio-review/sessions/' + session['id'] + '/issues',
                          json={'revision': saved['revision'], 'issues': [duplicate, duplicate]})
    assert response.status_code == 422


def test_missing_exact_adviser_does_not_fall_back_download_or_start_a_job(review_client, monkeypatch):
    client, store = review_client
    monkeypatch.setattr(chat, '_ready', lambda store, entry: entry['id'] != audio_review.MODEL_ID)
    def forbidden(*args, **kwargs):
        pytest.fail('Review tried to download or run a model without explicit preparation.')
    monkeypatch.setattr(chat, '_download', forbidden)
    monkeypatch.setattr(chat, '_download_model', forbidden)
    monkeypatch.setattr(chat, '_infer', forbidden)
    config = client.get('/api/audio-review/config')
    assert config.status_code == 200, config.text
    assert config.json()['model']['id'] == audio_review.MODEL_ID
    assert config.json()['model']['model_ready'] is False
    assert len(config.json()['groups']) == 9
    session = upload(client)
    before = deepcopy(store.data['jobs'])
    response = client.post('/api/audio-review/sessions/' + session['id'] + '/recommend', json={'use_model': True})
    assert response.status_code == 409 and 'Download the selected' in response.json()['detail']
    assert store.data['jobs'] == before


def test_adviser_runs_only_for_an_explicit_user_recommendation(review_client, monkeypatch):
    client, store = review_client
    calls = []
    monkeypatch.setattr(chat, '_ready', lambda store, entry: entry['id'] == audio_review.MODEL_ID)

    async def infer(store, messages, mode, tokens, temperature, timeout, *, cancelled):
        calls.append({'selection': deepcopy(chat._inference_selection.get()), 'mode': mode})
        return {'text': json.dumps({'changes': {}, 'reasons': {}, 'actions': ['listen_and_compare']}),
                'finish_reason': 'stop'}

    monkeypatch.setattr(chat, '_infer', infer)
    monkeypatch.setattr(chat, '_download', lambda *args, **kwargs: pytest.fail('Advice must never start a download.'))
    assert client.get('/api/audio-review/config').status_code == 200
    session = upload(client, context={'settings_known': True, 'generation': {'seed': 42}, 'language': 'pl'})
    session = annotate(client, session).json()
    assert client.get('/api/audio-review/sessions/' + session['id']).status_code == 200
    assert recommendations(client, session, use_model=False)['result']['source'] == 'rules'
    assert calls == []
    # The user-triggered recommendation route defaults to the exact requested
    # coder. Measurements-only advice must be explicitly chosen instead.
    response = client.post('/api/audio-review/sessions/' + session['id'] + '/recommend', json={})
    assert response.status_code == 202
    result = settled(client, response.json()['id'])
    assert result['status'] == 'complete' and result['result']['source'] == 'model'
    assert calls == [{'selection': {'language': 'pl', 'requested_model_id': audio_review.MODEL_ID,
        'selected_model_id': audio_review.MODEL_ID, 'fallback_used': False, 'reason': None,
        'explicit_user_request': True}, 'mode': 'audio-tune'}]
    # Polling or restoring the completed case must not run the adviser again.
    assert client.get('/api/audio-review/sessions/' + session['id']).status_code == 200
    assert client.get('/api/jobs/' + result['id']).status_code == 200
    assert len(calls) == 1


def test_ai_uses_exact_model_text_facts_and_does_not_publish_a_stale_proposal(review_client, monkeypatch):
    client, store = review_client
    started, release = threading.Event(), threading.Event()
    calls = []
    monkeypatch.setattr(chat, '_ready', lambda store, entry: entry['id'] == audio_review.MODEL_ID)

    async def infer(store, messages, mode, tokens, temperature, timeout, *, cancelled):
        calls.append((chat._inference_selection.get(), messages, mode, tokens))
        started.set()
        await asyncio.to_thread(release.wait, 3)
        return {'text': json.dumps({'changes': {'guidance_scale': 2.5}, 'reasons': {'guidance_scale': 'Compare one small guidance change.'},
                                   'actions': ['compare_full_utterance']}), 'finish_reason': 'stop', 'ok': True}

    monkeypatch.setattr(chat, '_infer', infer)
    session = upload(client, context={'settings_known': True, 'generation': {'seed': 123, 'language_id': 'pl'}})
    session = annotate(client, session).json()
    response = client.post('/api/audio-review/sessions/' + session['id'] + '/recommend', json={'use_model': True})
    assert response.status_code == 202, response.text
    try:
        assert started.wait(2)
        changed = annotate(client, session, note='A new finding while AI was reading.').json()
        assert changed['revision'] > session['revision']
    finally:
        release.set()
    job = settled(client, response.json()['id'])
    assert job['status'] == 'complete' and job['result']['source'] == 'model'
    assert job['result']['stale'] is True
    assert client.get('/api/audio-review/sessions/' + session['id']).json()['recommendation'] is None
    selection, messages, mode, tokens = calls[0]
    assert selection['selected_model_id'] == audio_review.MODEL_ID and selection['fallback_used'] is False
    assert selection['language'] == 'pl' and json.loads(messages[1]['content'])['language'] == 'pl'
    assert mode == 'audio-tune' and tokens == 1024
    assert 'have NOT listened' in messages[0]['content']
    assert 'generated.wav' not in messages[1]['content'] and 'base64' not in messages[1]['content']


def test_cancel_reaps_worker_and_delete_keeps_the_user_original(review_client, tmp_path, monkeypatch):
    client, store = review_client
    started, ended = threading.Event(), threading.Event()

    def slow(store, folder, session, payload, progress, cancelled, *, quick_report=None, speech_busy=None):
        started.set()
        cancelled.wait(4)
        ended.set()
        if cancelled.is_set():
            raise InterruptedError('Cancelled as requested')
        return simple_analysis(store, folder, session, payload, progress, cancelled)

    monkeypatch.setattr(audio_review, 'run_audio_analysis', slow)
    original = tmp_path / 'my-source.wav'
    original.write_bytes(wav_bytes())
    session = upload(client, settle=False)
    assert started.wait(2)
    job_id = session['analysis_job']['id']
    response = client.post('/api/audio-review/jobs/' + job_id + '/cancel')
    assert response.status_code == 200 and response.json()['status'] == 'cancelled'
    assert ended.is_set()
    assert client.get(f"/api/audio-review/sessions/{session['id']}/generated.wav").content == wav_bytes()
    assert client.delete('/api/audio-review/sessions/' + session['id']).status_code == 200
    assert not (store.root / 'audio-review' / session['id']).exists()
    assert original.read_bytes() == wav_bytes()
    assert client.get('/api/audio-review/sessions/' + session['id']).status_code == 404


def test_analysis_is_serial_and_a_queued_review_can_be_cancelled(review_client, monkeypatch):
    client, store = review_client
    first_started, release = threading.Event(), threading.Event()
    calls = []

    def blocked(store, folder, session, payload, progress, cancelled, *, quick_report=None, speech_busy=None):
        calls.append(session['id'])
        first_started.set()
        while not release.wait(.01):
            if cancelled.is_set():
                raise InterruptedError('Review stopped')
        return simple_analysis(store, folder, session, payload, progress, cancelled)

    monkeypatch.setattr(audio_review, 'run_audio_analysis', blocked)
    first = upload(client, settle=False)
    try:
        assert first_started.wait(2)
        second = upload(client, settle=False)
        second_id = second['analysis_job']['id']
        response = client.post('/api/audio-review/jobs/' + second_id + '/cancel')
        assert response.status_code == 200 and response.json()['status'] == 'cancelled'
        assert calls == [first['id']]
        first_job = client.get('/api/jobs/' + first['analysis_job']['id']).json()
        assert first_job['status'] == 'running'
        assert (store.root / 'audio-review' / second['id'] / 'generated.wav').read_bytes() == wav_bytes()
    finally:
        release.set()
    assert settled(client, first['analysis_job']['id'])['status'] == 'complete'
    assert calls == [first['id']]


def test_retried_recommendation_returns_original_job_after_review_changes(review_client):
    client, _ = review_client
    saved = upload(client)
    base = '/api/audio-review/sessions/' + saved['id']
    request = {'use_model': False, 'request_id': 'b' * 32}
    result = client.post(base + '/recommend', json=request)
    assert result.status_code == 202
    first = settled(client, result.json()['id'])
    assert first['status'] == 'complete'

    notes = client.put(base + '/issues', json={'issues': []})
    assert notes.status_code == 200
    assert notes.json()['revision'] > saved['revision']
    replay = client.post(base + '/recommend', json=request)
    assert replay.status_code == 202, replay.text
    assert replay.json() == first
    changed = client.post(base + '/recommend', json={**request, 'use_model': True})
    assert changed.status_code == 409
    assert 'different content' in changed.json()['detail']


def test_active_review_keeps_separate_explicit_task_requests_distinct(review_client, monkeypatch):
    client, _ = review_client
    saved = upload(client)
    base = '/api/audio-review/sessions/' + saved['id']
    started, release = threading.Event(), threading.Event()

    manager = client.app.state.audio_review
    verify_audio = manager._verify_audio

    def blocked(*args, **kwargs):
        started.set()
        assert release.wait(4)
        return verify_audio(*args, **kwargs)

    monkeypatch.setattr(manager, '_verify_audio', blocked)
    request = {'request_id': 'a' * 32, 'use_model': False}
    result = client.post(base + '/recommend', json=request)
    assert result.status_code == 202
    job_id = result.json()['id']
    try:
        assert started.wait(2)
        replay = client.post(base + '/recommend', json=request)
        assert replay.status_code == 202 and replay.json()['id'] == job_id
        collision = client.post(base + '/recommend', json={**request, 'use_model': True})
        assert collision.status_code == 409
        assert 'different content' in collision.json()['detail']
        busy = client.post(base + '/recommend', json={**request, 'request_id': 'b' * 32})
        assert busy.status_code == 409
    finally:
        release.set()
    assert settled(client, job_id)['status'] == 'complete'


def test_active_analysis_accepts_only_matching_implicit_retries(review_client, monkeypatch):
    client, _ = review_client
    started, release = threading.Event(), threading.Event()

    def blocked(*args, **kwargs):
        started.set()
        assert release.wait(4)
        return simple_analysis(*args, **kwargs)

    monkeypatch.setattr(audio_review, 'run_audio_analysis', blocked)
    saved = upload(client, settle=False)
    base = '/api/audio-review/sessions/' + saved['id'] + '/analyse'
    job_id = saved['analysis_job']['id']
    try:
        assert started.wait(2)
        replay = client.post(base, json={'detailed': True})
        assert replay.status_code == 202 and replay.json()['id'] == job_id
        changed = client.post(base, json={'detailed': False})
        assert changed.status_code == 409
    finally:
        release.set()
    assert settled(client, job_id)['status'] == 'complete'


def test_audio_review_rejects_new_work_while_its_files_are_being_deleted(review_client, monkeypatch):
    client, _ = review_client
    saved = upload(client)
    manager = client.app.state.audio_review
    base = '/api/audio-review/sessions/' + saved['id']
    removing, release = threading.Event(), threading.Event()
    original = audio_review.owned_thread

    async def hold_delete(function, *args, **kwargs):
        if function is audio_review.shutil.rmtree:
            removing.set()
            assert await asyncio.to_thread(release.wait, 4)
        return await original(function, *args, **kwargs)

    monkeypatch.setattr(audio_review, 'owned_thread', hold_delete)
    deletion = client.portal.start_task_soon(manager.delete, saved['id'])
    try:
        assert removing.wait(2)
        retry = client.post(base + '/analyse', json={})
        assert retry.status_code == 409
        assert 'removing' in retry.json()['detail']
        assert client.put(base + '/issues', json={'issues': []}).status_code == 409
    finally:
        release.set()
    assert deletion.result(timeout=3)['deleted'] is True
    assert client.get(base).status_code == 404


def test_initial_job_start_failure_retains_the_committed_upload_for_retry(review_client, monkeypatch):
    client, store = review_client
    manager = client.app.state.audio_review
    original_start = manager.start

    async def disk_full(*args, **kwargs):
        raise OSError('Task history could not be saved: disk full')

    monkeypatch.setattr(manager, 'start', disk_full)
    session = upload(client, settle=False)
    assert session['analysis_job'] is None and session['active_job'] is None
    assert 'saved' in session['notice'] and 'retry' in session['notice']
    assert client.get(f"/api/audio-review/sessions/{session['id']}/generated.wav").content == wav_bytes()
    assert (store.root / 'audio-review' / session['id'] / 'session.json').is_file()
    monkeypatch.setattr(manager, 'start', original_start)
    retry = client.post('/api/audio-review/sessions/' + session['id'] + '/analyse', json={})
    assert retry.status_code == 202
    assert settled(client, retry.json()['id'])['status'] == 'complete'


def test_failed_analysis_retains_audio_and_can_be_retried(review_client, monkeypatch):
    client, store = review_client
    def fails(*args, **kwargs):
        raise RuntimeError('The optional speech tool could not run. Retry measurements.')
    monkeypatch.setattr(audio_review, 'run_audio_analysis', fails)
    session = upload(client, settle=False)
    job = settled(client, session['analysis_job']['id'])
    assert job['status'] == 'failed' and 'Retry' in job['message']
    assert client.get(f"/api/audio-review/sessions/{session['id']}/generated.wav").content == wav_bytes()
    monkeypatch.setattr(audio_review, 'run_audio_analysis', simple_analysis)
    retry = client.post('/api/audio-review/sessions/' + session['id'] + '/analyse', json={})
    assert retry.status_code == 202
    assert settled(client, retry.json()['id'])['status'] == 'complete'


def test_changed_review_audio_is_detected_before_another_analysis(review_client):
    client, store = review_client
    session = upload(client)
    path = store.root / 'audio-review' / session['id'] / 'generated.wav'
    path.write_bytes(wav_bytes(.8))
    response = client.post('/api/audio-review/sessions/' + session['id'] + '/analyse', json={})
    assert response.status_code == 202
    job = settled(client, response.json()['id'])
    assert job['status'] == 'failed' and 'changed' in job['message']


def test_bounded_request_bodies_bad_context_and_truncated_wavs_are_rejected(review_client, monkeypatch):
    client, store = review_client
    response = client.post('/api/audio-review/sessions/not-a-session/recommend', content='{}',
                           headers={'content-type': 'application/json', 'content-length': '999999999'})
    assert response.status_code == 413
    invalid = client.post('/api/audio-review/sessions', files={'generated': ('voice.wav', wav_bytes(), 'audio/wav')},
                          data={'context': json.dumps({'expected_text': 'x' * 33000})})
    assert invalid.status_code == 413
    no_original = client.post('/api/audio-review/sessions', files={'generated': ('voice.wav', wav_bytes(), 'audio/wav')},
                              data={'context': json.dumps({'settings_known': True})})
    assert no_original.status_code == 422
    bad_wav = client.post('/api/audio-review/sessions', files={'generated': ('voice.wav', wav_bytes()[:100], 'audio/wav')})
    assert bad_wav.status_code == 422
    assert client.get('/api/audio-review/sessions').json() == []
    assert list((store.root / 'audio-review').glob('*')) == []
    monkeypatch.setattr(audio_review, 'MAX_FILE', 1024)
    too_big = client.post('/api/audio-review/sessions', files={'generated': ('voice.wav', wav_bytes(), 'audio/wav')})
    assert too_big.status_code == 413
    assert client.get('/api/audio-review/sessions').json() == []


def test_paths_and_reference_limits_do_not_escape_the_private_review_folder(review_client):
    client, store = review_client
    traversal = client.get('/api/audio-review/sessions/%2e%2e%5cprivate/../metadata.json')
    assert traversal.status_code in (400, 404, 422)
    with pytest.raises(ValueError):
        client.app.state.audio_review.folder('../outside')
    long_reference = client.post('/api/audio-review/sessions', files={
        'generated': ('generated.wav', wav_bytes(), 'audio/wav'),
        'reference': ('reference.wav', wav_bytes(30.1, rate=8000), 'audio/wav'),
    })
    assert long_reference.status_code == 422
    assert client.get('/api/audio-review/sessions').json() == []


def test_replaced_wav_symlink_cannot_serve_or_analyse_an_outside_file(review_client, tmp_path):
    client, store = review_client
    session = upload(client)
    outside = tmp_path / 'outside-review.wav'
    outside.write_bytes(wav_bytes(.6))
    path = store.root / 'audio-review' / session['id'] / 'generated.wav'
    path.unlink()
    try:
        path.symlink_to(outside)
    except OSError:
        path.write_bytes(wav_bytes())
        pytest.skip('Windows does not permit symbolic links in this environment.')
    assert path.resolve() == outside.resolve()
    response = client.get(f"/api/audio-review/sessions/{session['id']}/generated.wav")
    assert response.status_code in (400, 404, 409, 422)
    assert response.content != outside.read_bytes()
    analysis = client.post('/api/audio-review/sessions/' + session['id'] + '/analyse', json={})
    if analysis.status_code == 202:
        assert settled(client, analysis.json()['id'])['status'] == 'failed'
    else:
        assert analysis.status_code in (400, 404, 409, 422)
    assert outside.read_bytes() == wav_bytes(.6)


def test_detailed_ranges_and_additional_schema_controls_are_bounded(review_client):
    client, store = review_client
    session = upload(client, reference=False)
    base = '/api/audio-review/sessions/' + session['id']
    assert client.get(base + '/reference.wav').status_code == 404
    assert client.post(base + '/analyse', json={'detailed': True, 'start': .8, 'end': 1.5}).status_code == 422
    assert client.post(base + '/analyse', json={'detailed': 'false'}).status_code == 422
    assert client.post(base + '/recommend', json={'use_model': False, 'gain': 3}).status_code == 422


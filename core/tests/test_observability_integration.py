import asyncio
import json
import logging
from types import SimpleNamespace

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart.observability import Observer, observer_scope
from mymio_heart.observability_integration import ProjectLogHandler, WorkspaceActivity
from mymio_heart.storage import Store


def saved_events(path):
    observer = Observer(Store(path))
    try:
        return observer.events(limit=200)['events']
    finally:
        observer.close()


def test_http_history_records_outcomes_without_bodies_ids_or_poll_noise(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        client.get('/api/health')
        client.get('/api/observability/operations')
        client.get('/api/observability/events')
        response = client.post('/api/synthesize', json={
            'text': 'PRIVATE_SENTENCE_123', 'reference_id': 'PRIVATE_REF', 'checkpoint_id': 'PRIVATE_MODEL'})
        assert response.status_code >= 400
        events = client.get('/api/observability/events', params={'limit': 200}).json()['events']
        api = [item for item in events if item['category'] == 'api']
        assert len(api) == 1 and api[0]['message'] == 'POST /api/synthesize'
        serialized = json.dumps(events)
        assert 'PRIVATE_SENTENCE' not in serialized and 'PRIVATE_REF' not in serialized
        assert 'api/health' not in serialized and 'api/observability' not in serialized
    assert any(event['event'] == 'app_stopped' for event in saved_events(tmp_path))


def test_frontend_errors_are_bounded_and_cannot_upload_message_or_stack(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        assert client.post('/api/observability/client', json={'event': 'browser_error',
            'error_type': 'TypeError', 'message': 'private'}).status_code == 422
        assert client.post('/api/observability/client', json={'event': 'browser_error',
            'error_type': 'C:\\private\\token'}).status_code == 422
        for _ in range(30):
            assert client.post('/api/observability/client', json={
                'event': 'unhandled_rejection', 'error_type': 'TypeError'}).status_code == 204
        events = client.get('/api/observability/events', params={'category': 'browser', 'limit': 200}).json()['events']
        assert len(events) == 20
        assert all(item['details'] == {'error_type': 'TypeError'} for item in events)


def test_project_logging_is_scoped_and_does_not_format_private_arguments(tmp_path):
    first, second = Store(tmp_path / 'a'), Store(tmp_path / 'b')
    left, right = Observer(first), Observer(second)
    handlers = [ProjectLogHandler(left), ProjectLogHandler(right)]
    logger = logging.getLogger('mymio_heart.integration_test')
    for handler in handlers:
        logger.addHandler(handler)
    try:
        logger.warning('OUTSIDE_CONTEXT')
        with observer_scope(left):
            logger.error('PRIVATE %s', {'token': 'SECRET_TOKEN', 'text': 'PRIVATE_TEXT'})
        assert not right.events()['events']
        events = left.events()['events']
        assert len(events) == 1
        assert events[0]['details']['module'] == logger.name
        assert 'PRIVATE' not in json.dumps(events) and 'SECRET' not in json.dumps(events)
    finally:
        for handler in handlers:
            logger.removeHandler(handler)
        left.close()
        right.close()


def test_job_and_provider_monitor_reports_only_changed_safe_state(tmp_path):
    store = Store(tmp_path)
    observer = Observer(store)
    provider = SimpleNamespace(status='disconnected', accepted=0, blocked=0, duplicates=0, dropped=0, invalid=0,
                               credentials={'token': 'SECRET'}, message='PRIVATE')
    activity = WorkspaceActivity(store, observer, SimpleNamespace(states={'streamlabs': provider}))
    job = {'id': 'test-job', 'kind': 'training', 'status': 'queued', 'message': 'PRIVATE_PATH C:\\Users\\private',
           'progress': None, 'eta_seconds': None, 'result': {'private': 'SECRET'}}
    store.data['jobs'].append(job)
    activity.capture()
    initial = observer.events()['latest_id']
    activity.capture()
    assert observer.events()['latest_id'] == initial
    job.update(status='running', progress=25, eta_seconds=12)
    activity.capture()
    op = observer.operations()[0]
    assert op['progress'] == 25 and op['remaining_percent'] == 75 and op['eta_seconds'] == 12
    job.update(status='complete', progress=100, eta_seconds=None)
    provider.status = 'connected'
    activity.capture()
    assert observer.operations()[0]['status'] == 'complete'
    serialized = json.dumps(observer.events()['events']) + json.dumps(observer.operations())
    assert 'PRIVATE' not in serialized and 'SECRET' not in serialized
    observer.close()


def test_import_job_history_reports_actionable_failure_stage_without_native_secrets(tmp_path):
    store = Store(tmp_path)
    observer = Observer(store)
    activity = WorkspaceActivity(store, observer, SimpleNamespace(states={}))
    item = {'id': 'failed-import', 'kind': 'voice-import', 'status': 'running', 'progress': None,
            'stage': 'Downloading source audio', 'eta_seconds': None}
    store.data['jobs'].append(item)
    activity.capture()
    item.update(status='failed', stage='Needs attention', reason_code='youtube_media_denied',
                safe_detail='YouTube refused the media download. Retry or upload a local recording.',
                message='Raw private C:\\Users\\Private\\secret.txt https://signed.invalid/token')
    activity.capture()
    operation = next(row for row in observer.operations() if row['id'] == 'job:failed-import')
    assert operation['details']['reason_code'] == 'youtube_media_denied'
    assert operation['stage'] == 'Needs attention'
    events = observer.events()['events']
    assert any('Retry or upload' in event['message'] for event in events)
    assert not any(word in json.dumps(events) for word in ('Private', 'signed.invalid', 'secret.txt'))
    observer.close()


def test_import_job_reuses_its_owner_operation_without_mirroring_stages(tmp_path):
    store = Store(tmp_path)
    observer = Observer(store)
    activity = WorkspaceActivity(store, observer, SimpleNamespace(states={}))
    identifier = observer.start('import', 'Prepare voices from media', stage='Downloading source audio')
    item = {'id': 'owned-import', 'kind': 'voice-import', 'status': 'running', 'progress': None,
            'stage': 'Checking the transcript', 'operation_id': identifier}
    store.data['jobs'].append(item)
    activity.capture()
    assert [row['id'] for row in observer.operations()] == [identifier]
    assert observer.operation_snapshot(identifier)['stage'] == 'Downloading source audio'
    item.update(status='complete', progress=100)
    observer.finish(identifier)
    activity.capture()
    assert [event['operation_id'] for event in observer.events(category='import')['events']] == [identifier, identifier]
    observer.close()


def test_speech_model_job_reports_download_bytes_and_indeterminate_registration(tmp_path):
    store = Store(tmp_path)
    observer = Observer(store)
    activity = WorkspaceActivity(store, observer, SimpleNamespace(states={}))
    item = {'id': 'speech-model', 'kind': 'download:omnivoice', 'status': 'running', 'stage': 'check_source'}
    store.data['jobs'].append(item)
    activity.capture()
    item.update(stage='transfer', progress=41)
    activity.capture()
    download = observer.operation_snapshot('job:speech-model')
    assert download['stage'] == 'Downloading and verifying model files'
    assert download['progress_basis'] == 'bytes' and download['progress'] == 41
    item.update(stage='register', progress=99)
    activity.capture()
    registration = observer.operation_snapshot('job:speech-model')
    assert registration['stage'] == 'Registering the verified model'
    assert registration['progress'] is None and registration['eta_seconds'] is None
    observer.close()


def test_queued_speech_is_visible_before_engine_access_and_cancelled_safely(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app) as client:
        async def run():
            async with app.state.engine_access:
                task = asyncio.create_task(app.state.render_speech(SimpleNamespace()))
                await asyncio.sleep(0.02)
                op = app.state.observability.operations()[0]
                assert op['status'] == 'queued'
                assert op['stage'] == 'Waiting for the speech engine'
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
                assert app.state.observability.operations()[0]['status'] == 'cancelled'
        client.portal.call(run)


def test_stale_job_scan_cannot_regress_an_explicit_worker_update(tmp_path):
    store = Store(tmp_path)
    observer = Observer(store)
    activity = WorkspaceActivity(store, observer, SimpleNamespace(states={}))
    item = {'id': 'owned', 'kind': 'training', 'status': 'queued', 'progress': None, 'eta_seconds': None}
    store.data['jobs'].append(item)
    stale = dict(item)
    item.update(status='running', progress=60, eta_seconds=4)
    activity.record_job(item)
    activity.record_job(stale)
    assert observer.operations()[0]['status'] == 'running'
    assert observer.operations()[0]['progress'] == 60
    observer.close()


def test_two_app_workspaces_keep_operations_history_and_settings_separate(tmp_path):
    with TestClient(create_app(tmp_path / 'a')) as left, TestClient(create_app(tmp_path / 'b')) as right:
        left.put('/api/observability/settings', json={'show_live_logs': True, 'record_history': False})
        left.post('/api/observability/client', json={'event': 'browser_error', 'error_type': 'TypeError'})
        assert not right.get('/api/observability/settings').json()['show_live_logs']
        assert right.get('/api/observability/events', params={'category': 'browser'}).json()['events'] == []
        assert len(left.get('/api/observability/events', params={'category': 'browser'}).json()['events']) == 1


def test_failed_synthesis_and_timeline_finish_their_operation(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        for endpoint, payload in [('/api/synthesize', {'text': 'PRIVATE', 'reference_id': 'missing'}),
                                  ('/api/timeline', {'reference_id': 'missing', 'blocks': [{'id': 'first', 'text': 'PRIVATE'}]})]:
            response = client.post(endpoint, json=payload)
            assert response.status_code >= 400
        ops = client.get('/api/observability/operations').json()['operations']
        assert len(ops) == 2 and all(item['status'] == 'failed' for item in ops)
        assert 'PRIVATE' not in json.dumps(ops)


@pytest.mark.parametrize('failure', ['triggers', 'integrations'])
def test_partial_startup_reaps_previously_started_workers(tmp_path, monkeypatch, failure):
    import mymio_heart.app as module
    from mymio_heart.live_queue import LiveQueue
    real_close = LiveQueue.close
    closed = []

    async def close(self):
        await real_close(self)
        closed.append(all(task.done() for task in self.tasks))

    def fail(*args, **kwargs):
        raise RuntimeError('Expected startup failure')

    monkeypatch.setattr(LiveQueue, 'close', close)
    monkeypatch.setattr(module, 'ChatTriggers' if failure == 'triggers' else 'IntegrationManager', fail)
    with pytest.raises(RuntimeError, match='Expected startup failure'):
        with TestClient(create_app(tmp_path)):
            pass
    assert closed == [True]


def test_rejected_stream_request_is_failed_not_complete(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app) as client:
        with client.websocket_connect('/ws/stream') as stream:
            stream.send_json({'text': 'Private', 'reference_id': 'none',
                              'segments': [{'text': 'Private', 'reference_id': 'none'}]})
            assert stream.receive_json()['type'] == 'status'
            assert stream.receive_json()['type'] == 'error'
        ops = client.get('/api/observability/operations').json()['operations']
        assert ops[0]['status'] == 'failed'
        assert ops[0]['details']['reason_code'] == 'unsupported_stream_segments'


def test_chat_close_failure_does_not_skip_speech_and_activity_cleanup(tmp_path, monkeypatch):
    import mymio_heart.chat_runtime as chat_runtime
    from mymio_heart.engine import SpeechEngine
    original_close = SpeechEngine.close
    closed = []

    def fail(store):
        raise RuntimeError('PRIVATE_EXCEPTION_TEXT')

    def close(engine):
        original_close(engine)
        closed.append(True)

    monkeypatch.setattr(chat_runtime, 'close_runtime', fail)
    monkeypatch.setattr(SpeechEngine, 'close', close)
    app = create_app(tmp_path)
    with TestClient(app):
        pass
    assert closed == [True] and app.state.activity.task.done() and app.state.observability.closed
    history = json.dumps(saved_events(tmp_path))
    assert 'component_close_failed' in history and 'PRIVATE_EXCEPTION_TEXT' not in history

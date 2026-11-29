import asyncio
from copy import deepcopy
import json
import sqlite3
import threading
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from mymio_heart import observability as diagnostics
from mymio_heart.sandbox import PrivateStore
from mymio_heart.storage import Store


@pytest.fixture
def observed(tmp_path):
    store = Store(tmp_path)
    observer = diagnostics.Observer(store)
    store._observability = observer
    yield store, observer
    observer.close()


def saved_rows(observer):
    return observer._history.query(limit=200)['events'] if observer._history is not None else []


def test_background_history_overload_preserves_live_events_with_one_warning(tmp_path, monkeypatch):
    monkeypatch.setattr(diagnostics, 'MAX_PENDING_HISTORY', 2)
    observer = diagnostics.Observer(Store(tmp_path), background_history=True)
    entered, release = threading.Event(), threading.Event()
    commit = observer._commit_history_batch

    def slow_commit(batch):
        entered.set()
        assert release.wait(5)
        commit(batch)

    monkeypatch.setattr(observer, '_commit_history_batch', slow_commit)
    try:
        observer.emit(event='first')
        assert entered.wait(3)
        for sequence in range(4):
            observer.emit(event=f'buffered_{sequence}')
        rows = [row['event'] for row in observer.events()['events']]
        assert rows.count('history_buffer_full') == 1
        assert 'buffered_3' in rows
    finally:
        release.set()
        observer.close()

    history = diagnostics.HistoryStore(tmp_path)
    try:
        assert [row['event'] for row in history.query(limit=20)['events']] == ['first', 'buffered_0', 'buffered_1']
    finally:
        history.close()


def test_unattached_stores_and_private_views_are_noop_without_file_creation(tmp_path):
    store = Store(tmp_path)
    before = store.path.read_bytes()
    assert diagnostics.observe(store, message='No service attached') is None
    with diagnostics.operation(PrivateStore(store), 'speech', 'Generate speech') as identifier:
        assert diagnostics.current_operation_id() == identifier
        diagnostics.observe(store, details={'completed_steps': 1})
    assert diagnostics.current_operation_id() is None and diagnostics.current_observer() is None
    assert not (store.root / 'logs').exists() and store.path.read_bytes() == before


def test_events_are_utf8_monotonic_persisted_and_defensive_copies(observed):
    store, observer = observed
    first = observer.emit(category='speech', event='ready', message='Zażółć gęślą jaźń.', details={'completed_steps': 2})
    second = observer.emit(category='speech', event='done', message='Dziękuję.')
    assert first['id'] < second['id'] and first['timestamp'].endswith('Z')
    first['details']['completed_steps'] = 999
    assert observer.events()['events'][0]['details']['completed_steps'] == 2
    assert saved_rows(observer)[0]['message'] == first['message']
    restarted = diagnostics.Observer(store)
    assert [row['id'] for row in restarted.events()['events']] == [first['id'], second['id']]
    assert restarted.emit(message='Restarted')['id'] > second['id']
    restarted.close()


def test_record_history_only_controls_disk_and_footer_only_controls_visibility(observed):
    store, observer = observed
    observer.emit(message='Before pausing history')
    disk = saved_rows(observer)
    assert observer.set_settings({'record_history': False}) == {'show_live_logs': False, 'record_history': False}
    observer.emit(message='Live only')
    observer.set_settings({'show_live_logs': True})
    assert saved_rows(observer) == disk
    assert observer.events()['events'][-1]['message'] == 'Live only'
    assert Store(store.root).data[diagnostics.SETTINGS_KEY] == {'show_live_logs': True, 'record_history': False}
    observer.set_settings({'record_history': True, 'show_live_logs': False})
    observer.emit(message='History resumed')
    assert 'History resumed' in [row['message'] for row in saved_rows(observer)]
    assert 'Live only' not in [row['message'] for row in saved_rows(observer)]


def test_database_history_retention_is_bounded_and_keeps_the_newest_records(tmp_path):
    store = Store(tmp_path)
    observer = diagnostics.Observer(store, max_history_bytes=16384, event_capacity=5)
    for index in range(40):
        latest = observer.emit(message=f'Event {index}: ' + 'x' * 230,
            details={'model_name': 'm' * 160, 'mode': 'f' * 160, 'device': 'c' * 160})
    rows = saved_rows(observer)
    assert observer.database_path.exists() and not observer.history_path.exists() and not observer.backup_path.exists()
    assert 0 < len(rows) < 40
    assert sum(len(json.dumps(row, ensure_ascii=False, separators=(',', ':')).encode('utf-8')) for row in rows) <= 16384
    assert len(observer._events) == 5
    observer.close()
    restarted = diagnostics.Observer(store, max_history_bytes=16384, event_capacity=5)
    assert restarted.events()['latest_id'] == latest['id']
    assert restarted.events()['events'][-1]['message'].startswith('Event 39:')
    restarted.close()


def test_malformed_history_does_not_break_startup_or_expose_unsafe_details(tmp_path):
    store = Store(tmp_path)
    path = store.root / 'logs' / 'observability.jsonl'
    path.parent.mkdir()
    path.write_text('not json\n' + json.dumps({'id': 1, 'timestamp': '2026-11-11T00:00:00Z',
        'level': 'warning', 'category': 'speech', 'event': 'old', 'message': r'Failed in C:\Users\private\voice.wav',
        'details': {'prompt': 'Do not retain', 'model_id': 'qwen3', 'prompt_tokens': 12}}) + '\n', encoding='utf-8')
    observer = diagnostics.Observer(store)
    row = observer.events()['events'][0]
    assert row['message'] == 'Failed in [path]'
    assert row['details'] == {'model_id': 'qwen3', 'prompt_tokens': 12}
    observer.close()


def test_details_and_messages_redact_credentials_paths_and_untrusted_content(observed):
    _, observer = observed
    row = observer.emit(message=r'Authorization: Bearer PRIVATE_TOKEN failed in C:\Users\private\model.gguf https://secret.example/?key=x',
        details={'api_key': 'SECRET', 'password': 'PASS', 'prompt': 'FULL PROMPT', 'transcript': 'VOICE CONTENT',
            'model_path': r'C:\Users\private\model.gguf', 'generated_text': 'MODEL TEXT',
            'model_id': 'qwen3-0.6b-q8', 'scope': 'stage', 'completed_steps': 4, 'total_steps': 16,
            'prompt_tokens': 12, 'completion_tokens': 3, 'prompt_seconds': .1, 'eta_estimated': True,
            'nested': {'secret': 'NO', 'generation_seconds': .3}, 'unsafe_object': object()})
    serialized = json.dumps(row)
    assert all(value not in serialized for value in ('PRIVATE_TOKEN', 'SECRET', 'PASS', 'FULL PROMPT', 'VOICE CONTENT', 'MODEL TEXT', 'Users', 'secret.example'))
    assert row['details']['prompt_tokens'] == 12 and row['details']['completed_steps'] == 4
    assert row['details']['scope'] == 'stage' and row['details']['nested'] == {'generation_seconds': .3}
    assert len(json.dumps(saved_rows(observer)[0], ensure_ascii=False).encode()) < diagnostics.MAX_EVENT_BYTES


def test_details_have_global_size_depth_and_collection_bounds():
    value = diagnostics.sanitize_details({'metrics': {f'count_{index}': index for index in range(1000)},
        'model_ids': ['x' * 10000] * 1000, 'nested': {'nested': {'nested': {'model_id': 'too deep'}}},
        'bad_float': float('nan'), 'huge': 1 << 10000})
    assert len(value['metrics']) <= 24 and len(value['model_ids']) <= 8
    assert len(json.dumps(value).encode()) <= 4096 and 'bad_float' not in value and 'huge' not in value


def test_history_write_failure_is_honest_once_and_never_breaks_live_events(observed, monkeypatch):
    _, observer = observed
    def fail(event):
        raise OSError(r'Cannot write C:\private\secret\logs')
    monkeypatch.setattr(observer, '_write', fail)
    observer.emit(message='First live event')
    observer.emit(message='Second live event')
    rows = observer.events()['events']
    failures = [row for row in rows if row['event'] == 'history_write_failed']
    assert len(failures) == 1 and failures[0]['level'] == 'warning'
    assert 'private' not in json.dumps(rows) and rows[-1]['message'] == 'Second live event'


def test_settings_failed_save_rolls_back(observed, monkeypatch):
    store, observer = observed
    before = deepcopy(store.data)
    monkeypatch.setattr(store, 'save', lambda: (_ for _ in ()).throw(OSError('disk full')))
    with pytest.raises(Exception, match='previous choices are kept'):
        observer.set_settings({'record_history': False})
    assert store.data == before and observer.settings() == diagnostics.DEFAULT_SETTINGS


def test_settings_waiting_for_store_never_blocks_store_owned_observation(observed):
    store, observer = observed
    original = store.lock
    waiting = threading.Event()
    failures = []

    class ProbedLock:
        def __enter__(self):
            if threading.current_thread().name == 'observability-settings-writer':
                waiting.set()
            original.acquire()
            return self

        def __exit__(self, *args):
            original.release()

    store.lock = ProbedLock()

    def save():
        try:
            observer.set_settings({'record_history': False})
        except BaseException as error:
            failures.append(error)

    writer = threading.Thread(target=save, name='observability-settings-writer', daemon=True)
    acquired = False
    with store.lock:
        writer.start()
        assert waiting.wait(2)
        acquired = observer._lock.acquire(timeout=.5)
        if acquired:
            try:
                assert observer.emit(message='Atomic workflow observation') is not None
            finally:
                observer._lock.release()
    writer.join(2)
    assert acquired and not writer.is_alive() and not failures
    assert observer.settings()['record_history'] is False


def test_concurrent_partial_settings_writers_preserve_both_acknowledged_choices(observed, monkeypatch):
    store, observer = observed
    original_save = store.save
    first_saving, release = threading.Event(), threading.Event()
    failures = []

    def blocked_save():
        if threading.current_thread().name == 'footer-writer':
            first_saving.set()
            assert release.wait(2)
        original_save()

    def update(changes):
        try:
            observer.set_settings(changes)
        except BaseException as error:
            failures.append(error)

    monkeypatch.setattr(store, 'save', blocked_save)
    first = threading.Thread(target=update, args=({'show_live_logs': True},), name='footer-writer', daemon=True)
    second = threading.Thread(target=update, args=({'record_history': False},), daemon=True)
    first.start()
    assert first_saving.wait(2)
    second.start()
    release.set()
    first.join(2)
    second.join(2)
    assert not failures and not first.is_alive() and not second.is_alive()
    assert observer.settings() == {'show_live_logs': True, 'record_history': False}
    assert store.data[diagnostics.SETTINGS_KEY] == observer.settings()


def test_pagination_and_filters_are_bounded_and_chronological(observed):
    _, observer = observed
    rows = [observer.emit(level='warning' if index % 2 else 'info', category='speech' if index < 3 else 'ai',
        event='step', message=f'needle {index}') for index in range(6)]
    tail = observer.events(limit=2)
    assert [row['id'] for row in tail['events']] == [row['id'] for row in rows[-2:]] and tail['has_more']
    page = observer.events(after_id=rows[0]['id'], before_id=rows[4]['id'], limit=2)
    assert [row['id'] for row in page['events']] == [rows[1]['id'], rows[2]['id']] and page['has_more']
    assert len(observer.events(level='warning', category='speech')['events']) == 1
    assert observer.events(search='NEEDLE 4')['events'][0]['id'] == rows[4]['id']


def test_stage_progress_is_honest_and_new_indeterminate_stage_clears_counters(observed):
    _, observer = observed
    identifier = observer.start('speech', 'Generate voice', status='queued')
    observer.update(identifier, status='running', stage='Generating', progress=25, progress_basis='diffusion_steps', eta_seconds=3,
        details={'completed_steps': 4, 'total_steps': 16, 'task_index': 0, 'scope': 'stage', 'eta_estimated': True})
    running = observer.operations()[0]
    assert running['progress'] == 25 and running['remaining_percent'] == 75 and running['progress_basis'] == 'steps'
    assert running['details']['scope'] == 'stage' and running['eta_seconds'] == 3
    observer.update(identifier, stage='Decoding', progress=None, eta_seconds=None, details={})
    decoding = observer.operations()[0]
    assert decoding['progress'] is None and decoding['remaining_percent'] is None and decoding['eta_seconds'] is None
    assert decoding['details'] == {} and decoding['progress_basis'] == 'unknown'
    finished = observer.finish(identifier)
    assert finished['status'] == 'complete' and finished['progress'] == 100 and finished['remaining_percent'] == 0
    assert observer.update(identifier, progress=1) is None


def test_invalid_progress_does_not_invent_a_completion_or_eta(observed):
    _, observer = observed
    identifier = observer.start('speech', 'Generate voice')
    for invalid in (-1, 101, float('nan'), float('inf'), True, 1 << 10000):
        observer.update(identifier, progress=invalid)
    for invalid in (-1, float('nan'), float('inf'), True, 1 << 10000):
        observer.update(identifier, eta_seconds=invalid)
    snapshot = observer.operations()[0]
    assert snapshot['progress'] is None and snapshot['eta_seconds'] is None


def test_group_metadata_survives_history_reload_and_preserves_event_outcomes(tmp_path):
    store = Store(tmp_path)
    observer = diagnostics.Observer(store)
    identifier = observer.start('persona', 'Live persona reply')
    observer.update(identifier, stage='Looking up facts', message='Checking sources for context.')
    observer.emit(category='model', event='persona_news_lookup', operation_id=identifier,
                  details={'status': 'no_sources', 'query': 'PRIVATE'})
    ended = observer.finish(identifier, 'failed', message='The local model stopped.', details={'elapsed_seconds': 999})
    observer.close()

    restored = diagnostics.Observer(store)
    try:
        rows = restored.events(search='Live persona reply')['events']
        assert all(row['operation_id'] == identifier for row in rows)
        assert [row['event'] for row in rows] == ['operation_started', 'stage_changed', 'persona_news_lookup', 'operation_failed']
        assert rows[1]['message'] == 'Checking sources for context.'
        assert rows[1]['details']['stage'] == 'Looking up facts'
        assert rows[2]['details']['status'] == 'no_sources' and 'PRIVATE' not in json.dumps(rows)
        assert rows[-1]['details']['status'] == 'failed'
        assert rows[-1]['details']['elapsed_seconds'] == ended['elapsed_seconds'] < 999
    finally:
        restored.close()


def test_saved_history_is_pageable_and_searchable_beyond_the_ram_ring(tmp_path):
    observer = diagnostics.Observer(Store(tmp_path), event_capacity=3)
    rows = [observer.emit(message=f'Historical entry {index}', category='speech' if index < 3 else 'ai') for index in range(12)]
    assert len(observer._events) == 3
    recent = observer.events(limit=2)
    assert [row['id'] for row in recent['events']] == [row['id'] for row in rows[-2:]]
    previous = observer.events(before_id=rows[-2]['id'], limit=4)
    assert [row['id'] for row in previous['events']] == [row['id'] for row in rows[-6:-2]]
    assert previous['has_more']
    assert observer.events(search='entry 1')['events'][0]['id'] == rows[1]['id']
    assert len(observer.events(category='speech')['events']) == 3
    forward = observer.events(after_id=rows[0]['id'], limit=2)
    assert [row['id'] for row in forward['events']] == [rows[1]['id'], rows[2]['id']]
    observer.set_settings({'record_history': False})
    observer.emit(message='Live without saving')
    assert observer.events(search='Historical entry 0')['events'][0]['id'] == rows[0]['id']
    observer.close()


def test_legacy_import_preserves_both_original_files_and_all_retained_rows(tmp_path, monkeypatch):
    store = Store(tmp_path)
    directory = tmp_path / 'logs'
    directory.mkdir()
    records = [{'id': index + 1, 'timestamp': '2026-11-11T00:00:00Z', 'level': 'info',
                'category': 'legacy', 'event': 'imported', 'message': f'Legacy item {index}', 'details': {}}
               for index in range(2105)]
    paths = [directory / 'observability.1.jsonl', directory / 'observability.jsonl']
    for path, rows in zip(paths, (records[:1000], records[1000:])):
        path.write_text(''.join(json.dumps(row) + '\n' for row in rows), encoding='utf-8')
    originals = [path.read_bytes() for path in paths]
    observer = diagnostics.Observer(store, event_capacity=3)
    assert len(observer._events) == 3
    assert observer.events(after_id=17, before_id=19)['events'][0]['message'] == 'Legacy item 17'
    all_rows, cursor = [], 0
    while True:
        page = observer.events(after_id=cursor, limit=200)
        all_rows.extend(page['events'])
        if not page['has_more']:
            break
        cursor = page['events'][-1]['id']
    assert [row['id'] for row in all_rows] == list(range(1, 2106))
    newest = observer.emit(message='New SQLite event')
    observer.close()
    def no_legacy_parse(*args, **kwargs):
        raise AssertionError('Completed migrations must not parse legacy files on restart')
    monkeypatch.setattr(diagnostics.Observer, '_read_history_blob', no_legacy_parse)
    restarted = diagnostics.Observer(store, event_capacity=3)
    assert restarted.events(after_id=2105)['events'][0]['id'] == newest['id']
    assert [path.read_bytes() for path in paths] == originals
    restarted.close()


def test_invalid_unicode_legacy_message_is_sanitized_without_losing_other_records(tmp_path):
    store = Store(tmp_path)
    path = tmp_path / 'logs' / 'observability.jsonl'
    path.parent.mkdir()
    rows = [{'id': index + 1, 'timestamp': '2026-11-11T00:00:00Z', 'level': 'info', 'message': message}
            for index, message in enumerate(('Valid Polish: Cześć 😊', 'Broken surrogate: \ud800'))]
    path.write_text(''.join(json.dumps(row) + '\n' for row in rows), encoding='utf-8')
    original = path.read_bytes()
    observer = diagnostics.Observer(store)
    messages = [row['message'] for row in observer.events()['events']]
    assert messages == ['Valid Polish: Cześć 😊', 'Broken surrogate: ?']
    assert path.read_bytes() == original and observer.database_path.exists()
    observer.close()


def test_corrupt_database_keeps_live_diagnostics_and_retains_original_file(tmp_path):
    store = Store(tmp_path)
    path = tmp_path / 'logs' / 'observability.sqlite3'
    path.parent.mkdir()
    path.write_bytes(b'Invalid SQLite database')
    observer = diagnostics.Observer(store)
    observer.emit(message='Still live')
    observer.emit(message='Another live event')
    events = observer.events()['events']
    assert len([row for row in events if row['event'] == 'history_write_failed']) == 1
    assert events[-1]['message'] == 'Another live event'
    assert path.read_bytes() == b'Invalid SQLite database'
    observer.close()


def test_sqlite_failures_fall_back_to_ram_without_logging_exception_details(observed, monkeypatch):
    _, observer = observed
    first = observer.emit(message='Before SQL read failure')
    def fail(**kwargs):
        raise sqlite3.OperationalError('PRIVATE DATABASE CONTENT')
    monkeypatch.setattr(observer._history, 'query', fail)
    for _ in range(2):
        rows = observer.events()['events']
        assert any(row['id'] == first['id'] for row in rows)
    assert len([row for row in rows if row['event'] == 'history_write_failed']) == 1
    assert 'PRIVATE' not in json.dumps(rows)


def test_history_query_does_not_hold_observer_lock(observed, monkeypatch):
    _, observer = observed
    observer.emit(message='Saved event')
    entered, release = threading.Event(), threading.Event()
    query = observer._history.query
    def blocked(**kwargs):
        entered.set()
        assert release.wait(2)
        return query(**kwargs)
    monkeypatch.setattr(observer._history, 'query', blocked)
    thread = threading.Thread(target=observer.events, daemon=True)
    thread.start()
    assert entered.wait(2)
    acquired = observer._lock.acquire(timeout=.5)
    if acquired:
        observer._lock.release()
    release.set()
    thread.join(2)
    assert acquired and not thread.is_alive()


def test_saved_sql_search_only_merges_unsaved_ram_events(observed, monkeypatch):
    _, observer = observed
    for index in range(20):
        observer.emit(message=f'Saved item {index}')
    observer.set_settings({'record_history': False})
    unsaved = observer.emit(message='Unique live item')
    original = diagnostics.json.dumps
    scanned_ids = []
    def counted(value, *args, **kwargs):
        if isinstance(value, dict) and 'id' in value and 'message' in value:
            scanned_ids.append(value['id'])
        return original(value, *args, **kwargs)
    monkeypatch.setattr(diagnostics.json, 'dumps', counted)
    assert observer.events(search='Unique live item')['events'] == [unsaved]
    assert scanned_ids == [unsaved['id']]


def test_operation_ring_evicts_finished_items_first(observed, monkeypatch):
    _, observer = observed
    monkeypatch.setattr(diagnostics, 'MAX_OPERATIONS', 3)
    first = observer.start('speech', 'First')
    observer.finish(first)
    active = observer.start('speech', 'Active')
    observer.start('speech', 'Third')
    observer.start('speech', 'Fourth')
    assert len(observer.operations()) == 3 and not observer.has_operation(first) and observer.has_operation(active)


def test_operation_context_is_inherited_by_threads_and_private_views_only_for_same_owner(observed, tmp_path):
    store, observer = observed
    other = Store(tmp_path / 'other')
    second = diagnostics.Observer(other)
    other._observability = second
    with diagnostics.operation(store, 'speech', 'Outer') as outer:
        with diagnostics.operation(PrivateStore(store), 'speech', 'Nested') as nested:
            assert nested == outer
        async def in_thread():
            return await asyncio.to_thread(lambda: diagnostics.observe(PrivateStore(store), message='Thread event'))
        assert asyncio.run(in_thread())['operation_id'] == outer
        with diagnostics.operation(other, 'ai', 'Other workspace') as foreign:
            assert foreign != outer and diagnostics.current_observer() is second
        assert diagnostics.current_operation_id() == outer
    assert diagnostics.current_observer() is None and diagnostics.current_operation_id() is None
    assert len(observer.operations()) == 1 and observer.operations()[0]['status'] == 'complete'
    assert len(second.operations()) == 1 and second.operations()[0]['id'] == foreign
    second.close()


class MarkedCancellation(RuntimeError):
    _mymio_cancelled = True


@pytest.mark.parametrize('error,status', [(RuntimeError('private message'), 'failed'), (asyncio.CancelledError(), 'cancelled'),
                                       (GeneratorExit(), 'cancelled'), (MarkedCancellation(), 'cancelled')])
def test_operation_errors_and_cancellation_finish_without_logging_exception_content(observed, error, status):
    store, observer = observed
    with pytest.raises(type(error)):
        with diagnostics.operation(store, 'speech', 'Generate speech'):
            raise error
    assert observer.operations()[0]['status'] == status
    assert 'private message' not in json.dumps(observer.events())
    assert diagnostics.current_operation_id() is None


def test_observer_scope_binds_logger_context_without_cross_workspace_operation_leak(observed, tmp_path):
    store, observer = observed
    other = diagnostics.Observer(Store(tmp_path / 'other'))
    with diagnostics.operation(store, 'speech', 'Generate speech') as identifier:
        with diagnostics.observer_scope(other):
            assert diagnostics.current_observer() is other and diagnostics.current_operation_id() is None
            assert other.emit(message='Other')['operation_id'] is None
        assert diagnostics.current_operation_id() == identifier
    other.close()


def test_api_status_reads_do_not_create_log_files_and_settings_validation_is_strict(observed):
    store, observer = observed
    app = FastAPI()
    app.state.store = store
    app.include_router(diagnostics.router)
    with TestClient(app) as client:
        assert client.get('/api/observability/settings').json() == diagnostics.DEFAULT_SETTINGS
        assert client.get('/api/observability/events').json()['events'] == []
        assert client.get('/api/observability/operations').json() == {'operations': []}
        assert not observer.history_path.exists()
        assert not observer.database_path.exists()
        assert client.put('/api/observability/settings', json={'show_live_logs': True}).json() == {'show_live_logs': True, 'record_history': True}
        assert client.put('/api/observability/settings', json={'record_history': 'yes'}).status_code == 422
        assert client.put('/api/observability/settings', json={'unknown': True}).status_code == 422
        assert client.get('/api/observability/events?limit=201').status_code == 422
        assert client.get('/api/observability/events?after_id=-1').status_code == 422
        observer.emit(category='speech', level='error', message='Failure')
        assert client.get('/api/observability/events?level=error&category=speech&search=failure').json()['events'][0]['message'] == 'Failure'


def test_unattached_api_is_honest_instead_of_autocreating_service(tmp_path):
    app = FastAPI()
    app.state.store = Store(tmp_path)
    app.include_router(diagnostics.router)
    with TestClient(app) as client:
        assert client.get('/api/observability/events').status_code == 503
    assert not (tmp_path / 'logs').exists()


def request_for(store, headers=None):
    async def disconnected():
        return False
    return SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=store)),
                           headers=headers or {}, is_disconnected=disconnected)


def test_sse_replays_cursor_emits_operations_and_live_events_and_cleans_up(observed):
    store, observer = observed
    first = observer.emit(message='First')
    second = observer.emit(message='Second')

    async def check():
        response = await diagnostics.stream(request_for(store), after_id=first['id'])
        iterator = response.body_iterator
        assert response.media_type == 'text/event-stream'
        frame = await anext(iterator)
        assert f'id: {second["id"]}' in frame and 'event: log' in frame
        assert 'event: operations' in await anext(iterator)
        live = observer.emit(message='Live')
        assert f'id: {live["id"]}' in await asyncio.wait_for(anext(iterator), 1)
        await iterator.aclose()
        assert not observer._subscribers

    asyncio.run(check())


def test_last_event_id_wins_over_an_older_url_cursor(observed):
    store, observer = observed
    first = observer.emit(message='First')
    second = observer.emit(message='Second')

    async def check():
        response = await diagnostics.stream(request_for(store, {'last-event-id': str(second['id'])}), after_id=first['id'])
        assert 'event: operations' in await anext(response.body_iterator)
        await response.body_iterator.aclose()
    asyncio.run(check())


def test_sse_replay_gap_and_slow_subscriber_queues_are_bounded(tmp_path):
    store = Store(tmp_path)
    observer = diagnostics.Observer(store, event_capacity=3, subscriber_capacity=2)
    store._observability = observer
    first = observer.emit(message='Expired')
    for index in range(4):
        observer.emit(message=f'Kept {index}')

    async def check():
        response = await diagnostics.stream(request_for(store), after_id=first['id'])
        assert '"reason":"history_gap"' in await anext(response.body_iterator)
        await response.body_iterator.aclose()
        response = await diagnostics.stream(request_for(store), after_id=observer.events()['latest_id'] + 1)
        assert '"reason":"cursor_ahead"' in await anext(response.body_iterator)
        await response.body_iterator.aclose()
        subscriber, _, _, _ = observer.subscribe(observer.events()['latest_id'])
        for index in range(5):
            observer.emit(message=f'New {index}')
        records, gap, closed = observer.poll(subscriber, first['id'])
        assert len(records) == 2 and gap['dropped_count'] == 3 and gap['reason'] == 'slow_subscriber'
        assert not closed
        observer.unsubscribe(subscriber)
        assert not observer._subscribers

    asyncio.run(check())
    observer.close()


def test_close_wakes_subscribers_and_stops_new_collection(observed):
    _, observer = observed
    async def check():
        subscriber, _, _, _ = observer.subscribe()
        observer.close()
        await asyncio.wait_for(subscriber.signal.wait(), 1)
        assert observer.poll(subscriber)[2] is True
    asyncio.run(check())
    before = observer.events()
    assert observer.emit(message='After close') is None
    assert observer.events() == before and not observer._subscribers


def test_heartbeat_keeps_an_idle_explicit_view_alive_when_footer_is_off(observed, monkeypatch):
    store, observer = observed
    identifier = observer.start('speech', 'Load speech model')
    cursor = observer.events()['latest_id']
    disk = saved_rows(observer)

    async def timeout(awaitable, timeout):
        awaitable.close()
        raise asyncio.TimeoutError()

    async def check():
        response = await diagnostics.stream(request_for(store), after_id=cursor)
        assert 'event: operations' in await anext(response.body_iterator)
        observer._operations[identifier]['_started'] -= 10
        monkeypatch.setattr(diagnostics.asyncio, 'wait_for', timeout)
        assert await anext(response.body_iterator) == ': heartbeat\n\n'
        frame = await anext(response.body_iterator)
        snapshot = json.loads(frame.split('data: ', 1)[1])['operations'][0]
        assert snapshot['elapsed_seconds'] >= 10 and snapshot['progress'] is None and snapshot['eta_seconds'] is None
        await response.body_iterator.aclose()
        assert observer.settings()['show_live_logs'] is False and not observer._subscribers
        assert saved_rows(observer) == disk

    asyncio.run(check())


def test_live_viewer_count_is_bounded_and_released_on_disconnect(observed, monkeypatch):
    _, observer = observed
    monkeypatch.setattr(diagnostics, 'MAX_SUBSCRIBERS', 2)

    async def check():
        first, _, _, _ = observer.subscribe()
        second, _, _, _ = observer.subscribe()
        with pytest.raises(Exception) as error:
            observer.subscribe()
        assert error.value.status_code == 429
        observer.unsubscribe(first)
        third, _, _, _ = observer.subscribe()
        observer.unsubscribe(second)
        observer.unsubscribe(third)
        assert not observer._subscribers

    asyncio.run(check())

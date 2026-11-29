"""Indexed bounded history, immutable replay IDs and atomic legacy import."""
from concurrent.futures import ThreadPoolExecutor
import json
import sqlite3

import pytest

from mymio_heart.observability_history import HistoryStore, MAX_EVENT_ID


def event(identifier, *, level='info', category='speech', message='Zażółć gęślą jaźń 🙂'):
    return {'id': identifier, 'timestamp': '2026-11-11T01:00:00.000Z', 'level': level,
            'category': category, 'event': 'stage_changed', 'message': message,
            'operation_id': None, 'details': {'model_id': 'omnivoice'}}


def ids(page):
    return [row['id'] for row in page['events']]


def test_clean_read_only_store_and_empty_imports_create_no_history_files(tmp_path):
    store = HistoryStore(tmp_path)
    assert store.bounds() == (None, None)
    assert store.latest() == []
    assert store.query() == {'events': [], 'oldest_id': None, 'latest_id': None, 'has_more': False}
    assert store.import_events([]) == store.import_legacy([]) == 0
    store.close()
    assert list(tmp_path.iterdir()) == []


def test_pagination_bounds_and_latest_follow_the_existing_envelope(tmp_path):
    store = HistoryStore(tmp_path)
    assert store.import_events(event(i) for i in range(1, 7)) == 6
    assert store.bounds() == (1, 6)
    page = store.query(limit=2)
    assert ids(page) == [5, 6] and page['has_more']
    assert (page['oldest_id'], page['latest_id']) == (1, 6)
    assert ids(store.query(after_id=1, limit=2)) == [2, 3]
    assert ids(store.query(before_id=5, limit=2)) == [3, 4]
    assert ids(store.query(after_id=1, before_id=5, limit=2)) == [2, 3]
    assert [row['id'] for row in store.latest(3)] == [4, 5, 6]
    store.close()


@pytest.mark.parametrize('cursor', [2 ** 53, 2 ** 63 - 1, 2 ** 63, 10 ** 30])
def test_large_api_cursors_never_overflow_sqlite_integer_bindings(tmp_path, cursor):
    store = HistoryStore(tmp_path)
    store.append(event(1))
    assert store.query(after_id=cursor) == {'events': [], 'oldest_id': 1, 'latest_id': 1, 'has_more': False}
    assert ids(store.query(before_id=cursor)) == [1]
    assert ids(store.query(after_id=cursor, before_id=cursor)) == []
    store.close()


def test_filters_and_literal_casefold_search_preserve_unicode_and_wildcard_characters(tmp_path):
    store = HistoryStore(tmp_path)
    store.import_events([event(1, level='error', category='model', message='Straße 100%_done Zażółć'),
                         event(2, category='model', message='STRASSE 100 percent done'), event(3, level='error')])
    assert ids(store.query(level='error')) == [1, 3]
    assert ids(store.query(level='error', category='model')) == [1]
    assert ids(store.query(category='model', search='strasse')) == [1, 2]
    assert ids(store.query(search='100%_done')) == [1]
    assert ids(store.query(search='ŻÓŁĆ')) == [1, 3]
    assert ids(store.query(search='not here')) == []
    assert ids(store.query(search='"level": "error"')) == [1, 3]
    store.close()


def test_event_ids_are_immutable_across_appends_imports_and_restart(tmp_path):
    first = event(1)
    store = HistoryStore(tmp_path)
    assert store.import_events([first, event(2), event(2)]) == 2
    store.append(event(1, message='This must not replace the original.'))
    assert store.query(after_id=0)['events'][0] == first
    store.close()
    restored = HistoryStore(tmp_path)
    assert restored.query(after_id=0)['events'][0] == first
    with pytest.raises(ValueError, match='JSON-safe'):
        restored.append(event(MAX_EVENT_ID + 1))
    restored.close()


def test_retention_caps_utf8_payload_and_row_count_without_resurrecting_old_ids(tmp_path):
    store = HistoryStore(tmp_path, max_history_bytes=1100, max_rows=3)
    assert store.import_events(event(i) for i in range(1, 20)) == 19
    assert ids(store.query()) == [17, 18, 19]
    state = store._connection.execute('SELECT payload_bytes,row_count FROM history_state').fetchone()
    assert state[0] <= 1100 and state[1] == 3
    assert store.import_events(event(i) for i in range(1, 20)) == 0
    assert ids(store.query()) == [17, 18, 19]
    store.close()
    smaller = HistoryStore(tmp_path, max_history_bytes=1100, max_rows=2)
    assert ids(smaller.query()) == [18, 19]
    smaller.close()


def test_legacy_import_marker_is_atomic_lazy_and_survives_later_retention(tmp_path):
    store = HistoryStore(tmp_path, max_rows=3)
    store.append(event(1000))
    def broken():
        yield from (event(i) for i in range(1, 300))
        raise OSError('Interrupted legacy input')
    with pytest.raises(OSError, match='Interrupted'):
        store.import_legacy(broken())
    assert ids(store.query()) == [1000]
    assert store._connection.execute('SELECT COUNT(*) FROM migrations').fetchone()[0] == 0
    assert store.import_legacy(event(i) for i in range(1, 300)) == 299
    for identifier in (1001, 1002, 1003):
        store.append(event(identifier))
    store.close()
    restored = HistoryStore(tmp_path, max_rows=3)
    def must_not_read_old_files():
        pytest.fail('A completed migration must not consume legacy history again.')
        yield
    assert restored.import_legacy(must_not_read_old_files()) == 0
    assert ids(restored.query()) == [1001, 1002, 1003]
    restored.close()


def test_import_never_changes_legacy_source_files(tmp_path):
    legacy = tmp_path / 'old.jsonl'
    original = ''.join(json.dumps(event(i), ensure_ascii=False) + '\n' for i in range(1, 5)).encode('utf-8')
    legacy.write_bytes(original)
    store = HistoryStore(tmp_path)
    assert store.import_legacy(json.loads(line) for line in legacy.read_text(encoding='utf-8').splitlines()) == 4
    store.close()
    assert legacy.read_bytes() == original


def test_threaded_append_and_queries_share_serialized_wal_ownership(tmp_path):
    store = HistoryStore(tmp_path, max_rows=100)
    def write(identifier):
        store.append(event(identifier))
        page = store.query(limit=8)
        assert ids(page) == sorted(ids(page))
    with ThreadPoolExecutor(max_workers=8) as workers:
        list(workers.map(write, range(1, 401)))
    assert ids(store.query(limit=200)) == list(range(301, 401))
    store.close()


def test_queries_do_not_write_commit_or_parse_the_whole_database(tmp_path, monkeypatch):
    store = HistoryStore(tmp_path)
    store.import_events(event(i) for i in range(1, 501))
    trace = []
    store._connection.set_trace_callback(trace.append)
    before = store._connection.total_changes
    parsed = []
    decode = json.loads
    monkeypatch.setattr('mymio_heart.observability_history.json.loads', lambda value: parsed.append(value) or decode(value))
    assert len(store.query(limit=2)['events']) == 2
    assert len(parsed) == 2
    store.bounds()
    store.latest(3)
    assert store._connection.total_changes == before and not store._connection.in_transaction
    assert all(not statement.startswith(('BEGIN', 'COMMIT', 'INSERT', 'UPDATE', 'DELETE')) for statement in trace)
    assert any('LIMIT 3' in statement for statement in trace)
    store.close()


@pytest.mark.parametrize('foreign', [False, True])
def test_corrupt_or_foreign_database_is_never_deleted_or_rebuilt(tmp_path, foreign):
    folder = tmp_path / 'logs'
    folder.mkdir()
    path = folder / 'observability.sqlite3'
    if foreign:
        connection = sqlite3.connect(path)
        connection.execute('CREATE TABLE unrelated (value TEXT)')
        connection.commit(); connection.close()
    else:
        path.write_bytes(b'Unparseable original diagnostics file')
    original = path.read_bytes()
    store = HistoryStore(tmp_path)
    with pytest.raises(sqlite3.DatabaseError):
        store.query()
    assert path.read_bytes() == original
    store.close()


def test_retained_store_and_wal_remain_small_after_many_rotations(tmp_path):
    store = HistoryStore(tmp_path, max_history_bytes=65536)
    store.import_events(event(i, message='ą' * 400) for i in range(1, 1501))
    size, count = store._connection.execute('SELECT payload_bytes,row_count FROM history_state').fetchone()
    assert size <= 65536 and count < 100
    assert store._wal_size() <= 8 * 1024 * 1024
    store.close()
    assert store.path.stat().st_size < 2 * 1024 * 1024

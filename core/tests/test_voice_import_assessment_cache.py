"""GET acceleration must never become saved approval or mutation authority."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import hashlib
import os
from pathlib import Path
import threading
from types import SimpleNamespace

import pytest

from mymio_heart import voice_import_assessment
from mymio_heart.voice_import_assessment_cache import DetailAssessmentCache


@pytest.fixture
def prepared(tmp_path, monkeypatch):
    store = SimpleNamespace(root=tmp_path, lock=threading.RLock(), data={'profiles': [], 'references': []})
    folder = tmp_path/'voice-import/imports/import-one'
    folder.mkdir(parents=True)
    master, original, enhanced = folder/'master.wav', folder/'sample.wav', folder/'enhanced.wav'
    master.write_bytes(b'original-master')
    original.write_bytes(b'original-sample')
    record = {'id': 'import-one', 'status': 'complete', 'revision': 1, 'master_path': str(master),
              'candidates': [{'id': 'sample', 'path': str(original), 'enhanced_path': str(enhanced),
                              'transcript': 'Spoken words.', 'variant': 'original'}]}
    calls = []
    def assess(snapshot, row):
        calls.append(deepcopy(row))
        return {'version': 2, 'ready_ids': ['sample'] if Path(row['candidates'][0]['path']).is_file() else [],
                'nested': {'issues': []}, 'profiles': len(snapshot.data['profiles']),
                'references': len(snapshot.data['references']), 'call': len(calls)}
    monkeypatch.setattr(voice_import_assessment, 'assess_import', assess)
    return store, record, calls, assess


def test_repeated_read_checks_once_returns_independent_copies_and_writes_nothing(prepared):
    store, record, calls, _assess = prepared
    cache = DetailAssessmentCache(store, object())
    original_record, original_data = deepcopy(record), deepcopy(store.data)
    before = {path: (hashlib.sha256(path.read_bytes()).hexdigest(), path.stat().st_mtime_ns)
              for path in store.root.rglob('*') if path.is_file()}
    first = cache.get(record)
    first['nested']['issues'].append({'code': 'client-only'})
    second = cache.get(record)
    assert len(calls) == 1 and not second['nested']['issues']
    second['ready_ids'].clear()
    assert cache.get(record)['ready_ids'] == ['sample']
    after = {path: (hashlib.sha256(path.read_bytes()).hexdigest(), path.stat().st_mtime_ns)
             for path in store.root.rglob('*') if path.is_file()}
    assert before == after and record == original_record and store.data == original_data


@pytest.mark.parametrize('field', ['master_path', 'path', 'enhanced_path'])
def test_missing_added_changed_and_removed_audio_invalidate(prepared, field):
    store, record, calls, _assess = prepared
    cache = DetailAssessmentCache(store, object())
    target = Path(record[field] if field == 'master_path' else record['candidates'][0][field])
    initial = cache.get(record)
    missing = initial
    if target.exists():
        target.unlink()
        missing = cache.get(record)
    target.write_bytes(b'new audio file')
    prior = len(calls)
    cache.get(record)
    assert len(calls) == prior+1
    target.write_bytes(b'a longer replacement audio file')
    cache.get(record)
    assert len(calls) == prior+2
    target.unlink()
    absent_again = cache.get(record)
    # Returning to exactly the same missing-file state can reuse its previous
    # non-approval snapshot; a present-file result must never survive deletion.
    assert absent_again == missing and len(calls) == prior+2


def test_new_derivative_path_and_full_record_changes_invalidate_without_revision_change(prepared):
    store, record, calls, _assess = prepared
    cache = DetailAssessmentCache(store, object())
    cache.get(record)
    record['candidates'][0]['transcript'] = 'Corrected words with the same revision.'
    cache.get(record)
    record['candidates'][0]['enhanced_path'] = str(Path(record['master_path']).with_name('new-derivative.wav'))
    cache.get(record)
    record['revision'] += 1
    cache.get(record)
    assert len(calls) == 4


def test_file_replacement_with_same_size_and_restored_mtime_uses_file_identity(prepared):
    store, record, calls, _assess = prepared
    cache = DetailAssessmentCache(store, object())
    target = Path(record['candidates'][0]['path'])
    cache.get(record)
    before = target.stat()
    replacement = target.with_suffix('.replacement.wav')
    replacement.write_bytes(b'X'*before.st_size)
    os.utime(replacement, ns=(before.st_atime_ns, before.st_mtime_ns))
    os.replace(replacement, target)
    assert target.stat().st_size == before.st_size and target.stat().st_mtime_ns == before.st_mtime_ns
    cache.get(record)
    assert len(calls) == 2


def test_reference_and_profile_associations_use_consistent_snapshots_and_invalidate(prepared):
    store, record, calls, _assess = prepared
    cache = DetailAssessmentCache(store, object())
    assert cache.get(record)['profiles'] == 0
    with store.lock:
        store.data['profiles'].append({'id': 'saved', 'reference_id': 'reference'})
    assert cache.get(record)['profiles'] == 1
    with store.lock:
        store.data['references'].append({'id': 'reference', 'provenance': {'import_id': record['id'], 'candidate_id': 'sample'}})
    assert cache.get(record)['references'] == 1
    with store.lock:
        store.data['profiles'][0]['name'] = 'Edited saved name'
    cache.get(record)
    assert len(calls) == 4


def test_concurrent_reads_share_one_cold_computation(prepared, monkeypatch):
    store, record, calls, assess = prepared
    entered, release = threading.Event(), threading.Event()
    def slow(snapshot, row):
        entered.set()
        assert release.wait(5)
        return assess(snapshot, row)
    monkeypatch.setattr(voice_import_assessment, 'assess_import', slow)
    cache = DetailAssessmentCache(store, object())
    with ThreadPoolExecutor(max_workers=4) as pool:
        first = pool.submit(cache.get, record)
        assert entered.wait(2)
        others = [pool.submit(cache.get, record) for _ in range(3)]
        release.set()
        results = [future.result(5) for future in [first, *others]]
    assert len(calls) == 1 and all(value == results[0] for value in results)
    assert len({id(value) for value in results}) == 4


def test_unrelated_cached_read_does_not_wait_for_cold_computation(prepared, monkeypatch):
    store, record, calls, assess = prepared
    cache = DetailAssessmentCache(store, object())
    cache.get(record)
    entered, release = threading.Event(), threading.Event()
    second = {**record, 'id': 'second-import'}
    def slow(snapshot, row):
        if row['id'] == 'second-import':
            entered.set()
            assert release.wait(5)
        return assess(snapshot, row)
    monkeypatch.setattr(voice_import_assessment, 'assess_import', slow)
    with ThreadPoolExecutor(max_workers=2) as pool:
        cold = pool.submit(cache.get, second)
        assert entered.wait(2)
        try:
            warm = pool.submit(cache.get, record)
            assert warm.result(1)['ready_ids'] == ['sample']
        finally:
            release.set()
        cold.result(5)
    assert len(calls) == 2


def test_mid_computation_file_change_rechecks_and_does_not_cache_old_result(prepared, monkeypatch):
    store, record, calls, assess = prepared
    cache = DetailAssessmentCache(store, object())
    def changing(snapshot, row):
        result = assess(snapshot, row)
        if len(calls) == 1:
            Path(row['candidates'][0]['path']).unlink()
        return result
    monkeypatch.setattr(voice_import_assessment, 'assess_import', changing)
    assert cache.get(record)['ready_ids'] == []
    assert len(calls) == 2
    assert cache.get(record)['ready_ids'] == [] and len(calls) == 2


def test_cache_bounds_lru_eviction_oversize_and_close(prepared):
    store, record, calls, _assess = prepared
    cache = DetailAssessmentCache(store, object(), max_entries=2, max_bytes=100000)
    for revision in (1, 2, 3):
        cache.get({**record, 'revision': revision})
    assert cache.entry_count == 2 and cache.size_bytes < 100000
    cache.get({**record, 'revision': 1})
    assert len(calls) == 4
    cache.invalidate(record['id'])
    assert cache.entry_count == cache.size_bytes == 0
    tiny = DetailAssessmentCache(store, object(), max_entries=2, max_bytes=1)
    tiny.get(record)
    tiny.get(record)
    assert tiny.entry_count == 0
    cache.get(record)
    cache.close()
    assert cache.entry_count == cache.size_bytes == 0
    cache.get(record)
    assert cache.entry_count == 0


def test_byte_budget_evicts_even_when_entry_count_has_room(prepared):
    store, record, _calls, _assess = prepared
    cache = DetailAssessmentCache(store, object(), max_entries=100, max_bytes=200)
    for revision in range(6):
        cache.get({**record, 'revision': revision})
        assert cache.size_bytes <= 200
    assert cache.entry_count < 6


def test_managers_and_workspace_roots_do_not_share_cache_entries(prepared, tmp_path):
    store, record, calls, _assess = prepared
    first = DetailAssessmentCache(store, object())
    second = DetailAssessmentCache(store, object())
    first.get(record)
    second.get(record)
    other = SimpleNamespace(root=tmp_path/'other', lock=threading.RLock(), data=deepcopy(store.data))
    third = DetailAssessmentCache(other, object())
    third.get(record)
    assert len(calls) == 3 and first.identity != second.identity and first.identity != third.identity


def test_mutation_assessor_remains_uncached_after_get_cache_is_primed(prepared):
    store, record, calls, _assess = prepared
    cache = DetailAssessmentCache(store, object())
    cache.get(record)
    cache.get(record)
    voice_import_assessment.assess_import(store, record)
    voice_import_assessment.assess_import(store, record)
    assert len(calls) == 3


def test_failed_computation_is_not_cached_and_does_not_block_retry(prepared, monkeypatch):
    store, record, calls, assess = prepared
    failed = []
    def fail_once(snapshot, row):
        if not failed:
            failed.append(True)
            raise ValueError('Temporary read failure')
        return assess(snapshot, row)
    monkeypatch.setattr(voice_import_assessment, 'assess_import', fail_once)
    cache = DetailAssessmentCache(store, object())
    with pytest.raises(ValueError, match='Temporary read failure'):
        cache.get(record)
    assert cache.entry_count == 0 and not cache._pending
    assert cache.get(record)['ready_ids'] == ['sample'] and len(calls) == 1


def test_library_batch_checks_shared_paths_once_and_reuses_standalone_entries(prepared, monkeypatch):
    store, record, calls, _assess = prepared
    store.data['references'].append({'id': 'reference', 'path': record['candidates'][0]['path']})
    second = {**record, 'id': 'other-import'}
    cache = DetailAssessmentCache(store, object())
    first_value, second_value = cache.get(record), cache.get(second)
    inspected, stat = [], cache._stat
    def count(value, root=None):
        inspected.append(value)
        return stat(value, root)
    monkeypatch.setattr(cache, '_stat', count)
    read = cache.batch_reader()
    assert read(record) == first_value and read(second) == second_value
    assert len(calls) == 2
    assert len(inspected) == len(set(inspected))
    assert record['candidates'][0]['path'] in inspected
    # Returning an independent result never lets a client alter the next card.
    read(record)['nested']['issues'].append('client edit')
    assert not read(record)['nested']['issues']


def test_next_batch_rechecks_files_and_library_instead_of_reusing_request_snapshot(prepared):
    store, record, calls, _assess = prepared
    cache = DetailAssessmentCache(store, object())
    assert cache.batch_reader()(record)['ready_ids'] == ['sample']
    Path(record['candidates'][0]['path']).unlink()
    with store.lock:
        store.data['profiles'].append({'id': 'new-profile'})
    result = cache.batch_reader()(record)
    assert result['ready_ids'] == [] and result['profiles'] == 1
    assert len(calls) == 2
    # A standalone request uses the same latest cache entry.
    assert cache.get(record) == result and len(calls) == 2


def test_cold_batch_rechecks_files_changed_during_assessment(prepared, monkeypatch):
    store, record, calls, assess = prepared
    cache = DetailAssessmentCache(store, object())
    def changing(snapshot, row):
        result = assess(snapshot, row)
        if len(calls) == 1:
            Path(row['candidates'][0]['path']).unlink()
        return result
    monkeypatch.setattr(voice_import_assessment, 'assess_import', changing)
    assert cache.batch_reader()(record)['ready_ids'] == []
    assert cache.get(record)['ready_ids'] == [] and len(calls) == 2

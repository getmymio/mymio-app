"""Fault injection uses isolated stores; no saved voices or models are touched."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import threading

import pytest

from mymio_heart.storage import Store


@pytest.mark.parametrize('failure_type', [OSError, PermissionError, InterruptedError, KeyboardInterrupt])
def test_failed_add_keeps_existing_rows_and_list_references(tmp_path, monkeypatch, failure_type):
    store = Store(tmp_path)
    original = {'id': 'existing', 'status': 'complete', 'message': 'Already saved'}
    store.add('jobs', original)
    retained_list = store.data['jobs']
    before = store.path.read_bytes()
    def fail():
        raise failure_type('Interrupted persistence')
    monkeypatch.setattr(store, 'save', fail)
    with pytest.raises(failure_type):
        store.add('jobs', {'id': 'rejected', 'status': 'complete'})
    assert store.data['jobs'] is retained_list
    assert retained_list == [original]
    assert store.path.read_bytes() == before


def test_failed_atomic_replace_cannot_overwrite_previous_metadata_or_leak_into_retry(tmp_path, monkeypatch):
    store = Store(tmp_path)
    store.add('jobs', {'id': 'existing', 'status': 'complete'})
    before = store.path.read_bytes()
    replace = Path.replace
    def denied(path, target):
        if path == store.path.with_suffix('.tmp'):
            raise PermissionError('The metadata file is temporarily locked')
        return replace(path, target)
    with monkeypatch.context() as patch:
        patch.setattr(Path, 'replace', denied)
        with pytest.raises(PermissionError):
            store.add('jobs', {'id': 'rejected', 'status': 'complete'})
    assert store.path.read_bytes() == before
    store.add('jobs', {'id': 'retry', 'status': 'complete'})
    assert [row['id'] for row in Store(tmp_path).data['jobs']] == ['existing', 'retry']


def test_concurrent_success_does_not_get_rolled_back_with_a_failed_writer(tmp_path, monkeypatch):
    store = Store(tmp_path)
    entered, release = threading.Event(), threading.Event()
    save = store.save
    def conditional_save():
        if store.data['jobs'][-1]['id'] == 'rejected':
            entered.set()
            assert release.wait(5), 'The failed writer was never released'
            raise OSError('Simulated disk failure')
        save()
    monkeypatch.setattr(store, 'save', conditional_save)
    with ThreadPoolExecutor(max_workers=2) as pool:
        failed = pool.submit(store.add, 'jobs', {'id': 'rejected', 'status': 'complete'})
        try:
            assert entered.wait(5)
            succeeded = pool.submit(store.add, 'jobs', {'id': 'accepted', 'status': 'complete'})
        finally:
            release.set()
        with pytest.raises(OSError):
            failed.result(timeout=5)
        assert succeeded.result(timeout=5)['id'] == 'accepted'
    assert [row['id'] for row in store.data['jobs']] == ['accepted']
    assert [row['id'] for row in json.loads(store.path.read_text('utf-8'))['jobs']] == ['accepted']


@pytest.mark.parametrize('message', ['Cześć, zażółć gęślą jaźń!', 'Hej då! Ça va? Grüße!', '👩🏽‍💻 ❤️ e\u0301'])
def test_unicode_metadata_survives_an_actual_disk_round_trip(tmp_path, message):
    store = Store(tmp_path)
    store.add('jobs', {'id': 'unicode', 'status': 'complete', 'message': message})
    assert Store(tmp_path).find('jobs', 'unicode')['message'] == message
    assert message.encode('utf-8') in store.path.read_bytes()

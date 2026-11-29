"""One questionnaire operation keeps its native model across bounded batches."""
from copy import deepcopy
import asyncio
from contextlib import contextmanager
import threading

import pytest

from mymio_heart import chat_runtime
from mymio_heart.storage import Store
from test_chat_runtime import native_fixture, payload


def attach_cold_store(tmp_path, runtime):
    store = Store(tmp_path)
    store.data['model_memory_settings'] = {'ai_mode': 'cold'}
    with chat_runtime._registry_lock:
        chat_runtime._registry[store] = runtime
    return store


def test_cold_reuses_one_worker_for_all_questionnaire_batches_then_releases(native_fixture, tmp_path):
    runtime, entry, base, _ = native_fixture
    store = attach_cold_store(tmp_path, runtime)
    original = deepcopy(store.data['model_memory_settings'])
    with chat_runtime.keep_model_for_operation(store):
        first = runtime.run(entry, payload(base, 'batch one'), 3)
        second = runtime.run(entry, payload(base, 'batch two'), 3)
        assert first['worker_pid'] == second['worker_pid']
        assert second['reused_model']
        assert runtime.process.poll() is None
        assert runtime.status()['operation_resident'] and runtime.status()['busy']
        assert not runtime.configure_memory('hot', 300)
        assert not chat_runtime.unload_runtime(store)
    assert runtime.process is None and not runtime.status()['busy']
    assert store.data['model_memory_settings'] == original


def test_failed_questionnaire_also_releases_cold_worker(native_fixture, tmp_path):
    runtime, entry, base, _ = native_fixture
    store = attach_cold_store(tmp_path, runtime)
    with pytest.raises(ValueError, match='bad batch'):
        with chat_runtime.keep_model_for_operation(store):
            runtime.run(entry, base, 3)
            raise ValueError('bad batch')
    assert runtime.process is None and runtime.residency_pins == 0
    assert not runtime.operation.locked()


def test_stop_while_waiting_for_idle_eviction_does_not_wait_for_the_full_timeout(native_fixture):
    from concurrent.futures import ThreadPoolExecutor
    runtime, entry, base, _ = native_fixture
    cancelled = threading.Event()
    runtime._eviction_gate.acquire()
    try:
        with ThreadPoolExecutor(max_workers=1) as pool:
            result = pool.submit(runtime.run, entry, base, 60, cancelled=cancelled)
            cancelled.set()
            with pytest.raises(chat_runtime.InferenceCancelled):
                result.result(timeout=2)
        assert runtime.process is None and not runtime.operation.locked()
    finally:
        runtime._eviction_gate.release()


def test_request_keeps_one_cold_worker_across_stages_then_unloads(native_fixture, tmp_path):
    runtime, entry, base, _ = native_fixture
    store = attach_cold_store(tmp_path, runtime)
    original = deepcopy(store.data['model_memory_settings'])
    async def request():
        async with chat_runtime.keep_model_for_request(store):
            first = await asyncio.to_thread(runtime.run, entry, payload(base, 'reply'), 3)
            # Nested Sandbox -> persona requests share the outer lifetime.
            async with chat_runtime.keep_model_for_request(store):
                second = await asyncio.to_thread(runtime.run, entry, payload(base, 'review'), 3)
            assert first['worker_pid'] == second['worker_pid'] and second['reused_model']
            assert runtime.process.poll() is None and runtime.status()['operation_resident']
        assert runtime.process is None and not runtime.status()['busy']
    asyncio.run(request())
    assert store.data['model_memory_settings'] == original


def test_request_cleanup_runs_off_event_loop_and_joins_after_cancellation(native_fixture, tmp_path, monkeypatch):
    runtime, entry, base, _ = native_fixture
    store = attach_cold_store(tmp_path, runtime)
    entered, release = threading.Event(), threading.Event()
    thread_ids, stop = [], runtime._stop_worker
    def blocked_stop():
        if runtime.process is None:
            return stop()
        thread_ids.append(threading.get_ident())
        entered.set()
        assert release.wait(3)
        stop()
    monkeypatch.setattr(runtime, '_stop_worker', blocked_stop)
    async def exercise():
        async def request():
            async with chat_runtime.keep_model_for_request(store):
                await asyncio.to_thread(runtime.run, entry, base, 3)
        task = asyncio.create_task(request())
        try:
            assert await asyncio.to_thread(entered.wait, 2)
            assert thread_ids == [thread_ids[0]] and thread_ids[0] != threading.get_ident()
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done() and runtime.process.poll() is None
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert runtime.process is None and runtime.residency_pins == 0
        assert not runtime.operation.locked()
    asyncio.run(exercise())


def test_request_cancelled_during_entry_releases_the_acquired_pin(native_fixture, tmp_path, monkeypatch):
    runtime, _entry, _base, _ = native_fixture
    store = attach_cold_store(tmp_path, runtime)
    entered, release = threading.Event(), threading.Event()
    original = chat_runtime.keep_model_for_operation
    @contextmanager
    def delayed(workspace):
        with original(workspace) as owned:
            entered.set()
            assert release.wait(3)
            yield owned
    monkeypatch.setattr(chat_runtime, 'keep_model_for_operation', delayed)
    async def exercise():
        async def request():
            async with chat_runtime.keep_model_for_request(store):
                raise AssertionError('Cancelled request must not start its body.')
        task = asyncio.create_task(request())
        try:
            assert await asyncio.to_thread(entered.wait, 2)
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done()
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert runtime.residency_pins == 0 and runtime.process is None
    asyncio.run(exercise())


def test_request_without_ai_never_starts_worker_even_on_failure(native_fixture, tmp_path):
    runtime, _entry, _base, _ = native_fixture
    store = attach_cold_store(tmp_path, runtime)
    async def request():
        with pytest.raises(ValueError, match='invalid input'):
            async with chat_runtime.keep_model_for_request(store):
                raise ValueError('invalid input')
    asyncio.run(request())
    assert runtime.process is None and runtime.residency_pins == 0

import asyncio
import io
import sys
import threading
import wave
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.storage import Store
from mymio_heart.chat import _lock as chat_lock
from mymio_heart.schemas import TrainingRequest


def prepare(client, monkeypatch):
    monkeypatch.setattr('mymio_heart.app.engine_available', lambda: True)
    monkeypatch.setattr('mymio_heart.app.runtime_capabilities', lambda *_: {'engine_available': True, 'training_available': True, 'device': 'cuda'})
    monkeypatch.setattr(client.app.state.engine, 'release', lambda: None)
    content = io.BytesIO()
    with wave.open(content, 'wb') as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(24000)
        wav.writeframes(b'\xe8\x03' * 24000)
    references = []
    for index in range(3):
        response = client.post('/api/references', files={'file': ('sample.wav', content.getvalue(), 'audio/wav')}, data={'name': f'Sample {index}', 'transcript': f'A distinct training reference number {index}.'})
        assert response.status_code == 201
        references.append(response.json()['id'])
    from omni_fixtures import install_omni_checkpoint
    install_omni_checkpoint(client.app.state.store, 'omnivoice')
    return {'name': 'Cancellation test', 'checkpoint_id': 'omnivoice', 'reference_ids': references, 'epochs': 1}


async def wait_until(predicate):
    async with asyncio.timeout(5):
        while not predicate():
            await asyncio.sleep(0.01)


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path)) as session:
        yield session


def install_sleeping_worker(monkeypatch, processes, launch_gate=None):
    original = asyncio.create_subprocess_exec

    async def sleeping_worker(*args, **kwargs):
        process = await original(sys.executable, '-u', '-c', "import time; print('worker ready',flush=True); time.sleep(60)", **kwargs)
        processes.append(process)
        if launch_gate is not None:
            await launch_gate.wait()
        return process
    monkeypatch.setattr('mymio_heart.app.asyncio.create_subprocess_exec', sleeping_worker)


def test_training_gpu_memory_failure_gives_recording_based_alternative(client, monkeypatch):
    from mymio_heart.train_worker import HARDWARE_FAILURE_PREFIX

    payload = prepare(client, monkeypatch)
    original = asyncio.create_subprocess_exec

    async def failing_worker(*args, **kwargs):
        code = f"print({(HARDWARE_FAILURE_PREFIX + 'gpu_memory')!r}); raise SystemExit(1)"
        return await original(sys.executable, '-u', '-c', code, **kwargs)

    monkeypatch.setattr('mymio_heart.app.asyncio.create_subprocess_exec', failing_worker)
    queued = client.post('/api/training', json=payload)
    assert queued.status_code == 202
    identifier = queued.json()['id']
    store = client.app.state.store
    client.portal.call(wait_until, lambda: store.find('jobs', identifier)['status'] == 'failed')
    result = client.get(f'/api/jobs/{identifier}').json()
    assert 'NVIDIA GPU ran out of memory' in result['message']
    assert 'create a cloned voice from a recording' in result['message']
    assert len(client.get('/api/references').json()) == 3


def test_cancel_running_training_reaps_process_and_keeps_dataset(client, monkeypatch):
    payload = prepare(client, monkeypatch)
    processes = []
    install_sleeping_worker(monkeypatch, processes)
    response = client.post('/api/training', json=payload)
    assert response.status_code == 202
    identifier = response.json()['id']
    client.portal.call(wait_until, lambda: bool(processes))
    result = client.post(f'/api/jobs/{identifier}/cancel')
    assert result.status_code == 200
    assert result.json()['status'] == 'cancelled'
    assert processes[0].returncode is not None
    assert not client.app.state.engine_access.locked()
    assert len(client.get('/api/references').json()) == 3
    assert client.post(f'/api/jobs/{identifier}/cancel').json()['status'] == 'cancelled'
    assert Store(client.app.state.store.root).find('jobs', identifier)['status'] == 'cancelled'


def test_cancel_reaps_training_even_if_saving_the_stop_message_fails(client, monkeypatch):
    payload = prepare(client, monkeypatch)
    store = client.app.state.store
    processes = []
    install_sleeping_worker(monkeypatch, processes)
    identifier = client.post('/api/training', json=payload).json()['id']
    client.portal.call(wait_until, lambda: bool(processes))
    original_save = store.save
    stop_failures = []

    def save():
        if store.find('jobs', identifier)['message'].startswith('Stopping training'):
            stop_failures.append(True)
            raise OSError('Storage could not save the stop message')
        return original_save()

    monkeypatch.setattr(store, 'save', save)
    result = client.post(f'/api/jobs/{identifier}/cancel')
    assert stop_failures and result.status_code == 200
    assert result.json()['status'] == 'cancelled'
    assert processes[0].returncode is not None
    assert not client.app.state.engine_access.locked()


def test_cancel_queued_training_does_not_release_another_owners_lock(client, monkeypatch):
    payload = prepare(client, monkeypatch)
    processes = []
    install_sleeping_worker(monkeypatch, processes)
    lock = client.app.state.engine_access
    client.portal.call(lock.acquire)
    try:
        identifier = client.post('/api/training', json=payload).json()['id']
        result = client.post(f'/api/jobs/{identifier}/cancel')
        assert result.status_code == 200
        assert result.json()['status'] == 'cancelled'
        assert lock.locked()
        assert not processes
    finally:
        client.portal.call(lock.release)


def test_cancel_during_process_launch_waits_for_handle_before_unlock(client, monkeypatch):
    payload = prepare(client, monkeypatch)
    gate = asyncio.Event()
    processes = []
    install_sleeping_worker(monkeypatch, processes, gate)
    identifier = client.post('/api/training', json=payload).json()['id']
    client.portal.call(wait_until, lambda: bool(processes))
    with ThreadPoolExecutor(max_workers=1) as executor:
        cancelled = executor.submit(client.post, f'/api/jobs/{identifier}/cancel')
        try:
            client.portal.call(wait_until, lambda: client.app.state.training_controls[identifier]['requested'])
            assert client.app.state.engine_access.locked()
            assert processes[0].returncode is None
            assert client.get(f'/api/jobs/{identifier}').json()['status'] == 'running'
        finally:
            client.portal.call(gate.set)
        assert cancelled.result(timeout=10).json()['status'] == 'cancelled'
    assert processes[0].returncode is not None
    assert not client.app.state.engine_access.locked()


def test_cancel_during_speech_model_release_holds_scheduler_until_thread_returns(client, monkeypatch):
    payload = prepare(client, monkeypatch)
    releasing, finish_release = threading.Event(), threading.Event()
    processes = []
    install_sleeping_worker(monkeypatch, processes)

    def release():
        releasing.set()
        assert finish_release.wait(5)

    monkeypatch.setattr(client.app.state.engine, 'release', release)
    identifier = client.post('/api/training', json=payload).json()['id']
    gate = client.app.state.engine_access
    with ThreadPoolExecutor(max_workers=1) as executor:
        try:
            assert releasing.wait(2)
            control = client.app.state.training_controls[identifier]
            request = executor.submit(client.post, f'/api/jobs/{identifier}/cancel')
            client.portal.call(wait_until, lambda: control['requested'])
            assert client.get(f'/api/jobs/{identifier}').json()['status'] == 'running'
            assert gate.locked()
            assert not request.done()
        finally:
            finish_release.set()
        assert request.result(timeout=5).json()['status'] == 'cancelled'
    assert not gate.locked()
    assert not processes


def test_cancel_during_adapter_verification_joins_the_reader_before_releasing_engine(client, monkeypatch):
    payload = prepare(client, monkeypatch)
    store = client.app.state.store
    verifying, finish_verification = threading.Event(), threading.Event()
    original = asyncio.create_subprocess_exec

    async def completed_worker(*args, **kwargs):
        return await original(sys.executable, '-c', 'pass', **kwargs)

    def verify(checkpoint, folder, name, identifier):
        verifying.set()
        assert finish_verification.wait(5)
        return {**checkpoint, 'name': name, 'id': identifier}

    monkeypatch.setattr('mymio_heart.app.asyncio.create_subprocess_exec', completed_worker)
    monkeypatch.setattr('mymio_heart.training_result.checkpoint_from_result', verify)
    identifier = client.post('/api/training', json=payload).json()['id']
    gate = client.app.state.engine_access
    with ThreadPoolExecutor(max_workers=1) as executor:
        try:
            assert verifying.wait(3)
            control = client.app.state.training_controls[identifier]
            request = executor.submit(client.post, f'/api/jobs/{identifier}/cancel')
            client.portal.call(wait_until, lambda: control['requested'])
            assert client.get(f'/api/jobs/{identifier}').json()['status'] == 'running'
            assert gate.locked()
            assert not request.done()
        finally:
            finish_verification.set()
        assert request.result(timeout=5).json()['status'] == 'cancelled'
    assert not gate.locked()
    assert [checkpoint['id'] for checkpoint in store.data['checkpoints']] == ['omnivoice']


def test_download_cancellation_is_explicitly_unsupported_and_terminal_jobs_idempotent(client):
    store = client.app.state.store
    store.add('jobs', {'id': 'download-test', 'kind': 'download:omnivoice', 'status': 'running'})
    assert client.post('/api/jobs/download-test/cancel').status_code == 409
    store.add('jobs', {'id': 'completed-test', 'kind': 'training', 'status': 'complete'})
    assert client.post('/api/jobs/completed-test/cancel').json()['status'] == 'complete'
    assert client.post('/api/jobs/missing/cancel').status_code == 404


def test_active_chat_rejects_training_without_interrupting_or_queuing_it(client, monkeypatch):
    payload = prepare(client, monkeypatch)
    mutex = chat_lock(client.app.state.store)
    mutex.acquire()
    try:
        response = client.post('/api/training', json=payload)
        assert response.status_code == 409
        assert 'Local chat is busy' in response.json()['detail']
        assert not client.app.state.store.data['jobs']
        assert not client.app.state.training_controls
        assert mutex.locked()
    finally:
        mutex.release()


def test_training_unloads_idle_chat_under_mutex_before_queued_commit(client, monkeypatch):
    payload = prepare(client, monkeypatch)
    store = client.app.state.store
    calls = []

    def unload(value):
        assert value is store
        assert chat_lock(store).locked()
        assert not any(job['kind'] == 'training' for job in store.data['jobs'])
        calls.append(True)
        return True

    monkeypatch.setattr('mymio_heart.chat_runtime.unload_runtime', unload)
    engine_lock = client.app.state.engine_access
    client.portal.call(engine_lock.acquire)
    item = None
    try:
        response = client.post('/api/training', json=payload)
        assert response.status_code == 202
        item = response.json()
        assert item['status'] == 'queued'
        assert calls == [True]
        assert not chat_lock(store).locked()
        assert item['id'] in client.app.state.training_controls
    finally:
        if item is not None:
            client.post(f"/api/jobs/{item['id']}/cancel")
        client.portal.call(engine_lock.release)


def test_busy_cache_unload_leaves_no_training_admission_or_files(client, monkeypatch):
    payload = prepare(client, monkeypatch)
    monkeypatch.setattr('mymio_heart.chat_runtime.unload_runtime', lambda _: False)
    response = client.post('/api/training', json=payload)
    assert response.status_code == 409
    assert not client.app.state.store.data['jobs']
    assert not client.app.state.training_controls
    assert not chat_lock(client.app.state.store).locked()
    assert list((client.app.state.store.root / 'training').iterdir()) == []


def test_training_admission_save_failure_rolls_back_queue_control_and_folder(client, monkeypatch):
    payload = prepare(client, monkeypatch)
    store = client.app.state.store
    original = store.save

    def unavailable():
        raise OSError('Fixture workspace write failure')

    monkeypatch.setattr(store, 'save', unavailable)
    try:
        with pytest.raises(OSError):
            client.post('/api/training', json=payload)
        assert store.data['jobs'] == []
        assert not client.app.state.training_controls
        assert not chat_lock(store).locked()
        assert list((store.root / 'training').iterdir()) == []
    finally:
        monkeypatch.setattr(store, 'save', original)


def test_cancelled_training_admission_joins_unload_before_releasing_chat(client, monkeypatch):
    payload = prepare(client, monkeypatch)
    store = client.app.state.store
    entered, finish = threading.Event(), threading.Event()

    def unload(value):
        entered.set()
        assert finish.wait(5)
        return True

    monkeypatch.setattr('mymio_heart.chat_runtime.unload_runtime', unload)
    endpoint = next(route.endpoint for route in client.app.routes if getattr(route, 'path', None) == '/api/training')

    async def scenario():
        task = asyncio.create_task(endpoint(TrainingRequest(**payload)))
        try:
            assert await asyncio.to_thread(entered.wait, 5)
            task.cancel()
            await asyncio.sleep(.02)
            task.cancel()
            await asyncio.sleep(.02)
            assert chat_lock(store).locked()
            assert not store.data['jobs']
        finally:
            finish.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert not chat_lock(store).locked()
        assert not store.data['jobs']
        assert not client.app.state.training_controls
        assert list((store.root / 'training').iterdir()) == []

    client.portal.call(scenario)


def test_shutdown_reaps_training_worker(tmp_path, monkeypatch):
    processes = []
    with TestClient(create_app(tmp_path)) as client:
        payload = prepare(client, monkeypatch)
        install_sleeping_worker(monkeypatch, processes)
        identifier = client.post('/api/training', json=payload).json()['id']
        client.portal.call(wait_until, lambda: bool(processes))
    assert processes[0].returncode is not None
    assert Store(tmp_path).find('jobs', identifier)['status'] == 'failed'

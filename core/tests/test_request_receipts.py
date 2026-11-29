"""Content-bound retries exercise real small WAVs, transactions and ownership."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy
import io
import json
import threading
from types import SimpleNamespace
import wave

from fastapi import HTTPException, UploadFile
from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart import app as heart_app, training_data
from mymio_heart.request_receipts import RequestReceipt
from mymio_heart.storage import Store

KEY = 'a' * 32
OTHER_KEY = 'b' * 32


def wav_bytes(value=1000):
    output = io.BytesIO()
    with wave.open(output, 'wb') as audio:
        audio.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
        audio.writeframes(int(value).to_bytes(2, 'little', signed=True) * 8000)
    return output.getvalue()


def upload(client, kind, request_id=KEY, *, name='My sample', transcript='Exact recorded words.', audio=None, manifest=None, extension='.json'):
    data = {'name': name, 'transcript': transcript}
    if request_id is not None:
        data['request_id'] = request_id
    files = {'file': ('sample.wav', wav_bytes() if audio is None else audio, 'audio/wav')}
    if manifest is not None:
        files['manifest'] = (f'transcript{extension}', manifest, 'application/octet-stream')
    return client.post('/api/references' if kind == 'reference' else '/api/training/datasets', data=data, files=files)


@contextmanager
def queued_training(client, monkeypatch):
    store = client.app.state.store
    monkeypatch.setattr(heart_app, 'engine_available', lambda: True)
    monkeypatch.setattr(heart_app, 'runtime_capabilities', lambda *_: {'engine_available': True, 'training_available': True, 'device': 'cuda'})
    references = []
    for index in range(3):
        identifier = f'ref-{index}'
        path = store.file('references', identifier, 'wav')
        path.write_bytes(wav_bytes())
        store.add('references', {'id': identifier, 'name': identifier, 'path': str(path), 'transcript': f'Exact sample words number {index}.', 'duration': 1, 'url': f'/api/references/{identifier}/audio'})
        references.append(identifier)
    from omni_fixtures import install_omni_checkpoint
    install_omni_checkpoint(store, 'omnivoice')
    client.portal.call(client.app.state.engine_access.acquire)
    try:
        yield {'name': 'Receipt training', 'reference_ids': references, 'epochs': 1, 'request_id': KEY}
    finally:
        for job in list(store.data['jobs']):
            if job['kind'] == 'training' and job['status'] in ('queued', 'running'):
                client.post(f"/api/jobs/{job['id']}/cancel")
        client.portal.call(client.app.state.engine_access.release)


@pytest.mark.parametrize('kind', ['reference', 'dataset', 'training'])
@pytest.mark.parametrize('request_id', ['', 'A' * 32, 'a' * 31, 'a' * 33, 'z' * 32, 'a' * 32 + '\n'])
def test_request_ids_require_exact_lowercase_hex_when_supplied(tmp_path, kind, request_id):
    with TestClient(create_app(tmp_path)) as client:
        result = client.post('/api/training', json={'name': 'A voice', 'request_id': request_id}) if kind == 'training' else upload(client, kind, request_id)
        assert result.status_code == 422
        assert '_request_receipts' not in client.app.state.store.data
        assert not getattr(client.app.state.store, '_pending_request_receipts', set())


@pytest.mark.parametrize('request_id', [32, True, [], {}])
def test_training_request_id_does_not_coerce_non_string_json(tmp_path, request_id):
    with TestClient(create_app(tmp_path)) as client:
        assert client.post('/api/training', json={'name': 'A voice', 'request_id': request_id}).status_code == 422


@pytest.mark.parametrize('kind', ['reference', 'dataset'])
def test_exact_upload_retry_and_restart_reuse_the_same_audio_resource(tmp_path, kind, monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        first = upload(client, kind)
        assert first.status_code == 201
        value = first.json()
        assert value['request_id'] == KEY
        original = deepcopy(client.app.state.store.data)
        if kind == 'dataset':
            monkeypatch.setattr(training_data, 'prepare_dataset', lambda *args: pytest.fail('A receipt retry must not slice/import again'))
        else:
            monkeypatch.setattr(heart_app, 'inspect_pcm_reference', lambda *args: pytest.fail('A receipt retry must not decode again'))
        assert upload(client, kind).json() == value
        assert client.app.state.store.data == original
    with TestClient(create_app(tmp_path)) as restarted:
        result = upload(restarted, kind)
        assert result.status_code == 201 and result.json() == value
        collection = 'references' if kind == 'reference' else 'training_datasets'
        assert len(restarted.app.state.store.data[collection]) == 1
        assert restarted.get('/api/references' if kind == 'reference' else '/api/training/datasets').json()[0]['request_id'] == KEY
        assert '_request_receipts' not in result.json()


@pytest.mark.parametrize('kind', ['reference', 'dataset'])
@pytest.mark.parametrize('change', ['audio', 'name', 'transcript'])
def test_upload_reused_key_rejects_changed_actual_bytes_or_fields(tmp_path, kind, change):
    with TestClient(create_app(tmp_path)) as client:
        first = upload(client, kind).json()
        altered = {'audio': wav_bytes(1001)} if change == 'audio' else {change: 'Changed input'}
        response = upload(client, kind, **altered)
        assert response.status_code == 409 and 'different content' in response.json()['detail']
        listed = client.get('/api/references' if kind == 'reference' else '/api/training/datasets').json()
        assert len(listed) == 1 and listed[0]['id'] == first['id']


@pytest.mark.parametrize('field,value', [('emotion', 'happy'), ('speech_type', 'whisper')])
def test_reference_receipt_includes_performed_style_metadata(tmp_path, field, value):
    with TestClient(create_app(tmp_path)) as client:
        assert upload(client, 'reference').status_code == 201
        response = client.post('/api/references', data={'name': 'My sample', 'transcript': 'Exact recorded words.', 'request_id': KEY, field: value}, files={'file': ('sample.wav', wav_bytes(), 'audio/wav')})
        assert response.status_code == 409


def test_dataset_receipt_compares_manifest_content_not_name_or_length(tmp_path):
    first = json.dumps({'segments': [{'start': 0, 'end': 1, 'text': 'Exact words A.'}]}).encode()
    changed = first.replace(b'words A', b'words B')
    assert len(first) == len(changed)
    with TestClient(create_app(tmp_path)) as client:
        original = upload(client, 'dataset', manifest=first)
        assert original.status_code == 201
        assert upload(client, 'dataset', manifest=first).json() == original.json()
        assert upload(client, 'dataset', manifest=changed).status_code == 409
        assert upload(client, 'dataset', manifest=first, extension='.srt').status_code == 409


def test_training_retry_reuses_even_terminal_job_without_rechecking_hardware(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as client, queued_training(client, monkeypatch) as payload:
        first = client.post('/api/training', json=payload)
        assert first.status_code == 202
        identifier = first.json()['id']
        assert first.json()['request_id'] == KEY
        assert client.post('/api/training', json=payload).json()['id'] == identifier
        cancelled = client.post(f'/api/jobs/{identifier}/cancel').json()
        monkeypatch.setattr(heart_app, 'engine_available', lambda: False)
        replay = client.post('/api/training', json=payload)
        assert replay.status_code == 202 and replay.json()['id'] == identifier
        assert replay.json()['status'] == cancelled['status'] == 'cancelled'
        assert len(client.get('/api/jobs').json()) == 1
        assert client.get('/api/jobs').json()[0]['request_id'] == KEY
        assert len(list((tmp_path / 'training').iterdir())) == 1
        assert client.post('/api/training', json={**payload, 'epochs': 2}).status_code == 409
        config = json.loads((tmp_path / 'training' / identifier / 'config.json').read_text())
        assert 'request_id' not in config
    with TestClient(create_app(tmp_path)) as restarted:
        replay = restarted.post('/api/training', json=payload)
        assert replay.status_code == 202 and replay.json()['id'] == identifier
        assert replay.json()['status'] == 'cancelled'
        assert len(restarted.app.state.store.data['jobs']) == 1


@pytest.mark.parametrize('kind', ['reference', 'dataset'])
def test_failed_upload_commit_rolls_back_resource_receipt_and_owned_files(tmp_path, monkeypatch, kind):
    with TestClient(create_app(tmp_path)) as client:
        first = upload(client, kind).json()
        store = client.app.state.store
        before = deepcopy(store.data)
        with monkeypatch.context() as failure:
            failure.setattr(store, 'save', lambda: (_ for _ in ()).throw(OSError('Fixture disk failure')))
            response = upload(client, kind, OTHER_KEY)
        assert response.status_code == 503
        assert store.data == before
        assert not store._pending_request_receipts
        assert Store(tmp_path).data['_request_receipts'] == before['_request_receipts']
        directory = tmp_path / 'references' if kind == 'reference' else tmp_path / 'training' / 'datasets'
        assert len(list(directory.iterdir())) == 1
        retried = upload(client, kind, OTHER_KEY)
        assert retried.status_code == 201 and retried.json()['id'] != first['id']


def test_training_commit_failure_keeps_no_job_receipt_control_or_config(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as client, queued_training(client, monkeypatch) as payload:
        store = client.app.state.store
        with monkeypatch.context() as failure:
            failure.setattr(store, 'save', lambda: (_ for _ in ()).throw(OSError('Fixture disk failure')))
            response = client.post('/api/training', json=payload)
        assert response.status_code == 503
        assert store.data['jobs'] == [] and '_request_receipts' not in store.data
        assert not store._pending_request_receipts and not client.app.state.training_controls
        assert list((tmp_path / 'training').iterdir()) == []
        assert client.post('/api/training', json=payload).status_code == 202


def test_legacy_dataset_save_failure_also_removes_its_phantom_library_row(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        with monkeypatch.context() as failure:
            failure.setattr(store, 'save', lambda: (_ for _ in ()).throw(OSError('Fixture disk failure')))
            with pytest.raises(OSError):
                upload(client, 'dataset', None)
        assert not store.data.get('training_datasets') and '_request_receipts' not in store.data
        assert list((tmp_path / 'training' / 'datasets').iterdir()) == []


@pytest.mark.parametrize('kind', ['reference', 'dataset'])
def test_concurrent_upload_with_same_key_reports_processing_and_never_imports_twice(tmp_path, monkeypatch, kind):
    started, release = threading.Event(), threading.Event()
    module, target = (heart_app, 'inspect_pcm_reference') if kind == 'reference' else (training_data, 'prepare_dataset')
    original = getattr(module, target)
    def preparing(*args):
        started.set()
        assert release.wait(5)
        return original(*args)
    monkeypatch.setattr(module, target, preparing)
    with TestClient(create_app(tmp_path)) as client, ThreadPoolExecutor(max_workers=1) as workers:
        request = workers.submit(upload, client, kind)
        try:
            assert started.wait(5)
            duplicate = upload(client, kind)
            assert duplicate.status_code == 409 and 'still being processed' in duplicate.json()['detail']
        finally:
            release.set()
        assert request.result(5).status_code == 201
        assert len(client.get('/api/references' if kind == 'reference' else '/api/training/datasets').json()) == 1


def test_concurrent_training_receipt_is_guarded_before_hardware_preparation(tmp_path, monkeypatch):
    started, release = threading.Event(), threading.Event()
    with TestClient(create_app(tmp_path)) as client, queued_training(client, monkeypatch) as payload, ThreadPoolExecutor(max_workers=1) as workers:
        def capabilities(*_):
            started.set()
            assert release.wait(5)
            return {'engine_available': True, 'training_available': True, 'device': 'cuda'}
        monkeypatch.setattr(heart_app, 'runtime_capabilities', capabilities)
        request = workers.submit(client.post, '/api/training', json=payload)
        try:
            assert started.wait(5)
            duplicate = client.post('/api/training', json=payload)
            assert duplicate.status_code == 409 and 'still being processed' in duplicate.json()['detail']
        finally:
            release.set()
        assert request.result(5).status_code == 202
        assert len(client.app.state.store.data['jobs']) == 1


def test_repeated_dataset_cancellation_waits_for_worker_before_releasing_receipt_or_removing_files(tmp_path, monkeypatch):
    store = Store(tmp_path)
    started, release = threading.Event(), threading.Event()
    original = training_data.prepare_dataset
    def preparing(*args):
        started.set()
        assert release.wait(5)
        assert args[0].exists()
        return original(*args)
    monkeypatch.setattr(training_data, 'prepare_dataset', preparing)
    async def scenario():
        file = UploadFile(io.BytesIO(wav_bytes()), filename='sample.wav')
        request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=store)))
        task = asyncio.create_task(training_data.upload_dataset(request, file, name='A voice', transcript='Exact recorded words.', manifest=None, request_id=KEY))
        try:
            assert await asyncio.to_thread(started.wait, 5)
            task.cancel();await asyncio.sleep(0);task.cancel();await asyncio.sleep(0)
            assert not task.done()
            with pytest.raises(HTTPException) as duplicate:
                with RequestReceipt(store, 'training-dataset', KEY):
                    pass
            assert duplicate.value.status_code == 409
            assert list((tmp_path / 'training' / 'datasets').glob('*/source.wav'))
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert file.file.closed
    asyncio.run(scenario())
    assert not store.data.get('training_datasets') and '_request_receipts' not in store.data
    assert not store._pending_request_receipts
    assert list((tmp_path / 'training' / 'datasets').iterdir()) == []


def test_repeated_reference_cancellation_joins_inspection_before_removing_audio_and_receipt(tmp_path, monkeypatch):
    started, release = threading.Event(), threading.Event()
    original = heart_app.inspect_pcm_reference
    def inspect(path):
        started.set()
        assert release.wait(5)
        assert path.exists()
        return original(path)
    monkeypatch.setattr(heart_app, 'inspect_pcm_reference', inspect)
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        endpoint = next(route.endpoint for route in client.app.routes if getattr(route, 'path', None) == '/api/references' and 'POST' in route.methods)
        async def scenario():
            file = UploadFile(io.BytesIO(wav_bytes()), filename='sample.wav')
            task = asyncio.create_task(endpoint(SimpleNamespace(), file, name='A voice', transcript='Exact recorded words.', emotion='neutral', speech_type='normal', request_id=KEY))
            try:
                assert await asyncio.to_thread(started.wait, 5)
                task.cancel();await asyncio.sleep(0);task.cancel();await asyncio.sleep(0)
                assert not task.done()
                with pytest.raises(HTTPException) as duplicate:
                    with RequestReceipt(store, 'reference', KEY):
                        pass
                assert duplicate.value.status_code == 409
                assert list((tmp_path / 'references').glob('*.wav'))
            finally:
                release.set()
            with pytest.raises(asyncio.CancelledError):
                await task
        client.portal.call(scenario)
        assert store.data['references'] == [] and '_request_receipts' not in store.data
        assert not store._pending_request_receipts
        assert list((tmp_path / 'references').iterdir()) == []

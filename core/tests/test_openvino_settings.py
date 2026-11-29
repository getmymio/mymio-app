import asyncio
import threading
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.model_memory import memory_settings
from mymio_heart.storage import Store
from mymio_heart import speech_optimizations as api


def optimized(store, available=False):
    return {'requested': memory_settings(store)['speech_backend'], 'installed': available,
        'available': available, 'state': 'ready' if available else 'not_prepared',
        'message': 'Optimized CPU model ready.' if available else 'Prepare an optimized CPU model first.',
        'preparation': {'prepared': available, 'selected_variant_id': 'ov-ready' if available else None,
            'variants': [], 'candidates': []}}


def test_status_is_read_only_and_exposes_both_optional_runtimes(tmp_path, monkeypatch):
    from mymio_heart import openvino_backend
    monkeypatch.setattr(openvino_backend, 'status', lambda store, engine=None: optimized(store))
    with TestClient(create_app(tmp_path)) as client:
        before = client.app.state.store.path.read_bytes()
        response = client.get('/api/settings/speech-backend')
        assert response.status_code == 200
        value = response.json()
        assert value['requested'] == 'pytorch'
        assert set(value['runtimes']) == {'vulkan', 'openvino'}
        assert value['runtimes']['openvino']['prepared'] is False
        assert value['runtimes']['openvino']['selected_variant_id'] is None
        assert client.app.state.store.path.read_bytes() == before
        assert not (tmp_path/'openvino').exists()


def test_openvino_selection_requires_prepared_model_and_legacy_memory_save_preserves_it(tmp_path, monkeypatch):
    from mymio_heart import openvino_backend
    ready = [False]
    monkeypatch.setattr(openvino_backend, 'status', lambda store, engine=None: optimized(store, ready[0]))
    with TestClient(create_app(tmp_path)) as client:
        denied = client.put('/api/settings/speech-backend', json={'speech_backend': 'openvino'})
        assert denied.status_code == 409
        assert memory_settings(client.app.state.store)['speech_backend'] == 'pytorch'
        ready[0] = True
        selected = client.put('/api/settings/speech-backend', json={'speech_backend': 'openvino'})
        assert selected.status_code == 200, selected.text
        assert selected.json()['requested'] == 'openvino'
        assert client.put('/api/settings/model-memory', json={'speech_mode': 'cold'}).status_code == 200
        assert memory_settings(client.app.state.store)['speech_backend'] == 'openvino'
        assert client.get('/api/health').json()['speech_backend_requested'] == 'openvino'
        assert client.put('/api/settings/speech-backend', json={'speech_backend': 'pytorch'}).status_code == 200


@pytest.mark.parametrize('method,path,body', [
    ('post', '/api/settings/speech-backend/openvino/provision', {'trial_id': '../private'}),
    ('put', '/api/settings/speech-backend/openvino/variant', {'variant_id': '../private'}),
    ('post', '/api/settings/speech-backend/openvino/provision', {'trial_id': 'safe', 'source_root': 'C:/outside'}),
    ('put', '/api/settings/speech-backend', {'speech_backend': 'other'}),
])
def test_optional_runtime_mutations_reject_unsupported_paths_or_fields(tmp_path, method, path, body):
    with TestClient(create_app(tmp_path)) as client:
        assert getattr(client, method)(path, json=body).status_code == 422
        assert memory_settings(client.app.state.store)['speech_backend'] == 'pytorch'


def test_preparation_and_variant_selection_are_explicit_without_saving_backend(tmp_path, monkeypatch):
    from mymio_heart import openvino_assets, openvino_backend
    calls = []
    monkeypatch.setattr(openvino_backend, 'status', lambda store, engine=None: optimized(store))
    monkeypatch.setattr(openvino_assets, 'prepare_trial_variant', lambda store, identifier: calls.append(('prepare', identifier)))
    monkeypatch.setattr(openvino_assets, 'select_variant', lambda store, identifier: calls.append(('select', identifier)))
    with TestClient(create_app(tmp_path)) as client:
        assert client.get('/api/settings/speech-backend').status_code == 200
        assert calls == []
        assert client.post('/api/settings/speech-backend/openvino/provision', json={'trial_id': 'completed'}).status_code == 200
        assert client.put('/api/settings/speech-backend/openvino/variant', json={'variant_id': 'ov-ready'}).status_code == 200
        assert calls == [('prepare', 'completed'), ('select', 'ov-ready')]
        assert memory_settings(client.app.state.store)['speech_backend'] == 'pytorch'


@pytest.mark.parametrize('error,status', [(FileNotFoundError('Completed trial missing.'),404),
    (ValueError('Optimized model is invalid.'),400), (RuntimeError('Cannot link prepared files.'),503)])
def test_preparation_failure_keeps_preferences_and_releases_guards(tmp_path, monkeypatch, error, status):
    from mymio_heart import openvino_assets
    def fail(*args): raise error
    monkeypatch.setattr(openvino_assets, 'prepare_trial_variant', fail)
    with TestClient(create_app(tmp_path)) as client:
        before = client.app.state.store.path.read_bytes()
        result = client.post('/api/settings/speech-backend/openvino/provision', json={'trial_id':'completed'})
        assert result.status_code == status
        assert client.app.state.store.path.read_bytes() == before
        assert not client.app.state.engine_access.locked()
        assert not client.app.state.processing_change
        assert not client.app.state.speech_backend_provisioning


def test_preparation_cancellation_joins_worker_before_releasing_engine(tmp_path, monkeypatch):
    async def check():
        store = Store(tmp_path)
        state = SimpleNamespace(store=store, engine_access=asyncio.Lock(), processing_change=False,
            speech_backend_provisioning=False)
        request = SimpleNamespace(app=SimpleNamespace(state=state))
        entered, finish = threading.Event(), threading.Event()
        monkeypatch.setattr('mymio_heart.processing.busy', lambda application: False)
        monkeypatch.setattr(api, '_status', lambda application: {'requested':'pytorch'})
        def action(_):
            entered.set()
            assert state.engine_access.locked() and state.processing_change
            assert finish.wait(3)
        task = asyncio.create_task(api._openvino_change(request, action, selecting=False))
        assert await asyncio.to_thread(entered.wait, 3)
        task.cancel()
        await asyncio.sleep(.02)
        assert not task.done()
        assert state.engine_access.locked() and state.speech_backend_provisioning
        finish.set()
        with pytest.raises(asyncio.CancelledError): await task
        assert not state.engine_access.locked()
        assert not state.processing_change and not state.speech_backend_provisioning
    asyncio.run(check())


def test_busy_preparation_rejects_without_waiting_or_mutating(tmp_path, monkeypatch):
    async def check():
        state = SimpleNamespace(store=Store(tmp_path), engine_access=asyncio.Lock(), processing_change=False,
            speech_backend_provisioning=False)
        request = SimpleNamespace(app=SimpleNamespace(state=state))
        monkeypatch.setattr('mymio_heart.processing.busy', lambda application: True)
        with pytest.raises(HTTPException) as failed:
            await api._openvino_change(request, lambda _:pytest.fail('Busy action must not run.'), selecting=False)
        assert failed.value.status_code == 409
        assert not state.processing_change and not state.speech_backend_provisioning
    asyncio.run(check())


@pytest.mark.parametrize('native_ready',[False,True])
@pytest.mark.parametrize('cuda_ready',[False,True])
def test_cpu_speech_health_is_independent_of_cuda_preference(tmp_path, monkeypatch, native_ready, cuda_ready):
    from mymio_heart import openvino_backend
    cuda={'engine_available':cuda_ready,'device':'cuda' if cuda_ready else 'unavailable',
          'training_available':cuda_ready,'cuda_available':cuda_ready,'mps_available':False,'message':'CUDA status.'}
    cpu={'engine_available':True,'device':'cpu','training_available':False,'cuda_available':cuda_ready,'mps_available':False}
    monkeypatch.setattr('mymio_heart.app.runtime_capabilities',lambda device=None: cpu if device=='cpu' else cuda)
    monkeypatch.setattr(openvino_backend,'status',lambda store,engine=None:optimized(store,native_ready))
    with TestClient(create_app(tmp_path)) as client:
        store=client.app.state.store
        store.data['processing_settings']={'requested_device':'cuda','policy_version':2}
        store.data['model_memory_settings']={'speech_backend':'openvino'}
        store.save()
        value=client.get('/api/health').json()
        assert value['engine_available'] is True and value['device']=='cpu'
        assert value['training_available'] is cuda_ready
        assert value['cuda_available'] is cuda_ready
        assert value['speech_backend_requested']=='openvino'
        assert ('fallback' in value['message']) is (not native_ready)
        assert store.processing_device=='cuda'
        assert cuda['message']=='CUDA status.'
        assert cuda['device']==('cuda' if cuda_ready else 'unavailable')


@pytest.mark.parametrize('native,cpu,expected', [(True,False,'vulkan'), (False,True,'cpu'), (False,False,'unavailable')])
def test_live_health_follows_vulkan_or_its_actual_cpu_fallback(tmp_path, monkeypatch, native, cpu, expected):
    from mymio_heart import vulkan_backend
    monkeypatch.setattr(vulkan_backend, 'status', lambda store, engine: {'available':native,'message':'Vulkan device checked.'})
    def capabilities(device):
        ready = device == 'cpu' and cpu
        return {'engine_available':ready, 'device':'cpu' if ready else 'unavailable', 'training_available':False}
    monkeypatch.setattr('mymio_heart.app.runtime_capabilities',capabilities)
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        store.data['model_memory_settings'] = {'speech_backend':'vulkan'}
        store.data['processing_settings'] = {'requested_device':'cuda','policy_version':2}
        status = client.get('/api/health').json()
        assert status['engine_available'] is (native or cpu) and status['device'] == expected
        assert not status['training_available']

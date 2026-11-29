import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from mymio_heart.app import create_app
from mymio_heart.engine import SpeechEngine, native_generation_options
from mymio_heart.model_memory import ModelMemorySettings, memory_settings
from mymio_heart.schemas import GenerationOptions, SynthesisRequest
from mymio_heart.storage import Store

CPU10 = {'num_step': 10, 'guidance_scale': 2.5, 'experimental_preset': 'cpu10'}


def test_experimental_routing_metadata_is_opt_in_and_does_not_change_old_wire_defaults():
    assert 'experimental_preset' not in GenerationOptions().model_dump()
    request = SynthesisRequest(text='Cześć wszystkim.', reference_id='reference', generation=GenerationOptions())
    assert 'experimental_preset' not in request.model_dump()['generation']
    assert GenerationOptions(**CPU10).model_dump()['experimental_preset'] == 'cpu10'


@pytest.mark.parametrize('patch', [{'num_step': 16}, {'guidance_scale': 2}, {'experimental_preset': 'gpu10'}])
def test_named_cpu10_cannot_silently_use_different_controls(patch):
    with pytest.raises(ValidationError):
        GenerationOptions(**{**CPU10, **patch})


def test_cpu10_native_options_keep_seed_behavior_but_never_pass_metadata_to_model():
    controls = native_generation_options({**CPU10, 'seed': 42}, segment_index=2)
    assert controls['num_step'] == 10 and controls['guidance_scale'] == 2.5 and controls['seed'] == 44
    assert 'experimental_preset' not in controls


def test_cpu10_saved_profile_still_routes_cpu_after_user_selects_vulkan_or_cuda(tmp_path, monkeypatch):
    store = Store(tmp_path)
    store.data['processing_settings'] = {'requested_device': 'cuda', 'policy_version': 2}
    store.data['model_memory_settings'] = {**ModelMemorySettings().model_dump(), 'speech_backend': 'vulkan'}
    before = store.path.read_bytes()
    engine = SpeechEngine(store)
    calls = []
    token = object()
    monkeypatch.setattr(engine, '_load', lambda checkpoint, **options: calls.append(options) or token)
    monkeypatch.setattr('mymio_heart.vulkan_backend.available_host_bytes', lambda: 10 * 1024**3)
    monkeypatch.setattr('mymio_heart.engine.runtime_capabilities', lambda *_: pytest.fail('CPU10 must not probe/select a GPU'))
    try:
        assert engine._request_model({'id': 'omnivoice'}, CPU10) is token
        assert calls == [{'device_override': 'cpu'}]
        receipt = engine._backend_result()
        assert receipt['backend_used'] == 'pytorch_cpu'
        assert receipt['backend_requested'] == 'vulkan'
        assert receipt['backend_fallback_reason'] == 'experimental_cpu10'
        assert store.path.read_bytes() == before
        assert store.data['processing_settings']['requested_device'] == 'cuda'
        assert memory_settings(store)['speech_backend'] == 'vulkan'
    finally:
        engine.close()


def test_backend_defaults_read_without_migrating_saved_metadata(tmp_path):
    store = Store(tmp_path)
    before = store.path.read_bytes()
    assert memory_settings(store)['speech_backend'] == 'pytorch'
    assert store.path.read_bytes() == before


def test_legacy_memory_client_cannot_reset_saved_optional_backend(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        store.data['model_memory_settings'] = {**ModelMemorySettings().model_dump(), 'speech_backend': 'vulkan'}
        store.save()
        response = client.put('/api/settings/model-memory', json={'speech_mode': 'hot', 'ai_mode': 'cold',
            'idle_minutes': 3, 'ai_cpu_threads': 0, 'speech_cpu_mode': 'auto', 'speech_cpu_threads': 2})
        assert response.status_code == 200, response.text
        assert response.json()['settings']['speech_backend'] == 'vulkan'
        assert store.data['model_memory_settings']['speech_backend'] == 'vulkan'


def test_backend_status_and_selection_never_implicitly_install_runtime(tmp_path, monkeypatch):
    from mymio_heart import vulkan_backend
    calls = []
    monkeypatch.setattr(vulkan_backend, 'provision', lambda *_: calls.append('install'))
    monkeypatch.setattr(vulkan_backend, 'status', lambda store, engine=None: {
        'requested': memory_settings(store)['speech_backend'], 'available': False, 'installed': False,
        'message': 'Prepare the optional runtime first.', 'supported_platform': True})
    with TestClient(create_app(tmp_path)) as client:
        assert client.get('/api/settings/speech-backend').status_code == 200
        response = client.put('/api/settings/speech-backend', json={'speech_backend': 'vulkan'})
        assert response.status_code == 409
        assert calls == []
        assert memory_settings(client.app.state.store)['speech_backend'] == 'pytorch'
        assert client.post('/api/settings/speech-backend/provision').status_code == 200
        assert calls == ['install']
        assert memory_settings(client.app.state.store)['speech_backend'] == 'pytorch'

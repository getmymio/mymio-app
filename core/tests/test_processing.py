"""Automatic processing uses supported acceleration and keeps manual overrides."""
import asyncio
import json
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest
from fastapi import Request
from fastapi.testclient import TestClient

from mymio_heart import engine
from mymio_heart.chat import _lock as chat_lock
from mymio_heart.app import create_app
from mymio_heart.processing import ProcessingPreference, set_processing
from mymio_heart.storage import Store


@pytest.fixture(autouse=True)
def fake_gpu_runtime(monkeypatch):
    runtime = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: True, empty_cache=lambda: None),
                              backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: True)))
    monkeypatch.setitem(sys.modules, "torch", runtime)
    monkeypatch.setattr(engine, "engine_available", lambda: True)
    monkeypatch.setattr("mymio_heart.app.engine_available", lambda: True)
    engine._runtime_capabilities.cache_clear()
    yield runtime
    engine._runtime_capabilities.cache_clear()


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path)) as session:
        yield session


def test_existing_workspace_defaults_to_auto_despite_legacy_cpu_environment(tmp_path, monkeypatch):
    initial = Store(tmp_path)
    initial.data.pop("processing_settings")
    initial.save()
    monkeypatch.setenv("MYMIO_DEVICE", "cpu")
    with TestClient(create_app(tmp_path)) as client:
        result = client.get("/api/settings/processing").json()
        assert result == {"requested_device": "auto", "cuda_enabled": True, "effective_device": "cuda", "device": "cuda",
                          "engine_available": True, "training_available": True, "cuda_available": True, "rocm_available": False,
                          "xpu_available": False, "mps_available": True, "busy": False, "message": None, "training_reason": None}
        assert client.get("/api/health").json()["device"] == "cuda"
        assert client.app.state.store.processing_device == "auto"
    assert Store(tmp_path).processing_device == "auto"


def test_explicit_nvidia_enable_and_disable_persist_across_restart(client, tmp_path, monkeypatch):
    speech = client.app.state.engine
    speech.model = object()
    speech.loaded_id = "loaded-model"
    speech.device = "cpu"
    enabled = client.put("/api/settings/processing", json={"requested_device": "cuda"})
    assert enabled.status_code == 200
    assert enabled.json()["cuda_enabled"] is True
    assert enabled.json()["training_available"] is True
    assert speech.model is None and speech.loaded_id is None
    assert client.get("/api/health").json()["device"] == "cuda"
    assert Store(tmp_path).processing_device == "cuda"
    monkeypatch.setenv("MYMIO_DEVICE", "cuda")
    disabled = client.put("/api/settings/processing", json={"requested_device": "cpu"})
    assert disabled.json()["effective_device"] == "cpu"
    assert disabled.json()["training_available"] is False
    with TestClient(create_app(tmp_path)) as restarted:
        assert restarted.get("/api/settings/processing").json()["cuda_enabled"] is False
        assert restarted.get("/api/health").json()["device"] == "cpu"


def test_apple_processing_is_explicit_and_never_enables_nvidia_training(client):
    result = client.put("/api/settings/processing", json={"requested_device": "mps"})
    assert result.status_code == 200
    assert result.json()["effective_device"] == "mps"
    assert result.json()["cuda_enabled"] is False
    assert result.json()["training_available"] is False


def test_explicit_hardware_refresh_rechecks_capabilities_without_unloading(client, fake_gpu_runtime, monkeypatch):
    assert client.get('/api/settings/processing').json()['effective_device'] == 'cuda'
    monkeypatch.setattr(fake_gpu_runtime.cuda, 'is_available', lambda: False)
    monkeypatch.setattr(fake_gpu_runtime.backends.mps, 'is_available', lambda: False)
    monkeypatch.setattr(client.app.state.engine, 'release', lambda: pytest.fail('Refresh unloaded speech'))
    assert client.get('/api/settings/processing').json()['cuda_available'] is True
    refreshed = client.get('/api/settings/processing?refresh_hardware=true').json()
    assert refreshed['effective_device'] == 'cpu'
    assert refreshed['cuda_available'] is False
    assert refreshed['requested_device'] == 'auto'


@pytest.mark.parametrize("device", ["cuda", "mps", "rocm", "xpu"])
def test_unavailable_acceleration_safely_falls_back_to_cpu(client, fake_gpu_runtime, monkeypatch, device):
    monkeypatch.setattr(fake_gpu_runtime.cuda, "is_available", lambda: False)
    monkeypatch.setattr(fake_gpu_runtime.backends.mps, "is_available", lambda: False)
    engine._runtime_capabilities.cache_clear()
    released = []
    monkeypatch.setattr(client.app.state.engine, "release", lambda: released.append(True))
    result = client.put("/api/settings/processing", json={"requested_device": device})
    assert result.status_code == 200
    assert result.json()["effective_device"] == "cpu"
    assert result.json()["cuda_enabled"] is False
    assert result.json()["training_available"] is False
    assert "using CPU" in result.json()["message"]
    assert client.app.state.store.processing_device == device
    assert released == [True]


def test_cpu_can_be_selected_when_runtime_is_missing(client, monkeypatch):
    client.app.state.store.data["processing_settings"] = {"requested_device": "cuda"}
    client.app.state.store.save()
    monkeypatch.setattr(engine, "engine_available", lambda: False)
    engine._runtime_capabilities.cache_clear()
    result = client.put("/api/settings/processing", json={"requested_device": "cpu"})
    assert result.status_code == 200
    assert result.json()["requested_device"] == "cpu"
    assert result.json()["effective_device"] is None
    assert result.json()["engine_available"] is False
    assert result.json()["training_available"] is False


def test_busy_native_work_rejects_switch_and_keeps_device(client):
    assert client.put("/api/settings/processing", json={"requested_device": "cuda"}).status_code == 200
    lock = client.app.state.engine_access
    client.portal.call(lock.acquire)
    try:
        result = client.put("/api/settings/processing", json={"requested_device": "cpu"})
        assert result.status_code == 409
        assert client.get("/api/settings/processing").json()["requested_device"] == "cuda"
        assert lock.locked()
        # Retrying the already selected choice is a safe no-op.
        assert client.put("/api/settings/processing", json={"requested_device": "cuda"}).json()["busy"] is True
    finally:
        client.portal.call(lock.release)


def test_queued_training_rejects_switch_even_before_engine_lock_is_taken(client):
    client.app.state.store.add("jobs", {"id": "queued-training", "kind": "training", "status": "queued"})
    assert not client.app.state.engine_access.locked()
    result = client.put("/api/settings/processing", json={"requested_device": "cuda"})
    assert result.status_code == 409
    assert client.app.state.store.processing_device == "auto"


def test_failed_preference_save_keeps_memory_and_disk_choice(client, tmp_path, monkeypatch):
    assert client.put("/api/settings/processing", json={"requested_device": "cuda"}).status_code == 200

    def fail_save():
        raise OSError("Fixture disk unavailable")

    monkeypatch.setattr(client.app.state.store, "save", fail_save)
    result = client.put("/api/settings/processing", json={"requested_device": "cpu"})
    assert result.status_code == 503
    assert "previous device is kept" in result.json()["detail"]
    assert client.app.state.store.processing_device == "cuda"
    assert json.loads((tmp_path / "metadata.json").read_text(encoding="utf-8"))["processing_settings"] == {"requested_device": "cuda", "policy_version": 2}
    assert not client.app.state.engine_access.locked()
    assert not client.app.state.processing_change


def test_failed_model_release_does_not_persist_new_device(client, monkeypatch):
    def fail_release():
        raise RuntimeError("Fixture release failure")

    monkeypatch.setattr(client.app.state.engine, "release", fail_release)
    result = client.put("/api/settings/processing", json={"requested_device": "cuda"})
    assert result.status_code == 503
    assert client.app.state.store.processing_device == "auto"
    assert not client.app.state.engine_access.locked()


def test_device_transition_rejects_training_and_other_changes_until_release_finishes(client, monkeypatch):
    entered, finish = threading.Event(), threading.Event()

    def slow_release():
        entered.set()
        assert finish.wait(5)

    monkeypatch.setattr(client.app.state.engine, "release", slow_release)
    with ThreadPoolExecutor(max_workers=1) as executor:
        switching = executor.submit(client.put, "/api/settings/processing", json={"requested_device": "cuda"})
        try:
            assert entered.wait(5)
            assert client.app.state.engine_access.locked()
            assert client.post("/api/training", json={"name": "Do not start"}).status_code == 409
            assert client.put("/api/settings/processing", json={"requested_device": "mps"}).status_code == 409
            assert client.put("/api/settings/processing", json={"requested_device": "cpu"}).status_code == 409
            assert client.put("/api/settings/processing", json={"requested_device": "auto"}).status_code == 409
            assert client.app.state.store.processing_device == "auto"
        finally:
            finish.set()
        assert switching.result(timeout=10).status_code == 200


def test_cancelled_http_task_waits_for_release_thread_before_unlocking(client, monkeypatch):
    entered, finish = threading.Event(), threading.Event()

    def slow_release():
        entered.set()
        assert finish.wait(5)

    monkeypatch.setattr(client.app.state.engine, "release", slow_release)

    async def scenario():
        request = Request({"type": "http", "app": client.app})
        task = asyncio.create_task(set_processing(ProcessingPreference(requested_device="cuda"), request))
        try:
            assert await asyncio.to_thread(entered.wait, 5)
            task.cancel()
            await asyncio.sleep(0.02)
            assert client.app.state.engine_access.locked()
            assert client.app.state.processing_change
            assert chat_lock(client.app.state.store).locked()
            task.cancel()
            await asyncio.sleep(0.02)
            assert client.app.state.engine_access.locked()
            assert client.app.state.processing_change
        finally:
            finish.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert not client.app.state.engine_access.locked()
        assert not client.app.state.processing_change
        assert not chat_lock(client.app.state.store).locked()
        assert client.app.state.store.processing_device == "auto"

    client.portal.call(scenario)


def test_cpu_training_gate_points_to_settings_without_claiming_training_support(client):
    assert client.put("/api/settings/processing", json={"requested_device": "cpu"}).status_code == 200
    response = client.post("/api/training", json={"name": "CPU stays CPU"})
    assert response.status_code == 503
    assert "NVIDIA CUDA" in response.json()["detail"]
    assert "create a voice from a recording" in response.json()["detail"]
    assert client.app.state.store.data["jobs"] == []


def test_processing_input_accepts_auto_and_rejects_unrecognized_fields(client):
    assert client.put("/api/settings/processing", json={"requested_device": "auto"}).status_code == 200
    assert client.put("/api/settings/processing", json={"requested_device": "cpu", "cuda_enabled": True}).status_code == 422


@pytest.mark.parametrize("previous,expected", [(None, "auto"), ({"requested_device": "cpu"}, "auto"),
    ({"requested_device": "cpu", "policy_version": 1}, "auto"), ({"requested_device": "cuda"}, "cuda"),
    ({"requested_device": "mps"}, "mps"), ({"requested_device": "cpu", "policy_version": 2}, "cpu")])
def test_policy_migrates_forced_cpu_once_and_keeps_new_manual_choices(tmp_path, previous, expected):
    store = Store(tmp_path)
    if previous is None:
        store.data.pop("processing_settings")
    else:
        store.data["processing_settings"] = previous
    store.save()
    migrated = Store(tmp_path)
    assert migrated.data["processing_settings"] == {"requested_device": expected, "policy_version": 2}
    assert Store(tmp_path).processing_device == expected


@pytest.mark.parametrize("cuda,mps,expected", [(True, True, "cuda"), (False, True, "mps"), (False, False, "cpu")])
def test_automatic_device_uses_available_runtime_and_gates_nvidia_training(client, fake_gpu_runtime, monkeypatch, cuda, mps, expected):
    monkeypatch.setattr(fake_gpu_runtime.cuda, "is_available", lambda: cuda)
    monkeypatch.setattr(fake_gpu_runtime.backends.mps, "is_available", lambda: mps)
    engine._runtime_capabilities.cache_clear()
    result = client.get("/api/settings/processing").json()
    assert result["requested_device"] == "auto"
    assert result["effective_device"] == expected
    assert result["cuda_enabled"] is cuda
    assert result["training_available"] is cuda
    assert client.get("/api/health").json()["device"] == expected


def test_manual_cpu_override_stays_off_on_available_nvidia_hardware(client, tmp_path):
    result = client.put("/api/settings/processing", json={"requested_device": "cpu"})
    assert result.status_code == 200
    assert result.json()["cuda_available"] is True
    assert result.json()["cuda_enabled"] is False
    assert result.json()["training_available"] is False
    assert Store(tmp_path).data["processing_settings"] == {"requested_device": "cpu", "policy_version": 2}
    with TestClient(create_app(tmp_path)) as restarted:
        assert restarted.get("/api/settings/processing").json()["effective_device"] == "cpu"


def test_live_chat_ownership_blocks_processing_changes(client):
    mutex = chat_lock(client.app.state.store)
    mutex.acquire()
    try:
        assert client.get("/api/settings/processing").json()["busy"] is True
        assert client.put("/api/settings/processing", json={"requested_device": "cpu"}).status_code == 409
        assert client.app.state.store.processing_device == "auto"
        assert not client.app.state.engine_access.locked()
    finally:
        mutex.release()


def test_idle_chat_cache_unloads_before_speech_and_preference_commit(client, monkeypatch):
    order = []
    store = client.app.state.store

    def unload(value):
        assert value is store
        assert store.processing_device == "auto"
        assert chat_lock(store).locked()
        order.append("chat")
        return True

    def speech():
        assert store.processing_device == "auto"
        assert chat_lock(store).locked()
        order.append("speech")

    monkeypatch.setattr("mymio_heart.chat_runtime.unload_runtime", unload)
    monkeypatch.setattr(client.app.state.engine, "release", speech)
    result = client.put("/api/settings/processing", json={"requested_device": "cpu"})
    assert result.status_code == 200
    assert order == ["chat", "speech"]
    assert store.processing_device == "cpu"
    assert not chat_lock(store).locked()


def test_busy_runtime_cache_cannot_be_unloaded_or_change_previous_device(client, monkeypatch):
    speech = []
    monkeypatch.setattr("mymio_heart.chat_runtime.unload_runtime", lambda _: False)
    monkeypatch.setattr(client.app.state.engine, "release", lambda: speech.append(True))
    result = client.put("/api/settings/processing", json={"requested_device": "cpu"})
    assert result.status_code == 409
    assert client.app.state.store.processing_device == "auto"
    assert speech == []
    assert not chat_lock(client.app.state.store).locked()
    assert not client.app.state.engine_access.locked()

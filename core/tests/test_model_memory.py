"""Settings persistence and exclusive ownership of native cache changes."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
import threading

import pytest
from fastapi import Request
from fastapi.testclient import TestClient

from mymio_heart import alignment, chat_runtime
from mymio_heart.app import create_app
from mymio_heart.chat import _lock as chat_lock
from mymio_heart.model_memory import ModelMemorySettings, SETTINGS_KEY, memory_settings, set_model_memory
from mymio_heart.storage import Store

DEFAULTS = {"speech_mode": "auto", "speech_cpu_mode": "auto", "speech_cpu_threads": 0, "speech_backend": "pytorch",
            "speech_vulkan_device": None, "ai_mode": "auto", "idle_minutes": 5, "ai_cpu_threads": 0,
            "ai_device": "auto", "ai_gpu_layers": -1, "audio_cpu_threads": 0, "caption_device": "cpu"}


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path)) as session:
        yield session


def test_existing_workspace_status_never_loads_or_creates_a_model(client, monkeypatch):
    monkeypatch.setattr(chat_runtime, "runtime_for", lambda *args: pytest.fail("Status created an AI runtime"))
    monkeypatch.setattr(client.app.state.engine, "_load", lambda *args: pytest.fail("Status loaded speech"))
    state = client.get("/api/settings/model-memory").json()
    assert state["settings"] == DEFAULTS
    assert state["speech"]["loaded"] is False
    assert state["ai"]["model_loaded"] is False
    assert state["audio"]["device"] == "cpu"
    assert state["busy"] is False and state["cpu_count"] >= 1
    assert SETTINGS_KEY not in client.app.state.store.data


def test_compute_preferences_keep_other_runtime_and_audio_limits_on_old_client_save(client, tmp_path):
    custom = {**DEFAULTS, 'speech_vulkan_device': 1, 'ai_device': 'vulkan', 'ai_gpu_layers': 8, 'audio_cpu_threads': 1, 'caption_device': 'auto'}
    response = client.put('/api/settings/model-memory', json=custom)
    assert response.status_code == 200
    assert response.json()['audio']['effective_cpu_threads'] == 1
    response = client.put('/api/settings/model-memory', json={'speech_mode': 'cold', 'ai_mode': 'hot'})
    assert response.json()['settings'] == {**custom, 'speech_mode': 'cold', 'ai_mode': 'hot'}
    assert memory_settings(Store(tmp_path)) == response.json()['settings']


def test_vulkan_readiness_check_preserves_memory_changes_saved_during_probe(client, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    from mymio_heart import speech_optimizations

    def status(application):
        entered.set()
        assert release.wait(5)
        return {'available': True, 'installed': True, 'devices': [{'index': 0}],
                'requested': memory_settings(application.state.store)['speech_backend']}

    monkeypatch.setattr(speech_optimizations, '_status', status)
    with ThreadPoolExecutor(max_workers=1) as executor:
        switching = executor.submit(client.put, '/api/settings/speech-backend',
                                    json={'speech_backend': 'vulkan', 'vulkan_device': 0})
        try:
            assert entered.wait(5)
            save = client.put('/api/settings/model-memory', json={'ai_cpu_threads': 3, 'audio_cpu_threads': 2})
            assert save.status_code == 200
        finally:
            release.set()
        assert switching.result(timeout=5).status_code == 200
    assert memory_settings(client.app.state.store) == {**DEFAULTS, 'speech_backend': 'vulkan',
        'speech_vulkan_device': 0, 'ai_cpu_threads': 3, 'audio_cpu_threads': 2}


def test_settings_apply_and_persist_independent_modes_without_loading_models(client, tmp_path):
    chosen = {**DEFAULTS, "speech_mode": "hot", "ai_mode": "cold", "idle_minutes": 2, "ai_cpu_threads": 3}
    response = client.put("/api/settings/model-memory", json=chosen)
    assert response.status_code == 200
    assert response.json()["settings"] == chosen
    assert response.json()["speech"]["mode"] == "hot"
    assert response.json()["ai"]["worker_running"] is False
    assert memory_settings(Store(tmp_path)) == chosen
    assert client.app.state.store.data["jobs"] == []
    assert client.app.state.store.data["profiles"] == []


@pytest.mark.parametrize("patch", [{"speech_mode": "warm"}, {"ai_mode": "off"}, {"idle_minutes": 0},
    {"idle_minutes": 61}, {"idle_minutes": True}, {"idle_minutes": "5"},
    {"ai_cpu_threads": -1}, {"ai_cpu_threads": 65}, {"ai_cpu_threads": 1.5}, {"ai_cpu_threads": False},
    {"speech_cpu_threads": -1}, {"speech_cpu_threads": 65}, {"speech_cpu_threads": 1.5}, {"speech_cpu_threads": False},
    {"speech_cpu_threads": "12"}, {"speech_cpu_threads": None},
    {"speech_cpu_mode": "fast"}, {"speech_cpu_mode": True}, {"speech_cpu_mode": ["auto"]},
    {"ai_device": "unknown"}, {"ai_gpu_layers": -2}, {"ai_gpu_layers": 129}, {"audio_cpu_threads": 9}, {"caption_device": "vulkan"},
    {"speech_vulkan_device": -1}, {"speech_vulkan_device": True}, {"unknown": True}])
def test_invalid_or_ambiguous_controls_do_not_persist(client, patch):
    assert client.put("/api/settings/model-memory", json={**DEFAULTS, **patch}).status_code == 422
    assert SETTINGS_KEY not in client.app.state.store.data


def test_malformed_saved_fields_use_defensive_defaults_without_resetting_other_choices(tmp_path):
    store = Store(tmp_path)
    store.data[SETTINGS_KEY] = {"speech_mode": "hot", "ai_mode": ["cold"], "idle_minutes": True, "ai_cpu_threads": 4}
    assert memory_settings(store) == {**DEFAULTS, "speech_mode": "hot", "ai_cpu_threads": 4}


@pytest.mark.parametrize("saved", [None, True, ["compatible"], "unexpected"])
def test_bad_saved_cpu_preference_uses_auto_without_rewriting_other_settings(tmp_path, saved):
    store = Store(tmp_path)
    raw = {"speech_mode": "cold", "speech_cpu_mode": saved, "ai_mode": "hot", "idle_minutes": 7, "ai_cpu_threads": 3}
    store.data[SETTINGS_KEY] = raw.copy()
    assert memory_settings(store) == {**DEFAULTS, "speech_mode": "cold", "ai_mode": "hot", "idle_minutes": 7, "ai_cpu_threads": 3}
    assert store.data[SETTINGS_KEY] == raw


@pytest.mark.parametrize('precision',['compatible','int8'])
def test_cpu_mode_saves_independently_and_legacy_client_keeps_it(client, tmp_path, precision):
    store = client.app.state.store
    store.data['profiles'] = [{'id': 'saved-voice', 'generation': {'nfe_step': 64}}]
    chosen = {**DEFAULTS, 'speech_mode': 'hot', 'ai_mode': 'cold', 'idle_minutes': 9, 'ai_cpu_threads': 3, 'speech_cpu_mode': precision}
    assert client.put('/api/settings/model-memory', json=chosen).json()['settings'] == chosen
    assert memory_settings(Store(tmp_path)) == chosen
    legacy = {key: value for key, value in chosen.items() if key != 'speech_cpu_mode'}
    legacy['ai_mode'] = 'hot'
    result = client.put('/api/settings/model-memory', json=legacy)
    assert result.status_code == 200
    assert result.json()['settings'] == {**chosen, 'ai_mode': 'hot'}
    assert store.data['profiles'] == [{'id': 'saved-voice', 'generation': {'nfe_step': 64}}]


def test_speech_threads_save_independently_and_survive_a_legacy_put(client, tmp_path):
    chosen = {**DEFAULTS, 'speech_cpu_threads': 12, 'speech_cpu_mode': 'compatible', 'ai_cpu_threads': 3}
    assert client.put('/api/settings/model-memory', json=chosen).json()['settings'] == chosen
    legacy = {key: value for key, value in chosen.items() if key not in ('speech_cpu_threads', 'speech_cpu_mode')}
    legacy['idle_minutes'] = 8
    result = client.put('/api/settings/model-memory', json=legacy)
    assert result.status_code == 200
    assert result.json()['settings'] == {**chosen, 'idle_minutes': 8}
    assert memory_settings(Store(tmp_path)) == {**chosen, 'idle_minutes': 8}


@pytest.mark.parametrize('value', [True, False, -1, 65, 12.0, '12', None])
def test_malformed_saved_thread_preferences_do_not_rewrite_metadata(tmp_path, value):
    store = Store(tmp_path)
    saved = {**DEFAULTS, 'speech_mode': 'hot', 'speech_cpu_threads': value, 'ai_cpu_threads': 3}
    store.data[SETTINGS_KEY] = saved.copy()
    assert memory_settings(store) == {**DEFAULTS, 'speech_mode': 'hot', 'ai_cpu_threads': 3}
    assert store.data[SETTINGS_KEY] == saved


def test_failed_cpu_mode_save_restores_confirmed_policy_and_other_choices(client, monkeypatch):
    store = client.app.state.store
    chosen = {**DEFAULTS, 'speech_cpu_mode': 'compatible', 'speech_cpu_threads': 12, 'speech_mode': 'hot', 'ai_cpu_threads': 2}
    assert client.put('/api/settings/model-memory', json=chosen).status_code == 200
    policies = []
    monkeypatch.setattr(client.app.state.engine, 'apply_memory_policy', lambda settings: policies.append(settings.copy()) or True)
    monkeypatch.setattr(store, 'save', lambda: (_ for _ in ()).throw(OSError('Disk is unavailable')))
    result = client.put('/api/settings/model-memory', json={**chosen, 'speech_cpu_mode': 'auto', 'speech_cpu_threads': 4})
    assert result.status_code == 503
    assert memory_settings(store) == chosen
    assert policies == [{**chosen, 'speech_cpu_mode': 'auto', 'speech_cpu_threads': 4}, chosen]


@pytest.mark.parametrize("owner", ["speech", "chat", "training", "processing"])
def test_busy_native_work_rejects_release_and_changes_without_disturbing_ownership(client, owner):
    application = client.app
    if owner == "speech":
        client.portal.call(application.state.engine_access.acquire)
    elif owner == "chat":
        chat_lock(application.state.store).acquire()
    elif owner == "training":
        application.state.store.add("jobs", {"id": "training", "kind": "training", "status": "queued"})
    else:
        application.state.processing_change = True
    try:
        assert client.get("/api/settings/model-memory").json()["busy"] is True
        assert client.post("/api/settings/model-memory/release").status_code == 409
        assert client.put("/api/settings/model-memory", json={**DEFAULTS, "ai_mode": "hot"}).status_code == 409
        assert client.put("/api/settings/model-memory", json=DEFAULTS).status_code == 200  # harmless retry
        assert SETTINGS_KEY not in application.state.store.data
    finally:
        if owner == "speech":
            client.portal.call(application.state.engine_access.release)
        elif owner == "chat":
            chat_lock(application.state.store).release()
        application.state.processing_change = False


def test_save_failure_rolls_back_policies_and_preserves_old_metadata(client, tmp_path, monkeypatch):
    application = client.app
    original = dict(application.state.store.data)
    calls = []
    monkeypatch.setattr(application.state.engine, "apply_memory_policy", lambda value: calls.append(value.copy()) or True)
    monkeypatch.setattr(application.state.store, "save", lambda: (_ for _ in ()).throw(OSError("Fixture disk failure")))
    response = client.put("/api/settings/model-memory", json={**DEFAULTS, "speech_mode": "cold"})
    assert response.status_code == 503
    assert calls == [{**DEFAULTS, "speech_mode": "cold"}, DEFAULTS]
    assert application.state.store.data == original
    assert SETTINGS_KEY not in json.loads((tmp_path / "metadata.json").read_text(encoding="utf-8"))
    assert not application.state.engine_access.locked()
    assert not application.state.processing_change
    assert not chat_lock(application.state.store).locked()


def test_release_keeps_saved_choices_and_frees_both_speech_caches(client, monkeypatch):
    application = client.app
    chosen = {**DEFAULTS, "speech_mode": "hot", "ai_mode": "hot"}
    assert client.put("/api/settings/model-memory", json=chosen).status_code == 200
    speech = application.state.engine
    speech.model, speech.loaded_id = object(), "fixture"
    monkeypatch.setattr(alignment, "_pipeline", object())
    monkeypatch.setattr(alignment, "_loaded_path", str(alignment.model_folder(application.state.store)))
    response = client.post("/api/settings/model-memory/release")
    assert response.status_code == 200
    assert response.json()["settings"] == chosen
    assert response.json()["speech"]["loaded"] is False
    assert speech.model is None and speech.loaded_id is None
    assert alignment.recognizer_status(application.state.store)["loaded"] is False
    assert application.state.store.data["jobs"] == []


def test_release_failure_preserves_saved_policy_and_unlocks(client, monkeypatch):
    monkeypatch.setattr(client.app.state.engine, "release_model_memory", lambda: False)
    response = client.post("/api/settings/model-memory/release")
    assert response.status_code == 409
    assert memory_settings(client.app.state.store) == DEFAULTS
    assert not client.app.state.engine_access.locked()
    assert not chat_lock(client.app.state.store).locked()


def test_cache_change_excludes_training_device_changes_and_other_memory_requests(client, monkeypatch):
    entered, finish = threading.Event(), threading.Event()
    original = client.app.state.engine.release_model_memory
    def blocked_release():
        entered.set()
        assert finish.wait(5)
        return original()
    monkeypatch.setattr(client.app.state.engine, "release_model_memory", blocked_release)
    with ThreadPoolExecutor(max_workers=1) as executor:
        changing = executor.submit(client.post, "/api/settings/model-memory/release")
        try:
            assert entered.wait(5)
            assert client.post("/api/training", json={"name": "Must wait"}).status_code == 409
            assert client.put("/api/settings/processing", json={"requested_device": "cpu"}).status_code == 409
            assert client.post("/api/settings/model-memory/release").status_code == 409
            assert client.put("/api/settings/model-memory", json={**DEFAULTS, "ai_mode": "hot"}).status_code == 409
        finally:
            finish.set()
        assert changing.result(timeout=10).status_code == 200


def test_cancelled_request_joins_native_policy_change_and_restores_saved_policy(client, monkeypatch):
    entered, finish = threading.Event(), threading.Event()
    calls = []
    def slow_policy(settings):
        calls.append(settings.copy())
        if len(calls) == 1:
            entered.set()
            assert finish.wait(5)
        return True
    monkeypatch.setattr(client.app.state.engine, "apply_memory_policy", slow_policy)
    async def scenario():
        request = Request({"type": "http", "app": client.app})
        task = asyncio.create_task(set_model_memory(ModelMemorySettings(ai_mode="hot"), request))
        try:
            assert await asyncio.to_thread(entered.wait, 5)
            task.cancel()
            await asyncio.sleep(.02)
            task.cancel()
            await asyncio.sleep(.02)
            assert client.app.state.engine_access.locked()
            assert chat_lock(client.app.state.store).locked()
            assert client.app.state.processing_change
            assert SETTINGS_KEY not in client.app.state.store.data
        finally:
            finish.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert calls == [{**DEFAULTS, "ai_mode": "hot"}, DEFAULTS]
        assert memory_settings(client.app.state.store) == DEFAULTS
        assert not client.app.state.engine_access.locked()
        assert not chat_lock(client.app.state.store).locked()
        assert not client.app.state.processing_change
    client.portal.call(scenario)


def test_alignment_release_is_nonblocking_and_does_not_touch_another_workspace(tmp_path, monkeypatch):
    store, other = Store(tmp_path / "one"), Store(tmp_path / "two")
    model = object()
    monkeypatch.setattr(alignment, "_pipeline", model)
    monkeypatch.setattr(alignment, "_loaded_path", str(alignment.model_folder(store)))
    assert alignment.release_recognizer(other)
    assert alignment._pipeline is model
    alignment._lock.acquire()
    try:
        assert alignment.release_recognizer(store) is False
        assert alignment._pipeline is model
    finally:
        alignment._lock.release()
    assert alignment.release_recognizer(store)
    assert alignment._pipeline is None

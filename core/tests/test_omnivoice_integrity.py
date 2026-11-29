import os

import pytest

from omni_fixtures import install_omni_checkpoint
from mymio_heart.catalog import bundle_ready
from mymio_heart.engine import EngineUnavailable, SpeechEngine
from mymio_heart.storage import Store


def test_atomic_weight_replacement_invalidates_ready_cache_even_with_same_size_and_time(tmp_path):
    store = Store(tmp_path)
    checkpoint = install_omni_checkpoint(store)
    from pathlib import Path
    weights = Path(checkpoint["path"]) / "model.safetensors"
    assert bundle_ready(store, checkpoint)
    previous = weights.stat()
    replacement = weights.with_suffix(".new")
    replacement.write_bytes(b"X" * previous.st_size)
    os.utime(replacement, ns=(previous.st_atime_ns, previous.st_mtime_ns))
    replacement.replace(weights)
    assert not bundle_ready(store, checkpoint)


def test_generation_checks_a_registered_bundle_before_loading_any_model(tmp_path, monkeypatch):
    store = Store(tmp_path)
    checkpoint = install_omni_checkpoint(store)
    reference = tmp_path / "reference.wav"
    reference.write_bytes(b"untouched reference")
    store.add("references", {"id": "reference", "path": str(reference), "transcript": "Exact words."})
    from pathlib import Path
    (Path(checkpoint["path"]) / "audio_tokenizer/model.safetensors").write_bytes(b"corrupt")
    monkeypatch.setattr("mymio_heart.engine.runtime_capabilities", lambda *_: {"engine_available": True})
    engine = SpeechEngine(store)
    try:
        monkeypatch.setattr(engine, "_load", lambda *_: pytest.fail("Corrupt files reached a model loader"))
        with pytest.raises(EngineUnavailable, match="integrity"):
            engine.synthesize("Hello", "reference", "base")
        assert not list((tmp_path / "audio").iterdir())
    finally:
        engine.close()


def test_delivery_preview_explains_a_corrupt_bundle_before_render(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from mymio_heart.app import create_app
    from pathlib import Path
    monkeypatch.setattr("mymio_heart.expressive_speech.speech_generation_capabilities", lambda: {"available": True})
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        checkpoint = install_omni_checkpoint(store)
        reference = tmp_path / "voice.wav"
        reference.write_bytes(b"reference not rendered by this planning-only test")
        store.add("references", {"id": "ref", "path": str(reference), "transcript": "Exact words."})
        store.add("profiles", {"id": "voice", "name": "Voice", "reference_id": "ref", "checkpoint_id": "base", "samples": []})
        payload = {"profile_id": "voice", "text": "Hello!", "mode": "natural"}
        assert client.post("/api/speech-expression/plan", json=payload).json()["readiness"]["renderable"]
        (Path(checkpoint["path"]) / "model.safetensors").write_bytes(b"different content")
        readiness = client.post("/api/speech-expression/plan", json=payload).json()["readiness"]
        assert not readiness["renderable"]
        assert any("integrity" in reason for reason in readiness["reasons"])
        assert not list((tmp_path / "audio").iterdir())

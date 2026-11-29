"""Hot OmniVoice caches follow main weights, codec, tokenizer, device and revision."""
import os
from pathlib import Path
from types import SimpleNamespace
import pytest
from mymio_heart import engine as engine_module, omnivoice_runtime
from mymio_heart.engine import SpeechEngine
from mymio_heart.storage import Store
from omni_test_helpers import bundle


@pytest.fixture
def loader(tmp_path, monkeypatch):
    checkpoint = bundle(tmp_path / "model")
    engine = SpeechEngine(Store(tmp_path / "store"))
    calls, releases, failure = [], [], [None]
    capabilities = {"engine_available": True, "device": "cpu"}
    monkeypatch.setattr(engine_module, "runtime_capabilities", lambda *_: capabilities)
    monkeypatch.setattr(engine, "_collect_native_memory", lambda device: releases.append(device))
    def load(checkpoint, device, store):
        assert engine.model is None
        calls.append({"device": device, "checkpoint": dict(checkpoint)})
        if failure[0]:
            raise failure[0]
        return SimpleNamespace(device=device)
    monkeypatch.setattr(omnivoice_runtime, "load_model", load)
    yield SimpleNamespace(engine=engine, checkpoint=checkpoint, calls=calls, releases=releases,
                          capabilities=capabilities, failure=failure, folder=tmp_path)
    engine.close()


def test_unchanged_hot_checkpoint_keeps_the_same_native_model(loader):
    first = loader.engine._load(loader.checkpoint)
    assert loader.engine._load(dict(loader.checkpoint)) is first
    assert len(loader.calls) == 1 and not loader.releases


@pytest.mark.parametrize("name", ["model.safetensors", "config.json", "tokenizer.json", "audio_tokenizer/model.safetensors", "audio_tokenizer/config.json"])
def test_changed_model_or_codec_or_tokenizer_reloads(loader, name):
    first = loader.engine._load(loader.checkpoint)
    (Path(loader.checkpoint['path']) / name).write_bytes(b"new compatible fixture bytes; never loaded")
    assert loader.engine._load(loader.checkpoint) is not first
    assert len(loader.calls) == 2 and loader.releases == ['cpu']


def test_same_size_change_is_detected_by_timestamp(loader):
    first = loader.engine._load(loader.checkpoint)
    path = Path(loader.checkpoint['path']) / 'model.safetensors'
    state = path.stat()
    path.write_bytes(b'changed')
    assert path.stat().st_size == state.st_size
    os.utime(path, ns=(state.st_atime_ns, state.st_mtime_ns + 1_000_000))
    assert loader.engine._load(loader.checkpoint) is not first


def test_revision_change_reloads(loader):
    first = loader.engine._load(loader.checkpoint)
    loader.checkpoint['revision'] = 'b' * 40
    assert loader.engine._load(loader.checkpoint) is not first


def test_release_clears_source_identity(loader):
    loader.engine._load(loader.checkpoint)
    assert loader.engine.release_model_memory()
    assert loader.engine._loaded_source is None and loader.engine.loaded_id is None
    loader.engine._load(loader.checkpoint)
    assert len(loader.calls) == 2


def test_failed_replacement_cannot_retain_stale_model(loader):
    loader.engine._load(loader.checkpoint)
    loader.checkpoint['revision'] = 'b' * 40
    loader.failure[0] = RuntimeError('Fixture construction failed')
    with pytest.raises(RuntimeError, match='Fixture construction failed'):
        loader.engine._load(loader.checkpoint)
    assert loader.engine.model is None and loader.engine._loaded_source is None
    loader.failure[0] = None
    loader.engine._load(loader.checkpoint)
    assert len(loader.calls) == 3


def test_device_change_reloads(loader):
    first = loader.engine._load(loader.checkpoint)
    loader.capabilities['device'] = 'cuda'
    assert loader.engine._load(loader.checkpoint) is not first
    assert loader.calls[-1]['device'] == 'cuda'


def test_missing_codec_is_rejected_before_model_construction(loader):
    (Path(loader.checkpoint['path']) / 'audio_tokenizer/model.safetensors').unlink()
    with pytest.raises(ValueError, match='weights'):
        loader.engine._load(loader.checkpoint)
    assert not loader.calls

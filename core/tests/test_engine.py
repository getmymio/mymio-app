import struct
import wave

import pytest

from mymio_heart.engine import SpeechEngine
from mymio_heart.storage import Store
from omni_test_helpers import bridge


def test_float_engine_output_becomes_mono_clipped_pcm(tmp_path, monkeypatch):
    bridge(monkeypatch)
    engine = SpeechEngine(Store(tmp_path))
    monkeypatch.setattr(engine, "validate", lambda *_: ({}, {"path": "recording.wav", "transcript": "Original words"}))

    class Model:
        def generate(self, **kwargs):
            assert kwargs["text"] == "Hello"
            assert kwargs["speed"] == 0.8
            assert kwargs["ref_text"] == "Original words"
            return [-2.0, -1.0, 0.0, 1.0, 2.0], 24000, None

    monkeypatch.setattr(engine, "_load", lambda _: Model())
    result = engine.synthesize("Hello", "reference", "checkpoint", 0.8)
    with wave.open(str(engine.store.file("audio", result["id"], "wav")), "rb") as source:
        assert source.getnchannels() == 1
        assert source.getsampwidth() == 2
        assert source.getframerate() == 24000
        assert struct.unpack("<5h", source.readframes(5)) == (-32768, -32767, 0, 32767, 32767)
    assert result["duration"] == 5 / 24000


def test_empty_engine_output_is_a_failure(tmp_path, monkeypatch):
    bridge(monkeypatch)
    engine = SpeechEngine(Store(tmp_path))
    monkeypatch.setattr(engine, "validate", lambda *_: ({}, {"path": "recording.wav", "transcript": "Original words"}))

    class Model:
        def generate(self, **kwargs):
            return [], 24000, None

    monkeypatch.setattr(engine, "_load", lambda _: Model())
    with pytest.raises(RuntimeError, match="empty"):
        engine.synthesize("Hello", "reference", "checkpoint")
    assert list((tmp_path / "audio").iterdir()) == []

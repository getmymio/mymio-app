"""Clip Farm uses audio evidence independently of the transcript and visual cues."""
import json
from pathlib import Path
import subprocess
from threading import Event
from types import SimpleNamespace

import numpy as np
import pytest

from mymio_heart import studio_clip_brain as brain, studio_highlights as scan
from mymio_heart.voice_import_source import ffmpeg_tool


def clips(events, categories, **changes):
    options = dict(categories=categories, triggers=[], min_seconds=6, max_seconds=12,
                   threshold=65, limit=10, language="pl", use_ai=False,
                   stop=Event(), report=lambda *_: None)
    return brain.discover(None, [], events, 700, **{**options, **changes})["clips"]


def test_happiness_can_select_a_clip_without_words_but_loudness_alone_cannot():
    quiet = [{"time": 60, "evidence": ["Sound level jump", "Cheering"]}]
    assert clips(quiet, ["happiness"], threshold=0) == []
    marker = dict(label="Happy voice", start=481.5, end=484.5, strength=.91)
    events = [{"time": 483, "evidence": ["Happy voice"], "voice_emotions": [marker]}]
    [pick] = clips(events, ["happiness"])
    assert pick["category"] == "happiness"
    assert pick["start"] <= 483 < pick["end"]
    assert pick["peak"] == 483 and pick["voice_emotions"] == [marker]
    assert not clips(events, ["excitement"])


def test_event_strength_ranks_excited_voices_and_respects_threshold():
    events = [{"time": t, "evidence": ["Excited voice"], "voice_emotions": [
        dict(label="Excited voice", start=t-1, end=t+1, strength=s)]} for t, s in [(10, .6), (60, .95)]]
    best, weaker = clips(events, ["excitement"])
    assert best["peak"] == 60 and best["score"] > weaker["score"]
    assert clips(events, ["excitement"], threshold=best["score"]) == [best]


def test_classifier_windows_preserve_audio_time_and_skip_silence_and_non_speech():
    from mymio_heart.studio_voice_emotions import estimate

    # Stand in only for the optional ONNX weights. No positive inference
    # should escape from global silence or non-speech music in the first 6s.
    class PositiveModel:
        def run(self, outputs, inputs):
            assert outputs == ["arousal", "valence"]
            block = inputs["audio"]
            assert block.dtype == np.float32 and block.shape[0] == 1
            assert block.shape[1] <= 48000 and np.abs(block).max() == pytest.approx(1)
            return [np.array([.81]), np.array([.66])]

    audio = np.zeros(16000 * 12, dtype=np.float32)
    audio[:48000] = .2
    audio[6 * 16000:9 * 16000] = -.35
    assert not estimate(audio, [], PositiveModel())
    assert not estimate(audio, [(3, 6)], PositiveModel())
    found = estimate(audio, [(6, 9)], PositiveModel())
    assert {row["label"] for row in found} == {"Happy voice", "Excited voice"}
    assert len(found) == 2  # overlapping windows do not count the same moment twice
    assert all(6 <= row["start"] < row["end"] <= 9 and .5 < row["strength"] <= 1 for row in found)


def test_neutral_and_ambiguous_tone_do_not_trigger_emotion_categories():
    from mymio_heart.studio_voice_emotions import vocal_cues
    assert not vocal_cues(.05, -.1, 12)
    assert not vocal_cues(.74, -.6, 0)  # high energy without a clear change in delivery
    assert "Angry voice" in vocal_cues(.81, -.63, 8)
    assert "Sad voice" in vocal_cues(-.48, -.52, -2)
    assert "Excited voice" not in vocal_cues(.29, .67, 12)
    with pytest.raises(ValueError):
        vocal_cues(float("nan"), .8, 10)


def test_emotion_install_invalidates_cache_and_failed_detection_does_not_hide_other_signals(tmp_path, monkeypatch):
    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        pytest.skip("FFmpeg is unavailable.")
    source = tmp_path / "source.media"
    subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=blue:d=7:s=96x54:r=5",
                    "-f", "lavfi", "-i", "sine=d=7", "-c:v", "libx264", "-threads", "1",
                    "-c:a", "aac", "-f", "mp4", source], check=True)
    store = SimpleNamespace(root=tmp_path)
    ready = {"yamnet", "silero-vad"}
    monkeypatch.setattr(scan, "runtime_installed", lambda *_: True)
    monkeypatch.setattr(scan, "runtime_python", lambda *_: "fixture")
    monkeypatch.setattr(scan, "model_ready", lambda root, name, **_: name in ready)
    original = scan.run_process
    fail = True

    def workers(command, **kwargs):
        if command[0] != "fixture":
            return original(command, **kwargs)
        if command[3] == "mymio_heart.studio_sound_worker":
            rows = [dict(kind="laughter", start=.9, end=1.4)]
        else:
            if fail:
                raise TimeoutError("Local model timed out")
            rows = [dict(label="Excited voice", start=.5, end=2.5, strength=.94)]
        Path(command[-1]).write_text(json.dumps(rows), encoding="utf-8")

    monkeypatch.setattr(scan, "run_process", workers)

    def detect(enabled=True):
        return scan.scan(store, tmp_path, {"has_audio": True}, 2.1, 6.1, enabled,
                         Event(), lambda *_: None, full=True)

    unavailable = detect()
    assert "voice" in unavailable["notice"].lower()
    assert clips(unavailable["moments"], ["laughter"])
    ready.add("distilhubert-ser")
    failed = detect()
    assert "retry" in failed["notice"].lower() and clips(failed["moments"], ["laughter"])
    fail = False
    result = detect()
    [clip] = clips(result["moments"], ["excitement"])
    assert clip["peak"] == 3.6
    assert clip["voice_emotions"] == [dict(label="Excited voice", start=2.6, end=4.6, strength=.94)]
    assert not result["notice"]
    assert not clips(detect(False)["moments"], ["excitement", "laughter"])

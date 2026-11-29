"""Optional real Torch CPU checks for the preparation path used before CUDA training."""
import array
import math
from pathlib import Path
import wave

import pytest

from mymio_heart.train_worker import prepare_audio


def stereo_recording(path: Path, opposite=False):
    samples = array.array("h")
    for index in range(48000):
        value = round(math.sin(2 * math.pi * 440 * index / 48000) * 3000)
        samples.extend((value, -value if opposite else value * 2))
    with wave.open(str(path), "wb") as output:
        output.setparams((2, 2, 48000, 0, "NONE", "not compressed"))
        output.writeframes(samples.tobytes())


def test_real_stereo_resampling_prepares_mono_24khz_without_changing_label(tmp_path):
    torch = pytest.importorskip("torch")
    torchaudio = pytest.importorskip("torchaudio")
    source = tmp_path / "source.wav"
    stereo_recording(source)
    original = source.read_bytes()
    reports = []
    rows = prepare_audio([{"path": str(source), "transcript": "My exact words.", "duration": 999}], tmp_path / "prepared", torch, torchaudio, emit=lambda *args, **kwargs: reports.append((args, kwargs)))
    assert rows[0]["transcript"] == "My exact words."
    assert rows[0]["duration"] == 1
    assert source.read_bytes() == original
    with wave.open(rows[0]["path"], "rb") as prepared:
        assert prepared.getframerate() == 24000
        assert prepared.getnchannels() == 1
        assert prepared.getsampwidth() == 2
        assert prepared.getnframes() == 24000
    assert reports[-1][1]["prepared_samples"] == 1


def test_real_opposite_phase_uses_same_audible_channel_at_preflight_and_training(tmp_path):
    torch = pytest.importorskip("torch")
    torchaudio = pytest.importorskip("torchaudio")
    source = tmp_path / "source.wav"
    stereo_recording(source, opposite=True)
    from mymio_heart.training_checks import dataset_readiness
    from mymio_heart.training_data import training_mono
    inputs = [{'id':str(i), 'path':str(source), 'transcript':f'Exact words {i}'} for i in range(3)]
    readiness = dataset_readiness(inputs)
    assert readiness['ready'] and any(issue['code'] == 'recovered_channel' for issue in readiness['issues'])
    samples = prepare_audio(inputs[:1], tmp_path / 'prepared', torch, torchaudio)
    mono, rate, _ = training_mono(samples[0]['path'])
    assert rate == 24000 and max(abs(mono)) > .05
    assert samples[0]['channel_selection']['method'] == 'single-channel'

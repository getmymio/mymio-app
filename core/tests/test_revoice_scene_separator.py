from io import BytesIO
from threading import Event
import hashlib

import numpy as np
import pytest
import soundfile as sf

from mymio_heart import revoice_scene_separator as separator
from mymio_heart.revoice_scene_worker import _process, _separate_windows


def test_download_rejects_size_and_hash_mismatches_without_discarding_old_weight(tmp_path, monkeypatch):
    target = tmp_path / 'model.safetensors'
    target.write_bytes(b'old')
    source = b'verified'
    fingerprint = hashlib.sha256(source).hexdigest()
    monkeypatch.setattr(separator, 'urlopen', lambda *_args, **_kwargs: BytesIO(source + b'invalid'))
    with pytest.raises(ValueError, match='file size'):
        separator._download('https://example.invalid/model', target, len(source), fingerprint, lambda *_: None, Event())
    assert target.read_bytes() == b'old'
    assert not list(tmp_path.glob('*.part'))

    monkeypatch.setattr(separator, 'urlopen', lambda *_args, **_kwargs: BytesIO(b'x' * len(source)))
    with pytest.raises(ValueError, match='verification'):
        separator._download('https://example.invalid/model', target, len(source), fingerprint, lambda *_: None, Event())
    assert target.read_bytes() == b'old'
    assert not list(tmp_path.glob('*.part'))

    monkeypatch.setattr(separator, 'urlopen', lambda *_args, **_kwargs: BytesIO(source))
    separator._download('https://example.invalid/model', target, len(source), fingerprint, lambda *_: None, Event())
    assert target.read_bytes() == source


def test_speaker_windows_preserve_length_and_match_swapped_speaker_order():
    positions = np.arange(49, dtype=np.float32)
    expected = np.stack((np.sin(positions * .37), np.cos(positions * .63)))
    calls = []

    def predict(window):
        start = int(window[0])
        calls.append(start)
        stems = expected[:, None, start:start + len(window)].copy()
        return stems[::-1] if len(calls) % 2 == 0 else stems

    read = lambda start, end: positions[start:end]
    windows = _separate_windows(read, predict, len(positions), 2, 1, 20, 6, track_speakers=True)
    actual = np.concatenate(list(windows), axis=-1)[:, 0]
    assert calls == [0, 14, 28, 42]
    np.testing.assert_allclose(actual, expected, atol=1e-7, rtol=0)


def test_scene_streams_stereo_stems_with_exact_length_and_shared_gain(tmp_path):
    torch = pytest.importorskip('torch')
    frames = 48_000 * 9 + 17
    position = np.arange(frames) / 48_000
    audio = np.stack((.5 * np.sin(2 * np.pi * 213 * position), .46 * np.cos(2 * np.pi * 359 * position)), axis=1)
    source = tmp_path / 'selection.wav'
    sf.write(source, audio, 48_000, subtype='FLOAT')

    def separate(mono):
        return torch.stack((mono * 4, mono * 2, -mono), dim=1)

    _process(separate, 'scene', source, tmp_path)
    tracks = [sf.read(tmp_path / f'native-scene-{index}.wav')[0] for index in (1, 2, 3)]
    assert all(track.shape == audio.shape for track in tracks)
    assert np.max(np.abs(tracks[0])) <= 1
    assert np.max(np.abs(tracks[0] - tracks[1] * 2)) < .0001
    assert np.max(np.abs(tracks[0] + tracks[2] * 4)) < .0002
    np.testing.assert_allclose(tracks[0][48_000:-48_000], audio[48_000:-48_000] * 2, atol=.012)
    assert not list(tmp_path.glob('aligned-*'))


def test_status_requires_intact_assets_and_runtime(tmp_path, monkeypatch):
    content = b'asset'
    fingerprint = hashlib.sha256(content).hexdigest()
    monkeypatch.setattr(separator, '_assets', lambda mode: [('config.json', 'https://example.invalid', 5, fingerprint)])
    monkeypatch.setattr(separator, '_runtime_ready', lambda mode: mode == 'scene')
    path = separator._folder(tmp_path, 'scene') / 'config.json'
    path.parent.mkdir(parents=True)
    assert not separator.status(tmp_path)['scene']['ready']
    path.write_bytes(content)
    assert not separator.status(tmp_path)['scene']['ready']
    separator.atomic_json(path.parent / 'installed.json', separator._receipt(separator._assets('scene')))
    assert separator.status(tmp_path)['scene']['ready']
    path.write_bytes(b'ALter')
    assert not separator.status(tmp_path)['scene']['ready']
    assert not separator.status(tmp_path)['speakers']['installable']

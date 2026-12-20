from hashlib import sha256
from io import BytesIO
from threading import Event
from types import ModuleType
import sys

import numpy as np
import pytest
import soundfile as sf

from mymio_heart import revoice_music_separator as separator
from mymio_heart.voice_import_source import ImportCancelled


def test_installation_verifies_all_required_assets_and_shares_music_weights(tmp_path, monkeypatch):
    runtime = separator.Asset('separation-runtime.zip', 'https://files.example/runtime', 1, sha256(b'r').hexdigest())
    music = separator.Asset('music.th', 'https://files.example/music', 1, sha256(b'm').hexdigest())
    drums = separator.Asset('drums.th', 'https://files.example/drums', 1, sha256(b'd').hexdigest())
    pending = []
    progress = []

    def fetch(request, **_options):
        pending.append(request.full_url)
        return BytesIO({runtime.url: b'r', music.url: b'm', drums.url: b'd'}[request.full_url])

    monkeypatch.setattr(separator, 'MODE_FILES', {'music': (runtime, music), 'drums': (runtime, music, drums)})
    monkeypatch.setattr(separator, 'urlopen', fetch)
    monkeypatch.setattr(separator, '_runtime_available', lambda: True)
    report = lambda phase, percent, detail: progress.append((phase, percent, detail))
    assert not separator.status(tmp_path)['music']['ready']
    separator.install(tmp_path, 'music', report, Event())
    assert separator.status(tmp_path)['music']['ready']
    assert not separator.status(tmp_path)['drums']['ready']
    separator.install(tmp_path, 'drums', report, Event())
    assert pending == [runtime.url, music.url, drums.url]
    assert separator.status(tmp_path)['drums']['ready']
    assert progress[-1][:2] == ('install', 100)
    (separator._folder(tmp_path) / drums.name).write_bytes(b'x')
    assert separator.status(tmp_path)['music']['ready']
    assert not separator.status(tmp_path)['drums']['ready']


def test_interrupted_or_corrupt_install_never_publishes_a_model(tmp_path, monkeypatch):
    asset = separator.Asset('model.th', 'https://files.example/model', 1, sha256(b'm').hexdigest())
    monkeypatch.setattr(separator, 'MODE_FILES', {'music': (asset,), 'drums': (asset,)})
    monkeypatch.setattr(separator, '_runtime_available', lambda: True)
    monkeypatch.setattr(separator, 'urlopen', lambda *_args, **_kw: BytesIO(b'x'))
    stop = Event()
    report = lambda *_args: None
    with pytest.raises(ValueError, match='did not pass verification'):
        separator.install(tmp_path, 'music', report, stop)
    assert list(separator._folder(tmp_path).iterdir()) == []
    stop.set()
    with pytest.raises(ImportCancelled):
        separator.install(tmp_path, 'music', report, stop)
    assert not separator.status(tmp_path)['music']['ready']


def test_long_odd_length_stereo_stems_are_aligned_across_overlap(tmp_path, monkeypatch):
    pytest.importorskip('torch')
    from mymio_heart import revoice_music_worker as worker

    fake_apply = ModuleType('demucs_infer.apply')
    fake_apply.apply_model = lambda *_args: None
    fake_states = ModuleType('demucs_infer.states')

    class Model:
        audio_channels = 2
        sources = ['bass', 'vocals', 'drums', 'other']

    fake_states.load_model = lambda _checkpoint: Model()
    monkeypatch.setitem(sys.modules, 'demucs_infer.apply', fake_apply)
    monkeypatch.setitem(sys.modules, 'demucs_infer.states', fake_states)

    def predict(audio, _rate, _model, _apply, indices):
        return np.stack([audio * (index + 1) for index in indices])

    monkeypatch.setattr(worker, '_predict', predict)
    assert worker.DRUM_KIT == {'kick': 'bombo', 'snare': 'redoblante', 'cymbals': 'platillos', 'toms': 'toms'}
    rate = 8000
    times = np.arange(rate * 53 + 13, dtype=np.float32) / rate
    source = np.stack((np.sin(123 * times), np.cos(75 * times)), axis=1) * .1
    path = tmp_path / 'source.wav'
    sf.write(path, source, rate, subtype='FLOAT')
    worker._run_pass(path, tmp_path, tmp_path / 'model.th', worker.MUSIC, 'Test', 0, 99)
    drums, result_rate = sf.read(tmp_path / 'drums.wav', dtype='float32')
    assert result_rate == rate
    assert len(drums) == len(source)
    np.testing.assert_allclose(drums, source * 3, atol=1e-6)

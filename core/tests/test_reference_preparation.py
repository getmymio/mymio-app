"""Intake-only correction is cached, reversible and absent from playback."""
from pathlib import Path
import threading
import wave

import numpy as np
import pytest
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.reference_preparation import prepare_reference_clip
from mymio_heart.speech_levels import balance_speech, _true_peak
from mymio_heart.storage import Store


def clip(path):
    rate = 24000
    t = np.arange(rate) / rate
    tone = np.sin(2 * np.pi * 180 * t)
    data = np.concatenate([tone * .2, np.zeros(7200), tone * .02, np.zeros(7200), tone * .025])
    from mymio_heart.engine import write_pcm, pcm_bytes
    write_pcm(path, pcm_bytes(data), rate)
    return path.read_bytes()


@pytest.fixture
def dsp(monkeypatch):
    calls = []
    def normalize(samples, rate, **kwargs):
        calls.append(1)
        return balance_speech(samples, rate)
    monkeypatch.setattr('mymio_heart.speech_normalization.normalize_speech', normalize)
    return calls


def test_preparation_keeps_original_and_caches_verified_peak_safe_derived_clip(tmp_path, dsp):
    source = tmp_path / 'source.wav'
    original = clip(source)
    store = Store(tmp_path / 'workspace')
    result = prepare_reference_clip(store, source)
    assert result['normalization']['changed']
    assert result['normalization']['stage'] == 'clip-ingestion'
    assert Path(result['path']) != source
    assert source.read_bytes() == original
    import soundfile as sf
    audio, rate = sf.read(result['path'], dtype='float32')
    assert _true_peak(audio, rate) <= 10 ** (-1.5 / 20)
    assert len(audio) == 86400
    assert prepare_reference_clip(store, source) == result
    assert len(dsp) == 1
    # A broken cache is rebuilt from the original, not reused or layered.
    Path(result['path']).write_bytes(b'truncated')
    rebuilt = prepare_reference_clip(store, source)
    assert rebuilt == result and len(dsp) == 2
    assert source.read_bytes() == original


def test_upload_returns_prepared_audio_and_original_with_no_private_paths(tmp_path, dsp):
    original = clip(tmp_path / 'input.wav')
    with TestClient(create_app(tmp_path / 'store')) as session:
        result = session.post('/api/references', files={'file': ('voice.wav', original, 'audio/wav')},
            data={'name': 'My voice', 'transcript': 'Cześć. To jest mój głos.', 'request_id': 'a' * 32})
        assert result.status_code == 201
        reference = result.json()
        assert reference['normalization']['changed']
        assert 'path' not in reference and 'original_path' not in reference
        assert session.get(reference['original_audio_url']).content == original
        assert session.get(reference['url']).content != original
        repeated = session.post('/api/references', files={'file': ('voice.wav', original, 'audio/wav')},
            data={'name': 'My voice', 'transcript': 'Cześć. To jest mój głos.', 'request_id': 'a' * 32})
        assert repeated.status_code == 201 and repeated.json() == reference
        # Browsing and playing the saved files never invokes DSP again.
        assert session.get('/api/references').json()[0] == reference
        assert session.get(reference['url']).status_code == 200
        assert len(dsp) == 1


def test_cancelled_preparation_never_touches_the_original(tmp_path):
    from mymio_heart.speech_normalization import NormalizationCancelled
    source = tmp_path / 'input.wav'
    original = clip(source)
    cancel = threading.Event()
    cancel.set()
    with pytest.raises(NormalizationCancelled):
        prepare_reference_clip(Store(tmp_path / 'store'), source, cancelled=cancel)
    assert source.read_bytes() == original
    assert not (tmp_path / 'store' / 'reference-preparation').exists()


def test_unchanged_clip_retains_original_encoding_and_intake_failure_saves_no_reference(tmp_path, monkeypatch):
    from test_api import wav_bytes
    original = wav_bytes()
    with TestClient(create_app(tmp_path / 'store')) as session:
        first = session.post('/api/references', files={'file': ('voice.wav', original, 'audio/wav')})
        assert first.status_code == 201
        assert first.json()['normalization']['changed'] is False
        assert session.get(first.json()['url']).content == original
        def broken(*args, **kwargs):
            raise ValueError('The clip could not be prepared.')
        monkeypatch.setattr('mymio_heart.reference_preparation.prepare_reference_clip', broken)
        second = session.post('/api/references', files={'file': ('voice.wav', original, 'audio/wav')})
        assert second.status_code == 400
        assert len(session.get('/api/references').json()) == 1
        assert session.get(first.json()['original_audio_url']).content == original


def test_intake_loudness_audition_and_save_use_identical_audio_and_preserve_first_voice(tmp_path, monkeypatch):
    import io
    import soundfile as sf
    from mymio_heart.voice_packages import export_package, import_package, inspect_package
    rate = 24000
    tone = np.sin(2 * np.pi * 170 * np.arange(rate) / rate) * .035
    audio = io.BytesIO()
    sf.write(audio, tone, rate, format='WAV', subtype='PCM_16')
    original = audio.getvalue()
    files = {'file': ('quiet.wav', original, 'audio/wav')}
    monkeypatch.setattr('mymio_heart.reference_speaker_check.check_reference_speakers',
                        lambda *args, **kwargs: {'status':'single_speaker'})
    app = create_app(tmp_path/'library')
    with TestClient(app) as session:
        preview = session.post('/api/references/loudness-audition',files=files,headers={'Origin':'http://127.0.0.1:3000'})
        assert preview.status_code == 200 and preview.headers['content-type'] == 'audio/wav'
        assert float(preview.headers['x-mymio-gain-db']) == 6
        assert 'x-mymio-gain-db' in preview.headers['access-control-expose-headers'].lower()
        assert session.get('/api/references').json() == []
        assert not list((tmp_path/'library'/'references').iterdir())
        assert not (tmp_path/'library'/'reference-preparation').exists()
        ordinary = session.post('/api/references',files=files).json()
        assert session.get(ordinary['url']).content == original
        fields = {'name': 'Quiet voice', 'language_id': 'pl', 'transcript': 'Dobry wieczór.',
                  'louder_reference': 'true', 'request_id': 'e' * 32}
        saved = session.post('/api/references',files=files,data=fields)
        assert saved.status_code == 201, saved.text
        ref = saved.json()
        assert ref['normalization']['audition_gain_db'] == 6
        assert ref['normalization']['worker']['execution'] == 'dedicated-local-dsp'
        assert session.get(ref['url']).content == preview.content
        assert session.get(ref['original_audio_url']).content == original
        assert session.post('/api/references',files=files,data=fields).json()['id'] == ref['id']
        assert session.post('/api/references',files=files,data={**fields,'louder_reference':'false'}).status_code == 409
        assert len(session.get('/api/references').json()) == 2
        store = app.state.store
        store.add('profiles',{'id':'new-voice','name':'Quiet voice','reference_id':ref['id'],
                              'checkpoint_id':'omnivoice','speed':1,'samples':[]})
        package = tmp_path/'voice.zip'
        export_package(store,package)
        assert inspect_package(package)['version'] == 3
        target = Store(tmp_path/'imported')
        imported = import_package(target,package)
        imported_ref = target.find('references',imported['reference_ids'][0])
        assert Path(imported_ref['original_path']).read_bytes() == original
        assert Path(imported_ref['path']).read_bytes() == preview.content


@pytest.mark.parametrize('amplitude,transient,reason', [
    (0,0,'no_speech'), (.002,0,'too_faint'), (.25,0,'already_clear'),
    (.035,.94,'no_headroom'), (.035,.50,'available'), (.035,0,'available'),
])
def test_intake_audition_requires_sustained_quiet_audio_and_true_peak_headroom(amplitude,transient,reason):
    rate = 24000
    source = amplitude*np.sin(2*np.pi*160*np.arange(rate*2)/rate)
    source[0] = transient
    ordinary,_ = balance_speech(source,rate)
    candidate,receipt = balance_speech(source,rate,audition_louder=True)
    assert receipt['audition_reason'] == reason
    gain = receipt['audition_gain_db']
    if reason == 'available':
        assert 1 <= gain <= 6
        if transient:
            assert gain < 4
        assert _true_peak(candidate,rate) <= 10**(-3/20)
        np.testing.assert_allclose(candidate,ordinary*10**(gain/20),rtol=.0001)
    else:
        assert gain == 0 and np.array_equal(candidate,ordinary)


def test_generation_never_starts_normalization(tmp_path, monkeypatch):
    from mymio_heart.engine import SpeechEngine
    from omni_test_helpers import bridge
    bridge(monkeypatch)
    engine = SpeechEngine(Store(tmp_path))
    monkeypatch.setattr(engine, 'validate', lambda *args, **kwargs: ({'id': 'omnivoice'},
        {'path': 'already-prepared.wav', 'transcript': 'Cześć!'}))
    class Model:
        def generate(self, **kwargs):
            return [0.25, -0.25], 24000, None
    monkeypatch.setattr(engine, '_load', lambda *args: Model())
    monkeypatch.setattr('mymio_heart.speech_normalization.normalize_speech',
        lambda *args, **kwargs: pytest.fail('Generation must only read an already prepared clip.'))
    result = engine.synthesize('Cześć!', 'voice', 'omnivoice', align_words=False)
    assert result['duration'] == 2 / 24000


def test_opposing_stereo_is_saved_as_usable_mono_even_without_phrase_makeup(tmp_path, dsp):
    import soundfile as sf
    source = tmp_path / 'opposing.wav'
    tone = .15 * np.sin(2 * np.pi * 180 * np.arange(24000) / 24000)
    sf.write(source, np.column_stack((tone, -tone)), 24000, subtype='PCM_16')
    original = source.read_bytes()
    result = prepare_reference_clip(Store(tmp_path / 'store'), source)
    assert result['normalization']['channel_corrected']
    assert result['normalization']['adjusted_phrases'] == 0
    assert result['normalization']['changed']
    audio, rate = sf.read(result['path'])
    assert audio.ndim == 1 and np.max(np.abs(audio)) > .1
    assert rate == 24000 and source.read_bytes() == original


def test_missing_volume_tools_give_repair_action_before_worker_start(tmp_path, monkeypatch):
    from importlib.metadata import PackageNotFoundError
    source = tmp_path / 'source.wav'
    original = clip(source)
    def missing(*args):
        raise PackageNotFoundError('scipy')
    monkeypatch.setattr('mymio_heart.reference_preparation.importlib.metadata.version', missing)
    with pytest.raises(ValueError, match='Setup / repair'):
        prepare_reference_clip(Store(tmp_path / 'store'), source)
    assert source.read_bytes() == original


def test_worker_failure_returns_actionable_error_and_keeps_previous_references(tmp_path, monkeypatch):
    from mymio_heart.speech_normalization import NormalizationUnavailable
    from test_api import wav_bytes
    def unavailable(*args, **kwargs):
        raise NormalizationUnavailable('The local volume worker stopped. Try adding the clip again.')
    with TestClient(create_app(tmp_path / 'store')) as session:
        monkeypatch.setattr('mymio_heart.reference_preparation.prepare_reference_clip', unavailable)
        response = session.post('/api/references', files={'file': ('voice.wav', wav_bytes(), 'audio/wav')})
        assert response.status_code == 503 and 'adding the clip again' in response.json()['detail']
        assert session.get('/api/references').json() == []

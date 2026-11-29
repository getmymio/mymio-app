"""Confidence gates for an actual Live decoder, independent of voice loudness."""
import numpy as np
import pytest
from types import SimpleNamespace

from mymio_heart.engine import pcm_bytes
from mymio_heart.pcm import check_speech_pcm


@pytest.mark.parametrize("signal", [
    np.full(24000, 1e-10, dtype=np.float32),
    np.full(12000, .1),
    np.r_[np.zeros(2400), np.ones(8000) * .1, np.zeros(2400)],
    np.tile([-1.7, 1.7], 12000),
    np.tile([-1., 1.], 12000),
])
def test_degenerate_encoded_output_is_rejected(signal):
    with pytest.raises(ValueError, match='digital silence|constant signal|digital clipping'):
        check_speech_pcm(pcm_bytes(signal), 24000)


def test_quiet_speech_and_isolated_full_scale_samples_remain_playable():
    signal = .00012 * np.sin(np.arange(24000) * .022)
    signal[7000:7003] = 1.
    check_speech_pcm(pcm_bytes(signal), 24000)


def test_render_clock_charges_real_alignment_and_excludes_nested_work(monkeypatch):
    from mymio_heart import alignment, engine

    current = [0.]
    monkeypatch.setattr(engine, 'time', SimpleNamespace(perf_counter=lambda: current[0]))
    store = SimpleNamespace(data={'alignment_enabled': False})

    def align(*_):
        current[0] += .12
        return {'words': []}

    monkeypatch.setattr(alignment, 'align_words', align)

    @engine._measure_phase('load_seconds')
    def load():
        current[0] += .08

    @engine._measure_render
    @engine._measure_phase('preparation_seconds')
    def render():
        load()
        current[0] += .035
        return engine.speech_word_timing(store, None, 'Dzień dobry.', 1., {})

    timings = render()['render_timings']
    assert timings == pytest.approx({'load_seconds': .08, 'preparation_seconds': .035,
        'inference_seconds': 0., 'alignment_seconds': .12, 'total_seconds': .235})

"""Phrase makeup must correct real drops without turning pauses into speech."""
import json

import numpy as np
import pytest
from scipy.signal import resample_poly

from mymio_heart.speech_levels import balance_speech, MAX_MAKEUP_DB, TRUE_PEAK_CEILING_DBFS


RATE = 24000
CEILING = 10 ** (TRUE_PEAK_CEILING_DBFS / 20)


def tone(seconds, amplitude=.2, frequency=220):
    values = np.arange(round(seconds * RATE)) / RATE
    return amplitude * np.sin(2 * np.pi * frequency * values)


def db_rms(values):
    return 20 * np.log10(max(float(np.sqrt(np.mean(values.astype(np.float64) ** 2))), 1e-12))


def phrases(loud=.2, quiet=.035):
    return np.concatenate([tone(.8, loud), np.zeros(int(RATE * .2)), tone(1.2, quiet)])


def test_large_phrase_drop_gets_bounded_makeup_with_natural_contrast():
    source = phrases()
    result, receipt = balance_speech(source, RATE)
    first, last = slice(0, int(.8 * RATE)), slice(RATE, None)
    before = db_rms(source[first]) - db_rms(source[last])
    after = db_rms(result[first]) - db_rms(result[last])
    assert before > 14
    assert 3.5 < after < 5
    assert before - after > 9
    assert receipt['adjusted_phrases'] == 1
    assert 9 < receipt['max_makeup_db'] <= MAX_MAKEUP_DB
    np.testing.assert_array_equal(result[int(.8 * RATE):RATE], 0)


def test_small_phrase_contrast_is_preserved_exactly():
    source = phrases(quiet=.15).astype(np.float32)
    result, receipt = balance_speech(source, RATE)
    np.testing.assert_array_equal(result, source)
    assert receipt['applied'] is False


def test_consistent_whisper_is_not_raised_to_an_absolute_target():
    source = phrases(.002, .0015).astype(np.float32)
    result, receipt = balance_speech(source, RATE)
    np.testing.assert_array_equal(result, source)
    assert not receipt['applied']


def test_makeup_is_capped_for_very_large_drop():
    source = phrases(.5, .015)
    result, receipt = balance_speech(source, RATE)
    assert receipt['max_makeup_db'] == MAX_MAKEUP_DB
    assert db_rms(result[RATE:]) - db_rms(source[RATE:]) <= MAX_MAKEUP_DB + .01


def test_noise_below_gate_and_isolated_consonant_do_not_receive_makeup():
    source = np.concatenate([tone(.8), np.zeros(int(.2 * RATE)),
                             tone(.15, .02), np.zeros(int(.2 * RATE)), tone(.6, .0001)])
    result, receipt = balance_speech(source, RATE)
    np.testing.assert_array_equal(result, source.astype(np.float32))
    assert not receipt['applied']


def test_steady_overrange_tone_is_attenuated_without_flattened_peaks():
    source = tone(1.0, 1.4)
    result, receipt = balance_speech(source, RATE)
    assert np.max(np.abs(resample_poly(result.astype(np.float64), 4, 1))) <= CEILING
    middle = slice(int(.1 * RATE), int(.9 * RATE))
    # A hard clipper would create a varying ratio and extra harmonics.
    active = np.abs(source[middle]) > .01
    ratio = result[middle][active] / source[middle][active]
    assert np.ptp(ratio) < 1e-6
    assert receipt['peak_attenuation_db'] > 4


def test_intersample_overshoot_is_guarded_even_when_sample_peaks_fit():
    source = .95 * np.sin(2 * np.pi * .25 * np.arange(RATE) + np.pi / 4)
    assert np.max(np.abs(source)) < CEILING
    assert np.max(np.abs(resample_poly(source, 4, 1))) > CEILING
    result, receipt = balance_speech(source, RATE)
    assert np.max(np.abs(resample_poly(result.astype(np.float64), 4, 1))) <= CEILING
    assert receipt['true_peak_after_dbfs'] <= TRUE_PEAK_CEILING_DBFS


def test_no_source_mutation_timing_changes_or_unserializable_receipt():
    source = phrases().astype(np.float32)
    original = source.copy()
    result, receipt = balance_speech(source, RATE)
    np.testing.assert_array_equal(source, original)
    assert result.dtype == np.float32 and result.shape == source.shape
    assert not np.shares_memory(result, source)
    json.dumps(receipt, allow_nan=False)


@pytest.mark.parametrize('bad', [np.nan, np.inf, -np.inf])
def test_invalid_sample_is_rejected(bad):
    with pytest.raises(RuntimeError, match='invalid audio'):
        balance_speech(np.array([0, bad, .1]), RATE)


@pytest.mark.parametrize('bad', [np.ones((2, 2)), np.array([1j]), np.array(['.1'])])
def test_nonmono_or_nonreal_waveform_is_rejected(bad):
    with pytest.raises(RuntimeError, match='invalid mono'):
        balance_speech(bad, RATE)


@pytest.mark.parametrize('rate', [0, -1, 7999, 192001, 24000.1, np.nan, True])
def test_invalid_rate_is_rejected(rate):
    with pytest.raises(RuntimeError, match='sample rate'):
        balance_speech(np.zeros(10), rate)


def test_empty_silence_short_clips_and_extreme_finite_values_remain_safe():
    for source in [np.zeros(0), np.zeros(RATE), np.array([.1]), np.array([-1e308, 0., 1e308])]:
        result, receipt = balance_speech(source, RATE)
        assert result.shape == source.shape
        assert np.isfinite(result).all()
        assert np.max(np.abs(result), initial=0) <= CEILING
        json.dumps(receipt, allow_nan=False)


def test_reference_anchor_is_opt_in_and_supports_completed_spans():
    quiet = tone(.8, .02)
    unchanged, own = balance_speech(quiet, RATE)
    adjusted, receipt = balance_speech(quiet, RATE, reference_level_dbfs=-17)
    np.testing.assert_array_equal(unchanged, quiet.astype(np.float32))
    assert not own['applied'] and receipt['adjusted_phrases'] == 1
    assert db_rms(adjusted) > db_rms(quiet) + 10
    assert receipt['anchor_dbfs'] == -17


@pytest.mark.parametrize('anchor', [np.nan, np.inf, -121, 7, True])
def test_bad_reference_anchor_is_rejected(anchor):
    with pytest.raises(RuntimeError, match='reference'):
        balance_speech(tone(.8), RATE, reference_level_dbfs=anchor)

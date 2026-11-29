"""Timing cleanup must preserve complete speech, not merely shorten audio."""
import time
import numpy as np
import pytest

from mymio_heart.speech_flow import pause_needed, prepare_span


RATE = 24000


def silence(seconds, rate=RATE):
    return bytes(round(seconds * rate) * 2)


def voice(seconds=.5, rate=RATE):
    t = np.arange(round(seconds * rate)) / rate
    signal = 5000 * np.sin(2 * np.pi * 170 * t) + 1400 * np.sin(2 * np.pi * 340 * t)
    return signal.astype('<i2').tobytes()


def noise(seconds=.16, level=30, seed=1):
    return np.random.default_rng(seed).normal(0, level, round(seconds * RATE)).astype('<i2').tobytes()


def test_verified_native_pads_removed_only_at_internal_edges():
    body = voice()
    original = silence(.1) + body + silence(.1)
    result, info = prepare_span(original, RATE, left_internal=True, right_internal=False,
                                protect_nonverbal=True)
    assert result == body + silence(.1)
    assert info['left_removed_ms'] == 100 and info['right_removed_ms'] == 0
    assert info['reasons'] == ['verified_native_pad']


def test_declared_pad_is_not_removed_when_it_contains_even_one_real_sample():
    prefix = np.zeros(round(.1 * RATE), dtype='<i2')
    prefix[10] = 1
    original = prefix.tobytes() + voice()
    result, info = prepare_span(original, RATE, left_internal=True, protect_nonverbal=True)
    assert result == original and info['removed_ms'] == 0


@pytest.mark.parametrize('custom_pad', [.04, .1, .3])
def test_outer_custom_pads_remain_and_voice_samples_are_unchanged(custom_pad):
    body = voice()
    original = silence(custom_pad) + silence(.3) + body + silence(.3) + silence(custom_pad)
    result, info = prepare_span(original, RATE, pad_seconds=custom_pad)
    expected = silence(custom_pad) + silence(.08) + body + silence(.08) + silence(custom_pad)
    assert result == expected
    assert info['left_reason'] == info['right_reason'] == 'quiet_edge'
    assert info['removed_ms'] == 440


def test_isolated_low_unvoiced_breath_removed_with_a_speech_guard():
    body = voice()
    original = silence(.1) + noise() + silence(.15) + body + silence(.1)
    result, info = prepare_span(original, RATE)
    assert result == silence(.1) + silence(.08) + body + silence(.1)
    assert info['left_reason'] == 'detached_unvoiced_edge'
    assert info['left_removed_ms'] == 230


def test_mirrored_detached_breath_after_word_keeps_word_release():
    body = voice()
    original = silence(.1) + body + silence(.15) + noise(seed=3) + silence(.1)
    result, info = prepare_span(original, RATE)
    assert result == silence(.1) + body + silence(.08) + silence(.1)
    assert info['right_reason'] == 'detached_unvoiced_edge'


def test_contiguous_quiet_fricative_onset_is_kept_bit_exact():
    # A low /s/, /sz/ or /ch/ must not be mistaken for a breath just because
    # the following vowel is much louder and more periodic.
    fricative = noise(.22, 80)
    body = fricative + voice()
    original = silence(.1) + body + silence(.1)
    result, info = prepare_span(original, RATE)
    assert result == original and info['removed_ms'] == 0


def test_plosive_closure_shorter_than_detachment_guard_preserves_fricative():
    original = silence(.1) + noise(.2) + silence(.06) + voice() + silence(.1)
    result, _ = prepare_span(original, RATE)
    assert result == original


def test_low_energy_internal_trough_and_consonants_are_never_edited():
    body = voice(.4) + noise(.08, 3) + voice(.4)
    original = silence(.1) + body + silence(.1)
    result, _ = prepare_span(original, RATE)
    assert result == original


def test_uninterrupted_outer_passage_needs_no_pitch_scan_or_pcm_copy(monkeypatch):
    from mymio_heart import speech_flow
    monkeypatch.setattr(speech_flow, '_periodicity', lambda *args: pytest.fail('No possible trim on this edge'))
    original = silence(.1) + voice(4) + silence(.1)
    result, info = prepare_span(original, RATE)
    assert result is original and info['removed_ms'] == 0


def test_whisper_noise_and_silence_remain_unchanged_without_voiced_anchor():
    for body in (noise(.9, 35), silence(.9), noise(.9, 1)):
        original = silence(.1) + silence(.25) + body + silence(.25) + silence(.1)
        result, info = prepare_span(original, RATE)
        assert result == original and info['removed_ms'] == 0


def test_native_reaction_protection_keeps_breathy_laugh_release():
    body = voice() + silence(.15) + noise()
    original = silence(.1) + body + silence(.1)
    result, info = prepare_span(original, RATE, protect_nonverbal=True)
    assert result == original and info['nonverbal_protected']


def test_short_tiny_and_invalid_inputs_use_lossless_fallback():
    for original, rate in ((b'\x01\x00', RATE), (b'odd', RATE), (voice(.1), RATE), (voice(), 0)):
        result, info = prepare_span(original, rate)
        assert result == original
        assert info['removed_ms'] == 0


def test_one_pause_counts_both_retained_native_quiet_edges():
    previous = voice() + silence(.04)
    following = silence(.03) + voice()
    assert abs(pause_needed(previous, following, RATE, 120) - round(.05 * RATE)) <= 1
    assert pause_needed(previous, following, RATE, 20) == 0
    assert pause_needed(previous, b'', RATE, 120) == round(.08 * RATE)


def test_breath_and_fricative_are_not_counted_as_existing_pause():
    previous = voice() + noise(.1, 80)
    following = noise(.1, 80, seed=2) + voice()
    assert pause_needed(previous, following, RATE, 100) >= round(.099 * RATE)


@pytest.mark.parametrize('target', [-1, 1201, True, float('nan')])
def test_pause_contract_rejects_invalid_targets(target):
    with pytest.raises(ValueError):
        pause_needed(voice(), voice(), RATE, target)


def test_edge_analysis_is_bounded_for_long_passages():
    # Thirty seconds of interior speech must not increase analysis work or
    # allocate a floating point copy of the whole utterance.
    original = silence(.1) + voice(30) + silence(.1)
    start = time.monotonic()
    result, _ = prepare_span(original, RATE)
    assert result == original
    assert time.monotonic() - start < 2

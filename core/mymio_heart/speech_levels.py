"""Intake-only phrase makeup and peak protection for derived voice reference clips.

Default preparation keeps the overall level of a consistently quiet voice.
An explicit intake audition can add bounded constant gain to a quiet recording.
Phrase makeup preserves pauses, timing and the waveform's polarity.
Original recordings are never modified. The intake worker prepares a derived
clip once; synthesis and playback only read the saved result. The final 4x
reconstructed-peak check protects PCM conversion instead of int16 saturation.
"""
from __future__ import annotations

import math
import numbers

LEVELING_VERSION = 'phrase-makeup-v1'
MAX_MAKEUP_DB = 12.0
PHRASE_DROP_TRIGGER_DB = 6.0
ALLOWED_PHRASE_DROP_DB = 4.0
TRUE_PEAK_CEILING_DBFS = -1.5
_CEILING = 10 ** (TRUE_PEAK_CEILING_DBFS / 20)


def _db(value: float) -> float:
    return 20 * math.log10(max(float(value), 1e-12))


def _true_peak(samples, rate: int) -> float:
    """Bound scratch space while checking a 4x reconstruction, with overlap.

    The 64-sample context exceeds the default resampling filter's support.
    Keep the real outer boundaries, but discard artificial block boundaries.
    This is a documented 4x estimate, not an unlimited-bandwidth guarantee.
    """
    import numpy as np
    from scipy.signal import resample_poly

    peak = float(np.max(np.abs(samples), initial=0))
    block, context = max(rate, 8192), 64
    for start in range(0, len(samples), block):
        stop = min(start + block, len(samples))
        left, right = max(0, start - context), min(len(samples), stop + context)
        reconstructed = resample_poly(samples[left:right], 4, 1)
        region = reconstructed[(start - left) * 4:(stop - left) * 4]
        peak = max(peak, float(np.max(np.abs(region), initial=0)))
    return peak


def balance_speech(samples, sample_rate: int, *, reference_level_dbfs: float | None = None,
                   audition_louder: bool = False):
    """Prepare a new float32 mono reference clip and a JSON-safe intake receipt.

    Signals must be finite real mono samples. Gain is determined per audible
    phrase separated by at least 60ms of near-silence, not by individual
    phonemes. Dips beyond 6dB receive up to 12dB of smooth makeup, retaining
    at least 4dB of contrast. Digital
    silence stays zero. A 50ms lookahead/hold peak guard and a final 4x peak
    check leave 1.5dB of headroom; no clipping, waveshaper or saturation is used.
    """
    import numpy as np
    from scipy.ndimage import minimum_filter1d, uniform_filter1d

    if (isinstance(sample_rate, bool) or not isinstance(sample_rate, numbers.Real)
            or not math.isfinite(sample_rate) or int(sample_rate) != sample_rate
            or not 8000 <= sample_rate <= 192000):
        raise RuntimeError('The model returned an invalid sample rate.')
    rate = int(sample_rate)
    if reference_level_dbfs is not None and (isinstance(reference_level_dbfs, bool)
            or not isinstance(reference_level_dbfs, numbers.Real)
            or not math.isfinite(reference_level_dbfs) or not -120 <= reference_level_dbfs <= 6):
        raise RuntimeError('The speech level reference is invalid.')
    source = np.asarray(samples)
    if source.ndim != 1 or source.dtype.kind not in 'biuf':
        raise RuntimeError('The model returned invalid mono audio samples.')
    source = np.asarray(source, dtype=np.float64)
    if not np.isfinite(source).all():
        raise RuntimeError('The model returned invalid audio samples.')
    source_peak = float(np.max(np.abs(source), initial=0))
    receipt = {'version': LEVELING_VERSION, 'mode': 'natural', 'applied': False,
               'phrase_count': 0, 'adjusted_phrases': 0, 'max_makeup_db': 0.0,
               'peak_attenuation_db': 0.0, 'sample_peak_before_dbfs': _db(source_peak),
               'limiter_max_reduction_db': 0.0,
               'true_peak_after_dbfs': -240.0, 'true_peak_oversampling': 4,
               'true_peak_ceiling_dbfs': TRUE_PEAK_CEILING_DBFS}
    receipt['anchor_dbfs'] = reference_level_dbfs
    if audition_louder:
        receipt.update(audition_gain_db=0.0, audition_reason='no_speech')
    if not len(source) or not source_peak:
        return source.astype(np.float32, copy=True), receipt

    # Attenuate extreme finite model outputs before squaring/multiplication;
    # this avoids floating-point overflow without clipping their waveform.
    pre_gain = min(1.0, _CEILING / source_peak)
    output = source * pre_gain
    frame = max(1, int(round(rate * .02)))
    count = (len(output) + frame - 1) // frame
    energy = np.add.reduceat(output * output, np.arange(0, len(output), frame))
    counts = np.minimum(frame, len(output) - np.arange(count) * frame)
    rms = np.sqrt(energy / counts)
    rms_db = 20 * np.log10(np.maximum(rms, 1e-12))
    # A relative gate retains genuine quiet phrases. Its absolute floor stops
    # low-level background noise being promoted merely because it is long.
    gate = max(-58.0, min(-42.0, float(np.percentile(rms_db, 98)) - 30.0))
    active = rms_db > gate
    # Bridge phoneme gaps of <60ms. Long pauses remain unamplified.
    active_indices = np.flatnonzero(active)
    groups = []
    if len(active_indices):
        first = previous = int(active_indices[0])
        for index in active_indices[1:]:
            index = int(index)
            if (index - previous - 1) * .02 >= .06:
                groups.append((first, previous + 1))
                first = index
            previous = index
        groups.append((first, previous + 1))
    # Rejoin similar-level islands separated by short consonant gaps. Keep a
    # real abrupt phrase-level drop separate, even when its pause is short.
    joined = []
    for first, stop in groups:
        voiced = rms[first:stop][active[first:stop]]
        level = _db(float(np.sqrt(np.mean(voiced ** 2))))
        if joined:
            previous_first, previous_stop, previous_level = joined[-1]
            if (first - previous_stop) * .02 <= .18 and abs(level - previous_level) <= 10:
                values = rms[previous_first:stop][active[previous_first:stop]]
                joined[-1] = (previous_first, stop, _db(float(np.sqrt(np.mean(values ** 2)))))
                continue
        joined.append((first, stop, level))
    phrases = []
    for first, stop, level in joined:
        voiced = rms[first:stop][active[first:stop]]
        # A brief click or isolated breath must not set the voice's reference
        # level or be mistaken for a phrase needing makeup.
        if len(voiced) < 10 or (stop - first) * .02 < .35:
            continue
        level = _db(float(np.sqrt(np.mean(voiced ** 2))))
        phrases.append((first, stop, level))
    receipt['phrase_count'] = len(phrases)
    if phrases:
        # Max of robust, sustained phrase RMS: a very short loud transient
        # cannot dominate this reference, unlike sample-peak normalization.
        reference = max(level for _, _, level in phrases)
        if reference_level_dbfs is not None:
            reference = max(reference, float(reference_level_dbfs))
        receipt['anchor_dbfs'] = reference
        for first, stop, level in phrases:
            if reference - level <= PHRASE_DROP_TRIGGER_DB:
                continue
            makeup_db = min(MAX_MAKEUP_DB, max(0.0, reference - level - ALLOWED_PHRASE_DROP_DB))
            if makeup_db < .25:
                continue
            start, end = first * frame, min(stop * frame, len(output))
            ramp = min(int(rate * .035), (end - start) // 2)
            envelope = np.ones(end - start)
            if ramp:
                fade = .5 - .5 * np.cos(np.linspace(0, np.pi, ramp))
                envelope[:ramp], envelope[-ramp:] = fade, fade[::-1]
            # Interpolate in dB for a smooth perceptual gain transition.
            output[start:end] *= np.power(10.0, envelope * makeup_db / 20)
            receipt['adjusted_phrases'] += 1
            receipt['max_makeup_db'] = max(receipt['max_makeup_db'], makeup_db)

    # Look ahead and hold around peaks. Smoothing a minimum envelope avoids
    # the per-sample nonlinear flattening of a hard clipper or waveshaper.
    peak = float(np.max(np.abs(output), initial=0))
    if peak > _CEILING:
        safe = np.minimum(1.0, _CEILING / np.maximum(np.abs(output), 1e-12))
        width = max(3, int(rate * .05) | 1)
        guard = minimum_filter1d(safe, size=width, mode='nearest')
        guard = uniform_filter1d(guard, size=max(1, width // 4), mode='nearest')
        output *= guard
        receipt['limiter_max_reduction_db'] = -_db(float(np.min(guard)))

    reconstructed_peak = _true_peak(output, rate)
    final_gain = min(1.0, _CEILING / max(reconstructed_peak, 1e-12))
    # A tiny margin absorbs float32 and later PCM rounding, including a peak
    # exactly on the requested ceiling. Unchanged signals remain unchanged.
    if final_gain < 1.0:
        final_gain *= 10 ** (-.001 / 20)
        output *= final_gain
    output = output.astype(np.float32)
    verified_peak = _true_peak(output, rate)
    if verified_peak > _CEILING:
        output *= np.float32((_CEILING / verified_peak) * 10 ** (-.001 / 20))
        verified_peak = _true_peak(output, rate)
    receipt['peak_attenuation_db'] = -_db(pre_gain * final_gain) + receipt['limiter_max_reduction_db']
    receipt['true_peak_after_dbfs'] = _db(verified_peak)
    receipt['applied'] = bool(receipt['adjusted_phrases'] or pre_gain < 1 or peak > _CEILING or final_gain < 1)
    if audition_louder and phrases:
        strongest = max(level for _, _, level in phrases)
        if strongest < -48:
            receipt['audition_reason'] = 'too_faint'
        elif strongest > -25:
            receipt['audition_reason'] = 'already_clear'
        else:
            # Constant gain preserves phrase dynamics. Leave 3 dB of true-peak
            # headroom and account for PCM rounding, even with short transients.
            gain_db = min(6.0, -22.0 - strongest, -3.02 - receipt['true_peak_after_dbfs'])
            if gain_db >= 1:
                output *= np.float32(10 ** (gain_db / 20))
                receipt.update(applied=True, audition_gain_db=round(gain_db, 3),
                               true_peak_after_dbfs=_db(_true_peak(output, rate)), audition_reason='available')
            else:
                receipt['audition_reason'] = 'no_headroom'
    return output, receipt

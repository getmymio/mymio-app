"""Conservative timing cleanup for completed mono PCM spans.

This is neither a speech separator nor a noise gate. It examines at most 1.2 s
at either edge, never edits an utterance's interior, and never changes gain.
Breaths continuous with speech, whispers and ambiguous fricatives are retained.
The caller must bypass this module for fixed-duration or raw-output requests.
"""
from __future__ import annotations

import math


VERSION = 1
_SCAN_SECONDS = 1.2
_FRAME_SECONDS = .01
_GUARD_SECONDS = .08
_QUIET_RMS = 4.0       # int16 units: below -78 dBFS, not a speech threshold
_QUIET_PEAK = 12.0


def _valid(pcm: bytes, rate: int) -> bool:
    return (isinstance(pcm, bytes) and len(pcm) % 2 == 0
            and isinstance(rate, int) and not isinstance(rate, bool)
            and 8000 <= rate <= 192000)


def _frames(values, rate, np):
    width = max(1, round(rate * _FRAME_SECONDS))
    count = len(values) // width
    data = values[:count * width].reshape(count, width).astype(np.float64)
    rms = np.sqrt(np.mean(data * data, axis=1))
    peak = np.max(np.abs(data), axis=1)
    return data, rms, peak, width


def _quiet_frames(rms, peak):
    return (rms <= _QUIET_RMS) & (peak <= _QUIET_PEAK)


def _periodicity(values, rate, np):
    """Overlap-normalized correlation; bounded 40 ms frames at about 6 kHz."""
    stride = max(1, round(rate / 6000))
    signal = values[::stride].astype(np.float64)
    signal -= np.mean(signal)
    working_rate = rate / stride
    low, high = max(2, int(working_rate / 450)), min(len(signal) // 2, int(working_rate / 75))
    if high <= low or np.dot(signal, signal) < 1:
        return 0.0
    # FFT avoids one Python dot product for each candidate pitch lag.
    nfft = 1 << (2 * len(signal) - 1).bit_length()
    spectrum = np.fft.rfft(signal, n=nfft)
    correlation = np.fft.irfft(spectrum * spectrum.conjugate(), n=nfft)
    energy = np.concatenate(([0.0], np.cumsum(signal * signal)))
    lags = np.arange(low, high + 1)
    denominator = np.sqrt(energy[len(signal) - lags] * (energy[-1] - energy[lags]))
    scores = np.divide(correlation[lags], denominator,
                       out=np.zeros_like(denominator), where=denominator > 1)
    return float(np.max(scores))


def _edge_cut(values, rate, *, internal, np):
    """Return an edge cut in samples, only when following speech is certain."""
    edge = values[:min(len(values), round(_SCAN_SECONDS * rate))]
    if len(edge) < round(.32 * rate):
        return 0, None
    frames, rms, peak, width = _frames(edge, rate, np)
    quiet = _quiet_frames(rms, peak)
    active = np.flatnonzero(~quiet)
    if not len(active):
        return 0, None
    first_active = int(active[0])
    guard_frames = max(1, round(_GUARD_SECONDS / _FRAME_SECONDS))
    # Without a long quiet lead or a possible 120 ms gap after a 120 ms
    # island, neither trim can occur. Avoid pitch analysis of ordinary speech.
    if first_active <= guard_frames and np.count_nonzero(quiet[first_active + 12:]) < 12:
        return 0, None
    # A 40 ms window avoids falsely labelling individual low-frequency phases
    # as unvoiced. Windows may overlap; no inference model is loaded.
    periodicity = np.zeros(len(frames))
    anchor = None
    consecutive = 0
    for index in range(max(0, len(frames) - 3)):
        periodicity[index] = _periodicity(edge[index * width:(index + 4) * width], rate, np)
        consecutive = consecutive + 1 if periodicity[index] >= .62 and rms[index] >= 60 else 0
        if consecutive == 3:
            anchor = index - 2
            break
    if anchor is None:
        # In particular, do not trim a whisper or an isolated native reaction
        # using a threshold calibrated on normally voiced speech.
        return 0, None

    # Keep a generous quiet guard before possible low-energy consonants. Outer
    # user-configured native padding is handled separately by prepare_span.
    cut = max(0, first_active - guard_frames) * width
    reason = 'quiet_edge' if cut else None

    # A detached breath must be an isolated, quiet, entirely unvoiced island,
    # followed by >=120 ms near-digital silence. The speech side keeps 80 ms.
    # Ordinary /s/, /sz/, /ch/ onsets flow directly into speech and fail this
    # separation test. Contiguous or otherwise ambiguous breaths stay intact.
    gap_start = first_active
    while gap_start < anchor:
        if not quiet[gap_start]:
            gap_start += 1
            continue
        gap_end = gap_start
        while gap_end < anchor and quiet[gap_end]:
            gap_end += 1
        island = slice(first_active, gap_start)
        island_frames = gap_start - first_active
        if (gap_end - gap_start >= 12 and 12 <= island_frames <= 40
                and anchor - gap_end <= 30
                and float(np.max(periodicity[island])) < .38):
            body = rms[anchor:min(len(rms), anchor + 15)]
            body_level = float(np.median(body[body >= 60])) if bool(np.any(body >= 60)) else 0
            if (body_level and float(np.max(rms[island])) < body_level * .25
                    and float(np.max(peak[island])) < body_level * .75):
                candidate = max(gap_start, gap_end - guard_frames) * width
                if candidate > cut:
                    cut, reason = candidate, 'detached_unvoiced_edge'
        gap_start = max(gap_end, gap_start + 1)
    # The retained span must be substantial even if an unexpected source has a
    # confident isolated tone near the border. Never discard half an utterance.
    if cut > len(values) // 3:
        return 0, None
    return cut, reason


def prepare_span(pcm: bytes, sample_rate: int, *, pad_seconds: float = .1,
                 left_internal: bool = False, right_internal: bool = False,
                 protect_nonverbal: bool = False) -> tuple[bytes, dict]:
    """Remove verified repeated pads and confidently detached edge material.

    Outer configured pads remain unchanged. Native reaction-containing spans
    skip acoustic trimming, so laughter/sigh releases are never classified as
    unwanted breaths. The returned diagnostics describe timing changes only.
    Invalid/ambiguous input is left intact; source PCM is never modified.
    """
    report = {'version': VERSION, 'removed_ms': 0.0, 'reasons': [], 'left_removed_ms': 0.0, 'right_removed_ms': 0.0,
              'left_reason': None, 'right_reason': None, 'nonverbal_protected': bool(protect_nonverbal)}
    if (not _valid(pcm, sample_rate) or not pcm or isinstance(pad_seconds, bool)
            or not isinstance(pad_seconds, (int, float)) or not math.isfinite(pad_seconds)
            or not 0 <= pad_seconds <= 2):
        report['bypass'] = 'invalid_input'
        return pcm, report
    pad_bytes = 2 * int(pad_seconds * sample_rate)
    # Native pads are promises, not estimates: require every sample to be zero.
    left_pad = pad_bytes if pad_bytes and len(pcm) > 2 * pad_bytes and not any(pcm[:pad_bytes]) else 0
    right_pad = pad_bytes if pad_bytes and len(pcm) > 2 * pad_bytes and not any(pcm[-pad_bytes:]) else 0
    body = memoryview(pcm)[left_pad:len(pcm) - right_pad]
    left_cut = right_cut = 0
    if not protect_nonverbal and len(body) >= round(.32 * sample_rate) * 2:
        try:
            import numpy as np
        except ImportError:
            report['bypass'] = 'analysis_unavailable'
        else:
            values = np.frombuffer(body, dtype='<i2')
            left_cut, left_reason = _edge_cut(values, sample_rate, internal=left_internal, np=np)
            right_cut, right_reason = _edge_cut(values[::-1], sample_rate, internal=right_internal, np=np)
            if left_cut + right_cut < len(values) // 2:
                report['left_reason'], report['right_reason'] = left_reason, right_reason
            else:
                left_cut = right_cut = 0
    removed_left = left_cut + (left_pad // 2 if left_internal else 0)
    removed_right = right_cut + (right_pad // 2 if right_internal else 0)
    report['left_removed_ms'] = round(1000 * removed_left / sample_rate, 3)
    report['right_removed_ms'] = round(1000 * removed_right / sample_rate, 3)
    if left_internal and left_pad and not report['left_reason']:
        report['left_reason'] = 'verified_native_pad'
    if right_internal and right_pad and not report['right_reason']:
        report['right_reason'] = 'verified_native_pad'
    report['removed_ms'] = round(report['left_removed_ms'] + report['right_removed_ms'], 3)
    report['reasons'] = list(dict.fromkeys(reason for reason in (report['left_reason'], report['right_reason']) if reason))
    if not removed_left and not removed_right:
        return pcm, report
    source = memoryview(pcm)
    return b''.join((source[:0 if left_internal else left_pad],
                     body[2 * left_cut:len(body) - 2 * right_cut],
                     source[len(pcm) - (0 if right_internal else right_pad):])), report


def _quiet_edge_samples(pcm: bytes, sample_rate: int, *, reverse: bool) -> int:
    if not _valid(pcm, sample_rate) or not pcm:
        return 0
    try:
        import numpy as np
    except ImportError:
        return 0
    values = np.frombuffer(pcm, dtype='<i2')
    if reverse:
        values = values[::-1]
    values = values[:round(_SCAN_SECONDS * sample_rate)]
    if not len(values):
        return 0
    # The maximum-sample condition is deliberately stricter than a typical VAD
    # threshold. Breaths and quiet fricatives do not count as inserted silence.
    active = np.flatnonzero(np.abs(values.astype(np.int32)) > _QUIET_PEAK)
    candidate = int(active[0]) if len(active) else len(values)
    while candidate and float(np.sqrt(np.mean(values[:candidate].astype(np.float64) ** 2))) > _QUIET_RMS:
        candidate //= 2
    return candidate


def pause_needed(previous_pcm: bytes, next_pcm: bytes, sample_rate: int, target_ms: int | float) -> int:
    """Return *additional* zero samples for one total target pause at a join.

    Existing quiet tails and leads count toward the target; longer intentional
    pauses remain longer. The function never removes samples or overlaps words.
    A caller can supply b'' for a span that is not yet available during streaming.
    """
    if (isinstance(target_ms, bool) or not isinstance(target_ms, (int, float))
            or not math.isfinite(target_ms) or not 0 <= target_ms <= 1200
            or not _valid(previous_pcm, sample_rate) or not _valid(next_pcm, sample_rate)):
        raise ValueError('A speech join requires valid PCM, rate and a pause from 0 to 1200 ms.')
    target = round(sample_rate * target_ms / 1000)
    present = (_quiet_edge_samples(previous_pcm, sample_rate, reverse=True)
               + _quiet_edge_samples(next_pcm, sample_rate, reverse=False))
    return max(0, target - present)

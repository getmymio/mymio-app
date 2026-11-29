"""Validated mono float-to-PCM conversion, without importing a model runtime."""
from __future__ import annotations

import array
import math
import sys

BLOCK_SAMPLES = 262144


def check_speech_pcm(pcm, rate):
    """Reject unmistakable failed decoder output after rounding to the delivered format."""
    import numpy as np
    values = np.frombuffer(pcm, dtype='<i2')
    if not len(values) or not values.any():
        raise ValueError("The generated recording contains only digital silence. Test the reference voice before retrying.")
    # Short transitions or effects can be flat. Judge only an entire sustained
    # constant buffer or a sustained region pressed against the converter rails.
    if len(values) >= rate // 5:
        low, high = values.min(), values.max()
        constant = low == high
        if low == 0 or high == 0:
            nonzero = np.count_nonzero(values)
            level = high if low == 0 else low
            constant = nonzero >= rate // 5 and np.count_nonzero(values == level) == nonzero
        if constant:
            raise ValueError("The generated recording has a constant signal with no speech. Test the reference voice before retrying.")
    window = max(1, round(rate * .08))
    for start in range(0, len(values) - window + 1, 64 * window):
        batch = values[start:start + 64 * window]
        full = batch[:len(batch) // window * window].reshape(-1, window)
        # A native float saturated at -1.0 rounds to -32767, whereas an
        # already clipped integer WAV can also contain -32768.
        if ((full <= -32767) | (full == 32767)).sum(axis=1).max() >= .95 * window:
            raise ValueError("The generated recording contains sustained digital clipping. Check the reference and audition a new take.")


def encode_pcm(samples) -> bytes:
    """Return little-endian signed16 PCM with Python round-to-even semantics.

    Native F5 arrays use vectorized float64 math so float32 multiplication does
    not introduce a one-bit change near rounding ties. Plain iterables keep a
    dependency-free path. Source arrays are never modified, and non-finite
    values fail before any partial buffer is returned.
    """
    numpy = sys.modules.get("numpy")
    if numpy is not None and isinstance(samples, numpy.ndarray):
        if samples.ndim != 1 or samples.dtype.kind not in "biuf":
            raise RuntimeError("The model returned invalid mono audio samples.")
        output = bytearray(len(samples) * 2)
        for offset in range(0, len(samples), BLOCK_SAMPLES):
            values = numpy.asarray(samples[offset:offset + BLOCK_SAMPLES], dtype=numpy.float64)
            if not numpy.isfinite(values).all():
                raise RuntimeError("The model returned invalid audio samples.")
            # Keep scratch arrays bounded for long clips. Clipping far outside
            # int16 before multiplying prevents finite extremes overflowing;
            # it cannot change a PCM result.
            values = numpy.clip(values, -2.0, 2.0)
            numpy.multiply(values, 32767.0, out=values)
            numpy.rint(values, out=values)
            numpy.clip(values, -32768.0, 32767.0, out=values)
            chunk = values.astype("<i2").tobytes()
            output[offset * 2:offset * 2 + len(chunk)] = chunk
        return bytes(output)

    def converted():
        for sample in samples:
            value = float(sample)
            if not math.isfinite(value):
                raise RuntimeError("The model returned invalid audio samples.")
            # Saturate before arithmetic for finite extreme values as above.
            yield max(-32768, min(32767, round(max(-2.0, min(2.0, value)) * 32767)))

    pcm = array.array("h", converted())
    if sys.byteorder != "little":
        pcm.byteswap()
    return pcm.tobytes()

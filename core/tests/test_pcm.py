"""PCM optimization must preserve values, sample order and output byte order."""
import struct
import sys

import numpy as np
import pytest

from mymio_heart.pcm import encode_pcm


def original(samples):
    return b"".join(struct.pack("<h", max(-32768, min(32767, round(float(value) * 32767)))) for value in samples)


@pytest.mark.parametrize("dtype", [np.float16, np.float32, np.float64])
def test_native_arrays_match_scalar_rounding_and_clipping(dtype):
    rng = np.random.default_rng(42)
    source = np.concatenate([rng.uniform(-1.5, 1.5, 20003), [-2, -1, -0.0, 0, 1, 2]]).astype(dtype)
    before = source.copy()
    assert encode_pcm(source) == original(source)
    np.testing.assert_array_equal(source, before)


def test_halfway_rounding_is_round_to_even_and_not_float32_scaling():
    values = np.array([(value + .5) / 32767 for value in range(-1000, 1000)], dtype=np.float64)
    neighbors = np.concatenate([values, np.nextafter(values, -np.inf), np.nextafter(values, np.inf)])
    assert encode_pcm(neighbors) == original(neighbors)
    single = neighbors.astype(np.float32)
    assert encode_pcm(single) == original(single)


def test_noncontiguous_big_endian_inputs_keep_order_and_little_endian_output():
    source = np.array([-1, -.5, 0, .5, 1, 2], dtype=">f8")[::-2]
    assert not source.flags.c_contiguous
    assert encode_pcm(source) == original(source)
    assert struct.unpack("<3h", encode_pcm(source)) == (32767, 16384, -16384)


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), float("-inf")])
def test_invalid_samples_fail_for_arrays_and_generators_without_partial_output(bad):
    for source in (np.array([0, bad, 1]), (value for value in [0, bad, 1])):
        with pytest.raises(RuntimeError, match="invalid audio"):
            encode_pcm(source)


def test_iterables_remain_usable_without_numpy(monkeypatch):
    source = [-2, -1, -.5, -0.0, 0, .5, 1, 2]
    monkeypatch.delitem(sys.modules, "numpy", raising=False)
    assert encode_pcm(iter(source)) == original(source)
    assert encode_pcm([]) == b""


@pytest.mark.parametrize("source", [np.zeros((2, 2)), np.array([1j]), np.array(["0.5"]), np.array([object()])])
def test_nonmono_or_invalid_native_arrays_are_rejected(source):
    with pytest.raises(RuntimeError, match="invalid mono"):
        encode_pcm(source)


def test_empty_native_array_and_finite_extremes():
    assert encode_pcm(np.array([], dtype=np.float32)) == b""
    assert struct.unpack("<2h", encode_pcm(np.array([-1e308, 1e308]))) == (-32768, 32767)


def test_bounded_blocks_keep_sample_order_and_reject_a_later_invalid_block(monkeypatch):
    from mymio_heart import pcm
    monkeypatch.setattr(pcm, "BLOCK_SAMPLES", 3)
    source = np.linspace(-1.2, 1.2, 17)
    assert encode_pcm(source) == original(source)
    source[-1] = np.nan
    with pytest.raises(RuntimeError, match="invalid audio"):
        encode_pcm(source)

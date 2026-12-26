"""Check Clip Farm's level envelope on the cut's clock, before adding silent screens."""

from array import array
import subprocess
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from mymio_heart.studio_clip_audio import ClipAudio, audio_filters
from mymio_heart.voice_import_source import ffmpeg_tool


@pytest.mark.parametrize("settings", [
    {"volume": -0.01}, {"volume": 1.01}, {"volume": True}, {"volume": float("nan")},
    {"fade_in": -0.1}, {"fade_out": 3.01}, {"fade_out": "1"}, {"fade_out": float("inf")},
    {"fade_shape": "log"},
])
def test_reject_invalid_clip_audio(settings):
    with pytest.raises(ValidationError):
        ClipAudio(**settings)


@pytest.mark.parametrize("audio", [None, ClipAudio(), ClipAudio(volume=1, fade_in=0, fade_out=0)])
def test_unedited_audio_keeps_the_existing_render_path(audio):
    assert audio_filters(SimpleNamespace(start=45, end=47, audio=audio)) == []


def render_samples(**settings):
    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        pytest.skip("Requires local FFmpeg")
    spec = SimpleNamespace(start=90, end=92, audio=ClipAudio(**settings))
    # A constant input makes each gain observable at an exact sample. The
    # silent intro belongs after the fade and must not consume it.
    chain = [*audio_filters(spec), "adelay=500:all=1"]
    data = subprocess.check_output([
        ffmpeg, "-v", "error", "-f", "lavfi", "-i", "aevalsrc=0.5:s=48000:d=2",
        "-af", ",".join(chain), "-f", "f32le", "-",
    ], timeout=10)
    return array("f", data)


def test_mute_preserves_duration():
    samples = render_samples(volume=0, fade_in=.2, fade_out=.8)
    assert len(samples) == 120000
    assert not any(samples)


def test_fades_use_body_time_and_do_not_change_the_middle_level():
    samples = render_samples(volume=.5, fade_in=.5, fade_out=1)
    assert len(samples) == 120000
    assert samples[12000] == 0
    assert samples[36000] == pytest.approx(.125, abs=.0001)
    assert samples[60000] == pytest.approx(.25, abs=.0001)
    assert samples[96000] == pytest.approx(.125, abs=.0001)
    assert samples[-1] == pytest.approx(0, abs=.0001)


def test_trimming_to_two_seconds_caps_each_fade_at_one_second():
    samples = render_samples(fade_in=3, fade_out=2.1)
    assert samples[48000] == pytest.approx(.25, abs=.0001)
    assert samples[72000] == pytest.approx(.5, abs=.0001)
    assert samples[96000] == pytest.approx(.25, abs=.0001)

"""Card motion uses a held frame, never a shorter clip or earlier/later audio."""
import array
import subprocess

import pytest
from pydantic import ValidationError

from mymio_heart import studio_clip_render
from mymio_heart.studio_clip_screens import ClipScreen
from test_studio_clip_render import ffmpeg, plan, stream
from test_studio_clip_screen_render import export
from test_studio_clip_sync import decoded_events, recording


@pytest.mark.parametrize("duration", [0, .05, .15, 1.4, "0.5", float("nan"), True])
def test_invalid_transition_time_rejected(duration):
    with pytest.raises(ValidationError):
        ClipScreen(transition="crossfade", transition_seconds=duration)


@pytest.mark.parametrize("effect", [
    "crossfade", "wipeleft", "wiperight", "wipeup", "wipedown",
    "slideleft", "slideright", "slideup", "slidedown", "iris", "diagonal", "blinds",
])
def test_card_transition_keeps_body_frames_and_spans_each_join(effect, tmp_path, ffmpeg, monkeypatch):
    # Keep all filters and the actual encoder. Small frames make the full preset sweep inexpensive.
    monkeypatch.setitem(studio_clip_render.DIMENSIONS, "landscape", (320, 180))
    source, output = tmp_path / "broadcast.mp4", tmp_path / "out.mp4"
    stream(ffmpeg, source)
    card = dict(duration=.8, transition=effect, transition_seconds=.4)
    central_green = dict(x=.4, y=.1, w=.2, h=.8)
    spec = plan(format="landscape", scenes=[dict(start=.5, end=2.5, regions=dict(screen=central_green))],
                intro=dict(**card, background="#FF0000"),
                outro=dict(**card, background="#0000FF"))
    assert export(source, output, spec) == pytest.approx(3.6)
    data = subprocess.check_output([ffmpeg, "-v", "error", "-i", output, "-an",
                                    "-vf", "scale=20:10", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])
    assert len(data) == 108 * 600

    def green(frame):
        return data[frame*600+1:(frame+1)*600:3]

    assert min(data[:600:3]) > 210
    assert min(data[-598::3]) > 210
    assert all(min(green(frame)) > 210 for frame in range(24, 84))
    assert max(green(10)) < 30 and max(green(99)) < 30
    for middle in (18, 90):
        assert 40 < sum(green(middle)) / 200 < 215
    if effect == "crossfade":
        assert all(90 < value < 160 for value in green(18))
    elif effect in ("wipeleft", "slideleft"):
        assert green(18)[4] < 20 and green(18)[15] > 220
        assert green(90)[4] > 220 and green(90)[15] < 20


def test_short_cards_cap_motion_without_changing_audio_clock(tmp_path, ffmpeg):
    source, output = tmp_path / "broadcast.mp4", tmp_path / "out.mp4"
    stream(ffmpeg, source, audio=True)
    spec = plan(audio_track=1, intro=dict(duration=.5, transition="crossfade", transition_seconds=1.),
                outro=dict(duration=.6, transition="fade"))
    assert export(source, output, spec) == pytest.approx(3.1)
    samples = array.array("h", subprocess.check_output([
        ffmpeg, "-v", "error", "-i", output, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "s16le", "-",
    ]))
    assert len(samples) / 48000 == pytest.approx(3.1, abs=.03)
    assert max(map(abs, samples[:23000])) < 20
    assert max(map(abs, samples[24500:25000])) > 500
    assert max(map(abs, samples[121000:])) < 20


@pytest.mark.parametrize("intro", ["fade", "iris"])
def test_joined_cards_preserve_frame_and_audio_cues_after_seek(tmp_path, ffmpeg, intro):
    source, output = tmp_path / "broadcast.mp4", tmp_path / "out.mp4"
    recording(ffmpeg, source, "anull")
    spec = plan(start=.212, end=3.712, scenes=[dict(start=.212, end=3.712)],
                intro=dict(background="#000000", transition=intro, duration=1.2),
                outro=dict(background="#000000", transition="slideup", duration=.7))
    export(source, output, spec)
    flashes, tones = decoded_events(ffmpeg, output)
    assert tones == pytest.approx([1.988, 3.988], abs=.01)
    assert flashes == pytest.approx(tones, abs=.034)

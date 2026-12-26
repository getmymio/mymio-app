"""Scene handoffs should cover the edit without cutting into either clip's timing."""

import subprocess

import pytest

from mymio_heart.studio_clip_transitions import scene_transition_graph
from test_studio_clip_render import ffmpeg, plan, stream
from test_studio_clip_screen_render import centers, export


def clip(effect, cuts=(1,), duration=.4, end=2):
    start = 3600.5
    bounds = [0, *cuts, end]
    return plan(
        start=start, end=start+end, format="landscape",
        scenes=[dict(start=start+a, end=start+b) for a, b in zip(bounds, bounds[1:])],
        effects=dict(transition=effect, transition_seconds=duration) if effect else None,
    )


@pytest.mark.parametrize("kind, cuts", [(None, (1,)), ("cut", (1,)), ("black", ()), ("white", (1, 1.1))])
def test_bypass_effect_for_untouched_clips_and_sub_four_frame_shots(tmp_path, kind, cuts):
    assert scene_transition_graph(clip(kind, cuts), tmp_path, "grade") == ("", "grade")
    assert not list(tmp_path.iterdir())


def test_maximum_length_masks_stay_out_of_the_windows_command_line(tmp_path):
    spec = clip("iris", list(range(2, 96, 2)), duration=1.2, end=96)
    graph, _ = scene_transition_graph(spec, tmp_path, "grade")
    assert 0 < len(graph) < 1024


def sample(ffmpeg, tmp_path, spec):
    graph, label = scene_transition_graph(spec, tmp_path, "grade")
    data = subprocess.check_output([
        ffmpeg, "-v", "error", "-filter_complex_threads", "1", "-filter_complex",
        "color=c=0x808080:s=320x180:r=30:d=2[grade]" + graph + f";[{label}]format=gray[out]",
        "-map", "[out]", "-f", "rawvideo", "-"
    ], cwd=tmp_path, timeout=15)
    assert len(data) == 60*320*180
    return lambda frame, x=160, y=90: data[frame*320*180 + y*320 + x]


@pytest.mark.parametrize("kind", ["black", "white", "wipe_left", "wipe_right", "shutter", "iris"])
def test_handoff_covers_first_incoming_frame_only_at_the_seam(ffmpeg, tmp_path, kind):
    pixel = sample(ffmpeg, tmp_path, clip(kind))
    assert pixel(0) == pixel(24) == pixel(36) == pixel(59)
    assert 110 < pixel(0) < 150
    assert all(abs(pixel(30, x, y) - (255 if kind == "white" else 0)) <= 3
               for x in (1, 160, 318) for y in (1, 90, 178))
    if kind in ("white", "black"):
        assert pixel(27) == pytest.approx(192 if kind == "white" else 64, abs=6)
        assert pixel(33) == pixel(27)
    elif kind.startswith("wipe"):
        start, finish = (300, 20) if kind == "wipe_left" else (20, 300)
        assert pixel(27, start) < 5 and pixel(27, finish) == pixel(0)
        assert pixel(33, start) == pixel(0) and pixel(33, finish) < 5
    else:
        assert pixel(27, 10, 10) < 5
        assert pixel(33) == pixel(27) == pixel(0)
        assert pixel(27, 10, 90) == (pixel(0) if kind == "shutter" else 0)


def test_rapid_cuts_keep_their_own_midpoint_and_a_non_integer_cut_is_covered(ffmpeg, tmp_path):
    pixel = sample(ffmpeg, tmp_path, clip("black", (.492, .9, 1.3), duration=1.2))
    for frame in (15, 27, 39):
        assert pixel(frame) < 5
    for frame in (0, 21, 33, 59):
        assert pixel(frame) == pixel(0)


def test_cut_on_the_clip_clock_survives_audio_and_animated_title_cards(ffmpeg, tmp_path):
    source, output = tmp_path / "stream.mp4", tmp_path / "clip.mp4"
    stream(ffmpeg, source, audio=True)
    spec = plan(scenes=[dict(start=.5, end=1.5), dict(start=1.5, end=2.5)],
                effects=dict(transition="iris", motion="push", look="vivid"),
                intro=dict(duration=.5, transition="crossfade"),
                outro=dict(duration=.5, transition="slideup"))
    assert export(source, output, spec) == pytest.approx(3)
    frames = centers(ffmpeg, output)
    assert len(frames) == 90
    assert frames[38][1] > 200 and max(frames[45]) < 6 and frames[52][1] > 200
    samples = subprocess.check_output([ffmpeg, "-v", "error", "-i", output, "-vn",
                                       "-ac", "1", "-ar", "8000", "-f", "s16le", "-"])
    assert len(samples)/16000 == pytest.approx(3, abs=.04)

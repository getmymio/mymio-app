import array
import subprocess
import sys
import threading

import pytest
from pydantic import ValidationError

from mymio_heart import studio_clip_render as clips
from mymio_heart.studio_video_media import inspect_source
from mymio_heart.voice_import_source import ImportCancelled, ffmpeg_tool


FULL = dict(x=0, y=0, w=1, h=1)
LEFT = dict(x=0, y=0, w=0.3, h=1)
RIGHT = dict(x=0.7, y=0, w=0.3, h=0.65)
SCREEN = dict(source="screen", **FULL)


def plan(**edits):
    return clips.ClipRender.model_validate({
        "start": 0.5, "end": 2.5, "panels": [SCREEN],
        "scenes": [{"start": 0.5, "end": 2.5}], **edits,
    })


@pytest.mark.parametrize("changes", [
    {"panels": []},
    {"panels": [SCREEN] * 7},
    {"panels": [{**SCREEN, "x": -0.1}]},
    {"panels": [{**SCREEN, "fit": "cover,scale=1920:1080"}]},
    {"panels": [{**SCREEN, "source": "0:a:1"}]},
    {"panels": [{**SCREEN, "w": float("nan")}]},
    {"panels": [{**SCREEN, "h": "0.5"}]},
    {"panels": [{**SCREEN, "h": 1, "y": 0.1}]},
    {"format": "video"},
    {"audio_track": True},
    {"end": 0.99, "scenes": [{"start": 0.5, "end": 0.99}]},
    {"end": 301, "scenes": [{"start": 0.5, "end": 301}]},
    {"scenes": []},
    {"scenes": [{"start": 0.5, "end": 2.4}]},
    {"scenes": [{"start": 0, "end": 2.5}]},
    {"scenes": [{"start": 0.5, "end": 1.5}, {"start": 1.4, "end": 2.5}]},
    {"scenes": [{"start": 0.5, "end": 1.5}, {"start": 1.6, "end": 2.5}]},
    {"scenes": [{"start": 0.5, "end": 2.5, "regions": {"unknown": LEFT}}]},
    {"scenes": [{"start": 0.5, "end": 2.5, "track": [{"time": 2.7, **LEFT}]}]},
    {"scenes": [{"start": 0.5, "end": 2.5, "track": [{"time": 1, **LEFT}, {"time": 1, **RIGHT}]}]},
])
def test_invalid_requests_stop_before_ffmpeg(changes):
    with pytest.raises(ValidationError):
        plan(**changes)


def test_rounding_at_an_edit_does_not_create_a_gap_between_regions():
    spec = plan(scenes=[{"start": 0.5, "end": 1.499, "regions": {"camera": LEFT}},
                        {"start": 1.5, "end": 2.5}])
    assert [(f, box.model_dump()) for f, box in clips._poses(spec, "camera")] == [(0, LEFT), (30, FULL)]


def test_pan_is_in_recording_seconds_and_holds_its_ends():
    spec = plan(start=500, end=504, scenes=[{
        "start": 500, "end": 504,
        "track": [{"time": 501, **LEFT}, {"time": 503, **RIGHT}],
    }])
    poses = dict(clips._poses(spec, "object"))
    assert poses[0].x == poses[30].x == 0
    assert poses[60].x == pytest.approx(0.35)
    assert poses[60].h == pytest.approx(0.825)
    assert poses[90].x == 0.7


def test_invalid_source_range_and_track_leave_existing_file_unchanged(tmp_path):
    output = tmp_path / "done.mp4"
    output.write_bytes(b"previous clip")
    for meta in ({"duration": 2}, {"duration": 5, "has_audio": False},
                 {"duration": 5, "has_audio": True, "audio_tracks": [{"index": 0}]}):
        with pytest.raises(ValueError):
            clips.render_clip(tmp_path / "source.media", meta, output, plan(audio_track=1), 2, threading.Event(), print)
    assert output.read_bytes() == b"previous clip"


def test_late_cancel_does_not_publish_or_leak_scratch_files(tmp_path, monkeypatch):
    stop = threading.Event()
    output = tmp_path / "done.mp4"
    output.write_bytes(b"previous clip")

    def encode(command, *, cwd, cancel, **kwargs):
        assert cancel is stop
        assert "-protocol_whitelist" in command and "-format_whitelist" in command
        (cwd / "clip.mp4").write_bytes(b"cancelled export")
        stop.set()

    monkeypatch.setattr(clips, "ffmpeg_tool", lambda name: name)
    monkeypatch.setattr(clips, "run_process", encode)
    with pytest.raises(ImportCancelled):
        clips.render_clip(tmp_path / "source.media", {"duration": 3, "has_audio": False},
                          output, plan(), 2, stop, print)
    assert list(tmp_path.iterdir()) == [output]
    assert output.read_bytes() == b"previous clip"


@pytest.fixture
def ffmpeg():
    tool = ffmpeg_tool("ffmpeg", required=False)
    if not tool:
        pytest.skip("FFmpeg is not installed.")
    return tool


def stream(tool, path, audio=False):
    # Three columns distinguish the two cameras from the game's center.
    cmd = [tool, "-v", "error", "-f", "lavfi", "-i", "color=red:s=960x360:r=25:d=3"]
    if audio:
        for frequency in (220, 660):
            cmd += ["-f", "lavfi", "-i", f"sine=f={frequency}:r=48000:d=3"]
        cmd += ["-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:a", "aac"]
    subprocess.run([*cmd, "-vf", "drawbox=x=320:w=320:c=lime:t=fill,drawbox=x=640:w=320:c=blue:t=fill",
                    "-threads:v", "1", "-c:v", "libx264", "-f", "mp4", path], check=True)


def pixels(tool, output):
    frames = subprocess.check_output([tool, "-v", "error", "-i", output, "-vf",
                                      "format=rgb24,scale=16:16:flags=neighbor",
                                      "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])
    # Checking the video frame count catches an early cut hidden by continuous audio.
    assert len(frames) == 60 * 16 * 16 * 3

    def read(frame, x, y):
        i = ((frame * 16 + y) * 16 + x) * 3
        return tuple(v > 170 for v in frames[i:i + 3])

    return read


RED, GREEN, BLUE, BLACK = (1, 0, 0), (0, 1, 0), (0, 0, 1), (0, 0, 0)


def test_split_screen_changes_crop_and_interpolates_object_without_audio_cuts(tmp_path, ffmpeg):
    source, output = tmp_path / "source.media", tmp_path / "clip.mp4"
    stream(ffmpeg, source, audio=True)
    spec = plan(audio_track=1, panels=[
        dict(source="camera", fit="contain", x=0, y=0, w=1, h=0.5),
        dict(source="object", x=0, y=0.5, w=1, h=0.5),
    ], scenes=[
        dict(start=0.5, end=1.5, regions={"camera": LEFT},
             track=[{"time": 0.5, **LEFT}, {"time": 1.5, **RIGHT}]),
        dict(start=1.5, end=2.5, regions={"camera": RIGHT}),
    ])
    status = []
    elapsed = clips.render_clip(source, inspect_source(source), output, spec, 2,
                                threading.Event(), lambda percent, msg: status.append(percent))
    assert status == sorted(status) and status[-1] == 99
    assert elapsed == 2
    meta = inspect_source(output)
    assert (meta["width"], meta["height"]) == (720, 1280)
    assert len(meta["audio_tracks"]) == 1
    read = pixels(ffmpeg, output)
    assert read(0, 0, 4) == BLACK  # containment letterboxes the first camera
    assert read(0, 8, 4) == read(29, 8, 4) == RED
    assert read(30, 8, 4) == read(59, 8, 4) == BLUE
    assert [read(n, 8, 12) for n in (1, 15, 29)] == [RED, GREEN, BLUE]
    assert read(30, 8, 12) == GREEN  # no object after the cut falls back to the screen
    pcm = array.array("h", subprocess.check_output([
        ffmpeg, "-v", "error", "-i", output, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "s16le", "-",
    ]))
    if sys.byteorder != "little":
        pcm.byteswap()
    assert len(pcm) / 48000 == pytest.approx(2, abs=0.03)
    # Count rising zero-crossings across the join to identify the selected audio.
    assert sum(a <= 0 < b for a, b in zip(pcm[24000:72000], pcm[24001:72001])) == pytest.approx(660, abs=3)


@pytest.mark.parametrize("format_name, dimensions", [("square", (720, 720)), ("landscape", (1280, 720))])
def test_silent_exports_support_chat_and_a_second_camera_over_the_screen(tmp_path, ffmpeg, format_name, dimensions):
    source, output = tmp_path / "source.media", tmp_path / "clip.mp4"
    stream(ffmpeg, source)
    spec = plan(format=format_name, panels=[
        SCREEN, dict(source="chat", fit="stretch", x=0, y=0, w=0.5, h=1),
        dict(source="camera2", x=0.25, y=0.25, w=0.5, h=0.5),
    ], scenes=[dict(start=0.5, end=2.5, regions=dict(chat=RIGHT, camera2=LEFT, screen=dict(x=.4, y=0, w=.2, h=1)))])
    clips.render_clip(source, inspect_source(source), output, spec, 2, threading.Event(), print)
    meta = inspect_source(output)
    assert not meta["has_audio"]
    assert (meta["width"], meta["height"]) == dimensions
    read = pixels(ffmpeg, output)
    assert [read(45, x, 8) for x in (1, 6, 14)] == [BLUE, RED, GREEN]

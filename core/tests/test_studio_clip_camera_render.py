"""Independent camera paths, fixed panels and reframing survive export."""

import subprocess
import threading

import pytest
from pydantic import ValidationError

from mymio_heart import studio_clip_render as clips
from mymio_heart.voice_import_source import ffmpeg_tool


FULL = dict(x=0, y=0, w=1, h=1)
LEFT = dict(x=0, y=0, w=.2, h=.4)
RIGHT = dict(x=.75, y=0, w=.25, h=.48)
CAM = dict(source="camera", **FULL)


def plan(**updates):
    return clips.ClipRender.model_validate({
        "start": .5, "end": 2.5, "panels": [CAM], "format": "square",
        "scenes": [dict(start=.5, end=2.5)], **updates,
    })


def test_legacy_clip_has_no_extra_framing_fields_on_save():
    saved = plan().model_dump(exclude_none=True)
    assert saved["panels"] == [{**CAM, "fit": "cover"}]
    assert "camera_tracks" not in saved["scenes"][0]


@pytest.mark.parametrize("changes", [
    {"follow": 0}, {"follow": "false"}, {"zoom": .99}, {"zoom": 3.01},
    {"zoom": float("nan")}, {"focus_x": 1.01}, {"focus_y": -.01},
])
def test_invalid_panel_adjustments_rejected_before_render(changes):
    with pytest.raises(ValidationError):
        plan(panels=[{**CAM, **changes}])


@pytest.mark.parametrize("tracks", [
    {"screen": [dict(time=1, **LEFT)]},
    {"camera2": [dict(time=.25, **LEFT)]},
    {"camera": [dict(time=2.75, **LEFT)]},
    {"camera": [dict(time=1, **LEFT), dict(time=1, **RIGHT)]},
    {"camera2": [dict(time=2, **LEFT), dict(time=1, **RIGHT)]},
])
def test_invalid_camera_path_rejected(tracks):
    with pytest.raises(ValidationError):
        plan(scenes=[dict(start=.5, end=2.5, camera_tracks=tracks)])


def test_keyframe_budget_is_per_camera_across_all_scenes():
    def scene(start):
        points = [dict(time=start+i/600, **LEFT) for i in range(600)]
        return dict(start=start, end=start+1, camera_tracks=dict(camera=points, camera2=points.copy()))

    scenes = [scene(.5), scene(1.5)]
    plan(scenes=scenes)
    scenes[1]["camera_tracks"]["camera2"].append(dict(time=2.5, **RIGHT))
    with pytest.raises(ValidationError, match="1,200"):
        plan(scenes=scenes)


def test_follow_stops_at_a_cut_and_off_uses_the_fixed_box_for_each_source():
    path = [dict(time=1, **LEFT), dict(time=1.4, **RIGHT)]
    spec = plan(scenes=[
        dict(start=.5, end=1.5, regions=dict(camera=RIGHT, object=RIGHT),
             track=path, camera_tracks={"camera": path}),
        dict(start=1.5, end=2.5, regions=dict(camera=LEFT, object=LEFT)),
    ])
    for source in ("camera", "object"):
        moving = dict(clips._poses(spec, source))
        assert moving[0].x == moving[15].x == 0
        assert moving[21].x == pytest.approx(.375)
        assert moving[27].x == .75
        assert moving[30].x == 0
        assert [(n, b.x) for n, b in clips._poses(spec, source, follow=False)] == [(0, .75), (30, 0)]


def test_export_two_moving_cameras_a_fixed_copy_and_three_focused_screen_panels(tmp_path):
    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        pytest.skip("FFmpeg is not installed.")
    source, output = tmp_path / "source.mp4", tmp_path / "clip.mp4"
    # Six solid blocks make the selected source area unambiguous.
    subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=red:s=960x360:r=30:d=3",
                    "-vf", "drawbox=x=320:w=320:c=lime:t=fill,drawbox=x=640:w=320:c=blue:t=fill,"
                           "drawbox=y=180:w=320:c=cyan:t=fill,drawbox=x=320:y=180:w=320:c=magenta:t=fill,"
                           "drawbox=x=640:y=180:w=320:c=yellow:t=fill",
                    "-threads:v", "1", "-c:v", "libx264", source], check=True)

    def panel(column, row, source, **controls):
        return dict(x=column/3, y=row/2, w=1/3, h=.5, source=source, **controls)

    spec = plan(panels=[
        panel(0, 0, "camera"),
        panel(1, 0, "camera2", follow=True),
        panel(2, 0, "camera", follow=False),
        panel(0, 1, "screen", focus_x=1),
        panel(1, 1, "screen", fit="stretch", zoom=3, focus_x=0, focus_y=1),
        panel(2, 1, "screen", fit="contain", zoom=3, focus_y=1),
    ], scenes=[dict(start=.5, end=2.5, regions=dict(camera=RIGHT), camera_tracks={
        "camera": [dict(time=.5, **LEFT), dict(time=2.5, **RIGHT)],
        "camera2": [dict(time=.5, **RIGHT), dict(time=2.5, **LEFT)],
    })])
    saved = clips.ClipRender.model_validate(spec.model_dump(exclude_none=True))
    clips.render_clip(source, {"duration": 3, "has_audio": False}, output, saved, 2, threading.Event(), print)
    frames = subprocess.check_output([ffmpeg, "-v", "error", "-i", output, "-vf",
                                      "format=rgb24,scale=18:18:flags=neighbor",
                                      "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])
    assert len(frames) == 60 * 18 * 18 * 3

    def pixel(frame, x, y):
        at = ((frame * 18 + y) * 18 + x) * 3
        return tuple(v > 170 for v in frames[at:at+3])

    red, green, blue = (1, 0, 0), (0, 1, 0), (0, 0, 1)
    assert [pixel(f, 3, 4) for f in (0, 30, 59)] == [red, green, blue]
    assert [pixel(f, 9, 4) for f in (0, 30, 59)] == [blue, green, red]
    assert [pixel(f, 15, 4) for f in (0, 30, 59)] == [blue, blue, blue]
    assert pixel(10, 3, 10) == blue
    assert pixel(10, 9, 10) == (0, 1, 1)
    assert pixel(10, 15, 13) == (1, 0, 1)
    assert pixel(10, 15, 10) == (0, 0, 0)


def test_replay_in_a_lower_layer_cannot_cover_a_camera(tmp_path, monkeypatch):
    from mymio_heart import studio_clip_chat
    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        pytest.skip("Needs local FFmpeg")
    monkeypatch.setattr(studio_clip_chat, "read_chat", lambda *_: {
        "entries": [dict(time=.5, text="Hello", author="A", platform="twitch")]
    })
    source, output = tmp_path/"raw.mp4", tmp_path/"cut.mp4"
    subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=red:s=320x180:d=3",
                    "-threads:v", "1", "-c:v", "libx264", source], check=True)
    spec = plan(panels=[dict(source="chat", **FULL), CAM], chat=dict(version="a"*32))
    clips.render_clip(source, {"duration": 3, "has_audio": False}, output, spec, 1, threading.Event(), print)
    frames = subprocess.check_output([ffmpeg, "-v", "error", "-i", output, "-vf", "scale=16:16",
                                      "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])
    assert len(frames) == 60 * 16 * 16 * 3
    assert min(frames[::3]) > 230

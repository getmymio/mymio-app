"""Replay overlays use source seconds while the encoder starts each cut at zero."""
import subprocess
import threading

import pytest
from pydantic import ValidationError

from mymio_heart import studio_clip_render as render
from mymio_heart.voice_import_source import ffmpeg_tool
from test_studio_clip_render import plan, SCREEN

CHAT = {"version": "d"*32, "style": "twitch", "offset": 0.4, "position": "top-right", "count": 3, "hold": 5}
ROWS = [{"time": 1.1, "author": "Agata", "platform": "twitch", "text": "Cześć, świetna runda! %{}"},
        {"time": 2.8, "author": "Ben", "platform": "kick", "text": "Late message"}]


@pytest.mark.parametrize("field,value", [
    ("style", "custom"), ("position", "somewhere"), ("version", "../escape"),
    ("offset", float("inf")), ("count", 50), ("hold", -1),
])
def test_replay_options_are_strict(field, value):
    with pytest.raises(ValidationError):
        plan(chat={**CHAT, field: value})


def test_all_six_styles_are_distinct_and_allow_hiding_names():
    from mymio_heart.studio_clip_overlay import draw_replay
    frames = set()
    for style in ("twitch", "youtube", "kick", "x", "tiktok", "instagram"):
        opts = plan(chat={**CHAT, "style": style, "anonymous": True}).chat
        frame = draw_replay(opts, ROWS[:1])
        assert frame.getbbox()
        assert frame.tobytes() == draw_replay(opts, [{**ROWS[0], "author": "Zuzanna"}]).tobytes()
        frames.add(frame.tobytes())
    assert len(frames) == 6


@pytest.mark.parametrize("panel", [False, True])
def test_replay_is_burned_in_at_the_right_time_with_audio(tmp_path, monkeypatch, panel):
    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        pytest.skip("FFmpeg unavailable")
    from mymio_heart import studio_clip_chat
    def read(folder, version):
        assert folder == tmp_path and version == CHAT["version"]
        return {"entries": ROWS}
    monkeypatch.setattr(studio_clip_chat, "read_chat", read)
    src, dest = tmp_path/"src.mp4", tmp_path/"clip.mp4"
    subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=4",
                    "-f", "lavfi", "-i", "sine=d=4", "-c:v", "libx264", "-threads:v", "1", "-c:a", "aac", src], check=True)
    panels = [SCREEN]
    if panel:
        panels.append(dict(source="chat", x=0, y=0, w=0.4, h=1))
    spec = plan(format="landscape", chat=CHAT, panels=panels)
    render.render_clip(src, {"duration":4, "has_audio":True}, dest, spec, 1, threading.Event(), lambda *_: None)
    def brightness(time, side):
        data = subprocess.check_output([ffmpeg, "-v", "error", "-ss", str(time), "-i", dest, "-frames:v", "1",
            "-vf", f"crop=640:720:{side*640}:0", "-pix_fmt", "gray", "-f", "rawvideo", "-"])
        return sum(v > 100 for v in data)
    # Recording second 1.1 plus 400ms chat delay minus the half-second trim.
    assert brightness(0.8, int(not panel)) < 20
    assert brightness(1.2, int(not panel)) > 200
    assert brightness(1.8, int(panel)) < 20
    audio = subprocess.check_output([ffmpeg, "-v", "error", "-i", dest, "-map", "0:a", "-ar", "16000",
                                     "-ac", "1", "-f", "s16le", "-"])
    assert len(audio) / 32000 == pytest.approx(2, abs=1/30)

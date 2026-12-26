"""Measure actual decoded picture and sound, including cuts between keyframes."""
import array
import io
import json
import struct
import subprocess
import threading
import wave

import pytest
from fastapi.testclient import TestClient

from mymio_heart import studio_clip_preview, studio_clip_render, studio_video
from mymio_heart.app import create_app
from mymio_heart.studio_video_media import inspect_source
from mymio_heart.voice_import_source import ffmpeg_tool


@pytest.fixture
def ffmpeg():
    tool = ffmpeg_tool("ffmpeg", required=False)
    if not tool:
        pytest.skip("FFmpeg is not installed.")
    return tool


def recording(ffmpeg, path, audio_filter, rate=48000):
    # Two simultaneous flashes and tone bursts. One long GOP makes the cut a real seek.
    subprocess.run([
        ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=black:s=160x90:r=30:d=4",
        "-f", "lavfi", "-i", f"aevalsrc='if(between(mod(t,2),1,1.10),0.6*sin(2*PI*880*t),0)':s={rate}:d=4",
        "-vf", "drawbox=c=white:t=fill:enable='between(mod(t,2),1,1.10)'", "-af", audio_filter,
        "-c:v", "libx264", "-threads:v", "1", "-bf", "3", "-g", "120", "-sc_threshold", "0",
        "-c:a", "aac", path,
    ], check=True)


def events(samples, rate, threshold):
    onsets = []
    last = -rate
    for i, sample in enumerate(samples):
        if abs(sample) > threshold:
            if i - last > rate / 4:
                onsets.append(i / rate)
            last = i
    return onsets


def decoded_events(ffmpeg, output):
    base = [ffmpeg, "-v", "error", "-i", output]
    picture = subprocess.check_output([*base, "-an", "-vf", "scale=2:2", "-pix_fmt", "gray",
                                       "-f", "rawvideo", "-"])
    audio = subprocess.check_output([*base, "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"])
    return events(picture[::4], 30, 128), events(array.array("h", audio), 48000, 2000)


@pytest.mark.parametrize("suffix,rate", [(".mp4", 48000), (".ts", 44100)])
def test_packet_gaps_do_not_pull_audio_ahead_of_flashes(tmp_path, ffmpeg, suffix, rate):
    original = tmp_path / ("capture" + suffix)
    recording(ffmpeg, original, "aselect='not(between(mod(t,2),0.30,0.36))'", rate)
    source = tmp_path / "source.media"
    with studio_video.recording_output(source, original.name) as stream:
        stream.write(original.read_bytes())
    meta = inspect_source(source)
    start, end = 0.212, 3.712
    spec = studio_clip_render.ClipRender(start=start, end=end, format="landscape",
        scenes=[dict(start=start, end=end)], panels=[dict(source="screen", x=0, y=0, w=1, h=1)])
    review, exported = tmp_path / "review.mp4", tmp_path / "published.mp4"
    args = (1, threading.Event(), lambda *_: None)
    studio_clip_preview._encode(tmp_path, review, spec, True, *args)
    studio_clip_render.render_clip(source, meta, exported, spec, *args)
    for output in (review, exported):
        flashes, tones = decoded_events(ffmpeg, output)
        assert len(flashes) == len(tones) == 2
        assert tones == pytest.approx(flashes, abs=1/30)
        assert tones[1] - tones[0] == pytest.approx(2, abs=0.005)
        info = inspect_source(output)
        assert info["video_codec"] == "h264"
        assert info["audio_tracks"][0]["codec"] == "aac"
        assert info["audio_tracks"][0]["sample_rate"] == 48000
        assert info["duration"] == pytest.approx(end - start, abs=1/30)


def test_listen_to_track_preserves_late_start(tmp_path, ffmpeg):
    original = tmp_path / "delayed.mp4"
    recording(ffmpeg, original, "atrim=start=0.5")
    with TestClient(create_app(tmp_path / "data")) as client:
        source = client.post("/api/studio/video/clip-recordings", params={"name": original.name},
                             content=original.read_bytes()).json()
        url = f"/api/studio/video/sources/{source['id']}/audio-preview"
        response = client.get(url, params={"track": 0, "start": 0.2})
        assert response.status_code == 200
        with wave.open(io.BytesIO(response.content)) as wav:
            samples = array.array("h", wav.readframes(wav.getnframes()))
            assert events(samples, wav.getframerate(), 2000) == pytest.approx([0.8, 2.8], abs=0.015)


def test_damaged_composition_times_warn_on_import_and_reopen_without_rewriting(tmp_path, ffmpeg):
    # Simulate a broken MP4 remux with a huge negative composition offset.
    # Normal frame reordering in the same H.264 file must not raise a warning.
    path = tmp_path / "capture.mp4"
    recording(ffmpeg, path, "anull")
    assert not inspect_source(path).get("timing_warning")
    data = bytearray(path.read_bytes())
    ctts = data.index(b"ctts")
    data[ctts + 4] = 1  # signed composition offsets
    struct.pack_into(">i", data, ctts + 32, -1_000_000)
    with TestClient(create_app(tmp_path / "data")) as client:
        result = client.post("/api/studio/video/clip-recordings", params={"name": path.name}, content=bytes(data))
        assert result.status_code == 201
        source = result.json()
        assert "timestamps" in source["timing_warning"]
        folder = tmp_path / "data" / "studio-video" / "sources" / source["id"]
        meta = folder / "source.json"
        for key in ("video_codec", "timing_warning"):
            del source[key]
        meta.write_text(json.dumps(source), encoding="utf-8")
        reopened = client.get("/api/studio/video/sources/" + source["id"]).json()
        assert "timestamps" in reopened["timing_warning"]
        assert reopened["video_codec"] == "h264"
        assert json.loads(meta.read_text("utf-8")) == source
        assert (folder / "source.media").read_bytes() == data

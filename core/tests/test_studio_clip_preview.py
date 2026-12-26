import subprocess
import threading
import time

from fastapi.testclient import TestClient
import pytest

from mymio_heart import studio_clip_preview as preview
from mymio_heart.app import create_app
from mymio_heart.studio_video_media import inspect_source
from mymio_heart.voice_import_source import ffmpeg_tool, ImportCancelled


BASE = "/api/studio/video"


def _finished(client, response):
    assert response.status_code == 202, response.text
    for _ in range(400):
        job = client.get("/api/jobs/" + response.json()["id"]).json()
        if job["status"] == "complete":
            return job["result"]
        assert job["status"] in ("running", "queued"), job
        time.sleep(0.05)
    pytest.fail("Clip preview timed out")


def _upload(client, tmp_path, ffmpeg, audio, extension):
    src = tmp_path / ("stream" + extension)
    command = [ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=red:s=1600x900:r=12:d=3"]
    if audio:
        command += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=3",
                    "-f", "lavfi", "-i", "sine=f=500:r=48000:d=3",
                    "-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:a", "aac" if extension == ".ts" else "flac"]
    subprocess.run([*command, "-vf", "drawbox=c=blue:t=fill:enable='gte(t,1)'",
                    "-c:v", "libx264", "-threads:v", "1", src], check=True)
    response = client.post(BASE + "/clip-recordings", params={"name": src.name}, content=src.read_bytes())
    assert response.status_code == 201, response.text
    return BASE + "/sources/" + response.json()["id"]


@pytest.mark.parametrize("extension,audio", [(".mkv", True), (".mkv", False), (".ts", True), (".ts", False)])
def test_compatible_range_preview_uses_selected_track_and_reuses_cache(tmp_path, monkeypatch, extension, audio):
    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        pytest.skip("FFmpeg is not installed.")
    with TestClient(create_app(tmp_path / "data")) as client:
        source = _upload(client, tmp_path, ffmpeg, audio, extension)
        url = source + "/clip-preview"
        spec = dict(start=1.25, end=2.25, audio_track=int(audio))
        for bad in (dict(start=1.5, end=0), dict(start=0, end=400), dict(start=0, end=5),
                    {**spec, "audio_track": 3}, {**spec, "file": "other.mp4"}):
            assert client.post(url, json=bad).status_code in (400, 422)
        assert client.get(url + "/source.media").status_code == 404
        headers = {"x-mymio-request-id": "2" * 32}
        submitted = client.post(url, json=spec, headers=headers)
        result = _finished(client, submitted)
        assert client.post(url, json=spec, headers=headers).json()["id"] == submitted.json()["id"]
        assert result["offset"] == spec["start"]
        assert result["end"] == spec["end"]
        assert result["audio_track"] == spec["audio_track"]
        path = result["preview_url"]
        chunk = client.get(path, headers={"Range": "bytes=0-31"})
        assert chunk.status_code == 206
        assert chunk.headers["content-type"] == "video/mp4" and b"ftyp" in chunk.content[:16]
        output = tmp_path / "preview.mp4"
        output.write_bytes(client.get(path).content)
        info = inspect_source(output)
        assert (info["width"], info["height"]) == (1280, 720)
        assert info["duration"] == pytest.approx(1, abs=0.1)
        assert info["has_audio"] == audio
        # The chosen range begins after the switch to blue.
        first = subprocess.check_output([ffmpeg, "-v", "error", "-i", output, "-frames:v", "1",
                                         "-vf", "crop=4:4", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])
        assert first[0] < 20 and first[2] > 200
        if audio:
            pcm = subprocess.check_output([ffmpeg, "-v", "error", "-i", output, "-map", "0:a:0", "-ac", "1",
                                           "-ar", "16000", "-f", "s16le", "-"])
            assert any(pcm), "Track two has a tone, whereas track one is silent"
            other = _finished(client, client.post(url, json={**spec, "audio_track": 0}))
            assert other["preview_url"] != path
        monkeypatch.setattr(preview, "_encode", lambda *args: pytest.fail("A cached preview encoded twice"))
        assert _finished(client, client.post(url, json=spec)) == result
        assert client.delete(source).status_code == 200
        assert client.get(path).status_code == 404


def test_preview_cancel_does_not_publish_partial_mp4(tmp_path, monkeypatch):
    path = tmp_path / "saved.mp4"
    stop = threading.Event()

    def interrupt(command, *, cwd, cancel, **kwargs):
        (preview.Path(cwd) / "preview.mp4").write_bytes(b"incomplete")
        assert cancel is stop
        stop.set()

    monkeypatch.setattr(preview, "ffmpeg_tool", lambda _: "ffmpeg")
    monkeypatch.setattr(preview, "run_process", interrupt)
    with pytest.raises(ImportCancelled):
        preview._encode(tmp_path, path, preview.Preview(start=1, end=2), True, 2, stop, print)
    assert not list(tmp_path.iterdir())


def test_preview_cache_bounded_by_space_and_count(tmp_path, monkeypatch):
    monkeypatch.setattr(preview, "MAX_BYTES", 5)
    monkeypatch.setattr(preview, "MAX_PREVIEWS", 2)
    for i in range(5):
        (tmp_path / f"{i}.mp4").write_bytes(b"xx")
    keep = tmp_path / "2.mp4"
    preview._prune(tmp_path, keep)
    assert keep.exists() and len(list(tmp_path.glob("*.mp4"))) == 2
    keep.write_bytes(b"xxxxx")
    preview._prune(tmp_path, keep)
    assert list(tmp_path.glob("*.mp4")) == [keep]

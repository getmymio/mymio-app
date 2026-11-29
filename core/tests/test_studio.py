import io
import asyncio
import shutil
import subprocess
import time
import wave
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from fastapi import HTTPException, Request, UploadFile

from mymio_heart.app import create_app
from mymio_heart.studio import export_video


def put_voice(store, identifier="voice"):
    path = store.file("audio", identifier, "wav")
    with wave.open(str(path), "wb") as stream:
        stream.setnchannels(1)
        stream.setsampwidth(2)
        stream.setframerate(24000)
        stream.writeframes(b"\x00\x00" * 12000)


def test_export_rejects_missing_voice_bad_range_and_missing_captions(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        put_voice(client.app.state.store)
        for values, status in [({"audio_id": "missing"}, 404), ({"audio_id": "../escape"}, 400),
                               ({"audio_id": "voice", "trim_start": "4", "trim_end": "2"}, 400),
                               ({"audio_id": "voice", "trim_start": "nan"}, 400),
                               ({"audio_id": "voice", "burn_captions": "true"}, 400)]:
            response = client.post("/api/studio/export", data=values, files={"video": ("clip.mp4", b"invalid", "video/mp4")})
            assert response.status_code == status, response.text
        assert not (tmp_path / "video").exists()


@pytest.mark.parametrize("with_captions", [False, True])
@pytest.mark.parametrize("request_id", [None, "1" * 32])
def test_real_video_export_adds_voiceover_and_does_not_replace_source(tmp_path, monkeypatch, with_captions, request_id):
    # Exercise the real encoder, not a mirror of the argument-building code.
    import imageio_ffmpeg
    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    video = tmp_path / "original.mp4"
    subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(video)], check=True, capture_output=True)
    original = video.read_bytes()
    # Production uses bootstrap's PATH-pinned FFmpeg. Map only that executable.
    real_exec = __import__("asyncio").create_subprocess_exec
    async def mapped(*args, **kwargs):
        return await real_exec(ffmpeg if args[0] == "ffmpeg" else args[0], *args[1:], **kwargs)
    monkeypatch.setattr("mymio_heart.studio.shutil.which", lambda _: ffmpeg)
    monkeypatch.setattr("mymio_heart.studio.asyncio.create_subprocess_exec", mapped)
    with TestClient(create_app(tmp_path / "data")) as client:
        put_voice(client.app.state.store)
        if with_captions:
            client.app.state.store.file("audio", "voice", "srt").write_text("1\n00:00:00,000 --> 00:00:00,600\nCześć, twoja historia!\n", encoding="utf-8")
        fields = {"audio_id": "voice", "trim_start": "0.1", "trim_end": "0.8", "burn_captions": str(with_captions).lower()}
        if request_id:
            fields["request_id"] = request_id
        response = client.post("/api/studio/export", data=fields, files={"video": ("clip.mp4", original, "video/mp4")})
        assert response.status_code == 202, response.text
        identifier = response.json()["id"]
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            job = client.get(f"/api/jobs/{identifier}").json()
            if job["status"] in ("complete", "failed"):
                break
            time.sleep(.05)
        assert job["status"] == "complete", job
        assert job["progress"] == 100
        if request_id:
            receipt = client.get(f"/api/studio/export-requests/{request_id}").json()
            assert receipt["state"] == "accepted" and receipt["job"]["id"] == identifier
            assert receipt["job"]["request_id"] == request_id
        result = client.get(job["result"]["video_url"])
        assert result.status_code == 200 and len(result.content) > 1000
        assert result.headers["content-type"] == "video/mp4"
        rendered = tmp_path / "check.mp4"
        rendered.write_bytes(result.content)
        probe = subprocess.run([ffmpeg, "-i", str(rendered), "-f", "null", "-"], capture_output=True, text=True)
        assert probe.returncode == 0 and "Audio: aac" in probe.stderr and "Video: h264" in probe.stderr
        if with_captions:
            frame = subprocess.run([ffmpeg, "-v", "error", "-ss", "0.3", "-i", str(rendered), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True, check=True).stdout
            assert max(frame[::3]) > 150, "The white caption pixels must be present on the blue source video."
        assert video.read_bytes() == original
        assert not (tmp_path / "data/video" / identifier / "source.media").exists()


async def until(predicate):
    async with asyncio.timeout(5):
        while not predicate():
            await asyncio.sleep(0.01)


class CompletedEncoder:
    def __init__(self):
        self.returncode = None

    async def communicate(self):
        self.returncode = 0
        return None, b""


def fake_encoder(monkeypatch):
    async def spawn(*command, **kwargs):
        Path(command[-1]).write_bytes(b"Fixture encoded video, never decoded")
        return CompletedEncoder()

    monkeypatch.setattr("mymio_heart.studio.shutil.which", lambda _: "fixture-ffmpeg")
    monkeypatch.setattr("mymio_heart.studio.asyncio.create_subprocess_exec", spawn)


def test_export_reserves_admission_before_waiting_for_upload(tmp_path, monkeypatch):
    fake_encoder(monkeypatch)
    with TestClient(create_app(tmp_path)) as client:
        put_voice(client.app.state.store)

        async def scenario():
            entered, release = asyncio.Event(), asyncio.Event()

            class SlowUpload(UploadFile):
                async def read(self, size=-1):
                    entered.set()
                    await release.wait()
                    return self.file.read(size)

            request = Request({"type": "http", "app": client.app})
            upload = SlowUpload(file=io.BytesIO(b"First video"), filename="first.mp4")
            first = asyncio.create_task(export_video(request, upload, "voice"))
            await entered.wait()
            assert not client.app.state.store.data["jobs"]
            try:
                with pytest.raises(HTTPException) as rejected:
                    await export_video(request, UploadFile(file=io.BytesIO(b"Second video")), "voice")
                assert rejected.value.status_code == 409
            finally:
                release.set()
            job = await first
            await until(lambda: job["status"] == "complete")
            assert job["progress"] == 100
            assert not client.app.state.video_export_active
            assert upload.file.closed
            assert len(client.app.state.store.data["jobs"]) == 1

        client.portal.call(scenario)


def test_failed_upload_releases_admission_and_removes_temporary_files(tmp_path, monkeypatch):
    fake_encoder(monkeypatch)
    monkeypatch.setattr("mymio_heart.studio.MAX_VIDEO_BYTES", 4)
    with TestClient(create_app(tmp_path)) as client:
        put_voice(client.app.state.store)
        failed = client.post("/api/studio/export", data={"audio_id": "voice"}, files={"video": ("large.mp4", b"too large", "video/mp4")})
        assert failed.status_code == 413
        assert not client.app.state.video_export_active
        assert client.app.state.store.data["jobs"] == []
        assert list((tmp_path / "video").iterdir()) == []
        accepted = client.post("/api/studio/export", data={"audio_id": "voice"}, files={"video": ("small.mp4", b"okay", "video/mp4")})
        assert accepted.status_code == 202
        client.portal.call(until, lambda: client.app.state.store.find("jobs", accepted.json()["id"])["status"] == "complete")


def test_cancel_during_encoder_launch_joins_handle_and_reaps_owned_child(tmp_path, monkeypatch):
    real_spawn = asyncio.create_subprocess_exec
    processes = []
    gate = asyncio.Event()

    async def spawn(*command, **kwargs):
        process = await real_spawn(sys.executable, "-u", "-c", "import time; time.sleep(60)", **kwargs)
        processes.append(process)
        await gate.wait()
        return process

    monkeypatch.setattr("mymio_heart.studio.shutil.which", lambda _: "fixture-ffmpeg")
    monkeypatch.setattr("mymio_heart.studio.asyncio.create_subprocess_exec", spawn)
    with TestClient(create_app(tmp_path)) as client:
        put_voice(client.app.state.store)
        response = client.post("/api/studio/export", data={"audio_id": "voice"}, files={"video": ("clip.mp4", b"Fixture", "video/mp4")})
        assert response.status_code == 202
        task = next(task for task in client.app.state.tasks if task.get_coro().__name__ == "render")
        try:
            client.portal.call(until, lambda: bool(processes))
            client.portal.call(task.cancel)
            client.portal.call(asyncio.sleep, 0.02)
            client.portal.call(task.cancel)
            assert processes[0].returncode is None
            assert client.app.state.video_export_active
            blocked = client.post("/api/studio/export", data={"audio_id": "voice"}, files={"video": ("second.mp4", b"Next", "video/mp4")})
            assert blocked.status_code == 409
        finally:
            client.portal.call(task.cancel)
            client.portal.call(gate.set)

            async def stopped():
                with pytest.raises(asyncio.CancelledError):
                    await task

            client.portal.call(stopped)
        assert processes[0].returncode is not None
        assert not client.app.state.processes
        assert not client.app.state.video_export_active
        assert client.get(f"/api/jobs/{response.json()['id']}").json()["status"] == "failed"
        assert not list((tmp_path / "video").rglob("source.media"))


def test_job_save_failure_cleans_upload_and_releases_admission(tmp_path, monkeypatch):
    fake_encoder(monkeypatch)
    with TestClient(create_app(tmp_path)) as client:
        put_voice(client.app.state.store)
        original = client.app.state.store.save

        def unavailable():
            raise OSError("Fixture storage failure")

        monkeypatch.setattr(client.app.state.store, "save", unavailable)
        with pytest.raises(OSError):
            client.post("/api/studio/export", data={"audio_id": "voice"}, files={"video": ("clip.mp4", b"Fixture", "video/mp4")})
        assert client.app.state.store.data["jobs"] == []
        assert not client.app.state.video_export_active
        assert list((tmp_path / "video").iterdir()) == []
        monkeypatch.setattr(client.app.state.store, "save", original)


def test_cancel_before_export_worker_starts_cleans_its_upload(tmp_path, monkeypatch):
    fake_encoder(monkeypatch)
    with TestClient(create_app(tmp_path)) as client:
        put_voice(client.app.state.store)
        create = asyncio.create_task

        def cancel_render(coroutine, *args, **kwargs):
            task = create(coroutine, *args, **kwargs)
            if coroutine.__name__ == "render":
                task.cancel()
            return task

        monkeypatch.setattr("mymio_heart.studio.asyncio.create_task", cancel_render)
        result = client.post("/api/studio/export", data={"audio_id": "voice"}, files={"video": ("clip.mp4", b"Fixture", "video/mp4")})
        assert result.status_code == 202
        client.portal.call(until, lambda: client.app.state.store.find("jobs", result.json()["id"])["status"] == "failed")
        assert not client.app.state.video_export_active
        assert not list((tmp_path / "video").rglob("source.media"))

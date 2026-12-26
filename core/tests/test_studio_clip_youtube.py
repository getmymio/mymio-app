import json
from pathlib import Path
import subprocess
from types import SimpleNamespace
import threading

from fastapi.testclient import TestClient
import pytest

from mymio_heart import studio_clip_youtube as yt
from mymio_heart.app import create_app
from mymio_heart.voice_import_source import ImportCancelled, MediaToolError
from test_studio_clip_farm import BASE, finish

VIDEO = "aBc123-_456"
URL = f"https://www.youtube.com/watch?v={VIDEO}"
ENDPOINT = BASE + "/clip-youtube"


@pytest.mark.parametrize("url", [
    URL, f"youtu.be/{VIDEO}?si=ignored", f"youtube.com/shorts/{VIDEO}",
    f"https://m.youtube.com/live/{VIDEO}?t=10", URL + "&list=ignored&index=3",
])
def test_single_link_only(url):
    assert yt.YouTubeImport(url=url).url == URL


@pytest.mark.parametrize("body", [
    {"url": "file:///path"}, {"url": "https://youtube.com.fake/watch?v=" + VIDEO},
    {"url": "https://user@youtu.be/" + VIDEO}, {"url": "https://youtube.com/playlist?list=x"},
    {"url": "https://youtube.com/@channel"}, {"url": URL + "&v=" + VIDEO},
    {"url": "youtu.be/-f"}, {"url": URL, "start": 12, "end": 12},
    {"url": URL, "start": -1}, {"url": URL, "start": 1, "end": 14402},
    {"url": URL, "quality": "--exec"}, {"url": URL, "cookies": "whatever"},
])
def test_invalid_inputs(body):
    with pytest.raises(ValueError):
        yt.YouTubeImport(**body)


@pytest.fixture
def remote(monkeypatch):
    state = SimpleNamespace(duration=72, calls=[], payload=b"fake", actual=72)

    def inspect(python, url, *, cancel):
        assert url == URL
        return dict(title="Demo / stream", duration=state.duration, video_id=VIDEO, url=URL)

    def download(args, **kw):
        state.calls.append(args)
        assert args[-2:] == ["--", URL]
        assert "--ignore-config" in args and "--no-playlist" in args
        assert "--no-plugin-dirs" in args and "--abort-on-unavailable-fragments" in args
        assert "ignored" not in str(args)
        assert kw["cancel"]
        folder = Path(kw["cwd"])
        (folder / "recording.mp4").write_bytes(state.payload)
        kw["check_running"]()
        return f"clip-id:{VIDEO}\n"

    monkeypatch.setattr(yt, "downloader_python", lambda store: "python")
    monkeypatch.setattr(yt, "inspect_youtube", inspect)
    monkeypatch.setattr(yt, "run_process", download)
    monkeypatch.setattr(yt, "inspect_source", lambda path: dict(
        duration=state.actual, has_audio=True, width=1280, height=720, video_codec="h264", audio_tracks=[{}]))
    monkeypatch.setattr(yt, "ffmpeg_tool", lambda name: "ffmpeg")
    return state


def test_link_to_library_replay_and_reuse(tmp_path, remote):
    remote.actual = 24
    with TestClient(create_app(tmp_path / "heart")) as client:
        body = dict(url=f"https://youtu.be/{VIDEO}?si=ignored", start=48, quality="720p60")
        headers = {"X-Mymio-Request-Id": "a" * 32}
        submitted = client.post(ENDPOINT, json=body, headers=headers)
        result = finish(client, submitted)
        assert client.post(ENDPOINT, json=body, headers=headers).json()["id"] == submitted.json()["id"]
        sid = result["source_id"]
        meta = client.get(BASE + "/sources/" + sid).json()
        assert meta["youtube"]["start"] == 48 and meta["youtube"]["end"] == 72
        assert meta["youtube"]["video_id"] == VIDEO and meta["youtube"]["quality"] == "720p60"
        assert "ignored" not in str(meta) and "/" not in meta["name"]
        assert client.get(meta["media_url"]).content == remote.payload
        assert finish(client, client.post(ENDPOINT, json={**body, "url": URL}))["source_id"] == sid
        assert len(remote.calls) == 1
        command = remote.calls[0]
        assert "--force-keyframes-at-cuts" in command and "--download-sections" in command
        assert "res:720" in str(command)
        changed = finish(client, client.post(ENDPOINT, json={**body, "quality": "source"}))
        assert changed["source_id"] != sid


def test_first_time_install_and_prepare_can_reuse_import(tmp_path, remote, monkeypatch):
    from mymio_heart import studio_clip_week
    installed, prepared = [], []

    def python(store):
        if not installed:
            raise ValueError("not installed")
        return "python"

    async def install(store, control, progress):
        assert not control["cancel"].is_set()
        progress("Preparing the downloader", None)
        installed.append(store.root)

    def prepare(store, source_id, stop, report):
        assert (store.root / "studio-video" / "sources" / source_id / "source.media").is_file()
        report(70, "Rendering")
        prepared.append(source_id)
        return dict(prepared=2, message="Two clips ready.")

    monkeypatch.setattr(yt, "downloader_python", python)
    monkeypatch.setattr(yt, "ensure_downloader", install)
    monkeypatch.setattr(studio_clip_week, "prepare_source", prepare)
    with TestClient(create_app(tmp_path / "heart")) as client:
        result = finish(client, client.post(ENDPOINT, json={"url": URL}))
        assert not prepared and len(installed) == 1
        next_job = finish(client, client.post(ENDPOINT, json={"url": URL, "prepare": True}))
        assert next_job["reused"] and next_job["prepared"] == 2
        assert next_job["source_id"] == result["source_id"]
        assert len(remote.calls) == 1 and prepared == [result["source_id"]]


def run(tmp_path, **opts):
    return yt.import_youtube(SimpleNamespace(root=tmp_path), "a"*32, yt.YouTubeImport(url=URL, **opts),
                             threading.Event(), lambda *args: None)


def test_whole_synthetic_video_detects_audio_and_stores_metadata(tmp_path, remote, monkeypatch):
    from mymio_heart.studio_video_media import inspect_source, ffmpeg_tool
    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        pytest.skip("FFmpeg required")
    fixture = tmp_path / "test.mp4"
    subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "testsrc2=duration=2:size=320x180:rate=12",
                    "-f", "lavfi", "-i", "anullsrc=d=2", "-c:v", "libx264", "-threads", "1",
                    "-c:a", "aac", fixture], check=True)
    remote.payload, remote.duration = fixture.read_bytes(), 2
    monkeypatch.setattr(yt, "inspect_source", inspect_source)
    result = run(tmp_path)
    assert "--download-sections" not in remote.calls[0]
    folder = tmp_path / "studio-video" / "sources" / result["source_id"]
    meta = json.loads((folder / "source.json").read_text("utf8"))
    assert meta["has_audio"] and meta["height"] == 180 and meta["duration"] == pytest.approx(2, abs=.1)
    assert (folder / "source.media").read_bytes() == remote.payload


def test_reject_unfinished_or_out_of_bounds_before_download(tmp_path, remote, monkeypatch):
    for params in [dict(start=72), dict(end=73)]:
        with pytest.raises(yt.ClipError, match="range"):
            run(tmp_path, **params)
    remote.duration = 14401
    with pytest.raises(yt.ClipError, match="four hours"):
        run(tmp_path)
    monkeypatch.setattr(yt, "inspect_youtube", lambda *a, **kw: (_ for _ in ()).throw(ValueError("Live streams")))
    with pytest.raises(yt.ClipError, match="finished"):
        run(tmp_path)
    assert not remote.calls


@pytest.mark.parametrize("reason", ["length", "space", "cancel", "private", "size", "wrong-id"])
def test_failed_download_keeps_no_partials(tmp_path, remote, monkeypatch, reason):
    def interrupt(args, **kw):
        (Path(kw["cwd"]) / "recording.mp4").write_bytes(b"partial")
        if reason == "cancel":
            raise ImportCancelled()
        if reason == "wrong-id":
            return "clip-id:different"
        raise MediaToolError("source_access_required", "secret cookie=bad")

    if reason == "length":
        remote.actual = 60
    elif reason == "space":
        monkeypatch.setattr(yt.shutil, "disk_usage", lambda path: SimpleNamespace(free=1))
    elif reason == "size":
        monkeypatch.setattr(yt.farm, "LIMIT", 2)
    else:
        monkeypatch.setattr(yt, "run_process", interrupt)
    with pytest.raises(ImportCancelled if reason == "cancel" else yt.ClipError) as error:
        run(tmp_path)
    assert "secret" not in str(error.value)
    assert not list((tmp_path / "studio-video" / "sources").glob("*"))

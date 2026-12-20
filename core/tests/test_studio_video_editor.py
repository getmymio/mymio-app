import json
import subprocess
import threading
import time

import pytest
from fastapi.testclient import TestClient

from mymio_heart.studio_video import Caption, Interval
from mymio_heart.studio_video_media import make_srt, suggestions
from mymio_heart.voice_import_source import ffmpeg_tool


def test_caption_intersection_in_edit_order_and_passage_evidence():
    spans = [Interval(start=2, end=3), Interval(start=0, end=1)]
    text = make_srt(spans, [Caption(start=.5, end=2.5, text="Polska próba!")])
    assert "00:00:00,000 --> 00:00:00,500" in text and "00:00:01,500 --> 00:00:02,000" in text
    cues = [{"start": 0, "end": 5, "text": "First passage."}, {"start": 12, "end": 18, "text": "Can you hear that?"}]
    assert [item["title"] for item in suggestions(cues)] == [c["text"] for c in cues]


def wait_job(client, job):
    end = time.monotonic() + 30
    while time.monotonic() < end:
        item = client.get("/api/jobs/" + job["id"]).json()
        if item["status"] not in ("queued", "running"):
            return item
        time.sleep(.05)
    pytest.fail("Studio job did not settle")


def test_episode_audio_can_be_auditioned_without_cluttering_the_recording_picker(tmp_path):
    from mymio_heart.app import create_app
    from mymio_heart.studio_video import directory

    app = create_app(tmp_path / "data")
    source_id = "9" * 32
    with TestClient(app) as client:
        folder = directory(app.state.store, "sources", source_id)
        folder.mkdir(parents=True)
        media = b"managed WebM test payload"
        (folder / "source.media").write_bytes(media)
        (folder / "source.json").write_text(json.dumps({"id": source_id, "name": "Guest microphone.webm",
            "origin": "episode_track", "has_audio": True, "has_video": False, "audio_tracks": [], "duration": 2}), encoding="utf-8")
        audition = client.get(f"/api/studio/video/sources/{source_id}/media", headers={"Range": "bytes=0-6"})
        assert audition.status_code == 206
        assert audition.headers["content-type"] == "audio/webm"
        assert audition.content == media[:7]
        assert client.get("/api/studio/video/sources").json() == {"sources": []}


@pytest.mark.parametrize("audio,layout", [(True, "vertical"), (False, "square")])
def test_upload_and_real_out_of_order_video_edit(tmp_path, audio, layout):
    from mymio_heart.app import create_app

    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        pytest.skip("FFmpeg is not installed.")
    source = tmp_path / "video.mp4"
    args = [ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=red:s=160x90:r=20:d=1",
            "-f", "lavfi", "-i", "color=blue:s=160x90:r=20:d=1"]
    if audio:
        args += ["-f", "lavfi", "-i", "sine=f=420:r=48000:d=2"]
    args += ["-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]", "-map", "[v]"]
    if audio:
        args += ["-map", "2:a", "-c:a", "aac"]
    subprocess.run([*args, "-threads", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(source)], check=True)
    with TestClient(create_app(tmp_path / "data")) as client:
        created = client.post("/api/studio/video/sources", files={"file": ("replay.mp4", source.read_bytes())})
        assert created.status_code == 201, created.text
        meta = created.json()
        assert meta["has_audio"] == audio and meta["width"] == 160 and 1.99 <= meta["duration"] <= 2.01
        assert client.get("/api/studio/video/sources").json()["sources"] == [meta]
        assert meta["size_bytes"] == source.stat().st_size
        base = "/api/studio/video/sources/" + meta["id"]
        assert client.get(meta["media_url"], headers={"Range": "bytes=0-31"}).status_code == 206
        recognition = client.post(base + "/analyze", json={})
        assert recognition.status_code == (409 if audio else 400)
        if audio:
            assert recognition.json()["detail"]["code"] == "studio_whisper_setup"
        assert client.post(base + "/export", json={"ranges": [{"start": 1.9, "end": 2.4}]}).status_code == 400
        job = client.post(base + "/export", json={"format": layout,
            "ranges": [{"start": 1.3, "end": 1.7}, {"start": .1, "end": .6}],
            "captions": [{"start": .1, "end": .6, "text": "Czerwony"}, {"start": 1.3, "end": 1.7, "text": "Niebieski"}]})
        assert job.status_code == 202, job.text
        result = wait_job(client, job.json())
        assert result["status"] == "complete", result
        shot = result["result"]
        assert shot["duration"] == pytest.approx(.9)
        assert shot["source_id"] == meta["id"]
        assert shot["ranges"] == [{"start": 1.3, "end": 1.7}, {"start": .1, "end": .6}]
        recording = tmp_path / "out.mp4"
        recording.write_bytes(client.get(shot["video_url"]).content)
        captions = client.get(shot["srt_url"]).text
        assert "00:00:00,000 --> 00:00:00,400\nNiebieski" in captions.replace("\r", "")
        assert "00:00:00,400 --> 00:00:00,900\nCzerwony" in captions.replace("\r", "")
        for timestamp, rgb_channel in [(".2", 2), (".6", 0)]:
            pixels = subprocess.run([ffmpeg, "-v", "error", "-ss", "0"+timestamp, "-i", str(recording),
                "-vf", "crop=2:2:(iw-2)/2:(ih-2)/2", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                capture_output=True, check=True).stdout
            assert len(pixels) == 12 and pixels[rgb_channel] > 180 and pixels[2-rgb_channel] < 25
        from mymio_heart.studio_video_media import inspect_source
        probe = inspect_source(recording)
        assert probe["width"] == 720 and probe["height"] == (1280 if layout == "vertical" else 720)
        assert probe["has_audio"] == audio and abs(probe["duration"] - .9) < .12
        revised = client.post(base + "/export", json={"format": layout,
            "ranges": [{"start": 1.3, "end": 1.7}, {"start": .1, "end": .6}],
            "captions": [{"start": 1.3, "end": 1.7, "text": "Edited caption"}]}).json()
        revision = wait_job(client, revised)["result"]
        assert revision["reused_video"] and not shot["reused_video"]
        assert client.get(revision["video_url"]).content == recording.read_bytes()
        assert "Edited caption" in client.get(revision["srt_url"]).text
        assert "Edited caption" not in client.get(shot["srt_url"]).text
        assert client.delete(base).status_code == 200
        assert client.get(meta["media_url"]).status_code == 404
        assert client.get("/api/studio/video/sources").json() == {"sources": []}
        assert client.get(shot["video_url"]).status_code == 200


def test_cancel_keeps_source_and_releases_export_slot(tmp_path, monkeypatch):
    from mymio_heart.app import create_app
    from mymio_heart import studio_video
    from mymio_heart.voice_import_source import ImportCancelled

    monkeypatch.setattr(studio_video, "inspect_source", lambda _: {"duration": 8, "width": 320, "height": 180, "has_audio": True})
    started = threading.Event()
    def blocked_render(source, meta, folder, payload, threads, stop, report):
        report(15, "Encoding cut 1 of 1.")
        started.set()
        assert stop.wait(5)
        raise ImportCancelled()
    monkeypatch.setattr(studio_video, "render", blocked_render)
    with TestClient(create_app(tmp_path)) as client:
        source = client.post("/api/studio/video/sources", files={"file": ("demo.mp4", b"source")}).json()
        url = "/api/studio/video/sources/" + source["id"]
        selection = {"ranges": [{"start": 1, "end": 2}]}
        job = client.post(url+"/export", json=selection).json()
        assert started.wait(5)
        assert client.delete(url).status_code == 409
        assert client.post(url+"/export", json=selection).status_code == 409
        client.post("/api/studio/video/jobs/"+job["id"]+"/cancel").raise_for_status()
        assert wait_job(client,job)["status"] == "cancelled"
        assert client.get(source["media_url"]).content == b"source"
        assert client.delete(url).status_code == 200
        assert not (tmp_path/"studio-video"/"exports"/job["id"]).exists()


def test_source_container_and_silent_audio_are_checked(tmp_path):
    from mymio_heart.app import create_app
    with TestClient(create_app(tmp_path)) as client:
        for name, data in [("broken.mp4", b"no video"), ("list.m3u8", b"#EXTM3U"), ("empty.webm", b"")]:
            response = client.post("/api/studio/video/sources", files={"file": (name, data)})
            assert response.status_code == 400
        assert not list((tmp_path/"studio-video"/"sources").glob("*"))


@pytest.mark.parametrize("format_name", ["vertical", "square"])
def test_social_fill_keeps_selected_side_in_real_export(tmp_path, format_name):
    from mymio_heart.app import create_app

    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        pytest.skip("FFmpeg is not installed.")
    path = tmp_path / "three-zones.mp4"
    subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=red:s=480x90:r=15:d=0.6",
                    "-vf", "drawbox=x=160:y=0:w=160:h=90:c=lime:t=fill,drawbox=x=320:y=0:w=160:h=90:c=blue:t=fill",
                    "-c:v", "libx264", "-threads", "1", str(path)], check=True)
    with TestClient(create_app(tmp_path / "data")) as client:
        source = client.post("/api/studio/video/sources", files={"file": (path.name, path.read_bytes())}).json()
        url = "/api/studio/video/sources/" + source["id"] + "/export"

        def sample(options):
            job = client.post(url, json={"format": format_name, "ranges": [{"start": 0, "end": .4}], **options}).json()
            job = wait_job(client, job)
            assert job["status"] == "complete", job
            result = job["result"]
            media = tmp_path / "pixels.mp4"
            media.write_bytes(client.get(result["video_url"]).content)
            frame = subprocess.run([ffmpeg, "-v", "error", "-i", str(media), "-frames:v", "1",
                "-vf", "format=rgb24,scale=3:3:flags=neighbor", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"],
                check=True, capture_output=True).stdout
            assert len(frame) == 27
            return [list(frame[p:p+3]) for p in range(0,len(frame),3)], result["reused_video"]

        fit, reused = sample({})
        assert not reused and max(fit[0]) < 12 and max(fit[-1]) < 12
        assert [max(range(3), key=fit[n].__getitem__) for n in (3,4,5)] == [0,1,2]
        for color, focus in enumerate(("left", "center", "right")):
            pixels, reused = sample({"framing":"fill","focus":focus})
            assert not reused
            assert all(rgb[color] > 220 and sum(rgb) - rgb[color] < 50 for rgb in pixels), (focus, pixels)
        _, reused = sample({"framing":"fill","focus":"right"})
        assert reused
        whole, reused = sample({"format":"source","framing":"fill","focus":"right"})
        assert not reused
        assert [max(range(3), key=whole[n].__getitem__) for n in (0,1,2)] == [0,1,2]
        _, reused = sample({"format":"source"})
        assert reused


@pytest.mark.parametrize("has_audio", [True, False])
def test_real_channel_pair_from_square_source_reuses_audio_timeline_and_caption_cache(tmp_path, has_audio):
    from mymio_heart.app import create_app
    from mymio_heart.studio_video_media import inspect_source

    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        pytest.skip("FFmpeg is not installed.")
    path = tmp_path / "session.mp4"
    cmd = [ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=red:s=180x180:r=25:d=2"]
    if has_audio:
        cmd += ["-f", "lavfi", "-i", "sine=f=440:r=48000:d=2", "-c:a", "aac"]
    subprocess.run([*cmd, "-vf", "drawbox=x=90:y=0:w=90:h=180:c=blue:t=fill",
                    "-c:v", "libx264", "-threads", "1", str(path)], check=True)
    with TestClient(create_app(tmp_path / "data")) as client:
        source = client.post("/api/studio/video/sources", files={"file":(path.name,path.read_bytes())}).json()
        edit = "/api/studio/video/sources/"+source["id"]+"/export"
        payload = {"ranges":[{"start":1,"end":1.6},{"start":0,"end":.4}], "format":"channel_pair",
                   "framing":"fill", "focus":"right", "captions":[{"start":0,"end":.4,"text":"Encore."}]}
        job = wait_job(client,client.post(edit,json=payload).json())
        assert job["status"] == "complete", job
        result = job["result"]
        assert result["duration"] == pytest.approx(1) and not result["reused_video"]
        assert "00:00:00,600 --> 00:00:01,000" in client.get(result["srt_url"]).text
        outputs, audio_tracks = [], []
        for field, filename, dims in [("video_url","session-landscape.mp4",(1280,720)),
                                      ("vertical_url","session-vertical.mp4",(720,1280))]:
            response = client.get(result[field])
            assert response.status_code == 200 and filename in response.headers["content-disposition"]
            video = tmp_path/filename
            video.write_bytes(response.content)
            meta = inspect_source(video)
            assert (meta["width"],meta["height"]) == dims and meta["has_audio"] == has_audio
            assert abs(meta["duration"] - 1) < .1
            # Landscape keeps square footage between pillarboxes, vertical punches in on the right.
            pixels = subprocess.run([ffmpeg,"-v","error","-i",video,"-frames:v","1","-vf",
                "format=rgb24,scale=8:1:flags=neighbor","-pix_fmt","rgb24","-f","rawvideo","-"],
                check=True,capture_output=True).stdout
            if field == "video_url":
                assert max(pixels[:3]) < 12 and pixels[6] > 185 and pixels[17] > 185 and max(pixels[-3:]) < 12
            else:
                assert pixels[0] > 185 and pixels[2] < 25
                assert all(pixels[p] > 185 for p in (8,11,14,17,20,23))
            outputs.append(video.read_bytes())
            if has_audio:
                audio_tracks.append(subprocess.run([ffmpeg,"-v","error","-i",video,"-map","0:a:0",
                    "-c:a","copy","-f","adts","-"], check=True,capture_output=True).stdout)
        if has_audio:
            assert audio_tracks[0] and audio_tracks[0] == audio_tracks[1]
        payload["captions"] = [{"start":0,"end":.4,"text":"Corrected."}]
        revised = wait_job(client,client.post(edit,json=payload).json())["result"]
        assert revised["reused_video"] and "Corrected." in client.get(revised["srt_url"]).text
        assert [client.get(revised[key]).content for key in ("video_url","vertical_url")] == outputs
        assert "Encore." in client.get(result["srt_url"]).text
        single = wait_job(client,client.post(edit,json={**payload,"format":"landscape"}).json())["result"]
        wide = tmp_path/"only-wide.mp4"
        wide.write_bytes(client.get(single["video_url"]).content)
        assert inspect_source(wide)["width"] == 1280 and "vertical_url" not in single


def test_landscape_crop_can_preserve_camera_at_top_or_bottom_of_tall_footage():
    from mymio_heart.studio_video_media import frame_filter
    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        pytest.skip("FFmpeg is not installed.")
    for anchor, channel in [("top", 0), ("bottom", 2)]:
        filters = "drawbox=x=0:y=90:w=90:h=90:c=blue:t=fill,"+frame_filter("landscape","fill",anchor)+",scale=1:1"
        pixel = subprocess.run([ffmpeg,"-v","error","-f","lavfi","-i","color=red:s=90x180",
            "-vf",filters,"-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"],check=True,capture_output=True).stdout
        assert pixel[channel] > 185 and pixel[2-channel] < 25

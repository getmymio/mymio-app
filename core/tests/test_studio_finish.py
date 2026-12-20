import base64
import shutil
import subprocess
from array import array
import threading

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from mymio_heart import studio_finish as finish
from mymio_heart.app import create_app
from mymio_heart.voice_import_source import ffmpeg_tool
from test_studio_video_editor import wait_job


@pytest.mark.parametrize("payload", [
    {"end": 5}, {"end": 0, "level": True}, {"end": 7, "steady": "unstable"},
    {"end": 5, "light": 1, "path": "file.mp4"}, {"end": 5, "contrast": 65},
    {"end": 6, "regions": [{"kind": "cover", "x": .9, "y": 0, "width": .2, "height": 1}]},
    {"end": 6, "regions": [{"kind": "patch", "x": 0, "y": 0, "width": .2, "height": 1}]},
    {"end": 8, "sound": "light", "detail": True}, {"end": 360.1, "sound": "restore"},
    {"end": 4, "light": float("nan")}, {"end": 5, "audio_track": -1, "level": True},
])
def test_invalid_finish_settings_rejected(payload):
    with pytest.raises(ValidationError):
        finish.Finish(**payload)


def test_peak_margin_and_unmeasurable_loudness():
    settings = finish.Finish(end=5, level=True)
    assert finish._level_gain(settings, {"lufs": -36, "true_peak": -1}) == 1
    assert finish._level_gain(settings, {"lufs": -25, "true_peak": -18}) == 9
    assert finish._level_gain(settings, {"lufs": -10, "true_peak": -.1}) == -6
    assert finish._meter('noise\n{"input_i":"-inf","input_tp":"-inf"}') is None
    assert finish._meter('noise\n{"input_i":"-15.04","input_tp":"-1.32"}') == {"lufs":-15.04,"true_peak":-1.32}


def test_eye_line_requires_a_single_stable_subject(monkeypatch):
    pytest.importorskip("scipy")
    from mymio_heart import studio_finish_face as face
    monkeypatch.setattr(face, "Detector", object)
    monkeypatch.setattr(face, "sample", lambda tool, path, at, detector: (.42, .35, .4 if at == 2 else .1, at))
    assert face.inspect("", "", 0, 6) == {"x": .42, "y": .35, "turns": [2]}
    monkeypatch.setattr(face, "sample", lambda *args: None)
    assert "issue" in face.inspect("", "", 0, 6)
    monkeypatch.setattr(face, "sample", lambda tool, path, at, detector: (.1*at, .35, .08, at))
    assert "issue" in face.inspect("", "", 0, 6)


@pytest.fixture
def movie(tmp_path):
    tool = ffmpeg_tool("ffmpeg", required=False)
    if not tool:
        pytest.skip("FFmpeg unavailable")
    sample = tmp_path/"sample.mp4"
    subprocess.run([tool, "-v", "error", "-nostdin", "-f", "lavfi", "-i",
                    "testsrc2=size=480x288:rate=24:duration=3", "-f", "lavfi", "-i",
                    "sine=duration=3:frequency=540:sample_rate=48000", "-threads", "1",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", sample], check=True)
    with TestClient(create_app(tmp_path/"data")) as client:
        upload = client.post("/api/studio/video/sources", files={"file": ("original.mp4", sample.read_bytes())})
        assert upload.status_code == 201, upload.text
        yield client, upload.json(), sample, tool


def test_finish_real_media_creates_an_editable_copy_and_keeps_the_original(movie, tmp_path):
    client, source, sample, tool = movie
    endpoint = "/api/studio/video/sources/" + source["id"] + "/finish"
    options = client.get("/api/studio/video/finish-options").json()
    args = {"start": .25, "end": 2.5, "light": 15, "warmth": 9, "contrast": 3, "saturation": 12,
            "eye_line": {"x": .4, "y": .36, "zoom": 16},
            "sound": "light", "level": True, "regions": [
                {"kind": "cover", "width": .3, "height": .25, "x": 0, "y": 0},
                {"kind": "soften", "width": .25, "height": .15, "x": .6, "y": .7},
                {"kind": "patch", "width": .11, "height": .13, "x": .42, "y": .4, "sample_x": .1, "sample_y": .6}]}
    headers = {"X-Mymio-Request-Id": "2"*32}
    start = client.post(endpoint, json=args, headers=headers)
    assert start.status_code == 202, start.text
    job = wait_job(client, start.json())
    assert job["status"] == "complete", job
    result = job["result"]["source"]
    assert result["id"] != source["id"] and result["has_audio"]
    assert (result["width"],result["height"]) == (480,288)
    assert result["duration"] == pytest.approx(2.25, abs=.06)
    assert result["finish"]["source_id"] == source["id"]
    assert result["finish"]["before"]["lufs"] < result["finish"]["after"]["lufs"]
    assert result["finish"]["after"]["true_peak"] < -1
    assert client.get(source["media_url"]).content == sample.read_bytes()
    assert client.post(endpoint, json=args, headers=headers).json()["id"] == job["id"]
    assert client.post(endpoint, json={**args,"end": 1.8}, headers=headers).status_code == 409
    assert len(client.get("/api/studio/video/sources").json()["sources"]) == 2
    copy = tmp_path/"copy.mp4"
    copy.write_bytes(client.get(result["media_url"]).content)
    pixels = subprocess.check_output([tool, "-v", "error", "-i", copy, "-vf", "crop=40:30:10:10",
                                      "-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "-"])
    assert len(pixels) == 1200 and max(pixels)-min(pixels) < 6
    if options["stabilization"]:
        started = client.post(endpoint, json={"end": 3, "steady":"steady"})
        assert started.status_code == 202, started.text
        stable = wait_job(client, started.json())
        assert stable["status"] == "complete", stable
        assert stable["result"]["source"]["finish"]["warnings"]
        assert stable["result"]["source"]["duration"] == pytest.approx(3, abs=.06)


def test_cancel_does_not_publish_a_partial_copy(movie, monkeypatch):
    client, source, _, _ = movie
    endpoint = "/api/studio/video/sources/" + source["id"] + "/finish"
    eye_line = endpoint.removesuffix("finish")+"eye-line"
    assert client.post(eye_line, json={"start":0,"end":4}).status_code == 400
    assert client.post(eye_line, json={"start":0,"end":2}).status_code == 409
    assert client.post(endpoint, json={"end": 4, "level": True}).status_code == 400
    assert client.post(endpoint, json={"end": 2, "level": True, "audio_track": 9}).status_code == 400
    entered = threading.Event()

    def delayed(*args, **kwargs):
        entered.set()
        assert kwargs["cancel"].wait(8)
        raise finish.ImportCancelled()

    monkeypatch.setattr(finish, "run_process", delayed)
    created = client.post(endpoint, json={"end": 2, "level": True})
    assert created.status_code == 202
    assert entered.wait(6)
    assert client.delete("/api/studio/video/sources/" + source["id"]).status_code == 409
    assert client.post("/api/studio/video/jobs/"+created.json()["id"]+"/cancel").status_code == 200
    assert wait_job(client, created.json())["status"] == "cancelled"
    assert [s["id"] for s in client.get("/api/studio/video/sources").json()["sources"]] == [source["id"]]
    assert not list((client.app.state.store.root/"studio-video"/"sources").glob("finish-*"))


def test_dialogue_replacement_uses_reviewed_audio_and_matches_timing(movie, tmp_path, monkeypatch):
    from mymio_heart import revoice_lipsync

    client, source, _, tool = movie
    endpoint = "/api/studio/video/sources/" + source["id"] + "/finish"
    line = tmp_path/"line.wav"
    subprocess.run([tool, "-v", "error", "-nostdin", "-f", "lavfi", "-i",
                    "sine=duration=1.1:frequency=900:sample_rate=24000", line], check=True)
    pickup = {"start": 1, "end": 2, "approved": True, "words": "Zmieniona linia.",
              "wav": base64.b64encode(line.read_bytes()).decode("ascii")}
    args = {"start": .25, "end": 2.75, "pickup": pickup}
    for bad in [{"approved": False}, {"words": " "}, {"start": 1.9}, {"end": 2.8}, {"wav": "?"*128}]:
        assert client.post(endpoint, json={**args, "pickup": {**pickup, **bad}}).status_code in (400, 422)
    created = client.post(endpoint, json=args)
    assert created.status_code == 202, created.text
    job = wait_job(client, created.json())
    assert job["status"] == "complete", job
    result = job["result"]["source"]
    edit = result["finish"]
    assert edit["controls"]["pickup"]["words"] == pickup["words"] and "wav" not in edit["controls"]["pickup"]
    assert edit["line_digest"] and edit["mouth_match"] is None
    copy = tmp_path/"replaced.mp4"
    copy.write_bytes(client.get(result["media_url"]).content)
    assert result["duration"] == pytest.approx(2.5, abs=.06)
    for t, expected in [(.3, 540), (1.1, 900), (2, 540)]:
        data = subprocess.check_output([tool, "-v", "error", "-ss", str(t), "-i", copy, "-t", "0.2",
                                        "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"])
        samples = array("h", data)
        assert sum(a < 0 <= b for a, b in zip(samples, samples[1:]))*5 == pytest.approx(expected, abs=15)

    pickup["face"] = {"x": .05, "y": .05, "width": .6, "height": .7}
    monkeypatch.setattr(revoice_lipsync, "available", lambda store: False)
    assert client.post(endpoint, json=args).status_code == 409
    monkeypatch.setattr(revoice_lipsync, "available", lambda store: True)

    def simulate(store, video, guide, output, mask, stop, update, *, output_audio):
        assert video == guide == output_audio and video != output
        assert (mask["start"], mask["end"]) == (.75, 1.75)
        shutil.copyfile(video, output)
        return {"frames": 25}

    monkeypatch.setattr(revoice_lipsync, "render", simulate)
    started = client.post(endpoint, json=args)
    assert started.status_code == 202, started.text
    job = wait_job(client, started.json())
    assert job["status"] == "complete", job
    assert job["result"]["source"]["finish"]["mouth_match"] == {"frames": 25}

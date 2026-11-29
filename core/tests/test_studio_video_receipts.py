from concurrent.futures import ThreadPoolExecutor
from threading import Event

from fastapi.testclient import TestClient

from mymio_heart import studio_video
from mymio_heart.app import create_app


def test_lost_studio_ack_reuses_job_before_and_after_restart(tmp_path, monkeypatch):
    started, ready = Event(), Event()
    def loading(_):
        started.set()
        assert ready.wait(8)
        return "whisper-tiny"
    monkeypatch.setattr(studio_video, "inspect_source", lambda _: {"duration": 4, "has_audio": True, "width": 320, "height": 180})
    monkeypatch.setattr(studio_video, "recognize_model", loading)
    monkeypatch.setattr(studio_video, "analyze", lambda *args: {"cues": []})
    token = "f" * 32
    headers = {"X-Mymio-Request-Id": token}
    status = "/api/studio/video/requests/" + token
    with TestClient(create_app(tmp_path)) as c:
        source = c.post("/api/studio/video/sources", files={"file": ("demo.mp4", b"video")}).json()["id"]
        path = "/api/studio/video/sources/" + source
        assert c.get(status).json()["state"] == "not_found"
        with ThreadPoolExecutor(max_workers=1) as pool:
            first = pool.submit(c.post, path + "/analyze", headers=headers, json={"start": 1})
            try:
                assert started.wait(5)
                assert c.get(status).json()["state"] == "pending"
                duplicate = c.post(path + "/analyze", headers=headers, json={"start": 1})
                assert duplicate.status_code == 409 and duplicate.json()["detail"]["code"] == "studio_submission_pending"
            finally:
                ready.set()
        assert first.result().status_code == 202
        job_id = first.result().json()["id"]
        assert c.get(status).json() == {"request_id":token, "state":"accepted", "kind":"studio_video_transcription", "source_id":source, "job_id":job_id}
        assert c.post(path + "/analyze", headers=headers, json={"start": 1}).json()["id"] == job_id
        assert c.post(path + "/analyze", headers=headers, json={}).status_code == 409
        assert c.post(path + "/scout", headers=headers, json={"start": 1}).status_code == 409
        assert c.post(path + "/export", headers=headers, json={"ranges":[{"start":0,"end":1}]}).status_code == 409
    with TestClient(create_app(tmp_path)) as c:
        assert c.get(status).json()["job_id"] == job_id
        assert c.post(path + "/analyze", headers=headers, json={"start": 1}).json()["id"] == job_id
        assert len([j for j in c.get("/api/jobs").json() if j.get("request_id") == token]) == 1

import subprocess
import asyncio
from threading import Event

import pytest
from fastapi.testclient import TestClient

from mymio_heart import studio_video
from mymio_heart.app import create_app
from mymio_heart.studio_auto_edit import chat, rank_for_brief
from mymio_heart.voice_import_source import ImportCancelled, ffmpeg_tool
from test_studio_video_editor import wait_job


def test_silent_recording_goes_from_scout_to_two_real_exports(tmp_path):
    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        pytest.skip("FFmpeg is unavailable")
    original = tmp_path / "match.mp4"
    subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=black:s=320x180:r=12:d=3",
                    "-f", "lavfi", "-i", "color=white:s=320x180:r=12:d=3",
                    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0", "-threads", "1", "-c:v", "libx264",
                    "-pix_fmt", "yuv420p", str(original)], check=True)
    with TestClient(create_app(tmp_path / "data")) as client:
        uploaded = client.post("/api/studio/video/sources", files={"file": ("match.mp4", original.read_bytes())})
        assert uploaded.status_code == 201, uploaded.text
        source = uploaded.json()
        base = "/api/studio/video/sources/" + source["id"]
        assert client.post(base + "/prepare", json={"mode": "speech"}).status_code == 400
        started = client.post(base + "/prepare", json={"count": 1, "target": 15})
        assert started.status_code == 202, started.text
        proposal = wait_job(client, started.json())
        assert proposal["status"] == "complete", proposal
        assert "Picture activity" in proposal["result"]["methods"]
        assert len(proposal["result"]["clips"]) == 1
        assert proposal["result"]["analyses"] == []
        assert not list((tmp_path / "data" / "studio-video" / "exports").glob("*"))
        clip = proposal["result"]["clips"][0]
        submitted = client.post(base + "/export", json={"format": "channel_pair", "ranges": [
            {"start": clip["start"], "end": clip["end"]}]})
        result = wait_job(client, submitted.json())["result"]
        for asset in ("video_url", "vertical_url"):
            video = client.get(result[asset])
            assert video.status_code == 200 and b"ftyp" in video.content[:12]


def test_speech_draft_preserves_caption_words_and_can_be_cancelled_or_recovered(tmp_path, monkeypatch):
    monkeypatch.setattr(studio_video, "inspect_source", lambda _: {"duration": 90, "has_audio": True, "width": 320, "height": 180})
    monkeypatch.setattr(studio_video, "recognize_model", lambda _: "whisper-base")
    entered, release = Event(), Event()
    calls = []

    def analyze(store, folder, model, start, end, language, stop, report, track):
        calls.append((start, end, language, track))
        entered.set()
        assert release.wait(6)
        if stop.is_set():
            raise ImportCancelled()
        cues = [{"start": 2, "end": 3, "text": "Cześć widzowie.",
                 "words": [{"start": 2, "end": 2.4, "text": "Cześć"}, {"start": 2.4, "end": 3, "text": " widzowie."}]},
                {"start": 10, "end": 12, "text": "Teraz zaczynamy."}]
        return {"start": start, "end": end, "language": "pl", "suggestions": [], "cues": cues}

    monkeypatch.setattr(studio_video, "analyze", analyze)
    with TestClient(create_app(tmp_path)) as client:
        source = client.post("/api/studio/video/sources", files={"file": ("speech.mp4", b"fixture")}).json()
        base = "/api/studio/video/sources/" + source["id"]
        payload = {"mode": "speech", "language": "pl"}
        start = client.post(base + "/prepare", json=payload).json()
        try:
            assert entered.wait(5)
            assert client.post("/api/studio/video/jobs/" + start["id"] + "/cancel").status_code == 200
        finally:
            release.set()
        assert wait_job(client, start)["status"] == "cancelled"
        token = "f" * 32
        headers = {"X-Mymio-Request-Id": token}
        start = client.post(base + "/prepare", json=payload, headers=headers).json()
        result = wait_job(client, start)["result"]
        assert calls == [(0, 90, "pl", 0), (0, 90, "pl", 0)]
        assert result["methods"] == ["Whisper"]
        assert [(clip["start"], clip["end"]) for clip in result["clips"]] == [(1.73, 3.35), (9.73, 12.35)]
        assert result["analyses"][0]["cues"][0]["words"][1]["text"] == " widzowie."
        receipt = client.get("/api/studio/video/requests/" + token).json()
        assert receipt["kind"] == "studio_video_prepare" and receipt["job_id"] == start["id"]
        assert client.post(base + "/prepare", json=payload, headers=headers).json()["id"] == start["id"]


def test_quoted_brief_checks_quiet_passages_outside_av_events(tmp_path, monkeypatch):
    monkeypatch.setattr(studio_video, "inspect_source", lambda _: {"duration": 90, "has_audio": True, "width": 320, "height": 180})
    monkeypatch.setattr(studio_video, "recognize_model", lambda _: "whisper-base")
    monkeypatch.setattr(studio_video, "scan", lambda *args: {
        "moments": [{"time": 78, "evidence": ["Picture change"]}], "methods": ["Scene changes"], "notice": ""})
    windows = []

    def recognize(store, folder, model, start, end, *_):
        windows.append((start, end))
        return {"start": start, "end": end, "language": "pl", "suggestions": [],
                "cues": [{"start": 3, "end": 6, "text": "Świetna odprawa."}]}

    monkeypatch.setattr(studio_video, "analyze", recognize)
    with TestClient(create_app(tmp_path)) as client:
        source = client.post("/api/studio/video/sources", files={"file": ("test.mp4", b"fixture")}).json()
        base = "/api/studio/video/sources/" + source["id"]
        job = client.post(base + "/prepare", json={"brief": "Znajdź \"swietna odprawa\""}).json()
        result = wait_job(client, job)["result"]
        assert windows == [(0, 90)]
        assert "Transcript match" in result["methods"]
        assert [clip["start"] for clip in result["clips"]] == [3]


def test_optional_reply_model_can_select_only_existing_excerpts(monkeypatch):
    monkeypatch.setattr(chat, "_settings", lambda _: {"language": "en"})
    monkeypatch.setattr(chat, "_resolution", lambda store, language: {"selected_model_id": "local-" + language})
    clips = [{"start": 2, "end": 3}, {"start": 4, "end": 6, "evidence": ["Sound level jump"]}]
    cues = [{"start": 4.5, "end": 5.5, "text": "Cześć. To ostatnia runda."}]
    response = '{"picks":[2,2]}'

    async def infer(store, messages, mode, tokens, temperature, timeout, cancelled=None):
        assert chat._inference_selection.get() == {"selected_model_id": "local-pl"}
        assert "Cześć" in messages[1]["content"]
        return {"text": response}

    monkeypatch.setattr(chat, "_infer", infer)
    result, note = asyncio.run(rank_for_brief(None, clips, cues, "Ostatnia runda", "pl", Event()))
    assert result == [clips[1]] and note is None
    response = '{"picks":[17]}'
    result, note = asyncio.run(rank_for_brief(None, clips, cues, "Ostatnia runda", "pl", Event()))
    assert result == clips and note

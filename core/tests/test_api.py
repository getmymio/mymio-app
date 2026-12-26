import io
import wave

import pytest
from fastapi.testclient import TestClient

from mymio_heart.app import create_app, filtered_text
from mymio_heart.engine import subtitles, write_pcm
from mymio_heart.schemas import LiveSettings
from mymio_heart.storage import Store


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path)) as session:
        yield session


def wav_bytes(duration=1):
    output = io.BytesIO()
    with wave.open(output, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(24000)
        frames = int(duration * 24000)
        tone = b"\xe8\x03" * 60 + b"\x18\xfc" * 60
        audio.writeframes((tone * (frames // 120 + 1))[:frames * 2])
    return output.getvalue()


def upload(client, name="My voice"):
    response = client.post("/api/references", files={"file": ("voice.wav", wav_bytes(), "audio/wav")}, data={"name": name, "transcript": "A real recording transcript."})
    assert response.status_code == 201
    return response.json()


def test_health_no_engine_is_honest(client):
    result = client.get("/api/health")
    assert result.status_code == 200
    assert result.json()["status"] == "ok"
    assert isinstance(result.json()["engine_available"], bool)


def test_live_can_import_flac_with_only_packaged_ffmpeg(client, monkeypatch, tmp_path):
    import soundfile

    # Developer starts and shortcuts can run without the launcher's PATH.
    monkeypatch.setenv("PATH", "")
    monkeypatch.setattr("mymio_heart.voice_import_source.__file__", str(tmp_path / "core/mymio_heart/voice_import_source.py"))
    signal, rate = soundfile.read(io.BytesIO(wav_bytes()))
    flac = io.BytesIO()
    soundfile.write(flac, signal, rate, format="FLAC")
    assert client.get("/api/health").json()["ffmpeg_available"]
    response = client.post("/api/references", files={"file": ("voice.flac", flac.getvalue(), "audio/flac")})
    assert response.status_code == 201, response.text
    assert response.json()["duration"] == pytest.approx(1)


def test_reference_roundtrip_and_path_privacy(client):
    reference = upload(client)
    assert reference["duration"] == 1
    assert "path" not in reference
    assert client.get(reference["url"]).content == wav_bytes()
    assert client.get("/api/references").json()[0]["id"] == reference["id"]


def test_invalid_audio_does_not_persist(client, monkeypatch):
    monkeypatch.setattr("mymio_heart.app.ffmpeg_tool", lambda name, *, required: None)
    response = client.post("/api/references", files={"file": ("bad.wav", b"not audio", "audio/wav")})
    assert response.status_code == 400
    assert client.get("/api/references").json() == []


def test_truncated_pcm_is_rejected(client):
    response = client.post("/api/references", files={"file": ("truncated.wav", wav_bytes()[:100], "audio/wav")})
    assert response.status_code == 400
    assert "truncated" in response.json()["detail"]
    assert client.get("/api/references").json() == []


def test_synthesis_requires_real_download(client):
    reference = upload(client)
    response = client.post("/api/synthesize", json={"text": "Hello", "reference_id": reference["id"], "checkpoint_id": "f5-v1-base"})
    assert response.status_code == 503
    assert "Download" in response.json()["detail"]


def test_host_and_origin_rejected(client):
    assert client.get("/api/health", headers={"host": "attacker.example"}).status_code == 400
    assert client.post("/api/donations", headers={"origin": "https://attacker.example"}, json={"user": "a", "text": "test"}).status_code == 403


def test_filter_validation_scrub_and_reject(client):
    assert client.put("/api/live/settings", json={"patterns": ["["]}).status_code == 400
    assert client.put("/api/live/settings", json={"patterns": [r"\bspoiler\b"], "filter_mode": "scrub"}).status_code == 200
    result = client.post("/api/donations", json={"user": "Jane", "amount": 10, "text": "A SPOILER here"})
    assert result.status_code == 202
    assert result.json()["text"] == "A [filtered] here"
    client.put("/api/live/settings", json={"patterns": ["spoiler"], "filter_mode": "reject"})
    assert client.post("/api/donations", json={"user": "Jane", "text": "spoiler"}).status_code == 400


def test_path_traversal_rejected(client):
    assert client.get("/api/references/..%5Cmetadata/audio").status_code == 400
    assert client.get("/api/audio/..%5Cmetadata.wav").status_code == 400


def test_profile_mapping_selects_highest_amount_rule(client):
    reference = upload(client)
    profiles = [client.post("/api/profiles", json={"name": name, "reference_id": reference["id"]}).json() for name in ("Default", "VIP")]
    settings = {"default_profile_id": profiles[0]["id"], "rules": [{"min_amount": 5, "profile_id": profiles[0]["id"]}, {"min_amount": 50, "profile_id": profiles[1]["id"]}]}
    assert client.put("/api/live/settings", json=settings).status_code == 200
    assert client.post("/api/donations", json={"user": "Jane", "amount": 60, "text": "Hello"}).json()["profile_id"] == profiles[1]["id"]


def test_profile_saves_do_not_hash_the_catalog(client, monkeypatch):
    reference = upload(client)
    monkeypatch.setattr("mymio_heart.app.get_catalog", lambda *_: pytest.fail("Profile saves only need the checkpoint ID"))
    fields = {"name": "My profile", "reference_id": reference["id"], "checkpoint_id": "omnivoice"}
    response = client.post("/api/profiles", json=fields)
    assert response.status_code == 201
    updated = client.put("/api/profiles/" + response.json()["id"], json={**fields, "name": "Updated"})
    assert updated.status_code == 200 and updated.json()["name"] == "Updated"
    assert client.post("/api/profiles", json={**fields, "checkpoint_id": "unknown"}).status_code == 400


def test_timeline_uses_actual_pcm_frames(client, monkeypatch):
    reference = upload(client)
    engine = client.app.state.engine
    monkeypatch.setattr(engine, "validate", lambda *_: ({}, {}))
    counter = iter(["a" * 32, "b" * 32])

    def synthesize(text, reference_id, checkpoint_id, speed, *, cancelled):
        identifier = next(counter)
        frames = 12000 if text == "First" else 24000
        # Keep exact frame counts while satisfying the completed-audio check.
        write_pcm(client.app.state.store.file("audio", identifier, "wav"), b"\x01\0" * frames, 24000)
        return {"id": identifier, "sample_rate": 24000}
    monkeypatch.setattr(engine, "synthesize", synthesize)
    response = client.post("/api/timeline", json={"reference_id": reference["id"], "blocks": [{"id": "one", "text": "First"}, {"id": "two", "text": "Second"}]})
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["duration"] == 1.5
    assert result["blocks"][1]["start"] == 0.5
    assert "00:00:00,500 --> 00:00:01,500" in client.get(result["srt_url"]).text
    assert client.get(result["vtt_url"]).text.startswith("WEBVTT")


def test_subtitle_rounding_and_hours():
    output = subtitles([{"start": 3599.9996, "end": 3601.2, "text": "Hello"}])
    assert "01:00:00,000 --> 01:00:01,200" in output


def test_interrupted_jobs_fail_on_restart(tmp_path):
    store = Store(tmp_path)
    store.add("jobs", {"id": "job", "status": "running"})
    assert Store(tmp_path).data["jobs"][0]["status"] == "failed"


def test_regex_timeout_is_bounded():
    with pytest.raises(ValueError, match="too long"):
        filtered_text("a" * 10000 + "!", LiveSettings(patterns=["(a+)+$"]))


def test_ws_protocol_sends_real_pcm(client, monkeypatch):
    reference = upload(client)
    identifier = "c" * 32
    def stream_synthesize(**_):
        yield {"type": "audio_start", "id": identifier, "format": "pcm_s16le", "channels": 1, "sample_rate": 24000}
        yield b"\x01\0" * 100
        yield {"type": "audio_end", "id": identifier}
    monkeypatch.setattr(client.app.state.engine, "stream_synthesize", stream_synthesize)
    with client.websocket_connect("/ws/stream", headers={"origin": "http://localhost:3000"}) as connection:
        connection.send_json({"text": "Hello", "reference_id": reference["id"]})
        assert connection.receive_json()["type"] == "status"
        assert connection.receive_json()["format"] == "pcm_s16le"
        assert connection.receive_bytes() == b"\x01\0" * 100
        assert connection.receive_json()["type"] == "audio_end"


def test_ws_untrusted_origin_rejected(client):
    from starlette.websockets import WebSocketDisconnect
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws/stream", headers={"origin": "https://attacker.example"}):
            pass


def test_appearance_shared_persisted_and_broadcast(client):
    with client.websocket_connect("/ws/events") as connection:
        assert connection.receive_json()["type"] == "connected"
        response = client.put("/api/live/appearance", json={"avatar": "mecha-cat", "accent": "#ff00aa", "width": 640, "font_size": 28})
        assert response.status_code == 200
        event = connection.receive_json()
        assert event["type"] == "appearance"
        assert event["appearance"]["avatar"] == "mecha-cat"
    assert client.get("/api/live/appearance").json()["accent"] == "#ff00aa"
    assert Store(client.app.state.store.root).data["live_appearance"]["width"] == 640


def test_events_handshake_includes_manual_and_scene_pause_on_each_connection(client):
    client.post("/api/live/queue/pause").raise_for_status()
    with client.websocket_connect("/ws/events") as connection:
        connected = connection.receive_json()
        assert connected["type"] == "connected"
        assert connected["queue_paused"] is True and connected["scene_paused"] is False
    client.post("/api/live/queue/resume").raise_for_status()
    with client.websocket_connect("/ws/events") as connection:
        assert connection.receive_json()["queue_paused"] is False


def test_appearance_rejects_script_assets_and_invalid_color(client):
    assert client.put("/api/live/appearance", json={"custom_assets": ["data:image/svg+xml;base64,PHN2Zz4="]}).status_code == 422
    assert client.put("/api/live/appearance", json={"custom_assets": ["data:image/png;base64,YmFk"]}).status_code == 422
    assert client.put("/api/live/appearance", json={"accent": "red;display:none"}).status_code == 422


def test_event_donation_precedes_speech_failure(client):
    async def allow(*args):
        return {"decision": "allow", "available": True, "reason": "Fixture review approved."}

    client.app.state.live_queue.classifier = allow
    with client.websocket_connect("/ws/events") as connection:
        connection.receive_json()
        response = client.post("/api/donations", json={"user": "Nova", "amount": 10, "text": "Hello"})
        donation = connection.receive_json()
        error = connection.receive_json()
        assert donation["type"] == "donation"
        assert donation["donation"]["id"] == response.json()["id"]
        assert error["type"] == "donation_error"
        assert error["id"] == response.json()["id"]


def test_bounded_alert_queue(client):
    assert client.put("/api/live/queue/settings", json={"review_mode": "manual", "max_pending": 1}).status_code == 200
    first = client.post("/api/donations", json={"user": "Nova", "text": "Hello"})
    response = client.post("/api/donations", json={"user": "Nova", "text": "Next"})
    assert first.json()["status"] == "held"
    assert response.status_code == 202 and response.json()["status"] == "rejected"
    assert "queue is full" in response.json()["review_reason"]
    assert client.get("/api/live/queue").json()["counts"]["held"] == 1
    assert len(client.get("/api/donations").json()) == 2


def test_static_export_and_api_can_share_origin(tmp_path, monkeypatch):
    static_directory = tmp_path / "web"
    static_directory.mkdir()
    (static_directory / "index.html").write_text("<title>Mymio</title>", encoding="utf-8")
    (static_directory / "overlay").mkdir()
    (static_directory / "overlay" / "index.html").write_text("Overlay", encoding="utf-8")
    monkeypatch.setenv("MYMIO_WEB_DIR", str(static_directory))
    with TestClient(create_app(tmp_path / "data")) as session:
        assert "Mymio" in session.get("/").text
        assert session.get("/overlay/").text == "Overlay"
        assert session.get("/api/health").json()["status"] == "ok"


def test_training_rejects_unavailable_engine(client, monkeypatch):
    monkeypatch.setattr("mymio_heart.app.engine_available", lambda: False)
    response = client.post("/api/training", json={"name": "Voice", "reference_ids": ["one", "two", "three"]})
    assert response.status_code == 503
    assert client.get("/api/jobs").json() == []

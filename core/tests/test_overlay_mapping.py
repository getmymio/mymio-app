import io
import wave

from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.catalog import CATALOG


def voice_profile(client, name):
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(24000)
        audio.writeframes((b"\xe8\x03" * 60 + b"\x18\xfc" * 60) * 200)
    reference = client.post("/api/references", files={"file": ("voice.wav", buffer.getvalue(), "audio/wav")}, data={"name": name, "transcript": "Original recording"}).json()
    return client.post("/api/profiles", json={"name": name, "reference_id": reference["id"]}).json()


def test_visual_rule_snapshot_is_stable_after_preset_changes(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        profile = voice_profile(client, "Narrator")
        preset = {"id": "vip", "name": "VIP alert", "appearance": {"accent": "#ff00aa", "avatar": "owl", "height": 600, "position_x": 70, "background_opacity": 0.5, "font_family": "mono", "motion": "reduced"}}
        settings = {"default_profile_id": profile["id"], "appearances": [preset], "rules": [{"min_amount": 50, "profile_id": profile["id"], "appearance_id": "vip"}]}
        assert client.put("/api/live/settings", json=settings).status_code == 200
        donation = client.post("/api/donations", json={"user": "Nova", "amount": 75, "text": "Hello"}).json()
        assert donation["appearance_id"] == "vip"
        assert donation["appearance"]["height"] == 600
        assert donation["appearance"]["accent"] == "#ff00aa"
        settings["appearances"][0]["appearance"]["accent"] = "#00ffaa"
        client.put("/api/live/settings", json=settings)
        assert client.get("/api/donations").json()[0]["appearance"]["accent"] == "#ff00aa"


def test_preset_references_and_geometry_are_validated(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        profile = voice_profile(client, "Narrator")
        invalid = {"rules": [{"profile_id": profile["id"], "appearance_id": "missing"}]}
        assert client.put("/api/live/settings", json=invalid).status_code == 422
        duplicate = {"appearances": [{"id": "same", "name": "One", "appearance": {}}, {"id": "same", "name": "Two", "appearance": {}}]}
        assert client.put("/api/live/settings", json=duplicate).status_code == 422
        assert client.put("/api/live/appearance", json={"position_x": 101}).status_code == 422
        assert client.put("/api/live/appearance", json={"background_opacity": -1}).status_code == 422


def test_unmapped_alert_uses_current_base_appearance(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        base = client.get("/api/live/appearance").json()
        assert (base["avatar"], base["accent"], base["font_size"]) == ("cat", "#ef957f", 28)
        client.put("/api/live/appearance", json={"avatar": "owl", "background_color": "#112233"})
        donation = client.post("/api/donations", json={"user": "Nova", "text": "Hello"}).json()
        assert donation["appearance_id"] is None
        assert donation["appearance"]["avatar"] == "owl"
        assert donation["appearance"]["background_color"] == "#112233"


def test_curated_hub_preserves_european_favorites_and_verified_additional_languages():
    languages = {language for checkpoint in CATALOG for language in checkpoint["languages"]}
    assert {"English", "Polish", "German", "French", "Italian", "Swedish", "Spanish"} <= languages
    assert all(checkpoint["model"] == "OmniVoice" and checkpoint["engine"] == "omnivoice" for checkpoint in CATALOG)
    assert all(checkpoint["filename"] == "model.safetensors" and len(checkpoint["files"]) >= 7 for checkpoint in CATALOG)

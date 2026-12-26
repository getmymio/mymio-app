"""Twitch-driven discovery is independent of speech analysis and the chat overlay."""
import json

from fastapi.testclient import TestClient
import pytest

from mymio_heart import studio_clip_farm as farm
from mymio_heart.app import create_app
from test_studio_clip_farm import finish

SOURCE = "e" * 32
ROOT = "/api/studio/video/sources/" + SOURCE
FARM = ROOT + "/clip-farm"
CHAT = ROOT + "/clip-chat"
SETTINGS = dict(categories=[], min_seconds=5, max_seconds=12, detect_regions=False)


@pytest.fixture
def studio(tmp_path):
    root = tmp_path / "data"
    folder = root / "studio-video" / "sources" / SOURCE
    folder.mkdir(parents=True)
    (folder / "source.json").write_text(json.dumps(dict(id=SOURCE, duration=90, has_audio=True)))
    # A chat-only pass should never try to decode this file.
    (folder / "source.media").touch()
    with TestClient(create_app(root)) as client:
        yield client


def attach(studio, platform="twitch"):
    content = "[00:00:46] viewer_one: KEKW\n[00:00:47] viewer_two: KEKW"
    result = studio.post(CHAT, json=dict(kind="file", platform=platform, content=content))
    assert result.status_code == 200, result.text
    return result.json()["version"]


def run(studio, params, **overrides):
    response = studio.post(FARM, json={**SETTINGS, "chat_scan": params, **overrides})
    result = finish(studio, response)
    batch = studio.get(FARM, params={"batch": result["batch_id"]}).json()["batch"]
    return result, batch


def test_chat_only_uses_the_requested_snapshot_without_models_or_overlays(studio):
    version = attach(studio)
    attach(studio, "kick")
    _, batch = run(studio, dict(version=version, mode="only", delay=3, offset=1))
    assert batch["cue_count"] == 0 and not batch["warnings"]
    assert batch["chat_peak_count"] == 1
    assert batch["settings"]["chat_scan"]["version"] == version
    assert batch["settings"]["chat"] is None
    assert not any(batch["settings"][k] for k in ("reactions", "transcribe", "use_ai"))
    [clip] = batch["clips"]
    assert clip["category"] == "chat" and 44 <= clip["peak"] <= 45
    assert clip["chat_peak"]["viewers"] == 2
    assert "viewer_one" not in json.dumps(batch)


def test_chat_only_keeps_captions_and_never_picks_a_spoken_trigger(studio):
    chat = dict(version=attach(studio), mode="only")
    cues = [dict(start=6, end=8, text="Hey chat!")]
    _, first = run(studio, chat, captions=cues, categories=["trigger"], triggers=["hey chat"])
    _, second = run(studio, chat, reuse_captions=first["id"], chat=dict(version=chat["version"]))
    for batch in [first, second]:
        assert batch["cues"] == cues
        assert [clip["category"] for clip in batch["clips"]] == ["chat"]
    assert second["settings"]["chat"]["version"] == chat["version"]


def test_combined_returns_distinct_chat_and_spoken_moments(studio, monkeypatch):
    monkeypatch.setattr(farm.video, "scan", lambda *a, **kw: dict(methods=[], moments=[], notice=""))
    _, batch = run(studio, dict(version=attach(studio), mode="combined"),
                   categories=["trigger"], triggers=["hey chat"], captions=[
                       dict(start=6, end=8, text="Hey chat!")])
    assert {clip["category"] for clip in batch["clips"]} == {"chat", "trigger"}
    assert batch["chat_peak_count"] == 1


def test_combined_without_local_whisper_still_has_chat_clips(studio, monkeypatch):
    monkeypatch.setattr(farm.video, "scan", lambda *a, **kw: dict(methods=[], moments=[], notice=""))
    _, batch = run(studio, dict(version=attach(studio), mode="combined"),
                   categories=["trigger"], triggers=["hey chat"])
    assert [clip["category"] for clip in batch["clips"]] == ["chat"]
    assert any("speech" in warning.lower() for warning in batch["warnings"])


def test_missing_or_wrong_chat_is_rejected_before_starting(studio):
    assert studio.post(FARM, json=SETTINGS).status_code == 422
    for version, offset in [("c" * 32, 0), (attach(studio, "youtube"), 0), (attach(studio), 180)]:
        params = dict(mode="only", version=version, offset=offset)
        response = studio.post(FARM, json=dict(**SETTINGS, chat_scan=params))
        assert response.status_code in (400, 409), response.text
        assert "twitch" in response.json()["detail"].lower()
        assert studio.get(FARM).json()["last"] is None


def test_empty_chat_shortlist_explains_how_to_relax_detection(studio):
    result, batch = run(studio, dict(version=attach(studio), mode="only", min_viewers=50))
    assert not batch["clips"] and batch["chat_peak_count"] == 0
    assert "chat" in result["message"].lower()
    assert any("viewer" in warning.lower() for warning in batch["warnings"])

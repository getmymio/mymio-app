import unicodedata

import pytest
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.moderation import filtered_text
from mymio_heart.schemas import ModerationSettings


def test_literal_banned_words_are_unicode_whole_words_not_regex():
    settings = ModerationSettings(banned_words=["żółć", "kot", "bad.word"])
    assert filtered_text("ŻÓŁĆ oraz zażółć; kot i kotek; bad.word badXword", settings) == "[filtered] oraz zażółć; [filtered] i kotek; [filtered] badXword"


def test_allow_list_preserves_polish_diacritics_and_complete_emoji_clusters():
    family = "👩‍👩‍👧‍👦"
    text = "Zażo\u0301łć gęślą jaźń! 🙂 " + family + " #$"
    settings = ModerationSettings(special_char_mode="allow_list", special_characters="!🙂" + family)
    assert filtered_text(text, settings) == unicodedata.normalize("NFC", text).replace("#", "").replace("$", "")
    assert filtered_text("q\u0301 i łódź", settings) == "q\u0301 i łódź"


def test_block_list_never_turns_letters_or_diacritics_into_banned_symbols():
    settings = ModerationSettings(special_char_mode="block_list", special_characters="łó🙂")
    assert filtered_text("Łódź oraz łódź 🙂!", settings) == "Łódź oraz łódź !"


def test_strip_symbols_before_word_filter_prevents_constructed_banned_words():
    settings = ModerationSettings(special_char_mode="block_list", special_characters="💫", banned_words=["spoiler"])
    assert filtered_text("spoi💫ler", settings) == "[filtered]"


def test_reject_mode_refuses_disallowed_symbols_and_normalized_banned_words():
    with pytest.raises(ValueError, match="character rules"):
        filtered_text("Hello 💫", ModerationSettings(filter_mode="reject", special_char_mode="allow_list", special_characters="!"))
    with pytest.raises(ValueError, match="banned words"):
        filtered_text("z\u0307o\u0301łc\u0301", ModerationSettings(filter_mode="reject", banned_words=["żółć"]))


def test_preview_uses_saved_settings_or_unsaved_draft_without_writes(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        client.put("/api/live/settings", json={"banned_words": ["spoiler"], "filter_mode": "reject"})
        blocked = client.post("/api/moderation/preview", json={"text": "A SPOILER"}).json()
        assert blocked["blocked"] is True
        assert blocked["text"] == "A SPOILER"
        assert blocked["changed"] is False
        draft = client.post("/api/moderation/preview", json={"text": "Łódź 🙂!", "settings": {"special_char_mode": "allow_list", "special_characters": "!"}}).json()
        assert draft == {"text": "Łódź !", "changed": True, "blocked": False, "message": None}
        assert client.get("/api/live/settings").json()["filter_mode"] == "reject"
        assert client.get("/api/donations").json() == []
        assert client.post("/api/donations", json={"user": "Nova", "text": "spoiler"}).status_code == 400
        assert client.get("/api/donations").json() == []


def test_preview_and_accepted_text_use_the_same_pipeline(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        client.put("/api/live/settings", json={"banned_words": ["kot"], "special_char_mode": "block_list", "special_characters": "💫"})
        text = "Kot oraz zażółć 💫"
        preview = client.post("/api/moderation/preview", json={"text": text}).json()
        actual = client.post("/api/donations", json={"user": "Nova", "text": text}).json()
        assert actual["text"] == preview["text"] == "[filtered] oraz zażółć "


def test_moderation_limits_are_validated(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        assert client.put("/api/live/settings", json={"banned_words": [" "]}).status_code == 422
        assert client.put("/api/live/settings", json={"banned_words": ["a" * 81]}).status_code == 422
        assert client.put("/api/live/settings", json={"special_characters": "!" * 257}).status_code == 422
        preview = client.post("/api/moderation/preview", json={"text": "Hello", "settings": {"patterns": ["a" * 251]}})
        assert preview.status_code == 200
        assert preview.json()["blocked"] is True
        assert "250" in preview.json()["message"]


def test_filter_master_switch_preserves_rules_and_bypasses_each_filter(tmp_path):
    rules = {"filtering_enabled": False, "banned_words": ["spoiler"], "patterns": ["secret"],
             "filter_mode": "reject", "special_char_mode": "allow_list", "special_characters": "!"}
    text = "spoiler secret \U0001f642 z\u0307o\u0301\u0142c\u0301"
    with TestClient(create_app(tmp_path)) as client:
        assert client.put("/api/live/settings", json=rules).status_code == 200
        preview = client.post("/api/moderation/preview", json={"text": text}).json()
        assert not preview["blocked"] and preview["text"] == unicodedata.normalize("NFC", text)
        accepted = client.post("/api/donations", json={"user": "Nova", "text": text})
        assert accepted.status_code == 202 and accepted.json()["text"] == preview["text"]
        # The switch does not remove schema or non-empty-message guards.
        assert client.post("/api/donations", json={"user": "Nova", "text": "x" * 1001}).status_code == 422
        assert client.post("/api/donations", json={"user": "Nova", "text": "   "}).status_code == 400
    with TestClient(create_app(tmp_path)) as client:
        saved = client.get("/api/live/settings").json()
        assert all(saved[key] == value for key, value in rules.items())
        saved["filtering_enabled"] = True
        assert client.put("/api/live/settings", json=saved).status_code == 200
        assert client.post("/api/moderation/preview", json={"text": text}).json()["blocked"] is True


def test_legacy_filter_settings_still_default_enabled():
    settings = ModerationSettings(banned_words=["spoiler"])
    assert settings.filtering_enabled is True
    assert filtered_text("spoiler", settings) == "[filtered]"

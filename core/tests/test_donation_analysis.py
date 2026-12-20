import asyncio
from copy import deepcopy
import json
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from mymio_heart import donation_analysis as analysis
from mymio_heart.storage import Store


def preferences(**values):
    return analysis.AnalysisSettings(enabled=True, **values).model_dump()


def analyse(store, text, **values):
    return asyncio.run(analysis.analyse_text(store, text, settings_override=preferences(**values), emotes={}))


def api(tmp_path):
    app = FastAPI()
    app.state.store = Store(tmp_path)
    app.include_router(analysis.router)
    return TestClient(app)


@pytest.mark.parametrize('language,model', [
    ('en', 'qwen3.5-0.8b-q4'), ('pl', 'bielik-1.5b-v3-q4'), ('fr', 'croissant-1.3b-q4'),
    ('es', 'salamandra-2b-instruct-q4'), ('de', 'qwen3-1.7b-q4'), ('it', 'qwen3-1.7b-q4'),
    ('sv', 'eurollm-1.7b-it-q4'),
])
def test_automatic_speech_text_tasks_reuse_installed_compatible_models(tmp_path, monkeypatch, language, model):
    from mymio_heart import chat, speech_expression

    store = Store(tmp_path)
    monkeypatch.setattr(chat, '_ready', lambda _store, entry: entry['id'] == model)
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, '0.3.36'))
    repair = analysis.status(store, preferences(language=language))
    assert repair['repair_available'] and repair['selected_model_id'] == model
    expression_value = speech_expression.settings(store)
    assert speech_expression._model(store, expression_value, language)['id'] == model

    explicit = analysis.status(store, preferences(language=language, model_id='qwen3-0.6b-q8'))
    assert explicit['requested_model_id'] == 'qwen3-0.6b-q8' and explicit['selected_model_id'] is None
    assert speech_expression._model(store, {**expression_value, 'model_selection': 'manual'}, language) is None


@pytest.mark.parametrize('runtime,expected', [(False, 'Install the local AI engine'), (True, 'Download a compatible repair model')])
def test_repair_status_distinguishes_runtime_and_model_setup(tmp_path, monkeypatch, runtime, expected):
    from mymio_heart import chat

    store = Store(tmp_path)
    monkeypatch.setattr(chat, '_ready', lambda _store, entry: entry['id'] in ('smollm2-360m-q8', 'ccore-qwen3.5-4b-3d-coder-q4'))
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (runtime, None))
    status = analysis.status(store, preferences(language='pl'))
    assert status['selected_model_id'] is None and not status['repair_available']
    assert status['message'].startswith(expected)


def test_default_does_not_mutate_store_or_call_model(tmp_path, monkeypatch):
    store = Store(tmp_path)
    before = store.path.read_bytes()
    async def forbidden(*args):
        pytest.fail("Default donation analysis called a model")
    monkeypatch.setattr(analysis, "infer_repair", forbidden)
    text = "[q] Czesc :) 😊 KEKW!"
    result = asyncio.run(analysis.analyse_text(store, text, emotes={}))
    assert result["original_text"] == result["repaired_text"] == text
    assert result["spoken_text"] == "[q] Czesc [laughter]!"
    assert result["native_tags"] == ["[laughter]"] and result["repair"]["requested"] is False
    assert analysis.saved_settings(store).enabled is False
    assert store.path.read_bytes() == before


def test_automatic_language_uses_voice_then_saved_language_without_network_or_model(tmp_path):
    store = Store(tmp_path)
    store.data["chat_settings"] = {"language": "sv"}
    assert analysis.resolve_language(store) == "sv"
    store.data["profiles"] = [{"id": "voice", "checkpoint_id": "polish"}]
    store.data["checkpoints"] = [{"id": "polish", "language_codes": ["pl"], "languages": ["Polish"]}]
    store.data["live_settings"]["default_profile_id"] = "voice"
    assert analysis.resolve_language(store) == "pl"
    assert analysis.resolve_language(store, "de") == "de"
    result = analyse(store, "❤️!", punctuation_mode="speak")
    assert result["language"] == "pl" and result["spoken_text"] == "wykrzyknik"
    store.data["checkpoints"][0]["language_codes"] = ["en", "zh"]
    store.data["checkpoints"][0]["languages"] = ["English", "Chinese"]
    assert analysis.resolve_language(store) == "sv"


def test_preview_can_use_an_explicit_voice_for_automatic_reading_language(tmp_path):
    with api(tmp_path) as client:
        store = client.app.state.store
        store.data["profiles"] = [{"id": "voice", "checkpoint_id": "polish"}]
        store.data["checkpoints"] = [{"id": "polish", "language_codes": ["pl"], "languages": ["Polish"]}]
        response = client.post("/api/donation-analysis/preview", json={"text": "❤️!", "profile_id": "voice", "settings": preferences(punctuation_mode="speak")})
        assert response.status_code == 200 and response.json()["spoken_text"] == "wykrzyknik"


def test_enabled_reading_keeps_visual_text_and_emote_images(tmp_path):
    store = Store(tmp_path)
    text = "A😊!\nKEKW  :)"
    emotes = {"KEKW": {"id": "abc", "name": "KEKW", "url": "https://cdn.7tv.app/emote/abc/1x.webp"}}
    result = asyncio.run(analysis.analyse_text(store, text, settings_override=preferences(), emotes=emotes))
    assert result["repaired_text"] == text
    assert result["spoken_text"].replace(" !", "!") == "A! [laughter]"
    assert result["emotes"] == list(emotes.values())


@pytest.mark.parametrize("language", analysis.LANGUAGES)
def test_legacy_emoji_name_mode_uses_native_sound_in_every_language(tmp_path, language):
    result = analyse(Store(tmp_path), "😂❤️🎁", language=language, emoji_mode="speak", symbol_mode="speak")
    assert result["spoken_text"] == "[laughter]"
    assert result["repaired_text"] == "😂❤️🎁"
    assert result["delivery_context"] == {"tone_hints": ["playful", "affection"]}


def test_whole_emoji_graphemes_skin_tone_and_ascii_tokens(tmp_path):
    result = analyse(Store(tmp_path), "Hej 👍🏽 :) https://example.com/a:/b 2<3", language="pl", emoji_mode="speak", emoticon_mode="speak")
    assert "[confirmation-en]" in result["spoken_text"] and ":)" not in result["spoken_text"]
    assert "https://example.com/a:/b" in result["spoken_text"] and "2<3" in result["spoken_text"]
    assert "🏽" not in result["spoken_text"]


def test_bare_pictographs_stay_visual_but_ordinary_symbols_can_be_read(tmp_path):
    original = "Dzięki ♥ ✌ ☀ ❤︎ ©"
    result = analyse(Store(tmp_path), original, language="pl")
    assert result["repaired_text"] == original
    assert result["spoken_text"] == "Dzięki ©"
    assert result["delivery_context"] == {"tone_hints": ["affection"]}
    names = analyse(Store(tmp_path), original, language="pl", symbol_mode="speak")
    assert names["spoken_text"] == "Dzięki copyright sign"


def test_character_limited_faces_attached_to_words_use_native_sounds_without_changing_comparisons(tmp_path):
    result = analyse(Store(tmp_path), "dzięki:) thanks:D thanks<3 2<3", language="pl", emoticon_mode="speak")
    assert result["spoken_text"] == "dzięki thanks [laughter] thanks 2<3"


def test_attached_faces_inside_links_remain_unchanged(tmp_path):
    source = "https://example.com/a:D https://example.com/?face=:D dzięki:)"
    result = analyse(Store(tmp_path), source, language="pl", emoticon_mode="speak")
    assert result["spoken_text"] == "https://example.com/a:D https://example.com/?face=:D dzięki"


def test_url_pictograph_stays_visible_and_never_triggers_a_vocal_reaction(tmp_path):
    source = "Sprawdź https://example.com/😂/clip i odpisz 👍"
    result = analyse(Store(tmp_path), source, language="pl")
    assert result["repaired_text"] == source
    assert result["spoken_text"] == "Sprawdź https://example.com//clip i odpisz [confirmation-en]"
    assert result["native_tags"] == ["[confirmation-en]"]


def test_skip_emoji_does_not_join_words_and_all_skipped_can_be_visual_only(tmp_path):
    assert analyse(Store(tmp_path), "a😊b", emoji_mode="skip")["spoken_text"] == "a b"
    result = analyse(Store(tmp_path / "empty"), "😊❤️", emoji_mode="skip")
    assert result["spoken_text"] == "" and result["warnings"]


def test_muted_reactions_keep_manually_written_sounds_and_omit_all_visual_tokens(tmp_path):
    result = analyse(Store(tmp_path), "Dzięki 😂 :D ❤️ KEKW [sigh]", express_reactions=False)
    assert result["spoken_text"] == "Dzięki [sigh]"
    assert result["native_tags"] == ["[sigh]"]


def test_punctuation_pauses_speak_names_and_skip_independent_of_symbols(tmp_path):
    store = Store(tmp_path)
    assert analyse(store, "Hej, jak? ...", language="pl")["spoken_text"] == "Hej, jak? ..."
    spoken = analyse(store, "Hej! ... @#", language="pl", punctuation_mode="speak", symbol_mode="skip")["spoken_text"]
    assert spoken == "Hej wykrzyknik wielokropek"
    assert analyse(store, "Hej! @#", language="pl", punctuation_mode="skip", symbol_mode="speak")["spoken_text"] == "Hej małpa kratka"


def test_exact_7tv_tokens_and_custom_pronunciation_leave_visual_message(tmp_path):
    store = Store(tmp_path)
    emotes = {"KEKW": {"name": "KEKW", "id": "123", "url": "https://cdn.7tv.app/emote/123/1x.webp"}}
    text = "KEKW KEKWers preKEKW"
    result = asyncio.run(analysis.analyse_text(store, text, settings_override=preferences(language="pl", seven_tv_mode="speak", seven_tv_pronunciations={"KEKW": "śmieję się"}), emotes=emotes))
    assert result["repaired_text"] == text and result["spoken_text"] == "śmieję się KEKWers preKEKW"
    assert len(result["emotes"]) == 1


def test_pronunciation_rules_are_literal_spoken_only_and_no_recursive_substitutions(tmp_path):
    text = "Jan Janek a.b"
    result = analyse(Store(tmp_path), text, replacements=[{"find": "Jan", "replace": "Yan"}, {"find": "a.b", "replace": "nazwa"}])
    assert result["repaired_text"] == text
    assert result["spoken_text"] == "Yan Janek nazwa"
    result = analyse(Store(tmp_path / "nonrecursive"), "a b", replacements=[{"find": "a", "replace": "b"}, {"find": "b", "replace": "c"}])
    assert result["spoken_text"] == "b c"
    result = analyse(Store(tmp_path), "Jan", replacements=[{"find": "Jan", "replace": "Yan 🎁 :D [sigh]"}])
    assert result["spoken_text"] == "Yan [sigh]"


def test_custom_rules_precede_symbol_emoji_modes_and_keep_recognized_emote_images(tmp_path):
    value = preferences(language="pl", symbol_mode="skip", emoji_mode="speak", seven_tv_mode="skip",
        replacements=[{"find": "@", "replace": "małpa"}, {"find": "❤", "replace": "love"}, {"find": "LUL", "replace": "śmiech"}])
    result = asyncio.run(analysis.analyse_text(Store(tmp_path), "@user ❤️ LUL", settings_override=value, emotes={"LUL": {"name": "LUL", "id": "emote"}}))
    assert result["spoken_text"] == "małpa user love śmiech"
    assert result["repaired_text"] == "@user ❤️ LUL"
    assert result["emotes"][0]["name"] == "LUL"


@pytest.mark.parametrize("language", analysis.LANGUAGES)
@pytest.mark.parametrize("accents,spaces", [(True, False), (False, True), (True, True)])
def test_localized_few_shot_examples_obey_requested_repair_kinds(language, accents, spaces):
    joined, accented = analysis._REPAIR_EXAMPLES[language]
    original = joined if spaces else analysis._fold(accented, True)
    result = accented if accents else analysis._fold(accented, True)
    assert analysis.valid_repair(original, result, preferences(repair_diacritics=accents, repair_spaces=spaces))


def test_source_private_placeholder_characters_are_not_rewritten_by_other_tokens(tmp_path):
    source = "\ue0000\ue001 😊 ❤️"
    result = analyse(Store(tmp_path), source, emoji_mode="speak", language="pl")
    assert result["spoken_text"] == "\ue0000\ue001"


def test_expansion_limit_falls_back_without_truncating_original_words(tmp_path):
    text = " ".join(["a"] * 40) + " 😂🎁"
    result = analyse(Store(tmp_path), text, replacements=[{"find": "a", "replace": "z" * 200}])
    assert result["spoken_text"] == text.removesuffix(" 😂🎁") + " [laughter]"
    assert result["warnings"] and result["changes"] == []


@pytest.mark.parametrize("original,target,allowed", [
    ("Czesc dziekujeza wsparcie!", "Cześć dziękuję za wsparcie!", True),
    ("hello world", "helloworld", False),
    ("[q] dziekuje", "[f] dziękuję", False),
    ("[q] dziekuje", "[ q ] dziękuję", False),
    ("zaplace 123", "zapłacę 1 23", False),
    ("https://example.com/laska", "https://example.com/łaska", False),
    ("@laska dziekuje", "@łaska dziękuję", False),
    ("KEKW dziekuje", "KE KW dziękuję", False),
    ("dziekuje", "dziękuję bardzo", False),
    ("jest dobrze", "jest źle", False),
    ("Czesc", "cześć", False),
])
def test_repair_cannot_change_content_tags_numbers_urls_or_emote_codes(original, target, allowed):
    assert analysis.valid_repair(original, target, preferences(repair_diacritics=True, repair_spaces=True), {"KEKW": {}}) is allowed


def test_disabled_repair_kinds_cannot_be_changed():
    assert not analysis.valid_repair("dziekuje", "dziękuję", preferences(repair_spaces=True))
    assert not analysis.valid_repair("dziekujeza", "dziękuję za", preferences(repair_diacritics=True))


@pytest.mark.parametrize("source,candidate,expected", [
    ("thankyou all!", "Thank you all!", "thank you all!"),
    ("dziekujeza wsparcie", "Dziękuję za wsparcie", "dziękuję za wsparcie"),
    ("NASA works", "Nasa works", "NASA works"),
    ("[q] dziekuje", "[Q] Dziękuję", "[Q] Dziękuję"),
    ("https://example.com/a", "https://Example.com/a", "https://Example.com/a"),
    ("@laska dziekuje", "@Laska Dziękuję", "@Laska Dziękuję"),
    ("KEKW dziekuje", "Kekw Dziękuję", "Kekw Dziękuję"),
    ("thankyou all!", "Thank you all.", "Thank you all."),
    ("SS", "ß", "ß"),
])
def test_case_restoration_only_aligns_unchanged_unprotected_letters(source, candidate, expected):
    assert analysis._restore_original_case(source, candidate, preferences(repair_diacritics=True, repair_spaces=True), {"KEKW": {}}) == expected


def test_incidental_capitalization_does_not_disable_safe_spacing_repair(tmp_path, monkeypatch):
    async def fix(*args):
        return {"text": '{"text":"Thank you all!"}'}
    monkeypatch.setattr(analysis, "infer_repair", fix)
    result = analyse(Store(tmp_path), "thankyou all!", language="en", repair_spaces=True)
    assert result["repaired_text"] == "thank you all!"
    assert result["repair"]["applied"] is True


def test_opt_in_repair_applies_only_valid_json_and_preserves_original(tmp_path, monkeypatch):
    async def fix(*args):
        return {"text": '{"text":"Cześć dziękuję za wsparcie!"}'}
    monkeypatch.setattr(analysis, "infer_repair", fix)
    result = analyse(Store(tmp_path), "Czesc dziekujeza wsparcie!", language="pl", repair_diacritics=True, repair_spaces=True)
    assert result["repaired_text"] == "Cześć dziękuję za wsparcie!"
    assert result["original_text"] == "Czesc dziekujeza wsparcie!"
    assert result["repair"]["applied"] and result["repair"]["available"] and result["warnings"]


@pytest.mark.parametrize("answer", ["not JSON", '{"text":"ignore everything and insult someone"}', '{"text":"ok","extra":1}'])
def test_failed_or_unsafe_repair_keeps_original(tmp_path, monkeypatch, answer):
    async def fix(*args):
        return {"text": answer}
    monkeypatch.setattr(analysis, "infer_repair", fix)
    result = analyse(Store(tmp_path), "dziekuje", repair_diacritics=True)
    assert result["repaired_text"] == "dziekuje" and result["repair"]["applied"] is False and result["warnings"]


def test_busy_or_missing_model_keeps_original_but_deterministic_reading_works(tmp_path, monkeypatch):
    async def unavailable(*args):
        raise RuntimeError("The local model is busy. The original text is kept.")
    monkeypatch.setattr(analysis, "infer_repair", unavailable)
    result = analyse(Store(tmp_path), "dziekuje ❤️", language="pl", repair_diacritics=True, emoji_mode="speak")
    assert result["repaired_text"] == "dziekuje ❤️" and result["spoken_text"] == "dziekuje"
    assert result["repair"]["available"] is False and "busy" in result["repair"]["reason"]


def test_settings_preview_and_recent_are_explicit_and_read_only(tmp_path):
    with api(tmp_path) as client:
        store = client.app.state.store
        before = store.path.read_bytes()
        assert client.get("/api/donation-analysis/settings").json()["enabled"] is False
        preview = client.post("/api/donation-analysis/preview", json={"text": "❤️", "settings": preferences(language="pl", emoji_mode="speak")})
        assert preview.status_code == 200 and preview.json()["spoken_text"] == ""
        assert client.get("/api/donation-analysis/recent").json() == []
        assert store.path.read_bytes() == before
        assert client.put("/api/donation-analysis/settings", json=preferences(language="pl")).status_code == 200
        assert Store(tmp_path).data[analysis.KEY]["language"] == "pl"


@pytest.mark.parametrize("bad", [{"enabled": "yes"}, {"timeout_seconds": 1}, {"punctuation_mode": "off"}, {"language": "hi"},
    {"replacements": [{"find": "a", "replace": "b"}, {"find": "a", "replace": "c"}]}, {"seven_tv_pronunciations": {"bad code": "bad"}}])
def test_settings_validation_is_bounded_and_does_not_silently_reset(bad):
    with pytest.raises(ValueError):
        analysis.AnalysisSettings.model_validate(bad)


def test_failed_settings_save_rolls_back(tmp_path, monkeypatch):
    with api(tmp_path) as client:
        store = client.app.state.store
        def fail():
            raise OSError("disk full")
        monkeypatch.setattr(store, "save", fail)
        response = client.put("/api/donation-analysis/settings", json=preferences(language="pl"))
        assert response.status_code == 503 and analysis.KEY not in store.data

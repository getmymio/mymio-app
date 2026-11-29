"""Language choices must survive settings, sample matching and Sandbox handoff."""
from copy import deepcopy

from fastapi.testclient import TestClient
import pytest

from mymio_heart.alignment import profile_language
from mymio_heart.app import create_app
from mymio_heart.schemas import GenerationOptions
from mymio_heart.voice_samples import select_reference

LANGUAGES = [('en', 'ENG', 'en-GB'), ('pl', 'POL', 'pl-PL'), ('de', 'DEU', 'de-DE'),
             ('fr', 'FRA', 'fr-FR'), ('it', 'ITA', 'it-IT'), ('sv', 'SWE', 'sv-SE'),
             ('es', 'SPA', 'es-ES')]


def test_native_language_codes_are_not_guessed_from_unrelated_aliases():
    assert GenerationOptions(language_id='xyz').language_id == 'xyz'
    assert profile_language({'language_id': 'xyz'}) is None


def test_all_native_languages_are_available_to_target_voice_selection():
    from mymio_heart.catalog import CATALOG
    from mymio_heart.expressive_speech import generation_for_language
    from mymio_heart.language_codes import speech_language_id
    for code in CATALOG[0]['language_codes']:
        assert speech_language_id(code) == code
    profile = {'reference_id': 'english', 'samples': [
        {'reference_id': 'english', 'emotion': 'neutral', 'speech_type': 'normal', 'language_id': 'en'},
        {'reference_id': 'sicilian', 'emotion': 'neutral', 'speech_type': 'normal', 'language_id': 'scn'}]}
    assert select_reference(profile, 'neutral', 'normal', 'scn')['reference_id'] == 'sicilian'
    assert generation_for_language({'language_id': 'en'}, 'scn')['language_id'] == 'scn'


def test_number_normalization_waits_for_a_language_and_prefers_explicit_target():
    from mymio_heart.language_codes import generation_language
    from mymio_heart.omnivoice_runtime import prepare_text
    def spoken(target, reference):
        options = {'normalize_text': True}
        result = prepare_text('Mam 2 koty.', generation_language(target, reference), options)
        assert options['normalize_text'] is False
        return result
    assert spoken({}, {}) == 'Mam 2 koty.'
    assert spoken({}, {'language': 'POL'}) == 'Mam dwa koty.'
    assert spoken({'language_id': 'pl-PL'}, {'language_id': 'en'}) == 'Mam dwa koty.'


def test_caption_language_uses_actual_takes_and_only_whisper_supported_codes(tmp_path, monkeypatch):
    from mymio_heart import alignment, engine
    from mymio_heart.storage import Store
    store = Store(tmp_path)
    monkeypatch.setattr(alignment, 'installed', lambda _: False)
    monkeypatch.setattr(alignment, 'align_words', lambda workspace, path, text, duration, language=None: language)
    def aligned(generation, *references):
        return engine.speech_word_timing(store, tmp_path/'render.wav', 'Hello', 1, {}, generation, references=references)
    assert aligned({}, {'language': 'Polish'}) == 'pl'
    assert aligned({'language_id': 'FRA'}, {'language_id': 'pl'}) == 'fr'
    assert aligned({}, {'language_id': 'scn'}) == {'words': [], 'word_timing': 'approximate'}
    assert aligned({}, {'language_id': 'pl'}, {'language_id': 'sv'}) is None


@pytest.mark.parametrize('code,alias,locale', LANGUAGES)
def test_generation_and_language_selection_share_the_canonical_language(code, alias, locale):
    for supplied in (code.upper(), alias, locale):
        controls = GenerationOptions(language_id=supplied)
        assert controls.language_id == code
        assert profile_language({'generation': {'language_id': supplied}}) == code
        profile = {'reference_id': 'english', 'samples': [
            {'reference_id': 'english', 'emotion': 'neutral', 'speech_type': 'normal', 'language_id': 'en'},
            {'reference_id': 'selected', 'emotion': 'happy', 'speech_type': 'normal', 'language_id': supplied}]}
        original = deepcopy(profile)
        assert select_reference(profile, 'happy', 'normal', code)['reference_id'] == 'selected'
        assert profile == original


def test_imported_polish_language_reaches_sandbox_without_a_model_call_or_live_alert(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        store.data['profiles'] = [{'id': 'polish', 'name': 'Polski głos', 'reference_id': 'reference',
            'checkpoint_id': 'omnivoice', 'generation': {'language_id': 'POL'}, 'speed': 1}]
        store.data['chat_settings'] = {'language': 'en'}
        store.data['live_settings']['default_profile_id'] = 'polish'
        store.save()
        def forbidden(*args, **kwargs):
            pytest.fail('Inspecting language metadata must not run models or broadcast speech.')
        monkeypatch.setattr(client.app.state.engine, 'synthesize', forbidden)
        response = client.get('/api/sandbox/config')
        assert response.status_code == 200
        assert response.json()['profile_languages']['polish'] == 'pl'
        assert response.json()['profile_language_sources']['polish'] == 'profile'
        assert store.data['donations'] == []

"""Task defaults stay distinct and never rewrite explicit model choices."""
from copy import deepcopy

import pytest
from fastapi.testclient import TestClient

from mymio_heart import chat, donation_analysis as analysis, speech_expression as expression
from mymio_heart.app import create_app
from mymio_heart.storage import Store


@pytest.fixture
def store(tmp_path):
    return Store(tmp_path)


def installed(monkeypatch, *identifiers):
    monkeypatch.setattr(chat, '_ready', lambda store, entry: entry['id'] in identifiers)
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'fixture'))


def test_new_repair_default_prefers_current_model_without_loading_or_saving(store, monkeypatch):
    installed(monkeypatch, *analysis.PREFERRED_REPAIR_MODELS)
    before = store.path.read_bytes()
    value = analysis.settings(store)
    assert value['model_id'] == 'auto'
    status = analysis.status(store)
    assert status['model_selection'] == 'default'
    assert status['requested_model_id'] == 'smollm2-360m-q8'
    assert status['selected_model_id'] == 'qwen3.5-0.8b-q4'
    assert 'fallback' in status['model_selection_reason']
    assert store.path.read_bytes() == before


def test_unsaved_default_uses_installed_legacy_without_changing_other_settings(store, monkeypatch):
    installed(monkeypatch, 'qwen3-0.6b-q8')
    store.data[analysis.KEY] = {'enabled': True, 'symbol_mode': 'skip'}
    before = deepcopy(store.data)
    assert analysis.settings(store)['model_id'] == 'auto'
    assert analysis.settings(store)['enabled'] is True
    assert analysis.settings(store)['symbol_mode'] == 'skip'
    status = analysis.status(store)
    assert status['requested_model_id'] == 'smollm2-360m-q8'
    assert status['selected_model_id'] == 'qwen3-0.6b-q8'
    assert 'fallback' in status['model_selection_reason']
    assert store.data == before


@pytest.mark.parametrize('identifier', ['qwen3-0.6b-q8', 'missing-explicit-model'])
def test_saved_repair_selection_is_never_overridden_by_ready_new_model(store, monkeypatch, identifier):
    installed(monkeypatch, *analysis.PREFERRED_REPAIR_MODELS)
    store.data[analysis.KEY] = {'model_id': identifier}
    assert analysis.settings(store)['model_id'] == identifier
    status = analysis.status(store)
    assert status['model_selection'] == 'manual'
    assert status['requested_model_id'] == identifier
    assert status['selected_model_id'] == (None if identifier.startswith('missing') else identifier)


def test_missing_all_models_offers_new_default_without_download(store, monkeypatch):
    installed(monkeypatch)
    assert analysis.AnalysisSettings().model_id == 'auto'
    assert analysis.settings(store)['model_id'] == 'auto'
    assert analysis.status(store)['selected_model_id'] is None


def test_style_auto_keeps_validated_task_model_and_manual_new_model_is_available(store, monkeypatch):
    installed(monkeypatch, *analysis.PREFERRED_REPAIR_MODELS)
    status = expression.status(store, 'pl')
    assert status['model_selection'] == 'auto'
    assert status['requested_model_id'] == 'bielik-1.5b-v3-q4'
    assert status['selected_model_id'] == 'qwen3-0.6b-q8'
    assert 'fallback' in status['model_selection_reason']
    store.data['speech_expression_settings'] = {'model_selection': 'manual', 'model_id': 'qwen3.5-0.8b-q4'}
    status = expression.status(store, 'pl')
    assert status['requested_model_id'] == status['selected_model_id'] == 'qwen3.5-0.8b-q4'
    assert status['model_selection'] == 'manual'


def test_polish_setup_drives_live_and_preview_defaults_without_installing(tmp_path, monkeypatch):
    installed(monkeypatch, 'bielik-1.5b-v3-q4', 'bielik-4.5b-v3-q4', *analysis.PREFERRED_REPAIR_MODELS)
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        endpoint = '/api/chat/language-preference'
        assert client.get(endpoint).json()['configured'] is False
        preference = client.put(endpoint, json={'language': 'pl'}).json()
        assert preference['language'] == 'pl' and preference['configured']
        assert preference['fast_model_id'] == 'bielik-1.5b-v3-q4'
        assert preference['quality_model_id'] == 'bielik-4.5b-v3-q4'
        assert client.get('/api/chat/status').json()['model_resolution']['selected_model_id'] == preference['quality_model_id']
        assert client.get('/api/donation-analysis/status').json()['selected_model_id'] == preference['fast_model_id']
        assert client.get('/api/speech-expression/status').json()['selected_model_id'] == preference['fast_model_id']
        assert chat.review_resolution(store)['selected_model_id'] == preference['fast_model_id']
        assert client.get('/api/sandbox/config').json()['primary_language'] == 'pl'
        assert not any(job['kind'].startswith('chat:model:') for job in store.data['jobs'])
        assert chat.primary_language(Store(tmp_path)) == 'pl'


def test_language_preference_preserves_legacy_persona_language_and_manual_review(tmp_path, monkeypatch):
    installed(monkeypatch, 'bielik-1.5b-v3-q4', 'qwen3.5-0.8b-q4')
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        settings = client.get('/api/chat/settings').json()
        store.data['chat_settings'] = {**settings, 'language': 'de', 'enabled': True}
        store.data['live_queue_settings']['review_model_id'] = 'qwen3.5-0.8b-q4'
        assert client.put('/api/chat/language-preference', json={'language': 'pl'}).status_code == 200
        assert client.get('/api/chat/settings').json()['language'] == 'de'
        assert chat.review_resolution(store, 'pl')['selected_model_id'] == 'qwen3.5-0.8b-q4'
        preview = client.get('/api/donation-analysis/status', params={'language': 'fr', 'model_id': 'auto'}).json()
        assert preview['selected_model_id'] == 'qwen3.5-0.8b-q4'
        assert client.get('/api/donation-analysis/status').json()['selected_model_id'] == 'bielik-1.5b-v3-q4'

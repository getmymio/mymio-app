"""The audio settings coder is an explicit tool, never an ambient language model."""
import asyncio
from copy import deepcopy

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from mymio_heart import chat, chat_runtime, donation_analysis, speech_expression
from mymio_heart.storage import Store
from test_chat_runtime import available_chat_model


ADVISER = 'ccore-qwen3.5-4b-3d-coder-q4'


@pytest.fixture
def client(tmp_path, monkeypatch):
    application = FastAPI()
    store = Store(tmp_path)
    application.state.store, application.state.tasks = store, set()
    for module in (chat, donation_analysis, speech_expression):
        application.include_router(module.router)
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'fixture'))
    with TestClient(application) as client:
        yield client, store


def selection(explicit=True):
    return {'language': 'pl', 'requested_model_id': ADVISER, 'selected_model_id': ADVISER,
            'fallback_used': False, 'reason': None, 'explicit_user_request': explicit}


def test_catalog_keeps_explicit_download_but_excludes_automatic_candidate_lists(client):
    client, store = client
    catalog = client.get('/api/chat/models').json()
    adviser = next(row for row in catalog if row['id'] == ADVISER)
    assert adviser['audio_settings_adviser'] is True
    assert adviser['task_scope'] == 'audio-review'
    assert adviser['automatic_selection_allowed'] is False
    assert adviser['repo'] == 'ccore/Qwen3.5-4B-3D-Coder'
    assert ADVISER not in {row['id'] for row in client.get('/api/speech-expression/models').json()}
    assert ADVISER not in {row['id'] for row in client.get('/api/donation-analysis/status').json()['models']}
    assert any(row['automatic_selection_allowed'] for row in catalog if row['id'] != ADVISER)
    assert not store.data.get('jobs')


@pytest.mark.parametrize('field', ['manual', 'language', 'fallback'])
def test_settings_reject_automatic_adviser_assignments_without_changing_other_choices(client, field):
    client, store = client
    original = client.get('/api/chat/settings').json()
    changed = deepcopy(original)
    if field == 'manual':
        changed.update(model_id=ADVISER, model_selection='manual')
    elif field == 'language':
        changed['model_by_language']['pl'] = ADVISER
    else:
        changed['fallback_model_id'] = ADVISER
    result = client.put('/api/chat/settings', json=changed)
    assert result.status_code == 422 and 'explicit Audio review' in result.json()['detail']
    assert client.get('/api/chat/settings').json() == original
    assert not store.data.get('jobs')


def test_stale_manual_or_fallback_adviser_selection_does_not_check_or_load_its_weights(client, monkeypatch):
    client, store = client
    settings = client.get('/api/chat/settings').json()
    calls = []
    def ready(_store, entry):
        calls.append(entry['id'])
        assert entry['id'] != ADVISER
        return False
    monkeypatch.setattr(chat, '_ready', ready)
    settings.update(model_selection='manual', model_id=ADVISER)
    result = chat._resolution(store, 'pl', settings)
    assert result['selected_model_id'] is None and 'reserved for explicit' in result['reason']
    assert calls == []
    settings.update(model_id=chat.DEFAULT_SETTINGS['model_id'], fallback_model_id=ADVISER)
    result = chat._resolution(store, 'pl', settings)
    assert result['selected_model_id'] is None and ADVISER not in calls


@pytest.mark.parametrize('mode', ['reply', 'classify', 'expression', 'donation-repair', 'persona-improve'])
def test_ambient_inference_cannot_run_reserved_coder_even_with_a_pinned_selection(client, monkeypatch, mode):
    _, store = client
    async def forbidden(*args, **kwargs):
        pytest.fail('Reserved coder reached the native inference owner for an ambient task.')
    monkeypatch.setattr(chat, '_infer_owned', forbidden)
    token = chat._inference_selection.set(selection())
    try:
        with pytest.raises(RuntimeError, match='only when you explicitly request'):
            asyncio.run(chat._infer(store, [], mode, 64, .1, 10))
    finally:
        chat._inference_selection.reset(token)


def test_audio_mode_without_explicit_request_cannot_load_the_adviser(client, monkeypatch):
    _, store = client
    monkeypatch.setattr(chat_runtime, 'run_local', lambda *args, **kwargs: pytest.fail('Unexpected native inference'))
    token = chat._inference_selection.set(selection(False))
    try:
        with pytest.raises(RuntimeError, match='explicitly request'):
            chat._run_local(store, chat._entry(ADVISER), [], 'audio-tune', 64, .1, 10)
    finally:
        chat._inference_selection.reset(token)


def test_explicit_audio_request_reaches_the_exact_adviser_and_preserves_global_settings(client, monkeypatch):
    client, store = client
    original = client.get('/api/chat/settings').json()
    calls = []
    def native(_store, entry, messages, mode, *args, **kwargs):
        calls.append((entry['id'], mode, chat._inference_selection.get()))
        return {'text': '{"changes":{},"reasons":{},"actions":[]}', 'finish_reason': 'stop'}
    monkeypatch.setattr(chat_runtime, 'run_local', native)
    token = chat._inference_selection.set(selection())
    try:
        response = chat._run_local(store, chat._entry(ADVISER), [], 'audio-tune', 64, .1, 10)
    finally:
        chat._inference_selection.reset(token)
    assert response['finish_reason'] == 'stop'
    assert calls == [(ADVISER, 'audio-tune', selection())]
    assert client.get('/api/chat/settings').json() == original


def test_existing_general_models_remain_usable_without_review_context(client, monkeypatch):
    _, store = client
    monkeypatch.setattr(chat_runtime, 'run_local', lambda *args, **kwargs: {'text': 'Normal reply'})
    assert chat._run_local(store, chat._entry(chat.DEFAULT_SETTINGS['model_id']), [], 'reply', 64, .1, 10)['text'] == 'Normal reply'


def test_audio_advice_cannot_substitute_another_model_even_for_an_explicit_request(client, monkeypatch):
    _, store = client
    monkeypatch.setattr(chat_runtime, 'run_local', lambda *args, **kwargs: pytest.fail('A different model reached inference.'))
    token = chat._inference_selection.set(selection())
    try:
        with pytest.raises(RuntimeError, match='ccore/Qwen3.5-4B-3D-Coder only'):
            chat._run_local(store, chat._entry(chat.DEFAULT_SETTINGS['model_id']), [], 'audio-tune', 64, .1, 10)
    finally:
        chat._inference_selection.reset(token)


@pytest.mark.parametrize('mode,explicit', [('reply', True), ('audio-tune', False)])
def test_owned_inference_rechecks_purpose_before_acquiring_native_resources(client, monkeypatch, mode, explicit):
    _, store = client
    monkeypatch.setattr(chat, '_lock', lambda store: pytest.fail('An unauthorized request acquired native resources.'))
    token = chat._inference_selection.set(selection(explicit))
    try:
        with pytest.raises(RuntimeError, match='explicitly request'):
            asyncio.run(chat._infer_owned(store, [], mode, 64, .1, 10))
    finally:
        chat._inference_selection.reset(token)


def test_explicit_advice_context_reaches_the_owned_native_thread(client, monkeypatch):
    _, store = client
    available_chat_model(monkeypatch, ADVISER)
    calls = []
    def native(_store, entry, messages, mode, *args, **kwargs):
        calls.append(chat._inference_selection.get())
        return {'text': 'Measured advice'}
    monkeypatch.setattr(chat_runtime, 'run_local', native)
    token = chat._inference_selection.set(selection())
    try:
        result, model_id = asyncio.run(chat._infer_owned(store, [], 'audio-tune', 64, .1, 10))
    finally:
        chat._inference_selection.reset(token)
    assert result['text'] == 'Measured advice' and model_id == ADVISER
    assert calls == [selection()]


def test_repair_and_delivery_settings_cannot_assign_the_review_coder(client):
    client, store = client
    for path in ('/api/donation-analysis/settings', '/api/speech-expression/settings'):
        original = client.get(path).json()
        request = {**original, 'model_id': ADVISER}
        result = client.put(path, json=request)
        assert result.status_code == 422 and 'explicit Audio review' in result.json()['detail']
        assert client.get(path).json() == original
    analysis = donation_analysis.AnalysisSettings(model_id=ADVISER).model_dump()
    expression = speech_expression.ExpressionSettings(model_selection='manual', model_id=ADVISER).model_dump()
    assert donation_analysis._selected_model(store, analysis, 'pl') is None
    assert speech_expression._model(store, expression, 'pl') is None
    assert 'reserved for explicit' in donation_analysis.status(store, analysis)['message']
    store.data['speech_expression_settings'] = {**expression, 'enabled': True}
    assert 'reserved for explicit' in speech_expression.status(store, 'pl')['message']

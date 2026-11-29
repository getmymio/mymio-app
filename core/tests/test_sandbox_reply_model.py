"""Sandbox persona models stay independent of saved Live settings and answer length."""
from copy import deepcopy

import pytest

from mymio_heart import chat, donation_analysis, reply_facts
from test_sandbox import prepare, setup, stage


SMALL_MODEL = 'smollm2-360m-q8'
LARGE_MODEL = 'gemma4-e4b-it-q4_0'
LIVE_MODEL = 'qwen3-0.6b-q8'
QUESTION = '[q] When should a team change its plan and why?'
ANSWER = 'Change the plan when the map changes. For example, regroup when a safer route opens.'


def mock_models(monkeypatch, ready):
    monkeypatch.setattr(chat, '_ready', lambda store, model: model['id'] in ready)
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'fixture'))
    calls = []

    async def fake_inference(store, messages, mode, limit, temperature, timeout):
        calls.append((chat._inference_selection.get(), mode, limit, messages))
        return {'text': ANSWER, 'finish_reason': 'stop'}

    monkeypatch.setattr(chat, '_infer', fake_inference)
    return calls


@pytest.mark.parametrize('model,mode,limit,expected', [
    (SMALL_MODEL, 'quality', 400, ANSWER),
    (LARGE_MODEL, 'fast', 64, 'Change the plan when the map changes.'),
])
def test_pinned_model_uses_requested_length_without_changing_live(setup, monkeypatch, model, mode, limit, expected):
    client, store, _ = setup
    calls = mock_models(monkeypatch, {SMALL_MODEL, LARGE_MODEL, LIVE_MODEL})
    store.data['chat_settings'] = {**deepcopy(chat.DEFAULT_SETTINGS), 'model_selection': 'manual', 'model_id': LIVE_MODEL}
    store.save()
    before, persisted = deepcopy(store.data), store.path.read_bytes()

    result = prepare(client, QUESTION, kind='question', language='en',
                     chat={'enabled': True, 'model_id': model, 'settings': {'reply_mode': mode, 'max_tokens': 400}})

    assert result['reply']['model_id'] == model and result['reply']['text'] == expected
    assert result['reply']['model_resolution'] == {
        'language': 'en', 'requested_model_id': model, 'selected_model_id': model, 'fallback_used': False, 'reason': None,
    }
    assert [(selection['selected_model_id'], task, budget) for selection, task, budget, _ in calls] == [(model, 'reply', limit)]
    assert store.data == before and store.path.read_bytes() == persisted


@pytest.mark.parametrize(('model', 'language', 'reason'), [
    (LARGE_MODEL, 'en', 'Download the selected reply model'),
    (SMALL_MODEL, 'pl', 'does not declare support'),
    ('ccore-qwen3.5-4b-3d-coder-q4', 'en', 'reserved for explicit Audio review'),
    ('removed-model-id', 'en', 'Your selected model is unavailable'),
])
def test_unavailable_pinned_model_does_not_use_fallback_or_start_work(setup, monkeypatch, model, language, reason):
    client, store, _ = setup
    calls = mock_models(monkeypatch, {LIVE_MODEL, SMALL_MODEL, 'ccore-qwen3.5-4b-3d-coder-q4'})
    monkeypatch.setattr(reply_facts, 'lookup', lambda *args, **kwargs: pytest.fail('Lookup must follow model admission.'))
    store.data['chat_settings'] = {**deepcopy(chat.DEFAULT_SETTINGS), 'fallback_model_id': LIVE_MODEL, 'current_facts': True}
    before = deepcopy(store.data)

    result = prepare(client, QUESTION, kind='question', language=language, chat={'enabled': True, 'model_id': model})

    assert result['reply'] is None and not calls
    assert stage(result, 'reply')['status'] == 'unavailable' and reason in stage(result, 'reply')['reason']
    assert store.data == before


def test_config_predicts_saved_policy_for_each_answer_length(setup, monkeypatch):
    client, store, _ = setup
    store.data[donation_analysis.KEY] = {'model_id': LIVE_MODEL}
    calls = mock_models(monkeypatch, {SMALL_MODEL, LIVE_MODEL})
    model_readiness = chat._ready
    inspected = []

    def inspect_readiness(store, model):
        inspected.append(model['id'])
        return model_readiness(store, model)

    monkeypatch.setattr(chat, '_ready', inspect_readiness)

    config = client.get('/api/sandbox/config').json()
    routes = config['model_resolution_by_reply_mode']
    assert set(routes) == {'fast', 'quality'}
    assert all(set(languages) == {language['id'] for language in config['languages']} for languages in routes.values())
    assert inspected == [model['id'] for model in config['models']]
    assert config['model_resolution_by_language'] == routes['quality']
    assert routes['fast']['en']['requested_model_id'] == routes['fast']['en']['selected_model_id'] == SMALL_MODEL
    assert routes['quality']['en']['requested_model_id'] == LARGE_MODEL
    assert routes['quality']['en']['selected_model_id'] == SMALL_MODEL and routes['quality']['en']['fallback_used']
    assert not calls

    fast = prepare(client, QUESTION, kind='question', language='en',
                   chat={'enabled': True, 'model_id': None, 'settings': {'reply_mode': 'fast'}})
    fuller = prepare(client, QUESTION, kind='question', language='en',
                     chat={'enabled': True, 'settings': {'reply_mode': 'quality'}})
    legacy = prepare(client, QUESTION, kind='question', language='en',
                     chat={'enabled': True, 'settings': {'model_selection': 'manual', 'model_id': LIVE_MODEL}})
    assert fast['reply']['model_resolution'] == routes['fast']['en']
    assert fuller['reply']['model_resolution'] == routes['quality']['en']
    assert legacy['reply']['model_id'] == LIVE_MODEL and legacy['reply']['model_resolution']['fallback_used'] is False


def test_config_lists_two_recommendations_per_length_without_changing_saved_routing(setup, monkeypatch):
    client, store, _ = setup
    calls = mock_models(monkeypatch, {'qwen3.5-0.8b-q4', 'polanka-4b-v0.3-q4', LIVE_MODEL})
    monkeypatch.setattr(chat, '_download_model', lambda *args: pytest.fail('Model recommendations must not start a download.'))
    store.data['chat_settings'] = {**deepcopy(chat.DEFAULT_SETTINGS), 'model_selection': 'manual', 'model_id': LIVE_MODEL}
    before = deepcopy(store.data)

    response = client.get('/api/sandbox/config')
    assert response.status_code == 200
    config = response.json()
    pairs = config['recommended_reply_models_by_mode']
    models = {model['id']: model for model in config['models']}
    languages = {language['id'] for language in config['languages']}
    assert set(pairs) == {'fast', 'quality'}
    for mode, recommendations in pairs.items():
        assert set(recommendations) == languages
        for language, identifiers in recommendations.items():
            assert len(identifiers) == len(set(identifiers)) == 2
            for model_id in identifiers:
                assert language in models[model_id]['language_codes']
                assert models[model_id]['automatic_selection_allowed'] is True
                assert models[model_id]['repo'] and models[model_id]['revision']
            assert config['model_resolution_by_reply_mode'][mode][language]['selected_model_id'] == LIVE_MODEL

    assert pairs['fast']['en'] == [SMALL_MODEL, 'qwen3-1.7b-q4']
    assert pairs['fast']['pl'] == ['bielik-1.5b-v3-q4', 'bielik-4.5b-v3-q4']
    assert pairs['fast']['es'] == ['qwen3-1.7b-q4', 'salamandra-2b-instruct-q4']
    assert pairs['quality']['en'] == [LARGE_MODEL, 'qwen3-4b-q4']
    assert pairs['quality']['pl'] == ['bielik-4.5b-v3-q4', 'polanka-4b-v0.3-q4']
    assert [models[model_id]['status'] for model_id in pairs['quality']['pl']] == ['available', 'ready']
    assert store.data == before and not calls


def test_pin_is_a_manual_choice_for_custom_language(setup, monkeypatch):
    client, _, _ = setup
    calls = mock_models(monkeypatch, {LARGE_MODEL})

    result = prepare(client, '[q] Por que mudar o plano?', kind='question', language='en',
                     chat={'enabled': True, 'model_id': LARGE_MODEL,
                           'settings': {'custom_reply_language': 'Português brasileiro', 'current_facts': True}})

    assert result['reply']['model_id'] == LARGE_MODEL
    assert result['reply']['custom_reply_language'] == 'Português brasileiro'
    assert result['reply'].get('current_facts') is None
    assert 'Português brasileiro' in calls[0][3][0]['content']

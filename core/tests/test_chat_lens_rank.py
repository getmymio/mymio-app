import json
from copy import deepcopy

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from mymio_heart import chat, chat_lens_rank
from mymio_heart.chat_lens_schema import MAX_TOKENS, MODE
from mymio_heart.storage import Store


HEADERS = {'X-Mymio-Chat-Lens': '1'}


def _message(identifier, text, role=None):
    return {'id': identifier, 'text': text, 'user': 'someone in chat', 'role': role}


@pytest.fixture
def app(tmp_path):
    instance = FastAPI()
    instance.state.store = Store(tmp_path)
    instance.include_router(chat_lens_rank.router)
    return instance


@pytest.fixture
def client(app):
    with TestClient(app, client=('127.0.0.1', 50000)) as conn:
        yield conn


def _rank(client, *messages, **settings):
    return client.post('/api/chat-lens/rank', headers=HEADERS, json={'messages': messages, **settings})


def test_rules_include_personal_mentions_and_not_substrings_or_repeated_chat(client, monkeypatch):
    async def unexpected_model_call(*args):
        pytest.fail('Explicit rules mode should never invoke an LLM.')

    monkeypatch.setattr(chat, '_infer', unexpected_model_call)
    response = _rank(client,
                     _message('1', 'read @Ania.'), _message('2', 'C++ tool starts at 12:05'),
                     _message('3', '@aniadev is a different handle'), _message('4', 'C++ tool starts at 12:05', 'moderator'),
                     _message('5', 'Start voting for the next game now', 'moderator'),
                     _message('6', 'kekw', 'broadcaster'), _message('7', 'Time for the final match', 'broadcaster'),
                     _message('8', 'Don’t miss raid tonight'), _message('9', 'afraid of losing again'),
                     _message('10', 'Ａｎｉａ, @Ａｎｉａ?'), _message('11', 'I missed the announcement, are the finals today?'),
                     username='@ANIA', keywords=['c++', 'raid'], model_id='rules')
    assert response.status_code == 200
    assert response.headers['Cache-Control'] == 'private, no-store'
    assert response.json() == {'mode': 'rules', 'message': None, 'model_id': None, 'highlights': [
        {'id': '10', 'priority': 100, 'reason': 'Mentioned you'},
        {'id': '1', 'priority': 100, 'reason': 'Mentioned you'},
        {'id': '8', 'priority': 91, 'reason': 'Followed term'},
        {'id': '4', 'priority': 91, 'reason': 'Followed term'},
        {'id': '7', 'priority': 88, 'reason': 'Streamer message'},
        {'id': '5', 'priority': 84, 'reason': 'Moderator notice'},
    ]}


def test_ai_scores_only_bounded_original_indexes_and_uses_small_polish_model(client, app, monkeypatch):
    before = deepcopy(app.state.store.data)
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'test'))
    monkeypatch.setattr(chat, '_ready', lambda store, entry: entry['id'] in {'bielik-1.5b-v3-q4', 'qwen3.5-0.8b-q4'})

    async def infer(store, messages, mode, max_tokens, temperature, timeout):
        assert mode == MODE and max_tokens == MAX_TOKENS and temperature == 0 and timeout <= 7
        selection = chat._inference_selection.get()
        assert selection['selected_model_id'] == 'bielik-1.5b-v3-q4'
        data = json.loads(messages[1]['content'])
        assert 1 <= len(data) <= 12 and sum(len(row['text']) for row in data) <= 1050
        assert 'someone in chat' not in messages[1]['content']
        assert all(set(row) == {'i', 'text'} for row in data)
        assert data[-1]['text'].startswith('Kiedy odbędzie się')
        return {'text': json.dumps({'h': [{'i': len(data) - 1, 'k': 'question'}]})}

    monkeypatch.setattr(chat, '_infer', infer)
    config = client.get('/api/chat-lens/config?language=pl').json()
    assert config['recommended_model_id'] == 'bielik-1.5b-v3-q4'
    assert config['runtime_available'] is True and config['language'] == 'pl'
    messages = [_message(str(i), f'Wygląda inaczej, wielu widzów o tym rozmawia. {i}' * 5) for i in range(20)]
    messages.extend([_message('question:1', 'Kiedy odbędzie się dogrywka?'), _message('direct', 'Dzięki @sarna.')])
    result = _rank(client, *messages, username='sarna', language='pl').json()
    assert result == {'mode': 'ai', 'message': None, 'model_id': 'bielik-1.5b-v3-q4', 'highlights': [
        {'id': 'direct', 'reason': 'Mentioned you', 'priority': 100},
        {'id': 'question:1', 'reason': 'Worthwhile question', 'priority': 67},
    ]}
    assert app.state.store.data == before


@pytest.mark.parametrize('text', ['freeform', '{"h":[{"i":11,"k":"answer"}]}', '{"h":[{"i":0,"k":"answer","text":"invented"}]}'])
def test_bad_model_output_uses_rules_instead_of_leaking_text(client, monkeypatch, text):
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'test'))
    monkeypatch.setattr(chat, '_ready', lambda store, entry: True)

    async def infer(*args):
        return {'text': text}

    monkeypatch.setattr(chat, '_infer', infer)
    result = _rank(client, _message('notice', 'Voting closes at 19:00 CET'), _message('unclear', 'There was much more to the explanation'), language='en').json()
    assert result['mode'] == 'rules'
    assert result['highlights'] == [{'id': 'notice', 'reason': 'Possible stream update', 'priority': 62}]
    assert 'could not finish' in result['message']


def test_skips_worker_when_busy_or_model_missing(client, app, monkeypatch):
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'test'))
    monkeypatch.setattr(chat, '_ready', lambda store, entry: False)

    async def unexpected_model_call(*args):
        pytest.fail('An uninstalled model or busy worker should never start.')

    monkeypatch.setattr(chat, '_infer', unexpected_model_call)
    messages = [_message('one', 'One useful message about todays game')]
    assert 'No selected fast model' in _rank(client, *messages).json()['message']
    mutex = chat._lock(app.state.store)
    with mutex:
        assert 'busy' in _rank(client, *messages).json()['message']


def test_only_loopback_and_private_post_can_rank_and_errors_do_not_echo_chat(client, app):
    payload = {'messages': [_message('one', 'Do not repeat this private text')] * 41}
    assert client.post('/api/chat-lens/rank', json=payload).status_code == 403
    response = client.post('/api/chat-lens/rank', headers=HEADERS, json=payload)
    assert response.status_code == 422 and 'Do not repeat' not in response.text
    oversized = client.post('/api/chat-lens/rank', headers=HEADERS, content=b'x' * (chat_lens_rank.MAX_INPUT_BYTES + 1))
    assert oversized.status_code == 413
    with TestClient(app, client=('192.0.2.7', 50000)) as remote:
        assert remote.get('/api/chat-lens/config').status_code == 403
        assert remote.post('/api/chat-lens/rank', headers=HEADERS, json=payload).status_code == 403

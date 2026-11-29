"""Single-language voices must not be reviewed by another language's model."""
import asyncio

from fastapi.testclient import TestClient
import pytest

from mymio_heart import chat
from mymio_heart.app import create_app
from mymio_heart.live_queue import review_context_for
from mymio_heart.schemas import DonationRequest
from mymio_heart.storage import Store


async def until(client, identifier):
    async with asyncio.timeout(5):
        while True:
            value = client.app.state.live_queue.find(identifier)
            if value['status'] != 'reviewing':
                return value
            await asyncio.sleep(.005)


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'test'))
    with TestClient(create_app(tmp_path)) as session:
        session.put('/api/live/queue/settings', json={'review_mode': 'llm', 'paused': True})
        store = session.app.state.store
        store.add('checkpoints', {'id': 'polish', 'language_codes': ['pl'], 'languages': ['Polish']})
        store.add('profiles', {'id': 'polish-voice', 'reference_id': 'reference', 'checkpoint_id': 'polish', 'speed': 1})
        session.put('/api/live/settings', json={'default_profile_id': 'polish-voice'})
        settings = session.get('/api/chat/settings').json()
        settings.update(language='en', model_selection='per_language')
        settings['model_by_language'].update(en='smollm2-360m-q8', pl='bielik-1.5b-v3-q4')
        session.put('/api/chat/settings', json=settings)
        yield session


def test_polish_voice_routes_review_to_saved_polish_assignment_and_pins_context(client, monkeypatch):
    monkeypatch.setattr(chat, '_ready', lambda store, entry: entry['id'] in {'smollm2-360m-q8', 'bielik-1.5b-v3-q4'})
    calls = []
    async def infer(store, messages, mode, maximum, temperature, timeout):
        calls.append(chat._inference_selection.get())
        return {'text': '{"decision":"allow","reason":"Friendly Polish thanks."}'}
    monkeypatch.setattr(chat, '_infer', infer)
    response = client.post('/api/donations', json={'user': 'Nova', 'text': 'Dziękuję za wsparcie!', 'currency': 'GBP'})
    assert response.status_code == 202
    item = client.portal.call(until, client, response.json()['id'])
    assert item['status'] == 'queued'
    assert calls[0]['language'] == 'pl' and calls[0]['selected_model_id'] == 'bielik-1.5b-v3-q4'
    assert item['_review_context'] == {'language': 'pl', 'model_id': 'bielik-1.5b-v3-q4'}
    assert '_review_context' not in client.get('/api/donations').json()[0]


def test_missing_polish_assignment_does_not_fall_back_to_installed_english_model(client, monkeypatch):
    monkeypatch.setattr(chat, '_ready', lambda store, entry: entry['id'] == 'smollm2-360m-q8')
    async def forbidden(*args):
        pytest.fail('The English-only model must not review known Polish text')
    monkeypatch.setattr(chat, '_infer', forbidden)
    response = client.post('/api/donations', json={'user': 'Nova', 'text': 'Polska wiadomość', 'currency': 'GBP'})
    item = client.portal.call(until, client, response.json()['id'])
    assert item['status'] == 'held'
    assert item['_review_context']['language'] == 'pl'


def test_explicit_review_context_is_retained_over_voice_hint(client, monkeypatch):
    calls = []
    async def classifier(store, text, kind, context):
        calls.append(context)
        return {'available': True, 'decision': 'hold', 'reason': 'Human check'}
    client.app.state.live_queue.classifier = classifier
    context = {'language': 'sv', 'model_id': 'qwen3-1.7b-q4'}
    async def publish():
        return await client.app.state.publish_donation(DonationRequest(user='Nova', text='Hej!'), review_context=context)
    item = client.portal.call(publish)
    client.portal.call(until, client, item['id'])
    assert calls == [context]


def test_unknown_pinned_language_is_not_silently_changed_to_english(tmp_path):
    store = Store(tmp_path)
    assert review_context_for(store, {'_analysis_language': 'ja'}) == {'language': 'ja', 'model_id': None}
    assert review_context_for(store, {'_review_context': {}}) == {}
    assert review_context_for(store, {}) is None


def test_saved_reading_preset_does_not_change_the_review_language_of_a_generated_reply(tmp_path):
    store = Store(tmp_path)
    item = {'source': 'assistant', 'kind': 'reply',
            '_review_context': {'language': 'en', 'model_id': 'qwen3-0.6b-q8'},
            '_processing_settings': {'language': 'pl', 'review': {'mode': 'llm', 'model_id': 'qwen3.5-0.8b-q4'}}}
    assert review_context_for(store, item) == {'language': 'en', 'model_id': 'qwen3.5-0.8b-q4'}
    assert review_context_for(store, {**item, 'source':'local'}) == {'language': 'pl', 'model_id': 'qwen3.5-0.8b-q4'}


def test_retained_reply_review_uses_known_speech_language_without_overriding_an_unknown_custom_label(tmp_path):
    store = Store(tmp_path)
    item = {'source': 'assistant', 'kind': 'reply', '_speech_plan': {'language': 'uk'},
            '_review_context': {'language': 'en', 'model_id': 'qwen3-0.6b-q8'}}
    assert review_context_for(store, item) == {'language': 'uk', 'model_id': 'qwen3-0.6b-q8'}
    old_preset = {'language': 'pl', 'review': {'mode': 'llm', 'model_id': 'qwen3.5-0.8b-q4'}}
    assert review_context_for(store, {**item, '_processing_settings': old_preset}) == {
        'language': 'uk', 'model_id': 'qwen3.5-0.8b-q4'}
    assert review_context_for(store, {**item, '_speech_plan': {'language': 'en'},
        '_review_context': {'language': 'Português brasileiro', 'model_id': None}}) == {
            'language': 'Português brasileiro', 'model_id': None}

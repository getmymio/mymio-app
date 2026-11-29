"""Setup previews keep the live companion off and can never publish an alert."""
from copy import deepcopy
from datetime import datetime, timezone
from unittest.mock import AsyncMock

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from mymio_heart import bing_news, chat, persona_public_sources, persona_video_search, reply_facts, wikipedia
from mymio_heart.storage import Store


@pytest.fixture
def client(tmp_path, monkeypatch):
    app = FastAPI()
    app.state.store = Store(tmp_path)
    app.state.tasks = set()
    app.state.publish_donation = AsyncMock(side_effect=AssertionError('Private previews cannot publish.'))
    app.include_router(chat.router)
    monkeypatch.setattr(chat, '_ready', lambda store, entry: True)
    with TestClient(app) as session:
        yield session


def prepare(client, enabled=False):
    persona = client.post('/api/chat/personas', json={
        'name': 'Polish setup persona', 'language': 'pl',
        'answers': {question['id']: 'Spokojny i serdeczny gospodarz.' for question in chat.QUESTIONS},
    }).json()
    settings = client.get('/api/chat/settings').json()
    settings.update(enabled=enabled, persona_id=persona['id'], language='pl', content_mode='standard')
    assert client.put('/api/chat/settings', json=settings).status_code == 200
    return persona


def test_private_setup_preview_keeps_off_persona_actions_review_and_delivery(client, monkeypatch):
    persona = prepare(client)
    before = deepcopy(client.get('/api/chat/settings').json())
    seen = []

    async def infer(store, messages, mode, *args):
        seen.append((mode, messages))
        return {'text': 'Miło cię widzieć!', 'device': 'cpu'}

    async def classify(store, text, kind):
        seen.append(('review', text))
        return {'decision': 'allow', 'reason': 'Friendly reply.', 'available': True}

    monkeypatch.setattr(chat, '_infer', infer)
    monkeypatch.setattr(chat, 'classify_live_text', classify)
    response = client.post('/api/chat/reply', json={'message': '[q] Jak się masz?', 'private_test': True, 'speak': False})
    assert response.status_code == 200, response.text
    value = response.json()
    assert value['private_test'] is True and value['persona_id'] == persona['id']
    assert value['language'] == 'pl' and value['action']['id'] == 'question'
    assert value['moderation']['decision'] == 'allow' and value['delivery_plan']
    assert 'queue_item' not in value
    assert [item[0] for item in seen] == ['reply', 'review']
    assert 'Spokojny i serdeczny gospodarz.' in seen[0][1][0]['content']
    assert client.get('/api/chat/settings').json() == before
    client.app.state.publish_donation.assert_not_awaited()
    assert client.get('/api/chat/history').json()[0]['private_test'] is True


@pytest.mark.parametrize('enabled', [False, True])
def test_private_preview_rejects_stream_delivery_before_inference(client, monkeypatch, enabled):
    prepare(client, enabled)
    inference = AsyncMock(side_effect=AssertionError('Conflicting flags cannot run a model.'))
    monkeypatch.setattr(chat, '_infer', inference)
    response = client.post('/api/chat/reply', json={'message': 'Private test', 'private_test': True, 'speak': True})
    assert response.status_code == 422
    assert 'private test' in response.json()['detail']
    inference.assert_not_awaited()
    client.app.state.publish_donation.assert_not_awaited()


@pytest.mark.parametrize('payload', [
    {'message': 'Normal reply'},
    {'message': 'Normal reply', 'private_test': False},
    {'message': 'Broadcast reply', 'speak': True},
])
def test_default_live_reply_still_requires_enabled_companion(client, monkeypatch, payload):
    prepare(client)
    inference = AsyncMock(side_effect=AssertionError('Disabled live replies cannot run a model.'))
    monkeypatch.setattr(chat, '_infer', inference)
    assert client.post('/api/chat/reply', json=payload).status_code == 409
    inference.assert_not_awaited()
    client.app.state.publish_donation.assert_not_awaited()


def prepare_fact_preview(client, monkeypatch, *, saved_facts=False):
    prepare(client, enabled=True)
    if saved_facts:
        settings = client.get('/api/chat/settings').json()
        assert client.put('/api/chat/settings', json={**settings, 'current_facts': True}).status_code == 200
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'fixture'))
    monkeypatch.setattr(reply_facts, '_now', lambda: datetime(2026, 11, 28, tzinfo=timezone.utc))
    inference = AsyncMock(return_value={'text': 'Dla mnie najważniejsze jest to, co faktycznie działa.', 'finish_reason': 'stop'})
    monkeypatch.setattr(chat, '_infer', inference)
    monkeypatch.setattr(chat, 'classify_live_text', AsyncMock(return_value={'decision': 'allow', 'available': True}))
    return inference


def preview(client, message, **overrides):
    response = client.post('/api/chat/reply', json={'message': message, 'private_test': True, **overrides})
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.parametrize('winner,order', [
    ('bing_news', ['bing_news']),
    ('google_news', ['bing_news', 'google_news']),
    ('youtube', ['bing_news', 'google_news', 'youtube']),
])
def test_private_lookup_override_uses_saved_locale_and_provider_order(client, monkeypatch, winner, order):
    inference = prepare_fact_preview(client, monkeypatch)
    store = client.app.state.store
    store.data['stream_context_settings'] = {'enabled': True, 'notes': 'Private OBS notes for this stream'}
    before = client.get('/api/chat/settings').json()
    calls = []

    def search(provider, language, query):
        calls.append(provider)
        assert (language, query) == ('pl', 'Nervarien Rift Legends')
        return [{'provider': provider, 'title': 'Nervarien omawia najnowszy turniej Rift Legends',
                 'url': 'https://www.youtube.com/watch?v=ZQDoxg7WSUQ' if provider == 'youtube' else 'https://sample.example/news',
                 'publisher': 'Esports desk', 'published_at': '2026-11-27T00:00:00Z'}] if provider == winner else []

    monkeypatch.setattr(bing_news, 'fetch_sources', lambda language, query, **kwargs: search('bing_news', language, query))
    monkeypatch.setattr(reply_facts, '_fetch_google_sources', lambda language, query, **kwargs: search('google_news', language, query))
    monkeypatch.setattr(persona_video_search, 'available', lambda owner: owner is store)
    monkeypatch.setattr(persona_video_search, 'search', lambda owner, language, query, **kwargs: search('youtube', language, query))
    message = 'Find me most recent news about Nervarien and Rift Legends'

    assert client.get('/api/chat/status').json()['private_current_facts_override_available'] is True
    result = preview(client, message, current_facts=True)
    assert result['private_test'] and 'queue_item' not in result
    facts = result['current_facts']
    assert facts['status'] == 'matched' and facts['provider'] == winner
    assert facts['attempted_providers'] == order == calls
    assert facts['answer_method'] == 'persona_grounded' and facts['sources_used'] == [0]
    assert 'Private OBS notes' in inference.await_args.args[1][-1]['content']

    live_test = preview(client, message, private_test=False)
    assert live_test['current_facts']['status'] == 'off' and calls == order
    assert client.get('/api/chat/settings').json() == before
    client.app.state.publish_donation.assert_not_awaited()


def test_private_lookup_override_supports_localized_wikipedia(client, monkeypatch):
    prepare_fact_preview(client, monkeypatch)

    def search(language, topic, *, timeout):
        assert (language, topic) == ('pl', 'Maria Skłodowska-Curie')
        return [{'provider': 'wikipedia', 'title': topic, 'publisher': 'Wikipedia',
                 'url': 'https://pl.wikipedia.org/wiki/Maria_Skłodowska-Curie', 'published_at': None,
                 'excerpt': 'Polska fizyczka i chemiczka. Badaczka promieniotwórczości.'}]

    monkeypatch.setattr(wikipedia, 'fetch_sources', search)
    monkeypatch.setattr(reply_facts, '_fetch_sources', lambda *args, **kwargs: pytest.fail('Background needs Wikipedia only.'))
    facts = preview(client, '[q] Kim była Maria Skłodowska-Curie?', current_facts=True)['current_facts']
    assert facts['kind'] == 'background' and facts['attempted_providers'] == ['wikipedia']
    assert facts['answer_method'] == 'persona_grounded' and facts['sources_used'] == [0]
    client.app.state.publish_donation.assert_not_awaited()


@pytest.mark.parametrize('submitted,canonical,provider', [
    ('https://youtu.be/ZQDoxg7WSUQ?t=60', 'https://www.youtube.com/watch?v=ZQDoxg7WSUQ', 'youtube'),
    ('https://www.youtube.com/shorts/ZQDoxg7WSUQ?feature=share', 'https://www.youtube.com/watch?v=ZQDoxg7WSUQ', 'youtube'),
    ('https://twitter.com/Nervarieno/status/2124239361822896503?s=99', 'https://x.com/nervarieno/status/2124239361822896503', 'x'),
])
def test_private_lookup_override_passes_only_canonical_public_link(client, monkeypatch, submitted, canonical, provider):
    prepare_fact_preview(client, monkeypatch)
    seen = []

    def reference(url, *, timeout):
        seen.append(url)
        assert url == canonical
        return [{'provider': provider, 'title': 'Publiczna wypowiedź o rozgrywkach', 'publisher': 'Nervarien',
                 'url': url, 'published_at': None, 'excerpt': 'Uczestnicy omawiali zasady turnieju.'}]

    monkeypatch.setattr(persona_public_sources, 'fetch_reference', reference)
    monkeypatch.setattr(reply_facts, '_fetch_sources', lambda *args, **kwargs: pytest.fail('Public links must not send a search query.'))
    monkeypatch.setattr(persona_video_search, 'available', lambda owner: False)
    facts = preview(client, f'Co sądzisz o tym? {submitted} Email: name@example.test', current_facts=True)['current_facts']
    assert seen == [canonical]
    assert facts['provider'] == provider and facts['attempted_providers'] == [provider]
    assert facts['sources'][0]['url'] == canonical and facts['sources_used'] == [0]
    if provider == 'x':
        assert 'excerpt' not in facts['sources'][0]
    client.app.state.publish_donation.assert_not_awaited()


def test_private_lookup_can_be_off_while_the_saved_setting_is_on(client, monkeypatch):
    prepare_fact_preview(client, monkeypatch, saved_facts=True)
    calls = []

    def search(language, query, *, attempts):
        calls.append((language, query))
        attempts.append('bing_news')
        return []

    monkeypatch.setattr(reply_facts, '_fetch_sources', search)
    monkeypatch.setattr(persona_video_search, 'available', lambda owner: False)
    monkeypatch.setattr(wikipedia, 'fetch_sources', lambda *args, **kwargs: [])
    message = 'Find me most recent news about Nervarien and Rift Legends'
    assert preview(client, message, current_facts=False)['current_facts']['status'] == 'off' and not calls
    assert preview(client, message)['current_facts']['attempted_providers'] == ['bing_news', 'wikipedia']
    assert preview(client, message, current_facts=None)['current_facts']['attempted_providers'] == ['bing_news', 'wikipedia']
    assert preview(client, message, private_test=False, current_facts=None)['current_facts']['attempted_providers'] == ['bing_news', 'wikipedia']
    assert calls == [('pl', 'Nervarien Rift Legends')] * 2
    assert client.get('/api/chat/settings').json()['current_facts'] is True


@pytest.mark.parametrize('private,current_facts', [(False, True), (False, False), (True, 'true'), (True, 0)])
def test_private_lookup_override_rejects_invalid_flags_before_work(client, monkeypatch, private, current_facts):
    lookup = AsyncMock(side_effect=AssertionError('Invalid requests must not look up facts.'))
    inference = AsyncMock(side_effect=AssertionError('Invalid requests must not run a model.'))
    monkeypatch.setattr(reply_facts, 'lookup', lookup)
    monkeypatch.setattr(chat, '_infer', inference)
    response = client.post('/api/chat/reply', json={
        'message': '[q] Find recent news about Rift Legends', 'private_test': private, 'current_facts': current_facts,
    })
    assert response.status_code == 422
    lookup.assert_not_awaited()
    inference.assert_not_awaited()
    client.app.state.publish_donation.assert_not_awaited()

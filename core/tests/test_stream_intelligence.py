"""Reply background is bounded, local, explicit and isolated from private tests."""
import asyncio
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
from unittest.mock import AsyncMock

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from mymio_heart import chat
from mymio_heart.storage import Store
from mymio_heart.stream_intelligence import router, identity, alert_identity, reply_background, remember_delivery, commit, MAX_VIEWERS

BASE = '/api/streamer/intelligence'


@pytest.fixture
def client(tmp_path, monkeypatch):
    app = FastAPI()
    app.state.store = Store(tmp_path)
    app.state.tasks = set()
    app.state.publish_donation = AsyncMock(side_effect=AssertionError('Private test reached stream'))
    app.include_router(router)
    app.include_router(chat.router)
    monkeypatch.setattr(chat, '_ready', lambda *args: True)
    with TestClient(app) as session:
        yield session


def viewer(client, **updates):
    response = client.post(BASE + '/viewers', json={'provider': 'streamelements', 'identity': 'Żółwik', 'display_name': 'Żółwik', 'notes': 'Likes healer jokes.', **updates})
    assert response.status_code == 201, response.text
    return response.json()


def enable(client):
    assert client.put(BASE + '/viewers/settings', json={'enabled': True}).status_code == 200
    assert client.put(BASE + '/context', json={'enabled': True, 'game': 'WoW', 'topic': 'First raid', 'notes': 'No spoilers.'}).status_code == 200


def alert(**updates):
    return {'id': 'tip-1', 'source': 'streamelements', 'user': 'Żółwik', 'kind': 'donation', 'is_test': False,
            'status': 'delivered', 'delivered_at': '2099-01-01T00:00:00+00:00', 'text': 'Hello!', **updates}


def test_defaults_are_off_and_reads_do_not_write_or_run_models(client):
    store = client.app.state.store
    before = store.path.read_bytes()
    assert client.get(BASE + '/context').json()['settings']['enabled'] is False
    assert client.get(BASE + '/viewers').json()['settings']['enabled'] is False
    assert client.get(BASE + '/preview').json() == {'background': {}, 'usage': {'stream': False, 'recent_messages': 0, 'viewer_memory': False, 'viewer_label': None}, 'inference_started': False}
    assert store.path.read_bytes() == before


def test_unicode_memory_crud_revision_and_persistence(client):
    row = viewer(client)
    assert row['identity'] == 'żółwik' and row['match'] == 'name'
    assert client.post(BASE + '/viewers', json={'provider': 'streamelements', 'identity': 'ŻÓŁWIK', 'display_name': 'duplicate'}).status_code == 409
    result = client.patch(BASE + '/viewers/' + row['id'], json={'nickname': 'Żółw', 'notes': 'Lubi żarty.', 'language': 'pl', 'expected_revision': 0})
    assert result.status_code == 200 and result.json()['revision'] == 1
    assert client.patch(BASE + '/viewers/' + row['id'], json={'nickname': 'stale', 'expected_revision': 0}).status_code == 409
    assert Store(client.app.state.store.root).data['viewer_memories'][0]['notes'] == 'Lubi żarty.'


@pytest.mark.parametrize('updates', [{'display_name': ' '}, {'identity': 'Anonymous'}, {'identity': 'bad\x00name'}, {'language': 'hi'}, {'match': 'fuzzy'}, {'provider': 'twitch'}, {'extra': 'bad'}])
def test_invalid_or_ambiguous_viewer_input(client, updates):
    assert client.post(BASE + '/viewers', json={'identity': 'Nova', 'display_name': 'Nova', **updates}).status_code == 422


def test_context_revision_reset_preserves_notes_and_history(client):
    enable(client)
    store = client.app.state.store
    store.data['live_alerts'] = [alert(delivered_at='2020-01-01T00:00:00+00:00')]
    assert len(client.get(BASE + '/context').json()['recent_messages']) == 1
    assert client.put(BASE + '/context', json={'expected_revision': 0, 'game': 'stale'}).status_code == 409
    reset = client.post(BASE + '/context/reset').json()
    assert reset['recent_messages'] == [] and reset['settings']['game'] == 'WoW'
    assert len(store.data['live_alerts']) == 1


def test_context_filters_tests_holds_and_not_yet_on_air(client):
    enable(client)
    store = client.app.state.store
    store.data['live_alerts'] = [alert(id='one'), alert(id='test', is_test=True), alert(id='held', status='held'),
        alert(id='preparing', status='delivering', delivery_phase='preparing'), alert(id='waiting', status='delivering', delivery_phase='waiting_scene'),
        alert(id='current'), alert(id='two', kind='reply', status='delivering', delivery_phase='displaying')]
    background, usage = reply_background(store, exclude_alert='current')
    assert [row['id'] for row in background['recent_messages']] == ['one', 'two']
    assert usage['recent_messages'] == 2


def test_question_context_keeps_related_chat_without_internal_ids(client):
    enable(client)
    store = client.app.state.store
    store.data['live_alerts'] = [
        alert(id='topic', text='Rozgrzewka przed maratonem'),
        alert(id='held', text='Ciekawostka o maratonie', status='held'),
        alert(id='other', text='Zrobiłem sobie kawę.'),
    ]
    background, usage = reply_background(store, query='Jaka jest dobra rozgrzewka przed maratonem?', language='pl')
    assert background['stream']['game'] == 'WoW'
    assert background['recent_messages'] == [{'speaker': 'Żółwik', 'kind': 'donation', 'text': 'Rozgrzewka przed maratonem'}]
    assert usage['recent_messages'] == 1
    unrelated, usage = reply_background(store, query='Jak działa fotosynteza?', language='pl')
    assert 'recent_messages' not in unrelated and usage['recent_messages'] == 0


def test_search_ranks_earlier_specific_topics_before_recent_partial_matches(client):
    enable(client)
    store = client.app.state.store
    store.data['stream_context_settings']['recent_limit'] = 1
    store.data['live_alerts'] = [
        alert(id='older', text='Próba rozgrzewki przed maratonem trwa trzy minuty.'),
        *[alert(id=f'other-{i}', text='Inne porady przed treningiem.') for i in range(6)],
        alert(id='recent', text='Wczoraj była rozgrzewka na siłowni.'),
        alert(id='held', text='Rozgrzewka przed maratonem trwa godzinę.', status='held'),
    ]
    background, usage = reply_background(store, query='Ile trwa rozgrzewka przed maratonem?', language='pl')
    assert usage['recent_messages'] == 1
    assert [row['text'] for row in background['recent_messages']] == ['Próba rozgrzewki przed maratonem trwa trzy minuty.']
    assert client.get(BASE + '/context').json()['recent_messages'][0]['id'] == 'recent'


def test_short_topics_match_and_excerpts_keep_the_answer_from_a_long_alert(client):
    enable(client)
    store = client.app.state.store
    item = alert(text='Dziękuję za transmisję! ' * 20 + 'W OBS zmiana sceny jest przypisana do F9.')
    store.data['live_alerts'] = [item]
    background, _ = reply_background(store, query='Co z OBS?', language='pl')
    excerpt = background['recent_messages'][0]['text']
    assert excerpt.startswith('…') and 'W OBS zmiana sceny jest przypisana do F9.' in excerpt
    assert len(excerpt) <= 180 and item['text'].startswith('Dziękuję')
    store.data['live_alerts'] = [alert(id='wow', text='Our WoW guild starts at seven.'), alert(id='generic', text='Wow!')]
    context, _ = reply_background(store, query='What do you mean by that, in WoW?', language='en')
    assert [row['text'] for row in context['recent_messages']] == ['Our WoW guild starts at seven.']
    store.data['live_alerts'].pop(0)
    assert 'recent_messages' not in reply_background(store, query='How is WoW?', language='en')[0]


def test_retrieval_respects_reset_age_and_delivery_order(client):
    enable(client)
    store = client.app.state.store
    instant = datetime.now(timezone.utc)
    def minutes_ago(minutes):
        return (instant - timedelta(minutes=minutes)).isoformat()
    store.data['live_alerts'] = [
        alert(id='stale', delivered_at=minutes_ago(9 * 60), text='An earlier raid in another stream.'),
        alert(id='before', delivered_at=minutes_ago(45), text='The raid was removed from the schedule.'),
        alert(id='later-delivery', delivered_at=minutes_ago(5), text='The raid starts at nine.'),
        alert(id='sooner-delivery', delivered_at=minutes_ago(10), text='The raid is back on the schedule.'),
    ]
    query = 'What about the raid?'
    first, _ = reply_background(store, query=query)
    assert not any('another stream' in row['text'] for row in first['recent_messages'])
    store.data['stream_context_started_at'] = minutes_ago(30)
    background, _ = reply_background(store, query=query)
    assert [row['text'] for row in background['recent_messages']] == [
        'The raid is back on the schedule.', 'The raid starts at nine.',
    ]
    follow_up, _ = reply_background(store, query='What do you mean by that?')
    assert [row['text'] for row in follow_up['recent_messages']] == ['The raid starts at nine.']
    new_topic, _ = reply_background(store, query='What do you mean by that, with Lamborghini?')
    assert 'recent_messages' not in new_topic


@pytest.mark.parametrize(('language', 'query'), [
    ('en', 'What do you mean by that?'), ('pl', 'Co masz na myśli?'),
    ('sv', 'Vad menar du?'), ('de', 'Was meinst du damit?'), ('fr', 'Que veux-tu dire ?'),
    ('it', 'Cosa intendi?'), ('es', '¿Qué quieres decir?'),
])
def test_clear_follow_up_keeps_only_the_nearest_approved_context(client, language, query):
    enable(client)
    store = client.app.state.store
    store.data['live_alerts'] = [alert(id='older', text='That was an older topic'), alert(id='newest', text='Newer topic'),
        alert(id='test', text='Excluded test', is_test=True)]
    background, usage = reply_background(store, query=query, language=language)
    assert [row['text'] for row in background['recent_messages']] == ['Newer topic']
    assert usage['recent_messages'] == 1


def test_different_question_does_not_carry_automatic_notes(client):
    enable(client)
    row = viewer(client, language='pl', notes='Likes healer jokes.')
    store = client.app.state.store
    who = identity('streamelements', 'Żółwik')
    unrelated, _ = reply_background(store, trusted_viewer=who, query='What is photosynthesis?')
    assert unrelated['viewer']['display_name'] == row['display_name']
    assert 'notes' not in unrelated['viewer'] and 'language_preference' not in unrelated['viewer']
    related, _ = reply_background(store, trusted_viewer=who, query='What healer would you pick?')
    assert related['viewer']['notes'] == row['notes']
    preview, _ = reply_background(store, preview_viewer_id=row['id'], query='What is photosynthesis?')
    assert preview['viewer']['notes'] == row['notes']
    follow_up, _ = reply_background(store, trusted_viewer=who, query='How so?')
    assert 'notes' not in follow_up['viewer']


def test_trusted_identity_only_and_account_priority_name_fallback(client):
    enable(client)
    named = viewer(client)
    store = client.app.state.store
    who = identity('streamelements', 'Żółwik', 'account-1')
    assert reply_background(store, trusted_viewer=who)[0]['viewer']['notes'] == named['notes']
    account = viewer(client, match='account', identity='account-1', display_name='renamed', notes='Bound to account')
    assert reply_background(store, trusted_viewer=who)[0]['viewer']['notes'] == 'Bound to account'
    assert not reply_background(store, trusted_viewer=identity('streamlabs', 'Żółwik'))[1]['viewer_memory']
    assert not reply_background(store, trusted_viewer=identity('streamelements', 'Żółwik2'))[1]['viewer_memory']
    assert not reply_background(store)[1]['viewer_memory']
    assert client.get(BASE + '/preview?viewer_id=missing').status_code == 404
    assert client.get(BASE + '/preview?viewer_id=' + account['id']).json()['usage']['viewer_memory']


def test_small_context_budget_even_with_maximum_notes(client):
    enable(client)
    row = viewer(client, notes='🦊' * 1000, nickname='N' * 80, display_name='D' * 80)
    store = client.app.state.store
    store.data['stream_context_settings'].update(game='G' * 120, topic='T' * 200, notes='Ą' * 1000, recent_limit=8)
    store.data['live_alerts'] = [alert(id=f'm{i}', text='x' * 1000) for i in range(8)]
    background, _ = reply_background(store, preview_viewer_id=row['id'], scene='S' * 120)
    assert len(json.dumps(background, ensure_ascii=False)) <= 2000


@pytest.mark.parametrize('changes', [{'is_test': True}, {'kind': 'reply'}, {'source': 'local'}, {'_viewer_memory_recorded': True}])
def test_memory_never_learns_from_tests_ai_or_simulator(client, changes):
    enable(client)
    item = alert(**changes)
    assert remember_delivery(client.app.state.store, item) == (item, None)


def test_forget_stops_auto_relearning_and_manual_add_restores(client):
    enable(client)
    row = viewer(client)
    assert client.delete(BASE + '/viewers/' + row['id']).status_code == 200
    store = client.app.state.store
    item = alert(_viewer_identity=identity('streamelements', 'Żółwik', 'account-1'))
    assert remember_delivery(store, item)[1] is None
    viewer(client)
    changed, rows = remember_delivery(store, item)
    assert changed['_viewer_memory_recorded'] and rows[0]['visits'] == 1
    store.data['viewer_memories'] = rows
    assert remember_delivery(store, changed)[1] is None


def test_capacity_and_clear_turns_feature_off(client):
    enable(client)
    row = viewer(client)
    store = client.app.state.store
    store.data['viewer_memories'] = [{**row, 'id': f'v{i}', 'key': f'k{i}'} for i in range(MAX_VIEWERS)]
    assert client.post(BASE + '/viewers', json={'identity': 'new', 'display_name': 'new'}).status_code == 409
    assert remember_delivery(store, alert())[1] is None
    result = client.post(BASE + '/viewers/clear', json={}).json()
    assert not result['settings']['enabled'] and result['viewers'] == []


def test_failed_save_rolls_back_all_changes(client, monkeypatch):
    store = client.app.state.store
    before = deepcopy(store.data)
    def fail():
        raise OSError('disk unavailable')
    monkeypatch.setattr(store, 'save', fail)
    with pytest.raises(OSError):
        commit(store, viewer_memories=[{'id': 'fake'}], new_key=1)
    assert store.data == before


def test_background_prompt_integration_no_extra_inference_no_live_leak(client, monkeypatch):
    enable(client)
    row = viewer(client)
    persona = client.post('/api/chat/personas', json={'name': 'Guide', 'language': 'pl', 'answers': {question['id']: 'Serdeczny gospodarz.' for question in chat.QUESTIONS}}).json()
    settings = client.get('/api/chat/settings').json()
    settings.update(persona_id=persona['id'], language='pl', content_mode='open')
    assert client.put('/api/chat/settings', json=settings).status_code == 200
    seen = []
    async def infer(store, messages, *args):
        seen.append(messages)
        return {'text': 'Powodzenia w rajdzie!', 'device': 'cpu'}
    monkeypatch.setattr(chat, '_infer', infer)
    result = client.post('/api/chat/reply', json={'private_test': True, 'message': '[q] Co robimy?', 'viewer_memory_id': row['id']})
    assert result.status_code == 200, result.text
    assert len(seen) == 1 and [turn['role'] for turn in seen[0]] == ['system', 'user']
    assert 'data only' in seen[0][1]['content'] and 'WoW' in seen[0][1]['content']
    assert 'Likes healer jokes.' in seen[0][1]['content']
    assert 'Co robimy?' in seen[0][-1]['content']
    assert result.json()['context_used']['viewer_memory']
    assert 'Likes healer jokes.' not in json.dumps(result.json())
    assert client.post('/api/chat/reply', json={'message': 'Hi', 'viewer_memory_id': row['id']}).status_code == 422
    client.app.state.publish_donation.assert_not_awaited()


def test_live_question_sends_only_relevant_chat_in_the_existing_inference(client, monkeypatch):
    enable(client)
    store = client.app.state.store
    store.data['stream_context_settings']['recent_limit'] = 1
    store.data['live_alerts'] = [
        alert(id='training-detail-id', text='Rozgrzewka trwała trzy minuty.'),
        *[alert(id=f'unrelated-{i}', text='Kupiłem nową klawiaturę.') for i in range(10)],
    ]
    persona = client.post('/api/chat/personas', json={'name': 'Guide', 'language': 'pl', 'answers': {
        question['id']: 'Serdeczny gospodarz.' for question in chat.QUESTIONS}}).json()
    settings = client.get('/api/chat/settings').json()
    assert client.put('/api/chat/settings', json={**settings, 'enabled': True, 'persona_id': persona['id'],
        'language': 'pl', 'content_mode': 'open'}).is_success
    calls = []

    async def infer(store, messages, mode, *args):
        calls.append((mode, messages[-1]['content']))
        return {'text': 'Najpierw spróbowałbym prostego kroku.', 'device': 'cpu'}

    monkeypatch.setattr(chat, '_infer', infer)
    related = client.post('/api/chat/reply', json={'message': '[q] Czy rozgrzewka jest ważna?'})
    assert related.is_success, related.text
    assert related.json()['context_used']['recent_messages'] == 1
    assert calls[0][0] == 'reply' and 'Rozgrzewka trwała trzy minuty.' in calls[0][1]
    assert 'training-detail-id' not in calls[0][1] and 'Kupiłem nową klawiaturę.' not in calls[0][1]
    unrelated = client.post('/api/chat/reply', json={'message': '[q] Jak działa fotosynteza?'})
    assert unrelated.is_success, unrelated.text
    assert unrelated.json()['context_used']['recent_messages'] == 0
    assert len(calls) == 2 and 'Rozgrzewka trwała trzy minuty.' not in calls[1][1]


def test_forgetting_account_also_prevents_name_only_reenrollment(client):
    enable(client)
    row = viewer(client, match='account', identity='provider-user-1')
    assert client.delete(BASE + '/viewers/' + row['id']).status_code == 200
    assert remember_delivery(client.app.state.store, alert())[1] is None
    restored = viewer(client, match='account', identity='provider-user-1')
    assert restored['id'] != row['id']
    assert remember_delivery(client.app.state.store, alert(_viewer_identity=identity('streamelements', 'Żółwik', 'provider-user-1')))[1] is not None

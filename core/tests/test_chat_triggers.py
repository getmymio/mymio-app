"""Tagged Live actions respect review, accounting, dedup and worker ownership."""
import asyncio
from copy import deepcopy
from datetime import datetime, timezone

from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart import bing_news, chat, persona_video_search, reply_facts, wikipedia
from mymio_heart.chat_actions import configuration
from mymio_heart.storage import Store


async def stop_worker(manager):
    manager.task.cancel()
    await asyncio.gather(manager.task, return_exceptions=True)
    manager.task = None


@pytest.fixture
def client(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as session:
        session.portal.call(stop_worker, session.app.state.chat_triggers)
        session.put('/api/live/queue/settings', json={'review_mode': 'manual', 'paused': True})
        settings = session.get('/api/chat/settings').json()
        settings.update(enabled=True, content_mode='open')
        assert session.put('/api/chat/settings', json=settings).status_code == 200
        monkeypatch.setattr(chat, 'chat_runtime_status', lambda store: {'available': True, 'runtime_available': True, 'message': None})
        yield session


def tip(client, text='#question What game is this?', **changes):
    response = client.post('/api/donations', json={'user': 'Nova', 'text': text, 'amount': 10, 'currency': 'GBP', **changes})
    assert response.status_code == 202, response.text
    return response.json()


def process(client):
    return client.portal.call(client.app.state.chat_triggers.process_once)


def source(client, identifier):
    return client.app.state.live_queue.find(identifier)


def approve(client, item):
    result = client.post('/api/live/queue/' + item['id'] + '/approve')
    assert result.status_code == 200, result.text


def fake_generation(client):
    calls = []
    async def generate(item, resolution):
        calls.append((item, resolution))
        return {'queue_item': {'id': 'a-generated-reply'}}
    client.app.state.chat_triggers.generate = generate
    return calls


@pytest.mark.parametrize('cleanup',[False,True])
@pytest.mark.parametrize('provider',['local','streamelements'])
def test_matched_prefix_is_displayed_and_reviewed_but_never_spoken(client,cleanup,provider):
    from mymio_heart.schemas import DonationRequest
    from test_donation_flow import wait_for
    queue, store = client.app.state.live_queue, client.app.state.store
    store.add('profiles',{'id':'voice', 'reference_id':'take', 'checkpoint_id':'model', 'speed':1, 'language_id':'pl'})
    client.put('/api/donation-analysis/settings',json={'enabled':cleanup,'language':'pl','repair_diacritics':False,'repair_spaces':False})
    client.put('/api/live/queue/settings',json={'review_mode':'llm','cooldown_seconds':0,'paused':False})
    reviews, calls = [], []
    async def review(_store,fields,kind,*args):
        reviews.append(fields)
        return {'available':True, 'decision':'allow','reason':'Fixture review.'}
    async def speak(req):
        calls.append(req)
        return {'audio_url':'/api/audio/fixture.wav','duration':.1,'sample_rate':24000}
    queue.classifier, queue.speak, queue.sleep = review, speak, lambda _:asyncio.sleep(0)
    body = 'Jak ma na imię nasza maskotka?'
    text = '[Q]: ' + body
    if provider=='local':
        item = tip(client,text,profile_id='voice')
    else:
        async def publish():
            return await client.app.state.publish_donation(DonationRequest(user='Nova',text=text,profile_id='voice'),
                source=provider,provider_event_id='tagged-1')
        item=client.portal.call(publish)
    finished = client.portal.call(wait_for,client,item['id'],lambda row:row['status']=='delivered')
    assert finished['text'] == text and finished['spoken_text'] == body
    assert finished['_chat_trigger']['resolution']['message'] == body and finished['reviewed_by'] == 'llm'
    assert reviews and text in reviews[0].values() and body in reviews[0].values()
    request, = calls
    assert request.text == body and not request.align_words


def test_action_reading_respects_snapshot_once_and_preserves_ordinary_and_native_tags(client):
    from mymio_heart.chat_triggers import speech_wording
    tagged=tip(client,'#question: [q] Ready?')
    assert speech_wording(tagged) == '[q] Ready?'
    legacy={k:v for k,v in tagged.items() if k not in ('spoken_text','_spoken_action_removed')}
    assert speech_wording(legacy) == '[q] Ready?'
    for original in ('That [q] literal.', '[unknown] Okay.', '[laughter] Great!', '!askmore hello'):
        assert speech_wording(tip(client,original))==original
    enabled=client.get('/api/chat/actions').json()
    question=next(row for row in enabled['actions'] if row['id']=='question')
    question['enabled']=False
    assert client.put('/api/chat/actions',json=enabled).is_success
    assert speech_wording(tip(client,'[q] Literal again.')) == '[q] Literal again.'


def test_removing_a_tag_cannot_bypass_anchored_moderation(client):
    client.put('/api/live/settings',json={'filter_mode':'reject','patterns':['^Blocked']})
    item=tip(client,'[q] Blocked idea')
    assert item['status']=='held' and item['spoken_text']=='' and item['text']=='[q] Blocked idea'
    calls = fake_generation(client)
    approve(client, item)
    assert not process(client) and not calls
    assert source(client, item['id'])['_chat_trigger']['status'] == 'cancelled'
    assert client.post(f"/api/chat/actions/triggers/{item['id']}/retry").status_code == 409


@pytest.mark.parametrize('cleanup', [False, True])
def test_anchored_scrub_filters_tagged_body_before_repair_or_reply(client, monkeypatch, cleanup):
    from mymio_heart import donation_analysis
    from test_donation_flow import prepared

    assert client.put('/api/live/settings', json={'filter_mode':'scrub','patterns':['^Sensitive']}).is_success
    assert client.put('/api/donation-analysis/settings', json={'enabled':cleanup}).is_success
    inputs = []

    async def analyse(store, text, *args):
        inputs.append(text)
        return {'repaired_text': text, 'spoken_text': text}

    monkeypatch.setattr(donation_analysis, 'analyse_text', analyse)
    item = tip(client, '[q] Sensitive idea')
    if cleanup:
        item = prepared(client, item['id'])
    calls = fake_generation(client)
    approve(client, item)
    assert process(client)
    expected = '[filtered] idea'
    assert inputs == ([expected] if cleanup else [])
    assert item['text'] == '[q] ' + expected
    assert item['spoken_text'] == expected
    assert calls[0][1]['message'] == expected


def test_retained_action_body_is_checked_before_it_reaches_a_persona(client):
    item = tip(client, '[q] Sensitive idea')
    approve(client, item)
    assert client.put('/api/live/settings', json={'filter_mode':'scrub','patterns':['^Sensitive']}).is_success
    calls = fake_generation(client)
    assert process(client)
    assert calls[0][1]['message'] == '[filtered] idea'


@pytest.mark.parametrize('mode', ['scrub', 'reject'])
@pytest.mark.parametrize('marker_removed', [False, True])
def test_retained_tagged_donation_filters_its_body_before_pending_repair(client, monkeypatch, mode, marker_removed):
    from mymio_heart import donation_analysis
    from test_donation_flow import wait_for

    assert client.put('/api/donation-analysis/settings', json={'enabled': False}).is_success
    item = tip(client, '[q] Sensitive idea')
    assert client.put('/api/live/settings', json={'filter_mode': mode, 'patterns': ['^Sensitive']}).is_success
    repair_inputs = []

    async def analyse(store, text, *args):
        repair_inputs.append(text)
        return {'repaired_text': text, 'spoken_text': text}

    monkeypatch.setattr(donation_analysis, 'analyse_text', analyse)
    queue = client.app.state.live_queue

    async def restore_pending():
        return await queue.persist(item['id'], status='reviewing', _analysis_pending=True,
                                   _spoken_action_removed=marker_removed,
                                   spoken_text='Sensitive idea' if marker_removed else item['text'])

    client.portal.call(restore_pending)
    updated = client.portal.call(wait_for, client, item['id'], lambda row: row['status'] == 'held')
    calls = fake_generation(client)
    approve(client, updated)
    if mode == 'reject':
        assert repair_inputs == [] and updated['spoken_text'] == ''
        assert not process(client) and not calls
        assert updated['_chat_trigger']['status'] == 'cancelled'
    else:
        assert repair_inputs == ['[filtered] idea']
        assert updated['text'] == updated['original_text'] == '[q] [filtered] idea'
        assert updated['spoken_text'] == '[filtered] idea'
        assert process(client) and calls[0][1]['message'] == '[filtered] idea'


def test_word_filtered_question_cannot_send_original_body_to_online_lookup(client, monkeypatch):
    persona = client.post('/api/chat/personas', json={'name': 'Mio', 'language': 'en',
        'answers': {item['id']: 'Calm and friendly.' for item in chat.QUESTIONS}}).json()
    settings = client.get('/api/chat/settings').json()
    assert client.put('/api/chat/settings', json={**settings, 'persona_id': persona['id'], 'current_facts': True}).is_success
    assert client.put('/api/live/settings', json={'filter_mode':'scrub','patterns':['^Sensitive']}).is_success
    monkeypatch.setattr(chat, '_ready', lambda store, entry: True)
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'fixture'))
    queried = []

    async def lookup(store, question, *args, **kwargs):
        queried.append(question)
        return None

    async def infer(store, messages, *args):
        assert all('Sensitive' not in message['content'] for message in messages)
        return {'text': 'The next round is the one that matters.'}

    monkeypatch.setattr(reply_facts, 'lookup', lookup)
    monkeypatch.setattr(chat, '_infer', infer)
    item = tip(client, '[q] Sensitive recent news about Rift Legends?')
    approve(client, item)
    assert process(client)
    assert queried == ['[filtered] recent news about Rift Legends?']
    assert source(client, item['id'])['_chat_trigger']['status'] == 'complete'


def test_held_sources_do_not_generate_and_approved_action_runs_once(client):
    calls = fake_generation(client)
    item = tip(client)
    assert item['_chat_trigger']['status'] == 'pending'
    assert process(client) is False and calls == []
    approve(client, item)
    assert process(client) is True and len(calls) == 1
    assert calls[0][1]['action']['id'] == 'question'
    assert calls[0][1]['message'] == 'What game is this?'
    assert source(client, item['id'])['_chat_trigger']['status'] == 'complete'
    assert process(client) is False and len(calls) == 1


def test_only_leading_bracket_marker_uses_the_reviewed_ingress_path(client):
    calls = fake_generation(client)
    assert '_chat_trigger' not in tip(client, 'Hi [q] what game is this?')
    item = tip(client, '  [q] what game is this?')
    approve(client, item)
    assert process(client)
    assert calls[0][1]['action']['id'] == 'question'
    assert calls[0][1]['action']['matched_tag'] == '[q]'
    assert calls[0][1]['message'] == 'what game is this?'


@pytest.mark.parametrize('mode', ['companion', 'actions', 'row'])
def test_turning_off_cancels_pending_without_destroying_rules(client, mode):
    calls = fake_generation(client)
    item = tip(client)
    approve(client, item)
    before = configuration(client.app.state.store)
    if mode == 'companion':
        settings = client.get('/api/chat/settings').json()
        settings['enabled'] = False
        assert client.put('/api/chat/settings', json=settings).status_code == 200
    else:
        values = deepcopy(before)
        if mode == 'actions':
            values['enabled'] = False
        else:
            values['actions'][0]['enabled'] = False
        assert client.put('/api/chat/actions', json=values).status_code == 200
    assert process(client) and calls == []
    assert source(client, item['id'])['_chat_trigger']['status'] == 'cancelled'
    assert client.get('/api/chat/actions/status').json()['items'][0]['can_retry'] is False
    assert configuration(client.app.state.store)['actions'][0]['prompt'] == before['actions'][0]['prompt']


def test_untagged_unknown_disabled_and_generated_replies_do_not_start_actions(client):
    assert '_chat_trigger' not in tip(client, 'A normal message')
    assert '_chat_trigger' not in tip(client, '[unknown] A message')
    assert '_chat_trigger' not in tip(client, '#question Generated message', kind='reply')
    settings = client.get('/api/chat/settings').json()
    settings['enabled'] = False
    client.put('/api/chat/settings', json=settings)
    assert '_chat_trigger' not in tip(client)
    assert not client.get('/api/chat/actions/status').json()['items']


def test_rejection_never_generates_and_snapshot_does_not_expose_custom_prompt(client):
    calls = fake_generation(client)
    item = tip(client)
    assert client.post('/api/live/queue/' + item['id'] + '/reject', json={'reason': 'Not this one.'}).status_code == 200
    assert process(client) and not calls
    state = client.get('/api/chat/actions/status').json()
    assert state['items'][0]['status'] == 'cancelled' and not state['items'][0]['can_retry']
    assert 'prompt' not in str(state) and 'resolution' not in str(state)
    dashboard = client.get('/api/streamer/dashboard').json()
    assert '_chat_trigger' not in str(dashboard)


def test_frozen_prompt_is_kept_but_later_disabled_action_is_respected(client):
    calls = fake_generation(client)
    item = tip(client)
    pinned = item['_chat_trigger']['resolution']['prompt']
    values = client.get('/api/chat/actions').json()
    values['actions'][0]['prompt'] = 'A future task.'
    client.put('/api/chat/actions', json=values)
    approve(client, item)
    assert process(client)
    assert calls[0][1]['prompt'] == pinned


def test_translated_prompt_and_language_are_pinned_until_source_passes_review(client, monkeypatch):
    from mymio_heart.schemas import DonationRequest
    settings = client.get('/api/chat/settings').json()
    settings['language'] = 'pl'
    assert client.put('/api/chat/settings', json=settings).status_code == 200
    item = tip(client, '[q] Ile wynosi siedem razy osiem?')
    frozen = item['_chat_trigger']['resolution']
    assert frozen['language'] == 'pl' and frozen['prompt_language'] == 'pl'
    settings['language'] = 'en'
    assert client.put('/api/chat/settings', json=settings).status_code == 200
    approve(client, item)
    requests = []
    async def generate(payload, request, **kwargs):
        requests.append((payload, kwargs['action_resolution']))
        child = await request.app.state.publish_donation(DonationRequest(user='Mio AI', text='Wynik to 56.', kind='reply', amount=0))
        return {'queue_item': child}
    monkeypatch.setattr(chat, 'generate_reply', generate)
    assert process(client)
    assert requests[0][0].language == 'pl'
    assert requests[0][1] == frozen


def test_failure_is_visible_and_explicit_retry_succeeds(client):
    item = tip(client)
    approve(client, item)
    async def fail(*args):
        raise HTTPException(503, 'Choose a downloaded model first.')
    client.app.state.chat_triggers.generate = fail
    assert process(client)
    state = client.get('/api/chat/actions/status').json()['items'][0]
    assert state['status'] == 'failed' and state['can_retry']
    assert 'downloaded model' in state['reason']
    assert not process(client)
    retry = client.post('/api/chat/actions/triggers/' + item['id'] + '/retry')
    assert retry.status_code == 200 and retry.json()['status'] == 'pending'
    calls = fake_generation(client)
    assert process(client) and len(calls) == 1


def test_failed_old_retained_item_can_retry_even_outside_latest_ten(client):
    item = tip(client)
    approve(client, item)
    manager = client.app.state.chat_triggers
    manager._set(item['id'], 'failed', 'A transient failure.')
    for _ in range(12):
        tip(client)
    assert item['id'] not in [value['source_id'] for value in manager.snapshot()['items']]
    result = client.post('/api/chat/actions/triggers/' + item['id'] + '/retry')
    assert result.status_code == 200 and result.json()['source_id'] == item['id']


def test_provider_retry_and_existing_child_ledger_never_generate_twice(client):
    from mymio_heart.schemas import DonationRequest
    payload = DonationRequest(user='Nova', text='#question What game?', amount=15, currency='GBP')
    item = client.portal.call(client.app.state.publish_donation, payload, 'streamlabs', 'event-1')
    duplicate = client.portal.call(client.app.state.publish_donation, payload, 'streamlabs', 'event-1')
    assert duplicate == {'id': item['id'], 'duplicate': True}
    approve(client, item)
    with client.app.state.store.lock:
        client.app.state.store.data['streamer_tip_ledger']['assistant:action:' + item['id']] = 'existing-reply'
        client.app.state.store.save()
    calls = fake_generation(client)
    assert process(client) and not calls
    assert source(client, item['id'])['_chat_trigger']['reply_id'] == 'existing-reply'


def test_storage_recovers_published_reply_without_running_model_again(client, monkeypatch):
    item = tip(client)
    approve(client, item)
    store = client.app.state.store
    save = store.save
    calls = []
    async def generate(*args):
        calls.append(True)
        store.data['streamer_tip_ledger']['assistant:action:' + item['id']] = 'existing-reply'
        save()
        monkeypatch.setattr(store, 'save', lambda: (_ for _ in ()).throw(OSError('Storage unavailable')))
        return {'queue_item': {'id': 'existing-reply'}}
    client.app.state.chat_triggers.generate = generate
    with pytest.raises(OSError):
        process(client)
    assert source(client, item['id'])['_chat_trigger']['status'] == 'running'
    monkeypatch.setattr(store, 'save', save)
    assert process(client)
    assert calls == [True]
    assert source(client, item['id'])['_chat_trigger']['status'] == 'complete'


def test_generation_receives_current_source_and_cannot_publish_after_rejection(client, monkeypatch):
    item = tip(client)
    approve(client, item)
    async def fake(payload, request, **kwargs):
        client.app.state.live_queue.clear_pending()
        from mymio_heart.schemas import DonationRequest
        return await request.app.state.publish_donation(DonationRequest(user='AI', text='Reply', amount=0, kind='reply'))
    monkeypatch.setattr(chat, 'generate_reply', fake)
    assert process(client)
    assert source(client, item['id'])['_chat_trigger']['status'] == 'failed'
    assert len(client.get('/api/live/queue').json()['items']) == 1


def test_wired_generation_uses_normal_reply_review_queue_and_counts_only_source(client, monkeypatch):
    questions = client.get('/api/chat/questions').json()['questions']
    persona = client.post('/api/chat/personas', json={'name': 'Mio', 'language': 'en',
        'answers': {item['id']: 'Calm and friendly.' for item in questions}}).json()
    settings = client.get('/api/chat/settings').json()
    settings['persona_id'] = persona['id']
    client.put('/api/chat/settings', json=settings)
    async def infer(*args):
        return {'text': 'May your next game be full of good surprises.', 'device': 'cpu'}
    monkeypatch.setattr(chat, '_infer', infer)
    item = tip(client, '#bless My next game')
    approve(client, item)
    assert process(client)
    state = source(client, item['id'])['_chat_trigger']
    assert state['status'] == 'complete' and state['reply_id']
    child = source(client, state['reply_id'])
    assert child['kind'] == 'reply' and child['amount'] == 0 and child['status'] == 'held'
    assert child['provider_event_id'] == 'action:' + item['id']
    assert '_chat_trigger' not in child
    assert client.get('/api/streamer/dashboard').json()['donation_count'] == 1
    assert not process(client)


@pytest.mark.parametrize(('provider', 'order'), [
    ('bing_news', ['bing_news']),
    ('youtube', ['bing_news', 'google_news', 'youtube']),
    ('wikipedia', ['bing_news', 'google_news', 'youtube', 'wikipedia']),
])
def test_approved_donation_question_looks_up_public_sources_before_queueing_reply(client, monkeypatch, provider, order):
    monkeypatch.setattr(reply_facts, '_now', lambda: datetime(2026, 11, 29, tzinfo=timezone.utc))
    persona = client.post('/api/chat/personas', json={'name': 'Mio', 'language': 'en',
        'answers': {item['id']: 'Calm and friendly.' for item in chat.QUESTIONS}}).json()
    settings = client.get('/api/chat/settings').json()
    assert client.put('/api/chat/settings', json={**settings, 'persona_id': persona['id'], 'current_facts': True}).is_success
    client.app.state.store.data['stream_context_settings'] = {'enabled': True, 'notes': 'Private notes about Nova.'}
    searched = []

    def search(source, language, query):
        searched.append((source, language, query))
        if source != provider:
            return []
        if source == 'wikipedia':
            return [{'provider': source, 'title': 'Rift Legends', 'published_at': None, 'publisher': 'Wikipedia',
                     'url': 'https://en.wikipedia.org/wiki/Rift_Legends',
                     'excerpt': 'Rift Legends is an esports tournament with its own competition rules.'}]
        return [{'provider': source, 'title': 'Nervarien discusses Rift Legends tournament rules',
                 'published_at': '2026-11-27T00:00:00Z', 'publisher': 'Esports desk', 'url': 'https://sample.example/news'}]

    answer = 'Clearer tournament rules sound good to me.'

    async def infer(store, messages, mode, *args):
        assert mode in {'reply', 'persona-facts'} and '<public_reference_data>' in messages[-1]['content']
        if provider == 'wikipedia':
            instructions = messages[0]['content'].casefold()
            assert 'wikipedia' in instructions and 'background' in instructions
        return {'text': '[1]\n' + answer if mode == 'persona-facts' else answer, 'finish_reason': 'stop'}

    monkeypatch.setattr(chat, '_ready', lambda store, model: True)
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'fixture'))
    monkeypatch.setattr(chat, '_infer', infer)
    monkeypatch.setattr(bing_news, 'fetch_sources', lambda language, query, **kwargs: search('bing_news', language, query))
    monkeypatch.setattr(reply_facts, '_fetch_google_sources', lambda language, query, **kwargs: search('google_news', language, query))
    monkeypatch.setattr(persona_video_search, 'available', lambda store: True)
    monkeypatch.setattr(persona_video_search, 'search', lambda store, language, query, **kwargs: search('youtube', language, query))
    monkeypatch.setattr(wikipedia, 'fetch_sources', lambda language, query, **kwargs: search('wikipedia', language, query))
    item = tip(client, '#question Find me most recent news about Nervarien and Rift Legends')
    assert not process(client) and searched == []
    approve(client, item)
    assert process(client)
    assert searched == [(source, 'en', 'Nervarien Rift Legends') for source in order]
    state = source(client, item['id'])['_chat_trigger']
    assert state['status'] == 'complete'
    child = source(client, state['reply_id'])
    assert child['kind'] == 'reply' and child['text'] == answer and child['status'] == 'held'
    reply = client.get('/api/chat/history').json()[0]
    facts = reply['current_facts']
    assert facts['provider'] == provider and facts['attempted_providers'] == order
    assert facts['answer_method'] == 'persona_grounded' and facts.get('kind') != 'background'


@pytest.mark.parametrize('child', [None, 'already-queued'])
def test_interrupted_generation_recovers_existing_reply_or_needs_explicit_retry(tmp_path, child):
    from mymio_heart.schemas import DonationRequest
    with TestClient(create_app(tmp_path)) as client:
        client.portal.call(stop_worker, client.app.state.chat_triggers)
        client.put('/api/live/queue/settings', json={'review_mode': 'manual', 'paused': True})
        settings = client.get('/api/chat/settings').json()
        settings['enabled'] = True
        client.put('/api/chat/settings', json=settings)
        item = tip(client)
        approve(client, item)
        client.app.state.chat_triggers._set(item['id'], 'running', 'Generating')
        if child:
            client.app.state.store.data['streamer_tip_ledger']['assistant:action:' + item['id']] = child
            client.app.state.store.save()
    with TestClient(create_app(tmp_path)) as client:
        restored = source(client, item['id'])['_chat_trigger']
        assert restored['status'] == ('complete' if child else 'failed')
        assert restored.get('reply_id') == child


def test_worker_close_joins_inflight_generation_and_marks_interruption(client):
    item = tip(client)
    approve(client, item)
    async def scenario():
        manager = client.app.state.chat_triggers
        entered, release = asyncio.Event(), asyncio.Event()
        async def waiting(*args):
            entered.set()
            try:
                await release.wait()
            except asyncio.CancelledError:
                await release.wait()
                raise
        manager.generate = waiting
        manager.start()
        await entered.wait()
        stopping = asyncio.create_task(manager.close())
        await asyncio.sleep(0)
        assert not stopping.done()
        release.set()
        await stopping
        assert manager.task.done()
    client.portal.call(scenario)
    assert source(client, item['id'])['_chat_trigger']['status'] == 'failed'

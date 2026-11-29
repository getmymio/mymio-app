import asyncio

import pytest
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.donation_flow import prepare_impersonation
from mymio_heart.schemas import DonationRequest


async def until(predicate):
    async with asyncio.timeout(5):
        while not predicate():
            await asyncio.sleep(.01)


@pytest.fixture
def isolated_queue(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        queue = client.app.state.live_queue
        trigger = client.app.state.chat_triggers

        async def stop_trigger():
            trigger.task.cancel()
            await asyncio.gather(trigger.task, return_exceptions=True)
        client.portal.call(stop_trigger)
        queue.sleep = lambda _: asyncio.sleep(0)
        assert client.put('/api/live/queue/settings', json={'paused': True, 'review_mode': 'off'}).status_code == 200
        yield client, queue


def tip(client, text='I love this stream.'):
    response = client.post('/api/donations', json={'user': 'Viewer', 'amount': 12, 'currency': 'PLN', 'text': text})
    assert response.status_code == 202
    return response.json()


def test_impersonation_never_prepares_unfinished_or_unreviewed_speech(isolated_queue):
    client, queue = isolated_queue
    source = tip(client)
    trigger = {'donation_route': 'impersonator', 'status': 'running'}
    item = queue.transition(source['id'], _chat_trigger=trigger)
    assert queue._next_queued() is None
    assert queue._paused_generation_candidate() is None

    rules = queue.store.data['live_settings']
    queue.store.data['live_settings'] = {**rules, 'banned_words': ['nevt'], 'filter_mode': 'reject'}
    with pytest.raises(ValueError, match='banned words'):
        prepare_impersonation(queue.store, item, {'text': 'Replay nevt.', 'language': 'en'})

    output = {'text': 'Ten stream jest fantastyczny!', 'language': 'pl', 'moderation': {
        'decision': 'hold', 'available': True, 'reason': 'Check this revised wording.'}}
    processed = prepare_impersonation(queue.store, item, output)
    revised = queue.transition(item['id'], _chat_trigger={**trigger, 'status': 'complete'}, **processed)
    assert revised['status'] == 'held'
    assert revised['text'] == source['text'] and revised['amount'] == 12
    assert revised['spoken_text'] == output['text'] and revised['_speech_language'] == 'pl'
    assert queue._next_queued() is None
    approval = client.post(f"/api/live/queue/{source['id']}/approve")
    assert approval.json()['spoken_text'] == output['text']
    assert queue._next_queued()['id'] == source['id']


def test_commentary_cannot_jump_donation_and_skipping_cancels_followup(isolated_queue):
    client, queue = isolated_queue
    source, later = tip(client), tip(client, 'Next donation.')
    delivered = []
    original_publish = client.app.state.events.publish_delivery

    async def publish(delivery, outcome):
        delivered.append((delivery['id'], delivery['kind'], delivery['text']))
        await original_publish(delivery, outcome)
    client.app.state.events.publish_delivery = publish

    async def reply(source_id, text):
        return await client.app.state.publish_donation(DonationRequest(user='Mio (AI)', amount=0, currency='PLN',
            kind='reply', text=text), source='assistant', provider_event_id='action:'+source_id)
    commentary = client.portal.call(reply, source['id'], 'Commentary on that tip.')
    repeated = client.portal.call(reply, source['id'], 'Commentary on that tip.')
    assert repeated == {'id': commentary['id'], 'duplicate': True}
    assert [item['id'] for item in queue._queued_for_delivery()] == [source['id'], later['id']]

    client.post('/api/live/queue/resume')
    client.portal.call(until, lambda: queue.find(later['id'])['status'] == 'delivered')
    assert delivered == [
        (source['id'], 'donation', 'I love this stream.'),
        (commentary['id'], 'reply', 'Commentary on that tip.'),
        (later['id'], 'donation', 'Next donation.'),
    ]
    assert queue.find(commentary['id'])['_persona_source_delivered'] is True

    client.post('/api/live/queue/pause')
    skipped = tip(client, 'I will be skipped.')
    child = client.portal.call(reply, skipped['id'], 'That original was skipped.')
    assert queue.find(child['id'])['status'] == 'queued'
    queue.transition(skipped['id'], status='rejected', delivery_phase='skipped')
    assert queue.find(child['id'])['status'] == 'rejected'
    assert queue.find(child['id'])['review_reason'].startswith('The original donation was skipped')
    client.post('/api/live/queue/resume')
    assert len(delivered) == 3


def test_live_trigger_reviews_new_persona_words_then_synthesizes_once(isolated_queue, monkeypatch):
    client, queue = isolated_queue
    from mymio_heart import chat

    route = client.get('/api/chat/settings').json()
    assert client.put('/api/chat/settings', json={**route, 'enabled': True, 'donation_mode': 'impersonator'}).status_code == 200
    assert client.put('/api/live/queue/settings', json={'paused': True, 'review_mode': 'llm'}).status_code == 200
    monkeypatch.setattr(chat, 'chat_runtime_status', lambda _: {'available': True, 'runtime_available': True, 'message': None})
    queue.store.add('profiles', {'id': 'voice', 'reference_id': 'take', 'checkpoint_id': 'model', 'speed': 1, 'language_id': 'pl'})

    reviews, readings = [], []

    async def review(_store, fields, *_):
        reviews.append(fields)
        return {'available': True, 'decision': 'hold' if 'spoken_message' in fields else 'allow', 'reason': 'Fixture verdict.'}

    async def generate(item, resolution):
        assert item['_chat_trigger']['donation_route'] == 'impersonator'
        assert resolution['message'] == 'Dobrze się tu bawię.'
        return {'text': 'Świetnie się na tym streamie bawię!', 'language': resolution['language'],
                'moderation': {'available': True, 'decision': 'allow'}}

    async def synthesize(request):
        readings.append(request)
        return {'audio_url': '/api/audio/fixture.wav', 'duration': .1, 'sample_rate': 24000}

    queue.classifier, queue.speak = review, synthesize
    trigger = client.app.state.chat_triggers
    trigger.generate = generate
    source = client.post('/api/donations', json={'user': 'Viewer', 'profile_id': 'voice', 'amount': 12, 'currency': 'PLN',
                                               'text': 'Dobrze się tu bawię.'}).json()
    client.portal.call(until, lambda: queue.find(source['id'])['status'] == 'queued')
    assert queue._next_queued() is None
    assert client.portal.call(trigger.process_once)
    client.portal.call(until, lambda: queue.find(source['id'])['status'] == 'held')
    assert reviews[-1]['message'] == source['text']
    assert reviews[-1]['spoken_message'] == 'Świetnie się na tym streamie bawię!'
    assert not readings
    assert client.post('/api/live/queue/'+source['id']+'/approve').status_code == 200
    assert client.post('/api/live/queue/resume').status_code == 200
    client.portal.call(until, lambda: queue.find(source['id'])['status'] == 'delivered')
    assert [request.text for request in readings] == ['Świetnie się na tym streamie bawię!']
    assert len(queue.store.data['live_alerts']) == 1

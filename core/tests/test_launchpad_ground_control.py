import asyncio

from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.schemas import DonationRequest


async def until(predicate):
    async with asyncio.timeout(5):
        while not predicate():
            await asyncio.sleep(.01)


def watch(client):
    events = []
    original = client.app.state.events.publish

    async def publish(frame):
        events.append(frame)
        await original(frame)

    client.app.state.events.publish = publish
    return events


def test_alert_mute_persists_and_survives_a_queue_timing_change(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        events = watch(client)
        for _ in range(2):
            result = client.put('/api/live/queue/mute?view=operator', json={'muted': True}).raise_for_status().json()
            assert result['muted'] is True
        assert client.put('/api/live/queue/mute', json={'muted': 'true'}).status_code == 422
        assert client.put('/api/live/queue/mute', json={'muted': False}, headers={'Origin': 'http://example.com'}).status_code == 403
        assert events == [{'type': 'queue_status', 'paused': False, 'muted': True}]
        assert client.put('/api/live/queue/settings', json={'paused': True}).status_code == 200
        assert client.app.state.live_queue.muted is True
        assert events[-1] == {'type': 'queue_status', 'paused': True}

    with TestClient(create_app(tmp_path)) as client:
        assert client.app.state.live_queue.muted is True
        with client.websocket_connect('/ws/events?delivery=2') as socket:
            assert socket.receive_json()['queue_muted'] is True
        assert client.get('/api/live/queue?view=operator').raise_for_status().json()['muted'] is True
        assert client.put('/api/live/queue/mute', json={'muted': False}).raise_for_status().json()['muted'] is False


def test_an_active_alert_can_be_skipped_without_waiting_or_skipping_its_replacement(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        client.put('/api/live/queue/settings', json={'review_mode': 'off', 'cooldown_seconds': 0})
        queue = client.app.state.live_queue
        events = watch(client)

        async def long_display(delay):
            await asyncio.sleep(100)

        queue.sleep = long_display
        first = client.post('/api/donations', json={'user': 'One', 'text': 'First alert'}).json()
        second = client.post('/api/donations', json={'user': 'Two', 'text': 'Next alert'}).json()
        client.portal.call(until, lambda: client.app.state.events.active_delivery() is not None)
        assert client.app.state.events.active_delivery()['donation']['id'] == first['id']
        response = client.post(f'/api/live/queue/{first["id"]}/skip?view=operator').raise_for_status().json()
        skipped = next(row for row in response['items'] if row['id'] == first['id'])
        assert skipped['delivery_phase'] == 'skipped'
        assert skipped['status'] == 'rejected'
        client.portal.call(until, lambda: (client.app.state.events.active_delivery() or {}).get('donation', {}).get('id') == second['id'])
        assert next(frame for frame in events if frame['type'] == 'alert_skipped') == {
            'type': 'alert_skipped', 'id': first['id'], 'delivered_at': queue.find(first['id'])['delivered_at'],
        }
        stale = client.post(f'/api/live/queue/{first["id"]}/skip')
        assert stale.status_code == 409 and 'no longer on screen' in stale.json()['detail']
        assert queue.find(second['id'])['delivery_phase'] == 'displaying'


def test_a_finished_alert_replay_uses_current_review_and_never_recounts_a_tip(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        client.put('/api/live/queue/settings', json={'review_mode': 'off', 'cooldown_seconds': 0})
        goal = client.post('/api/streamer/goals', json={'name': 'Main goal', 'target_amount': 100,
                                                       'currency': 'USD', 'include_test': True})
        assert goal.status_code == 201
        queue = client.app.state.live_queue
        queue.sleep = lambda _: asyncio.sleep(0)

        async def receive_tip():
            return await client.app.state.publish_donation(DonationRequest(user='Viewer', text='Thanks!', amount=8),
                                                           source='streamelements', provider_event_id='original')

        original = client.portal.call(receive_tip)
        client.portal.call(until, lambda: queue.find(original['id'])['status'] == 'delivered')
        client.put('/api/live/queue/settings', json={'review_mode': 'manual'})
        before = client.get('/api/streamer/dashboard?include_test=true').json()

        def unexpected_trigger(*args):
            raise AssertionError('replaying an alert duplicated a chat trigger')

        monkeypatch.setattr('mymio_heart.app.prepare_trigger', unexpected_trigger)
        result = client.post(f'/api/live/queue/{original["id"]}/replay?view=operator').raise_for_status().json()
        replay = next(row for row in result['items'] if row['id'] != original['id'])
        assert replay['id'] != original['id'] and replay['status'] == 'held'
        assert replay['is_test'] and replay['amount'] == original['amount']
        after = client.get('/api/streamer/dashboard?include_test=true').json()
        assert after['totals'] == before['totals'] and after['goals'] == before['goals']
        assert after['goals'][0]['current_amount'] == 8
        assert queue.find(original['id'])['status'] == 'delivered'
        assert client.post(f'/api/live/queue/{replay["id"]}/replay').status_code == 409

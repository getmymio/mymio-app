import asyncio
import json
from types import SimpleNamespace

from mymio_heart.integrations import ConnectRequest, IntegrationManager
from mymio_heart.launchpad_activity import ACTIVITY_TOPIC, CHAT_LIMIT, CHAT_TOPIC, feed_snapshot
from mymio_heart.storage import Store


def event(kind, identifier, *, second=1, platform='twitch', room='room-1'):
    return {'type': 'message', 'topic': ACTIVITY_TOPIC, 'id': f'wire-{identifier}', 'room': room,
            'data': {'type': kind, 'provider': platform, 'activityId': identifier, 'channel': room,
                     'createdAt': f'2026-11-26T00:00:{second:02d}Z',
                     'data': {'username': 'viewer', 'displayName': 'Viewer', 'providerId': 'private-user-id',
                              'avatar': 'https://example.invalid/avatar', 'email': 'private@example.invalid'}}}


def chat(kind, second, *, platform='twitch', room='room-1', **extra):
    return {'type': 'message', 'topic': CHAT_TOPIC, 'room': room,
            'data': {'v': 1, 'event': kind, 'provider': platform, 'channel': {'id': room, 'login': 'stream'},
                     'sent_at': f'2026-11-26T00:00:{second:02d}Z', **extra}}


def snapshot(manager):
    return feed_snapshot(SimpleNamespace(state=SimpleNamespace(integrations=manager)))


def test_activity_history_and_tip_dedup_are_separate_from_alert_delivery(tmp_path):
    async def scenario():
        manager = IntegrationManager(Store(tmp_path), None)
        manager.store.data['donations'] = [
            {'id': f'tip-{index}', 'source': 'streamlabs', 'user': 'Viewer', 'amount': 4, 'currency': 'EUR',
             'created_at': f'2026-11-26T00:00:0{index}Z', 'is_test': index == 3} for index in (1, 2, 3)
        ]
        manager.receive('streamelements', event('tip', 'duplicate-tip'))
        follow = event('follow', 'follow-id', platform='kick')
        manager.receive('streamelements', follow)
        manager.receive('streamelements', {**follow, 'id': 'another-wire-id'})
        manager.receive('streamelements', event('communityGiftPurchase', 'gift-first', second=2))
        manager.receive('streamelements', event('communityGiftPurchase', 'gift-repeat', second=3))
        manager.receive('streamelements', event('sponsor', 'member', second=4, platform='youtube'))
        before = snapshot(manager)['activity']
        assert [row['kind'] for row in before] == ['membership', 'subscription_gift', 'subscription_gift', 'tip', 'follow', 'tip']
        assert [row['first_seen'] for row in before if row['kind'] == 'subscription_gift'] == [False, True]
        assert [(row['alert_id'], row['first_seen']) for row in before if row['kind'] == 'tip'] == [('tip-2', False), ('tip-1', True)]
        assert manager.pending.empty()
        assert 'private' not in json.dumps(before)
        assert 'example.invalid' not in json.dumps(before)
        await manager.close()

        restored = IntegrationManager(Store(tmp_path), None)
        assert snapshot(restored)['activity'] == before
        assert snapshot(restored)['chat'] == []
        await restored.close()

    asyncio.run(scenario())


def test_chat_deduplicates_and_obeys_out_of_order_moderation(tmp_path):
    manager = IntegrationManager(Store(tmp_path), None)
    author = {'id': 'private-account', 'name': 'Display name', 'login': 'login', 'avatar_url': 'private-image'}

    def receive(kind, second, **data):
        manager.receive('streamelements', chat(kind, second, **data))

    receive('message_deleted', 5, message_id='removed')
    receive('message', 4, id='removed', author=author, text='Never appears')
    receive('message', 3, id='ban-old', author=author, text='Old message')
    # A moderation event may lack the account ID even though messages have it.
    receive('user_cleared', 6, user={'login': 'LOGIN'})
    receive('message', 2, id='late', author=author, text='Also never appears')
    receive('message', 7, id='return', author=author, text='Returning viewer')
    receive('message', 7, id='return', author=author, text='Returning viewer')
    receive('message', 7, id='return', author=author, text='Other platform', platform='youtube')
    receive('chat_cleared', 8)
    receive('message', 7, id='late-room', author=author, text='Out of order')
    receive('message', 9, id='safe', author=author, text='Nice! 👩‍👩‍👧‍👦\u0000')

    state = snapshot(manager)
    assert [row['text'] for row in state['chat']] == ['Nice! 👩‍👩‍👧‍👦', 'Other platform']
    assert [row['platform'] for row in state['chat']] == ['twitch', 'youtube']
    assert 'private' not in json.dumps(state)
    assert manager.pending.empty()
    for count in range(CHAT_LIMIT + 5):
        receive('message', 10, id=f'new-{count}', author=author, text=str(count))
    assert len(snapshot(manager)['chat']) == CHAT_LIMIT
    asyncio.run(manager.disconnect('streamelements'))
    assert snapshot(manager)['chat'] == []


def test_streamelements_topics_authenticate_independently(tmp_path, monkeypatch):
    async def scenario():
        sent = asyncio.Queue()
        received = asyncio.Queue()
        delivered = asyncio.Event()

        class Connection:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *_):
                pass

            async def recv(self):
                return await received.get()

            async def send(self, body):
                sent.put_nowait(json.loads(body))

        async def deliver(*_):
            delivered.set()
            return {}

        monkeypatch.setattr('websockets.asyncio.client.connect', lambda *args, **kwargs: Connection())
        manager = IntegrationManager(Store(tmp_path), deliver)
        state = manager.states['streamelements']
        state.credentials = ConnectRequest(token='private-token', channel_id='selected-room')
        task = asyncio.create_task(manager._streamelements(state))

        def push(payload):
            received.put_nowait(json.dumps(payload))

        push({'type': 'welcome'})
        requests = [await asyncio.wait_for(sent.get(), 2) for _ in range(3)]
        assert [request['data']['topic'] for request in requests] == ['channel.tips', ACTIVITY_TOPIC, CHAT_TOPIC]
        assert all(request['data']['room'] == 'selected-room' for request in requests)
        push({'type': 'response', 'nonce': requests[2]['nonce'], 'error': 'err_unauthorized'})
        push({'type': 'response', 'nonce': requests[1]['nonce'], 'data': {'room': 'canonical-room'}})
        push({'type': 'response', 'nonce': requests[0]['nonce']})
        push(chat('message', 1, id='denied', author={'name': 'Viewer'}, text='Unauthorised topic'))
        push(event('follow', 'wrong-room'))
        push(event('follow', 'right-room', room='canonical-room'))
        push({'type': 'message', 'topic': 'channel.tips', 'data': {'_id': 'tip-id', 'status': 'success',
              'approved': 'allowed', 'donation': {'user': {'username': 'Viewer'}, 'amount': 2, 'currency': 'EUR'}}})
        await asyncio.wait_for(delivered.wait(), 2)
        result = snapshot(manager)
        assert result['providers'][0]['status'] == 'connected'
        assert result['providers'][0]['activity_status'] == 'connected'
        assert result['providers'][0]['chat_status'] == 'permission_required'
        assert result['chat'] == []
        assert [row['channel'] for row in result['activity']] == ['canonical-room']
        assert 'private-token' not in json.dumps(result)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await manager.close()

    asyncio.run(scenario())

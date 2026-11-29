from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from mymio_heart.app import create_app


HEADERS = {'X-Mymio-Launchpad': '1', 'Origin': 'http://127.0.0.1:8765'}
SETUP = '/api/streamer/chat-overlay'


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 52001)) as live:
        yield live


def connect(client, options=''):
    key = client.get(SETUP, headers=HEADERS).json()['key']
    return client.websocket_connect('/ws/chat-overlay?key=' + key + options, headers=HEADERS)


def event(platform, message_id, text, *, user='Viewer', target='1', timestamp=None):
    sent = timestamp or datetime.now(timezone.utc)
    return {'type': 'message', 'topic': 'channel.chat', 'data': {'v': 1, 'event': 'message', 'provider': platform,
        'channel': {'id': 'se-' + platform, 'provider_id': '42', 'login': platform + '-owner'},
        'id': message_id, 'author': {'id': target, 'name': user, 'login': 'viewer', 'roles': []},
        'text': text, 'sent_at': sent.isoformat()}}


def incoming(client, *events):
    async def ingest():
        for payload in events:
            client.app.state.integrations.receive('streamelements', payload)
    client.portal.call(ingest)


def test_overlay_source_key_is_private_persisted_and_required(client):
    assert client.get(SETUP).status_code == 403
    forbidden = client.get(SETUP, headers={**HEADERS, 'Origin': 'https://unrelated.example'})
    assert forbidden.status_code == 403
    source = client.get(SETUP, headers=HEADERS)
    assert source.headers['Cache-Control'] == 'no-store'
    assert len(source.json()['key']) == 32
    assert set(source.json()['providers']) == {'twitch', 'kick', 'youtube'}
    assert 'token' not in source.text.casefold()
    for endpoint, code in (
        ('/ws/chat-overlay', 4403),
        ('/ws/chat-overlay?key=' + source.json()['key'] + '&limit=31', 4400),
        ('/ws/chat-overlay?key=' + source.json()['key'] + '&platforms=x', 4400),
    ):
        with client.websocket_connect(endpoint) as socket:
            with pytest.raises(WebSocketDisconnect) as error:
                socket.receive_json()
            assert error.value.code == code
    with TestClient(create_app(client.app.state.store.root), client=('127.0.0.1', 52002)) as restarted:
        assert restarted.get(SETUP, headers=HEADERS).json()['key'] == source.json()['key']


def test_three_platforms_merge_and_filter_in_chronological_order(client):
    past = datetime.now(timezone.utc) - timedelta(minutes=5)
    with connect(client) as socket:
        assert socket.receive_json() == {'type': 'chat_overlay', 'items': []}
        incoming(client, event('youtube', 'stale', 'Old message', timestamp=past),
                 event('twitch', 'same', 'Cześć!', user='Twitch viewer'),
                 event('x', 'hidden', 'Excluded provider'),
                 event('kick', 'same', 'Kick chat', user='Kick viewer'),
                 event('youtube', 'same', 'Héllo', user='YouTube viewer'),
                 event('twitch', 'same', 'Duplicate message'))
        frame = socket.receive_json()
        assert frame['type'] == 'chat_overlay'
        assert [(row['platform'], row['text']) for row in frame['items']] == [
            ('twitch', 'Cześć!'), ('kick', 'Kick chat'), ('youtube', 'Héllo')]
        assert all(set(row) == {'id', 'platform', 'user', 'text', 'created_at'} for row in frame['items'])
        with connect(client, '&platforms=twitch,youtube&limit=1') as filtered:
            assert [row['platform'] for row in filtered.receive_json()['items']] == ['youtube']
        deletion = event('twitch', 'same', '')
        deletion['data'].update(event='message_deleted', message_id='same')
        incoming(client, deletion)
        assert [row['platform'] for row in socket.receive_json()['items']] == ['kick', 'youtube']


def test_direct_feed_is_requested_only_while_needed_with_bot_off(client, monkeypatch):
    bot = client.app.state.chatbot_live
    integrations = client.app.state.integrations
    measurements = []

    async def listen_twitch(_callback, *, chat, redemptions, moderation):
        measurements.append(('twitch', chat, redemptions, moderation))

    async def listen_youtube(_callback, *, enabled):
        measurements.append(('youtube', enabled))

    for platform, callback in [('twitch', listen_twitch), ('youtube', listen_youtube)]:
        monkeypatch.setattr(bot.provider(platform), 'set_event_handler', callback)
        monkeypatch.setattr(bot.provider(platform), 'status', lambda platform=platform: {
            'connected': True, 'channel': {'id': '42', 'login': platform + '-owner'},
            'capabilities': {'chat_read': True}, 'events': {},
        })

    with connect(client, '&platforms=twitch,youtube') as socket:
        assert socket.receive_json()['type'] == 'chat_overlay'
        assert measurements == [('twitch', True, False, True), ('youtube', True)]
        assert not bot.settings.enabled and not bot.settings.persona_replies
        client.portal.call(bot.direct_events, {'kind': 'chat', 'platform': 'twitch', 'id': 'provider-chat', 'channel_id': '42',
                                              'user_id': '1', 'user': 'Viewer', 'login': 'viewer', 'text': 'Message'})
        assert [row['text'] for row in socket.receive_json()['items']] == ['Message']
        incoming(client, event('twitch', 'provider-chat', 'Message'), event('youtube', 'another', 'Second'))
        assert [row['text'] for row in socket.receive_json()['items']] == ['Message', 'Second']
        client.portal.call(integrations.disconnect, 'streamelements')
        assert [row['text'] for row in socket.receive_json()['items']] == ['Message']
    assert measurements[-2:] == [('twitch', False, False, False), ('youtube', False)]
    assert not bot.settings.enabled


def test_provider_moderation_removes_already_visible_direct_messages(client, monkeypatch):
    from mymio_heart.twitch_eventsub import CHAT_DELETE, event_message
    from mymio_heart.youtube_chat import chat_event

    bot = client.app.state.chatbot_live
    for platform in ('twitch', 'youtube'):
        monkeypatch.setattr(bot.provider(platform), 'status', lambda platform=platform: {
            'connected': True, 'channel': {'id': '42', 'login': platform + '-owner'},
            'capabilities': {'chat_read': True}, 'events': {},
        })
    with connect(client) as socket:
        assert socket.receive_json()['items'] == []
        incoming(client, event('twitch', 'twitch-message', 'Twitch chat'), event('youtube', 'youtube-message', 'YouTube chat'))
        assert len(socket.receive_json()['items']) == 2
        now = datetime.now(timezone.utc).isoformat()
        notice = event_message(CHAT_DELETE, {'broadcaster_user_id': '42', 'message_id': 'twitch-message', 'target_user_id': '83'}, '42', now)
        assert notice['kind'] == 'message_deleted'
        client.portal.call(bot.direct_events, notice)
        assert [row['platform'] for row in socket.receive_json()['items']] == ['youtube']
        tombstone = chat_event({'id': 'youtube-message', 'snippet': {'type': 'tombstone', 'liveChatId': 'CHAT', 'publishedAt': now}}, '42', 'CHAT')
        assert tombstone['kind'] == 'message_deleted'
        client.portal.call(bot.direct_events, tombstone)
        assert socket.receive_json()['items'] == []


def test_successful_moderation_removes_kick_and_youtube_from_onscreen_feed(client, monkeypatch):
    bot = client.app.state.chatbot_live
    receipts = []

    async def execute(operation, data):
        receipts.append((operation, data))
        return {'message': 'Provider confirmed'}

    for platform in ('kick', 'youtube'):
        monkeypatch.setattr(bot.provider(platform), 'execute', execute)
        monkeypatch.setattr(bot.provider(platform), 'status', lambda platform=platform: {
            'connected': True, 'channel': {'id': '42', 'login': platform + '-owner'},
            'capabilities': {'chat_read': True}, 'events': {},
        })
    settings = client.get('/api/chatbot/live').json()['settings']
    assert client.put('/api/chatbot/live', headers=HEADERS, json={**settings, 'enabled': True, 'platforms': ['kick', 'youtube']}).is_success
    with connect(client) as socket:
        assert socket.receive_json()['items'] == []
        incoming(client, event('kick', 'kick-1', 'Kick remove'))
        client.portal.call(bot.direct_events, {'kind': 'chat', 'platform': 'youtube', 'id': 'youtube-1', 'channel_id': '42',
                                              'user_id': '1', 'user': 'Viewer', 'login': 'viewer', 'text': 'YouTube remove'})
        assert {row['platform'] for row in socket.receive_json()['items']} == {'kick', 'youtube'}
        client.portal.call(bot.messages.join)
        rows = client.get('/api/chatbot/live').json()['recent']
        for provider, action, remaining in (('kick', 'delete', ['youtube']), ('youtube', 'timeout', [])):
            identifier = next(row['id'] for row in rows if row['platform'] == provider)
            assert client.post('/api/chatbot/live/flag/'+identifier, headers=HEADERS).is_success
            review = client.get('/api/chatbot/live').json()['items'][0]['id']
            assert client.post('/api/chatbot/live/review/'+review, headers=HEADERS, json={'action': action}).is_success
            assert [row['platform'] for row in socket.receive_json()['items']] == remaining
    assert receipts == [('kick_delete_chat', {'message_id': 'kick-1'}), ('youtube_ban_user', {'user_id': '1', 'duration': 300})]

"""Exercise provider streaming through the real Live chat and overlay endpoints."""
import asyncio
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from mymio_heart import launchpad
from mymio_heart.app import create_app
from mymio_heart.youtube_chat import YouTubeChatControl
from test_youtube_chat import FakeGoogle, TOKEN, VIDEO, msg


HEADERS = {'X-Mymio-Launchpad': '1', 'Origin': 'http://127.0.0.1:8765'}


def _message(identifier, text, *, when=None):
    item = msg(identifier, when=when)
    item['snippet']['textMessageDetails']['messageText'] = text
    return item


async def _until(condition):
    async with asyncio.timeout(5):
        while not condition():
            await asyncio.sleep(.01)


def test_one_youtube_stream_feeds_overlay_and_bot_then_falls_back_once(tmp_path, monkeypatch):
    from mymio_heart.youtube_chat_stream import StreamError

    google = FakeGoogle()
    history = _message('history', 'Old message from before connecting',
                       when=datetime.now(timezone.utc) - timedelta(minutes=1))
    send_first, remove_first, fallback = asyncio.Event(), asyncio.Event(), asyncio.Event()
    streams = []

    async def stream_list(token, chat_id, page_token, timeout):
        assert (token, chat_id) == (TOKEN, 'chat-id')
        streams.append(page_token)
        await send_first.wait()
        yield {'items': [history, first, first], 'nextPageToken': 'stream-page'}
        await remove_first.wait()
        yield {'items': [{'id': 'flagged', 'snippet': {'type': 'tombstone', 'liveChatId': chat_id,
                          'publishedAt': datetime.now(timezone.utc).isoformat()}}],
               'nextPageToken': 'removal-page'}
        await fallback.wait()
        raise StreamError('UNSUPPORTED')

    monkeypatch.setattr(launchpad, 'YouTubeChatControl', lambda: YouTubeChatControl(google, stream_list=stream_list))
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 52003)) as client:
        connected = client.put('/api/launchpad/youtube', headers=HEADERS, json={'token': TOKEN, 'video_id': VIDEO})
        assert connected.is_success and TOKEN not in connected.text
        overlay = client.get('/api/streamer/chat-overlay', headers=HEADERS).json()
        bot = client.app.state.chatbot_live
        feed = client.app.state.integrations.launchpad_feed
        assert not bot.settings.enabled

        with client.websocket_connect('/ws/chat-overlay?platforms=youtube&key=' + overlay['key'], headers=HEADERS) as socket:
            assert socket.receive_json() == {'type': 'chat_overlay', 'items': []}
            client.portal.call(_until, lambda: len(streams) == 1)
            updated = client.put('/api/chatbot/live', headers=HEADERS, json={
                **bot.settings.model_dump(mode='json'), 'enabled': True, 'platforms': ['youtube'], 'flag_links': True,
            })
            assert updated.is_success, updated.text

            flagged_text = 'See https://example.invalid/unsafe'
            new_text = 'New message after fallback'
            first, second = _message('flagged', flagged_text), _message('new', new_text)
            google.reply({'items': [first, second], 'nextPageToken': 'rest-page', 'pollingIntervalMillis': 30_000})
            client.portal.call(send_first.set)
            client.portal.call(_until, lambda: len(feed.chat) == 1)
            frame = socket.receive_json()
            assert [(item['platform'], item['text']) for item in frame['items']] == [('youtube', flagged_text)]
            status = client.get('/api/launchpad/youtube', headers=HEADERS).json()
            assert status['events']['transport'] == 'streaming'

            client.portal.call(remove_first.set)
            client.portal.call(_until, lambda: not feed.chat)
            assert socket.receive_json() == {'type': 'chat_overlay', 'items': []}

            client.portal.call(fallback.set)
            client.portal.call(_until, lambda: len(feed.chat) == 1)
            assert [row['text'] for row in socket.receive_json()['items']] == [new_text]
            client.portal.call(bot.messages.join)
            state = client.get('/api/chatbot/live', headers=HEADERS).json()
            assert state['providers']['youtube']['events']['transport'] == 'polling'
            assert [row['original'] for row in state['recent']] == [new_text, flagged_text]
            assert len(state['items']) == 1 and state['items'][0]['kind'] == 'moderation'
            assert len(streams) == 1
            assert [call[0] for call in google.calls if call[1] == '/youtube/v3/liveChat/messages'] == ['GET']
            item = state['items'][0]
            assert client.post('/api/chatbot/live/review/' + item['id'], headers=HEADERS,
                               json={'action': 'dismiss'}).is_success

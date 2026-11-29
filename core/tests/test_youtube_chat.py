import asyncio
from datetime import datetime, timedelta, timezone
import sys
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import pytest

from mymio_heart import youtube_chat as youtube
from mymio_heart.youtube_chat_stream import StreamError


OWNER = 'UC'+'a'*22
VISITOR = 'UC'+'b'*22
VIDEO = 'aBC_1234-xY'
TOKEN = 'opaque-youtube-token'


class FakeGoogle:
    def __init__(self, *, read_only=False, channel=OWNER):
        self.calls = []
        self.responses = []
        self.scope = 'https://www.googleapis.com/auth/youtube.readonly' if read_only else 'https://www.googleapis.com/auth/youtube.force-ssl'
        self.channels = [{'id': OWNER, 'snippet': {'title': 'Channel name', 'customUrl': '@owner'}}]
        self.broadcasts = [{'id': VIDEO, 'snippet': {'channelId': channel, 'liveChatId': 'chat-id', 'title': 'Live stream'},
                            'status': {'lifeCycleStatus': 'live'}}]

    async def __call__(self, method, path, token=None, query=None, body=None):
        self.calls.append((method, path, token, query, body))
        if path == '/oauth2/v2/tokeninfo':
            assert query == {'access_token':TOKEN} and token is None
            return 200, {'scope':self.scope,'expires_in':3600,'private':'hidden'}
        assert token == TOKEN
        if path == '/youtube/v3/channels':
            return 200, {'items': self.channels}
        if path == '/youtube/v3/liveBroadcasts':
            return 200, {'items': self.broadcasts}
        if self.responses:
            return self.responses.pop(0)
        raise AssertionError(f'Unexpected API call {method} {path}')

    def reply(self, data=None, code=200):
        self.responses.append((code, data or {}))


def item(identifier, *, status='active', chat='chat-id'):
    return {'id': identifier, 'snippet': {'type': 'pollEvent', 'liveChatId': chat,
        'pollDetails': {'metadata': {'questionText': 'Next game?', 'status': status,
            'options': [{'optionText': 'A', 'tally': '31'}, {'optionText': 'B', 'tally': '19'}]}}}}


def msg(identifier, *, owner=False, chat='chat-id', when=None):
    user_id = OWNER if owner else VISITOR
    when = when or datetime.now(timezone.utc)+timedelta(seconds=1)
    return {'id': identifier,'snippet': {'type':'textMessageEvent', 'liveChatId':chat, 'publishedAt':when.isoformat(),
            'textMessageDetails':{'messageText':'!ask how are you?'}, 'authorChannelId':user_id},
            'authorDetails': {'channelId':user_id, 'displayName':'Guest', 'isChatOwner':owner, 'isChatModerator':False}}


def test_youtube_requires_channel_owner_and_does_not_publish_token():
    async def scenario():
        api = FakeGoogle(channel=VISITOR)
        control = youtube.YouTubeChatControl(api, stream_list=None)
        assert not control.status()['connected']
        with pytest.raises(HTTPException, match='does not own'):
            await control.connect(TOKEN, f'https://www.youtube.com/live/{VIDEO}')
        assert api.calls[-1][3]['id'] == VIDEO
        assert not control.status()['connected']
        with pytest.raises(HTTPException, match='live video URL'):
            await control.connect(TOKEN, f'https://www.youtube.com@other.example/live/{VIDEO}')

        api.broadcasts[0]['snippet']['channelId'] = OWNER
        status = await control.connect(TOKEN)
        assert status['connected'] and TOKEN not in repr(status)
        assert status['channel'] == {'id':OWNER,'login':'@owner'}
        assert status['broadcast'] == {'id':VIDEO,'title':'Live stream'}
        assert all(status['capabilities'].values())
        assert api.calls[-1][3]['broadcastStatus'] == 'active'
        assert 'mine' not in api.calls[-1][3]
        await control.close()
        assert not control.status()['connected']

    asyncio.run(scenario())


def test_youtube_live_poll_create_read_tally_and_end():
    async def scenario():
        api = FakeGoogle()
        control = youtube.YouTubeChatControl(api, stream_list=None)
        await control.connect(TOKEN)
        with pytest.raises(HTTPException, match='different name'):
            await control.execute('youtube_create_poll', {'title':'Next game?','choices':['A','a']})
        with pytest.raises(HTTPException, match='at most 4'):
            await control.execute('youtube_create_poll', {'title':'Next game?','choices':['A','B','C','D','E']})
        api.reply(item('poll-1'))
        result = await control.execute('youtube_create_poll', {'title':'Next game?','choices':['A','B']})
        assert result['polls'] == [{'id':'poll-1','title':'Next game?','status':'ACTIVE',
                                   'choices':[{'title':'A','votes':31},{'title':'B','votes':19}]}]
        assert api.calls[-1] == ('POST', '/youtube/v3/liveChat/messages', TOKEN, {'part':'snippet'},
            {'snippet':{'liveChatId':'chat-id','type':'pollEvent','pollDetails':{'metadata':{'questionText':'Next game?',
                'options':[{'optionText':'A'},{'optionText':'B'}]}}}})
        assert (await control.execute('youtube_polls', {})) == {'polls':result['polls']}
        with pytest.raises(HTTPException, match='no longer active'):
            await control.execute('youtube_end_poll', {'id':'different'})
        api.reply(item('poll-1', status='closed'))
        closed = await control.execute('youtube_end_poll', {'id':'poll-1'})
        assert closed['polls'][0]['status'] == 'CLOSED'
        assert api.calls[-1] == ('POST','/youtube/v3/liveChat/messages/transition',TOKEN,
                                {'part':'snippet','id':'poll-1','status':'closed'},None)
        assert (await control.execute('youtube_polls', {})) == {'polls':[]}
        await control.close()

    asyncio.run(scenario())


def test_youtube_moderation_actions_and_readonly_capabilities():
    async def scenario():
        api = FakeGoogle(read_only=True)
        control = youtube.YouTubeChatControl(api, stream_list=None)
        await control.connect(TOKEN)
        assert control.status()['capabilities']['chat_read'] and not control.status()['capabilities']['chat_send']
        with pytest.raises(HTTPException, match='permission to write'):
            await control.execute('youtube_send_chat', {'message':'Hello'})
        api.scope = 'https://www.googleapis.com/auth/youtube'
        await control.connect(TOKEN)
        api.reply(msg('outgoing', owner=True))
        await control.execute('youtube_send_chat', {'message':'Hello chat'})
        assert api.calls[-1][4] == {'snippet':{'liveChatId':'chat-id','type':'textMessageEvent',
                                               'textMessageDetails':{'messageText':'Hello chat'}}}
        api.reply(code=204)
        await control.execute('youtube_delete_chat_message', {'message_id':'viewer-message'})
        assert api.calls[-1][:4] == ('DELETE','/youtube/v3/liveChat/messages',TOKEN,{'id':'viewer-message'})
        with pytest.raises(HTTPException, match='channel owner'):
            await control.execute('youtube_ban_user', {'user_id':OWNER})
        api.reply({'id':'ban-id'})
        assert (await control.execute('youtube_ban_user', {'user_id':VISITOR,'duration':120}))['ban_id'] == 'ban-id'
        assert api.calls[-1][4] == {'snippet':{'liveChatId':'chat-id','type':'temporary',
                                               'bannedUserDetails':{'channelId':VISITOR},'banDurationSeconds':120}}
        api.reply(code=204)
        await control.execute('youtube_unban_user', {'ban_id':'ban-id'})
        assert api.calls[-1][:4] == ('DELETE','/youtube/v3/liveChat/bans',TOKEN,{'id':'ban-id'})
        await control.close()

    asyncio.run(scenario())


def test_youtube_chat_poller_skips_history_deduplicates_and_stops_when_disabled(monkeypatch):
    monkeypatch.setattr(youtube, 'POLL_INTERVAL', 0.001)

    async def scenario():
        api = FakeGoogle()
        control = youtube.YouTubeChatControl(api, stream_list=None)
        await control.connect(TOKEN)
        received = asyncio.Queue()
        older = datetime.now(timezone.utc)-timedelta(minutes=2)
        api.reply({'items':[msg('history', when=older), msg('wrong-broadcast',chat='other'), msg('new-message')],
                  'nextPageToken':'page-2','pollingIntervalMillis':15})
        api.reply({'items':[msg('new-message'), msg('owner-echo', owner=True)],
                  'nextPageToken':'page-3','pollingIntervalMillis':20000, 'activePollItem':item('outside-poll')})
        await control.set_event_handler(received.put, enabled=True)
        events = [await asyncio.wait_for(received.get(), 1) for _ in range(2)]
        assert [event['id'] for event in events] == ['new-message','owner-echo']
        assert events[0]['platform'] == 'youtube' and events[0]['channel_id'] == OWNER and not events[0]['is_own']
        assert events[0]['broadcast_id'] == VIDEO
        assert events[1]['is_own'] and events[1]['is_moderator']
        assert api.calls[-1][3]['pageToken'] == 'page-2'
        assert control.status()['events']['status'] == 'connected'
        assert control.status()['events']['transport'] == 'polling'
        assert (await control.execute('youtube_polls', {}))['polls'][0]['id'] == 'outside-poll'
        assert received.empty()
        await control.set_event_handler(received.put, enabled=False)
        assert control.status()['events']['status'] == 'ready'
        assert control._worker is None
        await control.close()

    asyncio.run(scenario())


def test_youtube_token_and_video_only_enter_desktop_routes():
    api = FakeGoogle()
    control = youtube.YouTubeChatControl(api, stream_list=None)
    app = FastAPI()
    notices = []
    app.state.launchpad_connection = SimpleNamespace(service=SimpleNamespace(youtube=control), notify=lambda: notices.append(1))
    app.include_router(youtube.router)
    headers = {'X-Mymio-Launchpad':'1'}
    route = '/api/launchpad/youtube'
    with TestClient(app, client=('192.168.10.2',5000)) as remote:
        assert remote.put(route, json={'token':TOKEN}, headers=headers).status_code == 403
        assert remote.get(route).status_code == 403
    with TestClient(app, client=('127.0.0.1',5000)) as local:
        assert local.put(route, json={'token':TOKEN}).status_code == 403
        good = local.put(route, json={'token':TOKEN, 'video_id':VIDEO}, headers=headers)
        assert good.status_code == 200 and TOKEN not in good.text
        assert good.headers['cache-control'] == 'no-store'
        assert local.get(route).json()['connected']
        gone = local.delete(route, headers=headers)
        assert gone.status_code == 200 and not gone.json()['connected']
        assert notices == [1,1]


def test_youtube_stream_resumes_then_falls_back_without_replaying_alerts(monkeypatch):
    monkeypatch.setattr(youtube, 'STREAM_RETRIES', (0, 0))

    async def scenario():
        api = FakeGoogle()
        opens, received = [], asyncio.Queue()
        old = datetime.now(timezone.utc) - timedelta(minutes=1)

        async def stream(token, chat_id, cursor, timeout):
            assert token == TOKEN and chat_id == 'chat-id' and timeout > 0
            opens.append(cursor)
            if len(opens) == 1:
                yield {'items': [msg('past', when=old), msg('first')], 'nextPageToken': 'stream-first'}
                raise StreamError('UNAVAILABLE')
            yield {'items': [msg('first'), msg('second')], 'nextPageToken': 'stream-second'}
            raise StreamError('UNIMPLEMENTED')

        control = youtube.YouTubeChatControl(api, stream_list=stream)
        await control.connect(TOKEN)
        api.reply({'items': [msg('first'), msg('second'), msg('third')], 'nextPageToken': 'rest-first'})
        try:
            await control.set_event_handler(received.put, enabled=True)
            events = [await asyncio.wait_for(received.get(), 1) for _ in range(3)]
            assert [event['id'] for event in events] == ['first', 'second', 'third']
            assert all(event['broadcast_id'] == VIDEO for event in events)
            assert opens == ['', 'stream-first']
            reads = [call for call in api.calls if call[1] == '/youtube/v3/liveChat/messages']
            assert len(reads) == 1 and 'pageToken' not in reads[0][3]
            assert control.status()['events']['transport'] == 'polling'
            assert control._session.cursor == 'rest-first'
            assert received.empty()
        finally:
            await control.close()

    asyncio.run(scenario())


def test_youtube_stream_handler_cancels_without_periodic_queries():
    async def scenario():
        api = FakeGoogle()
        entered, released, received = asyncio.Event(), asyncio.Event(), asyncio.Queue()

        async def stream(*args):
            try:
                yield {'items': [msg('new')], 'activePollItem': item('stream-poll'), 'nextPageToken': 'stream-first'}
                entered.set()
                await asyncio.Event().wait()
            finally:
                released.set()

        control = youtube.YouTubeChatControl(api, stream_list=stream)
        await control.connect(TOKEN)
        try:
            await control.set_event_handler(received.put, enabled=True)
            await asyncio.wait_for(entered.wait(), 1)
            assert (await received.get())['id'] == 'new'
            assert control.status()['events']['transport'] == 'streaming'
            assert control._session.poll['id'] == 'stream-poll'
            assert [call[1] for call in api.calls] == [
                '/oauth2/v2/tokeninfo', '/youtube/v3/channels', '/youtube/v3/liveBroadcasts',
            ]
            await control.set_event_handler(received.put, enabled=False)
            assert released.is_set() and control.status()['events']['transport'] is None
        finally:
            await control.close()

    asyncio.run(scenario())


@pytest.mark.parametrize('code', ['UNAUTHENTICATED', 'RESOURCE_EXHAUSTED'])
def test_youtube_stream_does_not_poll_around_expired_tokens_or_quota(monkeypatch, code):
    monkeypatch.setattr(youtube, 'STREAM_QUOTA_PAUSE', 0)

    async def scenario():
        api = FakeGoogle()
        opens = []

        async def stream(*args):
            opens.append(1)
            raise StreamError(code)
            yield

        control = youtube.YouTubeChatControl(api, stream_list=stream)
        await control.connect(TOKEN)
        try:
            await control.set_event_handler(asyncio.Queue().put, enabled=True)
            await asyncio.wait_for(control._worker, 1)
            assert len(opens) == (1 if code == 'UNAUTHENTICATED' else 3)
            assert control.status()['events']['status'] == 'unavailable'
            assert all(call[1] != '/youtube/v3/liveChat/messages' for call in api.calls)
        finally:
            await control.close()

    asyncio.run(scenario())


def test_youtube_stream_falls_back_if_grpc_is_missing(monkeypatch):
    monkeypatch.setitem(sys.modules, 'grpc', None)

    async def scenario():
        api = FakeGoogle()
        control = youtube.YouTubeChatControl(api)
        received = asyncio.Queue()
        await control.connect(TOKEN)
        api.reply({'items': [msg('rest-event')], 'nextPageToken': 'rest-first'})
        try:
            await control.set_event_handler(received.put, enabled=True)
            assert (await asyncio.wait_for(received.get(), 1))['id'] == 'rest-event'
            assert control.status()['events']['transport'] == 'polling'
        finally:
            await control.close()

    asyncio.run(scenario())


def test_youtube_stream_delivers_final_events_before_waiting_for_a_new_broadcast():
    async def scenario():
        api = FakeGoogle()
        received, closed = asyncio.Queue(), asyncio.Event()

        async def stream(*args):
            try:
                yield {'items': [msg('last-message')], 'offlineAt': datetime.now(timezone.utc).isoformat()}
            finally:
                closed.set()

        control = youtube.YouTubeChatControl(api, stream_list=stream)
        await control.connect(TOKEN)
        try:
            await control.set_event_handler(received.put, enabled=True)
            assert (await asyncio.wait_for(received.get(), 1))['id'] == 'last-message'
            await asyncio.wait_for(closed.wait(), 1)
            assert control.status()['events']['status'] == 'waiting'
            assert all(call[1] != '/youtube/v3/liveChat/messages' for call in api.calls)
        finally:
            await control.close()

    asyncio.run(scenario())

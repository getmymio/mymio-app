import asyncio
from contextlib import asynccontextmanager
import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from mymio_heart import launchpad_twitch as twitch
from mymio_heart import twitch_eventsub as events


TOKEN = 'provided-user-token'
SCOPES = ['channel:manage:broadcast', 'channel:manage:polls', 'channel:manage:predictions',
          'channel:read:ads', 'channel:manage:ads', 'user:write:chat', 'user:read:chat',
          'moderator:manage:chat_messages', 'moderator:manage:banned_users', 'channel:manage:redemptions']


def token_result(**changes):
    return {'client_id': 'owner-client', 'user_id': '42', 'login': 'channel_owner',
            'scopes': SCOPES, 'expires_in': 8400, **changes}


class Helix:
    def __init__(self):
        self.calls = []
        self.responses = []

    async def __call__(self, method, host, path, headers, query=None, body=None):
        self.calls.append((method, host, path, headers, query, body))
        if self.responses:
            return self.responses.pop(0)
        if host == twitch.VALIDATE_HOST:
            return 200, token_result()
        raise AssertionError(f'Unexpected Helix request: {method} {path}')

    def reply(self, rows, status=200):
        self.responses.append((status, {'data': rows} if rows is not None else {}))


def test_channel_settings_categories_and_twitch_preview_pass_only_allowlisted_values():
    async def scenario():
        api = Helix()
        control = twitch.TwitchControl(api)
        try:
            status = await control.connect(TOKEN)
            assert status['channel'] == {'login': 'channel_owner', 'id': '42'}
            assert all(status['capabilities'].values())
            assert TOKEN not in str(status)
            assert api.calls[0][0:4] == ('GET', 'id.twitch.tv', '/oauth2/validate',
                                         {'Authorization': 'OAuth '+TOKEN})
            api.reply([{'title': 'My stream', 'game_id': '12', 'game_name': 'Programming',
                        'broadcaster_name': 'Channel owner', 'broadcaster_login': 'channel_owner', 'secret': 'removed'}])
            assert (await control.execute('twitch_channel', {}))['channel'] == {
                'title': 'My stream', 'category_id': '12', 'category_name': 'Programming',
                'display_name': 'Channel owner', 'login': 'channel_owner',
            }
            api.reply(None, 204)
            assert await control.execute('twitch_update_channel', {'title': ' New title ', 'category_id': '99'})
            assert api.calls[-1] == ('PATCH', 'api.twitch.tv', '/helix/channels',
                {'Authorization': 'Bearer '+TOKEN, 'Client-Id': 'owner-client'},
                {'broadcaster_id': '42'}, {'title': 'New title', 'game_id': '99'})
            api.reply([{'id': '94', 'name': 'Cool game', 'box_art_url': 'unused'}])
            assert await control.execute('twitch_search_categories', {'query': 'cool & games'}) == {
                'categories': [{'id': '94', 'name': 'Cool game'}],
            }
            assert api.calls[-1][4] == {'query': 'cool & games', 'first': 15}

            for url, preview in [
                ('https://static-cdn.jtvnw.net/previews-ttv/live_user_owner-{width}x{height}.jpg?key=private',
                 'https://static-cdn.jtvnw.net/previews-ttv/live_user_owner-640x360.jpg'),
                ('https://static-cdn.jtvnw.net@other.example/previews-ttv/stream.jpg', None),
                ('https://other.example/previews-ttv/stream.jpg', None),
            ]:
                api.reply([{'type': 'live', 'thumbnail_url': url, 'viewer_count': 34}])
                stream = (await control.execute('twitch_stream', {}))['stream']
                assert stream['live'] and stream['viewer_count'] == 34
                assert stream['thumbnail_url'] == preview
                assert api.calls[-1][4] == {'user_id': '42'}
        finally:
            await control.close()

    asyncio.run(scenario())


def test_poll_prediction_ads_and_chat_use_the_authorized_broadcaster():
    async def scenario():
        api = Helix()
        control = twitch.TwitchControl(api)
        try:
            await control.connect(TOKEN)
            api.reply([{'id': 'poll-1', 'choices': [{'id': 'a', 'title': 'Yes', 'votes': 3}]}])
            poll = (await control.execute('twitch_create_poll', {
                'title': 'Ready?', 'choices': [' Yes ', 'No'], 'duration': 120, 'points_per_vote': 20,
            }))['polls'][0]
            assert poll['choices'] == [{'id': 'a', 'title': 'Yes', 'votes': 3, 'channel_points_votes': 0}]
            assert api.calls[-1][5] == {'broadcaster_id': '42', 'title': 'Ready?',
                'choices': [{'title': 'Yes'}, {'title': 'No'}], 'duration': 120,
                'channel_points_per_vote': 20, 'channel_points_voting_enabled': True}
            api.reply([{'id': 'poll-1', 'status': 'TERMINATED'}])
            assert (await control.execute('twitch_end_poll', {'id': 'poll-1', 'status': 'TERMINATED'}))['polls'][0]['status'] == 'TERMINATED'
            assert api.calls[-1][0] == 'PATCH'

            api.reply([{'id': 'pred-1', 'prediction_window': 60, 'outcomes': [
                {'id': 'a', 'title': 'Yes', 'users': 4, 'channel_points': 100, 'top_predictors': [{'id': 'private'}]},
            ]}])
            prediction = (await control.execute('twitch_create_prediction', {
                'title': 'Win?', 'outcomes': ['Yes', 'No'], 'duration': 60,
            }))['predictions'][0]
            assert prediction['duration'] == 60
            assert prediction['outcomes'] == [{'id': 'a', 'title': 'Yes', 'users': 4, 'channel_points': 100}]
            assert api.calls[-1][5]['prediction_window'] == 60
            api.reply([{'id': 'pred-1', 'status': 'RESOLVED', 'winning_outcome_id': 'a'}])
            await control.execute('twitch_end_prediction', {'id': 'pred-1', 'status': 'RESOLVED', 'winning_outcome_id': 'a'})
            assert api.calls[-1][5] == {'broadcaster_id': '42', 'id': 'pred-1', 'status': 'RESOLVED', 'winning_outcome_id': 'a'}

            api.reply([{'snooze_count': 2, 'snooze_refresh_at': 300, 'next_ad_at': 1200, 'unused': True}])
            assert (await control.execute('twitch_snooze_ad', {}))['ads'] == {
                'snooze_count': 2, 'snooze_refresh_at': 300, 'next_ad_at': 1200,
            }
            assert api.calls[-1][0:3] == ('POST', 'api.twitch.tv', '/helix/channels/ads/schedule/snooze')
            assert api.calls[-1][4] == {'broadcaster_id': '42'}
            api.reply([{'is_sent': True}])
            assert await control.execute('twitch_send_chat', {'message': 'Hello chat'})
            assert api.calls[-1][5] == {'broadcaster_id': '42', 'sender_id': '42', 'message': 'Hello chat'}
            api.reply([{'is_sent': False, 'drop_reason': {'message': 'deliberately untrusted'}}])
            with pytest.raises(HTTPException, match='did not send'):
                await control.execute('twitch_send_chat', {'message': 'Rejected'})
        finally:
            await control.close()

    asyncio.run(scenario())


def test_scopes_invalid_forms_and_revoked_credentials_prevent_mutations():
    async def scenario():
        api = Helix()
        control = twitch.TwitchControl(api)
        try:
            api.responses.append((200, token_result(scopes=['channel:read:polls'])))
            status = await control.connect(TOKEN)
            assert status['capabilities']['polls_read'] and not status['capabilities']['polls_manage']
            with pytest.raises(HTTPException, match='needs permission'):
                await control.execute('twitch_create_poll', {'title': 'Ready?', 'choices': ['Yes', 'No'], 'duration': 120})
            with pytest.raises(HTTPException, match='Choose a winning'):
                await control.execute('twitch_end_prediction', {'id': 'pred-1', 'status': 'RESOLVED'})
            with pytest.raises(HTTPException, match='Extra inputs'):
                await control.execute('twitch_polls', {'broadcaster_id': '55'})
            assert len(api.calls) == 1

            api.reply(None, 401)
            with pytest.raises(HTTPException, match='expired'):
                await control.execute('twitch_polls', {})
            assert not control.status()['connected']
            with pytest.raises(HTTPException, match='Connect Twitch'):
                await control.execute('twitch_stream', {})

            api.responses.append((200, token_result(user_id=None, login=None)))
            with pytest.raises(HTTPException, match='user access token'):
                await control.connect('app-token')
            assert not control.status()['connected']
        finally:
            await control.close()

    asyncio.run(scenario())


def test_twitch_token_is_revalidated_after_connect(monkeypatch):
    monkeypatch.setattr(twitch, 'REVALIDATE_AFTER', 0.02)

    async def scenario():
        api = Helix()
        control = twitch.TwitchControl(api)
        try:
            api.responses.extend([(200, token_result()), (401, {})])
            await control.connect(TOKEN)
            async with asyncio.timeout(1):
                while control.status()['connected']:
                    await asyncio.sleep(0.01)
            assert [call[2] for call in api.calls] == ['/oauth2/validate', '/oauth2/validate']
        finally:
            await control.close()

    asyncio.run(scenario())


def test_twitch_chat_reply_and_moderation_use_explicit_viewer_and_message_ids():
    async def scenario():
        api = Helix()
        control = twitch.TwitchControl(api)
        try:
            await control.connect(TOKEN)
            api.reply([{'id': '105', 'login': 'viewer', 'display_name': 'Viewer', 'description': 'Private fields omitted'}])
            assert await control.execute('twitch_find_user', {'login': 'VIEWER'}) == {
                'user': {'id':'105', 'login':'viewer', 'name':'Viewer'},
            }
            assert api.calls[-1][2:] == ('/helix/users', api.calls[-1][3], {'login': 'viewer'}, None)
            api.reply([{'is_sent': True}])
            await control.execute('twitch_send_chat', {'message': 'Yes!', 'reply_parent_message_id':'msg-1'})
            assert api.calls[-1][5] == {'broadcaster_id':'42', 'sender_id':'42', 'message':'Yes!', 'reply_parent_message_id':'msg-1'}

            api.reply(None, 204)
            await control.execute('twitch_delete_chat_message', {'message_id':'msg-1'})
            assert api.calls[-1][0:3] == ('DELETE', 'api.twitch.tv', '/helix/moderation/chat')
            assert api.calls[-1][4] == {'broadcaster_id':'42', 'moderator_id':'42', 'message_id':'msg-1'}
            with pytest.raises(HTTPException, match='Field required'):
                await control.execute('twitch_delete_chat_message', {})
            with pytest.raises(HTTPException, match='channel owner'):
                await control.execute('twitch_ban_user', {'user_id':'42'})
            with pytest.raises(HTTPException, match='less than or equal'):
                await control.execute('twitch_ban_user', {'user_id':'105', 'duration':1_209_601})

            for duration in (None, 30):
                params = {'user_id':'105', 'reason':'Repeated spam', **({'duration':duration} if duration else {})}
                api.reply([{'user_id':'105'}])
                await control.execute('twitch_ban_user', params)
                assert api.calls[-1][0:3] == ('POST', 'api.twitch.tv', '/helix/moderation/bans')
                assert api.calls[-1][4:] == ({'broadcaster_id':'42', 'moderator_id':'42'}, {'data':params})
            api.reply(None, 204)
            await control.execute('twitch_unban_user', {'user_id':'105'})
            assert api.calls[-1][0:3] == ('DELETE', 'api.twitch.tv', '/helix/moderation/bans')
            assert api.calls[-1][4] == {'broadcaster_id':'42', 'moderator_id':'42', 'user_id':'105'}
        finally:
            await control.close()

    asyncio.run(scenario())


def test_channel_points_rewards_are_scoped_and_redemption_status_changes_only_by_request():
    async def scenario():
        api = Helix()
        control = twitch.TwitchControl(api)
        try:
            await control.connect(TOKEN)
            reward = {'id':'reward-1', 'title':'Ask Mymio', 'cost':200, 'is_enabled':True, 'is_user_input_required':True}
            api.reply([{'id':f'existing-{i}'} for i in range(49)] + [reward])
            listed = await control.execute('twitch_rewards', {})
            assert len(listed['rewards']) == 50
            assert listed['rewards'][-1] == {'id':'reward-1','title':'Ask Mymio','cost':200,'enabled':True,
                                             'paused':False,'requires_input':True,'auto_fulfill':False}
            assert api.calls[-1][0:3] == ('GET', 'api.twitch.tv', '/helix/channel_points/custom_rewards')
            api.reply([reward])
            assert (await control.execute('twitch_create_reward', {'title':'Ask Mymio','cost':200,'cooldown_seconds':60}))['reward']['id'] == 'reward-1'
            fields = api.calls[-1][5]
            assert fields['is_user_input_required'] and not fields['should_redemptions_skip_request_queue']
            assert fields['is_global_cooldown_enabled'] and fields['global_cooldown_seconds'] == 60

            update = {'id':'redeem-1','reward_id':'reward-1','status':'CANCELED'}
            api.reply([{'id':'redeem-1','status':'CANCELED'}])
            assert (await control.execute('twitch_update_redemption', update))['redemption'] == update
            assert api.calls[-1][0:3] == ('PATCH', 'api.twitch.tv', '/helix/channel_points/custom_rewards/redemptions')
            assert api.calls[-1][4:] == ({'broadcaster_id':'42','reward_id':'reward-1','id':'redeem-1'}, {'status':'CANCELED'})
            api.reply(None, 403)
            with pytest.raises(HTTPException, match='app that created'):
                await control.execute('twitch_update_redemption', update)
        finally:
            await control.close()

    asyncio.run(scenario())


class EventSocket:
    def __init__(self, session):
        self.queue = asyncio.Queue()
        self.closed = False
        self.frame('session_welcome', {'session':{'id':session,'keepalive_timeout_seconds':30}})

    def frame(self, kind, payload):
        self.queue.put_nowait(json.dumps({'metadata':{'message_type':kind,'message_timestamp':'2026-11-26T15:30:00.123456789Z'},
                                         'payload':payload}))

    def notify(self, topic, event):
        self.frame('notification', {'subscription':{'type':topic},'event':event})

    async def recv(self):
        return await self.queue.get()


def test_eventsub_subscribes_to_the_owner_and_hands_off_reconnect_without_double_delivering():
    async def scenario():
        first, second = EventSocket('old'), EventSocket('new')
        handoff = events.EVENTSUB_URL+'?session_id=transfer'
        api = Helix()
        received = asyncio.Queue()

        @asynccontextmanager
        async def open_socket(url):
            assert url in (events.EVENTSUB_URL, handoff)
            if url == handoff:
                assert not first.closed
            socket = first if url == events.EVENTSUB_URL else second
            try:
                yield socket
            finally:
                socket.closed = True

        control = twitch.TwitchControl(api, open_event_socket=open_socket)
        try:
            await control.set_event_handler(received.put, chat=True, redemptions=True)
            api.responses.append((200, token_result()))
            api.reply([], 202)
            api.reply([], 202)
            assert (await control.connect(TOKEN))['events']['status'] == 'connecting'
            chat = {'broadcaster_user_id':'42','chatter_user_id':'65','chatter_user_login':'alice',
                    'chatter_user_name':'Alice','message_id':'msg-1','message':{'text':'!ask hi'},'badges':[{'set_id':'moderator'}]}
            first.notify(events.CHAT, dict(chat, source_broadcaster_user_id='55'))
            first.notify(events.CHAT, chat)
            first.frame('session_reconnect', {'session':{'reconnect_url':handoff}})
            second.notify(events.CHAT, chat)
            second.notify(events.CHAT, dict(chat, chatter_user_id='42', message_id='owner-echo'))
            second.notify(events.REDEMPTIONS, {'broadcaster_user_id':'42','id':'redemption-1','user_id':'66','user_login':'bob',
                'user_name':'Bob','user_input':'How are you?','reward':{'id':'reward','title':'Ask Mymio'},'status':'unfulfilled'})
            rows = [await asyncio.wait_for(received.get(), 1) for i in range(3)]
            assert [row['id'] for row in rows] == ['msg-1','owner-echo','redemption-1']
            assert rows[0]['is_moderator'] and not rows[0]['is_own'] and rows[0]['text'] == '!ask hi'
            assert rows[0]['created_at'] == '2026-11-26T15:30:00.123456+00:00'
            assert rows[1]['is_own'] and rows[1]['is_broadcaster']
            assert rows[2]['reward_id'] == 'reward' and rows[2]['redemption_status'] == 'UNFULFILLED'
            assert received.empty() and first.closed and not second.closed
            assert control.status()['events'] == {'status':'connected','chat':True,'redemptions':True,'message':''}
            calls = api.calls[1:]
            assert [row[2] for row in calls] == ['/helix/eventsub/subscriptions'] * 2
            assert calls[0][5] == {'type':events.CHAT,'version':'1','condition':{'broadcaster_user_id':'42','user_id':'42'},
                                   'transport':{'method':'websocket','session_id':'old'}}
            assert calls[1][5]['condition'] == {'broadcaster_user_id':'42'}
            assert events._reconnect_url('wss://eventsub.wss.twitch.tv@outside.example/ws') is None
        finally:
            await control.close()
        assert second.closed and control.status()['events']['status'] == 'off'

    asyncio.run(scenario())


def test_eventsub_unavailable_redemptions_leave_the_chat_subscription_active():
    async def scenario():
        socket, api = EventSocket('fixture'), Helix()
        received = asyncio.Queue()

        @asynccontextmanager
        async def open_socket(url):
            yield socket

        control = twitch.TwitchControl(api, open_event_socket=open_socket)
        try:
            await control.set_event_handler(received.put, chat=True, redemptions=True)
            api.responses.append((200, token_result()))
            api.reply([], 202)
            api.reply(None, 403)
            await control.connect(TOKEN)
            socket.notify(events.CHAT, {'broadcaster_user_id':'42','chatter_user_id':'65','chatter_user_login':'alice',
                'message_id':'msg-1','message':{'text':'Hello'}})
            assert (await asyncio.wait_for(received.get(), 1))['text'] == 'Hello'
            status = control.status()['events']
            assert status['status'] == 'connected' and status['chat'] and not status['redemptions'] and status['message']
        finally:
            await control.close()

    asyncio.run(scenario())


def test_connection_credentials_only_enter_through_desktop_control_route():
    api = Helix()
    app = FastAPI()
    control = twitch.TwitchControl(api)
    notices = []
    app.state.launchpad_connection = SimpleNamespace(service=SimpleNamespace(twitch=control),
                                                        notify=lambda: notices.append('changed'))
    app.include_router(twitch.router)
    headers = {'X-Mymio-Launchpad': '1'}
    route = '/api/launchpad/twitch'
    with TestClient(app, client=('192.168.10.2', 5000)) as remote:
        assert remote.put(route, json={'token': TOKEN}, headers=headers).status_code == 403
    with TestClient(app, client=('127.0.0.1', 5000)) as local:
        assert local.put(route, json={'token': TOKEN}).status_code == 403
        bad_token = local.put(route, json={'token': [TOKEN]}, headers=headers)
        assert bad_token.status_code == 400 and TOKEN not in bad_token.text
        good = local.put(route, json={'token': TOKEN}, headers=headers)
        assert good.status_code == 200 and good.json()['connected'] and TOKEN not in good.text
        assert good.headers['cache-control'] == 'no-store'
        gone = local.delete(route, headers=headers)
        assert gone.status_code == 200 and not gone.json()['connected']
        assert notices == ['changed', 'changed']

import asyncio
from datetime import datetime, timezone
from time import time
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import pytest

from mymio_heart import kick_chat as kick


TOKEN = 'example-user-access-token'
SCOPES = 'user:read chat:write moderation:ban moderation:chat_message:manage channel:rewards:write events:subscribe'
REWARD = '01KBHE7RZNHB0SKDV1H86CD4F3'
EARLIER = '01KBHE78QE4HZY1617DK5FC7YD'
LATER = '01KBHE78QE4HZY1617DK5FC7YE'


class KickAPI:
    def __init__(self, scopes=SCOPES):
        self.token = {'active': True, 'token_type': 'user', 'scope': scopes, 'exp': int(time()) + 3600}
        self.calls = []
        self.responses = []

    async def __call__(self, method, host, path, headers, query=None, body=None):
        self.calls.append((method, host, path, headers, query, body))
        if path == '/oauth/token/introspect':
            return 200, {'data': self.token}
        if path == '/public/v1/users' and not query:
            return 200, {'data': [{'user_id': 42, 'name': 'Channel owner', 'email': 'owner@example.com'}]}
        assert self.responses, f'Unexpected Kick request {method} {path}'
        return self.responses.pop(0)

    def reply(self, rows=None, status=200, **other):
        self.responses.append((status, {'data': rows, **other}))


def receipt(redemption_id, when, username='Ari'):
    return {'id': redemption_id, 'redeemed_at': when, 'user_input': 'Cześć :)', 'status': 'pending',
            'redeemer': {'user_id': 66, **({'username': username} if username else {})}}


def group(*redemptions, can_manage=True):
    return {'reward': {'id': REWARD, 'title': 'Ask the persona', 'can_manage': can_manage}, 'redemptions': list(redemptions)}


def test_kick_connections_verify_the_authenticated_owner_and_operation_scopes():
    async def scenario():
        api = KickAPI('user:read chat:write')
        control = kick.KickChatControl(api)
        status = await control.connect(TOKEN)
        assert status['channel'] == {'id': '42', 'login': 'Channel owner'}
        assert status['capabilities']['chat_send']
        assert not status['capabilities']['rewards_read']
        assert TOKEN not in str(status) and 'owner@example.com' not in str(status)
        assert api.calls[0][:4] == ('POST', 'id.kick.com', '/oauth/token/introspect', {'Authorization': 'Bearer '+TOKEN})
        with pytest.raises(HTTPException, match='needs permission') as denied:
            await control.execute('kick_ban_user', {'user_id': '33'})
        assert denied.value.status_code == 403 and len(api.calls) == 2
        api.reply(status=401)
        with pytest.raises(HTTPException, match='expired or rejected'):
            await control.execute('kick_send_chat', {'message': 'Good evening'})
        assert not control.status()['connected']
        api.token['token_type'] = 'app'
        with pytest.raises(HTTPException, match='active Kick user token'):
            await control.connect(TOKEN)
        assert len(api.calls) == 4

    asyncio.run(scenario())


def test_kick_send_moderation_use_only_the_connected_broadcaster_and_validated_targets():
    async def scenario():
        api = KickAPI()
        control = kick.KickChatControl(api)
        await control.connect(TOKEN)
        api.reply({'is_sent': True, 'message_id': 'sent-message'})
        reply = await control.execute('kick_send_chat', {'message': 'Cześć, Ari!', 'reply_to_message_id': 'reply-id'})
        assert reply['message_id'] == 'sent-message'
        assert api.calls[-1][5] == {'type': 'user', 'broadcaster_user_id': 42, 'content': 'Cześć, Ari!',
                                    'reply_to_message_id': 'reply-id'}
        api.reply(status=204)
        await control.execute('kick_delete_chat', {'message_id': 'reply-id'})
        assert api.calls[-1][:3] == ('DELETE', 'api.kick.com', '/public/v1/chat/reply-id')
        api.reply({})
        await control.execute('kick_ban_user', {'user_id': '99', 'duration': 4, 'reason': 'Repeated spam'})
        assert api.calls[-1][5] == {'broadcaster_user_id': 42, 'user_id': 99, 'duration': 4, 'reason': 'Repeated spam'}
        api.reply({})
        await control.execute('kick_unban_user', {'user_id': 99})
        assert api.calls[-1][:3] == ('DELETE', 'api.kick.com', '/public/v1/moderation/bans')
        assert api.calls[-1][5] == {'broadcaster_user_id': 42, 'user_id': 99}
        for op, data in (
            ('kick_delete_chat', {'message_id': '../other'}),
            ('kick_send_chat', {'message': 'A\r\nB'}),
            ('kick_send_chat', {'message': 'a'*501}),
            ('kick_send_chat', {'message': '👨‍👩‍👧‍👦'*100}),
            ('kick_ban_user', {'user_id': '42'}),
            ('kick_ban_user', {'user_id': 99, 'duration': 10081}),
            ('kick_ban_user', {'user_id': 99, 'broadcaster_user_id': 100}),
        ):
            with pytest.raises(HTTPException) as invalid:
                await control.execute(op, data)
            assert invalid.value.status_code == 400
        assert len(api.calls) == 6
        api.reply({'is_sent': True})
        await control.execute('kick_send_chat', {'message': 'e\u0301'*500})

    asyncio.run(scenario())


def test_kick_rewards_remain_in_queue_and_failed_accept_is_not_success():
    async def scenario():
        api = KickAPI()
        control = kick.KickChatControl(api)
        await control.connect(TOKEN)
        api.reply({'id': REWARD, 'title': 'Ask the persona', 'cost': 100, 'is_user_input_required': True})
        result = await control.execute('kick_create_reward', {'title': 'Ask the persona', 'cost': 100})
        assert result['reward']['id'] == REWARD
        assert api.calls[-1][5]['should_redemptions_skip_request_queue'] is False
        assert api.calls[-1][5]['is_user_input_required'] is True
        api.reply([{'id': EARLIER, 'reason': 'NOT_OWNED'}])
        with pytest.raises(HTTPException, match='app that created'):
            await control.execute('kick_update_redemption', {'id': EARLIER, 'status': 'accepted'})
        api.reply([])
        assert await control.execute('kick_update_redemption', {'id': EARLIER, 'status': 'rejected'}) == {
            'message': 'Kick redemption rejected.',
        }
        assert api.calls[-1][2:] == ('/public/v1/channels/rewards/redemptions/reject',
                                    {'Authorization': 'Bearer '+TOKEN}, None, {'ids': [EARLIER]})

    asyncio.run(scenario())


def test_kick_pending_reward_scan_paginates_filters_and_resolves_viewer_name():
    async def scenario():
        api = KickAPI()
        control = kick.KickChatControl(api)
        await control.connect(TOKEN)
        new = receipt(LATER, '2026-11-26T19:05:00Z', '')
        api.reply([group(new)], pagination={'next_cursor': 'continued'})
        api.reply([group(new, receipt(EARLIER, '2026-11-26T18:59:00Z'))], pagination={'next_cursor': ''})
        api.reply([{'user_id': 66, 'name': 'Ari', 'email': 'viewer@example.net'}])
        after = datetime(2026, 11, 26, 19, 0, tzinfo=timezone.utc)
        assert await control.pending_reward_events(REWARD, after) == [{
            'id': LATER, 'reward_id': REWARD, 'reward_title': 'Ask the persona', 'can_manage': True,
            'user_id': '66', 'user': 'Ari', 'text': 'Cześć :)', 'status': 'pending',
            'created_at': '2026-11-26T19:05:00+00:00',
        }]
        assert all(row[0] == 'GET' for row in api.calls[1:])
        assert api.calls[-2][4] == {'reward_id': REWARD, 'status': 'pending', 'cursor': 'continued'}
        assert api.calls[-1][4] == {'id': [66]}
        api.reply([group(new, can_manage=False)])
        with pytest.raises(HTTPException, match='app that created'):
            await control.pending_reward_events(REWARD, after)

    asyncio.run(scenario())


def test_kick_desktop_connection_routes_do_not_echo_credentials(monkeypatch):
    transport = SimpleNamespace(service=SimpleNamespace(kick=kick.KickChatControl(KickAPI())),
                                sockets=SimpleNamespace(notify=lambda: None))

    def desktop_request(request, changing=False):
        if changing and request.headers.get('X-Mymio-Launchpad') != '1':
            raise HTTPException(403, 'Desktop connection header required.')
        return transport

    monkeypatch.setattr(kick, 'desktop_request', desktop_request)
    app = FastAPI()
    app.include_router(kick.router)
    with TestClient(app) as client:
        path = '/api/launchpad/kick'
        assert client.put(path, json={'token': TOKEN}).status_code == 403
        bad = client.put(path, json={'token': TOKEN+'x'*5000}, headers={'X-Mymio-Launchpad': '1'})
        assert bad.status_code == 400 and TOKEN not in bad.text
        response = client.put(path, json={'token': TOKEN}, headers={'X-Mymio-Launchpad': '1'})
        assert response.json()['connected'] and TOKEN not in response.text
        assert response.headers['Cache-Control'] == 'no-store'
        assert client.get(path).json()['channel']['id'] == '42'
        assert not client.delete(path, headers={'X-Mymio-Launchpad': '1'}).json()['connected']

import asyncio

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart.viewer_loyalty import Settings, ViewerLoyalty


ENDPOINT = '/api/chatbot/loyalty'
DESKTOP = {'X-Mymio-Launchpad': '1'}
REWARD = {'code': 'next-game', 'name': 'Choose the next game', 'cost': 4}


def chat(identifier, *, platform='twitch', channel='owner-1', user='viewer-1', name='Ada', **extra):
    return {'id': identifier, 'kind': 'chat', 'platform': platform, 'channel_id': channel, 'user_id': user, 'user': name, **extra}


def test_earns_for_viewers_at_saved_intervals_and_separates_provider_accounts(tmp_path):
    async def run():
        now = 1000
        loyalty = ViewerLoyalty(tmp_path, clock=lambda: now)
        assert await loyalty.handle_chat(chat('disabled'), 'Hi') == (False, None)
        assert not loyalty.database.exists()
        await loyalty.save(Settings(enabled=True, points_per_award=4))
        await loyalty.handle_chat(chat('ordinary'), 'Hi')
        await loyalty.handle_chat(chat('too-soon'), 'Hi')
        await loyalty.handle_chat(chat('another-viewer', user='viewer-2'), 'Hi')
        await loyalty.handle_chat(chat('another-platform', platform='youtube'), 'Hi')
        await loyalty.handle_chat(chat('another-channel', channel='owner-2'), 'Hi')
        await loyalty.handle_chat(chat('owner-chat', user='owner-1', is_own=True), 'Hi')
        await loyalty.handle_chat(chat('command', user='viewer-command'), '!foo')
        assert (await loyalty.handle_chat(chat('balance'), '!loyalty'))[1] == 'Ada has 4 points in this channel.'
        assert await loyalty.handle_chat(chat('flood'), '!loyalty top') == (True, None)
        now += 61
        await loyalty.handle_chat(chat('ordinary'), 'Hi')
        await loyalty.handle_chat(chat('new-award'), 'Hello again')
        restarted = ViewerLoyalty(tmp_path, clock=lambda: now)
        await restarted.handle_chat(chat('third-too-soon'), 'Hello again')
        state = await restarted.snapshot({'twitch': 'owner-1', 'youtube': 'owner-1', 'kick': 'owner-1'})
        assert state['leaderboard']['twitch'] == [{'name': 'Ada', 'balance': 8}, {'name': 'Ada', 'balance': 4}]
        assert state['leaderboard']['youtube'] == [{'name': 'Ada', 'balance': 4}]
        assert state['leaderboard']['kick'] == []
        assert (await restarted.snapshot({'twitch': 'owner-2'}))['leaderboard']['twitch'] == [{'name': 'Ada', 'balance': 4}]

    asyncio.run(run())


def test_redemption_deducts_once_and_refund_uses_original_price_after_edits(tmp_path):
    async def run():
        now = 1000
        loyalty = ViewerLoyalty(tmp_path, clock=lambda: now)
        await loyalty.save(Settings(enabled=True, points_per_award=8, rewards=[REWARD]))
        await loyalty.handle_chat(chat('ordinary'), 'Hi')
        assert (await loyalty.handle_chat(chat('list'), '!loyalty rewards'))[1] == 'Rewards 1/1: next-game (4). Use !loyalty redeem <code>.'
        click = chat('request')
        assert 'Ada requested Choose the next game' in (await loyalty.handle_chat(click, '!loyalty redeem next-game'))[1]
        now += 4
        assert 'already awaiting' in (await loyalty.handle_chat(chat('same-perk'), '!loyalty redeem next-game'))[1]
        pending = (await loyalty.snapshot({}))['redemptions']
        assert len(pending) == 1 and pending[0]['cost'] == 4 and pending[0]['status'] == 'pending'
        assert (await loyalty.snapshot({'twitch': 'owner-1'}))['leaderboard']['twitch'][0]['balance'] == 4
        restarted = ViewerLoyalty(tmp_path, clock=lambda: now)
        await restarted.save(Settings(revision=1, enabled=True, rewards=[{**REWARD, 'cost': 20}]))
        assert await restarted.handle_chat(click, '!loyalty redeem next-game') == (True, None)
        await asyncio.gather(restarted.resolve(pending[0]['id'], 'refunded'), restarted.resolve(pending[0]['id'], 'refunded'))
        state = await restarted.snapshot({'twitch': 'owner-1'})
        assert state['leaderboard']['twitch'][0]['balance'] == 8
        assert state['redemptions'][0]['status'] == 'refunded'
        now += 4
        assert 'costs 20 points. You have 8.' in (await restarted.handle_chat(chat('expensive'), '!loyalty redeem next-game'))[1]

    asyncio.run(run())


def test_live_input_awards_only_accepted_viewers_and_operator_can_resolve(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50001)) as client:
        app = client.app
        bot = app.state.chatbot_live
        control = bot.provider('youtube')
        monkeypatch.setattr(control, 'status', lambda: {'connected': True, 'channel': {'id': 'owner-1', 'login': 'host'},
                                                       'capabilities': {'chat_send': True, 'chat_read': True}})
        messages = []

        async def execute(_operation, data):
            messages.append(data['message'])
            return {'message': 'OK'}

        monkeypatch.setattr(control, 'execute', execute)
        setup = client.get('/api/chatbot/live').json()['settings']
        assert client.put('/api/chatbot/live', json={**setup, 'enabled': True, 'platforms': ['youtube'],
                          'flag_links': True}, headers=DESKTOP).is_success
        setup = client.get('/api/chatbot/tools').json()['settings']
        assert client.put('/api/chatbot/tools', json={**setup, 'enabled': True,
                          'commands': [{'name': 'schedule', 'response': 'Friday at 8.'}]}, headers=DESKTOP).is_success
        defaults = client.get(ENDPOINT).json()['settings']
        config = {**defaults, 'enabled': True, 'points_per_award': 6, 'rewards': [REWARD]}
        assert client.put(ENDPOINT, json=config).status_code == 403
        assert client.put(ENDPOINT, json={**config, 'command': 'vote'}, headers=DESKTOP).status_code == 409
        assert client.put(ENDPOINT, json=config, headers=DESKTOP).is_success
        assert client.put(ENDPOINT, json=config, headers=DESKTOP).status_code == 409

        async def receive():
            for event, message in (
                (chat('flagged', platform='youtube', user='flagged', name='Flagged'), 'https://example.test'),
                (chat('wrong-channel', platform='youtube', channel='other'), 'Hi'),
                (chat('existing-command', platform='youtube', user='schedule-viewer'), '!schedule'),
                (chat('hello', platform='youtube'), 'Hello'),
                (chat('claim', platform='youtube'), '!loyalty redeem next-game'),
            ):
                await bot.direct_events({**event, 'text': message})
            await bot.messages.join()

        client.portal.call(receive)
        state = client.get(ENDPOINT).json()
        request_id = state['redemptions'][0]['id']
        assert state['leaderboard']['youtube'] == [{'name': 'Ada', 'balance': 2}]
        assert len(messages) == 2 and messages[0] == 'Friday at 8.' and 'The streamer can review' in messages[1]
        endpoint = ENDPOINT + '/redemptions/' + request_id
        assert client.post(endpoint, json={'decision': 'fulfilled'}).status_code == 403
        assert client.post(endpoint, json={'decision': 'fulfilled'}, headers=DESKTOP).json()['redemptions'][0]['status'] == 'fulfilled'
        assert client.post(endpoint, json={'decision': 'refunded'}, headers=DESKTOP).status_code == 409


def test_settings_reject_duplicate_codes():
    with pytest.raises(ValueError, match='different code'):
        Settings(rewards=[REWARD, REWARD])

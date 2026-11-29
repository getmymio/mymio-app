import asyncio
import json

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.chatbot_tools import ChatbotTools
from mymio_heart.storage import Store


async def enabled(tools, **changes):
    return await tools.save({**tools.snapshot()['settings'], 'enabled': True, **changes})


def test_owner_enabled_commands_require_trusted_roles_and_apply_cooldowns(tmp_path):
    async def run():
        tools = ChatbotTools(Store(tmp_path))
        args = ('youtube', 'chat-1', 'viewer-27', 'Ada')
        assert await tools.handle_chat(*args, '!links') == (False, None)
        config = await enabled(tools, commands=[
            {'name': '!Links', 'response': 'Hi {user.name}, welcome to {channel}.'},
            {'name': 'topic', 'response': 'Tonight is tournament night.', 'permission': 'moderator'},
        ])
        assert config['settings']['commands'][0]['name'] == 'links'
        assert await tools.handle_chat(*args, '!LINKS', channel_name='Arcade') == (True, 'Hi Ada, welcome to Arcade.')
        assert await tools.handle_chat(*args, '!links') == (True, None)
        assert await tools.handle_chat(*args, '!topic') == (True, None)
        assert await tools.handle_chat(*args, '!topic', role='moderator') == (True, 'Tonight is tournament night.')
        assert await tools.handle_chat(*args, '!addquote viewer text') == (True, None)
        assert await tools.handle_chat(*args, '!addquote streamer text', role='broadcaster') == (True, 'Saved quote #1.')
        assert await tools.handle_chat(*args, '!quote #1') == (True, '#1 · streamer text')
        with pytest.raises(HTTPException) as conflict:
            await tools.save({'revision': 0, 'enabled': True})
        assert conflict.value.status_code == 409
        with pytest.raises(HTTPException) as reserved:
            await tools.save({**config['settings'], 'commands': [{'name': 'vote', 'response': 'override'}]})
        assert reserved.value.status_code == 422
        assert ChatbotTools(Store(tmp_path)).snapshot()['quotes'][0]['text'] == 'streamer text'

    asyncio.run(run())


def test_chat_poll_deduplicates_verified_accounts_and_retains_youtube_results(tmp_path):
    async def run():
        sent = []
        tools = ChatbotTools(Store(tmp_path))

        async def send(platform, message):
            sent.append((platform, message))

        tools.send = send
        await enabled(tools)
        poll = {'title': 'Next game?', 'choices': ['Puzzle', 'Racing'], 'platform': 'youtube', 'duration': 90}
        assert (await tools.execute('poll_start', poll))['poll']['open']
        with pytest.raises(HTTPException) as already_open:
            await tools.execute('poll_start', poll)
        assert already_open.value.status_code == 409
        # Identical display names may belong to different authenticated users.
        await tools.handle_chat('kick', 'other', 'viewer-1', 'Ada', '!vote 2')
        await asyncio.gather(
            tools.handle_chat('youtube', 'chat-1', 'viewer-1', 'Ada', '!vote 1'),
            tools.handle_chat('youtube', 'chat-1', 'viewer-2', 'Ada', '!vote Racing'),
        )
        await tools.handle_chat('youtube', 'chat-1', 'viewer-1', 'Ada', '!vote 2')
        result = (await tools.execute('poll_end', {}))['poll']
        assert result['open'] is False
        assert result['total_votes'] == 2
        assert result['choices'] == [{'name': 'Puzzle', 'votes': 1}, {'name': 'Racing', 'votes': 1}]
        await tools.handle_chat('youtube', 'chat-1', 'viewer-3', 'Pat', '!vote 2')
        assert ChatbotTools(Store(tmp_path)).snapshot()['poll'] == result
        assert sent == [
            ('youtube', 'Next game? Vote with !vote <number>. 1. Puzzle; 2. Racing'),
            ('youtube', 'Poll closed. Next game? Puzzle: 1; Racing: 1'),
        ]

    asyncio.run(run())


def test_viewer_queue_and_free_giveaway_require_explicit_operator_actions(tmp_path):
    async def run():
        tools = ChatbotTools(Store(tmp_path))
        await enabled(tools)
        args = ('kick', 'arcade', 'viewer', 'Ewa')
        assert (await tools.execute('queue_open', {'platform': 'kick', 'title': 'Duo matches', 'capacity': 1}))['queue']['open']
        assert (await tools.handle_chat(*args, '!join rank 3'))[1] == 'Ewa, you’re number 1 in the queue.'
        assert (await tools.handle_chat(*args, '!join duplicate'))[1] is None
        assert (await tools.handle_chat('kick', 'arcade', 'different', 'Pawel', '!join'))[1] is None
        saved = tools.snapshot()['queue']['entries'][0]
        assert saved['note'] == 'rank 3' and '_viewer' not in saved
        assert (await tools.handle_chat(*args, '!queue'))[1] == 'Ewa, your queue position is 1.'
        assert (await tools.execute('queue_next', {}))['queue']['entries'] == []
        await tools.execute('queue_close', {})
        await tools.execute('giveaway_open', {'platform': 'kick', 'title': 'Sticker'})
        assert await tools.handle_chat(*args, '!raffle') == (True, None)
        await tools.handle_chat(*args, '!raffle')
        with pytest.raises(HTTPException) as open_giveaway:
            await tools.execute('giveaway_draw', {})
        assert open_giveaway.value.status_code == 409
        await tools.execute('giveaway_close', {})
        await tools.handle_chat('kick', 'arcade', 'different', 'Pawel', '!raffle')
        result = (await tools.execute('giveaway_draw', {}))['giveaway']
        assert result['entry_count'] == 1
        assert result['winner'] == 'Ewa' and result['status'] == 'drawn'
        assert '_entries' not in result
        with pytest.raises(HTTPException):
            await tools.execute('giveaway_draw', {})

    asyncio.run(run())


def test_timer_needs_recent_chat_and_scheduler_finishes_overdue_poll(tmp_path):
    async def run():
        tools = ChatbotTools(Store(tmp_path))
        sent = []

        async def send(platform, message):
            sent.append((platform, message))

        tools.send = send
        await enabled(tools, timers=[{'id': 'schedule', 'name': 'Schedule', 'message': 'Watch again tomorrow.',
                                     'platform': 'youtube', 'interval_minutes': 1, 'min_lines': 2}])
        await tools.process_once(now=0)
        await tools.process_once(now=60)
        assert not sent
        tools.chat_lines['youtube'].extend([59, 60])
        await tools.process_once(now=61)
        await tools.process_once(now=70)
        assert sent == [('youtube', 'Watch again tomorrow.')]
        await tools.execute('poll_start', {'title': 'Speak next?', 'choices': ['Yes', 'No'], 'platform': 'kick', 'duration': 15})
        data = json.loads(tools.path.read_text(encoding='utf-8'))
        data['poll']['_ends_at'] = 0
        tools.path.write_text(json.dumps(data), encoding='utf-8')
        restarted = ChatbotTools(Store(tmp_path))
        restarted.send = send
        await restarted.process_once(now=99)
        assert not restarted.snapshot()['poll']['open']
        assert sent[-1] == ('kick', 'Poll closed. Speak next? Yes: 0; No: 0')

    asyncio.run(run())


def test_live_router_requires_operator_header_and_keeps_poll_when_announcement_fails(tmp_path):
    header = {'X-Mymio-Launchpad': '1'}
    endpoint = '/api/chatbot/tools'
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50001)) as client:
        saved = client.get(endpoint).json()['settings']
        changes = {**saved, 'enabled': True}
        assert client.put(endpoint, json=changes).status_code == 403
        assert client.put(endpoint, json=changes, headers=header).json()['settings']['enabled']
        poll = {'title': 'Which boss?', 'choices': ['Hydra', 'Troll'], 'duration': 120, 'platform': 'youtube'}
        opened = client.post(endpoint+'/poll_start', json=poll, headers=header).json()
        assert opened['announcement_sent'] is False
        assert 'Chat announcement could not be sent.' in opened['message']
        assert client.get(endpoint).json()['poll']['open']
        assert client.post(endpoint+'/poll_end', json={}, headers=header).json()['poll']['open'] is False

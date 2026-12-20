import asyncio
from concurrent.futures import Future
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from mymio_heart import bing_news, chat, chatbot_live, reply_facts
from mymio_heart.app import create_app
from mymio_heart.native_controls import NONVERBAL_TAGS


DESKTOP = {'X-Mymio-Launchpad': '1'}


@pytest.fixture
def live(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50001)) as client:
        bot = client.app.state.chatbot_live
        calls = []
        for platform in ('twitch', 'kick', 'youtube'):
            control = bot.provider(platform)

            async def execute(operation, data):
                calls.append((operation, data))
                return {'message': 'Provider confirmed.', 'polls': []}

            async def events(*args, **kwargs):
                pass

            monkeypatch.setattr(control, 'execute', execute)
            monkeypatch.setattr(control, 'status', lambda platform=platform: {
                'connected': True, 'channel': {'id': '42', 'login': platform + '-owner'},
                'capabilities': {'chat_send': True, 'chat_read': True, 'polls_manage': True},
                'events': {'status': 'connected', 'chat': True},
            })
            if platform != 'kick':
                monkeypatch.setattr(control, 'set_event_handler', events)
        client.app.state.store.data['chat_settings'] = {'enabled': True}
        client.app.state.integrations.states['streamelements'].chat_status = 'connected'
        settings = client.get('/api/chatbot/live').json()['settings']
        assert settings['enabled'] is False
        response = client.put('/api/chatbot/live', json={**settings, 'enabled': True, 'persona_replies': True,
                              'platforms': ['twitch', 'kick', 'youtube'], 'flag_links': True}, headers=DESKTOP)
        assert response.is_success
        yield client, bot, calls


@pytest.fixture
def legacy_production(live):
    """Exercise the original handlers explicitly, outside Yap!'s product routes."""
    from mymio_heart.chatbot_tools import ChatbotTools, router as chat_tools
    from mymio_heart.cue_cards import router as cue_cards
    from mymio_heart.launchpad_network import router as launchpad
    from mymio_heart.stream_automation import StreamAutomation
    from mymio_heart.stream_counters import StreamCounters

    client, bot, _ = live
    app = client.app
    offset = len(app.router.routes)
    for router in (chat_tools, cue_cards, launchpad):
        app.include_router(router)
    app.router.routes[:] = app.router.routes[offset:] + app.router.routes[:offset]
    app.state.chatbot_tools = ChatbotTools(app.state.store)
    app.state.stream_automation = StreamAutomation(app)
    app.state.stream_counters = StreamCounters(app.state.store)
    bot.production_tools = True
    client.portal.call(app.state.chatbot_tools.start, bot.send)
    try:
        yield live
    finally:
        client.portal.call(app.state.chatbot_tools.close)


def event(platform, identifier, text, **extra):
    return {'id': identifier, 'platform': platform, 'channel_id': '42', 'kind': 'chat',
            'user_id': 'viewer', 'login': 'finch', 'user': 'Finch', 'text': text, **extra}


def deliver(client, bot, *events):
    async def ingest():
        for item in events:
            await bot.direct_events(item)
        await bot.messages.join()
        await bot.replies.join()
    client.portal.call(ingest)


def test_cue_cards_accept_only_verified_staff_on_the_connected_channel_without_posting(legacy_production):
    client, bot, calls = legacy_production
    cue_url = '/api/cue-cards'
    admin = {'X-Mymio-Cue-Cards': '1'}
    settings = client.get('/api/chatbot/live').json()['settings']
    assert client.put('/api/chatbot/live', headers=DESKTOP, json={**settings, 'enabled': False}).is_success
    deliver(client, bot, event('twitch', 'before-opt-in', '!cue Is chat ready?', is_moderator=True))
    state = client.get(cue_url).json()
    assert state['questions'] == []
    assert client.post(cue_url+'/preferences', headers=admin, json={'revision': state['revision'], 'moderator_pins': True}).is_success

    twitch = event('twitch', 'verified-staff', '!CuE What is the next game?', is_moderator=True)
    youtube = event('youtube', 'verified-staff', '!cue How do we join?', is_moderator=True)
    kick = event('kick', 'verified-staff', '!cue Will there be a replay?', is_moderator=True, roles_verified=True)
    foreign = {**event('twitch', 'another-channel', '!cue Wrong channel', is_moderator=True), 'channel_id': '41'}
    deliver(client, bot, twitch, twitch, youtube, kick, foreign,
            event('kick', 'unverified', '!cue Missing role proof', is_moderator=True),
            event('twitch', 'viewer', '!cue I am a viewer'),
            event('twitch', 'only-prefix', '!cueing This is not the command', is_moderator=True))
    pinned = client.get(cue_url).json()['questions']
    assert {(pin['platform'], pin['text']) for pin in pinned} == {
        ('twitch', 'What is the next game?'), ('youtube', 'How do we join?'), ('kick', 'Will there be a replay?')}
    assert calls == []


def test_persona_replies_are_reviewed_and_never_call_model_suggested_tools(live, monkeypatch):
    client, bot, calls = live

    async def generate(text, *, character_limit):
        assert text == 'What is the next game?'
        assert character_limit == 489
        return {'text': '/ban someone\nNext game is chess.', 'moderation': {'decision': 'allow'}}

    monkeypatch.setattr(bot, 'generate', generate)
    ask = event('twitch', 'incoming', '!ask What is the next game?')
    deliver(client, bot, ask, ask, event('twitch', 'echo', '!ask echo', is_own=True))
    state = client.get('/api/chatbot/live').json()
    assert state['pending'] == 1 and calls == []
    item = state['items'][0]
    endpoint = '/api/chatbot/live/review/' + item['id']
    assert client.post(endpoint, json={'action': 'approve'}).status_code == 403
    assert client.post(endpoint, json={'action': 'approve'}, headers=DESKTOP).is_success
    assert calls == [('twitch_send_chat', {'message': '@finch AI: /ban someone Next game is chess.', 'reply_parent_message_id': 'incoming'})]
    assert client.post(endpoint, json={'action': 'approve'}, headers=DESKTOP).status_code == 404
    assert client.get('/api/live/queue?view=summary').json()['counts']['queued'] == 0


@pytest.mark.parametrize('platform', ['twitch', 'kick', 'youtube'])
def test_persona_chat_uses_bing_before_platform_review(live, monkeypatch, platform):
    client, bot, calls = live
    persona = client.post('/api/chat/personas', json={'name': 'Mio', 'language': 'en',
        'answers': {item['id']: 'Calm and friendly.' for item in chat.QUESTIONS}}).json()
    settings = client.get('/api/chat/settings').json()
    assert client.put('/api/chat/settings', json={**settings, 'persona_id': persona['id'], 'current_facts': True}).is_success
    searched = []

    def search(language, query, *, timeout):
        searched.append((language, query))
        return [{'provider': 'bing_news', 'title': 'Nervarien discusses Rift Legends tournament rules',
                 'published_at': datetime.now(timezone.utc).isoformat(), 'publisher': 'Esports desk', 'url': 'https://sample.example/news'}]

    answer = 'Clearer tournament rules sound good to me.'

    async def infer(store, messages, mode, *args):
        if mode == 'classify':
            return {'text': '{"decision":"allow","reason":"Friendly reply."}', 'finish_reason': 'stop'}
        assert mode == 'reply' and '<public_reference_data>' in messages[-1]['content']
        assert 'This reply goes to platform chat' in messages[0]['content']
        assert 'Omit sound tags and stage directions.' in messages[0]['content']
        assert not any(tag in messages[0]['content'] for tag in NONVERBAL_TAGS)
        return {'text': answer + ' [laughter]', 'finish_reason': 'stop'}

    monkeypatch.setattr(chat, '_ready', lambda store, model: True)
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'fixture'))
    monkeypatch.setattr(chat, '_infer', infer)
    monkeypatch.setattr(bing_news, 'fetch_sources', search)
    monkeypatch.setattr(reply_facts, '_fetch_google_sources', lambda *args, **kwargs: pytest.fail('Bing already matched.'))

    deliver(client, bot, event(platform, 'incoming', '!ask [q] Find me most recent news about Nervarien and Rift Legends'))

    assert searched == [('en', 'Nervarien Rift Legends')]
    state = client.get('/api/chatbot/live').json()
    assert state['pending'] == 1 and calls == []
    assert state['items'][0]['text'] == answer
    reply = client.get('/api/chat/history').json()[0]
    assert reply['current_facts']['attempted_providers'] == ['bing_news']
    assert reply['moderation']['decision'] == 'allow'
    endpoint = '/api/chatbot/live/review/' + state['items'][0]['id']
    assert client.post(endpoint, json={'action': 'approve'}, headers=DESKTOP).is_success
    assert len(calls) == 1 and calls[0][0] == f'{platform}_send_chat'
    expected_prefix = 'Finch, AI: ' if platform == 'youtube' else '@finch AI: '
    assert calls[0][1]['message'] == expected_prefix + answer
    assert client.get('/api/live/queue?view=summary').json()['counts']['queued'] == 0


def test_platform_persona_reply_without_a_matching_language_reviewer_stays_in_the_inbox(live, monkeypatch):
    client, bot, calls = live
    profile = client.post('/api/chat/personas', json={'name': 'Mio', 'language': 'en',
        'answers': {item['id']: 'Friendly.' for item in chat.QUESTIONS}}).json()
    settings = client.get('/api/chat/settings').json()
    settings.update(persona_id=profile['id'], model_selection='manual', model_id='qwen3-0.6b-q8',
                    custom_reply_language='Ukrainian')
    monkeypatch.setattr(chat, '_ready', lambda store, model: True)
    assert client.put('/api/chat/settings', json=settings).is_success
    bot_settings = client.get('/api/chatbot/live').json()['settings']
    assert client.put('/api/chatbot/live', json={**bot_settings, 'review_replies': False}, headers=DESKTOP).is_success

    async def infer(store, messages, mode, *args):
        assert mode == 'reply' and 'Reply only in Ukrainian' in messages[0]['content']
        return {'text': 'Привіт!', 'finish_reason': 'stop'}

    monkeypatch.setattr(chat, '_infer', infer)
    deliver(client, bot, event('twitch', 'incoming', '!ask Greet the channel'))
    pending = client.get('/api/chatbot/live').json()['items']
    assert len(pending) == 1 and pending[0]['text'] == 'Привіт!' and calls == []
    assert 'compatible local review model' in pending[0]['reason']


def test_youtube_moderation_flags_or_selects_any_recent_message(live):
    client, bot, calls = live
    deliver(client, bot, event('youtube', 'flag-me', 'See https://example.test'),
            event('youtube', 'ordinary', 'Hello from chat'), event('youtube', 'mod', 'https://example.test', is_moderator=True))
    state = client.get('/api/chatbot/live').json()
    assert [(row['kind'], row['reason']) for row in state['items']] == [('moderation', 'Link')]
    timeout = client.post('/api/chatbot/live/review/' + state['items'][0]['id'], json={'action': 'timeout'}, headers=DESKTOP)
    assert timeout.is_success and calls[-1] == ('youtube_ban_user', {'user_id': 'viewer', 'duration': 300})
    deliver(client, bot, event('youtube', 'manual', 'Recent chat text'))
    recent = client.get('/api/chatbot/live').json()['recent'][0]
    assert client.post('/api/chatbot/live/flag/' + recent['id'], headers=DESKTOP).is_success
    item = client.get('/api/chatbot/live').json()['items'][0]
    assert client.post('/api/chatbot/live/review/' + item['id'], json={'action': 'delete'}, headers=DESKTOP).is_success
    assert calls[-1] == ('youtube_delete_chat_message', {'message_id': 'manual'})


def test_broadcaster_can_add_a_quote_and_bot_echo_is_ignored(legacy_production):
    client, bot, calls = legacy_production
    tools = client.get('/api/chatbot/tools').json()['settings']
    assert client.put('/api/chatbot/tools', json={**tools, 'enabled': True, 'quotes_enabled': True}, headers=DESKTOP).is_success
    owner = {'user_id': '42', 'is_own': True, 'is_broadcaster': True}
    deliver(client, bot, event('twitch', 'owner-write', '!addquote Stay positive', **owner))
    assert len(client.get('/api/chatbot/tools').json()['quotes']) == 1
    client.portal.call(bot.send, 'twitch', '!addquote This is a relayed message')
    deliver(client, bot, event('twitch', 'bot-echo', '!addquote This is a relayed message', **owner))
    assert len(client.get('/api/chatbot/tools').json()['quotes']) == 1
    assert calls[-1] == ('twitch_send_chat', {'message': '!addquote This is a relayed message'})


def test_kick_astro_uses_broadcaster_provider_id_and_preserves_mod_roles(live):
    client, bot, calls = live
    payload = {'type': 'message', 'topic': 'channel.chat', 'data': {'v': 1, 'event': 'message', 'provider': 'kick',
        'channel': {'id': 'streamelements-room', 'provider_id': 'wrong', 'login': 'kick-owner'},
        'id': 'wrong-channel', 'author': {'id': '1', 'name': 'Alice', 'roles': []}, 'text': 'https://example.test'}}

    async def ingest():
        receive = client.app.state.integrations.receive
        receive('streamelements', payload)
        payload['data']['channel']['provider_id'] = '42'
        payload['data'].update(id='moderator', author={'id': '1', 'name': 'Alice', 'roles': ['moderator']})
        receive('streamelements', payload)
        payload['data'].update(id='viewer-message', author={'id': '2', 'name': 'Bob', 'roles': []})
        receive('streamelements', payload)
        await bot.messages.join()

    client.portal.call(ingest)
    items = client.get('/api/chatbot/live').json()['items']
    assert [(row['user'], row['event']['id']) for row in items] == [('Bob', 'viewer-message')]
    response = client.post('/api/chatbot/live/review/' + items[0]['id'], json={'action': 'timeout'}, headers=DESKTOP)
    assert response.is_success
    assert calls == [('kick_ban_user', {'user_id': '2', 'duration': 5})]


def test_reward_post_and_fulfillment_are_separate_and_repeat_safe(live, monkeypatch):
    client, bot, calls = live
    settings = client.get('/api/chatbot/live').json()['settings']
    assert client.put('/api/chatbot/live', json={**settings, 'twitch_reward_id': 'reward'}, headers=DESKTOP).is_success

    async def generate(text, *, character_limit):
        assert 'Why' in text
        return {'text': 'Because it is fun!', 'moderation': {'decision': 'allow'}}

    monkeypatch.setattr(bot, 'generate', generate)
    redemption = {**event('twitch', 'redemption', 'Why chess?'), 'kind': 'redemption',
                  'reward_id': 'reward', 'redemption_status': 'unfulfilled'}
    deliver(client, bot, redemption)
    endpoint = '/api/chatbot/live/review/' + client.get('/api/chatbot/live').json()['items'][0]['id']
    assert client.post(endpoint, json={'action': 'approve'}, headers=DESKTOP).is_success
    assert client.post(endpoint, json={'action': 'approve'}, headers=DESKTOP).status_code == 409
    assert client.post(endpoint, json={'action': 'fulfill'}, headers=DESKTOP).is_success
    assert calls == [('twitch_send_chat', {'message': '@finch AI: Because it is fun!'}),
                     ('twitch_update_redemption', {'id': 'redemption', 'reward_id': 'reward', 'status': 'FULFILLED'})]
    deliver(client, bot, redemption)
    assert client.get('/api/chatbot/live').json()['pending'] == 0


@pytest.mark.parametrize('already_generating', [False, True])
def test_settings_changes_keep_accepted_rewards_available_to_refund(live, monkeypatch, already_generating):
    client, bot, calls = live
    settings = client.get('/api/chatbot/live').json()['settings']
    saved = client.put('/api/chatbot/live', json={**settings, 'twitch_reward_id': 'reward'}, headers=DESKTOP)
    assert saved.is_success
    started, release = Future(), asyncio.Event()

    async def generate(text, *, character_limit):
        started.set_result(text)
        await release.wait()
        return {'text': 'This reply was prepared under the previous settings.', 'moderation': {'decision': 'allow'}}

    monkeypatch.setattr(bot, 'generate', generate)
    redemption = {**event('twitch', 'redemption', 'Why chess?'), 'kind': 'redemption',
                  'reward_id': 'reward', 'redemption_status': 'unfulfilled'}
    first = redemption if already_generating else event('twitch', 'blocking-chat', '!ask Hello')
    client.portal.call(bot.enqueue, first)
    assert started.result(timeout=2)
    try:
        if not already_generating:
            client.portal.call(bot.enqueue, redemption)
            client.portal.call(bot.messages.join)
        assert client.put('/api/chatbot/live', json={**saved.json()['settings'], 'mentions': True}, headers=DESKTOP).is_success
    finally:
        client.portal.call(release.set)
    client.portal.call(bot.replies.join)
    deliver(client, bot, redemption)
    items = client.get('/api/chatbot/live').json()['items']
    assert [(row['event']['id'], row['kind'], row['text']) for row in items] == [('redemption', 'reward', '')]
    assert 'settings' in items[0]['reason']
    assert calls == []
    endpoint = '/api/chatbot/live/review/' + items[0]['id']
    assert client.post(endpoint, json={'action': 'approve'}, headers=DESKTOP).status_code == 409
    assert client.post(endpoint, json={'action': 'refund'}, headers=DESKTOP).is_success
    assert calls == [('twitch_update_redemption', {'id': 'redemption', 'reward_id': 'reward', 'status': 'CANCELED'})]


@pytest.mark.parametrize('phase', ['generating', 'waiting to post'])
@pytest.mark.parametrize('change', ['persona', 'channel facts'])
def test_changed_reply_configuration_cannot_auto_post_its_previous_reply(live, monkeypatch, phase, change):
    client, bot, calls = live
    settings = client.get('/api/chatbot/live').json()['settings']
    assert client.put('/api/chatbot/live', json={**settings, 'review_replies': False}, headers=DESKTOP).is_success
    persona = client.post('/api/chat/personas', json={
        'name': 'Original companion', 'language': 'en',
        'answers': {key: 'Keep replies friendly and brief.' for key in chat.QUESTION_IDS},
    })
    assert persona.is_success
    identifier = persona.json()['id']
    assert client.put('/api/chat/settings/persona', json={'persona_id': identifier}).is_success
    if change == 'channel facts':
        knowledge = client.put('/api/chat/channel-knowledge', json={'expected_revision': 0, 'enabled': True, 'cards': [
            {'title': 'Channel status', 'answer': 'Private event is under embargo.', 'language': 'en'},
        ]})
        assert knowledge.is_success
    started, release = Future(), asyncio.Event()
    original_send = bot.send

    async def generate(text, *, character_limit):
        if phase == 'generating':
            started.set_result(True)
            await release.wait()
        return {'text': 'Reply from the old persona.', 'moderation': {'decision': 'allow'}}

    async def send(*args, **kwargs):
        started.set_result(True)
        return await original_send(*args, **kwargs)

    monkeypatch.setattr(bot, 'generate', generate)
    if phase == 'waiting to post':
        monkeypatch.setattr(bot, 'send', send)
        client.portal.call(bot.locks['twitch'].acquire)
    try:
        client.portal.call(bot.enqueue, event('twitch', 'outdated', '!ask Are you there?'))
        assert started.result(timeout=2)
        if change == 'persona':
            assert client.patch('/api/chat/personas/' + identifier, json={'name': 'Edited companion'}).is_success
        else:
            assert client.put('/api/chat/channel-knowledge', json={'expected_revision': knowledge.json()['revision'],
                                                                   'enabled': False, 'cards': []}).is_success
    finally:
        if phase == 'waiting to post':
            client.portal.call(bot.locks['twitch'].release)
        client.portal.call(release.set)
    client.portal.call(bot.replies.join)
    assert calls == []
    assert client.get('/api/chatbot/live').json()['pending'] == 0


def test_busy_reply_queue_does_not_make_the_viewer_wait_to_retry(live, monkeypatch):
    client, bot, calls = live
    monkeypatch.setattr(chatbot_live, 'monotonic', lambda: 100.0)

    async def generate(text, *, character_limit):
        assert text == 'Can I try again?'
        return {'text': 'Yes.', 'moderation': {'decision': 'allow'}}

    async def full_queue():
        for _ in range(bot.replies.maxsize):
            bot.replies.put_nowait((0, event('twitch', 'queued', ''), ''))
        await bot.handle(event('twitch', 'dropped', '!ask Is there room?'))
        while not bot.replies.empty():
            bot.replies.get_nowait()
            bot.replies.task_done()

    monkeypatch.setattr(bot, 'generate', generate)
    client.portal.call(full_queue)
    deliver(client, bot, event('twitch', 'retry', '!ask Can I try again?'))
    items = client.get('/api/chatbot/live').json()['items']
    assert [(row['event']['id'], row['text']) for row in items] == [('retry', 'Yes.')]
    assert calls == []


def test_reward_with_an_empty_reply_can_still_be_fulfilled(live, monkeypatch):
    client, bot, calls = live
    settings = client.get('/api/chatbot/live').json()['settings']
    assert client.put('/api/chatbot/live', json={**settings, 'twitch_reward_id': 'reward'}, headers=DESKTOP).is_success

    async def generate(_text, *, character_limit):
        return {'text': '  '}

    monkeypatch.setattr(bot, 'generate', generate)
    redemption = {**event('twitch', 'redemption', 'Why chess?'), 'kind': 'redemption',
                  'reward_id': 'reward', 'redemption_status': 'unfulfilled'}
    deliver(client, bot, redemption)
    items = client.get('/api/chatbot/live').json()['items']
    assert [(row['kind'], row['text']) for row in items] == [('reward', '')]
    assert 'no reply' in items[0]['reason']
    endpoint = '/api/chatbot/live/review/' + items[0]['id']
    assert client.post(endpoint, json={'action': 'fulfill'}, headers=DESKTOP).is_success
    assert calls == [('twitch_update_redemption', {'id': 'redemption', 'reward_id': 'reward', 'status': 'FULFILLED'})]


@pytest.mark.parametrize('changed', ['settings', 'channel', 'persona'])
def test_reward_interrupted_before_the_chat_worker_stays_in_review(live, monkeypatch, changed):
    client, bot, calls = live
    settings = client.get('/api/chatbot/live').json()['settings']
    assert client.put('/api/chatbot/live', json={**settings, 'twitch_reward_id': 'reward'}, headers=DESKTOP).is_success
    provider = bot.provider('twitch')
    status = provider.status
    channel_id = '42'
    generated = []

    def connection_status():
        current = status()
        return {**current, 'channel': {**current['channel'], 'id': channel_id}}

    async def generate(text, *, character_limit):
        generated.append(text)
        return {'text': 'This should not be generated.'}

    monkeypatch.setattr(provider, 'status', connection_status)
    monkeypatch.setattr(bot, 'generate', generate)
    redemption = {**event('twitch', 'redemption', 'Why chess?'), 'kind': 'redemption',
                  'reward_id': 'reward', 'redemption_status': 'unfulfilled'}

    async def interrupt_at_ingress():
        nonlocal channel_id
        bot.enqueue(redemption)
        bot.enqueue({**redemption, 'id': 'unrelated', 'reward_id': 'other'})
        bot.enqueue({**redemption, 'id': 'settled', 'redemption_status': 'fulfilled'})
        if changed == 'settings':
            await bot.configure(bot.settings.model_copy(update={'twitch_reward_id': 'new'}))
        elif changed == 'channel':
            channel_id = '43'
        else:
            bot.store.data['chat_settings']['enabled'] = False
        await bot.messages.join()
        await bot.replies.join()

    client.portal.call(interrupt_at_ingress)
    items = client.get('/api/chatbot/live').json()['items']
    assert [(row['event']['id'], row['kind'], row['text']) for row in items] == [('redemption', 'reward', '')]
    assert 'fulfill or refund' in items[0]['reason']
    assert generated == [] and calls == []
    channel_id = '42'
    endpoint = '/api/chatbot/live/review/' + items[0]['id']
    assert client.post(endpoint, json={'action': 'refund'}, headers=DESKTOP).is_success
    assert calls == [('twitch_update_redemption', {'id': 'redemption', 'reward_id': 'reward', 'status': 'CANCELED'})]


def test_quick_poll_routes_youtube_and_local_kick_voting_from_launchpad(legacy_production):
    client, bot, calls = legacy_production
    state = client.get('/api/chatbot/tools').json()
    assert client.put('/api/chatbot/tools', json={**state['settings'], 'enabled': True}, headers=DESKTOP).is_success
    with client.websocket_connect('/ws/launchpad', headers={'Origin': 'http://127.0.0.1:8765'}) as ws:
        assert ws.receive_json()['state']['chatbot']['enabled']

        def command(op, data, identifier):
            ws.send_json({'type': 'command', 'id': identifier, 'op': op, 'data': data})
            while True:
                item = ws.receive_json()
                if item['type'] == 'reply':
                    return item

        assert command('chatbot_poll_start', {'target': 'youtube', 'platform': 'youtube', 'title': 'Next game?',
                                               'choices': ['Chess', 'Go']}, 'native')['ok']
        assert command('chatbot_poll_end', {'target': 'youtube', 'id': 'youtube.opaque-id='}, 'end-native')['ok']
        assert command('chatbot_poll_start', {'target': 'chat', 'platform': 'kick', 'title': 'Pick a map',
                                               'choices': ['North', 'South'], 'duration': 60}, 'local')['ok']
        assert not command('twitch_ban_user', {'user_id': '1'}, 'forbidden')['ok']
        deliver(client, bot, event('kick', 'vote', '!vote 2'))
        result = command('chatbot_poll_end', {'target': 'chat'}, 'end')
        assert result['ok'] and result['result']['poll']['choices'][1]['votes'] == 1
    assert calls[0] == ('youtube_create_poll', {'title': 'Next game?', 'choices': ['Chess', 'Go']})
    assert calls[1] == ('youtube_end_poll', {'id': 'youtube.opaque-id='})
    assert calls[2][0] == 'kick_send_chat' and 'Vote' in calls[2][1]['message']


def test_busy_model_does_not_stop_moderation(live, monkeypatch):
    client, bot, calls = live
    started = Future()
    async def generate(_text, *, character_limit):
        started.set_result(True)
        await asyncio.Event().wait()

    monkeypatch.setattr(bot, 'generate', generate)
    client.portal.call(bot.enqueue, event('twitch', 'current', '!ask Hello'))
    assert started.result(timeout=2)
    client.portal.call(bot.enqueue, event('twitch', 'blocked', 'https://example.test'))
    client.portal.call(bot.messages.join)
    assert client.get('/api/chatbot/live').json()['items'][0]['kind'] == 'moderation'

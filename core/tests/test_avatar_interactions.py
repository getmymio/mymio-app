import asyncio

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart.avatar_interactions import SETTINGS_KEY, note_text

AUTH = {'X-Mymio-Launchpad': '1'}
SETTINGS = '/api/avatar-interactions/settings'
PREVIEW = '/api/avatar-interactions/test'


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50000)) as session:
        yield session


def configure(client, **options):
    result = client.put(SETTINGS, json={'enabled': True, 'cooldown_seconds': 0, **options}, headers=AUTH)
    assert result.status_code == 200, result.text
    return result.json()


def push_donation(client, text, **options):
    result = client.post('/api/donations', json={'text': text, 'user': 'Viewer', 'amount': 10, 'currency': 'GBP', **options})
    assert result.status_code == 202, result.text
    return result.json()


def dispatched_events(client, monkeypatch):
    broadcaster = client.app.state.events
    send = broadcaster.publish
    frames = []

    async def collect(frame):
        frames.append(frame)
        await send(frame)

    monkeypatch.setattr(broadcaster, 'publish', collect)
    return frames


async def until(predicate):
    async with asyncio.timeout(5):
        while not predicate():
            await asyncio.sleep(.01)


def test_settings_opt_in_and_preview_stays_local(client, monkeypatch):
    frames = dispatched_events(client, monkeypatch)
    assert client.get(SETTINGS).json()['enabled'] is False
    assert client.put(SETTINGS, json={'enabled': True}).status_code == 403
    assert client.post(PREVIEW, json={'effect': 'tomato'}).status_code == 403
    assert client.put(SETTINGS, headers=AUTH, json={'twitch_rewards': {'abc': 'invalid'}}).status_code == 422
    assert client.post(PREVIEW, headers=AUTH, json={'effect': 'note', 'text': 'a' * 121}).status_code == 422
    sample = client.post(PREVIEW, headers=AUTH, json={'effect': 'note', 'text': 'Cześć!'}).json()
    assert sample['text'] == 'Cześć!' and sample['source'] == 'test'
    assert not frames and client.get('/api/donations').json() == []
    assert client.get('/api/live/queue').json()['items'] == []


def test_explicit_donation_prefix_shares_filter_review_and_financial_history(client, monkeypatch):
    frames = dispatched_events(client, monkeypatch)
    configure(client, donation_enabled=True, donation_min_amount=5)
    assert client.put('/api/live/settings', json={'banned_words': ['blocked'], 'special_char_mode': 'allow_list'}).status_code == 200
    assert client.put('/api/live/queue/settings', json={'review_mode': 'manual', 'paused': True}).status_code == 200
    assert '_avatar_interaction' not in push_donation(client, 'Message [tomato]')
    assert '_avatar_interaction' not in push_donation(client, '[tomato] cheap', amount=4)
    assert '_avatar_interaction' not in push_donation(client, '[tomato] pretend', is_test=True)
    note = push_donation(client, '[note] Cześć blocked ' + 'A' * 150)
    assert note['status'] == 'held'
    assert note['text'].startswith('Cześć [filtered]')
    # A word redaction grows by a few characters. Use an ordinary length
    # message for playback while the over-limit result remains withheld.
    assert client.post(f'/api/live/queue/{note["id"]}/reject').status_code == 200
    note = push_donation(client, '[note] Cześć blocked')
    assert note['status'] == 'held' and 'blocked' not in note['text']
    assert not any(frame['type'] == 'avatar_interaction' for frame in frames)
    with client.websocket_connect('/ws/events?delivery=2') as socket:
        assert socket.receive_json()['type'] == 'connected'
        assert client.post(f'/api/live/queue/{note["id"]}/approve').status_code == 200
        assert client.post('/api/live/queue/resume').status_code == 200
        client.portal.call(until, lambda: any(frame['type'] == 'avatar_interaction' for frame in frames))
        while (frame := socket.receive_json())['type'] != 'avatar_interaction':
            pass
    assert frame['interaction'] == {'id': note['id'], 'source': 'donation', 'effect': 'note', 'text': 'Cześć [filtered]'}
    history = client.get('/api/donations').json()
    assert len(history) == 5 and [row['amount'] for row in history][-2:] == [10, 10]


def twitch(redemption_id='reward-event', **options):
    return {'id': redemption_id, 'kind': 'redemption', 'platform': 'twitch', 'channel_id': '123',
            'user': 'Regular', 'reward_id': 'note-id', 'redemption_status': 'FULFILLED', 'text': 'ŻąŁćé', **options}


def bind_twitch(client, monkeypatch):
    bot = client.app.state.chatbot_live
    provider = bot.provider('twitch')
    status = provider.status
    monkeypatch.setattr(provider, 'status', lambda: {**status(), 'channel': {'id': '123'}})
    return bot


def test_audience_effects_support_previews_donation_tags_and_twitch_rewards(client, monkeypatch):
    effects = {
        'snowball': 'Snowball', 'banana': 'Banana', 'bubble': 'Bubble', 'spotlight': 'Spotlight',
        'boop': 'Boop', 'shield': 'Shield', 'glasses': 'Glasses', 'headphones': 'Headphones', 'water': 'Drink water',
        'beachball': 'Catch a beach ball', 'crown': 'Crown', 'partyhat': 'Party hat', 'mustache': 'Fake mustache',
        'towel': 'Towel off', 'pettreat': 'Pet treat', 'applause': 'Applause', 'rainbow': 'Rainbow', 'fireworks': 'Fireworks',
        'trucker': 'Trucker outfit', 'maid': 'Maid outfit', 'rockstar': 'Rockstar outfit',
        'business': 'Business suit', 'nerd': 'Nerd outfit', 'dinosaur': 'Dinosaur onesie',
    }
    rewards = {f'{effect}-reward': effect for effect in effects}
    frames = dispatched_events(client, monkeypatch)

    for effect in effects:
        preview = client.post(PREVIEW, headers=AUTH, json={'effect': effect, 'text': 'Private text'})
        assert preview.status_code == 200, preview.text
        response = preview.json()
        assert response.pop('id')
        assert response == {'effect': effect, 'source': 'test', 'text': ''}

    assert not frames and not client.get('/api/live/queue').json()['items']
    assert configure(client, donation_enabled=True, twitch_rewards=rewards)['twitch_rewards'] == rewards
    assert client.put('/api/live/queue/settings', json={'review_mode': 'manual', 'paused': True}).status_code == 200
    bot = bind_twitch(client, monkeypatch)

    for reward_id, effect in rewards.items():
        item = push_donation(client, f'[{effect.upper()}] Keep this message')
        assert item['status'] == 'held' and item['text'] == 'Keep this message'
        assert item['_avatar_interaction']['effect'] == effect
        client.portal.call(bot.direct_events, twitch(f'{effect}-event', reward_id=reward_id, text='Private text'))

    queued = [item for item in client.get('/api/live/queue').json()['items'] if item['kind'] == 'avatar_interaction']
    assert {item['_avatar_interaction']['reward_id']: item['_avatar_interaction']['effect'] for item in queued} == rewards
    assert {item['_avatar_interaction']['effect']: item['text'] for item in queued} == effects
    assert all(item['status'] == 'queued' for item in queued)


def test_outfit_duration_upgrades_legacy_settings_and_validates_bounds(client):
    client.app.state.store.data[SETTINGS_KEY] = {'enabled': True, 'donation_enabled': True, 'cooldown_seconds': 7}
    legacy = client.get(SETTINGS).json()
    assert legacy['enabled'] and legacy['donation_enabled'] and legacy['cooldown_seconds'] == 7
    assert legacy['outfit_seconds'] == 60
    for duration in (9, 601, 12.5, '60', True):
        assert client.put(SETTINGS, headers=AUTH, json={**legacy, 'outfit_seconds': duration}).status_code == 422
    for duration in (10, 600):
        assert configure(client, outfit_seconds=duration)['outfit_seconds'] == duration
        assert client.get(SETTINGS).json()['outfit_seconds'] == duration


@pytest.mark.parametrize(('source', 'effect'), [('donation', 'trucker'), ('channel_points', 'maid')])
def test_dispatched_outfits_include_the_configured_wear_time(client, monkeypatch, source, effect):
    frames = dispatched_events(client, monkeypatch)
    configure(client, donation_enabled=True, twitch_rewards={'outfit-reward': effect}, outfit_seconds=75)
    assert client.put('/api/live/queue/settings', json={'review_mode': 'off', 'paused': True}).status_code == 200
    if source == 'donation':
        item = push_donation(client, f'[{effect}]')
    else:
        bot = bind_twitch(client, monkeypatch)
        client.portal.call(bot.direct_events, twitch(reward_id='outfit-reward', text='Viewer input stays private'))
        [item] = client.get('/api/live/queue').json()['items']

    assert not any(frame['type'] == 'avatar_interaction' for frame in frames)
    assert client.post('/api/live/queue/resume').status_code == 200
    client.portal.call(until, lambda: any(frame['type'] == 'avatar_interaction' for frame in frames))
    [packet] = [frame['interaction'] for frame in frames if frame['type'] == 'avatar_interaction']
    assert packet == {'id': item['id'], 'source': source, 'effect': effect, 'text': '', 'duration_seconds': 75}


def test_twitch_points_authentication_letter_limit_filtering_and_deduplication(client, monkeypatch):
    assert note_text('Z\u0301ąŁćé', from_points=True) == 'ŹąŁćé'
    assert note_text('Hello!', from_points=True) is None
    assert note_text('abcdef', from_points=True) is None
    frames = dispatched_events(client, monkeypatch)
    configure(client, twitch_rewards={'note-id': 'note', 'object-id': 'chair'})
    assert client.put('/api/live/queue/settings', json={'review_mode': 'manual', 'paused': True}).status_code == 200
    assert client.put('/api/live/settings', json={'banned_words': ['block']}).status_code == 200
    bot = bind_twitch(client, monkeypatch)
    assert not bot.settings.enabled
    for event in (twitch('wrong', channel_id='888'), twitch('long', text='abcdef'), twitch('blocked', text='block'),
                  twitch('canceled', redemption_status='CANCELED'), twitch(), twitch()):
        client.portal.call(bot.direct_events, event)
    [item] = client.get('/api/live/queue').json()['items']
    assert item['kind'] == 'avatar_interaction' and item['status'] == 'held'
    assert item['text'] == 'ŻąŁćé'
    assert client.get('/api/donations').json() == []
    assert not any(frame['type'] == 'avatar_interaction' for frame in frames)
    assert client.post(f'/api/live/queue/{item["id"]}/approve').status_code == 200
    assert client.post('/api/live/queue/resume').status_code == 200
    client.portal.call(until, lambda: any(frame['type'] == 'avatar_interaction' for frame in frames))
    [packet] = [frame['interaction'] for frame in frames if frame['type'] == 'avatar_interaction']
    assert packet == {'id': item['id'], 'source': 'channel_points', 'effect': 'note', 'text': 'ŻąŁćé'}
    assert not any(frame['type'] in ('donation', 'donation_audio', 'donation_error') for frame in frames)
    assert client.get('/api/donations').json() == []


def test_note_requires_approval_when_filters_and_ai_are_off(client, monkeypatch):
    configure(client, donation_enabled=True, twitch_rewards={'note-id': 'note'})
    assert client.put('/api/live/queue/settings', json={'review_mode': 'off', 'paused': True}).status_code == 200
    assert client.put('/api/live/settings', json={'filtering_enabled': False}).status_code == 200
    assert push_donation(client, '[note] Hello')['status'] == 'held'
    bot = bind_twitch(client, monkeypatch)
    client.portal.call(bot.direct_events, twitch())
    assert client.get('/api/live/queue').json()['counts']['held'] == 2
    # The default switch without configured filters also requires approval.
    assert client.put('/api/live/settings', json={}).status_code == 200
    assert push_donation(client, '[note] Hello')['status'] == 'held'


def test_reward_listener_and_video_only_object_delivery_work_with_chat_disabled(client, monkeypatch):
    frames = dispatched_events(client, monkeypatch)
    bot = bind_twitch(client, monkeypatch)
    requested = []

    async def listener(callback, **signals):
        requested.append(signals)

    monkeypatch.setattr(bot.provider('twitch'), 'set_event_handler', listener)
    configure(client, twitch_rewards={'object-id': 'chair'})
    assert requested[-1] == {'chat': False, 'redemptions': True, 'moderation': False}
    assert client.put('/api/live/queue/settings', json={'review_mode': 'manual', 'paused': True}).status_code == 200
    client.portal.call(bot.direct_events, twitch(reward_id='object-id', text='This text must stay private.'))
    [item] = client.get('/api/live/queue').json()['items']
    assert item['status'] == 'queued' and item['text'] == 'Chair'
    assert client.post('/api/live/queue/resume').status_code == 200
    client.portal.call(until, lambda: any(frame['type'] == 'avatar_interaction' for frame in frames))
    [packet] = [frame['interaction'] for frame in frames if frame['type'] == 'avatar_interaction']
    assert packet == {'id': item['id'], 'effect': 'chair', 'text': '', 'source': 'channel_points'}
    assert client.get('/api/donations').json() == []


def test_bad_ai_response_holds_note_until_review(client, monkeypatch):
    configure(client, twitch_rewards={'note-id': 'note'})
    queue = client.app.state.live_queue
    frames = dispatched_events(client, monkeypatch)

    async def unavailable(*arguments):
        assert arguments[1]['message'] == 'ŻąŁćé'
        return {'available': False, 'decision': 'hold', 'reason': 'No local moderator available.'}

    monkeypatch.setattr(queue, 'classifier', unavailable)
    bot = bind_twitch(client, monkeypatch)
    client.portal.call(bot.direct_events, twitch())
    client.portal.call(until, lambda: any(item['status'] == 'held' for item in queue.store.data['live_alerts']))
    assert not any(frame['type'] == 'avatar_interaction' for frame in frames)
    [item] = client.get('/api/live/queue').json()['items']
    assert item['review_reason'] == 'No local moderator available.'

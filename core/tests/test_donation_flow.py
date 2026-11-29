"""Financial intake, reading preparation and Live approval remain one flow."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
import threading

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart import chat, donation_analysis, donation_flow, seven_tv
from mymio_heart.schemas import DonationRequest


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path)) as session:
        assert session.put('/api/live/queue/settings', json={'paused': True, 'review_mode': 'off'}).status_code == 200
        yield session


def settings(client, **options):
    response = client.put('/api/donation-analysis/settings', json={'enabled': True, 'language': 'pl', **options})
    assert response.status_code == 200, response.text


def donate(client, text, **options):
    response = client.post('/api/donations', json={'user': 'Nova', 'amount': 10, 'currency': 'GBP', 'text': text, **options})
    assert response.status_code == 202, response.text
    return response.json()


async def wait_for(client, identifier, predicate):
    async with asyncio.timeout(5):
        while True:
            item = client.app.state.live_queue.find(identifier)
            if predicate(item):
                return dict(item)
            await asyncio.sleep(.005)


def prepared(client, identifier):
    return client.portal.call(wait_for, client, identifier, lambda item: not item.get('_analysis_pending'))


def test_intake_and_provider_idempotency_do_not_wait_for_language_model(client, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    original = donation_analysis.analyse_text

    async def delayed(*args, **kwargs):
        entered.set()
        while not release.is_set():
            await asyncio.sleep(.005)
        return await original(*args, **kwargs)

    monkeypatch.setattr(donation_analysis, 'analyse_text', delayed)
    settings(client, emoji_mode='speak')
    client.post('/api/streamer/goals', json={'name': 'Microphone', 'currency': 'GBP', 'target_amount': 100})

    async def incoming():
        return await client.app.state.publish_donation(DonationRequest(user='Nova', amount=10, currency='GBP', text='Dzięki ❤️'),
                                                      source='streamelements', provider_event_id='once')
    executor = ThreadPoolExecutor(max_workers=1)
    try:
        first = executor.submit(client.portal.call, incoming).result(timeout=3)
        assert entered.wait(3)
        assert first['status'] == 'reviewing' and first['_analysis_pending']
        assert client.post(f"/api/live/queue/{first['id']}/approve").status_code == 409
        duplicate = client.portal.call(incoming)
        assert duplicate == {'id': first['id'], 'duplicate': True}
        assert len(client.app.state.store.data['donations']) == 1
        assert client.get('/api/streamer/goals').json()[0]['current_amount'] == 10
    finally:
        release.set()
        executor.shutdown(wait=True)
    item = prepared(client, first['id'])
    assert item['text'] == 'Dzięki ❤️' and item['spoken_text'] == 'Dzięki'
    assert item['status'] == 'queued'


def test_original_repaired_and_spoken_are_reviewed_together(client, monkeypatch):
    async def repair(*args):
        return {'text': json.dumps({'text': '[q] lubię cię ❤️'}, ensure_ascii=False)}
    monkeypatch.setattr(donation_analysis, 'infer_repair', repair)
    settings(client, repair_diacritics=True, repair_spaces=True, emoji_mode='speak')
    chat_settings = client.get('/api/chat/settings').json()
    chat_settings.update(language='en', model_selection='per_language')
    chat_settings['model_by_language']['pl'] = 'bielik-1.5b-v3-q4'
    assert client.put('/api/chat/settings', json=chat_settings).status_code == 200
    monkeypatch.setattr(chat, '_ready', lambda store, entry: entry['id'] == 'bielik-1.5b-v3-q4')
    client.put('/api/live/queue/settings', json={'paused': True, 'review_mode': 'llm'})
    reviews = []
    async def classify(store, text, kind, context):
        reviews.append((text, context))
        return {'available': True, 'decision': 'hold', 'reason': 'Review the prepared wording.'}
    client.app.state.live_queue.classifier = classify
    first = donate(client, '[q] lubiecie ❤️')
    item = client.portal.call(wait_for, client, first['id'], lambda item: item['status'] == 'held')
    assert item['original_text'] == '[q] lubiecie ❤️'
    assert item['text'] == '[q] lubię cię ❤️'
    assert item['spoken_text'] == '[q] lubię cię'
    assert reviews[0][0]['received_message'] == item['original_text']
    assert reviews[0][0]['message'] == item['text']
    assert reviews[0][0]['spoken_message'] == item['spoken_text']
    assert reviews[0][1] == {'language': 'pl', 'model_id': 'bielik-1.5b-v3-q4'}
    recent = client.get('/api/donation-analysis/recent').json()[0]
    assert recent['original_text'] == '[q] lubiecie ❤️'
    assert recent['analysis']['repaired_text'] == item['text']


def test_newly_prepared_text_still_obeys_saved_word_filters(client):
    client.put('/api/live/settings', json={'banned_words': ['blocked'], 'filter_mode': 'reject'})
    settings(client, replacements=[{'find': 'hello', 'replace': 'blocked'}])
    first = donate(client, 'hello')
    item = prepared(client, first['id'])
    assert item['status'] == 'held'
    assert item['spoken_text'] == 'hello' and item['text'] == 'hello'
    assert 'banned' in item['review_reason']


def test_raw_filtered_content_is_private_while_operator_can_inspect_it(client):
    client.put('/api/live/settings', json={'banned_words': ['secret'], 'filter_mode': 'scrub'})
    settings(client, emoji_mode='speak')
    first = donate(client, 'secret ❤️')
    item = prepared(client, first['id'])
    assert item['_received_text'] == 'secret ❤️'
    public = client.get('/api/donations').json()[0]
    assert 'secret' not in json.dumps(public, ensure_ascii=False)
    assert not any(key.startswith('_') for key in public)
    assert public['original_text'] == '[filtered] ❤️'


@pytest.mark.parametrize('cleanup_enabled', [False, True])
def test_queue_speaks_prepared_text_and_visual_timing_does_not_claim_wrong_words(client, cleanup_enabled):
    settings(client, enabled=cleanup_enabled, emoji_mode='speak')
    store = client.app.state.store
    store.add('profiles', {'id': 'voice', 'name': 'Test', 'reference_id': 'ref', 'checkpoint_id': 'model', 'speed': 1})
    client.put('/api/live/settings', json={'default_profile_id': 'voice'})
    queue = client.app.state.live_queue
    spoken, events = [], []
    async def speak(request):
        spoken.append(request.text)
        return {'audio_url': '/api/audio/fixture.wav', 'duration': .1, 'sample_rate': 24000,
                'words': [{'word': 'Dzięki', 'start': 0, 'end': .1}], 'word_timing': 'audio'}
    async def publish(event):
        events.append(event)
    async def quick_sleep(seconds):
        await asyncio.sleep(0)
    queue.speak, queue.sleep = speak, quick_sleep
    client.app.state.events.publish = publish
    client.put('/api/live/queue/settings', json={'paused': False, 'review_mode': 'off', 'cooldown_seconds': 0})
    first = donate(client, 'Dzięki ❤️ 😂 :D 🎁')
    delivered = client.portal.call(wait_for, client, first['id'], lambda item: item['status'] == 'delivered')
    assert spoken == ['Dzięki [laughter]'] and delivered['spoken_text'] == spoken[0]
    assert set(delivered['_speech_plan']['context']['tone_hints']) == {'affection','playful'}
    public = next(event['donation'] for event in events if event['type'] == 'donation')
    assert public['text'] == 'Dzięki ❤️ 😂 :D 🎁' and not any(key.startswith('_') for key in public)
    audio = next(event for event in events if event['type'] == 'donation_audio')
    assert audio['words'] == [] and audio['word_timing'] == 'approximate'


@pytest.mark.parametrize('cleanup_enabled', [False, True])
def test_skipping_all_emoji_delivers_visual_without_calling_tts(client, cleanup_enabled):
    settings(client, enabled=cleanup_enabled, emoji_mode='skip')
    queue = client.app.state.live_queue
    async def forbidden(*args):
        pytest.fail('Empty prepared text must not be synthesized')
    async def quick_sleep(seconds):
        await asyncio.sleep(0)
    queue.speak, queue.sleep = forbidden, quick_sleep
    client.put('/api/live/queue/settings', json={'paused': False, 'review_mode': 'off', 'cooldown_seconds': 0})
    first = donate(client, '😂❤️')
    item = client.portal.call(wait_for, client, first['id'], lambda item: item['status'] == 'delivered')
    assert item['text'] == '😂❤️' and item['spoken_text'] == ''
    assert item['audio_status'] == 'visual_only'


def test_legacy_donation_can_replace_prior_spoken_emoji_names_from_retained_text(client, monkeypatch):
    async def forbidden(*args, **kwargs):
        pytest.fail('Refreshing a retained reading must not run AI repair')
    monkeypatch.setattr(donation_analysis, 'infer_repair', forbidden)
    item = {'text': 'Dobrze 😂 ❤️ @', '_analysis_language':'pl',
            '_analysis_settings': {'enabled': True, 'emoji_mode':'speak', 'symbol_mode':'skip', 'repair_diacritics':True},
            '_donation_analysis': {'changes': [{'kind':'emoji','before':'😂','after':'śmiech'},
                                                {'kind':'emoji','before':'❤️','after':'serce'}]}}
    assert donation_flow.refresh_saved_reactions(client.app.state.store, item, 'Dobrze śmiech serce') == 'Dobrze [laughter]'
    assert item['text'] == 'Dobrze 😂 ❤️ @'


def test_emote_snapshot_survives_a_later_set_change(client):
    settings(client, seven_tv_mode='speak', seven_tv_pronunciations={'KEKW': 'śmiech'})
    store = client.app.state.store
    emote = {'id': 'a' * 24, 'name': 'KEKW', 'url': 'https://cdn.7tv.app/emote/' + 'a' * 24 + '/2x.webp',
             'static_url': 'https://cdn.7tv.app/emote/' + 'a' * 24 + '/2x_static.webp', 'animated': True}
    store.data[seven_tv.KEY] = {**seven_tv.empty_cache(), 'emotes': [emote]}
    first = donate(client, 'Dzięki KEKW!')
    item = prepared(client, first['id'])
    store.data[seven_tv.KEY] = seven_tv.empty_cache()
    assert item['emotes'] == [emote]
    assert item['spoken_text'] == 'Dzięki śmiech !' or item['spoken_text'] == 'Dzięki śmiech!'
    assert item['text'] == 'Dzięki KEKW!'


def test_cached_7tv_stays_visible_when_cleanup_is_off_and_speech_is_muted(client):
    settings(client, enabled=False, seven_tv_mode='skip')
    store = client.app.state.store
    identifier = 'b' * 24
    emote = {'id': identifier, 'name': 'ChannelCheers', 'url': f'https://cdn.7tv.app/emote/{identifier}/2x.webp',
             'static_url': f'https://cdn.7tv.app/emote/{identifier}/2x.webp', 'animated': False}
    store.data[seven_tv.KEY] = {**seven_tv.empty_cache(), 'emotes': [emote]}
    source = 'Dzięki ChannelCheers https://example.com/ChannelCheers @ChannelCheers'
    untouched = 'Dzięki https://example.com/ChannelCheers @ChannelCheers'
    receipt = donate(client, source)
    assert receipt['text'] == source and receipt['spoken_text'] == untouched
    assert receipt['emotes'] == [emote]
    preview = client.post('/api/donation-analysis/preview', json={'text': source}).json()
    assert preview['repaired_text'] == source and preview['spoken_text'] == untouched and preview['emotes'] == [emote]
    links = 'https://example.com/ChannelCheers @ChannelCheers'
    assert not donate(client, links).get('emotes')
    assert client.post('/api/donation-analysis/preview', json={'text': links}).json()['emotes'] == []


def test_leading_action_dispatch_stays_deterministic_and_uses_the_repaired_body(client, monkeypatch):
    async def repair(*args):
        return {'text': json.dumps({'text': 'Jak się masz?'}, ensure_ascii=False)}
    monkeypatch.setattr(donation_analysis, 'infer_repair', repair)
    settings(client, repair_diacritics=True, repair_spaces=True)
    client.put('/api/live/queue/settings', json={'paused': True, 'review_mode': 'manual'})
    store = client.app.state.store
    store.data['chat_settings'] = {**store.data.get('chat_settings', {}), 'enabled': True, 'language': 'pl'}
    first = donate(client, '[q] Jaksie masz?')
    original = first['_chat_trigger']['resolution']
    item = prepared(client, first['id'])
    resolution = item['_chat_trigger']['resolution']
    assert item['status'] == 'held'
    assert resolution['action'] == original['action']
    assert resolution['prompt'] == original['prompt']
    assert resolution['message'] == 'Jak się masz?'
    assert item['text'].startswith('[q] ')
    assert item['spoken_text'] == 'Jak się masz?'


def test_preparation_failure_holds_original_and_does_not_stop_later_donations(client, monkeypatch):
    from mymio_heart import donation_flow
    original, calls = donation_flow.prepare_alert, []
    async def interrupted(*args):
        calls.append(True)
        if len(calls) == 1:
            raise RuntimeError('An optional preparation component failed')
        return await original(*args)
    monkeypatch.setattr(donation_flow, 'prepare_alert', interrupted)
    settings(client, emoji_mode='speak')
    first = donate(client, 'First ❤️')
    failed = prepared(client, first['id'])
    assert failed['status'] == 'held' and failed['text'] == 'First ❤️'
    second = donate(client, 'Second ❤️')
    succeeded = prepared(client, second['id'])
    assert succeeded['status'] == 'queued' and succeeded['spoken_text'] == 'Second'

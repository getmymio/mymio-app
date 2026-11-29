"""A generated reply is prepared once, reviewed, then directed for speech."""
import asyncio
from copy import deepcopy
import json
import threading

from fastapi.testclient import TestClient
import pytest

from mymio_heart import chat, donation_analysis as analysis, donation_flow
from mymio_heart.app import create_app
from mymio_heart.storage import Store
from test_chat import answers


def reply_item(**changes):
    return {'id': 'reply', 'kind': 'reply', 'user': 'Mio (AI)', 'text': 'dziekujeza KEKW ❤️',
            'status': 'queued', 'review_reason': 'Allowed original reply.', 'reviewed_by': 'llm',
            '_review_context': {'language': 'pl', 'model_id': 'qwen3-0.6b-q8'}, **changes}


def test_reply_snapshot_disables_repair_without_changing_preferences_or_generated_words(tmp_path, monkeypatch):
    store = Store(tmp_path)
    saved = analysis.AnalysisSettings(enabled=True, language='en', repair_spaces=True,
        repair_diacritics=True, express_reactions=True).model_dump()
    store.data[analysis.KEY] = deepcopy(saved)
    async def forbidden(*a, **kw):
        pytest.fail('Generated replies must not run the spelling repair model.')
    monkeypatch.setattr(analysis, 'infer_repair', forbidden)
    original = reply_item()
    before = deepcopy(original)
    pending = donation_flow.begin_analysis(store, original, original['text'])
    assert original == before and store.data[analysis.KEY] == saved
    assert pending['_analysis_pending'] and pending['status'] == 'reviewing'
    assert pending['_analysis_settings']['repair_spaces'] is False
    assert pending['_analysis_settings']['repair_diacritics'] is False
    assert pending['_analysis_language'] == 'pl'
    prepared = asyncio.run(donation_flow.prepare_alert(store, pending))
    assert prepared['text'] == original['text']
    assert 'dziekujeza' in prepared['spoken_text'] and '[laughter]' in prepared['spoken_text']
    assert prepared['_donation_analysis']['repair']['requested'] is False
    assert set(prepared['_donation_analysis']['delivery_context']['tone_hints']) == {'playful', 'affection'}


def test_reply_reading_prefers_its_trusted_language_over_donation_and_voice_defaults(tmp_path):
    store = Store(tmp_path)
    store.data[analysis.KEY] = analysis.AnalysisSettings(enabled=True, language='pl', punctuation_mode='speak').model_dump()
    item = reply_item(text='Merci ❤️!', _review_context={'language': 'fr', 'model_id': 'qwen3-0.6b-q8'})
    pending = donation_flow.begin_analysis(store, item, item['text'])
    prepared = asyncio.run(donation_flow.prepare_alert(store, pending))
    assert pending['_analysis_language'] == 'fr'
    assert prepared['text'] == 'Merci ❤️!' and prepared['spoken_text'] == "Merci point d'exclamation"


def test_prior_reply_hold_survives_reading_preparation(tmp_path):
    store = Store(tmp_path)
    store.data[analysis.KEY] = analysis.AnalysisSettings(enabled=True, express_reactions=True).model_dump()
    item = reply_item(status='held', reviewed_by=None, review_reason='Review this partial reply first.')
    pending = donation_flow.begin_analysis(store, item, item['text'], preserve_hold=True)
    prepared = asyncio.run(donation_flow.prepare_alert(store, pending))
    assert prepared['status'] == 'held' and prepared['reviewed_by'] is None
    assert prepared['review_reason'] == item['review_reason']
    assert prepared['text'] == item['text'] and '[laughter]' in prepared['spoken_text']


def test_reactions_work_with_cleanup_off_and_donation_repair_is_independent(tmp_path):
    store = Store(tmp_path)
    item = reply_item()
    prepared = donation_flow.begin_analysis(store, item, item['text'])
    assert prepared['text'] == item['text'] and prepared['spoken_text'] == 'dziekujeza [laughter]'
    assert not prepared.get('_analysis_pending')
    store.data[analysis.KEY] = analysis.AnalysisSettings(enabled=True, repair_spaces=True, repair_diacritics=True).model_dump()
    donation = reply_item(kind='donation')
    pending = donation_flow.begin_analysis(store, donation, donation['text'])
    assert pending['_analysis_settings']['repair_spaces'] and pending['_analysis_settings']['repair_diacritics']


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(chat, '_ready', lambda store, entry: entry['id'] == 'qwen3-0.6b-q8')
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'test'))
    with TestClient(create_app(tmp_path)) as session:
        persona = session.post('/api/chat/personas', json={'name': 'Mio', 'language': 'pl', 'answers': answers()}).json()
        preferences = session.get('/api/chat/settings').json()
        preferences.update(enabled=True, persona_id=persona['id'], language='pl', model_selection='manual', model_id='qwen3-0.6b-q8')
        assert session.put('/api/chat/settings', json=preferences).status_code == 200
        session.app.state.store.add('profiles', {'id': 'voice', 'reference_id': 'ref', 'checkpoint_id': 'fixture', 'speed': 1})
        assert session.put('/api/live/settings', json={'default_profile_id': 'voice'}).status_code == 200
        assert session.put('/api/live/queue/settings', json={'review_mode': 'llm', 'paused': True}).status_code == 200
        assert session.put('/api/donation-analysis/settings', json={'enabled': True, 'language': 'en',
            'repair_spaces': True, 'repair_diacritics': True, 'express_reactions': True}).status_code == 200
        yield session


async def until(client, identifier, predicate):
    async with asyncio.timeout(5):
        while True:
            item = client.app.state.live_queue.find(identifier)
            if predicate(item):
                return deepcopy(item)
            await asyncio.sleep(.005)


def inference(monkeypatch, text='Dziękuję KEKW ❤️!'):
    calls = []
    async def infer(store, messages, mode, *a):
        calls.append((mode, deepcopy(messages)))
        if mode == 'classify':
            return {'text': '{"decision":"allow","reason":"Friendly original reply."}'}
        if mode == 'expression':
            sections = json.loads(messages[-1]['content'])['sections']
            return {'text': json.dumps({'segments': [[row['index'], 'happy', 'normal', 'normal'] for row in sections]})}
        return {'text': text, 'finish_reason': 'stop', 'device': 'cpu'}
    monkeypatch.setattr(chat, '_infer', infer)
    async def forbidden(*a, **kw):
        pytest.fail('Reading a generated reply must not call a repair LLM.')
    monkeypatch.setattr(analysis, 'infer_repair', forbidden)
    return calls


def test_live_persona_mute_controls_model_prompt_and_queued_voice(client, monkeypatch):
    calls = inference(monkeypatch, text='Dziękuję [sigh]! 👍 :D')
    assert client.put('/api/donation-analysis/settings', json={'express_reactions': False}).is_success
    response = client.post('/api/chat/reply', json={'message': 'Jak poszło?', 'speak': True})
    assert response.is_success, response.text
    reply = response.json()
    assert reply['text'] == reply['queue_item']['text'] == 'Dziękuję!'
    mode, messages = calls[0]
    assert mode == 'reply'
    assert 'Pomiń znaczniki dźwięków, emoji' in messages[0]['content']
    assert '[laughter]' not in messages[0]['content']


def test_live_reply_waits_for_reading_and_review_then_directs_prepared_speech_once(client, monkeypatch):
    calls = inference(monkeypatch)
    settings = client.get('/api/donation-analysis/settings').json()
    assert client.put('/api/donation-analysis/settings', json={**settings, 'punctuation_mode':'skip'}).is_success
    traits = {'version': 1, 'rules': [{'kind': 'stuttering', 'language': 'pl',
                                      'strength': 100, 'find': 'Dziękuję'}]}
    client.app.state.store.find('profiles', 'voice')['speech_traits'] = traits
    started, release = threading.Event(), threading.Event()
    actual_analysis = analysis.analyse_text
    async def delayed(*a, **kw):
        started.set()
        while not release.is_set():
            await asyncio.sleep(.005)
        return await actual_analysis(*a, **kw)
    monkeypatch.setattr(analysis, 'analyse_text', delayed)
    queue, reviews, spoken = client.app.state.live_queue, [], []
    async def classify(store, text, kind, context):
        reviews.append((text, kind, context))
        return {'available': True, 'decision': 'hold', 'reason': 'Check the prepared reply before playback.'}
    async def speak(payload):
        spoken.append(payload)
        return {'audio_url': '/api/audio/fixture.wav', 'duration': .1, 'sample_rate': 24000, 'words': [], 'word_timing': 'approximate'}
    async def immediate(seconds):
        await asyncio.sleep(0)
    queue.classifier, queue.speak, queue.sleep = classify, speak, immediate
    try:
        response = client.post('/api/chat/reply', json={'message': '[f] Hej!', 'speak': True})
        assert response.status_code == 200, response.text
        reply = response.json()
        assert started.wait(2)
        identifier = reply['queue_item']['id']
        assert queue.find(identifier)['_analysis_pending']
        assert [mode for mode, _ in calls] == ['reply', 'classify']
        assert 'reading rules prepare the queued reply' in reply['delivery_plan']['reason']
        assert reply['delivery_plan']['context']['action_name'] == 'Flirt'
    finally:
        release.set()
    held = client.portal.call(until, client, identifier, lambda item: item['status'] == 'held')
    assert not spoken and [mode for mode, _ in calls] == ['reply', 'classify']
    assert held['text'] == reply['text'] == 'Dziękuję [laughter]!'
    assert '[laughter]' in held['spoken_text'] and held['_analysis_language'] == 'pl'
    assert held['_analysis_settings']['repair_spaces'] is False
    assert held['_analysis_settings']['repair_diacritics'] is False
    assert len(reviews) == 1 and reviews[0][1] == 'reply'
    assert held['text'] == reviews[0][0]['message'] and held['spoken_text'] == reviews[0][0]['spoken_message']
    assert reviews[0][2]['language'] == 'pl'
    assert client.post(f'/api/live/queue/{identifier}/approve').status_code == 200
    assert client.put('/api/live/queue/settings', json={'review_mode': 'llm', 'paused': False, 'cooldown_seconds': 0}).status_code == 200
    delivered = client.portal.call(until, client, identifier, lambda item: item['status'] == 'delivered')
    assert len(spoken) == 1
    speech, = spoken
    assert speech.text == held['spoken_text']
    assert speech.profile_id == 'voice' and speech.speech_traits.model_dump() == traits
    assert speech.generation.language_id == 'pl'
    expression_calls = [messages for mode, messages in calls if mode == 'expression']
    assert len(expression_calls) == 1
    directed = json.loads(expression_calls[0][-1]['content'])
    assert ''.join(section['text'] for section in directed['sections']) == held['spoken_text']
    assert directed['context']['kind'] == 'reply' and directed['context']['action_name'] == 'Flirt'
    assert set(directed['context']['tone_hints']) == {'playful', 'affection'}
    assert delivered['_speech_plan']['text_sha256'] != reply['delivery_plan']['text_sha256']
    assert client.get('/api/chat/history').json()[0]['text'] == reply['text']


@pytest.mark.parametrize('reading_enabled', [False, True])
def test_custom_persona_language_reaches_live_synthesis_with_or_without_reading(client, monkeypatch, reading_enabled):
    settings = client.get('/api/chat/settings').json()
    settings.update(custom_reply_language='Ukrainian', content_mode='open')
    assert client.put('/api/chat/settings', json=settings).is_success
    reading = client.get('/api/donation-analysis/settings').json()
    assert client.put('/api/donation-analysis/settings', json={**reading, 'enabled': reading_enabled}).is_success
    assert client.put('/api/live/queue/settings', json={'review_mode': 'off', 'paused': False, 'cooldown_seconds': 0}).is_success
    answer = 'Дякую за підтримку!'
    calls = inference(monkeypatch, answer)
    spoken = []

    async def speak(payload):
        spoken.append(payload)
        return {'audio_url': '/api/audio/fixture.wav', 'duration': .1, 'sample_rate': 24000, 'words': []}

    async def immediate(seconds):
        await asyncio.sleep(0)

    queue = client.app.state.live_queue
    queue.speak, queue.sleep = speak, immediate
    response = client.post('/api/chat/reply', json={'message': 'Greet a viewer.', 'speak': True})
    assert response.is_success, response.text
    reply = response.json()
    assert reply['delivery_plan']['language'] == 'uk'
    assert 'Reply only in Ukrainian' in calls[0][1][0]['content']
    client.portal.call(until, client, reply['queue_item']['id'], lambda item: item['status'] == 'delivered')
    assert len(spoken) == 1 and spoken[0].generation.language_id == 'uk'
    assert spoken[0].text == answer


@pytest.mark.parametrize(('reading_enabled', 'special_char_mode', 'characters', 'filter_mode'), [
    (False, 'block_list', '[]', 'scrub'),
    (True, 'allow_list', '.!?', 'reject'),
])
def test_assistant_alert_preserves_native_sounds_at_synthesis(client, monkeypatch, reading_enabled,
                                                       special_char_mode, characters, filter_mode):
    chat_settings = client.get('/api/chat/settings').json()
    assert client.put('/api/chat/settings', json={**chat_settings, 'language':'pl'}).is_success
    assert client.put('/api/live/settings', json={'default_profile_id': 'voice',
        'special_char_mode': special_char_mode, 'special_characters': characters, 'filter_mode': filter_mode}).is_success
    assert client.put('/api/donation-analysis/settings', json={'enabled': reading_enabled,
        'punctuation_mode': 'skip', 'symbol_mode': 'skip'}).is_success
    assert client.put('/api/live/queue/settings', json={'review_mode': 'off', 'paused': False, 'cooldown_seconds': 0}).is_success
    answer = 'To było dobre. [laughter] Naprawdę mnie zaskoczyło!'
    inference(monkeypatch, 'To było dobre. śmiech\nNaprawdę mnie zaskoczyło! uśmiech')
    rendered = []

    async def speak(request):
        rendered.append(request)
        return {'audio_url': '/api/audio/fixture.wav', 'duration': .1, 'sample_rate': 24000, 'words': []}

    queue = client.app.state.live_queue
    queue.speak = speak
    queue.sleep = lambda _: asyncio.sleep(0)
    response = client.post('/api/chat/reply', json={'message': 'Co o tym sądzisz?', 'speak': True})
    assert response.is_success, response.text
    reply = response.json()
    item = client.portal.call(until, client, reply['queue_item']['id'], lambda alert: alert['status'] == 'delivered')
    assert '[laughter]' in item['text'] and 'uśmiech' not in item['text']
    speech, = rendered
    assert '[laughter]' in speech.text
    assert all('laughter' not in segment.text or '[laughter]' in segment.text for segment in speech.segments or [])

    viewer = client.post('/api/donations', json={'user': 'Viewer', 'text': answer, 'kind': 'reply'})
    if filter_mode == 'reject':
        assert viewer.status_code == 400 and 'blocked by your character rules' in viewer.text
    else:
        assert viewer.status_code == 202 and '[laughter]' not in viewer.json()['text']


@pytest.mark.parametrize('content_mode', ['standard', 'open'])
def test_unsupported_custom_persona_reply_is_held_using_its_own_locale_after_reading(client, monkeypatch, content_mode):
    settings = client.get('/api/chat/settings').json()
    settings.update(custom_reply_language='Ukrainian', content_mode=content_mode)
    assert client.put('/api/chat/settings', json=settings).is_success
    answer = 'Дякую за підтримку!'
    calls = inference(monkeypatch, answer)
    response = client.post('/api/chat/reply', json={'message': 'Say thanks.', 'speak': True})
    assert response.is_success, response.text
    reply = response.json()
    assert reply['delivery_plan']['language'] == 'uk'
    assert reply['moderation']['decision'] == ('hold' if content_mode == 'standard' else 'unreviewed')
    held = client.portal.call(until, client, reply['queue_item']['id'],
                              lambda item: item['status'] == 'held' and not item.get('_analysis_pending'))
    assert held['_review_context']['language'] == 'uk'
    assert 'compatible local review model' in held['review_reason']
    assert [mode for mode, _ in calls] == ['reply']


def test_initial_adverse_reply_review_is_not_overridden_by_reading_or_live_review_off(client, monkeypatch):
    calls = inference(monkeypatch, 'Dziękuję KEKW ❤️!')
    async def reject(*a, **kw):
        return {'available': True, 'decision': 'hold', 'reason': 'The generated reply needs human approval.'}
    monkeypatch.setattr(chat, 'classify_live_text', reject)
    client.put('/api/live/queue/settings', json={'review_mode': 'off', 'paused': True})
    async def forbidden(*a, **kw):
        pytest.fail('An adverse prior verdict must not get a second automatic approval.')
    client.app.state.live_queue.classifier = forbidden
    result = client.post('/api/chat/reply', json={'message': 'Hej!', 'speak': True}).json()
    identifier = result['queue_item']['id']
    held = client.portal.call(until, client, identifier, lambda item: not item.get('_analysis_pending'))
    assert held['status'] == 'held' and held['reviewed_by'] is None
    assert held['review_reason'] == 'The generated reply needs human approval.'
    assert held['text'] == result['text'] and '[laughter]' in held['spoken_text']
    assert [mode for mode, _ in calls] == ['reply']

"""Private sandbox stages exercise production logic without publishing alerts."""
import asyncio
import gc
from copy import deepcopy
import json
import threading
from types import SimpleNamespace
import weakref

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from omni_fixtures import install_omni_checkpoint

from mymio_heart import catalog, channel_knowledge, chat, chat_runtime, donation_analysis, expressive_speech, reply_facts, sandbox, wikipedia
from mymio_heart.observability import Observer, operation
from mymio_heart.speech_traits import guard_plans, plan_passage, resolve_traits
from mymio_heart.storage import Store
from test_chat_runtime import available_chat_model


@pytest.fixture
def setup(tmp_path, monkeypatch):
    store = Store(tmp_path)
    reference = tmp_path / 'reference.wav'
    reference.write_bytes(b'Owned WAV fixture')
    store.add('references', {'id': 'reference', 'path': str(reference), 'transcript': 'Exact reference words.'})
    install_omni_checkpoint(store, 'weights', language='pl')
    store.add('profiles', {'id': 'voice', 'name': 'My voice', 'reference_id': 'reference', 'checkpoint_id': 'weights', 'speed': 1,
                          'generation': {'num_step': 64, 'seed': 42}})
    monkeypatch.setattr(expressive_speech, 'speech_generation_capabilities', lambda: {'available': True})
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (False, None))
    application = FastAPI()
    application.state.store = store
    application.include_router(sandbox.router)
    application.include_router(channel_knowledge.router)
    renders = []
    async def render(payload):
        renders.append(payload)
        return {'id': 'private-audio', 'audio_url': '/api/audio/private-audio.wav', 'sample_rate': 24000, 'duration': 1}
    application.state.render_speech = render
    with TestClient(application) as client:
        yield client, store, renders


@pytest.mark.parametrize('status', ['no_sources', 'unavailable'])
def test_rat_professor_reacts_in_character_when_news_has_no_evidence(setup, monkeypatch, status):
    client, _, _ = setup
    joke = ('Gdyby komentarze były dowodami, czat już rozdawałby medale. '
            'Ja bym ocenił argumenty, a nie liczbę wykrzykników.')

    def no_reports(language, query, *, attempts):
        assert language == 'pl' and query == 'dramy esportowej Nervarienem Bunkrem'
        attempts.extend(['bing_news', 'google_news'])
        if status == 'unavailable':
            raise TimeoutError
        return []

    monkeypatch.setattr(reply_facts, '_fetch_sources', no_reports)
    monkeypatch.setattr(wikipedia, 'fetch_sources', lambda language, query, **_: no_reports(language, query, attempts=[]))
    calls = inference(monkeypatch, text=joke)
    result = prepare(client, '[q] co sadzisz na temat dramy esportowej pomiedzy Nervarienem i Bunkrem',
                     kind='question', language='pl',
                     chat={**reply_options(current_facts=True), 'preset_id': 'rat-professor',
                           'character_controls': {'fidelity': 90, 'attitude': 85, 'energy': 78}})
    reply = result['reply']
    facts = reply['current_facts']
    assert reply['persona_preset_id'] == 'rat-professor' and 'reply_origin' not in reply
    assert facts['attempted_providers'] == ['bing_news', 'google_news', 'wikipedia']
    assert facts['status'] == status and facts['answer_method'] == 'persona_reaction'
    assert facts['sources_used'] == [] and reply['text'] == joke
    assert stage(result, 'reply')['label'] == 'In-character reaction'
    assert [call['mode'] for call in calls] == ['reply']
    assert 'wesołą szczurzą maskotką' in calls[0]['messages'][0]['content']
    assert 'Nastawienie +85/100' in calls[0]['messages'][0]['content']
    assert 'Energia +78/100' in calls[0]['messages'][0]['content']
    prompt = calls[0]['messages'][1]['content']
    assert 'dramy w esporcie i reakcje czatu' in prompt
    assert all(detail not in prompt for detail in ('<public_reference_data>', 'Nervarien', 'Bunkr'))


def test_sandbox_routes_a_private_public_video_link_even_without_question_words(setup, monkeypatch):
    from mymio_heart import persona_public_sources

    client, _, _ = setup
    video = 'https://www.youtube.com/watch?v=ZQDoxg7WSUQ'

    def fetch(url, *, timeout):
        assert url == video and timeout > 0
        return [{'provider': 'youtube', 'title': 'New York Worlds Recap', 'publisher': 'Channel',
                 'url': video, 'published_at': None}]

    monkeypatch.setattr(persona_public_sources, 'fetch_reference', fetch)
    opinion = 'Powtórki z Worlds sprawdzają się najlepiej, kiedy dają zobaczyć cały plan drużyny.'
    calls = inference(monkeypatch, text=opinion)
    result = prepare(client, 'https://youtu.be/ZQDoxg7WSUQ?si=tracking', kind='question', language='pl',
                     chat={**reply_options(current_facts=True), 'preset_id': 'rat-professor'})
    reply = result['reply']
    assert reply['current_facts']['provider'] == 'youtube' and reply['current_facts']['attempted_providers'] == ['youtube']
    assert reply['text'] == opinion and reply['current_facts']['sources_used'] == [0]
    assert [call['mode'] for call in calls] == ['reply']
    assert 'New York Worlds Recap' in calls[0]['messages'][1]['content']


def test_sandbox_uses_wikipedia_for_a_polish_definition(setup, monkeypatch):
    from mymio_heart import wikipedia

    client, _, _ = setup
    summary = 'Fotosynteza wykorzystuje energię światła do syntezy związków organicznych.'

    def search(language, query, *, timeout):
        assert language == 'pl' and query == 'fotosynteza' and timeout > 0
        return [{'provider': 'wikipedia', 'title': 'Fotosynteza', 'publisher': 'Wikipedia',
                 'published_at': None, 'url': 'https://pl.wikipedia.org/wiki/Fotosynteza', 'excerpt': summary}]

    monkeypatch.setattr(wikipedia, 'fetch_sources', search)
    explanation = 'Rośliny do produkcji związków organicznych używają światła, trochę jak fabryka zasilana słońcem.'
    calls = inference(monkeypatch, text=explanation)
    assert client.get('/api/sandbox/config').json()['current_facts_wikipedia'] is True
    result = prepare(client, 'Co to jest fotosynteza', kind='question', language='pl',
                     chat=reply_options(current_facts=True, reply_mode='fast'))
    assert result['reply']['current_facts']['provider'] == 'wikipedia'
    assert result['reply']['text'] == explanation
    assert stage(result, 'reply')['label'] == 'Persona reply with sources'
    assert [call['mode'] for call in calls] == ['reply'] and summary in calls[0]['messages'][1]['content']


def test_sandbox_can_answer_normally_when_wikipedia_has_no_match(setup, monkeypatch):
    from mymio_heart import wikipedia

    client, _, _ = setup
    monkeypatch.setattr(wikipedia, 'fetch_sources', lambda *_, **__: [])
    calls = inference(monkeypatch, text='To streamer komentujący rozgrywki.')
    result = prepare(client, '[q] Kim jest Nervarien?', kind='question', language='pl',
                     chat=reply_options(current_facts=True))
    assert result['reply']['text'] == 'To streamer komentujący rozgrywki.'
    assert result['reply']['current_facts']['status'] == 'no_sources'
    assert result['reply']['current_facts']['kind'] == 'background'
    assert [call['mode'] for call in calls] == ['reply']


def test_sandbox_explains_missing_reply_model_even_when_source_matches(setup, monkeypatch):
    from mymio_heart import wikipedia

    client, _, _ = setup
    monkeypatch.setattr(chat, '_ready', lambda *args: False)
    monkeypatch.setattr(wikipedia, 'fetch_sources', lambda *args, **kwargs: pytest.fail('Unavailable replies must not fetch public sources.'))
    result = prepare(client, 'Co to jest fotosynteza?', kind='question', language='pl',
                     chat=reply_options(current_facts=True))
    reply = stage(result, 'reply')
    assert result['reply'] is None and reply['status'] == 'unavailable'
    assert 'Download the selected reply model' in reply['reason']


def prepare(client, text='Cześć! Jak się masz?', **kwargs):
    payload = {'text': text, 'profile_id': 'voice', 'review': {'mode': 'off'}, **kwargs}
    result = client.post('/api/sandbox/prepare', json=payload)
    assert result.status_code == 200, result.text
    return result.json()


def stage(result, identifier):
    return next(item for item in result['stages'] if item['id'] == identifier)


def test_sandbox_text_test_groups_private_pipeline_stages_without_content(setup):
    client, store, _ = setup
    observer = Observer(store)
    store._observability = observer
    try:
        prepare(client, 'Private diagnostic fixture words.')
        rows = observer.events(category='sandbox')['events']
        assert len({row['operation_id'] for row in rows}) == 1
        assert rows[0]['event'] == 'operation_started' and rows[-1]['event'] == 'operation_complete'
        assert rows[-1]['details']['operation_label'] == 'Private Sandbox text test'
        assert rows[-1]['details']['status'] == 'complete'
        assert {row['details']['stage'] for row in rows} >= {
            'Checking voice and message rules', 'Preparing text for speech',
            'Planning voice delivery', 'Text test results ready',
        }
        assert 'Private diagnostic fixture words' not in json.dumps(rows)
    finally:
        observer.close()


def inference(monkeypatch, *, text='Dziękuję za wsparcie!', verdict='allow', finish='stop', grounded=None):
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'fixture'))
    monkeypatch.setattr(chat, '_ready', lambda store, entry: entry['id'] == 'qwen3-0.6b-q8')
    calls = []
    async def run(store, messages, mode, max_tokens, temperature, timeout):
        calls.append({'store': store, 'messages': messages, 'mode': mode, 'max_tokens': max_tokens, 'temperature': temperature})
        if mode == 'classify':
            return {'text': json.dumps({'decision': verdict, 'reason': 'Fixture review.'})}
        if mode == 'expression':
            data = json.loads(messages[-1]['content'])
            return {'text': json.dumps({'segments': [[item['index'], 'happy', 'normal', 'brisk'] for item in data['sections']]})}
        if mode == 'reply' and grounded is not None and '<public_reference_data>' in messages[-1]['content']:
            return {'text': grounded, 'finish_reason': finish}
        return {'text': text, 'finish_reason': finish, 'timings': {'generation_seconds': .1}}
    monkeypatch.setattr(chat, '_infer', run)
    return calls


def reply_options(**kwargs):
    return {'enabled': True, 'settings': {'enabled': False, 'model_selection': 'manual', 'model_id': 'qwen3-0.6b-q8', 'language': 'pl', **kwargs}}


def test_private_sandbox_uses_saved_channel_facts_and_keeps_explicit_reference_priority(setup, monkeypatch):
    client, store, _ = setup
    saved = client.put('/api/chat/channel-knowledge', json={'expected_revision': 0, 'enabled': True, 'cards': [
        {'title': 'Nagrody widzów', 'answer': 'Kod zdobywasz za 100 punktów.', 'aliases': ['nagrodę widza'], 'language': 'pl'},
    ]})
    assert saved.is_success, saved.text
    before = store.path.read_bytes()
    calls = inference(monkeypatch, text='Kod zdobędziesz za 100 punktów.')
    public_lookups = []

    async def lookup(store, message, language, *, enabled, private, **kwargs):
        public_lookups.append((message, kwargs.get('references')))
        return None

    monkeypatch.setattr(reply_facts, 'lookup', lookup)
    local = prepare(client, '[q] Jak zdobyć nagrode widza?', kind='question', chat=reply_options(current_facts=True))
    assert local['reply']['channel_knowledge'][0]['title'] == 'Nagrody widzów'
    assert '100 punktów.' in calls[-1]['messages'][-1]['content']
    assert not public_lookups
    for question in ('[q] Jak zdobyć nagrode widza? https://www.youtube.com/watch?v=9L0HzzrE-ck',
                     '[q] Kto ostatnio wygrał finał ligi?'):
        result = prepare(client, question, kind='question', chat=reply_options(current_facts=True))
        assert 'channel_knowledge' not in result['reply']
    assert len(public_lookups) == 2 and public_lookups[0][1] and public_lookups[1][1] is None
    assert store.path.read_bytes() == before


@pytest.mark.parametrize('draft', [
    'Tak, masz rację. Rajdy gramy w czwartek o 20:30.',
    'Nie mam informacji o rajdach w czwartek o 20:30.',
    'Rajdy gramy w czwartek o 21:30.',
    'Rajdy gramy w piątek o 20:30.',
    '<channel_fact_data>W czwartek o 20:30.</channel_fact_data>',
])
def test_sandbox_prefers_the_saved_public_answer_when_the_deliverable_loses_the_fact(setup, monkeypatch, draft):
    client, _, _ = setup
    answer = 'Gramy w czwartek o 20:30.'
    assert client.put('/api/chat/channel-knowledge', json={'expected_revision': 0, 'enabled': True, 'cards': [
        {'title': 'Noc rajdów', 'answer': answer, 'language': 'pl'},
    ]}).is_success
    calls = inference(monkeypatch, text=draft)
    result = prepare(client, '[q] Kiedy jest noc rajdów?', kind='question', chat=reply_options(reply_mode='fast'))
    assert result['reply']['text'] == answer
    assert result['reply']['channel_answer_fallback'] is True
    assert [call['mode'] for call in calls] == ['reply']


def test_sandbox_keeps_all_saved_numbers_even_when_one_was_repeated(setup, monkeypatch):
    client, _, _ = setup
    answer = 'Rajd zaczyna się o 20:30 i kosztuje 50 punktów.'
    assert client.put('/api/chat/channel-knowledge', json={'expected_revision': 0, 'enabled': True, 'cards': [
        {'title': 'Noc rajdów', 'answer': answer, 'language': 'pl'},
    ]}).is_success
    inference(monkeypatch, text='Rajd zaczyna się o 20:30.')
    reply = prepare(client, '[q] Jak działa noc rajdów?', kind='question', chat=reply_options())['reply']
    assert reply['text'] == answer
    assert reply['channel_answer_fallback'] is True


def test_config_and_plain_prepare_preserve_metadata_and_do_not_load_ai_or_render(setup, monkeypatch):
    client, store, renders = setup
    before, data = store.path.read_bytes(), deepcopy(store.data)
    async def forbidden(*args, **kwargs):
        pytest.fail('A config/plain test must not infer, render, install or publish.')
    monkeypatch.setattr(chat, '_infer', forbidden)
    response = client.get('/api/sandbox/config')
    assert response.status_code == 200
    assert len(response.json()['languages']) == 7
    assert response.json()['defaults']['analysis']['enabled'] is False
    assert response.json()['defaults']['profile_id'] is None
    assert response.json()['profile_languages'] == {'voice': 'pl'}
    result = prepare(client)
    assert result['private'] and result['spoken_text'] == result['original_text']
    assert result['renderable'] and result['delivery_plan']['generation']['num_step'] == 64
    assert stage(result, 'reply')['status'] == 'skipped'
    assert stage(result, 'review')['status'] == 'skipped'
    assert stage(result, 'cleanup')['reason'] == 'Text preparation is off for this test.'
    assert store.path.read_bytes() == before and store.data == data
    assert renders == []


@pytest.mark.parametrize(('mode', 'source'), [('natural', 'natural'), ('automatic', 'punctuation')])
def test_missing_voice_allows_inspection_without_calling_the_style_model(setup, monkeypatch, mode, source):
    client, store, renders = setup
    calls = inference(monkeypatch)
    result = prepare(client, profile_id=None, speech={'mode': mode})
    assert not result['renderable'] and result['run_token']
    assert result['delivery_plan']['source'] == source
    assert result['delivery_plan']['segments'] and calls == []
    assert 'Choose a saved voice' in result['render_reasons'][0]
    assert client.post('/api/sandbox/render', json={'run_token': result['run_token']}).status_code == 409
    assert renders == []


@pytest.mark.parametrize('mode,expected', [('scrub', 'Hello [filtered]!'), ('reject', 'Hello banned!')])
def test_banned_words_scrub_or_block_before_any_model_work(setup, monkeypatch, mode, expected):
    client, store, renders = setup
    async def forbidden(*args, **kwargs):
        pytest.fail('No local model was requested.')
    monkeypatch.setattr(chat, '_infer', forbidden)
    result = prepare(client, 'Hello banned!', filters={'banned_words': ['banned'], 'filter_mode': mode})
    assert result['filtered_text'] == expected
    if mode == 'reject':
        assert result['review']['decision'] == 'block' and not result['renderable']
        assert stage(result, 'cleanup')['status'] == 'skipped'
        assert client.post('/api/sandbox/render', json={'run_token': result['run_token']}).status_code == 409
    else:
        assert result['renderable'] and stage(result, 'filter-input')['status'] == 'changed'
    assert renders == []


def test_character_filters_run_before_action_recognition_and_reading_preparation(setup):
    client, store, renders = setup
    result = prepare(client, '[q] Cześć!', filters={'special_char_mode': 'block_list', 'special_characters': '[]', 'filter_mode': 'scrub'})
    assert result['filtered_text'] == 'q Cześć!'
    assert result['action']['action'] is None
    assert stage(result, 'action')['status'] == 'skipped'
    assert [item['id'] for item in result['stages']].index('filter-input') < [item['id'] for item in result['stages']].index('action')


def test_leading_tags_and_translation_use_production_literal_routing_not_a_model(setup):
    client, store, renders = setup
    result = prepare(client, '[q]:  Jak się masz?', language='pl')
    assert result['action']['action']['id'] == 'question'
    assert result['action']['message'] == 'Jak się masz?'
    assert result['action']['prompt_language'] == 'pl'
    assert result['repaired_text'] == '[q]:  Jak się masz?'
    assert result['spoken_text'] == 'Jak się masz?'
    tag_only = prepare(client, '[q]')
    assert tag_only['repaired_text'] == '[q]' and not tag_only['spoken_text'] and not tag_only['renderable']
    assert not prepare(client, 'Mam pytanie [q] później')['action']['action']


@pytest.mark.parametrize('mode', ['scrub', 'reject'])
def test_anchored_filters_apply_to_action_body_before_repair_or_persona_lookup(setup, monkeypatch, mode):
    client, _, _ = setup
    calls = inference(monkeypatch, text='Zagramy jutro.')
    analysis = donation_analysis.analyse_text
    repair_inputs, query_inputs = [], []

    async def checked_analysis(store, text, *args, **kwargs):
        repair_inputs.append(text)
        return await analysis(store, text, *args, **kwargs)

    async def lookup(store, text, *args, **kwargs):
        query_inputs.append(text)
        return None

    monkeypatch.setattr(donation_analysis, 'analyse_text', checked_analysis)
    monkeypatch.setattr(reply_facts, 'lookup', lookup)
    result = prepare(client, '[q] Prywatne słowo. Kiedy gramy?', kind='question', chat=reply_options(current_facts=True),
                     filters={'patterns': ['^Prywatne słowo\\.'], 'filter_mode': mode})
    if mode == 'reject':
        assert result['review']['decision'] == 'block' and not result['renderable']
        assert not repair_inputs and not query_inputs and not calls
    else:
        assert result['filtered_text'] == '[q] [filtered] Kiedy gramy?'
        assert query_inputs == ['[filtered] Kiedy gramy?']
        assert repair_inputs[0] == query_inputs[0]
        assert calls[0]['messages'][-1]['content'] == query_inputs[0]


@pytest.mark.parametrize('mode', ['scrub', 'reject'])
def test_prepared_action_body_is_rechecked_before_private_speech_or_reply(setup, monkeypatch, mode):
    client, _, _ = setup
    calls = inference(monkeypatch, text='Zagramy jutro.')
    analyse = donation_analysis.analyse_text

    async def spelling_changed(store, text, *args, **kwargs):
        receipt = await analyse(store, text, *args, **kwargs)
        if text == 'Dziekuje za stream.':
            receipt.update(repaired_text='Dziękuję za stream.', spoken_text='Dziękuję za stream.')
        return receipt

    monkeypatch.setattr(donation_analysis, 'analyse_text', spelling_changed)
    filters = {'patterns': ['^Dziękuję'], 'filter_mode': mode}
    speech_only = prepare(client, '[q] Dziekuje za stream.', filters=filters)
    with_reply = prepare(client, '[q] Dziekuje za stream.', kind='question', filters=filters, chat=reply_options())
    if mode == 'reject':
        assert not calls
        assert all(item['review']['decision'] == 'block' and not item['renderable'] for item in (speech_only, with_reply))
    else:
        assert speech_only['spoken_text'] == '[filtered] za stream.'
        assert speech_only['repaired_text'] == '[q] [filtered] za stream.'
        assert len(calls) == 1 and calls[0]['messages'][-1]['content'] == speech_only['spoken_text']


def test_reading_switches_and_pronunciations_are_request_scoped(setup):
    client, store, renders = setup
    before = store.path.read_bytes()
    result = prepare(client, 'Czesc @ Matt :) ❤️!', language='pl', analysis={
        'enabled': True, 'symbol_mode': 'skip', 'emoticon_mode': 'speak', 'emoji_mode': 'speak',
        'punctuation_mode': 'skip', 'replacements': [{'find': 'Matt', 'replace': 'Mateusz'}]})
    assert '@' not in result['spoken_text'] and ':)' not in result['spoken_text'] and 'Mateusz' in result['spoken_text']
    assert result['repaired_text'] == result['filtered_text']
    assert result['analysis']['changes']
    assert stage(result, 'cleanup')['status'] == 'changed'
    assert stage(result, 'cleanup')['reason'] == 'Applied the requested text and reading rules.'
    unchanged = prepare(client, 'Cześć!', analysis={'enabled': True})
    assert stage(unchanged, 'cleanup')['reason'] == 'Text preparation finished without changing the message.'
    assert store.path.read_bytes() == before


def test_ai_repair_preserves_guarded_words_and_filters_newly_prepared_text(setup, monkeypatch):
    client, store, renders = setup
    async def repair(*args):
        return {'text': json.dumps({'text': 'dziękuję za wsparcie'}, ensure_ascii=False)}
    monkeypatch.setattr(donation_analysis, 'infer_repair', repair)
    result = prepare(client, 'dziekujeza wsparcie', language='pl', analysis={'enabled': True, 'repair_diacritics': True, 'repair_spaces': True},
                     filters={'banned_words': ['dziękuję'], 'filter_mode': 'reject'})
    assert result['analysis']['repair']['applied']
    assert stage(result, 'filter-output')['status'] == 'blocked'
    assert not result['renderable'] and renders == []


def test_question_uses_temporary_persona_and_actual_prompt_settings_without_history_or_implicit_review(setup, monkeypatch):
    client, store, renders = setup
    calls = inference(monkeypatch)
    before = store.path.read_bytes()
    options = reply_options(temperature=.2, max_tokens=180, reply_mode='quality', content_mode='standard')
    options['extra_prompt'] = 'Give an easy explanation with a gentle joke.'
    result = prepare(client, '[q] Jak się masz?', kind='question', language='pl', chat=options)
    assert result['reply']['persona_temporary'] is True
    assert result['reply']['persona_name'] == 'Neutral test persona'
    assert result['reply']['text'] == result['spoken_text'] == 'Dziękuję za wsparcie!'
    assert [call['mode'] for call in calls] == ['reply']
    assert calls[0]['max_tokens'] == 180 and calls[0]['temperature'] == .2
    assert 'gentle joke' in calls[0]['messages'][0]['content']
    extension = calls[0]['messages'][0]['content'].split('gentle joke.', 1)[1]
    assert 'Pomiń emoji, emotikony tekstowe i kody emotek' in extension and '[laughter]' in extension
    assert calls[0]['messages'][1]['content'] == 'Jak się masz?'
    assert result['renderable'] and store.path.read_bytes() == before and renders == []
    assert 'chat_replies' not in store.data and 'chat_personas' not in store.data


def test_fuller_persona_keeps_a_long_answer_through_private_speech(setup, monkeypatch):
    client, store, renders = setup
    paragraph = ('Start by asking what each option would change for a real viewer. '
                 'Explain one improvement, the cost of switching, and the fallback if it fails. '
                 'A good test compares the same scene twice so the difference is easy to hear. '
                 'Leave enough time to undo the change before the show starts. ')
    answer = '\n\n'.join(paragraph.strip() for _ in range(5))
    calls = inference(monkeypatch, text=answer)
    before = deepcopy(store.data)

    config = client.get('/api/sandbox/config').json()
    assert config['defaults']['chat']['max_tokens'] == 512
    result = prepare(client, '[q] Compare these methods and give me an example.', kind='question', language='en',
                     chat=reply_options(reply_mode='quality'))

    assert 1000 < len(answer) <= sandbox.FULLER_PERSONA_CHARACTERS
    assert result['reply']['text'] == result['spoken_text'] == answer
    assert result['reply']['completion_warning'] is None and result['renderable']
    assert calls[0]['max_tokens'] == 512
    assert 'two or three paragraphs' in calls[0]['messages'][0]['content']
    rendered = client.post('/api/sandbox/render', json={'run_token': result['run_token']})
    assert rendered.is_success, rendered.text
    assert renders[0].text == answer and store.data == before


def test_fuller_persona_can_develop_a_reaction_when_current_sources_are_missing(setup, monkeypatch):
    client, _, _ = setup
    answer = 'If the scoreboard told the whole story, the buttons would get a trophy. I want to see the decisions that earned the win.'
    calls = inference(monkeypatch, text=answer)
    result = prepare(client, '[q] What is the latest result?', kind='question', language='en',
                     chat=reply_options(reply_mode='quality', current_facts=False))

    assert result['reply']['text'] == answer
    assert result['reply']['current_facts']['answer_method'] == 'persona_reaction'
    assert [(call['mode'], call['max_tokens']) for call in calls] == [('reply', 192)]
    assert 'Develop the reaction in a few sentences' in calls[0]['messages'][0]['content']


def test_private_reply_keeps_saved_model_and_style_when_only_budget_and_lookup_are_changed(setup, monkeypatch):
    client, store, renders = setup
    opinion = ('Stockholm was the host. What I like is that the tournament attracted viewers from several places '
               'instead of preaching to one home crowd.')
    calls = inference(monkeypatch, text='Round-robin means each team plays every other team.', grounded=opinion)
    store.data['chat_settings'] = {**deepcopy(chat.DEFAULT_SETTINGS), 'model_selection': 'manual', 'model_id': 'qwen3-0.6b-q8',
                                   'temperature': .2, 'reply_mode': 'quality', 'current_facts': False, 'max_tokens': 192}
    store.save()
    before, stored = store.path.read_bytes(), deepcopy(store.data)
    lookups = []
    question = '[q] Where was the latest example championship and why did it matter?'
    timeless = '[q] Explain why a round-robin format is useful and give an example.'
    headline = 'Example championship took place in Stockholm'

    async def lookup(private_store, text, language, *, enabled, private):
        assert private and private_store.runtime_owner is store
        lookups.append((text, language, enabled))
        requested = text == question[4:]
        if not requested or not enabled:
            return {'status': 'off' if requested else 'not_requested', 'checked_at': None,
                    'requested': requested, 'date': '2026-11-26', 'sources': []}
        return {'status': 'matched', 'checked_at': '2026-11-26T12:00:00Z', 'requested': True, 'date': '2026-11-26',
                'provider': 'bing_news', 'sources': [{'title': headline, 'url': 'https://news.example.com/championship',
                             'publisher': 'Example News', 'published_at': '2026-11-25T12:00:00Z',
                             'provider': 'bing_news', 'excerpt': 'The event drew viewers from across the region.'}]}

    monkeypatch.setattr(reply_facts, 'lookup', lookup)
    local = prepare(client, timeless, kind='question', language='en', chat={'enabled': True, 'settings': {
        'max_tokens': 400, 'current_facts': False, 'enabled': True}})
    assert calls[0]['max_tokens'] == 400 and calls[0]['temperature'] == .2
    assert calls[0]['store'].data['chat_settings']['enabled'] is False
    assert local['reply']['model_id'] == 'qwen3-0.6b-q8'
    assert local['reply']['current_facts']['status'] == 'not_requested'
    news = prepare(client, question, kind='question', language='en', chat={'enabled': True, 'settings': {
        'max_tokens': 400, 'current_facts': True}},
        filters={'banned_words': ['Stockholm'], 'filter_mode': 'scrub'})
    reply = news['reply']
    assert [call['mode'] for call in calls] == ['reply', 'reply']
    assert calls[1]['temperature'] == .2
    assert 'reply_origin' not in reply and reply['model_id'] == 'qwen3-0.6b-q8'
    assert reply['current_facts']['status'] == 'matched' and reply['current_facts']['provider'] == 'bing_news'
    assert reply['current_facts']['answer_method'] == 'persona_grounded' and reply['current_facts']['sources_used'] == [0]
    assert reply['current_facts']['sources'][0]['title'] == headline
    assert 'extract' not in reply['current_facts']['sources'][0]
    assert reply['text'] == opinion and 'Stockholm' not in news['spoken_text']
    assert 'attracted viewers from several places' in news['spoken_text']
    assert '[filtered]' in reply['display_text'] and '[filtered]' in news['spoken_text']
    assert stage(news, 'reply')['label'] == 'Persona reply with sources'
    assert stage(news, 'reply')['model_id'] == 'qwen3-0.6b-q8'
    prepare(client, '[h] latest and greatest!', kind='question', language='en', chat={'enabled': True, 'settings': {'current_facts': True}})
    prepare(client, question, kind='question', language='en', chat={'enabled': True, 'settings': {'max_tokens': 400, 'reply_mode': 'fast'}})
    assert calls[-1]['max_tokens'] == 64 and calls[-1]['temperature'] == .2
    assert lookups == [(timeless[4:], 'en', False), (question[4:], 'en', True), (question[4:], 'en', False)]
    assert store.path.read_bytes() == before and store.data == stored and not renders


def test_reply_is_filtered_before_private_speech_and_unknown_persona_is_not_silently_replaced(setup, monkeypatch):
    client, store, renders = setup
    calls = inference(monkeypatch, text='A banned answer!')
    result = prepare(client, 'Question?', kind='question', chat=reply_options(), filters={'banned_words': ['banned'], 'filter_mode': 'scrub'})
    assert result['reply']['text'] == 'A banned answer!'
    assert result['reply']['display_text'] == result['spoken_text'] == 'A [filtered] answer!'
    missing = prepare(client, 'Question?', kind='question', chat={**reply_options(), 'persona_id': 'missing'})
    assert missing['reply'] is None and not missing['renderable']
    assert stage(missing, 'reply')['status'] == 'unavailable'
    assert len(calls) == 1


def test_fast_sandbox_persona_preserves_the_same_spoken_sentence_as_live(setup, monkeypatch):
    client, _, _ = setup
    inference(monkeypatch, text='Lubię np. szachy. Kolejna myśl.')
    result = prepare(client, 'Co lubisz?', kind='question', language='pl', chat=reply_options(reply_mode='fast'))
    assert result['reply']['text'] == 'Lubię np. szachy.'


@pytest.mark.parametrize('reading_enabled', [False, True])
def test_sandbox_persona_sounds_survive_symbol_rules_through_private_render(setup, monkeypatch, reading_enabled):
    client, _, renders = setup
    answer = 'To było dobre. [laughter] Naprawdę mnie zaskoczyło!'
    inference(monkeypatch, text='To było dobre. 😂 ❤️ Naprawdę mnie zaskoczyło! 🎁')
    filters = {'special_char_mode': 'allow_list', 'special_characters': '.!?', 'filter_mode': 'reject'}
    result = prepare(client, 'Co o tym sądzisz?', kind='question', language='pl', chat=reply_options(),
                     filters=filters, analysis={'enabled': reading_enabled, 'symbol_mode': 'skip', 'punctuation_mode': 'skip'})
    assert result['reply']['text'] == result['reply']['display_text'] == answer
    assert '[laughter]' in result['spoken_text']
    assert not any(emoji in result['spoken_text'] for emoji in ('😂', '❤️', '🎁'))
    response = client.post('/api/sandbox/render', json={'run_token': result['run_token']})
    assert response.is_success, response.text
    assert len(renders) == 1 and renders[0].text == result['spoken_text']

    blocked = prepare(client, 'Co o tym sądzisz?', kind='question', language='pl', chat=reply_options(),
                      filters={**filters, 'banned_words': ['zaskoczyło']})
    assert blocked['review']['decision'] == 'block' and not blocked['renderable']


def test_sandbox_donation_uses_native_reactions_with_optional_cleanup_off(setup):
    client, _, renders = setup
    original = 'Dzięki :D 👍🏽 ❤️ 🎁'
    result = prepare(client, original, kind='donation', language='pl', analysis={'enabled': False})
    assert result['original_text'] == result['repaired_text'] == original
    assert result['spoken_text'] == 'Dzięki [laughter] [confirmation-en]'
    response = client.post('/api/sandbox/render', json={'run_token': result['run_token']})
    assert response.is_success, response.text
    assert len(renders) == 1 and renders[0].text == result['spoken_text']


@pytest.mark.parametrize(
    'reading,spoken',
    [
        ({'express_reactions': False}, 'Udało się! Dobre wieści.'),
        ({'emoji_mode': 'skip'}, 'Udało się [sigh]! [laughter] Dobre wieści.'),
        ({'emoticon_mode': 'skip'}, 'Udało się [sigh]! [confirmation-en] Dobre wieści.'),
    ],
)
def test_new_persona_follows_sandbox_reaction_draft_through_private_render(setup, monkeypatch, reading, spoken):
    client, _, renders = setup
    calls = inference(monkeypatch, text='Udało się [sigh]! 👍 :D Dobre wieści.')
    result = prepare(client, 'Jak poszło?', kind='question', language='pl', chat=reply_options(), analysis=reading)
    assert result['reply']['text'] == result['spoken_text'] == spoken
    instructions = calls[0]['messages'][0]['content']
    if reading.get('express_reactions') is False:
        assert 'Pomiń znaczniki dźwięków, emoji' in instructions and '[laughter]' not in instructions
    response = client.post('/api/sandbox/render', json={'run_token': result['run_token']})
    assert response.is_success, response.text
    assert renders[-1].text == spoken


def test_reply_rejection_and_partial_reply_are_explained_without_faking_review(setup, monkeypatch):
    client, store, renders = setup
    calls = inference(monkeypatch, text='An unfinished answer', finish='length')
    result = prepare(client, 'Question?', kind='question', chat=reply_options(), review={'mode': 'llm'})
    assert result['reply']['completion_warning']
    assert result['review']['decision'] == 'hold' and not result['review']['available']
    assert [call['mode'] for call in calls] == ['reply']
    assert result['renderable']


def test_independent_review_and_delivery_models_report_real_stages(setup, monkeypatch):
    client, store, renders = setup
    calls = inference(monkeypatch, verdict='hold')
    result = prepare(client, 'Dziękuję! Cieszymy się!', language='pl', review={'mode': 'llm', 'model_id': 'qwen3-0.6b-q8'},
                     expression={'model_selection': 'manual', 'model_id': 'qwen3-0.6b-q8'}, speech={'mode': 'automatic'})
    assert [item['mode'] for item in calls] == ['classify', 'expression']
    assert stage(result, 'review')['model_id'] == stage(result, 'delivery')['model_id'] == 'qwen3-0.6b-q8'
    assert result['review']['decision'] == 'hold' and result['delivery_plan']['source'] == 'llm'
    assert result['renderable'] and not renders


def test_unavailable_models_produce_honest_fallbacks_and_never_download(setup):
    client, store, renders = setup
    result = prepare(client, review={'mode': 'llm', 'model_id': 'unknown-model'}, speech={'mode': 'automatic'},
                     analysis={'enabled': True, 'repair_diacritics': True}, expression={'model_selection': 'manual', 'model_id': 'unknown-model'})
    assert stage(result, 'cleanup')['status'] == 'unavailable'
    assert result['review']['decision'] == 'hold' and not result['review']['available']
    assert result['delivery_plan']['source'] == 'punctuation'
    assert stage(result, 'delivery')['status'] == 'unavailable'
    assert result['spoken_text'] == result['original_text']
    assert renders == [] and not store.data['jobs']


def test_voice_rules_use_original_amount_command_tier_and_explicit_profile_overrides(setup):
    client, store, renders = setup
    store.add('profiles', {**store.data['profiles'][0], 'id': 'alternate'})
    filters = {'default_profile_id': 'voice', 'rules': [{'min_amount': 20, 'command': '[q]', 'tier': 'vip', 'profile_id': 'alternate'}]}
    routed = prepare(client, '[q] Cześć!', amount=25, tier='vip', profile_id=None, filters=filters)
    assert routed['profile_id'] == 'alternate' and routed['routing']['matched_rule'] == 0
    assert prepare(client, '[q] Cześć!', amount=25, tier='vip', profile_id='voice', filters=filters)['profile_id'] == 'voice'
    assert prepare(client, '[q] Cześć!', amount=25, tier='vip', profile_id=None, filters=filters, kind='tts')['profile_id'] is None
    unmatched = prepare(client, '[q] Cześć!', amount=25, tier='vip', profile_id=None, filters=filters, routing=False)
    assert unmatched['profile_id'] == 'voice' and unmatched['routing']['matched_rule'] is None


def test_sandbox_config_copies_the_effective_live_processing_settings(setup):
    from mymio_heart import processing_presets

    client, store, _ = setup
    store.data[processing_presets.LIVE_KEY] = {
        'language': 'pl', 'profile_id': 'voice', 'routing': False, 'mapped_appearance': False,
        'speech': {'mode': 'automatic', 'quality': 'balanced', 'speed': .9},
    }
    store.data['live_queue_settings'] = {'display_seconds': 14, 'review_mode': 'manual', 'cooldown_seconds': 4, 'max_pending': 50}
    before = deepcopy(store.data)
    response = client.get('/api/sandbox/config')
    assert response.status_code == 200, response.text
    defaults = response.json()['defaults']
    assert {key: defaults[key] for key in ('language', 'profile_id', 'routed_profile_id', 'routing', 'mapped_appearance', 'display_seconds')} == {
        'language': 'pl', 'profile_id': 'voice', 'routed_profile_id': 'voice', 'routing': False, 'mapped_appearance': False, 'display_seconds': 14}
    assert defaults['speech']['mode'] == 'automatic' and defaults['speech']['quality'] == 'balanced' and defaults['speech']['speed'] == .9
    assert defaults['review'] == {'mode': 'manual', 'model_id': None}
    assert defaults['queue'] == {'cooldown_seconds': 4, 'max_pending': 50}
    assert store.data == before


def test_render_pins_saved_quality_is_idempotent_and_allows_explicit_private_holds(setup):
    client, store, renders = setup
    before = store.path.read_bytes()
    result = prepare(client, review={'mode': 'manual'})
    assert result['review']['decision'] == 'hold'
    first = client.post('/api/sandbox/render', json={'run_token': result['run_token']})
    second = client.post('/api/sandbox/render', json={'run_token': result['run_token']})
    assert first.status_code == 200 and first.json() == second.json()
    assert first.json()['private'] is True
    assert len(renders) == 1 and renders[0].generation.num_step == 64
    assert store.path.read_bytes() == before


@pytest.mark.parametrize(('text', 'expected_alignment'), [('Cześć!', True), ('[q] Cześć!', False)])
def test_private_preview_only_aligns_words_the_overlay_can_display(setup, text, expected_alignment):
    client, _, renders = setup
    result = prepare(client, text, language='pl', chat={'enabled': False})
    assert result['repaired_text'] == text
    assert result['spoken_text'] == 'Cześć!'

    response = client.post('/api/sandbox/render', json={'run_token': result['run_token']})

    assert response.is_success, response.text
    assert renders[-1].align_words is expected_alignment


@pytest.mark.parametrize('change', ['profile', 'recording', 'checkpoint', 'characteristics', 'characteristic_take'])
def test_old_receipt_cannot_render_newly_edited_voice_resources(setup, change):
    client, store, renders = setup
    if change == 'characteristic_take':
        take = store.root / 'breathy-reference.wav'
        take.write_bytes(b'Choice of reference for a voice characteristic')
        store.add('references', {'id': 'breathy', 'path': str(take), 'transcript': 'Exact words.'})
        store.find('profiles', 'voice').update(
            samples=[{'reference_id': 'breathy', 'emotion': 'calm', 'speech_type': 'whisper'}],
            speech_traits={'version': 1, 'rules': [{'kind': 'voice_quality', 'language': 'pl',
                                                  'strength': 100, 'reference_id': 'breathy'}]},
        )
    result = prepare(client)
    if change == 'profile':
        store.data['profiles'][0]['speed'] = 1.2
    elif change == 'characteristics':
        store.data['profiles'][0]['speech_traits'] = {'version': 1, 'rules': [
            {'kind': 'stuttering', 'language': 'pl', 'strength': 100}]}
    elif change == 'characteristic_take':
        take.write_bytes(b'Changed characteristic reference')
    elif change == 'recording':
        store.data['references'][0]['transcript'] = 'New exact words.'
    else:
        from pathlib import Path
        (Path(store.data['checkpoints'][0]['path']) / 'model.safetensors').write_bytes(b'Replacement checkpoint bytes')
    response = client.post('/api/sandbox/render', json={'run_token': result['run_token']})
    assert response.status_code == 409
    assert response.json()['detail']['code'] == 'sandbox_voice_changed'
    assert 'changed after this test' in response.json()['detail']['message']
    assert not renders


def test_voice_characteristics_preview_respects_test_filters_and_original_text(setup):
    client, store, renders = setup
    traits = {'version': 1, 'rules': [{'kind': 'rhotacism', 'language': 'pl', 'strength': 100,
                                      'find': 'rower', 'replacement': 'łoweł'}]}
    store.find('profiles', 'voice')['speech_traits'] = traits
    source = 'Rower czeka.'
    result = prepare(client, source, kind='tts', language='pl', filters={'patterns': ['łoweł czeka']})
    assert result['spoken_text'] == source
    assert result['delivery_plan']['speech_traits'] == traits
    ordinary_render = client.app.state.render_speech

    async def inspect_render(payload):
        context = resolve_traits(store, payload.profile_id, payload.speech_traits.model_dump(),
                                 payload.generation.model_dump(), [payload.reference_id])
        draft = plan_passage(payload.text, payload.reference_id, context)
        assert draft.passages[0].text == 'Łoweł czeka.'
        guarded, = guard_plans([draft], [payload.text], [payload.reference_id])
        assert guarded.passages[0].text == source
        return {**await ordinary_render(payload), 'speech_traits': guarded.receipt}

    client.app.state.render_speech = inspect_render
    response = client.post('/api/sandbox/render', json={'run_token': result['run_token']})
    assert response.status_code == 200
    assert response.json()['speech_traits']['skipped'] == ['moderation']
    assert renders[0].profile_id == 'voice'
    assert not store.data['live_settings']['patterns']


def test_quality_override_is_private_and_expired_or_concurrent_render_has_actionable_status(setup, monkeypatch):
    client, store, renders = setup
    result = prepare(client, speech={'quality': 'fast', 'speed': 1.2})
    assert result['delivery_plan']['generation']['num_step'] == 16
    assert store.data['profiles'][0]['generation']['num_step'] == 64
    cached = sandbox._runs[store][result['run_token']]
    cached['rendering'] = True
    assert client.post('/api/sandbox/render', json={'run_token': result['run_token']}).status_code == 409
    cached['rendering'] = False
    cached['expires'] = 0
    payload = {'run_token': result['run_token'], 'attempt_id': 'e' * 32}
    for path in ('/api/sandbox/render', '/api/sandbox/render/status', '/api/sandbox/render/cancel'):
        response = client.post(path, json=payload)
        assert response.status_code == 410
        assert response.json()['detail']['code'] == 'sandbox_expired'
        assert 'expired' in response.json()['detail']['message']
    assert not renders


@pytest.mark.parametrize(('quality', 'steps'), [('fast', 16), ('balanced', 32)])
def test_sandbox_quality_overrides_remove_saved_cpu10_controls(setup, quality, steps):
    client, store, renders = setup
    profile = store.find('profiles', 'voice')
    saved = {'experimental_preset': 'cpu10', 'num_step': 10, 'guidance_scale': 2.5, 'seed': 17}
    profile['generation'] = deepcopy(saved)
    result = prepare(client, speech={'quality': quality})
    assert result['renderable']
    generation = result['delivery_plan']['generation']
    assert 'experimental_preset' not in generation
    assert generation['num_step'] == steps and generation['guidance_scale'] == 2 and generation['seed'] == 17
    rendered = client.post('/api/sandbox/render', json={'run_token': result['run_token']})
    assert rendered.status_code == 200, rendered.text
    assert renders[-1].generation.experimental_preset is None
    assert profile['generation'] == saved


def test_sandbox_uses_effective_speed_and_duration_before_grouping(setup, monkeypatch):
    from mymio_heart import speech_expression
    from mymio_heart.speech_expression_schema import PACES

    client, store, renders = setup
    profile = store.find('profiles', 'voice')
    profile['speed'] = 2
    text = 'Dawajcie! Do jutra.'

    async def planner(store, text, language, **kwargs):
        return expressive_speech._plain_plan(text, language, 'punctuation', [
            {'text': 'Dawajcie! ', 'emotion': 'excited', 'speech_type': 'shout', 'pace': 'brisk', 'pause_after_ms': 380},
            {'text': 'Do jutra.', 'emotion': 'neutral', 'speech_type': 'normal', 'pace': 'normal', 'pause_after_ms': 400},
        ])

    monkeypatch.setattr(speech_expression, 'plan_text', planner)
    sped = prepare(client, text, speech={'mode': 'automatic', 'speed': 1})
    assert sped['delivery_plan']['segments'][0]['speed'] == PACES['brisk']
    result = prepare(client, text, speech={'mode': 'automatic', 'speed': .85, 'generation': {'duration': 4}})
    assert result['renderable']
    plan = result['delivery_plan']
    assert len(plan['render_segments']) == 1 and 'fixed duration' in plan['reason']
    group, = plan['render_segments']
    assert (group['text'], group['reference_id'], group['speed'], group['pause_after_ms']) == (text, 'reference', .85, 0)
    rendered = client.post('/api/sandbox/render', json={'run_token': result['run_token']})
    assert rendered.status_code == 200, rendered.text
    assert len(renders[-1].segments) == 1 and renders[-1].generation.duration == 4
    assert profile['speed'] == 2 and 'duration' not in profile['generation']


def test_request_bounds_reject_extra_fields_hidden_text_and_malformed_tokens(setup):
    client, store, renders = setup
    for payload in ({'text': 'x' * 1001}, {'text': '\0'}, {'text': 'Hello', 'publish': True}):
        assert client.post('/api/sandbox/prepare', json=payload).status_code == 422
    assert client.post('/api/sandbox/render', json={'run_token': '../../bad'}).status_code == 422
    assert not renders


@pytest.mark.parametrize('language', ['en', 'pl', 'de', 'fr', 'it', 'sv', 'es'])
def test_visible_language_choice_reaches_render_even_with_advanced_generation_override(setup, language):
    client, store, renders = setup
    store.data['profiles'][0]['generation']['language_id'] = 'pl'
    store.data['references'][0]['language_id'] = 'pl'
    before = deepcopy(store.data)
    result = prepare(client, 'Merci pour votre soutien.', kind='tts', language=language,
        speech={'generation': {'language_id': 'de', 'num_step': 16, 'seed': 17}})
    assert result['language'] == language
    assert result['delivery_plan']['generation']['language_id'] == language
    rendered = client.post('/api/sandbox/render', json={'run_token': result['run_token']})
    assert rendered.status_code == 200, rendered.text
    assert renders[-1].generation.language_id == language
    assert renders[-1].generation.seed == 17 and renders[-1].generation.num_step == 16
    assert store.data == before


def test_sandbox_custom_persona_language_reaches_the_native_render(setup, monkeypatch):
    client, store, renders = setup
    answer = 'Дякую за підтримку!'
    calls = inference(monkeypatch, text=answer)
    result = prepare(client, 'Can you greet the viewers?', kind='question', language='en',
                     chat=reply_options(custom_reply_language='Ukrainian'),
                     review={'mode': 'llm', 'model_id': 'qwen3-0.6b-q8'},
                     speech={'generation': {'language_id': 'pl', 'seed': 17}})
    assert result['reply']['text'] == answer
    assert 'Reply only in Ukrainian' in calls[0]['messages'][0]['content']
    assert [call['mode'] for call in calls] == ['reply']
    assert result['review']['decision'] == 'hold' and 'compatible local review model' in result['review']['reason']
    assert result['delivery_plan']['language'] == 'uk' and result['renderable']
    assert client.post('/api/sandbox/render', json={'run_token': result['run_token']}).is_success
    assert renders[-1].generation.language_id == 'uk' and renders[-1].generation.seed == 17
    assert store.data['profiles'][0]['generation'] == {'num_step': 64, 'seed': 42}


def test_automatic_language_aligns_stale_advanced_generation_with_saved_voice(setup):
    client, store, renders = setup
    store.data['profiles'][0]['generation']['language_id'] = 'pl'
    result = prepare(client, 'Merci.', kind='tts', language='auto',
        speech={'generation': {'language_id': 'fr'}})
    assert result['language'] == 'pl'
    assert result['delivery_plan']['generation']['language_id'] == 'pl'
    rendered = client.post('/api/sandbox/render', json={'run_token': result['run_token']})
    assert rendered.status_code == 200, rendered.text
    assert renders[-1].generation.language_id == 'pl'
    assert store.data['profiles'][0]['generation']['language_id'] == 'pl'


@pytest.mark.parametrize('language', ['en', 'pl', 'de', 'fr', 'it', 'sv', 'es'])
def test_automatic_sample_language_reaches_cleanup_delivery_and_render(setup, monkeypatch, language):
    client, store, renders = setup
    checkpoint = store.find('checkpoints', 'weights')
    checkpoint.update(language_codes=['en', 'pl'], languages=['English', 'Polish'])
    store.data['references'][0]['language_id'] = language
    before = deepcopy(store.data)
    seen = []
    analyse, plan = donation_analysis.analyse_text, expressive_speech.prepare_plan
    async def cleanup(store, text, selected, **kwargs):
        seen.append(('cleanup', selected))
        return await analyse(store, text, selected, **kwargs)
    async def delivery(store, payload, **kwargs):
        seen.append(('delivery', payload.language))
        return await plan(store, payload, **kwargs)
    monkeypatch.setattr(donation_analysis, 'analyse_text', cleanup)
    monkeypatch.setattr(expressive_speech, 'prepare_plan', delivery)
    config = client.get('/api/sandbox/config').json()
    assert config['profile_languages'] == {'voice': language}
    assert config['profile_language_sources'] == {'voice': 'sample'}
    result = prepare(client, 'Hello.', kind='tts', language='auto', speech={'generation': {'language_id': 'fr', 'seed': 17}})
    assert result['language'] == language
    assert seen == [('cleanup', language), ('delivery', language)]
    assert result['delivery_plan']['generation']['language_id'] == language
    assert client.post('/api/sandbox/render', json={'run_token': result['run_token']}).status_code == 200
    assert renders[-1].generation.language_id == language
    assert renders[-1].generation.seed == 17
    assert store.data == before


def test_sandbox_automatic_speech_preserves_japanese_outside_the_analysis_catalog(setup):
    from mymio_heart.live_queue import _prepare_speech

    client, store, renders = setup
    store.find('references', 'reference')['language_id'] = 'ja'
    config = client.get('/api/sandbox/config').json()
    assert config['profile_languages'] == {'voice': None}
    assert config['profile_speech_languages'] == {'voice': 'ja'}
    text = 'こんにちは。'
    result = prepare(client, text, kind='tts', language='auto', speech={'generation': {'language_id': 'fr'}})
    assert result['language'] == result['analysis']['language'] == 'en'
    assert result['speech_language'] == result['delivery_plan']['language'] == 'ja'
    rendered = client.post('/api/sandbox/render', json={'run_token': result['run_token']})
    assert rendered.status_code == 200, rendered.text
    _, _, live = asyncio.run(_prepare_speech(store, {'text': text, 'profile_id': 'voice', 'appearance': {}}))
    assert renders[-1].generation.language_id == live.generation.language_id == 'ja'
    explicit = prepare(client, 'Danke.', kind='tts', language='de')
    assert explicit['speech_language'] == explicit['delivery_plan']['generation']['language_id'] == 'de'


def test_private_view_shares_real_admission_lock_training_state_and_one_runtime(setup, monkeypatch):
    client, store, renders = setup
    view = sandbox.PrivateStore(store)
    assert chat._lock(view) is chat._lock(store)
    store.data['jobs'].append({'kind': 'training', 'status': 'running'})
    assert chat._voice_training_active(view)
    created = []
    class Runtime:
        def __init__(self, root):
            created.append(self)
            self.values = []
        def configure_memory(self, *value):
            self.values.append(value)
        def close(self):
            pass
    monkeypatch.setattr(chat_runtime, 'LocalChatRuntime', Runtime)
    view.data['model_memory_settings'] = {'ai_mode': 'cold', 'ai_cpu_threads': 64, 'ai_device': 'vulkan', 'ai_gpu_layers': 12}
    first = chat_runtime.runtime_for(store)
    assert chat_runtime.runtime_for(view) is first
    assert len(created) == 1 and first.values[-1] == ('auto', 300, 0, 'auto', -1)


def test_cancelled_private_inference_keeps_shared_lock_until_owned_worker_finishes(setup, monkeypatch):
    client, store, renders = setup
    view = sandbox.PrivateStore(store)
    started, release = threading.Event(), threading.Event()
    available_chat_model(monkeypatch)
    def run(*args, **kwargs):
        started.set()
        assert release.wait(5)
        return {'text': 'Finished.'}
    monkeypatch.setattr(chat, '_run_local', run)
    async def exercise():
        task = asyncio.create_task(chat._infer(view, [], 'reply', 64, 0, 2))
        try:
            assert await asyncio.to_thread(started.wait, 2)
            task.cancel()
            await asyncio.sleep(.01)
            assert chat._lock(store).locked()
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert not chat._lock(store).locked()
    asyncio.run(exercise())


def test_cancelled_render_waiter_keeps_owned_task_and_caches_exact_result_for_retry(setup):
    client, store, renders = setup
    result = prepare(client)
    request = SimpleNamespace(app=client.app)
    payload = sandbox.RenderInput(run_token=result['run_token'])
    async def exercise():
        started, release = asyncio.Event(), asyncio.Event()
        calls = []
        async def native(value):
            calls.append(value)
            started.set()
            await release.wait()
            return {'id': 'one-result', 'audio_url': '/api/audio/one-result.wav', 'duration': 1}
        client.app.state.render_speech = native
        waiting = asyncio.create_task(sandbox.render(payload, request))
        await started.wait()
        waiting.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiting
        run = sandbox._runs[store][result['run_token']]
        assert run['rendering'] and len(client.app.state.tasks) == 1
        with pytest.raises(sandbox.HTTPException) as busy:
            await sandbox.render(payload, request)
        assert busy.value.status_code == 409
        owned = list(client.app.state.tasks)
        release.set()
        await asyncio.gather(*owned)
        repeated = await sandbox.render(payload, request)
        assert repeated['id'] == 'one-result' and len(calls) == 1
        assert not run['rendering'] and not client.app.state.tasks
    asyncio.run(exercise())


def test_background_render_recovers_same_receipt_past_prepare_expiry(setup):
    client, store, renders = setup
    receipt = prepare(client)
    payload = {'run_token': receipt['run_token'], 'attempt_id': '1' * 32}
    other_attempt = {**payload, 'attempt_id': '2' * 32}
    path = '/api/sandbox/render'
    started, release = threading.Event(), threading.Event()

    async def native(value):
        renders.append(value)
        started.set()
        assert await asyncio.to_thread(release.wait, 5)
        return {'id': 'slow-result', 'audio_url': '/api/audio/slow-result.wav', 'duration': 1}

    async def wait_for_render():
        await asyncio.gather(*client.app.state.tasks)

    client.app.state.render_speech = native
    assert client.post(path + '/status', json=payload).json() == {'status': 'not_started'}
    assert client.post(path + '?background=true', json={'run_token': payload['run_token']}).status_code == 422
    try:
        started_response = client.post(path + '?background=true', json=payload)
        assert started_response.json() == {'status': 'rendering'} and started.wait(2)
        run = sandbox._runs[store][payload['run_token']]
        run['expires'] = 0
        prepare(client, 'Another test while the previous render continues.')
        assert client.post(path + '/status', json=payload).json() == {'status': 'rendering'}
        assert client.post(path + '?background=true', json=payload).json() == {'status': 'rendering'}
        assert client.post(path + '/status', json=other_attempt).json() == {'status': 'not_started'}
        conflict = client.post(path + '?background=true', json=other_attempt)
        assert conflict.status_code == 409
        assert conflict.json()['detail']['code'] == 'sandbox_render_busy'
        assert 'already rendering' in conflict.json()['detail']['message']
    finally:
        release.set()
    client.portal.call(wait_for_render)

    finished = client.post(path + '/status', json=payload).json()
    assert finished['status'] == 'complete' and finished['expires_at'] >= receipt['expires_at']
    assert finished['audio']['private'] and finished['audio']['run_id'] == receipt['id']
    assert finished['audio']['audio_url'] == '/api/audio/slow-result.wav'
    assert client.post(path + '?background=true', json=payload).json() == finished
    assert client.post(path, json={'run_token': payload['run_token']}).json() == finished['audio']
    assert client.post(path + '/status', json=other_attempt).json() == {'status': 'not_started'}
    assert len(renders) == 1 and not client.app.state.tasks


def test_background_status_shows_only_the_attempts_measured_stage(setup):
    client, store, _ = setup
    observer = Observer(store)
    store._observability = observer
    path = '/api/sandbox/render'
    receipt = prepare(client)
    payload = {'run_token': receipt['run_token'], 'attempt_id': '1' * 32}
    other_attempt = {**payload, 'attempt_id': '2' * 32}
    started, release = threading.Event(), threading.Event()
    parent_ids = []

    async def native(_payload):
        with operation(store, 'speech', 'Shared speech generation') as identifier:
            parent_ids.append(identifier)
            observer.update(identifier, status='queued', stage='Waiting for the speech engine')
            started.set()
            assert await asyncio.to_thread(release.wait, 5)
            return {'id': 'private-audio', 'audio_url': '/api/audio/private-audio.wav', 'duration': 1}

    async def wait_for_render():
        await asyncio.gather(*client.app.state.tasks)

    client.app.state.render_speech = native
    try:
        assert client.post(path + '?background=true', json=payload).json() == {'status': 'rendering'}
        assert started.wait(2)
        owned = sandbox._runs[store][payload['run_token']]['operation_id']
        assert parent_ids == [owned]
        unrelated = observer.start('speech', 'Unrelated Live render')
        observer.update(unrelated, progress=99, progress_basis='steps', eta_seconds=1,
                        stage='Publishing a Live alert')

        queued = client.post(path + '/status', json=payload).json()
        assert queued['status'] == 'rendering'
        assert queued['progress']['status'] == 'queued'
        assert queued['progress']['stage'] == 'Waiting for the speech engine'
        assert queued['progress']['percent'] is None and queued['progress']['eta_seconds'] is None
        assert queued['progress']['elapsed_seconds'] >= 0 and queued['progress']['last_update_age_seconds'] >= 0
        assert queued['progress']['updated_at'].endswith('Z')
        assert client.post(path + '/status', json=other_attempt).json() == {'status': 'not_started'}

        observer.update(owned, status='running', stage='Generating speech', progress=12.5,
                        progress_basis='steps', eta_seconds=120, details={'completed_steps': 1, 'total_steps': 8})
        first = client.post(path + '/status', json=payload).json()['progress']
        assert first['percent'] == 12.5 and first['completed_steps'] == 1 and first['eta_seconds'] is None

        observer.update(owned, progress=50, progress_basis='steps', eta_seconds=31,
                        details={'scope': 'stage', 'completed_steps': 4, 'total_steps': 8, 'prompt': 'Private text',
                                 'chunk_index': 2, 'chunk_total': 4, 'passage_index': 1, 'passage_total': 2})
        measured = client.post(path + '/status', json=payload).json()['progress']
        assert measured['status'] == 'running' and measured['stage'] == 'Generating speech'
        assert measured['progress_basis'] == 'steps' and measured['percent'] == 50
        assert measured['eta_seconds'] == 31 and measured['completed_steps'] == 4 and measured['total_steps'] == 8
        assert measured['scope'] == 'stage'
        assert (measured['chunk_index'], measured['chunk_total']) == (2, 4)
        assert (measured['passage_index'], measured['passage_total']) == (1, 2)
        assert measured['elapsed_seconds'] >= queued['progress']['elapsed_seconds']
        assert 'Private text' not in json.dumps(measured) and owned not in json.dumps(measured)

        observer.update(owned, stage='Decoding speech audio')
        decoding = client.post(path + '/status', json=payload).json()['progress']
        assert decoding['stage'] == 'Decoding speech audio'
        assert decoding['progress_basis'] == 'unknown' and decoding['percent'] is None and decoding['eta_seconds'] is None
        assert 'chunk_index' not in decoding and 'passage_index' not in decoding
    finally:
        release.set()
        client.portal.call(wait_for_render)
        observer.close()

    finished = client.post(path + '/status', json=payload).json()
    assert finished['status'] == 'complete' and finished['audio']['private']
    assert 'progress' not in finished


def test_background_render_surfaces_terminal_failure_and_preserves_new_retry(setup):
    from mymio_heart.engine import EngineUnavailable

    client, _, renders = setup
    receipt = prepare(client)
    payload = {'run_token': receipt['run_token'], 'attempt_id': '1' * 32}
    path = '/api/sandbox/render'
    working = client.app.state.render_speech

    async def failed(value):
        renders.append(value)
        raise EngineUnavailable('The local speech runtime needs repair.')

    async def wait_for_render():
        await asyncio.gather(*client.app.state.tasks, return_exceptions=True)

    client.app.state.render_speech = failed
    assert client.post(path + '?background=true', json=payload).json() == {'status': 'rendering'}
    client.portal.call(wait_for_render)
    failure = {'status': 'failed', 'message': 'The local speech runtime needs repair.', 'status_code': 503}
    assert client.post(path + '/status', json=payload).json() == failure
    assert client.post(path + '?background=true', json=payload).json() == failure
    assert len(renders) == 1

    client.app.state.render_speech = working
    retry = {**payload, 'attempt_id': '2' * 32}
    assert client.post(path + '?background=true', json=retry).json() == {'status': 'rendering'}
    client.portal.call(wait_for_render)
    assert client.post(path + '/status', json=retry).json()['status'] == 'complete'
    assert client.post(path + '/status', json=payload).json() == failure
    assert len(renders) == 2


@pytest.mark.parametrize('background', [False, True])
def test_render_does_not_claim_the_old_voice_when_resources_change_during_work(setup, background):
    client, store, renders = setup
    result = prepare(client)
    identifier = 'a' * 32
    unpublished = store.file('audio', identifier, 'wav')
    earlier = store.file('audio', 'b' * 32, 'wav')
    earlier.write_bytes(b'earlier audio')

    async def changed(value):
        store.data['references'][0]['transcript'] = 'New words edited during the request.'
        unpublished.write_bytes(b'stale audio')
        return {'id': identifier, 'audio_url': f'/api/audio/{identifier}.wav', 'duration': 1}

    client.app.state.render_speech = changed
    payload = {'run_token': result['run_token'], 'attempt_id': 'a' * 32}
    if background:
        async def wait_for_render():
            await asyncio.gather(*client.app.state.tasks, return_exceptions=True)

        response = client.post('/api/sandbox/render?background=true', json=payload)
        assert response.json() == {'status': 'rendering'}
        client.portal.call(wait_for_render)
        receipt = client.post('/api/sandbox/render/status', json=payload).json()
        assert receipt['status'] == 'failed' and receipt['status_code'] == 409
    else:
        response = client.post('/api/sandbox/render', json=payload)
        assert response.status_code == 409
        receipt = response.json()['detail']
    assert receipt['code'] == 'sandbox_voice_changed'
    assert 'changed while rendering' in receipt['message']
    assert sandbox._runs[store][result['run_token']]['audio'] is None
    assert not unpublished.exists()
    assert earlier.read_bytes() == b'earlier audio'


@pytest.mark.parametrize('already_rendered',[False,True])
def test_precision_change_requires_a_fresh_test_instead_of_reusing_old_audio(setup,already_rendered):
    client,store,renders=setup
    result=prepare(client)
    payload={'run_token':result['run_token']}
    if already_rendered:
        assert client.post('/api/sandbox/render',json=payload).status_code==200
    count=len(renders)
    store.data['model_memory_settings']={'speech_cpu_mode':'int8'}
    response=client.post('/api/sandbox/render',json=payload)
    assert response.status_code==409 and 'speech precision changed' in response.json()['detail']['message']
    assert len(renders)==count
    fresh=prepare(client)
    assert client.post('/api/sandbox/render',json={'run_token':fresh['run_token']}).status_code==200
    assert len(renders)==count+1


@pytest.mark.parametrize('check', [{'status': 'multiple_speakers'}, {'speech_activity': {'status': 'no_speech'}}])
def test_preflight_rejects_recordings_the_engine_would_reject(setup, check):
    client, store, renders = setup
    store.find('references', 'reference')['speaker_check'] = check
    result = prepare(client)
    assert not result['renderable']
    assert result['delivery_plan']['readiness']['unsuitable_references'] == ['reference']
    assert 'one speaker' in result['render_reasons'][0]
    assert client.post('/api/sandbox/render', json={'run_token': result['run_token']}).status_code == 409
    assert not renders


def test_openvino_variant_switch_invalidates_an_existing_private_render(setup, monkeypatch):
    from mymio_heart import openvino_assets

    client, store, renders = setup
    store.data['model_memory_settings'] = {'speech_backend': 'openvino'}
    registry = {'selected_variant_id': 'variant-one'}
    monkeypatch.setattr(openvino_assets, '_registry', lambda workspace: registry.copy())
    token = prepare(client)['run_token']
    assert client.post('/api/sandbox/render', json={'run_token': token}).status_code == 200
    registry['selected_variant_id'] = 'variant-two'
    assert client.post('/api/sandbox/render', json={'run_token': token}).status_code == 409
    assert len(renders) == 1


def test_equivalent_precision_and_thread_changes_keep_a_valid_audition_receipt(setup):
    client,store,renders=setup
    result=prepare(client)
    payload={'run_token':result['run_token']}
    assert client.post('/api/sandbox/render',json=payload).status_code==200
    store.data['model_memory_settings']={'speech_cpu_mode':'compatible','speech_cpu_threads':4,'speech_mode':'cold'}
    assert client.post('/api/sandbox/render',json=payload).status_code==200
    assert len(renders)==1


def test_precision_change_during_work_does_not_publish_a_mislabelled_preview(setup):
    client, store, renders = setup
    result = prepare(client)
    identifier = 'c' * 32
    unpublished = store.file('audio', identifier, 'wav')

    async def changed(payload):
        store.data['model_memory_settings'] = {'speech_cpu_mode': 'int8'}
        unpublished.write_bytes(b'old precision audio')
        return {'id': identifier, 'audio_url': f'/api/audio/{identifier}.wav', 'duration': 1}

    client.app.state.render_speech = changed
    response = client.post('/api/sandbox/render', json={'run_token': result['run_token']})
    assert response.status_code == 409 and 'changed while rendering' in response.json()['detail']['message']
    assert sandbox._runs[store][result['run_token']]['audio'] is None
    assert not unpublished.exists()


def test_retained_results_do_not_keep_the_weak_store_owner_alive(tmp_path):
    source = Store(tmp_path)
    view = sandbox.PrivateStore(source)
    owner = weakref.ref(source)
    result = sandbox._retain(source, {'id': 'result', 'delivery_plan': None}, view)
    assert result['run_token'] in sandbox._runs[source]
    del source, view
    gc.collect()
    assert owner() is None


def test_retained_run_capacity_is_bounded_and_tts_does_not_dispatch_actions(setup, monkeypatch):
    client, store, renders = setup
    monkeypatch.setattr(sandbox, 'MAX_RUNS', 2)
    first = prepare(client, '[q] Czytasz?', kind='tts')
    assert first['action']['action'] is None and first['spoken_text'] == '[q] Czytasz?'
    assert stage(first, 'action')['status'] == 'skipped'
    prepare(client, 'Second message')
    prepare(client, 'Third message')
    assert len(sandbox._runs[store]) == 2
    assert client.post('/api/sandbox/render', json={'run_token': first['run_token']}).status_code == 410


def test_explicit_stop_joins_current_render_but_preserves_new_attempt(setup):
    client, store, _ = setup
    receipt = prepare(client)
    request = SimpleNamespace(app=client.app)
    first = {'run_token': receipt['run_token'], 'attempt_id': '1'*32}
    other = {**first, 'attempt_id': '2'*32}

    async def exercise():
        started, cancelled, reaped = asyncio.Event(), asyncio.Event(), asyncio.Event()
        calls = []

        async def native(value):
            calls.append(value)
            if len(calls) == 1:
                try:
                    started.set()
                    await asyncio.Event().wait()
                finally:
                    cancelled.set()
                    await reaped.wait()
            return {'id': 'finished', 'audio_url': '/api/audio/finished.wav', 'duration': 1}

        client.app.state.render_speech = native
        rendering = asyncio.create_task(sandbox.render(sandbox.RenderInput(**first), request))
        await started.wait()
        assert await sandbox.cancel_render(sandbox.CancelRenderInput(**other), request) == {'stopped': True}
        assert not cancelled.is_set()
        stopping = asyncio.create_task(sandbox.cancel_render(sandbox.CancelRenderInput(**first), request))
        try:
            await cancelled.wait()
            assert not stopping.done()
            assert sandbox._runs[store][receipt['run_token']]['rendering']
        finally:
            reaped.set()
        assert await stopping == {'stopped': True}
        with pytest.raises(sandbox.HTTPException, match='stopped') as error:
            await rendering
        assert error.value.detail['code'] == 'sandbox_render_stopped'
        for previous in (first, other):
            with pytest.raises(sandbox.HTTPException, match='stopped') as error:
                await sandbox.render(sandbox.RenderInput(**previous), request)
            assert error.value.detail['code'] == 'sandbox_render_stopped'
            with pytest.raises(sandbox.HTTPException, match='stopped') as error:
                await sandbox.render_status(sandbox.RenderAttemptInput(**previous), request)
            assert error.value.detail['code'] == 'sandbox_render_stopped'
        retry = sandbox.RenderInput(run_token=receipt['run_token'], attempt_id='3'*32)
        assert (await sandbox.render(retry, request))['id'] == 'finished'
        assert len(calls) == 2 and not client.app.state.tasks

    async def run_bounded():
        async with asyncio.timeout(4):
            await exercise()

    asyncio.run(run_bounded())

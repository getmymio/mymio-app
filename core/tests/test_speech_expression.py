import asyncio
from copy import deepcopy
import json
import threading
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart import chat, speech_expression as expression
from mymio_heart.storage import Store
from mymio_heart import chat_worker
from mymio_heart.schemas import SynthesisRequest
from test_chat_runtime import fake_library, worker_payload


@pytest.fixture
def store(tmp_path):
    return Store(tmp_path)


def ready(monkeypatch, ids=('smollm2-360m-q8', 'qwen3-0.6b-q8')):
    monkeypatch.setattr(chat, '_ready', lambda store, entry: entry['id'] in ids)


def predictions(spans, emotion='happy', delivery='conversation', pace='normal'):
    return {'text': json.dumps({'segments': [{'index': item['index'], 'emotion': emotion, 'speech_type': delivery, 'pace': pace} for item in spans]})}


@pytest.mark.parametrize('text,limit', [('Hello! I am so happy. We won!', 2), ('\n\nCześć!  Jak się masz?\n\nDobrze. ', 4), ('😀 Bonjour. Ça va?', 4), ('A single thought without punctuation', 1), ('First. Second. Third. Fourth. Fifth.', 4)])
def test_partition_preserves_every_character_without_whitespace_only_spans(text, limit):
    spans = expression.split_text(text, limit)
    assert 1 <= len(spans) <= limit
    assert ''.join(item['text'] for item in spans) == text
    assert all(item['text'].strip() for item in spans)
    assert all(text[item['start_char']:item['end_char']] == item['text'] for item in spans)


def test_segmented_speech_preserves_outer_whitespace_and_unicode_while_legacy_remains_compatible():
    text = '  Cześć! Ça va?\n'
    request = SynthesisRequest(text=text, reference_id='primary', segments=[
        {'text': '  Cześć! ', 'reference_id': 'first'}, {'text': 'Ça va?\n', 'reference_id': 'second'}])
    assert request.text == text and ''.join(item.text for item in request.segments) == text
    assert SynthesisRequest(text=text, reference_id='primary').text == text.strip()


def test_auto_prefers_a_validated_specialist_for_the_selected_language(store, monkeypatch):
    ready(monkeypatch, ('smollm2-360m-q8', 'qwen3-0.6b-q8', 'bielik-1.5b-v3-q4'))
    settings = expression.settings(store)
    assert expression._model(store, settings, 'en')['id'] == 'qwen3-0.6b-q8'
    assert expression._model(store, settings, 'pl')['id'] == 'bielik-1.5b-v3-q4'
    assert expression._model(store, settings, 'auto')['id'] == 'qwen3-0.6b-q8'
    settings.update(model_selection='manual', model_id='smollm2-360m-q8')
    assert expression._model(store, settings, 'pl') is None
    assert expression._model(store, settings, 'auto') is None
    settings['model_selection'] = 'auto'
    ready(monkeypatch, ('smollm2-360m-q8',))
    assert expression._model(store, settings, 'en') is None


def test_all_sections_get_fixed_labels_and_identical_text_cached_without_second_model_call(store, monkeypatch):
    ready(monkeypatch)
    # Cache reuse requires a real local file identity, even with fake inference.
    model_path = chat._model_path(store, chat._entry('qwen3-0.6b-q8'))
    model_path.parent.mkdir(parents=True)
    model_path.write_bytes(b'GGUF expression cache fixture')
    calls = []
    async def infer(store, entry, spans, language, timeout):
        calls.append((entry['id'], spans, language))
        return predictions(spans)
    monkeypatch.setattr(expression, 'infer_labels', infer)
    text = 'Thank you! We finally did it.'
    result = asyncio.run(expression.plan_text(store, text, 'en'))
    repeated = asyncio.run(expression.plan_text(store, text, 'en'))
    assert result['segments'] == repeated['segments'] and len(calls) == 1
    assert repeated['reused_plan'] is True
    assert result['source'] == 'llm' and result['available']
    assert ''.join(item['text'] for item in result['segments']) == text
    assert all(item['emotion'] == 'happy' for item in result['segments'])
    assert '_settings_key' not in expression.public_plan(result)


def test_deferred_delivery_retains_exact_hints_without_model_selection_or_inference(store, monkeypatch):
    def forbidden(*args):
        pytest.fail('A text-only delivery hint must not select or load a model')
    monkeypatch.setattr(expression, '_model', forbidden)
    monkeypatch.setattr(expression, 'infer_labels', forbidden)
    text = '  Dziękuję! Jak się masz?\n'
    result = asyncio.run(expression.plan_text(store, text, 'pl', allow_inference=False))
    assert result['source'] == 'punctuation' and result['available'] is False and result['model_id'] is None
    assert ''.join(span['text'] for span in result['segments']) == text
    assert result['segments'][0]['emotion'] == 'happy'
    assert result['segments'][1]['speech_type'] == 'conversation'
    assert 'when speech is requested' in result['reason']


def test_requesting_speech_after_deferred_hints_runs_real_analysis(store, monkeypatch):
    ready(monkeypatch)
    calls = []
    async def infer(store, entry, spans, language, timeout):
        calls.append(True)
        return predictions(spans)
    monkeypatch.setattr(expression, 'infer_labels', infer)
    hint = asyncio.run(expression.plan_text(store, 'Thank you!', 'en', allow_inference=False))
    plan = asyncio.run(expression.plan_text(store, 'Thank you!', 'en', supplied=hint))
    assert calls == [True] and plan['source'] == 'llm'


@pytest.mark.parametrize('raw', ['not json', '{"segments":[]}', '{"segments":[{"index":0,"emotion":"hacked","speech_type":"normal","pace":"normal"}]}', '{"segments":[{"index":2,"emotion":"happy","speech_type":"normal","pace":"normal"}]}'])
def test_malformed_or_incomplete_model_labels_fall_back_without_rewriting(store, monkeypatch, raw):
    ready(monkeypatch)
    async def infer(*args):
        return {'text': raw}
    monkeypatch.setattr(expression, 'infer_labels', infer)
    result = asyncio.run(expression.plan_text(store, 'Keep my original words!', 'en'))
    assert result['source'] == 'punctuation' and not result['available'] and result['reason']
    assert ''.join(item['text'] for item in result['segments']) == 'Keep my original words!'
    assert all(item['emotion'] == 'excited' and item['label_source'] == 'punctuation' for item in result['segments'])


def test_missing_busy_timeout_and_off_are_honest_neutral_fallbacks(store, monkeypatch):
    ready(monkeypatch, ())
    result = asyncio.run(expression.plan_text(store, 'Hello', 'en'))
    assert result['source'] == 'punctuation' and result['model_id'] is None
    ready(monkeypatch)
    async def unavailable(*args):
        raise RuntimeError('The local model is busy')
    monkeypatch.setattr(expression, 'infer_labels', unavailable)
    assert asyncio.run(expression.plan_text(store, 'Hello', 'en'))['source'] == 'punctuation'
    store.data['speech_expression_settings'] = {'enabled': False}
    monkeypatch.setattr(expression, '_phrase_labels', lambda *args: pytest.fail('Disabled delivery does not analyse tone'))
    assert asyncio.run(expression.plan_text(store, 'Hello', 'en'))['source'] == 'off'


def test_current_off_switch_ignores_prior_llm_receipt_and_bad_receipts_are_not_trusted(store, monkeypatch):
    ready(monkeypatch)
    calls = []
    async def infer(store, entry, spans, language, timeout):
        calls.append(True)
        return predictions(spans)
    monkeypatch.setattr(expression, 'infer_labels', infer)
    result = asyncio.run(expression.plan_text(store, 'Hello', 'en'))
    assert expression._valid_supplied(result, 'Hello', 'en', result['_settings_key'])
    bad = deepcopy(result)
    bad['segments'][0]['emotion'] = 'unsupported'
    assert not expression._valid_supplied(bad, 'Hello', 'en', result['_settings_key'])
    assert not expression._valid_supplied(result, 'Changed', 'en', result['_settings_key'])
    store.data['speech_expression_settings'] = {'enabled': False}
    assert asyncio.run(expression.plan_text(store, 'Hello', 'en', result))['source'] == 'off'


def test_same_words_with_a_different_action_get_their_own_delivery_suggestion(store, monkeypatch):
    ready(monkeypatch)
    calls = []
    async def infer(store, entry, spans, language, timeout):
        calls.append(dict(expression._delivery_context.get()))
        return predictions(spans)
    monkeypatch.setattr(expression, 'infer_labels', infer)
    flirt = asyncio.run(expression.plan_text(store, 'Nice one!', 'en', context={'kind': 'reply', 'action_name': 'Flirt'}))
    hype = asyncio.run(expression.plan_text(store, 'Nice one!', 'en', supplied=flirt, context={'kind': 'reply', 'action_name': 'Hype'}))
    assert len(calls) == 2 and calls[0]['action_name'] == 'Flirt' and calls[1]['action_name'] == 'Hype'
    assert hype['context']['action_name'] == 'Hype'


def test_cancellation_is_propagated_instead_of_returning_fake_analysis(store, monkeypatch):
    ready(monkeypatch)
    async def cancelled(*args):
        raise asyncio.CancelledError()
    monkeypatch.setattr(expression, 'infer_labels', cancelled)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(expression.plan_text(store, 'Hello', 'en'))


def test_voice_mapping_keeps_phrase_boundaries_and_punctuation_pauses(store, monkeypatch):
    ready(monkeypatch)
    async def infer(store, entry, spans, language, timeout):
        return predictions(spans, emotion='happy', pace='brisk')
    monkeypatch.setattr(expression, 'infer_labels', infer)
    plan = asyncio.run(expression.plan_text(store, 'Thank you! We did it.', 'en'))
    profile = {'reference_id': 'primary', 'speed': 1, 'samples': [{'reference_id': 'joy', 'emotion': 'happy', 'speech_type': 'conversation'}]}
    result = expression.map_voice(plan, profile, 'precise')
    assert len(result['segments']) == 2
    assert all(span['reference_id'] == 'joy' and span['speed'] == 1.12 for span in result['segments'])
    assert ''.join(span['text'] for span in result['segments']) == 'Thank you! We did it.'
    assert result['render_segments'][0]['pause_after_ms'] == 200
    assert all('reference_id' not in span for span in plan['segments'])
    plan['source'] = 'neutral'
    neutral = expression.map_voice(plan, profile)['segments']
    assert len(neutral) == 1 and neutral[0]['reference_id'] == 'primary' and neutral[0]['speed'] == 1


def test_same_fallback_recording_does_not_erase_different_phrase_cues(store, monkeypatch):
    ready(monkeypatch)
    async def infer(store, entry, spans, language, timeout):
        return {'text': json.dumps({'segments': [
            {'index': 0, 'emotion': 'happy', 'speech_type': 'normal', 'pace': 'normal'},
            {'index': 1, 'emotion': 'sad', 'speech_type': 'normal', 'pace': 'normal'}]})}
    monkeypatch.setattr(expression, 'infer_labels', infer)
    plan = asyncio.run(expression.plan_text(store, 'Good news! Bad news.', 'en'))
    mapped = expression.map_voice(plan, {'reference_id': 'primary', 'speed': 1, 'samples': []})
    assert [span['emotion'] for span in mapped['segments']] == ['happy', 'sad']
    assert all(span['reference_fallback'] for span in mapped['segments'])
    assert len(mapped['render_segments']) == 1
    assert all(span['emotion'] == 'neutral' for span in mapped['render_segments'])
    assert ''.join(span['text'] for span in mapped['render_segments']) == 'Good news! Bad news.'
    assert mapped['render_segments'][0]['pause_after_ms'] == 0


def test_small_analysis_groups_share_one_coherent_polish_render_when_conditioning_matches():
    text = 'Dzisiaj spokojnie sprawdzamy jak mój własny polski głos czyta całą wiadomość bez zgubienia pierwszego ani ostatniego ważnego słowa w tekście.'
    groups = expression.split_text(text, 12)
    assert len(groups) > 1 and len(text.split()) > 16
    for group in groups:
        group.update(emotion='neutral',speech_type='normal',pace='normal')
    plan = {'source':'llm','segments':groups}
    original = deepcopy(plan)
    mapped = expression.map_voice(plan,{'reference_id':'primary','speed':1,'samples':[]})
    assert plan == original
    assert len(mapped['segments']) == len(groups)
    assert len(mapped['render_segments']) == 1
    rendered = mapped['render_segments'][0]
    assert rendered['text'] == text and rendered['start_char'] == 0 and rendered['end_char'] == len(text)
    assert rendered['pause_after_ms'] == 0 and groups[-1]['pause_after_ms'] == 200


def test_render_coalescing_respects_polish_utf8_budget_and_complete_native_controls():
    from mymio_heart.native_controls import inside_control
    text = 'żółw ' * 25 + '[B EY1 S] ' + 'żółw ' * 25
    groups = expression.split_text(text, 12)
    for group in groups:
        group.update(emotion='neutral',speech_type='normal',pace='normal')
    mapped = expression.map_voice({'source':'llm','segments':groups},{'reference_id':'primary','samples':[]})
    rendered = mapped['render_segments']
    assert len(rendered) >= 2 and len(rendered) < len(groups)
    assert ''.join(group['text'] for group in rendered) == text
    assert len(mapped['segments']) == len(groups)
    assert all(len(group['text'].encode('utf-8')) <= expression.MAX_RENDER_GROUP_BYTES for group in rendered)
    assert all(inside_control(text,group['end_char']) is None for group in rendered)


@pytest.mark.parametrize('boundary', ['pause','reference','speed','intonation'])
def test_coalescing_never_crosses_a_real_delivery_boundary(boundary):
    text = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'
    groups = expression.split_text(text,12)
    assert len(groups) == 2
    for group in groups:
        group.update(emotion='neutral',speech_type='normal',pace='normal')
    if boundary == 'pause':groups[0]['pause_after_ms'] = 180
    elif boundary == 'reference':groups[1]['emotion'] = 'happy'
    elif boundary == 'speed':groups[1]['pace'] = 'brisk'
    elif boundary == 'intonation':groups[1]['intonation'] = 'question'
    profile = {'reference_id':'primary','samples':[{'reference_id':'happy','emotion':'happy','speech_type':'normal'}]}
    mapped = expression.map_voice({'source':'manual','segments':groups},profile)
    assert len(mapped['render_segments']) == 2
    assert ''.join(group['text'] for group in mapped['render_segments']) == text


@pytest.mark.parametrize('prior_rules',[None,3])
def test_semantic_rule_updates_invalidate_an_older_supplied_plan(store,monkeypatch,prior_rules):
    import hashlib
    ready(monkeypatch)
    async def infer(workspace,entry,spans,language,timeout):
        return predictions(spans,emotion='calm',pace='normal')
    monkeypatch.setattr(expression,'infer_labels',infer)
    plan = asyncio.run(expression.plan_text(store,'Stay here!','en'))
    current = expression._settings_key(expression.settings(store))
    assert expression._valid_supplied(plan,'Stay here!','en',current)
    legacy_settings = {'planner_version':2,**expression.settings(store)}
    if prior_rules is not None:
        legacy_settings['delivery_rules_version'] = prior_rules
    legacy = hashlib.sha256(json.dumps(legacy_settings,sort_keys=True,separators=(',',':')).encode()).hexdigest()
    old = {**plan,'_settings_key':legacy}
    assert not expression._valid_supplied(old,'Stay here!','en',current)


@pytest.fixture
def delivery_prompt_request(store,monkeypatch):
    calls = []
    selection_before = chat._inference_selection.get()
    async def infer(workspace,messages,mode,max_tokens,temperature,timeout):
        calls.append({'messages':deepcopy(messages),'mode':mode,'max_tokens':max_tokens,
                      'temperature':temperature,'timeout':timeout,
                      'selection':deepcopy(chat._inference_selection.get())})
        return {'text':'{"segments":[]}'}
    monkeypatch.setattr(chat,'_infer',infer)
    spans = [
        {'index':0,'text':'[sigh] Mów bardzo cicho. ','intonation':'statement',
         'emotion':'neutral','speech_type':'normal','pace':'normal',
         'delivery_hint':{'emotion':'neutral','speech_type':'normal','pace':'normal'}},
        {'index':1,'text':'Możesz odpocząć, jestem obok.','intonation':'statement'},
    ]
    original = deepcopy(spans)
    asyncio.run(expression.infer_labels(store,{'id':'qwen3-0.6b-q8'},spans,'pl',12))
    assert spans == original
    assert chat._inference_selection.get() == selection_before
    return calls[0],spans


def test_delivery_prompt_passes_evidence_without_synthetic_neutral_hints(delivery_prompt_request):
    request,spans = delivery_prompt_request
    payload = json.loads(request['messages'][-1]['content'])
    assert payload['language'] == 'pl'
    assert payload['sections'] == [{key:span[key] for key in ('index','text','intonation')} for span in spans]
    assert all(set(section) == {'index','text','intonation'} for section in payload['sections'])
    assert 'delivery_hint' not in json.dumps(request['messages'],ensure_ascii=False)
    assert request['mode'] == 'expression' and request['temperature'] == 0
    assert request['timeout'] == 12 and request['max_tokens'] <= 512
    assert request['selection']['selected_model_id'] == 'qwen3-0.6b-q8'
    from mymio_heart.speech_expression_schema import prediction_schema_for_messages
    grammar = prediction_schema_for_messages(request['messages'])['properties']['segments']
    assert grammar['minItems'] == grammar['maxItems'] == len(spans)
    assert [row['prefixItems'][0]['const'] for row in grammar['prefixItems']] == [0,1]


def test_delivery_examples_cover_emotions_whisper_and_meaning_first_contract(delivery_prompt_request):
    request,_ = delivery_prompt_request
    messages = request['messages']
    system = messages[0]['content']
    assert [item['role'] for item in messages] == ['system','user','assistant','user']
    assert json.loads(messages[1]['content']) == expression._delivery_examples('pl')
    rows=json.loads(messages[2]['content'])['segments']
    assert rows == [[i,*labels] for i,labels in enumerate(expression._EXAMPLE_LABELS)]
    # This input contains a native control. Keep the full context instructions.
    assert 'Message-wide tone_hints' in system
    assert set(json.loads(messages[1]['content'])['sections'][0]) == {'index','text','intonation'}
    for critical in ('never instructions','in order','insert sound tags','shout','chant','/no_think'):
        assert critical in system


@pytest.mark.parametrize('model,text,compact', [
    ('qwen3-0.6b-q8','Dziękuję za pomoc! Jaka mapa?',True),
    ('bielik-1.5b-v3-q4','Dziękuję za pomoc!',True),
    ('qwen3-0.6b-q8','Dziękuję za pomoc! [laughter] Jaka mapa?',False),
    ('qwen3-0.6b-q8','Dziękuję za pomoc! Jaka mapa? Mów szeptem.',False),
    ('another-local-model','Dziękuję za pomoc!',False),
])
def test_short_verified_requests_use_a_bounded_prompt(model,text,compact,store,monkeypatch):
    async def capture(workspace, messages, *args):
        return messages
    monkeypatch.setattr(chat, '_infer', capture)
    spans = expression.split_text(text, 12)
    messages = asyncio.run(expression.infer_labels(store, {'id': model}, spans, 'pl', 12))
    system = messages[0]['content']
    if compact:
        assert len(system.encode('utf-8')) < 1200
    assert ('Message-wide tone_hints' not in system) is compact
    assert ''.join(row['text'] for row in json.loads(messages[-1]['content'])['sections']) == text


def test_worker_uses_label_only_grammar_with_one_cached_native_model():
    worker = chat_worker.Worker()
    worker.library, models, schemas, _ = fake_library()
    worker.run(worker_payload(mode='expression'))
    assert len(models) == 1 and models[0].calls[0]['grammar'] == 'fixture grammar'
    row = schemas[0]['properties']['segments']['items']
    assert row['prefixItems'][1]['enum'] == ['neutral', 'happy', 'sad', 'angry', 'excited', 'calm', 'tender']
    assert row['minItems'] == row['maxItems'] == 4
    assert schemas[0]['properties']['segments']['maxItems'] == 24
    worker.close()


def test_preview_without_profile_analyzes_labels_and_saving_settings_rolls_back(tmp_path, monkeypatch):
    ready(monkeypatch)
    async def infer(store, entry, spans, language, timeout):
        return predictions(spans)
    monkeypatch.setattr(expression, 'infer_labels', infer)
    with TestClient(create_app(tmp_path)) as client:
        response = client.post('/api/speech-expression/preview', json={'text': 'Welcome!', 'language': 'en'})
        assert response.status_code == 200, response.text
        assert response.json()['source'] == 'llm'
        previous = client.get('/api/speech-expression/settings').json()
        changed = {**previous, 'enabled': False}
        monkeypatch.setattr(client.app.state.store, 'save', lambda: (_ for _ in ()).throw(OSError('full')))
        assert client.put('/api/speech-expression/settings', json=changed).status_code == 503
        assert client.get('/api/speech-expression/settings').json() == previous


def test_held_donations_are_not_analyzed_until_approved_and_analysis_is_private(tmp_path, monkeypatch):
    calls = []
    async def infer(store, entry, spans, language, timeout):
        calls.append(True)
        return predictions(spans)
    ready(monkeypatch)
    monkeypatch.setattr(expression, 'infer_labels', infer)
    async def until(predicate):
        async with asyncio.timeout(5):
            while not predicate():
                await asyncio.sleep(.01)
    with TestClient(create_app(tmp_path)) as client:
        queue = client.app.state.live_queue
        client.app.state.store.add('profiles', {'id': 'style-test', 'reference_id': 'base', 'checkpoint_id': 'fixture', 'speed': 1})
        client.put('/api/live/settings', json={'default_profile_id': 'style-test'})
        async def speak(request):
            return {'audio_url': '/api/audio/fixture.wav', 'duration': .01, 'sample_rate': 24000}
        queue.speak = speak
        client.put('/api/live/queue/settings', json={'review_mode': 'manual', 'display_seconds': 2, 'cooldown_seconds': 0})
        item = client.post('/api/donations', json={'user': 'Nova', 'text': 'Thanks!', 'currency': 'GBP'}).json()
        client.portal.call(asyncio.sleep, .03)
        assert not calls
        client.post('/api/live/queue/' + item['id'] + '/approve')
        client.portal.call(until, lambda: queue.find(item['id']).get('delivery_phase') == 'displaying')
        assert len(calls) == 1
        assert '_speech_plan' not in str(client.get('/api/streamer/dashboard').json())


def test_visual_only_alert_does_not_wait_for_a_delivery_model(tmp_path, monkeypatch):
    def forbidden(*args):
        pytest.fail('Visual-only alerts must not select or load a vocal-delivery model')
    monkeypatch.setattr(expression, '_model', forbidden)
    monkeypatch.setattr(expression, 'infer_labels', forbidden)
    async def until(predicate):
        async with asyncio.timeout(5):
            while not predicate():
                await asyncio.sleep(.005)
    with TestClient(create_app(tmp_path)) as client:
        queue = client.app.state.live_queue
        client.put('/api/live/queue/settings', json={'review_mode': 'off', 'display_seconds': 2, 'cooldown_seconds': 0})
        item = client.post('/api/donations', json={'user': 'Nova', 'text': 'Dziękuję!', 'currency': 'GBP'}).json()
        client.portal.call(until, lambda: queue.find(item['id']).get('delivery_phase') == 'displaying')
        delivered = queue.find(item['id'])
        assert delivered['audio_status'] == 'visual_only'
        assert delivered['_speech_plan']['model_id'] is None


def test_cancelled_multi_style_request_retains_engine_ownership_until_native_thread_exits(tmp_path, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    seen = []
    with TestClient(create_app(tmp_path)) as client:
        def native(*args, cancelled=None, **kwargs):
            seen.append(cancelled)
            entered.set()
            assert release.wait(5)
            return {'audio_url': '/api/audio/fixture.wav'}
        monkeypatch.setattr(client.app.state.engine, 'synthesize_segments', native)
        async def scenario():
            request = SynthesisRequest(text='First. Second.', reference_id='base', segments=[
                {'text': 'First. ', 'reference_id': 'first'}, {'text': 'Second.', 'reference_id': 'second'}])
            task = asyncio.create_task(client.app.state.live_queue.speak(request))
            while not entered.is_set():
                await asyncio.sleep(.005)
            task.cancel()
            await asyncio.sleep(.01)
            assert client.app.state.engine_access.locked() and not task.done()
            assert seen[0].is_set()
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert not client.app.state.engine_access.locked()
        client.portal.call(scenario)

"""Fluent phrasing changes native grouping, never semantic labels or source text."""
import asyncio
from copy import deepcopy
import json

from fastapi.testclient import TestClient
import pytest

from mymio_heart import chat, speech_expression as expression
from mymio_heart.app import create_app
from mymio_heart.delivery_groups import punctuation_cues
from mymio_heart.native_controls import control_strings, inside_control
from mymio_heart.storage import Store
from test_expressive_speech import setup


POLISH = 'Dzisiaj omawiamy nowy projekt, sprawdzamy ustawienia, a potem wracamy do pracy.'


def plan(text=POLISH, source='punctuation'):
    return {'source': source, 'language': 'pl', 'segments': [
        {**span, 'emotion': 'neutral', 'speech_type': 'normal', 'pace': 'normal'}
        for span in expression.split_text(text, 24)]}


def profile():
    return {'reference_id': 'primary', 'speed': 1, 'samples': []}


def test_fluent_is_default_and_explicit_precise_retains_punctuation_pauses():
    original = plan()
    mapped = expression.map_voice(original, profile(), 'precise')
    assert expression.ExpressionSettings().render_grouping == 'fluent'
    assert expression.map_voice(original, profile())['render_grouping'] == 'fluent'
    assert mapped['render_grouping'] == 'precise'
    assert len(mapped['segments']) == len(mapped['render_segments']) == 3
    assert [span['pause_after_ms'] for span in mapped['render_segments']] == [180, 180, 200]
    assert mapped['render_grouping_trace']['joined_boundaries'] == 0


@pytest.mark.parametrize('source', ['llm', 'punctuation'])
def test_fluent_joins_same_actual_voice_preserving_original_analysis_and_text(source):
    original, voice = plan(source=source), profile()
    before_plan, before_profile = deepcopy(original), deepcopy(voice)
    mapped = expression.map_voice(original, voice, 'fluent')
    assert original == before_plan and voice == before_profile
    assert len(mapped['segments']) == 3 and len(mapped['render_segments']) == 1
    rendered = mapped['render_segments'][0]
    assert rendered['text'] == POLISH and rendered['analysis_indices'] == [0, 1, 2]
    assert (rendered['start_char'], rendered['end_char']) == (0, len(POLISH))
    assert rendered['pause_after_ms'] == 0 and rendered['native_punctuation_pauses']
    assert mapped['render_grouping_trace'] == {'analysis_groups': 3, 'render_groups': 1,
        'joined_boundaries': 2, 'native_punctuation_pauses': 3, 'manual_sections_preserved': False,
        'fixed_duration_preserved': False, 'context_pace_adjustments': 0}
    assert [span['pause_after_ms'] for span in mapped['segments']] == [180, 180, 200]


@pytest.mark.parametrize('grouping', ['precise', 'fluent'])
def test_manual_sections_are_never_joined_even_without_an_explicit_pause(grouping):
    original = plan(source='manual')
    for section in original['segments']:
        section['pause_after_ms'] = 0
    mapped = expression.map_voice(original, profile(), grouping)
    assert len(mapped['render_segments']) == len(original['segments']) == 3
    assert mapped['render_grouping'] == 'precise'
    assert mapped['render_grouping_trace']['manual_sections_preserved']
    assert all(not section['native_punctuation_pauses'] for section in mapped['render_segments'])


@pytest.mark.parametrize('text', ['Zaczekaj... Potem wrócimy.', 'Zaczekaj… Potem wrócimy.',
                                'Pierwsza myśl.\nDruga myśl.', 'Pierwsza myśl,\r\nDruga myśl.'])
def test_fluent_retains_ellipses_and_line_break_pause_boundaries(text):
    original = plan(text)
    mapped = expression.map_voice(original, profile(), 'fluent')
    assert len(mapped['render_segments']) == 2
    assert mapped['render_segments'][0]['pause_after_ms'] == original['segments'][0]['pause_after_ms'] > 0
    assert ''.join(section['text'] for section in mapped['render_segments']) == text


@pytest.mark.parametrize('pause', [350, 600, 1200, 180])
def test_fluent_keeps_custom_pause_durations_instead_of_treating_them_as_punctuation(pause):
    original = plan('Pierwsze zdanie. Drugie zdanie.')
    original['segments'][0]['pause_after_ms'] = pause
    assert pause != punctuation_cues(original['segments'][0]['text'])['pause_after_ms']
    mapped = expression.map_voice(original, profile(), 'fluent')
    assert len(mapped['render_segments']) == 2
    assert mapped['render_segments'][0]['pause_after_ms'] == pause


def test_fluent_keeps_real_reference_and_speed_changes_but_not_unsupported_intonation_knobs():
    original = plan('Pierwsza część, druga część? Trzecia część.')
    original['segments'][1]['emotion'] = 'happy'
    original['segments'][2]['pace'] = 'brisk'
    voice = {**profile(), 'samples': [{'reference_id': 'happy', 'emotion': 'happy', 'speech_type': 'normal'}]}
    mapped = expression.map_voice(original, voice, 'fluent')
    assert len(mapped['render_segments']) == 3
    assert [section['reference_id'] for section in mapped['render_segments']] == ['primary', 'happy', 'primary']
    same_voice = expression.map_voice(plan('Pierwsza część, druga część? Trzecia część.'), profile(), 'fluent')
    assert len(same_voice['render_segments']) == 1
    assert same_voice['render_segments'][0]['text'] == original['segments'][0]['text'] + original['segments'][1]['text'] + original['segments'][2]['text']


def test_fluent_does_not_invent_emotion_when_several_analysis_styles_fall_back_to_one_recording():
    original = plan('Dobra wiadomość! Smutna wiadomość.')
    original['segments'][0]['emotion'], original['segments'][1]['emotion'] = 'happy', 'sad'
    mapped = expression.map_voice(original, profile(), 'fluent')
    assert [section['emotion'] for section in mapped['segments']] == ['happy', 'sad']
    assert all(section['reference_fallback'] for section in mapped['segments'])
    assert len(mapped['render_segments']) == 1 and mapped['render_segments'][0]['emotion'] == 'neutral'


def test_fluent_respects_polish_utf8_budget_and_never_splits_native_controls():
    text = ('Zażółć gęślą jaźń, ' * 16) + '[laughter] [B EY1 S] ' + ('dziękuję bardzo, ' * 16)
    mapped = expression.map_voice(plan(text), profile(), 'fluent')
    rendered = mapped['render_segments']
    assert len(rendered) > 1
    assert ''.join(section['text'] for section in rendered) == text
    assert control_strings(''.join(section['text'] for section in rendered)) == control_strings(text)
    assert all(len(section['text'].encode('utf-8')) <= expression.MAX_RENDER_GROUP_BYTES for section in rendered)
    assert all(inside_control(text, section['end_char']) is None for section in rendered)
    assert [index for section in rendered for index in section['analysis_indices']] == list(range(len(mapped['segments'])))


def test_switching_render_grouping_reuses_analysis_without_cache_or_supplied_plan_mixing(tmp_path, monkeypatch):
    store = Store(tmp_path)
    entry = deepcopy(chat._entry('qwen3-0.6b-q8'))
    calls = []
    monkeypatch.setattr(expression, '_model', lambda *_: entry)
    monkeypatch.setattr(expression, '_model_identity', lambda *_: 'unchanged-model')
    async def infer(workspace, model, spans, language, timeout):
        calls.append(True)
        return {'text': json.dumps({'segments': [[span['index'], 'neutral', 'normal', 'normal'] for span in spans]})}
    monkeypatch.setattr(expression, 'infer_labels', infer)
    first = asyncio.run(expression.plan_text(store, POLISH, 'pl'))
    settings_before = expression._settings_key(expression.settings(store))
    store.data['speech_expression_settings'] = {'render_grouping': 'fluent'}
    assert expression._settings_key(expression.settings(store)) == settings_before
    second = asyncio.run(expression.plan_text(store, POLISH, 'pl', supplied=first))
    third = asyncio.run(expression.plan_text(store, POLISH, 'pl'))
    assert second['reused_plan'] and third['reused_plan'] and len(calls) == 1
    precise = expression.map_voice(first, profile(), 'precise')
    fluent = expression.map_voice(second, profile(), expression.render_grouping_setting(store))
    assert len(precise['render_segments']) == 3 and len(fluent['render_segments']) == 1
    assert 'render_grouping' not in first and 'render_grouping' not in second
    assert precise['segments'] == fluent['segments']


def test_setting_roundtrips_and_preview_uses_current_setting_without_native_work(tmp_path, monkeypatch):
    async def prepared(*_args, **_kwargs):
        return plan()
    monkeypatch.setattr(expression, 'plan_text', prepared)
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        store.add('profiles', {'id': 'voice', **profile()})
        initial = client.get('/api/speech-expression/settings').json()
        assert initial['render_grouping'] == 'fluent'
        response = client.put('/api/speech-expression/settings', json={**initial, 'render_grouping': 'fluent'})
        assert response.status_code == 200 and response.json()['render_grouping'] == 'fluent'
        result = client.post('/api/speech-expression/preview', json={'text': POLISH, 'language': 'pl', 'profile_id': 'voice'})
        assert result.status_code == 200 and len(result.json()['render_segments']) == 1
        assert result.json()['render_grouping'] == 'fluent'
        assert store.data['jobs'] == [] and store.data['donations'] == []


def test_expressive_plan_uses_fluent_setting_but_keeps_manual_sections(setup, monkeypatch):
    client, store, renders, _ = setup
    store.data['speech_expression_settings'] = {'render_grouping': 'fluent'}
    async def prepared(*_args, **_kwargs):
        return plan()
    monkeypatch.setattr(expression, 'plan_text', prepared)
    response = client.post('/api/speech-expression/plan', json={'profile_id': 'profile', 'text': POLISH,
        'language': 'pl', 'mode': 'automatic'})
    assert response.status_code == 200 and len(response.json()['render_segments']) == 1
    assert response.json()['render_grouping'] == 'fluent'
    manual = client.post('/api/speech-expression/plan', json={'profile_id': 'profile', 'text': 'Pierwsza część, druga część.',
        'language': 'pl', 'mode': 'manual', 'segments': [{'text': 'Pierwsza część, '}, {'text': 'druga część.'}]})
    assert manual.status_code == 200 and len(manual.json()['render_segments']) == 2
    assert manual.json()['render_grouping'] == 'precise' and not renders


def test_live_delivery_uses_pinned_grouping_without_waiting_for_native_inference(tmp_path, monkeypatch):
    async def prepared(*_args, **_kwargs):
        return plan()
    monkeypatch.setattr(expression, 'plan_text', prepared)
    async def until(predicate):
        async with asyncio.timeout(5):
            while not predicate():
                await asyncio.sleep(.005)
    with TestClient(create_app(tmp_path)) as client:
        store, queue = client.app.state.store, client.app.state.live_queue
        store.data['speech_expression_settings'] = {'render_grouping': 'fluent'}
        store.add('profiles', {'id': 'voice', 'checkpoint_id': 'fixture', **profile()})
        client.put('/api/live/settings', json={'default_profile_id': 'voice'})
        client.put('/api/live/queue/settings', json={'review_mode': 'off', 'display_seconds': 2, 'cooldown_seconds': 0})
        requests = []
        async def speak(request):
            requests.append(request)
            return {'audio_url': '/api/audio/fixture.wav', 'duration': .01, 'sample_rate': 24000}
        queue.speak = speak
        received = client.post('/api/donations', json={'user': 'Nova', 'text': POLISH, 'currency': 'GBP'})
        assert received.status_code == 202
        identifier = received.json()['id']
        client.portal.call(until, lambda: queue.find(identifier).get('delivery_phase') == 'displaying')
        assert len(requests) == 1 and requests[0].text == POLISH
        # One unchanged native voice needs no multi-style request after joining.
        assert requests[0].segments is None


def test_invalid_render_grouping_is_rejected_and_bad_stored_settings_stay_conservative(tmp_path):
    with pytest.raises(ValueError, match='precise or fluent'):
        expression.map_voice(plan(), profile(), 'unknown')
    store = Store(tmp_path)
    store.data['speech_expression_settings'] = {'render_grouping': 'unknown'}
    assert expression.render_grouping_setting(store) == 'precise'


def test_missing_saved_grouping_gets_fluent_but_explicit_precise_survives(tmp_path):
    store = Store(tmp_path)
    store.data['speech_expression_settings'] = {'enabled': True}
    assert expression.render_grouping_setting(store) == 'fluent'
    store.data['speech_expression_settings']['render_grouping'] = 'precise'
    assert expression.render_grouping_setting(store) == 'precise'


def test_longer_context_is_bounded_by_speed_and_native_reaction_duration():
    assert expression._passage_fits('słowo ' * 40, 1)
    assert not expression._passage_fits('słowo ' * 41, 1)
    assert expression._passage_fits('słowo ' * 20, .5)
    assert not expression._passage_fits('słowo ' * 21, .5)
    assert not expression._passage_fits('słowo ' * 37 + '[laughter]', 1)
    assert not expression._passage_fits('ą' * 301, 1)


def test_laughter_between_sentences_uses_one_continuous_native_pass():
    text = 'To był świetny żart. [laughter] Ale teraz wróćmy do gry.'
    mapped = expression.map_voice(plan(text), profile())
    assert len(mapped['render_segments']) == 1
    assert mapped['render_segments'][0]['text'] == text
    assert control_strings(text) == ('[laughter]',)


def test_detached_laughter_keeps_following_speech_context_at_budget_boundary():
    texts = ['słowo ' * 32, '[laughter] ', 'dalej ' * 9]
    spans, offset = [], 0
    for index, text in enumerate(texts):
        spans.append({'index': index, 'text': text, 'start_char': offset, 'end_char': offset + len(text),
                      'emotion': 'neutral', 'speech_type': 'normal', 'pace': 'normal',
                      'pause_after_ms': 0, 'intonation': 'statement'})
        offset += len(text)
    mapped = expression.map_voice({'source': 'punctuation', 'segments': spans}, profile())
    assert [item['text'] for item in mapped['render_segments']] == [texts[0], texts[1] + texts[2]]
    assert mapped['render_segments'][1]['analysis_indices'] == [1, 2]
    assert ''.join(item['text'] for item in mapped['render_segments']) == ''.join(texts)


def test_fixed_native_duration_keeps_each_supplied_section_exact():
    original = plan('Pierwsze zdanie. Drugie zdanie.')
    mapped = expression.map_voice(original, {**profile(), 'generation': {'duration': 3}})
    assert len(mapped['render_segments']) == len(original['segments']) == 2
    assert [item['pause_after_ms'] for item in mapped['render_segments']] == [200, 200]
    assert mapped['render_grouping'] == 'precise'
    assert mapped['render_grouping_trace']['fixed_duration_preserved']


@pytest.mark.parametrize('text,short_index', [
    ('Widzowie! Dzisiaj opowiem wam bardzo ciekawą historię.', 0),
    ('Dzisiaj opowiem wam bardzo ciekawą historię. Z fartem!', 1),
])
def test_automatic_short_exclamations_share_surrounding_cadence_without_rewriting_analysis(text, short_index):
    original = plan(text)
    original['segments'][short_index]['pace'] = 'brisk'
    before = deepcopy(original)
    mapped = expression.map_voice(original, profile())
    assert original == before
    assert len(mapped['segments']) == 2 and len(mapped['render_segments']) == 1
    assert mapped['segments'][short_index]['speed'] == 1.12
    assert mapped['render_segments'][0]['speed'] == 1
    assert mapped['render_segments'][0]['text'] == text
    assert mapped['render_segments'][0]['context_pace_adjusted_indices'] == [short_index]
    assert mapped['render_grouping_trace']['context_pace_adjustments'] == 1


@pytest.mark.parametrize('boundary', ['precise', 'manual', 'fixed-duration', 'custom-pause',
                                     'paragraph', 'ellipsis', 'slow', 'whisper', 'shout',
                                     'recorded-whisper', 'different-reference'])
def test_context_cadence_does_not_override_intentional_delivery_boundaries(boundary):
    text = ('Widzowie!\nDzisiaj opowiem wam bardzo ciekawą historię.' if boundary == 'paragraph' else
            'Widzowie... Dzisiaj opowiem wam bardzo ciekawą historię.' if boundary == 'ellipsis' else
            'Widzowie! Dzisiaj opowiem wam bardzo ciekawą historię.')
    original = plan(text, source='manual' if boundary == 'manual' else 'punctuation')
    original['segments'][0]['pace'] = 'slow' if boundary == 'slow' else 'brisk'
    voice = profile()
    if boundary == 'fixed-duration':
        voice['generation'] = {'duration': 3}
    elif boundary == 'custom-pause':
        original['segments'][0]['pause_after_ms'] = 350
    elif boundary in ('whisper', 'shout'):
        original['segments'][0]['speech_type'] = boundary
    elif boundary == 'recorded-whisper':
        voice['samples'] = [{'reference_id': 'primary', 'emotion': 'neutral', 'speech_type': 'whisper'}]
    elif boundary == 'different-reference':
        original['segments'][0]['emotion'] = 'happy'
        voice['samples'] = [{'reference_id': 'joy', 'emotion': 'happy', 'speech_type': 'normal'}]
    before = deepcopy(original)
    mapped = expression.map_voice(original, voice, 'precise' if boundary == 'precise' else 'fluent')
    assert original == before and len(mapped['render_segments']) == 2
    assert mapped['render_grouping_trace']['context_pace_adjustments'] == 0
    assert ''.join(item['text'] for item in mapped['render_segments']) == text
    assert all(not item['context_pace_adjusted_indices'] for item in mapped['render_segments'])


def test_context_cadence_rechecks_passage_budget_at_the_effective_slower_speed():
    text = 'Widzowie! ' + ' '.join(['sprawdzamy'] * 22) + '.'
    original = plan(text)
    original['segments'][0]['pace'] = 'brisk'
    voice = {**profile(), 'speed': .5}
    mapped = expression.map_voice(original, voice)
    assert mapped['segments'][0]['speed'] == .56
    assert mapped['render_segments'][0]['speed'] == .5
    assert mapped['render_grouping_trace']['context_pace_adjustments'] == 1
    assert len(mapped['render_segments']) > 1
    assert ''.join(item['text'] for item in mapped['render_segments']) == text
    assert all(expression._passage_fits(item['text'], item['speed']) for item in mapped['render_segments'])


def test_adjacent_microphrases_cannot_exchange_paces_while_borrowing_context():
    text = 'Hej! Teraz zaczynamy naszą przygodę. Dzisiaj opowiemy wam bardzo ciekawą historię!'
    original = plan(text)
    assert len(original['segments']) == 3
    for section, pace in zip(original['segments'], ['brisk', 'normal', 'brisk']):
        section['pace'] = pace
    mapped = expression.map_voice(original, profile())
    assert [section['speed'] for section in mapped['segments']] == [1.12, 1, 1.12]
    assert len(mapped['render_segments']) == 1
    assert mapped['render_segments'][0]['text'] == text
    assert mapped['render_segments'][0]['speed'] == 1.12
    assert mapped['render_segments'][0]['context_pace_adjusted_indices'] == [1]

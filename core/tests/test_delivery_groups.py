"""Protect complete multilingual text across analysis, sample mapping and TTS IPC."""
import asyncio
from copy import deepcopy
import json

import pytest
import regex

from mymio_heart import chat, speech_expression as expression
from mymio_heart.delivery_groups import punctuation_cues, split_groups
from mymio_heart.expressive_speech import _native_segments, timeline_sections
from mymio_heart.schemas import ScriptBlock, SynthesisRequest
from mymio_heart.storage import Store


@pytest.mark.parametrize('text', [
    '  We won! How are you? Wait, I need a moment... Thank you.  ',
    '  Wygraliśmy! Jak się masz? Poczekaj, potrzebuję chwili... Dziękuję.  ',
    '  Wir haben gewonnen! Wie geht es dir? Warte, einen Moment... Danke.  ',
    '  Nous avons gagné ! Comment vas-tu ? Attends, un instant... Merci.  ',
    '  Abbiamo vinto! Come stai? Aspetta, un momento... Grazie.  ',
    '  Vi vann! Hur mår du? Vänta, ett ögonblick... Tack.  ',
    '  ¡Ganamos! ¿Cómo estás? Espera, un momento... Gracias.  ',
])
def test_small_phrases_preserve_every_character_in_all_seven_languages(text):
    groups = split_groups(text)
    assert len(groups) >= 5
    assert ''.join(item['text'] for item in groups) == text
    assert any(item['intonation'] == 'exclamation' for item in groups)
    assert any(item['intonation'] == 'question' for item in groups)
    assert any(item['pause_after_ms'] == 180 for item in groups)
    assert any(item['pause_after_ms'] == 480 for item in groups)
    for item in groups:
        assert text[item['start_char']:item['end_char']] == item['text']


@pytest.mark.parametrize('maximum', [1, 4, 12, 24])
def test_group_limit_balances_complete_tail_and_preserves_graphemes(maximum):
    text = '  ' + 'Znak e\u0301 👩‍👩‍👧‍👦 jest cały! ' * 60 + 'Ostatnie słowo.  '
    groups = split_groups(text, maximum)
    boundaries = {0, *(match.end() for match in regex.finditer(r'\X', text))}
    assert len(groups) == maximum
    assert ''.join(item['text'] for item in groups) == text
    assert all(item['start_char'] in boundaries and item['end_char'] in boundaries for item in groups)
    assert groups[-1]['text'].endswith('Ostatnie słowo.  ')
    if maximum > 1:
        assert max(len(item['text']) for item in groups) < len(text) / 2


def test_long_unpunctuated_message_gets_small_word_groups_without_losing_prefix():
    text = 'Opening words ' + ' '.join('word' + str(i) for i in range(79)) + ' closing words'
    groups = split_groups(text)
    assert len(groups) > 4
    assert all(4 <= len(item['text'].split()) <= 10 for item in groups)
    assert groups[0]['text'].startswith('Opening words')
    assert ''.join(item['text'] for item in groups) == text


def test_numeric_and_url_separators_are_kept_inside_a_phrase():
    text = 'Read 1,000 at 12:30 and 3.14 from https://example.com today.'
    groups = split_groups(text)
    assert ''.join(item['text'] for item in groups) == text
    assert all('1,' != item['text'].strip()[-2:] for item in groups)
    assert any('12:30' in item['text'] for item in groups)
    assert any('https://example.com' in item['text'] for item in groups)


@pytest.mark.parametrize('text,intonation,pause', [
    ('Really?! ” ', 'question', 240), ('Wait... ', 'statement', 480),
    ('Poczekaj…', 'statement', 480), ('Hej, ', 'statement', 180),
    ('Wow!', 'exclamation', 200), ('Next clause; ', 'statement', 260),
])
def test_punctuation_cues_are_explicit_not_invented_native_emotion_controls(text, intonation, pause):
    assert punctuation_cues(text) == {'intonation': intonation, 'pause_after_ms': pause}


def profile():
    return {'reference_id': 'everyday', 'speed': 1, 'samples': [
        {'reference_id': 'everyday', 'emotion': 'neutral', 'speech_type': 'normal'},
        {'reference_id': 'excited', 'emotion': 'excited', 'speech_type': 'normal'},
        {'reference_id': 'angry', 'emotion': 'angry', 'speech_type': 'normal'},
    ]}


def test_missing_model_uses_punctuation_and_records_what_was_actually_available(tmp_path, monkeypatch):
    store = Store(tmp_path)
    monkeypatch.setattr(expression, '_model', lambda *args: None)
    text = 'Wygraliśmy! Jak mozna! Jak się masz? Poczekaj, zaraz...'
    plan = asyncio.run(expression.plan_text(store, text, 'pl'))
    mapped = expression.map_voice(plan, profile(), 'precise')
    assert plan['source'] == 'punctuation' and not plan['available'] and plan['reason']
    assert [item['reference_id'] for item in mapped['segments'][:2]] == ['excited', 'angry']
    question = mapped['segments'][2]
    assert question['intonation'] == 'question' and question['speech_type'] == 'conversation'
    assert question['reference_speech_type'] == 'normal' and question['reference_fallback']
    native = _native_segments(mapped['render_segments'])
    request = SynthesisRequest(text=text, reference_id='everyday', segments=native)
    assert ''.join(item.text for item in request.segments) == text
    assert request.segments[3].pause_after_ms == 180
    assert request.segments[-1].pause_after_ms == 480
    store.data['speech_expression_settings'] = {'enabled': False}
    off = expression.map_voice(asyncio.run(expression.plan_text(store, text, 'pl')), profile())
    assert off['source'] == 'off' and len(off['render_segments']) == 1
    assert off['render_segments'][0]['reference_id'] == 'everyday'


def test_compact_model_rows_keep_word_groups_and_explicit_semantic_labels(tmp_path, monkeypatch):
    store = Store(tmp_path)
    monkeypatch.setattr(expression, '_model', lambda *args: {'id': 'tiny'})
    async def infer(store, entry, spans, language, timeout):
        return {'text': json.dumps({'segments': [[item['index'], 'angry' if item['index'] == 0 else 'calm', 'normal', 'normal'] for item in spans]})}
    monkeypatch.setattr(expression, 'infer_labels', infer)
    plan = asyncio.run(expression.plan_text(store, 'Stop doing that! You can relax, breathe slowly...', 'en'))
    assert plan['source'] == 'llm' and plan['available'] and plan['planner_version'] == 2
    assert plan['segments'][0]['emotion'] == 'angry'
    assert plan['segments'][0]['pace'] == 'normal'
    assert plan['segments'][-1]['emotion'] == 'calm' and plan['segments'][-1]['pace'] == 'normal'
    assert plan['segments'][0]['pause_after_ms'] == 200
    assert plan['segments'][-1]['pause_after_ms'] == 480
    assert ''.join(item['text'] for item in plan['segments']) == 'Stop doing that! You can relax, breathe slowly...'
    bad = deepcopy(plan)
    bad['segments'][0]['index'] = 1
    assert not expression._valid_supplied(bad, 'Stop doing that! You can relax, breathe slowly...', 'en', plan['_settings_key'])


@pytest.mark.parametrize('rows', [
    [[0, 'happy', 'normal']], [[True, 'happy', 'normal', 'normal']],
    [[0, 'invented', 'normal', 'normal']], [[1, 'happy', 'normal', 'normal']],
    [[0, 'happy', 'normal', 'normal'], [0, 'sad', 'normal', 'normal']],
])
def test_malformed_compact_output_never_drops_or_rewrites_source_words(tmp_path, monkeypatch, rows):
    store = Store(tmp_path)
    monkeypatch.setattr(expression, '_model', lambda *args: {'id': 'tiny'})
    async def infer(*args):
        return {'text': json.dumps({'segments': rows})}
    monkeypatch.setattr(expression, 'infer_labels', infer)
    plan = asyncio.run(expression.plan_text(store, 'Opening words and ending words!', 'en'))
    assert plan['source'] == 'punctuation'
    assert ''.join(item['text'] for item in plan['segments']) == 'Opening words and ending words!'


def test_timeline_split_does_not_move_a_future_comma_pause_into_an_earlier_block():
    text = 'First words and more, then the rest.'
    groups = split_groups(text)
    for item in groups:
        item.update(reference_id='voice', emotion='neutral', speech_type='normal', speed=1)
    blocks = [ScriptBlock(id='one', text='First words'), ScriptBlock(id='two', text='and more, then the rest.')]
    result = timeline_sections(text, blocks, groups)
    assert result[0]['segments'][0]['pause_after_ms'] == 0
    assert result[1]['segments'][0]['pause_after_ms'] == 180
    assert result[1]['segments'][-1]['pause_after_ms'] == 200


@pytest.mark.parametrize('text,emotion', [
    ('Thank you for your support.', 'happy'), ('Dziękuję za wsparcie.', 'happy'),
    ('Danke für deine Unterstützung.', 'happy'), ('Merci pour ton soutien.', 'happy'),
    ('Grazie per il sostegno.', 'happy'), ('Tack för stödet.', 'happy'), ('Gracias por tu apoyo.', 'happy'),
    ('Znowu oszukujesz!', 'angry'), ('To mnie wkurza!', 'angry'),
    ('I am excited!', 'excited'), ('I am not angry!', 'excited'),
])
def test_obvious_delivery_cues_constrain_tiny_model_neutral_or_excited_bias(text, emotion):
    from mymio_heart.delivery_groups import punctuation_labels
    span = split_groups(text)[0]
    assert punctuation_labels(span, {'emotion': 'neutral', 'speech_type': 'normal', 'pace': 'normal'})['emotion'] == emotion


@pytest.mark.parametrize('text', [
    'My father has died!', 'Zmarł mój tata!', 'Meine Mutter ist gestorben!',
    'Mon père est mort !', 'Mio padre è morto!', 'Min pappa har dött!',
    'Mi padre ha muerto!',
])
@pytest.mark.parametrize('model_emotion', [None, 'neutral', 'excited'])
def test_clear_bereavement_never_selects_celebratory_delivery(text, model_emotion):
    from mymio_heart.delivery_groups import punctuation_labels
    span = split_groups(text)[0]
    labels = None if model_emotion is None else {'emotion':model_emotion, 'speech_type':'normal', 'pace':'normal'}
    result = punctuation_labels(span, labels)
    assert result['emotion'] == 'sad'
    assert result['pace'] == 'normal'
    assert span['text'] == text and span['pause_after_ms'] == 200


@pytest.mark.parametrize('text', [
    'I am having a panic attack!', 'Mam atak paniki!', 'Ich habe eine Panikattacke!',
    'Je fais une crise de panique !', 'Ho un attacco di panico!',
    'Jag har panik!', 'Tengo un ataque de pánico!',
])
@pytest.mark.parametrize('model_emotion', [None, 'excited'])
def test_literal_panic_does_not_become_excitement(text, model_emotion):
    from mymio_heart.delivery_groups import punctuation_labels
    span = split_groups(text)[0]
    labels = None if model_emotion is None else {'emotion':model_emotion, 'speech_type':'normal', 'pace':'normal'}
    result = punctuation_labels(span, labels)
    assert result['emotion'] == 'neutral' and result['pace'] == 'normal'
    assert span['text'] == text


@pytest.mark.parametrize('emotion', ['sad','calm','tender','excited'])
@pytest.mark.parametrize('pace', ['normal','slow'])
@pytest.mark.parametrize('punctuation', ['!', '...'])
def test_punctuation_preserves_semantic_model_pace(emotion, pace, punctuation):
    from mymio_heart.delivery_groups import punctuation_labels
    labels = {'emotion':emotion, 'speech_type':'normal', 'pace':pace}
    before = deepcopy(labels)
    span = split_groups('Please stay' + punctuation)[0]
    result = punctuation_labels(span, labels)
    assert result['pace'] == pace
    assert labels == before
    assert span['pause_after_ms'] == (200 if punctuation == '!' else 480)


@pytest.mark.parametrize('text', [
    'My father has not died!', 'Mój tata nie zmarł!', 'Mein Vater ist nicht gestorben!',
    'Mon père arrive !', 'Mio padre è vivo!', 'Min pappa lever!', 'Mi padre está vivo!',
])
def test_narrow_grief_guard_does_not_guess_from_family_or_negated_loss(text):
    from mymio_heart.delivery_groups import punctuation_labels
    assert punctuation_labels(split_groups(text)[0])['emotion'] == 'excited'


@pytest.mark.parametrize('text', [
    'Nie zmarł mój tata!', 'Dobrze, że nie zmarł mój tata!',
    'Nie zmarła moja mama!', 'Nie "zmarł mój tata"!',
    'Not "my father has died"!', 'Non "mio padre è morto"!',
    'No "mi padre ha muerto"!', 'Nicht "mein Vater ist gestorben"!',
    'Inte "min pappa har dött"!', 'Pas «mon père est mort» !',
])
def test_directly_negated_grief_never_overrides_semantic_positive_delivery(text):
    from mymio_heart.delivery_groups import punctuation_labels
    labels = {'emotion':'happy','speech_type':'normal','pace':'normal'}
    for span in split_groups(text):
        result = punctuation_labels(span,labels)
        assert result['emotion'] == 'happy' and result['pace'] == 'normal'
    assert ''.join(span['text'] for span in split_groups(text)) == text


@pytest.mark.parametrize('text', [
    'Nie mam atak paniki!', 'Nie mam ataku paniki!', 'Na szczęście nie mam atak paniki!',
    'Not "I am having a panic attack"!', 'I am not having a panic attack!',
    'Non ho un attacco di panico!', 'No tengo un ataque de pánico!',
    'Nicht "ich habe eine Panikattacke"!', 'Inte "jag har panik"!',
    'Pas «je fais une crise de panique» !', 'Je ne fais pas une crise de panique !',
])
def test_directly_negated_panic_does_not_suppress_semantic_positive_delivery(text):
    from mymio_heart.delivery_groups import punctuation_labels
    labels = {'emotion':'happy','speech_type':'normal','pace':'normal'}
    for span in split_groups(text):
        assert punctuation_labels(span,labels)['emotion'] == 'happy'


@pytest.mark.parametrize('text,emotion', [
    ('Zmarł mój tata!', 'sad'), ('Mój tata nie żyje!', 'sad'),
    ('No, my father has died!', 'sad'), ('Nie, zmarł mój tata!', 'sad'),
    ('Nie. Zmarł mój tata!', 'sad'), ('"Zmarł mój tata!"', 'sad'),
    ('No, tengo un ataque de pánico!', 'neutral'), ('Mam atak paniki!', 'neutral'),
])
def test_a_separate_negation_or_an_affirmative_quotation_does_not_hide_literal_distress(text,emotion):
    from mymio_heart.delivery_groups import punctuation_labels
    labels = {'emotion':'happy','speech_type':'normal','pace':'normal'}
    # The final source group contains the affirmative statement; a negated
    # preceding answer or sentence must not suppress its literal meaning.
    assert punctuation_labels(split_groups(text)[-1],labels)['emotion'] == emotion
    # A bounded planner may combine clauses; check that the literal predicate
    # still scopes its negation locally even without separate source groups.
    assert punctuation_labels({'text':text,'intonation':'exclamation'},labels)['emotion'] == emotion


def test_negated_first_cue_does_not_hide_a_later_affirmative_cue_in_the_same_group():
    from mymio_heart.delivery_groups import punctuation_labels
    text = 'Nie zmarł mój tata ale zmarła moja mama!'
    labels = {'emotion':'happy','speech_type':'normal','pace':'normal'}
    assert punctuation_labels({'text':text,'intonation':'exclamation'},labels)['emotion'] == 'sad'


@pytest.mark.parametrize('text', ['Chant with me!', 'Skanduj razem!', 'Skandiere mit mir!',
                                 'Scande avec moi !', 'Scandisci con me!', 'Skandera med mig!', 'Corea conmigo.'])
def test_explicit_spoken_chant_requests_route_to_the_recorded_delivery(text):
    from mymio_heart.delivery_groups import punctuation_labels
    assert punctuation_labels(split_groups(text)[0])['speech_type'] == 'chant'


@pytest.mark.parametrize('text', ['The crowd cheered.', 'Nie skanduj.', 'Chant is a word.',
                                 'Skandera inte.', 'Corea del Sur.', 'Scande pas.'])
def test_mentions_and_negations_do_not_request_a_spoken_chant(text):
    from mymio_heart.delivery_groups import punctuation_labels
    assert punctuation_labels(split_groups(text)[0])['speech_type'] != 'chant'

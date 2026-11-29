import wave

import pytest

from mymio_heart.engine import SpeechEngine
from mymio_heart.speech_traits import TraitContext, allow_trait_text, plan_passage
from mymio_heart.storage import Store


def rule(kind, **changes):
    return {'kind': kind, 'language': 'pl', 'strength': 100, **changes}


def plan(text, *rules, **options):
    return plan_passage(text, 'take', TraitContext(rules, 'pl', 42, frozenset(('take', 'alternate'))), **options)


def test_polish_r_respects_sibilants_native_tags_case_and_opaque_words():
    source = 'Rower, rzeka, przy, marznąć, RAMA, łaska. @rower #rower [laughter] https://rower.pl'
    result = plan(source, rule('rhotacism'))
    assert result.passages[0].text == 'Łoweł, rzeka, przy, małznąć, ŁAMA, łaska. @rower #rower [laughter] https://rower.pl'
    assert result.receipt == {'applied': ['rhotacism'], 'skipped': [], 'rewritten': True}


@pytest.mark.parametrize('kind,word,spoken', [
    ('articulation', 'kawa', 'tawa'), ('phonological', 'kawa', 'tawa'),
    ('lisping', 'kasa', 'kasza'), ('lambdacism', 'lampa', 'jampa'),
])
def test_explicit_approved_word_aliases(kind, word, spoken):
    assert plan(f'To {word}.', rule(kind, find=word, replacement=spoken)).passages[0].text == f'To {spoken}.'


def test_custom_terms_may_include_digits_and_unicode_composition():
    rules = (rule('articulation', find='Kr0piak', replacement='Kropiak'), rule('rhotacism'))
    result = plan('Kr0piak ma rower.', *rules)
    assert result.passages[0].text == 'Kropiak ma łoweł.'
    assert plan('słon\u0301', rule('articulation', find='słoń', replacement='słom')).passages[0].text == 'słom'


def test_repetition_stays_in_context_and_fixed_duration_preserves_pronunciation():
    rules = (rule('stuttering', find='mam', amount=80), rule('rhotacism'))
    assert plan('Mam teraz czas.', *rules).passages[0].text == 'Mam mam mam tełaz czas.'
    result = plan('Mam teraz czas.', *rules, fixed_duration=True)
    assert result.passages[0].text == 'Mam tełaz czas.'
    assert result.skipped == ('fixed_duration',)


@pytest.mark.parametrize('kind', ['fluency', 'apraxia', 'stuttering'])
def test_pause_targets_word_boundary_with_speech_on_each_side(kind):
    settings = {'find': 'teraz', 'amount': 50}
    if kind == 'stuttering':
        settings['event'] = 'pause'
    result = plan('Po meczu idziemy teraz prosto do domu.', rule(kind, **settings))
    assert [passage.delay_ms for passage in result.passages] == [0, 200]
    assert ''.join(passage.text for passage in result.passages) == 'Po meczu idziemy teraz prosto do domu.'
    assert not result.rewritten
    assert plan('Mam teraz czas.', rule(kind, **settings)).skipped == ('needs_phrase_context',)


@pytest.mark.parametrize('kind,faster', [('cluttering', True), ('dysarthria', False)])
def test_phrase_pace_changes_preserve_words_and_target_context(kind, faster):
    result = plan('Po meczu idziemy do domu, jutro gramy znów na turnieju.', rule(kind, find='meczu'))
    assert len(result.passages) == 2
    assert (result.passages[0].speed_factor > 1) is faster
    assert result.passages[1].speed_factor == 1
    assert not result.rewritten


def test_reference_selection_requires_matching_target_and_voice_ownership():
    settings = rule('voice_quality', reference_id='alternate', find='próba')
    assert plan('To mój głos.', settings).passages[0].reference_id == 'take'
    assert plan('To moja próba.', settings).passages[0].reference_id == 'alternate'
    assert plan('To moja próba.', rule('lisping', reference_id='another-voice')).skipped == ('take_unavailable',)


@pytest.fixture
def fake_engine(tmp_path, monkeypatch):
    store = Store(tmp_path)
    store.data['alignment_enabled'] = False
    store.data['profiles'] = [
        {'id': 'kr0piak', 'reference_id': 'take', 'language_id': 'pl', 'samples': [{'reference_id': 'alternate'}],
         'speech_traits': {'version': 1, 'rules': [rule('rhotacism')]}},
        {'id': 'nahu', 'reference_id': 'take', 'language_id': 'pl'},
    ]
    engine = SpeechEngine(store)
    calls, loads = [], []

    def validate(checkpoint, reference, **_):
        if reference == 'alternate':
            raise ValueError('Removed recording')
        return {'id': checkpoint}, {'id': reference, 'transcript': 'Exact transcript'}

    def infer(model, reference, text, speed, **_):
        calls.append((reference['id'], text, speed))
        return b'\x20\x10\xe0\xef' * 1200, 24000

    monkeypatch.setattr(engine, 'validate', validate)
    monkeypatch.setattr(engine, '_infer_audio', infer)
    monkeypatch.setattr(engine, '_request_model', lambda *_, **__: loads.append(1) or type('Model', (), {'sampling_rate': 24000})())
    return engine, calls, loads


def test_profile_isolation_with_shared_recording_and_explicit_draft_override(fake_engine):
    engine, calls, loads = fake_engine
    options = {'reference_id': 'take', 'checkpoint_id': 'model', 'align_words': False}
    first = engine.synthesize('Rower i rzeka.', profile_id='kr0piak', **options)
    second = engine.synthesize('Rower i rzeka.', profile_id='nahu', **options)
    engine.synthesize('Rower i rzeka.', profile_id='kr0piak', speech_traits={'version': 1, 'rules': []}, **options)
    assert [value[1] for value in calls] == ['Łoweł i rzeka.', 'Rower i rzeka.', 'Rower i rzeka.']
    assert first['speech_traits']['rewritten'] and first['words'] == []
    assert 'speech_traits' not in second and len(loads) == 3


def test_segmented_and_streamed_audio_keep_exact_original_text_and_moderation(fake_engine):
    engine, calls, _ = fake_engine
    segments = [{'text': 'Rower. ', 'reference_id': 'take'}, {'text': 'Rzeka.', 'reference_id': 'take'}]
    with allow_trait_text(lambda value: 'Łoweł. Rzeka.' not in value):
        result = engine.synthesize_segments(segments, 'model', profile_id='kr0piak', align_words=False)
    assert [item['text'] for item in result['segments']] == ['Rower. ', 'Rzeka.']
    assert result['speech_traits']['skipped'] == ['moderation']
    packets = list(engine.stream_synthesize('Rower i rzeka.', 'take', 'model', profile_id='kr0piak', align_words=False))
    assert any(isinstance(packet, bytes) for packet in packets)
    assert calls[-1][1] == 'Łoweł i rzeka.' and packets[-1]['speech_traits']['rewritten']


def test_intended_pause_added_to_audio_with_one_model_load(fake_engine):
    engine, calls, loads = fake_engine
    speech_traits = {'version': 1, 'rules': [rule('fluency', find='teraz', amount=50)]}
    output = engine.synthesize('Po meczu idziemy teraz prosto do domu.', 'take', 'model',
                               generation={'postprocess_output': False, 'pad_duration': 0},
                               profile_id='kr0piak', speech_traits=speech_traits, align_words=False)
    with wave.open(str(engine.store.file('audio', output['id'], 'wav'))) as speech:
        assert speech.getnframes() == 2400 + 4800 + 2400
    assert len(loads) == 1 and len(calls) == 2


def test_removed_alternate_take_falls_back_without_losing_spoken_content(fake_engine):
    engine, calls, loads = fake_engine
    traits = {'version': 1, 'rules': [rule('voice_quality', reference_id='alternate')]}
    result = engine.synthesize('Rower i rzeka.', 'take', 'model', profile_id='kr0piak', speech_traits=traits,
                               align_words=False)
    assert result['speech_traits'] == {'applied': [], 'skipped': ['take_unavailable'], 'rewritten': False}
    assert calls == [('take', 'Rower i rzeka.', 1.0)] and len(loads) == 1

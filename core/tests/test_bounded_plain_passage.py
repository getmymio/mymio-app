"""Only oversized native long-text plans use bounded, text-preserving passes."""
from contextlib import contextmanager
from copy import deepcopy
import math
from types import SimpleNamespace
import threading
import wave

import pytest

from mymio_heart import engine as engine_module, omnivoice_runtime, speech_cpu
from mymio_heart.engine import SpeechCancelled, SpeechEngine, bounded_plain_passage
from mymio_heart.storage import Store
from omni_test_helpers import bridge


@pytest.fixture
def planner(tmp_path, monkeypatch):
    store = Store(tmp_path)
    prepared = []
    prompt = SimpleNamespace(ref_text='Dokładny zapis nagrania.', ref_audio_tokens=SimpleNamespace(shape=(8, 100)))
    monkeypatch.setattr(omnivoice_runtime, 'reference_prompt',
                        lambda *args: prepared.append(args) or prompt)

    @contextmanager
    def threads(*args):
        yield
    monkeypatch.setattr(speech_cpu, '_cpu_threads', threads)
    model = SimpleNamespace(device='cpu', audio_tokenizer=SimpleNamespace(config=SimpleNamespace(frame_rate=10)),
        _estimate_target_tokens=lambda text, ref_text, frames, speed: max(1, math.ceil(len(text) / (4 * speed))))
    reference = {'path': 'voice.wav', 'transcript': prompt.ref_text, 'language_id': 'pl'}
    return store, model, reference, prepared


def oversized(text, **kwargs):
    return [text.strip()]


@pytest.mark.parametrize('generation', [None, {'num_step': 16, 'guidance_scale': 3}])
def test_short_text_keeps_original_native_call_and_options(planner, generation):
    store, model, reference, _ = planner
    plan = bounded_plain_passage(model, reference, 'Dziękuję!', 1, generation, store,
        native_chunker=lambda *a, **kw: pytest.fail('Native chunking is not triggered.'))
    assert plan['spans'] is None and plan['generation'] is generation
    assert plan['receipt']['reason'] == 'below-native-threshold'


def test_explicit_duration_never_changes_to_multiple_native_calls(planner):
    store, model, reference, prepared = planner
    generation = {'duration': 12, 'num_step': 16}
    plan = bounded_plain_passage(model, reference, 'Bardzo długie zdanie ' * 150, 1, generation, store,
        native_chunker=lambda *a, **kw: pytest.fail('Fixed-duration generation stays native.'))
    assert plan['spans'] is None and plan['generation'] is generation
    assert plan['receipt']['reason'] == 'fixed-duration' and not prepared


def test_native_chunker_that_already_bounds_text_is_unchanged(planner):
    store, model, reference, _ = planner
    text = 'To jest zdanie. ' * 80
    calls = []
    def already_bounded(value, **kwargs):
        calls.append((value, kwargs))
        return ['To jest zdanie.'] * 80
    generation = {'audio_chunk_duration': 3, 'audio_chunk_threshold': 6}
    plan = bounded_plain_passage(model, reference, text, 1, generation, store, native_chunker=already_bounded)
    assert calls == [(text, {'chunk_len': 120, 'min_chunk_len': 3})]
    assert plan['spans'] is None and plan['generation'] is generation
    assert plan['receipt']['reason'] == 'native-chunks-bounded'


def test_long_polish_sentence_is_bounded_by_native_estimate_without_losing_words(planner):
    store, model, reference, _ = planner
    text = 'Zażółć gęślą jaźń oraz przeczytaj wszystkie słowa ' * 55
    generation = {'audio_chunk_duration': 3, 'audio_chunk_threshold': 6,
                  'num_step': 16, 'guidance_scale': 3, 'seed': 91, 'language_id': 'pl'}
    before = deepcopy(generation)
    plan = bounded_plain_passage(model, reference, text, 1.2, generation, store, native_chunker=oversized)
    assert plan['receipt']['reason'] == 'native-chunk-exceeded-budget'
    assert plan['receipt']['mode'] == 'bounded-native-spans'
    assert len(plan['spans']) > 1 and ''.join(plan['spans']) == text
    assert all(model._estimate_target_tokens(span, '', 100, 1.2) <= 30 for span in plan['spans'])
    assert generation == before
    assert all(plan['generation'][key] == value for key, value in generation.items())


def test_user_threshold_can_keep_a_long_passage_native(planner):
    store, model, reference, _ = planner
    text = 'To jest zdanie bez kropki ' * 70
    plan = bounded_plain_passage(model, reference, text, 1, {'audio_chunk_threshold': 120}, store,
        native_chunker=lambda *a, **kw: pytest.fail('User threshold must be honored.'))
    assert plan['spans'] is None and plan['receipt']['reason'] == 'below-native-threshold'


def test_fallback_uses_prepared_text_once_and_disables_second_normalization(planner, monkeypatch):
    store, model, reference, _ = planner
    text = 'Mam 123 punkty i czytam dalej ' * 45
    calls = []
    def prepare(value, language, options):
        calls.append((value, language, dict(options)))
        options['normalize_text'] = False
        return value.replace('123', 'sto dwadzieścia trzy')
    monkeypatch.setattr(omnivoice_runtime, 'prepare_text', prepare)
    plan = bounded_plain_passage(model, reference, text, 1,
        {'audio_chunk_duration': 3, 'audio_chunk_threshold': 6, 'normalize_text': True}, store, native_chunker=oversized)
    assert len(calls) == 1 and calls[0][1] == 'pl'
    assert ''.join(plan['spans']) == text.replace('123', 'sto dwadzieścia trzy')
    assert plan['generation']['normalize_text'] is False


def test_fallback_keeps_all_multiline_words_using_shared_native_safe_text(planner):
    store, model, reference, _ = planner
    text = 'Pierwsza linia\nDruga linia\r\nTrzecia linia ' * 55
    plan = bounded_plain_passage(model, reference, text, 1,
        {'audio_chunk_duration': 3, 'audio_chunk_threshold': 6}, store, native_chunker=oversized)
    spoken = ''.join(plan['spans'])
    assert spoken.split() == text.split()
    assert spoken == text.replace('\r\n', ' ').replace('\n', ' ')


def test_five_minute_estimate_limit_precedes_native_chunking(planner):
    store, model, reference, _ = planner
    model._estimate_target_tokens = lambda *a: 3001
    with pytest.raises(ValueError, match='five-minute'):
        bounded_plain_passage(model, reference, 'Zwykły tekst.', 1, None, store,
            native_chunker=lambda *a, **kw: pytest.fail('Reject before planning costly work.'))


@pytest.mark.parametrize('frames', [float('nan'), 0, -1, True])
def test_invalid_native_estimates_are_not_silently_replaced(planner, frames):
    store, model, reference, _ = planner
    model._estimate_target_tokens = lambda *a: frames
    with pytest.raises(RuntimeError, match='duration estimate'):
        bounded_plain_passage(model, reference, 'Zwykły tekst.', 1, None, store)


@pytest.fixture
def rendered(planner, monkeypatch):
    store, metadata, reference, _ = planner
    bridge(monkeypatch)
    calls = []
    rate, pad, speech = 24000, b'\0\0' * 2400, b'\x34\x12' * 20
    class Model:
        device = metadata.device
        audio_tokenizer = metadata.audio_tokenizer
        _estimate_target_tokens = staticmethod(metadata._estimate_target_tokens)
        def generate(self, **kwargs):
            calls.append(kwargs)
            return [0.0] * 2400 + [0x1234 / 32767] * 20 + [0.0] * 2400, rate
    model = Model()
    engine = SpeechEngine(store)
    monkeypatch.setattr(engine, 'validate', lambda *a: ({'id': 'model'}, reference))
    loads = []
    monkeypatch.setattr(engine, '_load', lambda *a: loads.append(model) or model)
    original = bounded_plain_passage
    monkeypatch.setattr(engine_module, 'bounded_plain_passage',
        lambda *a, **kw: original(*a, native_chunker=oversized, **kw))
    aligned = []
    monkeypatch.setattr(engine_module, 'speech_word_timing',
        lambda store, path, text, duration, *a, **kw: aligned.append((text, duration)) or {'words': [], 'word_timing': 'approximate'})
    return engine, model, calls, loads, aligned, pad, speech


def test_live_style_and_worker_share_native_duration_bounds_and_keep_spoken_words(rendered):
    from mymio_heart.engine import generate_worker_passage
    engine, model, calls, _, _, _, _ = rendered
    text = ('Dziękuję za wspólną grę ' * 40).strip()
    generation = {'seed': 100, 'audio_chunk_duration': 3, 'audio_chunk_threshold': 6}
    engine.synthesize(text, 'ref', 'weights', generation=generation, align_words=False)
    expected = [call['text'] for call in calls]
    assert len(expected) > 1 and ''.join(expected) == text
    calls.clear()
    engine.synthesize_segments([{'reference_id':'ref', 'text':text}, {'reference_id':'ref', 'text':' Do zobaczenia!'}],
                               'weights', generation=generation, align_words=False)
    assert [call['text'] for call in calls] == expected + [' Do zobaczenia!']
    assert [call['seed'] for call in calls] == list(range(100, 100+len(calls)))
    calls.clear()
    _, reference = engine.validate('weights','ref')
    generated, rate = generate_worker_passage(model, reference, text, 1, engine.store, generation)
    assert rate == 24000 and len(generated) and [call['text'] for call in calls] == expected


def test_bounded_render_reuses_model_controls_and_seed_sequence_aligning_full_text_once(rendered):
    engine, model, calls, loads, aligned, pad, speech = rendered
    text = 'Dziękuję i proszę zachowaj każde słowo ' * 45
    options = {'audio_chunk_duration': 3, 'audio_chunk_threshold': 6, 'num_step': 16,
               'guidance_scale': 3, 'seed': 4294967295, 'language_id': 'pl', 'pad_duration': .1}
    result = engine.synthesize(text, 'voice', 'model', 1.2, generation=options)
    assert len(loads) == 1 and len(calls) > 1
    assert ''.join(call['text'] for call in calls) == text
    assert [call['seed'] for call in calls] == [(4294967295 + index) % (2 ** 32) for index in range(len(calls))]
    assert all(call['num_step'] == 16 and call['guidance_scale'] == 3 and call['speed'] == 1.2 for call in calls)
    assert len(aligned) == 1 and aligned[0][0] == text
    assert result['chunking']['count'] == len(calls)
    with wave.open(str(engine.store.file('audio', result['id'], 'wav')), 'rb') as output:
        assert output.readframes(output.getnframes()) == pad + speech * len(calls) + pad
    assert not list((engine.store.root / 'audio').glob('*.part'))


def test_cancelled_bounded_passage_stops_remaining_calls_without_publishing(rendered):
    engine, model, calls, _, aligned, _, _ = rendered
    cancelled = threading.Event()
    original = model.generate
    def stop(**kwargs):
        result = original(**kwargs)
        cancelled.set()
        return result
    model.generate = stop
    with pytest.raises(SpeechCancelled):
        engine.synthesize('Czytam bardzo długie zdanie ' * 70, 'voice', 'model',
            generation={'audio_chunk_duration': 3, 'audio_chunk_threshold': 6}, cancelled=cancelled)
    assert len(calls) == 1 and not aligned
    assert not list((engine.store.root / 'audio').iterdir())


def test_later_bad_sample_rate_leaves_no_partial_or_published_file(rendered):
    engine, model, calls, _, aligned, _, _ = rendered
    original = model.generate
    def changing_rate(**kwargs):
        audio, rate = original(**kwargs)
        return audio, rate if len(calls) == 1 else 22050
    model.generate = changing_rate
    with pytest.raises(RuntimeError, match='changed sample rate'):
        engine.synthesize('Czytam bardzo długie zdanie ' * 70, 'voice', 'model',
            generation={'audio_chunk_duration': 3, 'audio_chunk_threshold': 6})
    assert len(calls) == 2 and not aligned
    assert not list((engine.store.root / 'audio').iterdir())

"""Fluent output retains native intent and one consistent PCM publication."""
from __future__ import annotations

import math
from pathlib import Path
import struct
import threading
import wave

import pytest

from mymio_heart.engine import SpeechEngine
from mymio_heart.storage import Store
from omni_test_helpers import bridge


RATE = 24000


def voiced_pcm(frequency=180, *, quiet=.15):
    """A realistic voiced body, generous quiet margins, and native zero pads."""
    body = struct.pack('<' + 'h' * 14400, *(
        round(7500 * math.sin(2 * math.pi * frequency * i / RATE)
              + 1800 * math.sin(4 * math.pi * frequency * i / RATE))
        for i in range(14400)))
    margin = b'\x00\x00' * round((.1 + quiet) * RATE)
    return margin + body + margin


@pytest.fixture
def native_engine(tmp_path, monkeypatch):
    bridge(monkeypatch)
    engine = SpeechEngine(Store(tmp_path))
    calls, loads = [], []

    class Model:
        sampling_rate = RATE

        def generate(self, **kwargs):
            calls.append(kwargs)
            pcm = voiced_pcm(180 if kwargs['ref_audio'] == 'one.wav' else 270)
            values = struct.unpack('<' + 'h' * (len(pcm) // 2), pcm)
            return [value / 32767 for value in values], RATE

    model = Model()
    monkeypatch.setattr(engine, 'validate', lambda checkpoint, reference, **kwargs: (
        {'id': checkpoint}, {'path': reference + '.wav', 'transcript': 'Dokładne słowa nagrania.'}))
    monkeypatch.setattr(engine, '_load', lambda *_: loads.append(model) or model)
    monkeypatch.setattr('mymio_heart.alignment.align_words',
                        lambda *args: {'words': [], 'word_timing': 'approximate'})
    yield engine, calls, loads
    engine.close()


def saved_pcm(engine, result):
    with wave.open(str(engine.store.file('audio', result['id'], 'wav')), 'rb') as source:
        assert source.getframerate() == RATE
        assert source.getnchannels() == 1 and source.getsampwidth() == 2
        return source.readframes(source.getnframes())


@pytest.mark.parametrize('generation', [{'postprocess_output': False}, {'duration': 2.0}])
@pytest.mark.parametrize('method', ['plain', 'segments', 'stream'])
def test_raw_and_fixed_duration_requests_preserve_all_native_pcm(native_engine, monkeypatch, generation, method):
    engine, calls, _ = native_engine
    # Fixed-duration output and the explicit raw option retain native timing,
    # including its edge pads; they cannot silently enter acoustic cleanup.
    def forbidden(*args, **kwargs):
        pytest.fail('An explicit raw/fixed-duration request entered speech-edge cleanup.')
    monkeypatch.setattr('mymio_heart.speech_flow.prepare_span', forbidden)
    text = 'Słuchajcie, sztywniutko.'
    if method == 'plain':
        result = engine.synthesize(text, 'one', 'checkpoint', generation=generation, align_words=False)
    elif method == 'segments':
        result = engine.synthesize_segments([{'text': text, 'reference_id': 'one'}],
                                            'checkpoint', generation=generation, align_words=False)
    else:
        events = list(engine.stream_synthesize(text, 'one', 'checkpoint',
                                               generation=generation, align_words=False))
        result = events[-1]
        assert b''.join(event for event in events if isinstance(event, bytes)) == voiced_pcm()
    assert len(calls) == 1 and calls[0]['text'] == text
    assert saved_pcm(engine, result) == voiced_pcm()


def test_fluent_stream_sends_a_completed_span_before_later_inference_and_saves_identical_pcm(native_engine):
    engine, calls, loads = native_engine
    text = 'Cześć, widzowie! Dziękuję wam za pomoc. Naprawdę, to wiele dla mnie znaczy. ' * 8
    events = engine.stream_synthesize(text, 'one', 'checkpoint',
                                      generation={'language_id': 'pl', 'seed': 41}, align_words=False)
    start = next(events)
    assert start['type'] == 'audio_start'
    first_pcm = next(events)
    assert isinstance(first_pcm, bytes) and first_pcm
    assert len(calls) == 1
    remaining = list(events)
    result = remaining[-1]
    assert result['type'] == 'audio_end'
    transported = first_pcm + b''.join(item for item in remaining if isinstance(item, bytes))
    assert saved_pcm(engine, result) == transported
    assert result['duration'] == len(transported) / (2 * RATE)
    assert ''.join(call['text'] for call in calls) == text
    assert 1 < len(calls) < text.count('!') + text.count('.')
    assert len(loads) == 1
    assert [call['seed'] for call in calls] == list(range(41, 41 + len(calls)))
    assert all(call['language_id'] == 'pl' and len(call['text'].encode('utf-8')) <= 300 for call in calls)


def test_cancel_after_new_fluent_first_packet_never_publishes_or_starts_later_span(native_engine):
    engine, calls, _ = native_engine
    text = 'Dziękuję za wspólny wieczór! To była świetna zabawa. ' * 12
    cancelled = threading.Event()
    events = engine.stream_synthesize(text, 'one', 'checkpoint', cancelled=cancelled, align_words=False)
    assert next(events)['type'] == 'audio_start'
    assert isinstance(next(events), bytes)
    assert len(calls) == 1
    cancelled.set()
    assert list(events) == []
    assert len(calls) == 1
    assert not list((engine.store.root / 'audio').iterdir())
    assert not engine.lock.locked()


@pytest.mark.parametrize('tag', ['[laughter]', '[sigh]'])
def test_explicit_native_reaction_stays_with_its_surrounding_speech(native_engine, tag):
    engine, calls, _ = native_engine
    text = f'Dziękuję za pomoc! {tag} To było dobre.'
    events = list(engine.stream_synthesize(text, 'one', 'checkpoint', align_words=False))
    assert len(calls) == 1 and calls[0]['text'] == text
    assert calls[0]['text'].count(tag) == 1
    assert saved_pcm(engine, events[-1]) == b''.join(item for item in events if isinstance(item, bytes))


def test_style_join_has_one_pause_instead_of_stacking_existing_quiet(native_engine):
    engine, calls, loads = native_engine
    sections = [{'text': 'Dziękuję za pomoc. ', 'reference_id': 'one', 'pause_after_ms': 1000},
                {'text': 'Szanuję was wszystkich!', 'reference_id': 'two', 'emotion': 'happy'}]
    result = engine.synthesize_segments(sections, 'checkpoint', align_words=False)
    pcm = saved_pcm(engine, result)
    samples = struct.unpack('<' + 'h' * (len(pcm) // 2), pcm)
    # Locate the two speech bodies independently of the chosen safe margins.
    # A natural 300 ms already present at the join is part of the requested
    # 1,000 ms pause, rather than an additional gap on top of it.
    active = [index for index, sample in enumerate(samples) if abs(sample) > 100]
    gaps = [(right - left - 1) / RATE for left, right in zip(active, active[1:]) if right - left > RATE * .1]
    assert len(gaps) == 1 and .95 <= gaps[0] <= 1.05
    assert len(loads) == 1 and [call['ref_audio'] for call in calls] == ['one.wav', 'two.wav']
    assert [call['text'] for call in calls] == [section['text'] for section in sections]
    first, second = result['segments']
    assert first['pause_end'] == pytest.approx(second['start'])
    assert result['duration'] == len(samples) / RATE
    assert first['start'] < first['end'] <= first['pause_end'] == second['start'] < second['end']


def test_raw_multistyle_keeps_native_edges_and_explicit_pause(native_engine):
    engine, calls, _ = native_engine
    result = engine.synthesize_segments([
        {'text': 'Dziękuję. ', 'reference_id': 'one', 'pause_after_ms': 1000},
        {'text': 'Sztywniutko!', 'reference_id': 'two'}],
        'checkpoint', generation={'postprocess_output': False}, align_words=False)
    assert saved_pcm(engine, result) == voiced_pcm() + b'\x00\x00' * RATE + voiced_pcm(270)
    assert all(call['postprocess_output'] is False for call in calls)


def test_studio_cue_reuse_invalidates_when_fluent_cleanup_implementation_changes(tmp_path, monkeypatch):
    from mymio_heart import studio_cue_cache
    from test_studio_cue_cache import prepared_engine
    engine, _, _, _ = prepared_engine(tmp_path)
    block = {'id': 'one', 'text': 'Dziękuję za wspólny wieczór.'}
    before = studio_cue_cache.cue_fingerprint(engine, block, 'reference', 'model', 1, None)
    original = studio_cue_cache._digest

    def changed(identity):
        if Path(identity[0]).name == 'speech_flow.py':
            return '9' * 64
        return original(identity)

    monkeypatch.setattr(studio_cue_cache, '_digest', changed)
    after = studio_cue_cache.cue_fingerprint(engine, block, 'reference', 'model', 1, None)
    assert before and after and before != after

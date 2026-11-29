"""Reference-conditioned native spans produce one honest, bounded PCM result."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import math
from pathlib import Path
import struct
import threading
import wave

import pytest

from mymio_heart import alignment
from mymio_heart.engine import (EngineUnavailable, SpeechCancelled, SpeechEngine,
                                native_generation_options, speech_generation_capabilities, write_pcm, trim_internal_padding)
from mymio_heart.schemas import GenerationOptions
from mymio_heart.storage import Store
from omni_test_helpers import bridge


@pytest.fixture
def engine(tmp_path, monkeypatch):
    bridge(monkeypatch)
    result = SpeechEngine(Store(tmp_path))
    monkeypatch.setattr(result, 'validate', lambda checkpoint, reference: (
        {'id': checkpoint}, {'path': reference + '.wav', 'transcript': 'Exact ' + reference}))
    monkeypatch.setattr(alignment, 'align_words', lambda *args: {'words': [], 'word_timing': 'approximate'})
    return result


def spans():
    return [{'text': 'Hello. ', 'reference_id': 'neutral', 'emotion': 'neutral', 'speech_type': 'normal'},
            {'text': 'Welcome!', 'reference_id': 'happy', 'emotion': 'happy', 'speech_type': 'conversation', 'speed': 1.2}]


def test_multistyle_missing_transcript_is_rejected_before_native_loading(engine, monkeypatch):
    monkeypatch.setattr(engine, 'validate', lambda checkpoint, reference: (
        {'id': checkpoint}, {'path': reference + '.wav', 'transcript': '' if reference == 'happy' else 'Exact words'}))
    monkeypatch.setattr(engine, '_load', lambda *_: pytest.fail('No native work or hidden ASR should start.'))
    with pytest.raises(ValueError, match='exact transcript'):
        engine.synthesize_segments(spans(), 'model')


def attach(engine, monkeypatch, values=None):
    calls, loads = [], []
    values = values or [([0.25, -0.25], 24000, None), ([0.5, -0.5, 0], 24000, None)]
    class Model:
        sampling_rate = 24000

        def generate(self, **kwargs):
            assert engine.lock.locked()
            calls.append(kwargs)
            return values[min(len(calls) - 1, len(values) - 1)]
    model = Model()
    monkeypatch.setattr(engine, '_load', lambda checkpoint, **kwargs: loads.append(checkpoint) or model)
    return calls, loads


def test_exact_spans_select_refs_and_return_global_audio_timing(engine, monkeypatch):
    calls, loads = attach(engine, monkeypatch)
    aligned = []
    def align(store, path, text, duration):
        with wave.open(str(path), 'rb') as source:
            assert source.getnframes() == 5
        aligned.append((text, duration))
        return {'words': [{'word': 'Hello.', 'start': 0, 'end': 2 / 24000},
                          {'word': 'Welcome!', 'start': 2 / 24000, 'end': 5 / 24000}], 'word_timing': 'audio'}
    monkeypatch.setattr(alignment, 'align_words', align)
    result = engine.synthesize_segments(spans(), 'checkpoint', 0.8)
    assert len(loads) == 1 and len(calls) == 2
    assert [call['ref_audio'] for call in calls] == ['neutral.wav', 'happy.wav']
    assert [call['ref_text'] for call in calls] == ['Exact neutral', 'Exact happy']
    assert [call['text'] for call in calls] == ['Hello. ', 'Welcome!']
    assert [call['speed'] for call in calls] == [0.8, 1.2]
    assert all('cross_fade_duration' not in call and 'emotion' not in call for call in calls)
    assert aligned == [('Hello. Welcome!', 5 / 24000)]
    assert result['segments'][0]['start'] == 0 and result['segments'][0]['end'] == 2 / 24000
    assert result['segments'][1]['start'] == 2 / 24000 and result['segments'][1]['end'] == 5 / 24000
    assert result['word_timing'] == 'audio' and result['words'][1]['start'] == 2 / 24000
    assert all('reference' not in segment for segment in result['segments'])
    with wave.open(str(engine.store.file('audio', result['id'], 'wav')), 'rb') as output:
        assert output.getnchannels() == 1 and output.getsampwidth() == 2 and output.getframerate() == 24000
        assert struct.unpack('<5h', output.readframes(5)) == (8192, -8192, 16384, -16384, 0)
    assert len(list((engine.store.root / 'audio').iterdir())) == 1


def test_optional_per_span_speed_inherits_profile_speed(engine, monkeypatch):
    calls, _ = attach(engine, monkeypatch)
    value = spans()
    value[0]['speed'] = None
    engine.synthesize_segments(value, 'checkpoint', 0.9)
    assert calls[0]['speed'] == 0.9


@pytest.mark.parametrize('entry', ['single', 'mixed', 'stream'])
def test_preserve_performance_is_applied_only_to_the_rendered_take(engine, monkeypatch, entry):
    from mymio_heart.engine import RECORDED_PERFORMANCE_GUIDANCE
    calls, loads = attach(engine, monkeypatch)
    routing = []
    validate = engine.validate
    backend_identity = engine._cue_cache_backend_identity

    def recordings(checkpoint_id, reference_id):
        checkpoint, reference = validate(checkpoint_id, reference_id)
        return checkpoint, {**reference, 'preserve_performance': reference_id == 'happy'}

    def capture_backend(checkpoint, generation):
        routing.append(dict(generation))
        return backend_identity(checkpoint, generation)

    monkeypatch.setattr(engine, 'validate', recordings)
    monkeypatch.setattr(engine, '_cue_cache_backend_identity', capture_backend)
    settings = {'guidance_scale': 2.4, 'num_step': 16, 'language_id': 'pl', 'seed': 23}
    if entry == 'mixed':
        engine.synthesize_segments([*spans(), {**spans()[0], 'text': ' Powoli.'}], 'model',
                                   generation=settings, align_words=False)
        assert [call['ref_audio'] for call in calls] == ['neutral.wav', 'happy.wav', 'neutral.wav']
        expected = [(True, True, 2.4), (False, False, RECORDED_PERFORMANCE_GUIDANCE), (True, True, 2.4)]
    else:
        settings['duration'] = 1.5
        method = engine.stream_synthesize if entry == 'stream' else engine.synthesize
        speech = method('Hej!', 'happy', 'model', generation=settings, align_words=False)
        if entry == 'stream':
            assert list(speech)[-1]['type'] == 'audio_end'
        assert [call['duration'] for call in calls] == [1.5]
        expected = [(False, False, RECORDED_PERFORMANCE_GUIDANCE)]
    assert [(call['denoise'], call['preprocess_prompt'], call['guidance_scale']) for call in calls] == expected
    assert all(call['postprocess_output'] and call['num_step'] == 16 and call['language_id'] == 'pl' for call in calls)
    assert [call['seed'] for call in calls] == list(range(23, 23 + len(calls)))
    assert len(loads) == 1 and routing == [{**settings, 'guidance_scale': RECORDED_PERFORMANCE_GUIDANCE, 'denoise': False, 'preprocess_prompt': False}]
    assert settings['guidance_scale'] == 2.4 and 'preprocess_prompt' not in settings


def test_recorded_performance_keeps_cpu10_calibration_and_cpu_route(engine, monkeypatch):
    calls, _ = attach(engine, monkeypatch)
    monkeypatch.setattr('mymio_heart.vulkan_backend.available_host_bytes', lambda: None)
    monkeypatch.setattr(engine, 'validate', lambda checkpoint, reference, **kwargs: (
        {'id': checkpoint}, {'path': 'raw.wav', 'transcript': 'Hej!', 'preserve_performance': True}))
    settings = {'experimental_preset': 'cpu10', 'num_step': 10, 'guidance_scale': 2.5}
    result = engine.synthesize('Hej!', 'raw', 'model', generation=settings, align_words=False)
    assert result['backend_used'] == 'pytorch_cpu'
    assert result['backend_fallback_reason'] == 'experimental_cpu10'
    assert len(calls) == 1
    assert calls[0]['num_step'] == 10 and calls[0]['guidance_scale'] == 2.5
    assert not calls[0]['denoise'] and not calls[0]['preprocess_prompt']


@pytest.mark.parametrize('segments', [[], spans() * 13,
    [{'text': '  ', 'reference_id': 'neutral'}], [{'text': 'Hello'}],
    [{'text': 'Hello\0', 'reference_id': 'neutral'}],
    [{'text': 'Hello', 'reference_id': 'neutral', 'emotion': 'invented'}],
    [{'text': 'Hello', 'reference_id': 'neutral', 'speech_type': 'robot'}],
    [{'text': 'Hello', 'reference_id': 'neutral', 'speed': float('nan')}],
    [{'text': 'Hello', 'reference_id': 'neutral', 'speed': True}],
    [{'text': 'x' * 5001, 'reference_id': 'neutral'}],
    [{'text': 'Hello', 'reference_id': 'neutral'}, {'text': 'world', 'reference_id': 'happy'}],
])
def test_invalid_plan_never_loads_model_or_creates_audio(engine, monkeypatch, segments):
    calls, loads = attach(engine, monkeypatch)
    with pytest.raises(ValueError):
        engine.synthesize_segments(segments, 'checkpoint')
    assert not calls and not loads and not list((engine.store.root / 'audio').iterdir())


def test_all_references_are_checked_before_any_native_work(engine, monkeypatch):
    calls, loads = attach(engine, monkeypatch)
    def validate(checkpoint, reference):
        if reference == 'happy':
            raise ValueError('The recording was removed.')
        return {}, {'path': 'neutral.wav', 'transcript': 'Exact words'}
    monkeypatch.setattr(engine, 'validate', validate)
    with pytest.raises(ValueError, match='removed'):
        engine.synthesize_segments(spans(), 'checkpoint')
    assert not calls and not loads


@pytest.mark.parametrize('second', [([0.5], 22050, None), ([], 24000, None),
                                  ([0.5], 24000.5, None), ([float('nan')], 24000, None)])
def test_invalid_later_audio_leaves_no_partial_or_published_result(engine, monkeypatch, second):
    attach(engine, monkeypatch, [([0.25], 24000, None), second])
    with pytest.raises(RuntimeError):
        engine.synthesize_segments(spans(), 'checkpoint')
    assert not list((engine.store.root / 'audio').iterdir())


def test_cancellation_after_first_pcm_write_stops_remaining_types(engine, monkeypatch):
    calls, _ = attach(engine, monkeypatch)
    cancelled = threading.Event()
    original = wave.Wave_write.writeframes
    def write_and_stop(output, data):
        original(output, data)
        cancelled.set()
    monkeypatch.setattr(wave.Wave_write, 'writeframes', write_and_stop)
    with pytest.raises(SpeechCancelled):
        engine.synthesize_segments(spans(), 'checkpoint', cancelled=cancelled)
    assert len(calls) == 1 and not list((engine.store.root / 'audio').iterdir())


def test_pre_cancelled_request_never_loads_model(engine, monkeypatch):
    calls, loads = attach(engine, monkeypatch)
    cancelled = threading.Event()
    cancelled.set()
    monkeypatch.setattr(engine, 'validate', lambda *args: pytest.fail('Cancelled speech should skip asset checks'))
    with pytest.raises(SpeechCancelled):
        engine.synthesize_segments(spans(), 'checkpoint', cancelled=cancelled)
    assert not calls and not loads


def test_reused_take_is_validated_once_per_render(engine, monkeypatch):
    calls, _ = attach(engine, monkeypatch)
    validated = []
    validate = engine.validate

    def count(checkpoint, reference):
        validated.append(reference)
        return validate(checkpoint, reference)

    monkeypatch.setattr(engine, 'validate', count)
    repeated = [*spans(), *spans()]
    for span in repeated:
        span['text'] = span['text'].rstrip() + ' '
    for _ in range(2):
        engine.synthesize_segments(repeated, 'checkpoint', align_words=False)
    assert validated == ['neutral', 'happy'] * 2
    assert [call['ref_audio'] for call in calls] == ['neutral.wav', 'happy.wav'] * 4


def test_single_and_multiple_native_work_cannot_interleave(engine, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    calls = []
    class Model:
        def generate(self, **kwargs):
            calls.append(kwargs['text'])
            if kwargs['text'] == 'Hello. ':
                entered.set()
                assert release.wait(3)
            return [0.25], 24000, None
    monkeypatch.setattr(engine, '_load', lambda *_: Model())
    with ThreadPoolExecutor(max_workers=2) as workers:
        first = workers.submit(engine.synthesize_segments, spans(), 'checkpoint')
        assert entered.wait(3)
        second = workers.submit(engine.synthesize, 'Later', 'neutral', 'checkpoint')
        release.set()
        assert first.result(3)['duration'] == 2 / 24000
        assert second.result(3)['duration'] == 1 / 24000
    assert calls == ['Hello. ', 'Welcome!', 'Later']


def test_native_defaults_are_canonical_and_do_not_invent_a_native_seed(engine, monkeypatch):
    calls, _ = attach(engine, monkeypatch)
    engine.synthesize('Hello', 'neutral', 'checkpoint', generation=GenerationOptions().model_dump())
    assert calls[0]['num_step'] == 32 and calls[0]['guidance_scale'] == 2
    assert 'seed' not in calls[0] and 'nfe_step' not in calls[0]
    assert native_generation_options(None) == {}
    assert 'seed' not in native_generation_options({'seed': -1})


def test_native_controls_and_fixed_span_seeds_are_forwarded(engine, monkeypatch):
    calls, _ = attach(engine, monkeypatch)
    controls = {'num_step': 16, 'guidance_scale': 3, 't_shift': 0.2, 'seed': 4294967295}
    engine.synthesize_segments(spans(), 'checkpoint', generation=controls)
    assert [call['seed'] for call in calls] == [4294967295, 0]
    for call in calls:
        assert call['num_step'] == 16 and call['guidance_scale'] == 3 and call['t_shift'] == 0.2
        assert 'target_rms' not in call and 'sway_sampling_coef' not in call


def test_fixed_duration_cannot_be_multiplied_by_speaking_groups(engine, monkeypatch):
    calls, loads = attach(engine, monkeypatch)
    with pytest.raises(ValueError, match='Fixed duration'):
        engine.synthesize_segments(spans(), 'checkpoint', generation={'duration': 8})
    with pytest.raises(ValueError, match='Fixed duration'):
        engine.compile_timeline([{'id':'a','text':'Hello'}, {'id':'b','text':'Welcome'}], 'neutral', 'checkpoint', 1, generation={'duration': 8})
    assert not calls and not loads and not list((engine.store.root / 'audio').iterdir())


def test_real_pcm_wave_fixtures_join_without_crossfade_or_missing_frames(engine, monkeypatch):
    rate = 24000
    fixtures = {}
    for name, frequency, frames in [('neutral', 440, 6000), ('happy', 880, 12000)]:
        data = struct.pack('<' + 'h' * frames, *(round(math.sin(2 * math.pi * frequency * index / rate) * 12000) for index in range(frames)))
        path = engine.store.root / 'references' / (name + '.wav')
        write_pcm(path, data, rate)
        fixtures[str(path)] = data
    monkeypatch.setattr(engine, 'validate', lambda checkpoint, reference: (
        {}, {'path': str(engine.store.root / 'references' / (reference + '.wav')), 'transcript': 'Reference words'}))
    class FixtureModel:
        def generate(self, **kwargs):
            with wave.open(kwargs['ref_audio'], 'rb') as source:
                pcm = source.readframes(source.getnframes())
            samples = struct.unpack('<' + 'h' * (len(pcm) // 2), pcm)
            return [sample / 32767 for sample in samples], rate, None
    monkeypatch.setattr(engine, '_load', lambda *_: FixtureModel())
    result = engine.synthesize_segments(spans(), 'checkpoint')
    with wave.open(str(engine.store.file('audio', result['id'], 'wav')), 'rb') as output:
        actual = output.readframes(output.getnframes())
    assert actual == b''.join(fixtures.values())
    assert result['duration'] == 0.75
    assert result['segments'][0]['end'] == result['segments'][1]['start'] == 0.25


@pytest.mark.parametrize('generation', [None, {'num_step': 16, 'guidance_scale': 2.5, 'seed': 8}])
def test_timeline_forwards_selected_native_controls_and_keeps_actual_word_offsets(engine, monkeypatch, generation):
    calls = []
    class Model:
        def generate(self, **kwargs):
            calls.append(kwargs)
            return [0.25] * 240, 24000, None
    monkeypatch.setattr(engine, '_load', lambda *_: Model())
    monkeypatch.setattr(alignment, 'align_words', lambda store, path, text, duration: {
        'words': [{'word': text, 'start': 0, 'end': duration}], 'word_timing': 'audio'})
    result = engine.compile_timeline([{'id': 'first', 'text': 'Hello'}, {'id': 'second', 'text': 'Welcome'}],
                                     'neutral', 'checkpoint', 0.9, generation=generation)
    assert len(calls) == 2 and all(call['speed'] == 0.9 for call in calls)
    if generation is None:
        assert all(set(call) == {'ref_audio', 'ref_text', 'text', 'speed'} for call in calls)
    else:
        assert all(call['num_step'] == 16 and call['guidance_scale'] == 2.5 and call['seed'] == 8 for call in calls)
    assert result['duration'] == 0.02
    assert [block['start'] for block in result['blocks']] == [0, 0.01]
    assert [word['start'] for word in result['words']] == [0, 0.01]
    with wave.open(str(engine.store.file('audio', result['id'], 'wav')), 'rb') as audio:
        assert audio.getnframes() == 480 and audio.getnchannels() == 1 and audio.getsampwidth() == 2
    assert 'Hello' in engine.store.file('audio', result['id'], 'srt').read_text(encoding='utf-8')


def test_capabilities_do_not_claim_native_emotion_controls(monkeypatch):
    monkeypatch.setattr('mymio_heart.engine.engine_available', lambda: False)
    result = speech_generation_capabilities()
    assert result['available'] is False and result['multiple_speech_type_generation'] is False
    assert result['native_emotion_controls'] is False and result['requires_style_reference_samples'] is True
    assert result['max_segments'] == 24


@pytest.mark.parametrize('left,right',[(False,True),(True,False),(True,True),(False,False)])
def test_only_verified_internal_digital_zero_pads_are_removed(left,right):
    pad=b'\0\0'*100
    speech=struct.pack('<5h',15,-18,0,21,-1)
    original=pad+speech+pad
    result=trim_internal_padding(original,1000,.1,left=left,right=right)
    assert result==(b'' if left else pad)+speech+(b'' if right else pad)
    assert result.replace(b'\0\0',b'')==original.replace(b'\0\0',b'')


@pytest.mark.parametrize('seconds',[0,.1,.35])
def test_speech_or_missing_native_padding_is_never_threshold_trimmed(seconds):
    speech=struct.pack('<400h',*([1,-1]*200))
    assert trim_internal_padding(speech,1000,seconds,left=True,right=True)==speech
    assert trim_internal_padding(b'\0\0'*100,1000,.1,left=True,right=True)==b'\0\0'*100


@pytest.mark.parametrize('pad_seconds',[.1,.35,0])
def test_segmented_passage_keeps_outer_padding_and_all_explicit_pauses(engine,monkeypatch,pad_seconds):
    rate=24000
    pad=b'\0\0'*int(rate*pad_seconds)
    speech=struct.pack('<240h',*([1234,-1234]*120))
    monkeypatch.setattr(engine,'_load',lambda *_:object())
    calls=[]
    def infer(*args,**kwargs):
        calls.append(args[2]);return pad+speech+pad,rate
    monkeypatch.setattr(engine,'_infer_audio',infer)
    groups=[{'text':'Dziękuję! ','reference_id':'happy','pause_after_ms':180},
            {'text':'To ważne. ','reference_id':'calm','pause_after_ms':240},
            {'text':'Dobranoc.','reference_id':'neutral'}]
    result=engine.synthesize_segments(groups,'checkpoint',generation={'pad_duration':pad_seconds})
    with wave.open(str(engine.store.file('audio',result['id'],'wav')),'rb') as source:
        actual=source.readframes(source.getnframes())
    expected=pad+speech+b'\0\0'*round(.18*rate)+speech+b'\0\0'*round(.24*rate)+speech+pad
    assert actual==expected and calls==[s['text'] for s in groups]
    assert result['segments'][0]['pause_end']-result['segments'][0]['end']==pytest.approx(.18)
    assert result['segments'][1]['pause_end']-result['segments'][1]['end']==pytest.approx(.24)
    assert result['duration']==len(expected)/(2*rate)


def test_single_segment_keeps_both_custom_outer_pads(engine,monkeypatch):
    rate=24000;pad=b'\0\0'*2400;speech=struct.pack('<10h',*([10,-10]*5))
    monkeypatch.setattr(engine,'_load',lambda *_:object())
    monkeypatch.setattr(engine,'_infer_audio',lambda *a,**kw:(pad+speech+pad,rate))
    result=engine.synthesize_segments([{'text':'Witaj.','reference_id':'neutral'}],'checkpoint')
    with wave.open(str(engine.store.file('audio',result['id'],'wav')),'rb') as output:
        assert output.readframes(output.getnframes())==pad+speech+pad


def test_streamed_passage_has_identical_transport_and_file_with_single_outer_pads(engine,monkeypatch):
    rate=24000;pad=b'\0\0'*2400;speech=struct.pack('<240h',*([123,-123]*120))
    model=type('Model',(),{'sampling_rate':rate})()
    monkeypatch.setattr(engine,'_load',lambda *_:model)
    monkeypatch.setattr(engine,'_infer_audio',lambda *a,**kw:(pad+speech+pad,rate))
    events=list(engine.stream_synthesize('Dziękuję.\nDobranoc.','neutral','checkpoint'))
    pcm=b''.join(e for e in events if isinstance(e,bytes))
    assert pcm==pad+speech+speech+pad
    last=events[-1]
    with wave.open(str(engine.store.file('audio',last['id'],'wav')),'rb') as output:
        assert output.readframes(output.getnframes())==pcm
    assert last['duration']==len(pcm)/(2*rate)
    assert 0 <= last['render_timings']['first_pcm_seconds'] <= last['render_timings']['total_seconds']

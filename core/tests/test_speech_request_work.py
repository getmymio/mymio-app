"""Cancelled plain speech owns its worker; unused word timing does no ASR work."""
import asyncio
import threading

from fastapi.testclient import TestClient
import pytest

from mymio_heart import alignment
from mymio_heart.app import create_app
from mymio_heart.engine import SpeechCancelled, write_pcm
from mymio_heart.schemas import SynthesisRequest
from test_speech_segments import attach, engine


def test_precancelled_plain_speech_does_not_load_a_model_or_publish(engine, monkeypatch):
    calls, loads = attach(engine, monkeypatch)
    cancelled = threading.Event()
    cancelled.set()
    with pytest.raises(SpeechCancelled):
        engine.synthesize('Cześć.', 'neutral', 'checkpoint', cancelled=cancelled)
    assert not calls and not loads
    assert not list((engine.store.root / 'audio').iterdir())


@pytest.mark.parametrize('segmented', [False, True])
def test_request_disposes_native_result_completed_after_its_last_cancellation_check(tmp_path, monkeypatch, segmented):
    with TestClient(create_app(tmp_path)) as client:
        identifier = 'a'*32
        own = client.app.state.store.file('audio', identifier, 'wav')
        unrelated = client.app.state.store.file('audio', 'b'*32, 'wav')
        unrelated.write_bytes(b'another request')
        in_final_return = threading.Event()

        def native(*args, cancelled, **kwargs):
            own.write_bytes(b'completed WAV')
            # Model the boundary after the native engine's final stop check.
            in_final_return.set()
            assert cancelled.wait(3)
            return {'id':identifier, 'audio_url':f'/api/audio/{identifier}.wav'}

        monkeypatch.setattr(client.app.state.engine, 'synthesize_segments' if segmented else 'synthesize', native)
        async def run():
            request = SynthesisRequest(text='Cześć.', reference_id='voice',
                segments=[{'text':'Cześć.','reference_id':'voice'}] if segmented else None)
            work = asyncio.create_task(client.app.state.live_queue.speak(request))
            assert await asyncio.to_thread(in_final_return.wait, 3)
            work.cancel()
            with pytest.raises(asyncio.CancelledError):
                await work
        client.portal.call(run)
        assert not own.exists()
        assert unrelated.read_bytes() == b'another request'


@pytest.mark.parametrize('route', ['plain', 'segmented', 'stream'])
def test_backend_receipt_belongs_to_audio_even_if_backend_changes_during_alignment(engine, monkeypatch, route):
    class Model:
        sampling_rate = 24000

        def generate(self, **kwargs):
            engine._record_backend({'requested': 'openvino', 'backend': 'pytorch_cpu'}, 'worker fallback')
            return [0.25, -0.25], self.sampling_rate

    def align(*args):
        # A later request can acquire the model while this WAV is in word timing.
        assert not engine.lock.locked()
        engine._record_backend({'requested': 'openvino', 'backend': 'openvino'})
        return {'words': [], 'word_timing': 'approximate'}

    monkeypatch.setattr(engine, '_load', lambda *_: Model())
    monkeypatch.setattr(alignment, 'align_words', align)
    if route == 'plain':
        result = engine.synthesize('Witaj.', 'neutral', 'checkpoint')
    elif route == 'segmented':
        result = engine.synthesize_segments([{'text': 'Witaj.', 'reference_id': 'neutral'}], 'checkpoint')
    else:
        result = list(engine.stream_synthesize('Witaj.', 'neutral', 'checkpoint'))[-1]
    assert result['backend_used'] == 'pytorch_cpu' and result['backend_fallback_reason'] == 'worker fallback'
    assert engine._backend_result()['backend_used'] == 'openvino'


def test_plain_speech_native_boundary_receives_cancellation(engine, monkeypatch):
    cancelled = threading.Event()
    calls = []

    class Model:
        def generate(self, **kwargs):
            calls.append(kwargs['text'])
            cancelled.set()
            return [0.25, -0.25], 24000

    monkeypatch.setattr(engine, '_load', lambda *_: Model())
    monkeypatch.setattr(alignment, 'align_words', lambda *args: pytest.fail('Cancelled speech must not start ASR.'))
    with pytest.raises(SpeechCancelled):
        engine.synthesize('Nie publikuj.', 'neutral', 'checkpoint', cancelled=cancelled)
    assert calls == ['Nie publikuj.']
    assert not list((engine.store.root / 'audio').iterdir())


@pytest.mark.parametrize(('route', 'during'), [
    ('plain', 'pcm-write'), ('plain', 'alignment'), ('plain', 'rename'),
    ('segmented', 'rename'), ('stream', 'rename'),
])
def test_cancelled_publication_removes_all_audio(engine, monkeypatch, route, during):
    attach(engine, monkeypatch)
    cancelled = threading.Event()
    if during == 'pcm-write':
        def stop_after_write(*args):
            write_pcm(*args)
            cancelled.set()
        monkeypatch.setattr('mymio_heart.engine.write_pcm', stop_after_write)
        monkeypatch.setattr(alignment, 'align_words', lambda *args: pytest.fail('Cancellation must stop before ASR.'))
    elif during == 'alignment':
        def stop_after_alignment(*args):
            cancelled.set()
            return {'words': [], 'word_timing': 'approximate'}
        monkeypatch.setattr(alignment, 'align_words', stop_after_alignment)
    else:
        from pathlib import Path
        replace = Path.replace
        def stop_after_rename(path, destination):
            result = replace(path, destination)
            cancelled.set()
            return result
        monkeypatch.setattr(Path, 'replace', stop_after_rename)
    if route == 'stream':
        model = engine._load({})
        model.sampling_rate = 24000
        monkeypatch.setattr(engine, '_load', lambda *_: model)
        packets = list(engine.stream_synthesize('Całe nagranie.', 'neutral', 'checkpoint', cancelled=cancelled))
        assert not any(isinstance(packet, dict) and packet['type'] == 'audio_end' for packet in packets)
    else:
        with pytest.raises(SpeechCancelled):
            if route == 'plain':
                engine.synthesize('Całe nagranie.', 'neutral', 'checkpoint', cancelled=cancelled)
            else:
                engine.synthesize_segments([{'text': 'Całe nagranie.', 'reference_id': 'neutral'}], 'checkpoint', cancelled=cancelled)
    assert not list((engine.store.root / 'audio').iterdir())


@pytest.mark.parametrize('kind', ['plain', 'segments', 'stream'])
def test_explicitly_unused_word_timing_never_calls_asr(engine, monkeypatch, kind):
    attach(engine, monkeypatch)
    monkeypatch.setattr(alignment, 'align_words', lambda *args: pytest.fail('This consumer explicitly does not use word timing.'))
    if kind == 'plain':
        result = engine.synthesize('Witaj.', 'neutral', 'checkpoint', align_words=False)
    elif kind == 'segments':
        result = engine.synthesize_segments([{'text': 'Witaj.', 'reference_id': 'neutral'}], 'checkpoint', align_words=False)
    else:
        model = engine._load({})
        model.sampling_rate = 24000
        monkeypatch.setattr(engine, '_load', lambda *_: model)
        packets = list(engine.stream_synthesize('Witaj.', 'neutral', 'checkpoint', align_words=False))
        result = packets[-1]
        assert result['type'] == 'audio_end' and any(isinstance(packet, bytes) for packet in packets)
    assert result['words'] == [] and result['word_timing'] == 'approximate'
    assert engine.store.file('audio', result['id'], 'wav').is_file()


def test_plain_speech_keeps_audio_word_timing_by_default(engine, monkeypatch):
    attach(engine, monkeypatch)
    calls = []
    expected = {'words': [{'word': 'Witaj.', 'start': 0, 'end': 2 / 24000}], 'word_timing': 'audio'}
    def align(*args):
        calls.append(args)
        return expected
    monkeypatch.setattr(alignment, 'align_words', align)
    result = engine.synthesize('Witaj.', 'neutral', 'checkpoint')
    assert len(calls) == 1 and result['words'] == expected['words'] and result['word_timing'] == 'audio'


@pytest.mark.parametrize('segmented', [False, True])
@pytest.mark.parametrize('requested', [None, False])
def test_http_forwards_timing_optout_without_changing_its_default(tmp_path, monkeypatch, segmented, requested):
    calls = []
    with TestClient(create_app(tmp_path)) as client:
        def native(*args, **kwargs):
            assert client.app.state.engine_access.locked()
            assert isinstance(kwargs['cancelled'], threading.Event)
            calls.append(kwargs)
            return {'id': 'fixture', 'audio_url': '/api/audio/fixture.wav', 'duration': .1, 'words': [], 'word_timing': 'approximate'}
        monkeypatch.setattr(client.app.state.engine, 'synthesize_segments' if segmented else 'synthesize', native)
        payload = {'text': 'Hello.', 'reference_id': 'voice'}
        if segmented:
            payload['segments'] = [{'text': 'Hello.', 'reference_id': 'voice'}]
        if requested is not None:
            payload['align_words'] = requested
        response = client.post('/api/synthesize', json=payload)
        assert response.status_code == 200, response.text
    assert len(calls) == 1 and calls[0].get('align_words', True) is (requested is not False)


def test_plain_request_repeated_cancellation_joins_worker_before_unlock(tmp_path, monkeypatch):
    entered, observed, release = threading.Event(), threading.Event(), threading.Event()
    with TestClient(create_app(tmp_path)) as client:
        def native(*args, cancelled=None, **kwargs):
            entered.set()
            assert cancelled.wait(3)
            observed.set()
            assert release.wait(3)
            raise SpeechCancelled('Stopped at the native pass boundary.')
        monkeypatch.setattr(client.app.state.engine, 'synthesize', native)

        async def until(predicate):
            async with asyncio.timeout(3):
                while not predicate():
                    await asyncio.sleep(.005)

        async def scenario():
            task = asyncio.create_task(client.app.state.render_speech(SynthesisRequest(text='Hello.', reference_id='voice')))
            try:
                await until(entered.is_set)
                task.cancel()
                await until(observed.is_set)
                assert client.app.state.engine_access.locked() and not task.done()
                task.cancel()
                await asyncio.sleep(.01)
                assert client.app.state.engine_access.locked() and not task.done()
            finally:
                release.set()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert not client.app.state.engine_access.locked()
        client.portal.call(scenario)


def test_word_timing_flag_is_strict_boolean_and_defaults_to_on():
    assert SynthesisRequest(text='Hello.', reference_id='voice').align_words is True
    with pytest.raises(ValueError):
        SynthesisRequest(text='Hello.', reference_id='voice', align_words='false')

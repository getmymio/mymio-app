import asyncio
import json
import sys
import threading
from types import ModuleType, SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.engine import SpeechEngine, streaming_chunks
from mymio_heart.storage import Store
from omni_test_helpers import bridge
from mymio_heart.streaming import send_native_stream


@pytest.mark.parametrize("text", [
    "Zażółć gęślą jaźń. " * 20,
    "Älskar svenska ord och crème brûlée! " * 20,
    "🙂🚀🦉" * 80,
    "ź" * 200 + " abc. Next sentence? Yes!",
])
def test_streaming_chunks_preserve_unicode_and_bound_utf8(text):
    chunks = streaming_chunks(text)
    assert all(0 < len(chunk.encode("utf-8")) <= 100 for chunk in chunks)
    assert "".join("".join(chunks).split()) == "".join(text.split())


def test_invalid_byte_limit_cannot_loop_forever():
    with pytest.raises(ValueError):
        streaming_chunks("🙂", limit=3)


def native_fixture(tmp_path, monkeypatch, native):
    bridge(monkeypatch)
    speech = SpeechEngine(Store(tmp_path))
    monkeypatch.setattr(speech, "validate", lambda *_: ({}, {"path": "reference.wav", "transcript": "Reference words."}))
    class Model:
        sampling_rate = 24000
        def generate(self, **kwargs):
            return native(**kwargs)
    monkeypatch.setattr(speech, "_load", lambda _: Model())
    monkeypatch.setattr("mymio_heart.alignment.align_words", lambda *args: {"words": [], "word_timing": "approximate"})
    return speech


def test_completed_span_precedes_later_span_and_cancel_removes_partial(tmp_path, monkeypatch):
    batches = []
    def native(**kwargs):
        batches.append(kwargs['text'])
        return [0.25] * 100, 24000
    speech = native_fixture(tmp_path, monkeypatch, native)
    cancelled = threading.Event()
    packets = speech.stream_synthesize("First batch.\nLater batch.", "voice", "checkpoint", cancelled=cancelled)
    assert next(packets)["type"] == "audio_start"
    assert len(next(packets)) == 200
    assert batches == ["First batch.\n"]
    assert list((tmp_path / "audio").glob("*.part"))
    assert not list((tmp_path / "audio").glob("*.wav"))
    cancelled.set()
    assert list(packets) == []
    assert batches == ["First batch.\n"]
    assert not list((tmp_path / "audio").iterdir())
    assert not speech.lock.locked()


def test_completed_stream_publishes_valid_file_only_at_end(tmp_path, monkeypatch):
    speech = native_fixture(tmp_path, monkeypatch, lambda **kwargs: ([0.25] * 100, 24000))
    packets = list(speech.stream_synthesize("First. Second.", "voice", "checkpoint"))
    assert packets[0]["type"] == "audio_start"
    assert packets[0]['streaming_mode'] == 'completed-span-pcm'
    assert packets[-1]["type"] == "audio_end"
    # Short sentences share a native passage instead of separate renders.
    assert packets[-1]["duration"] == 100 / 24000
    assert len(list((tmp_path / "audio").glob("*.wav"))) == 1
    assert not list((tmp_path / "audio").glob("*.part"))


def test_pronunciation_tags_stay_intact_at_stream_boundaries():
    text = 'a ' * 45 + '[B EY1 S] guitar. ' + 'x ' * 60
    chunks = streaming_chunks(text)
    assert '[B EY1 S]' in ' '.join(chunks)
    assert all(chunk.count('[') == chunk.count(']') for chunk in chunks)
    assert all(len(chunk.encode('utf-8')) <= 100 for chunk in chunks)


def test_stream_forwards_language_native_controls_and_per_span_seed(tmp_path, monkeypatch):
    calls, alignment_languages = [], []
    def native(**kwargs):
        calls.append(kwargs)
        return [0.25] * 100, 24000
    speech = native_fixture(tmp_path, monkeypatch, native)
    monkeypatch.setattr("mymio_heart.alignment.align_words", lambda store, path, text, duration, language: alignment_languages.append(language) or {"words": [], "word_timing": "approximate"})
    list(speech.stream_synthesize("Cześć.\nWitaj!", "voice", "checkpoint",
         generation={"num_step":16, "guidance_scale":2.5, "language_id":"pl", "seed":9}))
    assert [call['seed'] for call in calls] == [9,10]
    assert all(call['language_id'] == 'pl' and call['num_step'] == 16 and call['guidance_scale'] == 2.5 for call in calls)
    assert alignment_languages == ['pl']


def test_websocket_accepts_omnivoice_controls_and_keeps_pcm_transport(tmp_path, monkeypatch):
    calls = []
    def native(**kwargs):
        calls.append(kwargs)
        yield {"type":"audio_start", "sample_rate":24000, "channels":1, "format":"pcm_s16le"}
        yield b"\0\0"
        yield {"type":"audio_end"}
    with TestClient(create_app(tmp_path)) as client:
        monkeypatch.setattr(client.app.state.engine, 'stream_synthesize', native)
        with client.websocket_connect('/ws/stream') as connection:
            connection.send_json({"text":"Cześć", "reference_id":"voice", "generation":{"num_step":16, "language_id":"pl", "seed":7}})
            connection.receive_json()
            assert connection.receive_json()['type'] == 'audio_start'
            assert connection.receive_bytes() == b"\0\0"
            assert connection.receive_json()['type'] == 'audio_end'
    assert calls[0]['generation']['num_step'] == 16 and calls[0]['generation']['language_id'] == 'pl'
    assert calls[0]['generation']['seed'] == 7 and calls[0]['checkpoint_id'] == 'omnivoice'


def test_bridge_delivers_pcm_while_later_native_batch_is_still_running():
    async def scenario():
        first_audio = asyncio.Event()
        finish_batch = threading.Event()
        sent = []

        class Engine:
            def stream_synthesize(self, **kwargs):
                yield {"type": "audio_start"}
                yield b"first-pcm"
                assert finish_batch.wait(5)
                yield b"later-pcm"
                yield {"type": "audio_end"}

        class WebSocket:
            async def send_json(self, value):
                sent.append(value)

            async def send_bytes(self, value):
                sent.append(value)
                first_audio.set()

        task = asyncio.create_task(send_native_stream(WebSocket(), Engine(), {}, threading.Event()))
        try:
            await asyncio.wait_for(first_audio.wait(), timeout=2)
            assert not task.done()
            assert b"first-pcm" in sent
            assert b"later-pcm" not in sent
        finally:
            finish_batch.set()
            await task
        assert sent[-1] == {"type": "audio_end"}
    asyncio.run(scenario())


def test_bridge_bounds_backpressure_and_closes_generator_on_cancel():
    async def scenario():
        writer_blocked = asyncio.Event()
        release_writer = asyncio.Event()
        produced = []
        closed = threading.Event()

        class Engine:
            def stream_synthesize(self, **kwargs):
                try:
                    for index in range(100):
                        produced.append(index)
                        yield b"pcm"
                finally:
                    closed.set()

        class WebSocket:
            async def send_bytes(self, value):
                writer_blocked.set()
                await release_writer.wait()

        cancelled = threading.Event()
        task = asyncio.create_task(send_native_stream(WebSocket(), Engine(), {}, cancelled, queue_size=2))
        await asyncio.wait_for(writer_blocked.wait(), timeout=2)
        # At most one send, two queued packets and one blocked producer item.
        await asyncio.sleep(0.02)
        assert len(produced) <= 4
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        assert closed.is_set()
        assert cancelled.is_set()
    asyncio.run(scenario())


async def wait_until(predicate):
    async with asyncio.timeout(5):
        while not predicate():
            await asyncio.sleep(0.01)


def test_disconnect_keeps_engine_exclusive_until_native_batch_exits(tmp_path, monkeypatch):
    native_busy = threading.Event()
    native_finish = threading.Event()
    native_closed = threading.Event()
    cancellation = []

    def stream_synthesize(**kwargs):
        cancellation.append(kwargs["cancelled"])
        try:
            yield {"type": "audio_start", "format": "pcm_s16le", "sample_rate": 24000, "channels": 1}
            yield b"\0\0"
            native_busy.set()
            assert native_finish.wait(5)
            if not kwargs["cancelled"].is_set():
                yield b"\0\0"
        finally:
            native_closed.set()

    with TestClient(create_app(tmp_path)) as client:
        monkeypatch.setattr(client.app.state.engine, "stream_synthesize", stream_synthesize)
        try:
            with client.websocket_connect("/ws/stream") as connection:
                connection.send_json({"text": "Hello", "reference_id": "voice"})
                connection.receive_json()
                connection.receive_json()
                assert connection.receive_bytes() == b"\0\0"
                assert native_busy.wait(2)
                connection.close()
                assert cancellation[0].wait(2)
                assert client.app.state.engine_access.locked()
                assert not native_closed.is_set()
                native_finish.set()
                client.portal.call(wait_until, lambda: not client.app.state.engine_access.locked())
                assert native_closed.is_set()
        finally:
            native_finish.set()


def test_queued_stream_disconnect_cannot_release_another_streams_lock(tmp_path, monkeypatch):
    native_finish = threading.Event()
    calls = []

    def stream_synthesize(**kwargs):
        calls.append(kwargs)
        yield {"type": "audio_start", "format": "pcm_s16le", "sample_rate": 24000, "channels": 1}
        assert native_finish.wait(5)
        yield b"\0\0"
        yield {"type": "audio_end"}

    with TestClient(create_app(tmp_path)) as client:
        monkeypatch.setattr(client.app.state.engine, "stream_synthesize", stream_synthesize)
        try:
            with client.websocket_connect("/ws/stream") as first:
                first.send_json({"text": "First", "reference_id": "voice"})
                first.receive_json()
                first.receive_json()
                with client.websocket_connect("/ws/stream") as second:
                    second.send_json({"text": "Second", "reference_id": "voice"})
                    second.receive_json()
                    second.close()
                    client.portal.call(wait_until, lambda: client.app.state.stream_connections == 1)
                    assert client.app.state.engine_access.locked()
                    assert len(calls) == 1
                native_finish.set()
                first.receive_bytes()
                assert first.receive_json()["type"] == "audio_end"
        finally:
            native_finish.set()


def test_internal_stream_failure_is_a_safe_error(tmp_path, monkeypatch):
    def failing_stream(**kwargs):
        raise RuntimeError("private filesystem path or provider secret")
        yield

    with TestClient(create_app(tmp_path)) as client:
        monkeypatch.setattr(client.app.state.engine, "stream_synthesize", failing_stream)
        with client.websocket_connect("/ws/stream") as connection:
            connection.send_json({"text": "Hello", "reference_id": "voice"})
            connection.receive_json()
            error = connection.receive_json()
            assert error["type"] == "error"
            assert "private" not in json.dumps(error)

import asyncio
import threading

from fastapi.testclient import TestClient
import pytest

from mymio_heart import fish_backend
from mymio_heart.app import create_app
from mymio_heart.schemas import SynthesisRequest
from mymio_heart.speech_scheduler import live_speech_request
from test_fish_speech_routing import fish


@pytest.mark.parametrize('stop_preview', [False, True])
def test_approved_alert_uses_the_engine_between_private_fish_passages(fish, monkeypatch, stop_preview):
    engine, checkpoint, reference, calls, lifecycle, _ = fish
    first_started, live_started = threading.Event(), threading.Event()
    finish_first, finish_live = threading.Event(), threading.Event()
    generate = fish_backend.FishModel.generate

    def gated(self, ref, text, speed, controls, *, cancelled):
        if text == 'First private passage. ':
            first_started.set()
            assert finish_first.wait(5)
        if text == 'Approved alert.':
            live_started.set()
            assert finish_live.wait(5)
        return generate(self, ref, text, speed, controls, cancelled=cancelled)

    monkeypatch.setattr(fish_backend.FishModel, 'generate', gated)
    base = {'reference_id': reference['id'], 'checkpoint_id': checkpoint['id'], 'align_words': False}
    preview = SynthesisRequest(**base, text='First private passage. Second private passage.', segments=[
        {'reference_id': reference['id'], 'text': 'First private passage. '},
        {'reference_id': reference['id'], 'text': 'Second private passage.', 'emotion': 'excited'},
    ])
    alert = SynthesisRequest(**base, text='Approved alert.')

    with TestClient(create_app(engine.store.root)) as client:
        state = client.app.state
        state.engine = engine

        async def exercise():
            async def deliver():
                with live_speech_request(lambda: True):
                    return await state.render_speech(alert)

            private = asyncio.create_task(state.render_speech(preview))
            live = None
            try:
                async with asyncio.timeout(8):
                    assert await asyncio.to_thread(first_started.wait, 4)
                    live = asyncio.create_task(deliver())
                    while not state.speech_scheduler.turn.waiting:
                        await asyncio.sleep(.01)
                    finish_first.set()
                    assert await asyncio.to_thread(live_started.wait, 4)
                    if stop_preview:
                        private.cancel()
                        # Stopping while parked must finish while Live still owns native inference.
                        async with asyncio.timeout(1):
                            with pytest.raises(asyncio.CancelledError):
                                await private
                        assert engine.lock.locked()
                    finish_live.set()
                    assert (await live)['checkpoint_id'] == checkpoint['id']
                    if not stop_preview:
                        assert len((await private)['segments']) == 2
            finally:
                finish_first.set()
                finish_live.set()
                await asyncio.gather(private, *([live] if live else []), return_exceptions=True)

        client.portal.call(exercise)
        assert not state.engine_access.locked()
        assert [call[1] for call in calls] == ['First private passage. ', 'Approved alert.'] + (
            [] if stop_preview else ['Second private passage.'])
        assert len(list((engine.store.root / 'audio').glob('*.wav'))) == (1 if stop_preview else 2)
        assert lifecycle == ['start']


@pytest.mark.parametrize('stream', [False, True])
def test_fish_private_budget_expires_with_a_clear_error_and_no_audio(fish, monkeypatch, stream):
    engine, checkpoint, reference, _, _, _ = fish
    monkeypatch.setattr('mymio_heart.speech_scheduler.FISH_PRIVATE_RENDER_SECONDS', .15)

    def slow(self, ref, text, speed, controls, *, cancelled):
        assert cancelled.wait(3), 'The total request timer did not stop the renderer.'
        raise fish_backend.FishCancelled('Render cancelled.')

    monkeypatch.setattr(fish_backend.FishModel, 'generate', slow)
    request = {'reference_id': reference['id'], 'checkpoint_id': checkpoint['id'],
               'text': 'A slow audition.', 'align_words': False}
    with TestClient(create_app(engine.store.root)) as client:
        client.app.state.engine = engine
        if stream:
            with client.websocket_connect('/ws/stream') as socket:
                socket.send_json(request)
                assert socket.receive_json()['status'] == 'generating'
                assert socket.receive_json()['type'] == 'audio_start'
                assert 'time limit' in socket.receive_json()['message']
        else:
            response = client.post('/api/synthesize', json=request)
            assert response.status_code == 504 and 'time limit' in response.json()['detail']
        assert not list((engine.store.root / 'audio').iterdir())

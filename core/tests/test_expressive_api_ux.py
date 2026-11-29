"""The public expressive workflow uses the owned synthesis/timeline scheduler."""
import asyncio
import threading

from fastapi.testclient import TestClient
import pytest

from omni_fixtures import install_omni_checkpoint

from mymio_heart.app import create_app
from mymio_heart import catalog, expressive_speech as expressive
from mymio_heart.schemas import TimelineRequest


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(expressive, 'speech_generation_capabilities', lambda: {'available': True})
    with TestClient(create_app(tmp_path)) as session:
        store = session.app.state.store
        for identifier in ('everyday', 'happy'):
            path = tmp_path / (identifier + '.wav')
            path.write_bytes(b'Owned reference fixture; no native decoding')
            store.add('references', {'id': identifier, 'path': str(path), 'transcript': 'Exact spoken words.'})
        install_omni_checkpoint(store, 'checkpoint')
        store.add('profiles', {'id': 'profile', 'name': 'One expressive voice', 'reference_id': 'everyday',
            'checkpoint_id': 'checkpoint', 'speed': 1.1, 'generation': {'seed': 42, 'num_step': 48},
            'samples': [{'reference_id': 'happy', 'emotion': 'happy', 'speech_type': 'conversation'}]})
        yield session


def payload():
    return {'profile_id': 'profile', 'text': 'Cześć! Welcome.', 'mode': 'manual', 'language': 'pl', 'segments': [
        {'text': 'Cześć! ', 'emotion': 'happy', 'speech_type': 'conversation', 'pace': 'brisk'},
        {'text': 'Welcome.', 'emotion': 'neutral', 'speech_type': 'normal', 'pace': 'normal'}]}


def test_private_render_uses_saved_samples_and_real_scheduler_without_publishing(client, monkeypatch):
    calls = []
    def native(segments, checkpoint_id, speed, **kwargs):
        assert client.app.state.engine_access.locked()
        calls.append((segments, checkpoint_id, speed, kwargs))
        return {'id': 'generated', 'audio_url': '/api/audio/generated.wav', 'duration': 1, 'sample_rate': 24000}
    monkeypatch.setattr(client.app.state.engine, 'synthesize_segments', native)
    before = list(client.app.state.store.data['donations'])
    response = client.post('/api/speech-expression/render', json={**payload(), 'quality': 'fast'})
    assert response.status_code == 200
    assert response.json()['audio_url'] == '/api/audio/generated.wav'
    assert response.json()['delivery_plan']['source'] == 'manual'
    assert [part['reference_id'] for part in calls[0][0]] == ['happy', 'everyday']
    assert ''.join(part['text'] for part in calls[0][0]) == payload()['text']
    assert calls[0][3]['generation']['num_step'] == 16
    assert calls[0][3]['generation']['seed'] == 42
    assert client.app.state.store.find('profiles', 'profile')['generation']['num_step'] == 48
    assert client.app.state.store.data['donations'] == before
    assert not client.app.state.engine_access.locked()


def test_expressive_timeline_uses_the_same_callback_and_exact_native_block_parts(client, monkeypatch):
    calls = []
    def native(**kwargs):
        assert client.app.state.engine_access.locked()
        calls.append(kwargs)
        return {'id': 'compiled', 'audio_url': '/api/audio/compiled.wav', 'duration': 2, 'sample_rate': 24000,
                'blocks': kwargs['blocks'], 'srt_url': '/api/audio/compiled.srt', 'vtt_url': '/api/audio/compiled.vtt'}
    monkeypatch.setattr(client.app.state.engine, 'compile_timeline', native)
    blocks = [{'id': 'one', 'text': 'Cześć!'}, {'id': 'two', 'text': 'Welcome.'}]
    response = client.post('/api/speech-expression/timeline', json={**payload(), 'blocks': blocks})
    assert response.status_code == 200 and response.json()['id'] == 'compiled'
    assert response.json()['delivery_plan']['source'] == 'manual'
    assert [part['reference_id'] for block in calls[0]['blocks'] for part in block['segments']] == ['happy', 'everyday']
    assert all(''.join(part['text'] for part in block['segments']) == block['text'] for block in calls[0]['blocks'])
    assert calls[0]['generation']['num_step'] == 48
    assert client.app.state.store.data['jobs'] == []
    assert client.app.state.store.data['donations'] == []


def test_cancelled_timeline_waits_for_owned_native_work_before_releasing_scheduler(client, monkeypatch):
    entered, finish = threading.Event(), threading.Event()
    def native(**kwargs):
        entered.set()
        assert finish.wait(5)
        return {'id': 'late'}
    monkeypatch.setattr(client.app.state.engine, 'compile_timeline', native)
    request = TimelineRequest(reference_id='everyday', checkpoint_id='checkpoint', blocks=[{'id': 'one', 'text': 'Hello.'}])
    async def scenario():
        task = asyncio.create_task(client.app.state.submit_timeline(request))
        try:
            assert await asyncio.to_thread(entered.wait, 5)
            task.cancel()
            await asyncio.sleep(.01)
            task.cancel()
            await asyncio.sleep(.01)
            assert client.app.state.engine_access.locked()
            assert not task.done()
        finally:
            finish.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert not client.app.state.engine_access.locked()
    client.portal.call(scenario)

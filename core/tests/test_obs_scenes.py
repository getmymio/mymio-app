"""Local protocol server tests, without connecting to a user's OBS instance."""
import asyncio
from copy import deepcopy
import json

from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest
from websockets.asyncio.server import serve

from mymio_heart.app import create_app
from mymio_heart.launchpad_obs import LaunchpadOBSConnection
from mymio_heart.obs import OBSConnection, Connect, authentication
from mymio_heart.storage import Store


class Events:
    def __init__(self):
        self.items = []

    async def publish(self, item):
        self.items.append(item)


async def until(predicate):
    async with asyncio.timeout(5):
        while not predicate():
            await asyncio.sleep(.01)


def test_obs_authenticated_handshake_program_only_and_read_only(tmp_path):
    async def scenario():
        store, events = Store(tmp_path), Events()
        store.data['obs_scene_settings'] = {'enabled': True, 'rules': [{'scene_name': 'Cutscene', 'pause': True}]}
        obs = OBSConnection(store, events, lambda: None)
        received, incoming = [], asyncio.Queue()
        async def server(socket):
            await socket.send(json.dumps({'op': 0, 'd': {'rpcVersion': 1, 'authentication': {'salt': 'salt', 'challenge': 'challenge'}}}))
            identify = json.loads(await socket.recv())
            assert identify['op'] == 1 and identify['d']['authentication'] == authentication('secret', 'salt', 'challenge')
            assert identify['d']['eventSubscriptions'] == 7
            await socket.send(json.dumps({'op': 2, 'd': {'negotiatedRpcVersion': 1}}))
            request = json.loads(await socket.recv()); received.append(request['d']['requestType'])
            await socket.send(json.dumps({'op': 7, 'd': {'requestId': request['d']['requestId'], 'requestStatus': {'result': True}, 'responseData': {'currentProgramSceneName': 'Gameplay', 'scenes': [{'sceneName': 'Gameplay'}, {'sceneName': 'Cutscene'}]}}}))
            while True:
                event = await incoming.get()
                if event is None:
                    return
                await socket.send(json.dumps(event))
        async with serve(server, '127.0.0.1', 0) as listener:
            port = listener.sockets[0].getsockname()[1]
            await obs.connect(Connect(port=port, password='secret'))
            try:
                await until(lambda: obs.status == 'connected')
                assert not obs.policy()['paused']
                await incoming.put({'op': 5, 'd': {'eventType': 'CurrentPreviewSceneChanged', 'eventData': {'sceneName': 'Cutscene'}}})
                await asyncio.sleep(.03)
                assert obs.scene == 'Gameplay' and not obs.policy()['paused']
                await incoming.put({'op': 5, 'd': {'eventType': 'CurrentProgramSceneChanged', 'eventData': {'sceneName': 'Cutscene'}}})
                await until(lambda: obs.policy()['paused'])
                assert events.items[-1]['type'] == 'scene_policy'
                assert received == ['GetSceneList']
                assert 'secret' not in json.dumps(obs.snapshot()) and 'secret' not in store.path.read_text()
            finally:
                await obs.close()
                await incoming.put(None)
        assert obs.task is None and not obs.policy()['paused']
    asyncio.run(scenario())


def test_obs_auth_failure_stops_retry_and_disconnect_can_hold(tmp_path):
    async def scenario():
        calls = []
        async def server(socket):
            calls.append(1)
            await socket.send(json.dumps({'op': 0, 'd': {}}))
            await socket.recv()
            await socket.close(code=4009, reason='Authentication Failed')
        obs = OBSConnection(Store(tmp_path), Events(), lambda: None)
        obs.store.data['obs_scene_settings'] = {'enabled': True, 'disconnected_behavior': 'pause'}
        async with serve(server, '127.0.0.1', 0) as listener:
            await obs.connect(Connect(port=listener.sockets[0].getsockname()[1], password='wrong'))
            await until(lambda: obs.status == 'error')
            assert obs.policy()['paused'] and len(calls) == 1
            assert 'password' in obs.message
            await obs.close()
    asyncio.run(scenario())


def test_new_program_event_wins_over_stale_scene_list_and_refresh_is_coalesced(tmp_path):
    async def scenario():
        obs = OBSConnection(Store(tmp_path), Events(), lambda: None)
        class Socket:
            def __init__(self):
                self.sent = []
            async def send(self, value):
                self.sent.append(json.loads(value))
        obs.socket = Socket()
        obs.status, obs.scene = 'connected', 'Old'
        event = lambda kind, **value: {'op': 5, 'd': {'eventType': kind, 'eventData': value}}
        await obs._frame(event('SceneListChanged'))
        await obs._frame(event('SceneNameChanged'))
        assert len(obs.socket.sent) == 1
        request_id = obs.socket.sent[0]['d']['requestId']
        await obs._frame(event('CurrentProgramSceneChanged', sceneName='New'))
        await obs._frame({'op': 7, 'd': {'requestId': request_id, 'requestStatus': {'result': True},
            'responseData': {'currentProgramSceneName': 'Old', 'scenes': [{'sceneName': 'Old'}, {'sceneName': 'New'}]}}})
        assert obs.scene == 'New' and len(obs.socket.sent) == 2
        await obs._frame(event('CurrentProgramSceneChanged', sceneName='Break'))
        await obs._frame({'op': 7, 'd': {'requestId': obs.socket.sent[-1]['d']['requestId'], 'requestStatus': {'result': True},
            'responseData': {'currentProgramSceneName': 'New', 'scenes': [{'sceneName': 'New'}, {'sceneName': 'Break'}]}}})
        assert obs.scene == 'Break' and obs.scenes == ['New', 'Break'] and not obs.pending
    asyncio.run(scenario())


def test_collection_switch_holds_new_alerts_and_launchpad_until_fresh_scenes(tmp_path):
    async def scenario():
        store = Store(tmp_path)
        store.data['obs_scene_settings'] = {'enabled': True, 'disconnected_behavior': 'continue'}
        obs = LaunchpadOBSConnection(store, Events(), lambda: None)
        sent = []

        class Socket:
            async def send(self, value):
                sent.append(json.loads(value))

        async def event(kind, **fields):
            await obs._frame({'op': 5, 'd': {'eventType': kind, 'eventData': fields}})

        async def scenes_response(request, scene):
            await obs._frame({'op': 7, 'd': {'requestType': 'GetSceneList', 'requestId': request['d']['requestId'],
                'requestStatus': {'result': True}, 'responseData': {'currentProgramSceneName': scene, 'scenes': [{'sceneName': scene}]}}})

        obs.socket = Socket()
        obs.status, obs.scene, obs.scenes = 'connected', 'Old', ['Old']
        await event('SceneListChanged')
        old_request = sent[-1]
        await event('CurrentSceneCollectionChanging', sceneCollectionName='New collection')
        assert obs.scenes == [] and obs.scene is None and obs.policy()['paused']
        await scenes_response(old_request, 'Old')
        await event('SceneCreated', sceneName='Partial')
        await event('CurrentProgramSceneChanged', sceneName='Partial')
        with pytest.raises(HTTPException, match='switching scene collections') as stopped:
            await obs.perform('obs_scene', scene='Old')
        assert stopped.value.status_code == 409 and sent == [old_request] and obs.scene is None
        await event('CurrentSceneCollectionChanged', sceneCollectionName='New collection')
        assert obs.policy()['paused'] and len(sent) == 2
        await scenes_response(sent[-1], 'New')
        assert obs.status == 'connected' and obs.scene == 'New' and obs.scenes == ['New']
        assert not obs.policy()['paused']

    asyncio.run(scenario())


def test_connection_refusal_retries_and_close_joins_worker(tmp_path):
    async def scenario():
        # Reserve then release a random port, rather than assuming OBS is absent.
        async with serve(lambda socket: socket.close(), '127.0.0.1', 0) as listener:
            port = listener.sockets[0].getsockname()[1]
        obs = OBSConnection(Store(tmp_path), Events(), lambda: None)
        await obs.connect(Connect(port=port))
        await until(lambda: obs.status == 'reconnecting')
        assert not obs.policy()['paused']
        worker = obs.task
        await obs.close()
        assert worker.done() and obs.task is None and obs.socket is None
    asyncio.run(scenario())


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path)) as session:
        session.put('/api/live/queue/settings', json={'paused': True, 'review_mode': 'manual'})
        yield session


@pytest.mark.parametrize('payload', [{'host': 'example.com'}, {'host': '192.168.0.2'}, {'host': '127.0.0.1/path'}, {'port': 0}, {'port': True}, {'extra': 'no'}])
def test_obs_connect_rejects_nonlocal_or_invalid_input(client, payload):
    assert client.post('/api/obs/connect', json=payload).status_code == 422


def test_rules_validate_styles_unique_scenes_revision_and_manual_pause(client):
    store, obs = client.app.state.store, client.app.state.obs
    assert client.get('/api/obs/status').json()['settings']['enabled'] is False
    assert client.put('/api/obs/settings', json={'rules': [{'scene_name': 'A', 'appearance_id': 'missing'}]}).status_code == 422
    assert client.put('/api/obs/settings', json={'rules': [{'scene_name': 'A'}, {'scene_name': 'A'}]}).status_code == 422
    assert client.put('/api/obs/settings', json={'enabled': True, 'disconnected_behavior': 'pause', 'expected_revision': 0}).status_code == 200
    assert client.put('/api/obs/settings', json={'expected_revision': 0}).status_code == 409
    assert obs.policy()['paused']
    client.put('/api/obs/settings', json={'enabled': False})
    assert not obs.policy()['paused'] and client.app.state.live_queue.settings.paused
    assert Store(store.root).data['obs_scene_settings']['enabled'] is False


def test_scene_pause_during_generation_holds_audio_without_regenerating_and_retains_manual_pause(client):
    queue, obs, store = client.app.state.live_queue, client.app.state.obs, client.app.state.store
    store.add('profiles', {'id': 'voice-test', 'reference_id': 'reference', 'checkpoint_id': 'fixture', 'speed': 1})
    store.data['live_settings']['appearances'] = [{'id': 'compact', 'name': 'Compact', 'appearance': {'width': 320, 'exit_ms': 0}}]
    assert client.put('/api/obs/settings', json={'enabled': True, 'rules': [{'scene_name': 'Cutscene', 'pause': True}, {'scene_name': 'Gameplay', 'appearance_id': 'compact'}]}).status_code == 200
    obs.status, obs.scene = 'connected', 'Gameplay'
    started, finish = asyncio.Event(), asyncio.Event()
    calls, published = [], []
    async def speak(payload):
        calls.append(payload)
        started.set()
        await finish.wait()
        return {'audio_url': '/api/audio/test.wav', 'duration': 1, 'sample_rate': 24000}
    async def instant(seconds):
        pass
    async def capture(event):
        published.append(event)
    queue.speak, queue.sleep = speak, instant
    client.app.state.events.publish = capture
    item = client.post('/api/donations', json={'user': 'Viewer', 'text': 'Hello!', 'profile_id': 'voice-test', 'amount': 10}).json()
    client.post('/api/live/queue/' + item['id'] + '/approve')
    client.post('/api/live/queue/resume')
    client.portal.call(started.wait)
    obs.scene = 'Cutscene'
    client.portal.call(obs.changed)
    async def release():
        finish.set()
    client.portal.call(release)
    client.portal.call(until, lambda: queue.find(item['id']).get('delivery_phase') == 'waiting_scene')
    assert not any(event['type'] == 'donation' for event in published)
    client.post('/api/live/queue/pause')
    obs.scene = 'Gameplay'
    client.portal.call(obs.changed)
    assert queue.find(item['id'])['delivery_phase'] == 'waiting_scene'
    client.post('/api/live/queue/resume')
    client.portal.call(until, lambda: queue.find(item['id'])['status'] == 'delivered')
    assert len(calls) == 1
    delivered = next(event['donation'] for event in published if event['type'] == 'donation')
    assert delivered['appearance']['width'] == 320 and delivered['appearance_id'] == 'compact'
    assert not any(key.startswith('_') for key in delivered)


def test_memory_capture_atomic_with_delivered_transition(client, monkeypatch):
    store, queue = client.app.state.store, client.app.state.live_queue
    store.data['viewer_memory_settings'] = {'enabled': True}
    async def publish():
        from mymio_heart.schemas import DonationRequest
        return await client.app.state.publish_donation(DonationRequest(user='Repeat', text='Hi', amount=5), source='streamlabs', provider_event_id='one')
    item = client.portal.call(publish)
    assert not store.data.get('viewer_memories')
    before = deepcopy(store.data)
    original = store.save
    def fail():
        raise OSError('disk full')
    monkeypatch.setattr(store, 'save', fail)
    with pytest.raises(OSError):
        queue.transition(item['id'], status='delivered', delivered_at='2099-01-01T00:00:00+00:00')
    assert store.data == before
    monkeypatch.setattr(store, 'save', original)
    queue.transition(item['id'], status='delivered', delivered_at='2099-01-01T00:00:00+00:00')
    assert store.data['viewer_memories'][0]['visits'] == 1
    queue.transition(item['id'], status='delivered')
    assert store.data['viewer_memories'][0]['visits'] == 1

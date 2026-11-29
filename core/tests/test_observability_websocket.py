"""Read-only diagnostics transport; these fixtures never initialize a model."""
import asyncio
import json
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.testclient import WebSocketDenialResponse
from starlette.websockets import WebSocketDisconnect

from mymio_heart import observability as diagnostics
from mymio_heart.storage import Store


@pytest.fixture
def observed(tmp_path):
    store = Store(tmp_path)
    observer = diagnostics.Observer(store)
    store._observability = observer
    yield store, observer
    observer.close()


def app_for(store):
    app = FastAPI()
    app.state.store = store
    app.state.allowed_origins = {'http://localhost:3001', 'http://127.0.0.1:8765'}
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=['localhost', '127.0.0.1', '[::1]', 'testserver'])
    app.include_router(diagnostics.router)
    return app


def initial_snapshot(stream):
    packets = []
    while True:
        packet = stream.receive_json()
        packets.append(packet)
        if packet['type'] == 'operations':
            return packets


def test_websocket_replay_live_packets_reconnect_and_disconnect_are_read_only(observed):
    store, observer = observed
    first = observer.emit(message='Before cursor')
    second = observer.emit(message='Replay this')
    assert not observer._subscribers
    with TestClient(app_for(store)) as client:
        with client.websocket_connect(f'/api/observability/ws?after_id={first["id"]}',
                headers={'origin': 'http://localhost:3001'}) as stream:
            assert initial_snapshot(stream) == [{'type': 'log', 'data': second},
                                                {'type': 'operations', 'data': {'operations': []}}]
            assert len(observer._subscribers) == 1
            live = observer.emit(message='Live event')
            assert stream.receive_json() == {'type': 'log', 'data': live}
            identifier = observer.start('speech', 'Generate speech')
            while True:
                packet = stream.receive_json()
                if packet['type'] == 'operation':
                    break
            assert packet['data']['id'] == identifier
            assert packet['data']['progress'] is None
        assert not observer._subscribers
        with client.websocket_connect(f'/api/observability/ws?after_id={live["id"]}') as stream:
            replay = initial_snapshot(stream)
            assert all(packet['data']['id'] > live['id'] for packet in replay if packet['type'] == 'log')
            assert replay[-1]['data']['operations'][0]['id'] == identifier
        assert not observer._subscribers
    assert observer.settings() == diagnostics.DEFAULT_SETTINGS


def test_operations_only_websocket_skips_log_replay_and_subscriber_queue(observed, monkeypatch):
    store, observer = observed
    monkeypatch.setattr(diagnostics, 'STREAM_HEARTBEAT_SECONDS', 0.05)
    identifier = observer.start('speech', 'Preview speech')
    cursor = observer.emit(message='Already in history')['id']
    with TestClient(app_for(store)) as client:
        with client.websocket_connect(f'/api/observability/ws?mode=operations&after_id={cursor + 1}',
                headers={'origin': 'http://localhost:3001'}) as stream:
            packets = initial_snapshot(stream)
            assert [packet['type'] for packet in packets] == ['operations']
            assert packets[0]['data']['operations'][0]['id'] == identifier
            for index in range(140):
                observer.emit(message=f'Log event {index}')
            observer.update(identifier, stage='Generating speech')
            while True:
                packet = stream.receive_json()
                assert packet['type'] in ('operation', 'operations')
                if packet['type'] == 'operation':
                    assert packet['data']['stage'] == 'Generating speech'
                    break
            observer.finish(identifier)
            while True:
                packet = stream.receive_json()
                assert packet['type'] in ('operation', 'operations')
                if packet['type'] == 'operation':
                    assert packet['data']['status'] == 'complete'
                    break
            assert stream.receive_json()['type'] == 'operations'
        assert not observer._subscribers


@pytest.mark.parametrize('origin', ['', 'null', 'https://evil.example', 'http://localhost:3001.evil.example',
                                    'http://localhost:3001/'])
def test_websocket_rejects_nonmatching_origin_before_subscribing(observed, origin):
    store, observer = observed
    with TestClient(app_for(store)) as client:
        with pytest.raises(WebSocketDisconnect) as failure:
            with client.websocket_connect('/api/observability/ws', headers={'origin': origin}):
                pass
        assert failure.value.code == 1008
    assert not observer._subscribers and not observer.history_path.exists()


@pytest.mark.parametrize('cursor', ['', '-1', '1.2', 'nan', 'abc', '1' * 21])
def test_websocket_rejects_invalid_cursor_without_a_subscription(observed, cursor):
    store, observer = observed
    with TestClient(app_for(store)) as client:
        with pytest.raises(WebSocketDisconnect) as failure:
            with client.websocket_connect('/api/observability/ws?after_id=' + cursor):
                pass
        assert failure.value.code == 1008
    assert not observer._subscribers


def test_websocket_host_uses_application_trusted_host_policy(observed):
    store, observer = observed
    with TestClient(app_for(store)) as client:
        with pytest.raises(WebSocketDenialResponse) as failure:
            with client.websocket_connect('ws://untrusted.example/api/observability/ws'):
                pass
        assert failure.value.status_code == 400
    assert not observer._subscribers


@pytest.mark.parametrize('binary', [False, True])
def test_websocket_client_commands_are_rejected_without_logging_payload(observed, binary):
    store, observer = observed
    with TestClient(app_for(store)) as client:
        with client.websocket_connect('/api/observability/ws') as stream:
            initial_snapshot(stream)
            payload = '{"record_history":false,"prompt":"PRIVATE USER CONTENT"}'
            if binary:
                stream.send_bytes(payload.encode())
            else:
                stream.send_text(payload)
            with pytest.raises(WebSocketDisconnect) as failure:
                stream.receive_json()
            assert failure.value.code == 1008
        assert not observer._subscribers
    assert observer.settings() == diagnostics.DEFAULT_SETTINGS
    assert 'PRIVATE' not in json.dumps(observer.events()) and not observer.history_path.exists()


def test_websocket_requires_a_live_attached_service_and_caps_viewer_count(observed, tmp_path, monkeypatch):
    store, observer = observed
    monkeypatch.setattr(diagnostics, 'MAX_SUBSCRIBERS', 1)
    with TestClient(app_for(store)) as client:
        with client.websocket_connect('/api/observability/ws') as stream:
            initial_snapshot(stream)
            with pytest.raises(WebSocketDisconnect) as failure:
                with client.websocket_connect('/api/observability/ws'):
                    pass
            assert failure.value.code == 1013 and len(observer._subscribers) == 1
        assert not observer._subscribers
    for unavailable in (store, Store(tmp_path / 'unattached')):
        observer.close()
        with TestClient(app_for(unavailable)) as client:
            with pytest.raises(WebSocketDisconnect) as failure:
                with client.websocket_connect('/api/observability/ws'):
                    pass
            assert failure.value.code == 1013


def test_websocket_idle_snapshot_updates_elapsed_without_progress_or_disk_heartbeat(observed, monkeypatch):
    store, observer = observed
    monkeypatch.setattr(diagnostics, 'STREAM_HEARTBEAT_SECONDS', .01)
    identifier = observer.start('speech', 'Loading speech model')
    cursor = observer.events()['latest_id']
    disk = observer._history.query(limit=200)

    async def check():
        socket = SocketFixture(store)
        socket.query_params = {'after_id': str(cursor)}
        task = asyncio.create_task(diagnostics.websocket_stream(socket))
        assert (await asyncio.wait_for(socket.output.get(), 1))['type'] == 'operations'
        observer._operations[identifier]['_started'] -= 10
        packet = await asyncio.wait_for(socket.output.get(), 1)
        assert packet['type'] == 'operations'
        snapshot = packet['data']['operations'][0]
        assert snapshot['elapsed_seconds'] >= 10
        assert snapshot['progress'] is None and snapshot['eta_seconds'] is None
        socket.input.put_nowait({'type': 'websocket.disconnect'})
        await asyncio.wait_for(task, 1)
        assert not observer._subscribers

    asyncio.run(check())
    assert observer._history.query(limit=200) == disk
    assert observer.settings()['show_live_logs'] is False


class SocketFixture:
    def __init__(self, store):
        self.app = SimpleNamespace(state=SimpleNamespace(store=store, allowed_origins=set()))
        self.headers, self.query_params = {}, {}
        self.output, self.input = asyncio.Queue(), asyncio.Queue()
        self.closed = []
        self.block_send = False

    async def accept(self):
        pass

    async def send_json(self, packet):
        if self.block_send:
            await asyncio.Event().wait()
        await self.output.put(packet)

    async def receive(self):
        return await self.input.get()

    async def close(self, code):
        self.closed.append(code)


def assert_no_transport_tasks():
    assert not [task for task in asyncio.all_tasks() if task.get_name().startswith('mymio-observability-')]


def test_websocket_releases_subscriber_and_child_tasks_on_direct_asgi_cancellation(observed):
    store, observer = observed

    async def check():
        socket = SocketFixture(store)
        task = asyncio.create_task(diagnostics.websocket_stream(socket))
        assert (await asyncio.wait_for(socket.output.get(), 1))['type'] == 'operations'
        task.cancel()
        await asyncio.wait_for(task, 1)
        assert not observer._subscribers
        assert_no_transport_tasks()

    asyncio.run(check())


def test_websocket_slow_send_times_out_and_service_shutdown_reaps_tasks(observed, monkeypatch):
    store, observer = observed
    monkeypatch.setattr(diagnostics, 'WS_SEND_TIMEOUT_SECONDS', .01)

    async def check():
        socket = SocketFixture(store)
        socket.block_send = True
        await asyncio.wait_for(diagnostics.websocket_stream(socket), 1)
        assert socket.closed == [1013] and not observer._subscribers
        assert_no_transport_tasks()
        socket = SocketFixture(store)
        task = asyncio.create_task(diagnostics.websocket_stream(socket))
        await asyncio.wait_for(socket.output.get(), 1)
        observer.close()
        await asyncio.wait_for(task, 1)
        assert socket.closed == [1001] and not observer._subscribers
        assert_no_transport_tasks()

    asyncio.run(check())


def test_websocket_uses_bounded_replay_gap_protocol(observed):
    store, original = observed
    original.close()
    observer = diagnostics.Observer(store, event_capacity=2, subscriber_capacity=2)
    store._observability = observer
    expired = observer.emit(message='Expired')
    kept = [observer.emit(message=f'Kept {index}') for index in range(3)]
    try:
        with TestClient(app_for(store)) as client:
            with client.websocket_connect(f'/api/observability/ws?after_id={expired["id"]}') as stream:
                packets = initial_snapshot(stream)
                assert packets[0]['type'] == 'gap' and packets[0]['data']['reason'] == 'history_gap'
                assert [packet['data']['id'] for packet in packets if packet['type'] == 'log'] == [row['id'] for row in kept[-2:]]
            with client.websocket_connect(f'/api/observability/ws?after_id={kept[-1]["id"] + 1}') as stream:
                packets = initial_snapshot(stream)
                assert packets[0]['type'] == 'gap' and packets[0]['data']['reason'] == 'cursor_ahead'
        assert not observer._subscribers
    finally:
        observer.close()

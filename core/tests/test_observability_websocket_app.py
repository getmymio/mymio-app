"""WebSocket diagnostics through the real app's lifecycle and local policy."""
import json
import threading
from concurrent.futures import ThreadPoolExecutor

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
import pytest

from mymio_heart.app import create_app
from mymio_heart.observability_history import HistoryStore


def initial_snapshot(stream):
    messages = []
    while True:
        packet = stream.receive_json()
        messages.append(packet)
        if packet['type'] == 'operations':
            return messages


def test_blocked_history_write_keeps_live_progress_responsive_and_drains_on_shutdown(tmp_path, monkeypatch):
    started, release = threading.Event(), threading.Event()
    original = HistoryStore.import_events

    def slow_commit(self, events):
        started.set()
        assert release.wait(10)
        return original(self, events)

    monkeypatch.setattr(HistoryStore, 'import_events', slow_commit)
    app = create_app(tmp_path)
    with TestClient(app) as client:
        try:
            assert started.wait(3)

            async def live_progress():
                observer = app.state.observability
                operation = observer.start('stream', 'Delivering alert')
                observer.finish(operation, 'complete')
                return operation

            with ThreadPoolExecutor(max_workers=1) as pool:
                pending = pool.submit(client.portal.call, live_progress)
                try:
                    operation = pending.result(timeout=2)
                except TimeoutError:
                    release.set()
                    raise
            operations = client.get('/api/observability/operations').json()['operations']
            assert any(row['id'] == operation and row['status'] == 'complete' for row in operations)
            with client.websocket_connect('/api/observability/ws') as stream:
                packets = initial_snapshot(stream)
                assert any(row['id'] == operation for row in packets[-1]['data']['operations'])
        finally:
            release.set()

    history = HistoryStore(tmp_path)
    try:
        rows = history.query(limit=200)['events']
        assert any(row['operation_id'] == operation and row['event'] == 'operation_complete' for row in rows)
        assert any(row['event'] == 'app_stopped' for row in rows)
    finally:
        history.close()


def test_app_websocket_follows_real_observer_without_enabling_drawer_or_models(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app) as client:
        observer = app.state.observability
        assert client.get('/api/observability/settings').json()['show_live_logs'] is False
        before = (tmp_path / 'metadata.json').read_bytes()
        with client.websocket_connect('/api/observability/ws', headers={'origin': 'http://127.0.0.1:8765'}) as stream:
            initial = initial_snapshot(stream)
            assert initial[-1] == {'type': 'operations', 'data': {'operations': []}}
            assert len(observer._subscribers) == 1
            row = observer.emit(category='system', event='transport_check', message='Zażółć gęślą jaźń.',
                                details={'completed_steps': 2, 'prompt': 'PRIVATE', 'secret': 'SECRET'})
            packet = stream.receive_json()
            assert packet == {'type': 'log', 'data': row}
            assert packet['data']['message'] == 'Zażółć gęślą jaźń.'
            assert 'PRIVATE' not in json.dumps(packet) and 'SECRET' not in json.dumps(packet)
        assert not observer._subscribers
        assert app.state.engine.model is None
        assert (tmp_path / 'metadata.json').read_bytes() == before


def test_app_uses_same_configured_origin_policy_for_websocket(tmp_path, monkeypatch):
    monkeypatch.setenv('MYMIO_ORIGINS', 'http://127.0.0.1:4317')
    app = create_app(tmp_path)
    with TestClient(app) as client:
        for origin in ('', 'https://untrusted.example', 'http://127.0.0.1:4317.untrusted.example'):
            with pytest.raises(WebSocketDisconnect) as error:
                with client.websocket_connect('/api/observability/ws', headers={'origin': origin}):
                    pass
            assert error.value.code == 1008
            assert not app.state.observability._subscribers
        with client.websocket_connect('/api/observability/ws', headers={'origin': 'http://127.0.0.1:4317'}) as stream:
            initial_snapshot(stream)
        assert not app.state.observability._subscribers


def test_app_websocket_pushes_measured_then_indeterminate_stage(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app) as client:
        observer = app.state.observability
        with client.websocket_connect('/api/observability/ws') as stream:
            initial_snapshot(stream)
            identifier = observer.start('speech', 'Transport progress test')
            observer.update(identifier, stage='Generating speech', progress=25, progress_basis='steps',
                            eta_seconds=3, details={'scope': 'stage'})
            while True:
                packet = stream.receive_json()
                if packet['type'] == 'operation' and packet['data']['progress'] == 25:
                    break
            assert packet['data']['remaining_percent'] == 75 and packet['data']['eta_seconds'] == 3
            observer.update(identifier, stage='Decoding speech audio', progress=None, eta_seconds=None)
            while True:
                packet = stream.receive_json()
                if packet['type'] == 'operation' and packet['data']['stage'] == 'Decoding speech audio':
                    break
            assert packet['data']['progress'] is None and packet['data']['eta_seconds'] is None
            observer.finish(identifier)
            while True:
                packet = stream.receive_json()
                if packet['type'] == 'operation' and packet['data']['status'] == 'complete':
                    break
            assert packet['data']['progress'] == 100
        assert not observer._subscribers

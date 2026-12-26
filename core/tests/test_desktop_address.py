"""Exercise the desktop names through Live HTTP and WebSocket entry points."""
import http.client
import shutil
import socket
import ssl
import subprocess

from fastapi.testclient import TestClient
import pytest
from starlette.websockets import WebSocketDisconnect

from mymio_heart.app import create_app
from mymio_heart import desktop_address


def live_app(monkeypatch, tmp_path):
    export = tmp_path / 'live'
    (export / 'voices').mkdir(parents=True)
    (export / 'voices' / 'index.html').write_text('My Voices', encoding='utf-8')
    monkeypatch.setenv('MYMIO_LIVE_DIR', str(export))
    monkeypatch.delenv('MYMIO_WEB_DIR', raising=False)
    monkeypatch.setattr(desktop_address, 'TLS_DIRECTORY', tmp_path)
    return create_app(tmp_path / 'data')


def test_desktop_alias_serves_live_and_allows_its_origin(monkeypatch, tmp_path):
    origin = desktop_address.LOCAL_ORIGIN
    with TestClient(live_app(monkeypatch, tmp_path), base_url=origin) as client:
        assert client.get('/').text == 'My Voices'
        health = client.get('/api/health', headers={'Origin': origin})
        assert health.status_code == 200
        assert health.json()['desktop_browser_origin'] == origin
        assert client.get('/api/health', headers={'Origin': origin + '.example'}).status_code == 403
        assert client.get('/api/health', headers={'Origin': desktop_address.TLS_ORIGIN}).status_code == 403
        assert client.get('/api/health', headers={'Host': 'mymio.localhost.example'}).status_code == 400
        assert client.get('http://127.0.0.1:8765/').text == 'My Voices'
        assert client.get('http://mymio.local/').status_code == 400
        with client.websocket_connect('/api/observability/ws?mode=operations', headers={'Origin': origin}) as stream:
            assert stream.receive_json()['type'] == 'operations'
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect('/api/observability/ws', headers={'Origin': 'http://mymio.local'}):
                pass


def test_invalid_desktop_tls_leaves_direct_and_named_loopback_open(monkeypatch, tmp_path):
    app = live_app(monkeypatch, tmp_path)
    (tmp_path / 'cert.pem').write_text('broken certificate', encoding='utf-8')
    monkeypatch.setattr(desktop_address, 'TLS_PORT', 0)
    with TestClient(app) as client:
        assert client.get(desktop_address.LOCAL_ORIGIN + '/').text == 'My Voices'
        assert client.get('/api/health').json()['desktop_browser_origin'] == desktop_address.LOCAL_ORIGIN


@pytest.mark.skipif(not shutil.which('openssl'), reason='This test generates a temporary certificate with OpenSSL.')
def test_exact_name_has_a_trusted_tls_listener_and_shares_live(monkeypatch, tmp_path):
    app = live_app(monkeypatch, tmp_path)
    cert, key = tmp_path / 'cert.pem', tmp_path / 'key.pem'
    subprocess.run([
        shutil.which('openssl'), 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-subj', '/CN=mymio.local', '-addext', 'subjectAltName=DNS:mymio.local',
        '-keyout', str(key), '-out', str(cert), '-days', '1',
    ], capture_output=True, check=True)
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
    monkeypatch.setattr(desktop_address, 'TLS_PORT', port)

    class Connection(http.client.HTTPSConnection):
        def connect(self):
            connection = socket.create_connection(('127.0.0.1', port), timeout=2)
            self.sock = self._context.wrap_socket(connection, server_hostname=self.host)

    with TestClient(app) as client:
        assert client.get('/api/health').json()['desktop_browser_origin'] == desktop_address.TLS_ORIGIN
        context = ssl.create_default_context(cafile=str(cert))
        connection = Connection('mymio.local', context=context)
        try:
            monkeypatch.setenv('MYMIO_DESKTOP_HOME', 'http://mymio.localhost/')
            connection.request('GET', '/?private=discard')
            response = connection.getresponse()
            assert response.status == 302
            assert response.getheader('Location') == 'http://mymio.localhost/'
            response.read()
            connection.request('GET', '/live/voices/', headers={'Origin': desktop_address.TLS_ORIGIN})
            response = connection.getresponse()
            assert response.status == 200
            assert response.read() == b'My Voices'
        finally:
            connection.close()
    with pytest.raises(OSError):
        socket.create_connection(('127.0.0.1', port), timeout=2)

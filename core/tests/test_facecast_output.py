import base64
import json
import struct
import zlib

import pytest
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart import facecast_output


URL = '/api/facecast/output'
AUTH = {'X-Mymio-Launchpad': '1'}
BUILT_IN = {'v': 1, 'avatar': 'mara', 'background': 'green', 'color': '#17232f', 'size': 100, 'mirror': True}


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50000)) as client:
        yield client


def png(width, height):
    def chunk(kind, value):
        return struct.pack('>I', len(value)) + kind + value + struct.pack('>I', zlib.crc32(kind + value))

    header = chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0))
    data = chunk(b'IDAT', zlib.compress(b'\0' * ((width * 4 + 1) * height)))
    end = chunk(b'IEND', b'')
    return facecast_output.PNG_DATA + base64.b64encode(b'\x89PNG\r\n\x1a\n' + header + data + end).decode()


def test_local_publish_survives_restart_and_preserves_previous_revision(tmp_path):
    design = {'name': 'Żółty smok', 'base': 'ashwing', 'colors': {'primary': '#aabbcc'},
              'features': {'eyes': 'wide'}, 'parts': {'head': 'draconic', 'browY': -19}}
    custom = {**BUILT_IN, 'avatar': design}
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50000)) as first:
        response = first.get(URL)
        assert response.json() == {'output': None}
        assert response.headers['cache-control'] == 'no-store'
        assert first.put(URL, json={'output': BUILT_IN}).status_code == 403

        initial = first.put(URL, headers=AUTH, json={'output': BUILT_IN})
        assert initial.status_code == 200 and initial.json()['output'] == BUILT_IN
        result = first.put(URL, headers=AUTH, json={'output': custom})
        assert result.status_code == 200
        assert result.headers['cache-control'] == 'no-store'
        assert result.json()['revision'] != initial.json()['revision']
        assert result.json()['output'] == custom

    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50000)) as restarted:
        assert restarted.get(URL).json() == result.json()
    assert json.loads((tmp_path / 'facecast' / 'output.json').read_bytes()) == result.json()
    assert 'Żółty smok' not in (tmp_path / 'metadata.json').read_text(encoding='utf-8')


def test_publish_is_desktop_only(tmp_path):
    with TestClient(create_app(tmp_path), client=('192.0.2.1', 50000)) as remote:
        assert remote.get(URL).status_code == 403
        assert remote.put(URL, headers=AUTH, json={'output': BUILT_IN}).status_code == 403


def test_png_layers_and_head_pivot_survive_publish(client):
    layer = png(4, 2)
    snapshot = {**BUILT_IN, 'avatar': 'custom', 'headX': 23, 'headY': 88,
                'layers': {'base': layer, 'head': layer, 'mouthOpen': layer},
                'interaction': {'waterHands': 'tracked', 'outfitTracking': True}}
    response = client.put(URL, headers=AUTH, json={'output': snapshot})
    assert response.status_code == 200
    assert response.json()['output'] == snapshot
    assert client.get(URL).json() == response.json()


def test_publishing_snow_and_turning_it_off(client):
    winter = {**BUILT_IN, 'snow': {'density': 'snowfall', 'wind': 'calm'}}
    response = client.put(URL, headers=AUTH, json={'output': winter})
    assert response.status_code == 200
    assert client.get(URL).json()['output'] == winter

    response = client.put(URL, headers=AUTH, json={'output': BUILT_IN})
    assert response.status_code == 200
    assert client.get(URL).json()['output'] == BUILT_IN


@pytest.mark.parametrize('changes', [
    {'avatar': 'custom'},
    {'avatar': 'custom', 'layers': {'head': png(2, 2)}},
    {'avatar': 'custom', 'layers': {'base': png(4, 2), 'head': png(2, 4)}},
    {'avatar': 'custom', 'layers': {'base': png(1281, 2)}},
    {'avatar': 'custom', 'layers': {'base': png(2, 901)}},
    {'avatar': 'custom', 'layers': {'base': facecast_output.PNG_DATA + 'garbage!'}},
    {'avatar': 'custom', 'layers': {'base': 'data:image/svg+xml;base64,PHN2Zz4='}},
    {'avatar': 'custom', 'layers': {'base': png(2, 2), '../head': png(2, 2)}},
    {'layers': {'base': png(2, 2)}},
    {'headX': 101},
    {'interaction': {'waterHands': 'pointer', 'outfitTracking': True}},
    {'snow': {'density': 'heavy', 'wind': 'breeze'}},
    {'snow': {'density': 'flurries', 'wind': 42}},
])
def test_invalid_output_never_replaces_last_published_avatar(client, changes):
    good = client.put(URL, headers=AUTH, json={'output': BUILT_IN}).json()
    response = client.put(URL, headers=AUTH, json={'output': {**BUILT_IN, **changes}})
    assert response.status_code == 422
    assert client.get(URL).json() == good


def test_oversize_fixed_and_streamed_json_are_rejected(client, monkeypatch):
    monkeypatch.setattr(facecast_output, 'MAX_REQUEST_BYTES', 60)
    fixed = client.put(URL, headers=AUTH, json={'output': BUILT_IN})
    streamed = client.put(URL, headers={**AUTH, 'Content-Type': 'application/json'}, content=iter((b'x' * 31, b'y' * 31)))
    assert fixed.status_code == streamed.status_code == 413
    assert client.get(URL).json() == {'output': None}


def test_publish_notifies_current_obs_connections_after_commit(client, monkeypatch):
    with client.websocket_connect('/ws/events?delivery=2') as facecast, client.websocket_connect('/ws/events') as legacy:
        assert facecast.receive_json()['type'] == legacy.receive_json()['type'] == 'connected'
        published = client.put(URL, headers=AUTH, json={'output': BUILT_IN}).json()
        assert facecast.receive_json() == {'type': 'facecast_output_changed'}
        assert client.get(URL).json() == published

        def write_failure(*args, **kwargs):
            raise OSError('Synthetic failure')

        monkeypatch.setattr(facecast_output, 'atomic_json', write_failure)
        assert client.put(URL, headers=AUTH, json={'output': {**BUILT_IN, 'avatar': 'default'}}).status_code == 503
        assert client.get(URL).json() == published

        client.portal.call(client.app.state.events.publish, {'type': 'test_marker'})
        assert facecast.receive_json() == legacy.receive_json() == {'type': 'test_marker'}

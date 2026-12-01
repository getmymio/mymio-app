import pytest
from fastapi import WebSocketDisconnect
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.facecast_tracking import MAX_FRAME_BYTES


URL = '/ws/facecast/tracking'
ORIGIN = {'Origin': 'http://testserver'}
HAND = {'side': 'left', 'x': -.3, 'y': .43, 'angle': .71, 'openness': .8, 'pinch': .1, 'opacity': 1,
        'thumbRight': False, 'tracked': True, 'observedPinch': .6, 'fingers': [.15, 1, .55, 0, .99]}
POSE = {'eyes': [0, .22], 'brows': [-.12, .20], 'jaw': .31, 'lean': -.04, 'turn': .23, 'nod': -.16,
        'smile': .36, 'pucker': .04, 'tongue': .1, 'duck': 0, 'face': True, 'pitch': .2,
        'handsEnabled': True, 'hands': [HAND]}


def status(enabled):
    return {'type': 'tracking_status', 'active': enabled}


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50000)) as connection:
        yield connection


@pytest.mark.parametrize('interaction', [None, {'waterHands': 'tracked', 'outfitTracking': True}])
def test_pose_reaches_existing_and_late_outputs_and_clears_when_tracking_stops(client, interaction):
    output_url, sender_url = [f'{URL}?role={role}' for role in ('output', 'sender')]
    with client.websocket_connect(output_url, headers=ORIGIN) as output:
        assert output.receive_json() == status(False)
        with client.websocket_connect(sender_url, headers=ORIGIN) as sender:
            assert sender.receive_json() == status(True)
            assert output.receive_json() == status(True)
            frame = {'type': 'pose', 'pose': POSE if interaction is None else {**POSE, 'interaction': interaction}}
            sender.send_json(frame)
            assert output.receive_json() == frame
            with client.websocket_connect(output_url, headers=ORIGIN) as joined:
                assert joined.receive_json() == status(True)
                assert joined.receive_json() == frame
        assert output.receive_json() == status(False)
        assert client.app.state.facecast_tracking.latest is None


def test_second_sender_explains_contention_without_displacing_first(client):
    with client.websocket_connect(f'{URL}?role=sender') as primary:
        assert primary.receive_json() == status(True)
        with client.websocket_connect(f'{URL}?role=sender') as duplicate:
            with pytest.raises(WebSocketDisconnect) as denied:
                duplicate.receive_json()
            assert denied.value.code == 1008
            assert 'already sharing tracking' in denied.value.reason
        with client.websocket_connect(f'{URL}?role=output') as output:
            assert output.receive_json() == status(True)
            frame = {'type': 'pose', 'pose': POSE}
            primary.send_json(frame)
            assert output.receive_json() == frame

    with client.websocket_connect(f'{URL}?role=sender') as replacement:
        assert replacement.receive_json() == status(True)


@pytest.mark.parametrize('role', ['sender', 'output'])
def test_rejects_cross_site_and_remote_connection(client, tmp_path, role):
    url = f'{URL}?role={role}'
    with pytest.raises(WebSocketDisconnect) as foreign:
        with client.websocket_connect(url, headers={'Origin': 'https://example.invalid'}):
            pytest.fail('Cross-site tracking socket was accepted')
    assert foreign.value.code == 1008

    with TestClient(create_app(tmp_path / 'other'), client=('192.0.2.1', 50000)) as remote:
        with pytest.raises(WebSocketDisconnect) as nonlocal_peer:
            with remote.websocket_connect(url, headers=ORIGIN):
                pytest.fail('Remote tracking socket was accepted')
        assert nonlocal_peer.value.code == 1008


@pytest.mark.parametrize(('pose', 'code'), [
    ({**POSE, 'lean': .75}, 1008),
    ({**POSE, 'eyes': [float('nan'), 0]}, 1008),
    ({**POSE, 'hands': [HAND, HAND, HAND]}, 1008),
    ({**POSE, 'hands': [{**HAND, 'opacity': True}]}, 1008),
    ({**POSE, 'camera': 'ignored, no raw camera input allowed'}, 1008),
    ({**POSE, 'interaction': {'waterHands': 'tracked', 'outfitTracking': 'yes'}}, 1008),
    ('é' * (MAX_FRAME_BYTES // 2 + 1), 1009),
    (b'raw camera bytes', 1003),
])
def test_rejects_invalid_and_excess_frames_without_broadcasting_them(client, pose, code):
    with client.websocket_connect(f'{URL}?role=output') as output:
        assert output.receive_json() == status(False)
        with client.websocket_connect(f'{URL}?role=sender') as sender:
            assert sender.receive_json() == output.receive_json() == status(True)
            if isinstance(pose, bytes):
                sender.send_bytes(pose)
            elif isinstance(pose, str):
                sender.send_text(pose)
            else:
                sender.send_json({'type': 'pose', 'pose': pose})
            with pytest.raises(WebSocketDisconnect) as denied:
                sender.receive_json()
            assert denied.value.code == code
        assert output.receive_json() == status(False)

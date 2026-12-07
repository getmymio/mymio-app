import pytest
from fastapi import WebSocketDisconnect
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.facecast_tracking import MAX_FRAME_BYTES


URL = '/ws/facecast/tracking'
V2_URL = '/ws/facecast/v2/tracking'
V2_CAPABILITIES = {'gaze': True, 'mouth': True, 'handDetail': True, 'palmWidth': True}
ORIGIN = {'Origin': 'http://testserver'}
HAND = {'side': 'left', 'x': -.3, 'y': .43, 'angle': .71, 'openness': .8, 'pinch': .1, 'opacity': 1,
        'thumbRight': False, 'tracked': True, 'observedPinch': .6, 'fingers': [.15, 1, .55, 0, .99]}
HAND_DETAIL = {'curl': [0, .25, .5, .75, 1], 'spread': [-1, -.4, 0, .4, 1]}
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
            assert len(client.app.state.facecast_tracking.outputs) == 1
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


@pytest.mark.parametrize(('channels', 'expected_channels'), [
    pytest.param({}, {}, id='older-v2-sender'),
    pytest.param({'gazeX': -1, 'gazeY': 1}, {'gazeX': -1, 'gazeY': 1}, id='gaze-only'),
    pytest.param({'gazeX': None, 'gazeY': 0}, {'gazeY': 0}, id='null-gaze'),
    pytest.param({'mouthWide': 0.62, 'lipPress': 0.24}, {'mouthWide': 0.62, 'lipPress': 0.24}, id='mouth-only'),
    pytest.param(
        {'gazeX': -0.7, 'mouthWide': 0, 'lipPress': 1},
        {'gazeX': -0.7, 'mouthWide': 0, 'lipPress': 1},
        id='gaze-and-mouth',
    ),
    pytest.param({'mouthWide': None, 'lipPress': 0}, {'lipPress': 0}, id='null-mouth'),
    pytest.param(
        {'hands': [{**HAND, **HAND_DETAIL}, {**HAND, 'side': 'right'}]},
        {'hands': [{**HAND, **HAND_DETAIL}, {**HAND, 'side': 'right'}]},
        id='mixed-hand-detail',
    ),
    pytest.param(
        {'hands': [{**HAND, 'curl': None, 'spread': HAND_DETAIL['spread']}]},
        {'hands': [{**HAND, 'spread': HAND_DETAIL['spread']}]},
        id='null-curl',
    ),
    pytest.param(
        {'hands': [{**HAND, **HAND_DETAIL, 'palmWidth': .34}, {**HAND, 'side': 'right'}]},
        {'hands': [{**HAND, **HAND_DETAIL, 'palmWidth': .34}, {**HAND, 'side': 'right'}]},
        id='palm-width-and-older-hand',
    ),
])
def test_v1_and_v2_serve_independent_tracking_streams(client, channels, expected_channels):
    with client.websocket_connect(f'{URL}?role=sender') as v1, client.websocket_connect(f'{V2_URL}?role=sender') as v2:
        assert v1.receive_json() == status(True)
        assert v2.receive_json() == {**status(True), **V2_CAPABILITIES}
        with client.websocket_connect(f'{URL}?role=output') as old, client.websocket_connect(f'{V2_URL}?role=output') as new:
            assert old.receive_json() == new.receive_json() == status(True)
            legacy = {'type': 'pose', 'pose': {**POSE, 'jaw': .12}}
            current = {**POSE, 'jaw': .82}
            v1.send_json(legacy)
            v2.send_json({'type': 'pose', 'pose': {**current, **channels}})
            assert old.receive_json() == legacy
            expected = {'type': 'pose', 'pose': {**current, **expected_channels}}
            assert new.receive_json() == expected
            with client.websocket_connect(f'{V2_URL}?role=output') as late:
                assert late.receive_json() == status(True)
                assert late.receive_json() == expected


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


@pytest.mark.parametrize(('url', 'pose', 'code'), [
    (URL, {**POSE, 'lean': .75}, 1008),
    (URL, {**POSE, 'eyes': [float('nan'), 0]}, 1008),
    (URL, {**POSE, 'hands': [HAND, HAND, HAND]}, 1008),
    (URL, {**POSE, 'hands': [{**HAND, 'opacity': True}]}, 1008),
    (URL, {**POSE, 'camera': 'ignored, no raw camera input allowed'}, 1008),
    (URL, {**POSE, 'interaction': {'waterHands': 'tracked', 'outfitTracking': 'yes'}}, 1008),
    (URL, {**POSE, 'gazeX': 0}, 1008),
    (URL, {**POSE, 'mouthWide': .5}, 1008),
    (URL, {**POSE, 'lipPress': .5}, 1008),
    (URL, {**POSE, 'hands': [{**HAND, **HAND_DETAIL}]}, 1008),
    (URL, {**POSE, 'hands': [{**HAND, 'palmWidth': .6}]}, 1008),
    (URL, 'é' * (MAX_FRAME_BYTES // 2 + 1), 1009),
    (URL, b'raw camera bytes', 1003),
    (V2_URL, {**POSE, 'gazeX': -1.01}, 1008),
    (V2_URL, {**POSE, 'gazeY': 1.01}, 1008),
    (V2_URL, {**POSE, 'gazeX': True}, 1008),
    (V2_URL, {**POSE, 'gazeY': '0'}, 1008),
    (V2_URL, {**POSE, 'gazeX': float('nan')}, 1008),
    (V2_URL, {**POSE, 'mouthWide': -.01}, 1008),
    (V2_URL, {**POSE, 'lipPress': 1.01}, 1008),
    (V2_URL, {**POSE, 'mouthWide': False}, 1008),
    (V2_URL, {**POSE, 'lipPress': '0.5'}, 1008),
    (V2_URL, {**POSE, 'mouthWide': float('inf')}, 1008),
    (V2_URL, {**POSE, 'hands': [{**HAND, 'curl': [0, 0, 0, 0]}]}, 1008),
    (V2_URL, {**POSE, 'hands': [{**HAND, 'curl': [0, 0, 0, 0, 1.01]}]}, 1008),
    (V2_URL, {**POSE, 'hands': [{**HAND, 'curl': [0, 0, 0, 0, False]}]}, 1008),
    (V2_URL, {**POSE, 'hands': [{**HAND, 'spread': [-1.01, 0, 0, 0, 0]}]}, 1008),
    (V2_URL, {**POSE, 'hands': [{**HAND, 'spread': [0, 0, 0, 0, float('nan')]}]}, 1008),
    (V2_URL, {**POSE, 'hands': [{**HAND, 'spread': [0, 0, 0, 0, '1']}]}, 1008),
    (V2_URL, {**POSE, 'hands': [{**HAND, 'palmWidth': .33}]}, 1008),
    (V2_URL, {**POSE, 'hands': [{**HAND, 'palmWidth': 1.01}]}, 1008),
    (V2_URL, {**POSE, 'hands': [{**HAND, 'palmWidth': '0.7'}]}, 1008),
])
def test_rejects_invalid_and_excess_frames_without_broadcasting_them(client, url, pose, code):
    with client.websocket_connect(f'{url}?role=output') as output:
        assert output.receive_json() == status(False)
        with client.websocket_connect(f'{url}?role=sender') as sender:
            assert sender.receive_json() == ({**status(True), **V2_CAPABILITIES} if url == V2_URL else status(True))
            assert output.receive_json() == status(True)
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

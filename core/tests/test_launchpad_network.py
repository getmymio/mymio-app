"""Exercise the desktop admin API and a real isolated Wi-Fi listener on loopback."""
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor
import asyncio
import json
import shutil
import socket
import ssl
import subprocess
import threading
import time
from urllib.parse import urlsplit

from fastapi.testclient import TestClient
import httpx
import pytest
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.sync.client import connect

from mymio_heart.app import create_app
from mymio_heart import launchpad_network as net


ADMIN = {'X-Mymio-Launchpad': '1'}
LOCAL_ORIGIN = {'Origin': 'http://127.0.0.1:8765'}


@pytest.fixture
def announcements(monkeypatch):
    calls = []

    class Published:
        async def close(self):
            calls.append('withdrawn')

    async def announce(address, port, scheme):
        calls.append((address, port, scheme))
        return Published()

    monkeypatch.setattr(net, 'announce_launchpad', announce)
    return calls


@pytest.fixture
def live(tmp_path, monkeypatch, announcements):
    root = tmp_path / 'live'
    (root / 'launchpad').mkdir(parents=True)
    chunks = root / '_next/static/chunks'
    chunks.mkdir(parents=True)
    (chunks / 'pad.js').write_text('/* pad */')
    (chunks / 'other.js').write_text('/* other page */')
    (root / 'launchpad/index.html').write_text('<script src="/live/_next/static/chunks/pad.js"></script>Launchpad')
    (root / 'launchpad.webmanifest').write_text('{"display":"standalone"}')
    monkeypatch.setenv('MYMIO_LIVE_DIR', str(root))
    monkeypatch.setattr(net, 'local_addresses', lambda: ['127.0.0.1'])
    monkeypatch.setattr(net, 'listen_ports', lambda scheme: (0,))
    for key in ('CERT', 'KEY', 'PASSWORD'):
        monkeypatch.delenv('MYMIO_LAUNCHPAD_TLS_' + key, raising=False)
    with TestClient(create_app(tmp_path / 'data'), client=('127.0.0.1', 50001)) as desktop:
        yield desktop


@contextmanager
def peer(live, role='operator'):
    response = live.put('/api/launchpad/network', headers=ADMIN, json={'enabled': True, 'role': role})
    assert response.status_code == 200, response.text
    net_status = response.json()
    origin = 'http://' + urlsplit(net_status['urls'][0]).netloc
    with httpx.Client(base_url=origin, timeout=4, trust_env=False, headers={'Origin': origin}) as device:
        yield device, origin, net_status['pair_code']


def wire(origin, device):
    token = device.cookies.get(net.COOKIE)
    return connect(origin.replace('http://', 'ws://') + '/ws/launchpad', origin=origin, proxy=None,
                   additional_headers={'Cookie': net.COOKIE + '=' + token} if token else None, open_timeout=4)


def msg(stream, kind):
    while True:
        data = json.loads(stream.recv(timeout=4))
        if data['type'] == kind:
            return data


def test_page_isolated_pairing_revocation_and_listener_shutdown(live):
    assert live.get('/api/launchpad/network').json()['enabled'] is False
    assert live.put('/api/launchpad/network', json={'enabled':True}).status_code == 403
    assert live.post('/api/launchpad/run/pause').status_code == 403
    assert live.get('/api/launchpad/access').json() == {'remote':False,'paired':True}
    assert live.get('/lunchpad/', follow_redirects=False).headers['location'] == '/live/launchpad/'
    with peer(live) as (device, origin, code):
        assert 'Launchpad' in device.get('/live/launchpad/').text
        assert device.get('/live/_next/static/chunks/pad.js').status_code == 200
        assert device.get('/live/launchpad.webmanifest').status_code == 200
        assert device.get('/api/launchpad/access').json() == {'remote':True,'paired':False}
        for path in ('/openapi.json','/docs','/api/health','/api/launchpad/network','/live/_next/static/chunks/other.js'):
            assert device.get(path).status_code == 404
        assert device.post('/api/launchpad/run/pause', headers=ADMIN).status_code == 404
        assert device.get('/live/launchpad/', headers={'Host':'unrelated.example'}).status_code == 403
        assert device.post('/api/launchpad/pair', json={'code':code}, headers={'Origin':'https://unrelated.example'}).status_code == 403
        with wire(origin, device) as stream:
            assert msg(stream,'pair_required') == {'type':'pair_required'}
            with pytest.raises(ConnectionClosed) as closed:
                stream.recv(timeout=4)
            assert closed.value.rcvd.code == 4401
        pairing = device.post('/api/launchpad/pair', json={'code':code})
        assert pairing.status_code == 200
        assert 'HttpOnly' in pairing.headers['set-cookie'] and 'SameSite=strict' in pairing.headers['set-cookie']
        assert device.post('/api/launchpad/pair', json={'code':code}).status_code == 409
        assert device.get('/api/launchpad/access').json()['paired']
        assert live.get('/api/launchpad/network').json()['paired_devices'] == 1
        with wire(origin,device) as stream:
            assert msg(stream,'state')['state']['queue']['paused'] is False
            revoked = live.put('/api/launchpad/network', headers=ADMIN, json={'enabled':True,'revoke':True}).json()
            assert revoked['paired_devices'] == 0 and revoked['pair_code']
            assert msg(stream,'pair_required')
        assert device.get('/api/launchpad/access').json()['paired'] is False
        port = urlsplit(origin).port
        assert live.put('/api/launchpad/network', headers=ADMIN, json={'enabled':False}).json()['enabled'] is False
        with pytest.raises(OSError):
            socket.create_connection(('127.0.0.1',port),timeout=1)


def test_rebuilt_pad_assets_refresh_while_a_device_stays_paired(live, tmp_path, announcements):
    root = tmp_path / 'live'
    entry = root / 'launchpad/index.html'
    chunks = root / '_next/static/chunks'
    (entry.parent / 'board').mkdir()
    (entry.parent / 'board/index.html').write_text('<script src="/live/_next/static/chunks/other.js"></script>')
    with peer(live) as (device, origin, code):
        assert 'chunks/pad.js' in device.get('/live/launchpad/').text
        assert device.post('/api/launchpad/pair', json={'code': code}).is_success
        with wire(origin, device) as stream:
            assert msg(stream, 'state')['state']['queue']['paused'] is False
            updated = '<script src="/live/_next/static/chunks/next-pad.js"></script><link href="/live/_next/static/chunks/next-pad.css">'
            replacement = entry.with_suffix('.tmp')
            replacement.write_text(updated)
            replacement.replace(entry)

            # An incomplete export must not publish a new page or widen the
            # active allowlist. The existing device keeps its WebSocket.
            (chunks / 'next-pad.js').write_text('/* updated pad */')
            pending = device.get('/live/launchpad/')
            assert pending.status_code == 503 and pending.headers['retry-after']
            assert device.get('/live/_next/static/chunks/next-pad.js').status_code == 404
            assert device.get('/live/_next/static/chunks/pad.js').is_success

            (chunks / 'next-pad.css').write_text('.pad { color: blue }')
            with ThreadPoolExecutor(max_workers=2) as pool:
                responses = list(pool.map(device.get, ['/live/launchpad/', '/live/launchpad/index.html']))
            assert all(page.status_code == 200 and page.text == updated for page in responses)
            for asset in ('next-pad.js', 'next-pad.css'):
                assert device.get('/live/_next/static/chunks/'+asset).is_success
            for forbidden in ('/live/_next/static/chunks/other.js', '/live/_next/static/chunks/pad.js',
                              '/live/launchpad/board/', '/live/launchpad/board/index.html', '/api/launchpad/network'):
                assert device.get(forbidden).status_code == 404
            assert device.get('/api/launchpad/access').json()['paired']
            stream.send(json.dumps({'type':'command','id':'post-build','op':'run_tile','data':{'tile_id':'pause'}}))
            assert msg(stream, 'reply')['ok']
            assert live.app.state.live_queue.settings.paused
            assert live.get('/api/launchpad/network').json()['paired_devices'] == 1
            assert len(announcements) == 1


def test_friendly_address_redirects_pairs_and_runs_on_same_origin(live, announcements):
    with peer(live) as (device, origin, code):
        status = live.get('/api/launchpad/network').json()
        port = status['port']
        friendly = f'http://mymio.local:{port}'
        local_host = {'Host': urlsplit(friendly).netloc, 'Origin': friendly}
        assert status['friendly_url'] == friendly+'/launchpad'
        assert status['urls'] == [origin+'/live/launchpad/']
        assert announcements == [('127.0.0.1', port, 'http')]
        for short in ('/launchpad', '/launchpad/', '/lunchpad', '/lunchpad/'):
            assert device.get(short, headers=local_host).headers['location'] == '/live/launchpad/'
        page = device.get('/live/launchpad/', headers=local_host)
        assert page.is_success and f'ws://mymio.local:{port}' in page.headers['content-security-policy']
        assert net.COOKIE not in device.cookies
        for incorrect in (origin, 'https://mymio.local', 'http://mymio.local', friendly+'.example'):
            assert device.post('/api/launchpad/pair', json={'code':code},
                               headers={**local_host, 'Origin':incorrect}).status_code == 403
        result = device.post('/api/launchpad/pair', json={'code':code}, headers=local_host)
        assert result.is_success and 'Domain=' not in result.headers['set-cookie']
        cookie = {'Cookie': net.COOKIE+'='+result.cookies[net.COOKIE]}
        target = friendly.replace('http:', 'ws:')+'/ws/launchpad'
        # Connect to the real listener with the same Host/Origin a phone uses
        # after DNS resolution, without changing this computer's local DNS.
        with socket.create_connection(('127.0.0.1',port)) as client_socket:
            with connect(target, sock=client_socket, proxy=None, origin=friendly, additional_headers=cookie) as stream:
                assert msg(stream, 'state')['state']['board']['tiles']
                stream.send(json.dumps({'type':'command','id':'alias','op':'run_tile','data':{'tile_id':'pause'}}))
                assert msg(stream, 'reply')['ok']
        with socket.create_connection(('127.0.0.1',port)) as client_socket, pytest.raises(InvalidStatus):
            with connect(target, sock=client_socket, proxy=None, origin=origin, additional_headers=cookie):
                pass
        assert live.put('/api/launchpad/network', headers=ADMIN, json={'enabled':False}).is_success
        assert announcements[-1] == 'withdrawn'


def test_friendly_host_on_standard_port_requires_its_own_origin(live, tmp_path):
    transport = live.app.state.launchpad_connection
    app = transport.make_remote(net.PadFiles(tmp_path/'live'), '192.168.1.40', 80)
    with TestClient(app, base_url='http://mymio.local') as client:
        assert client.get('/lunchpad/').is_success
        for host, origin in [('mymio.local','http://mymio.local:80'), ('MYMIO.LOCAL:80','http://mymio.local')]:
            response = client.get('/api/launchpad/access', headers={'Host':host,'Origin':origin})
            assert response.is_success and response.json()['remote']
        for host, origin in [('mymio.local','http://192.168.1.40'), ('192.168.1.40','http://mymio.local'),
                             ('mymio.local:8766','http://mymio.local:8766'), ('mymio.local.example','http://mymio.local.example')]:
            assert client.get('/api/launchpad/access', headers={'Host':host,'Origin':origin}).status_code == 403
        assert net.host_port(net.HOSTNAME,80,'http') == 'mymio.local'
        assert net.host_port(net.HOSTNAME,443,'https') == 'mymio.local'


def test_open_listener_preserves_occupied_ports_and_uses_fallback(monkeypatch):
    assert net.listen_ports('http') == (80,8766,0) and net.listen_ports('https') == (443,8766,0)
    with socket.socket() as first, socket.socket() as second:
        for existing in (first,second):
            existing.bind(('127.0.0.1',0))
            existing.listen()
        blocked=[listener.getsockname()[1] for listener in (first,second)]
        monkeypatch.setattr(net, 'listen_ports', lambda scheme:(*blocked,0))
        with net.open_listener('127.0.0.1','http') as actual:
            assert actual.getsockname()[1] not in blocked
            for existing in (first,second):
                with socket.create_connection(existing.getsockname(),timeout=2):
                    conn,_=existing.accept()
                    conn.close()


def test_failed_announcement_keeps_direct_ip_pairing(live, monkeypatch):
    async def unavailable(address, port, scheme):
        raise net.AdvertiseError('The local name belongs to another device. Use the direct IP address.')

    monkeypatch.setattr(net, 'announce_launchpad', unavailable)
    with peer(live) as (device, origin, code):
        status = live.get('/api/launchpad/network').json()
        assert status['enabled'] and status['friendly_url'] is None and 'another device' in status['friendly_notice']
        assert status['urls'] == [origin+'/live/launchpad/']
        assert device.post('/api/launchpad/pair', json={'code':code}).is_success


@pytest.mark.parametrize('failure', ['adapter-gone','server-stopped'])
def test_discovery_is_withdrawn_when_listener_becomes_unusable(live, monkeypatch, announcements, failure):
    monkeypatch.setattr(net, 'INTERFACE_CHECK_SECONDS', .05)
    with peer(live):
        transport = live.app.state.launchpad_connection
        if failure == 'adapter-gone':
            monkeypatch.setattr(net, 'local_addresses', lambda: [])
            transport.checked = 0
        else:
            transport.network_server.should_exit = True

        async def withdrawn():
            async with asyncio.timeout(4):
                while transport.server_task is not None or announcements[-1] != 'withdrawn':
                    await asyncio.sleep(.025)

        # Check the background lifecycle without refreshing the status endpoint.
        live.portal.call(withdrawn)
        status = live.get('/api/launchpad/network').json()
        assert not status['enabled'] and status['friendly_url'] is None and status['urls'] == []
        assert status['error'] and status['pair_code'] is None


def test_remote_and_desktop_share_state_and_command_receipts(live):
    with peer(live) as (device, origin, code), live.websocket_connect('/ws/launchpad', headers=LOCAL_ORIGIN) as desk:
        assert device.post('/api/launchpad/pair', json={'code':code}).is_success
        assert desk.receive_json()['type']=='state'
        op={'type':'command','id':'pause-button','op':'run_tile','data':{'tile_id':'pause'}}
        with wire(origin,device) as stream:
            assert msg(stream,'state')['state']['queue']['paused'] is False
            stream.send(json.dumps(op))
            result=msg(stream,'reply')
            assert result['ok'] and result['result']['steps'][0]['message']=='Upcoming alerts paused.'
            assert desk.receive_json()['state']['queue']['paused']
        assert live.post('/api/launchpad/run/resume',headers=ADMIN).is_success
        with wire(origin,device) as reconnected:
            msg(reconnected,'state')
            reconnected.send(json.dumps(op))
            assert msg(reconnected,'reply')==result
            assert not live.app.state.live_queue.settings.paused
            reconnected.send(json.dumps({**op,'data':{'tile_id':'resume'}}))
            assert not msg(reconnected,'reply')['ok']
            reconnected.send(json.dumps({**op,'id':'1','op':'arbitrary','data':{}}))
            assert 'not available' in msg(reconnected,'reply')['error']
            reconnected.send(b'raw')
            with pytest.raises(ConnectionClosed) as closed:
                reconnected.recv(timeout=4)
            assert closed.value.rcvd.code==1003
        with pytest.raises(InvalidStatus):
            with connect(origin.replace('http://','ws://')+'/ws/launchpad',origin='http://unrelated.example',proxy=None):
                pass
        desk.close()

        async def disconnected():
            async with asyncio.timeout(2):
                while live.app.state.launchpad_connection.sockets.subscribers:
                    await asyncio.sleep(.01)

        live.portal.call(disconnected)


def test_momentary_release_on_paired_socket_disconnect(live):
    service = live.app.state.launchpad
    live.portal.call(service.command, 'save_board', {'revision': 0, 'tiles': [
        {'id': 'held', 'label': 'Hold delivery', 'color': 'violet', 'icon': 'pause', 'behavior': 'momentary',
         'steps': [{'action': 'queue_pause', 'value': True}],
         'alternate_steps': [{'action': 'queue_pause', 'value': False}]},
    ]})
    with peer(live) as (device, origin, code):
        assert device.post('/api/launchpad/pair', json={'code': code}).is_success
        with wire(origin, device) as stream:
            msg(stream, 'state')
            data = {'tile_id': 'held', 'activation_id': 'held-from-phone'}
            stream.send(json.dumps({'type': 'command', 'id': 'press', 'op': 'run_tile', 'data': data}))
            assert msg(stream, 'reply')['ok']
            assert live.app.state.live_queue.settings.paused

        async def wait_for_release():
            async with asyncio.timeout(2):
                while service.momentaries:
                    await asyncio.sleep(.01)

        live.portal.call(wait_for_release)
        assert not live.app.state.live_queue.settings.paused


def test_moderator_socket_only_accepts_scoped_actions(live, monkeypatch):
    requests = []
    async def execute(op, data):
        requests.append((op, data))
        return {'predictions': [], 'message': 'Prediction started.'}

    service = live.app.state.launchpad
    monkeypatch.setattr(service.twitch, 'execute', execute)
    settings = {'title': 'Will we win?', 'outcomes': ['Yes', 'No'], 'duration': 60}
    prediction = {'action': 'twitch_create_prediction', 'settings': settings}
    live.portal.call(service.command, 'save_board', {'revision': 0, 'tiles': [
        {'id': 'prediction', 'label': 'Start match prediction', 'color': 'blue', 'icon': 'star', 'steps': [prediction]},
        {'id': 'macro', 'label': 'Start break', 'color': 'violet', 'icon': 'pause', 'steps': [prediction, {'action': 'queue_pause', 'value': False}]},
        {'id': 'hold', 'label': 'Hold', 'color': 'violet', 'icon': 'pause', 'behavior': 'hold', 'steps': [prediction],
         'alternate_steps': [{'action': 'queue_pause', 'value': False}]},
    ]})
    with peer(live, 'moderator') as (device, origin, code):
        assert device.post('/api/launchpad/pair', json={'code': code}).is_success
        assert device.get('/api/launchpad/access').json() == {'remote': True, 'paired': True, 'role': 'moderator'}
        with wire(origin, device) as stream:
            msg(stream, 'state')
            operations = (
                ('run_tile', {'tile_id': 'macro'}, False),
                ('run_tile', {'tile_id': 'hold'}, False),
                ('twitch_update_channel', {'title': 'New title'}, False),
                ('queue_pause', {'value': True}, True),
                ('run_tile', {'tile_id': 'prediction'}, True),
            )
            for index, (op, data, expected) in enumerate(operations):
                stream.send(json.dumps({'type': 'command', 'op': op, 'data': data, 'id': str(index)}))
                result = msg(stream, 'reply')
                assert result['ok'] is expected
                if not expected:
                    assert 'paired moderator' in result['error']
            assert live.app.state.live_queue.settings.paused
    assert requests == [('twitch_create_prediction', settings)]


def test_paired_moderator_can_submit_a_prompted_poll_and_retry_the_same_receipt(live, monkeypatch):
    calls = []

    async def start_poll(op, payload):
        calls.append((op, payload))
        return {'message': 'Poll started.'}

    service = live.app.state.launchpad
    monkeypatch.setattr(service.twitch, 'execute', start_poll)
    live.portal.call(service.command, 'save_board', {'revision': 0, 'tiles': [
        {'id': 'quick-poll', 'label': 'New poll', 'color': 'blue', 'icon': 'star', 'behavior': 'prompt',
         'steps': [{'action': 'chatbot_poll_prompt', 'settings': {'target': 'twitch', 'platform': 'twitch'}}]},
    ]})
    prompt = {'title': 'Next game?', 'choices': ['Chess', 'Go']}
    frame = {'type': 'command', 'op': 'run_tile', 'id': 'moderator-poll', 'data': {'tile_id': 'quick-poll', 'prompt': prompt}}
    with peer(live, 'moderator') as (device, origin, code):
        assert device.post('/api/launchpad/pair', json={'code': code}).is_success
        with wire(origin, device) as stream:
            assert msg(stream, 'state')['state']['input_buttons'] is True
            stream.send(json.dumps(frame))
            receipt = msg(stream, 'reply')
            assert receipt['ok'] and receipt['result']['message'] == 'Poll started.'
        with wire(origin, device) as reconnected:
            reconnected.send(json.dumps(frame))
            assert msg(reconnected, 'reply') == receipt
    assert calls == [('twitch_create_poll', {**prompt, 'duration': 60})]


def test_guess_throttling_expiry_and_missing_hardware(live, monkeypatch):
    with peer(live) as (device, _, code):
        wrong = '000000' if code != '000000' else '111111'
        for _ in range(5):
            assert device.post('/api/launchpad/pair', json={'code':wrong}).status_code == 403
        assert device.post('/api/launchpad/pair', json={'code':code}).status_code == 429
        status=live.put('/api/launchpad/network', headers=ADMIN, json={'enabled':True,'renew_code':True}).json()
        live.app.state.launchpad_connection.code_deadline=time.monotonic()-1
        assert device.post('/api/launchpad/pair',json={'code':status['pair_code']}).status_code == 409
        assert live.get('/api/launchpad/network').json()['pair_code'] is None
    assert live.put('/api/launchpad/network', headers=ADMIN, json={'enabled':False}).is_success
    monkeypatch.setattr(net,'local_addresses',lambda:[])
    fail=live.put('/api/launchpad/network',headers=ADMIN,json={'enabled':True})
    assert fail.status_code==409 and 'same private network' in fail.json()['detail']


def test_macro_finishes_after_phone_sleeps_and_is_not_replayed(live):
    entered, finished = threading.Event(), threading.Event()
    calls = []

    async def slow_macro(op, data):
        entered.set()
        calls.append((op, data))
        await asyncio.sleep(.3)
        finished.set()
        return {'message':'Macro finished.'}

    live.app.state.launchpad.command = slow_macro
    with peer(live) as (device, origin, code):
        assert device.post('/api/launchpad/pair', json={'code':code}).is_success
        op={'type':'command','id':'one-macro','op':'run_tile','data':{'tile_id':'example'}}
        with wire(origin,device) as stream:
            msg(stream,'state')
            stream.send(json.dumps(op))
            assert entered.wait(2)
        with wire(origin,device) as restored:
            restored.send(json.dumps(op))
            assert msg(restored,'reply')['result']['message']=='Macro finished.'
        assert finished.is_set() and calls==[('run_tile',{'tile_id':'example'})]


@pytest.mark.skipif(not shutil.which('openssl'), reason='This integration test generates a temporary local certificate with OpenSSL.')
@pytest.mark.parametrize('friendly', [False,True], ids=['ip-only','dns-and-ip'])
def test_trusted_https_and_secure_websocket(live, tmp_path, monkeypatch, friendly, announcements):
    cert, key = tmp_path/'pad.crt', tmp_path/'pad.key'
    subprocess.run([shutil.which('openssl'),'req','-x509','-newkey','rsa:2048','-nodes',
                    '-keyout',str(key),'-out',str(cert),'-days','1','-subj','/CN=Launchpad',
                    '-addext','subjectAltName=IP:127.0.0.1'+(',DNS:mymio.local' if friendly else '')],
                   check=True,capture_output=True,timeout=20)
    monkeypatch.setenv('MYMIO_LAUNCHPAD_TLS_CERT',str(cert))
    monkeypatch.setenv('MYMIO_LAUNCHPAD_TLS_KEY',str(key))
    response=live.put('/api/launchpad/network',headers=ADMIN,json={'enabled':True})
    assert response.status_code==200, response.text
    url=response.json()['urls'][0]
    if friendly:
        assert response.json()['friendly_url'].startswith('https://mymio.local:')
        assert announcements == [('127.0.0.1', response.json()['port'], 'https')]
    else:
        assert response.json()['friendly_url'] is None and 'certificate' in response.json()['friendly_notice']
        assert announcements == []
    assert url.startswith('https://')
    origin='https://'+urlsplit(url).netloc
    trust=ssl.create_default_context(cafile=str(cert))
    with httpx.Client(base_url=origin,verify=trust,trust_env=False,headers={'Origin':origin}) as device:
        assert device.get('/live/launchpad/').is_success
        result=device.post('/api/launchpad/pair',json={'code':response.json()['pair_code']})
        assert result.is_success and 'Secure' in result.headers['set-cookie']
        with connect('wss://'+urlsplit(url).netloc+'/ws/launchpad',ssl=trust,origin=origin,proxy=None,
                     additional_headers={'Cookie':net.COOKIE+'='+device.cookies[net.COOKIE]}) as stream:
            assert msg(stream,'state')['state']['board']['tiles']

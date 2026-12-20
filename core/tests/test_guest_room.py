"""Guest Room uses a separate loopback origin with invitation-scoped access."""
from __future__ import annotations

import asyncio
from collections import deque
from contextlib import asynccontextmanager, contextmanager
from hashlib import sha256
from io import BytesIO
import time
from urllib.parse import parse_qs, urlsplit
import wave

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
import pytest

from mymio_heart import guest_room
from mymio_heart.storage import Store


BASE = '/api/guest-room'
HOST = {'X-Mymio-Guest-Room': '1'}
NAME = 'Ada Kowalska'


@pytest.fixture
def host(tmp_path):
    @asynccontextmanager
    async def lifespan(app):
        try:
            yield
        finally:
            await app.state.guest_room.close()

    app = FastAPI(lifespan=lifespan)
    app.state.store = Store(tmp_path)
    app.state.guest_room = guest_room.GuestRoom(app.state, port=0)
    app.include_router(guest_room.router)
    with TestClient(app, client=('127.0.0.1', 52122), raise_server_exceptions=False) as client:
        yield client


@contextmanager
def remote_room(host, address=None):
    create = host.post(BASE+'/open', headers=HOST, json={'name':NAME, 'public_address':address}).raise_for_status().json()
    invite = urlsplit(create['room']['invite_url'])
    assert invite.path == '/guest/' and not invite.query and len(invite.fragment) == 32
    with httpx.Client(base_url=create['local_address'], timeout=4., trust_env=False) as remote:
        yield create, remote, {'X-Guest-Ticket':invite.fragment}


def join(remote, invite):
    response = remote.post('/guest-api/join', headers=invite).raise_for_status().json()
    assert response['ticket'] != invite['X-Guest-Ticket']
    assert response['name'] == NAME
    return response, {'X-Guest-Ticket':response['ticket']}


def state_path(created):
    return created['room']['obs_path'] + '/state'


def save_clip(remote, ticket, filename, audio):
    return remote.post('/guest-api/recording', headers=ticket,
                       json={'filename':filename, 'size':len(audio), 'fingerprint':sha256(audio).hexdigest()})


def sample_audio():
    audio = BytesIO()
    with wave.open(audio, 'wb') as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(8000)
        wav.writeframes(b'\x00\x01' * 800)
    return audio.getvalue()


def test_costream_invitation_is_private_to_one_guest_and_can_be_removed(host):
    with remote_room(host) as (created, remote, invite):
        first=created['room']['id']
        _,ticket=join(remote,invite)
        added=host.post(BASE+'/guests',headers=HOST,json={'name':'Bartosz'}).raise_for_status().json()['guests'][-1]
        other=remote.post('/guest-api/join',headers={'X-Guest-Ticket':urlsplit(added['invite_url']).fragment}).raise_for_status().json()
        path=BASE+'/guests/'+first+'/costream'
        link='https://app.restream.io/join/demo-private-pair'
        assert host.put(path,headers=HOST,json={'event':'A show','url':'https://restream.io.other.test/join/demo'}).status_code==422
        assert host.put(path,json={'event':'A show','url':link}).status_code==403
        assert link not in host.put(path,headers=HOST,json={'event':'A show','url':link}).raise_for_status().text
        shared=remote.get('/guest-api/room',headers=ticket).raise_for_status().json()['costream']
        assert shared['url']==link and shared['status']=='shared'
        other_ticket={'X-Guest-Ticket':other['ticket']}
        assert remote.get('/guest-api/room',headers=other_ticket).json()['costream'] is None
        assert remote.post('/guest-api/costream',headers=other_ticket,json={'id':shared['id'],'state':'connected'}).status_code==409
        update=remote.post('/guest-api/costream',headers=ticket,json={'id':shared['id'],'state':'connected'})
        assert update.raise_for_status().json()['costream']['status']=='connected'
        host.delete(path,headers=HOST).raise_for_status()
        assert remote.get('/guest-api/room',headers=ticket).json()['costream'] is None


def test_visitor_listener_serves_only_guest_pages_and_renders_invitation_once(host):
    assert host.post(BASE+'/open', json={'name':NAME}).status_code == 403
    bad = host.post(BASE+'/open', headers=HOST, json={'name':NAME, 'public_address':'http://guest.example'})
    assert bad.status_code == 400
    with remote_room(host, address='https://guest.example/') as (created, remote, invite):
        assert created['room']['invite_url'].startswith('https://guest.example/guest/#')
        assert created['port'] > 0 and created['room']['status'] == 'waiting'
        assert remote.get('/guest-health').json()['service'] == 'Mymio Guest Room'
        page = remote.get('/guest/').raise_for_status()
        assert 'Mymio Guest Room' in page.text and invite['X-Guest-Ticket'] not in page.text
        assert page.headers['cache-control'] == 'no-store'
        assert page.headers['referrer-policy'] == 'no-referrer'
        assert 'frame-ancestors' in page.headers['content-security-policy']
        for private in ('/docs', '/openapi.json', '/api/health', '/api/profiles', BASE, created['room']['obs_path']):
            assert remote.get(private).status_code == 404
        assert remote.get('/guest/guest.js').status_code == 200
        assert remote.get('/guest/guest.css').status_code == 200
        assert remote.get('/guest-api/room', headers=invite).status_code == 404
        assert remote.post('/guest-api/join').status_code == 404
        assert remote.post('/guest-api/join', headers={**invite,'Sec-Fetch-Site':'cross-site'}).status_code == 403
        result, ticket = join(remote, invite)
        assert not result['stage']
        assert remote.post('/guest-api/join', headers=invite).status_code in (404, 409)
        assert remote.post('/guest-api/join', headers=ticket).status_code == 404
        assert remote.get('/guest-api/room', headers=ticket).status_code == 200
        assert host.get(BASE).json()['room']['invite_taken']
        closed = host.post(BASE+'/close', headers=HOST).raise_for_status().json()
        assert closed['room'] is None
        with pytest.raises(httpx.TransportError):
            remote.get('/guest-health')


def test_stage_output_requires_ready_guest_and_hides_on_disconnect(host):
    with remote_room(host) as (created, remote, invite):
        call, ticket = join(remote, invite)
        output = state_path(created)
        assert host.get(output).json() == {'source':None, 'name':None, 'feeds':[], 'layout':'grid'}
        assert host.post(BASE+'/stage/show', headers=HOST).status_code == 409
        remote.post('/guest-api/presence', headers=ticket, json={'state':'ready'}).raise_for_status()
        assert host.get(BASE).json()['room']['status'] == 'ready'
        assert host.post(BASE+'/stage/show').status_code == 403
        assert host.post(BASE+'/stage/show', headers=HOST).json()['room']['status'] == 'on_air'
        source = host.get(output).raise_for_status().json()
        assert source['name'] == NAME
        assert parse_qs(urlsplit(source['source']).query)['view'] == parse_qs(urlsplit(call['call_url']).query)['push']
        assert 'push' not in parse_qs(urlsplit(source['source']).query)
        assert host.get(BASE+'/output/unknown/state').json()['source'] is None
        assert host.post(BASE+'/stage/hide', headers=HOST).json()['room']['status'] == 'ready'
        assert host.get(output).json()['source'] is None
        host.post(BASE+'/stage/show', headers=HOST).raise_for_status()

        def lose_connection():
            room = host.app.state.guest_room.active()
            room.last_seen = time.monotonic() - guest_room.HEARTBEAT_SECONDS - 1

        host.portal.call(lose_connection)
        assert host.get(BASE).json()['room']['status'] == 'disconnected'
        assert host.get(output).json()['source'] is None
        stale = remote.get('/guest-api/room', headers=ticket).raise_for_status().json()
        assert stale['stage'] is False and stale['ready'] is False
        resumed = remote.post('/guest-api/presence', headers=ticket, json={'state':'waiting'}).raise_for_status().json()
        assert resumed['stage'] is False and resumed['ready'] is False
        assert host.get(BASE).json()['room']['status'] == 'backstage'
        assert host.post(BASE+'/stage/show', headers=HOST).status_code == 409
        remote.post('/guest-api/presence', headers=ticket, json={'state':'ready'}).raise_for_status()
        host.post(BASE+'/stage/show', headers=HOST).raise_for_status()
        remote.post('/guest-api/presence', headers=ticket, json={'state':'leave'}).raise_for_status()
        assert host.get(output).json()['source'] is None


def test_obs_program_source_stays_the_same_when_the_next_guest_joins(host):
    show = BASE+'/stage/show'
    outputs = []
    for _ in range(2):
        with remote_room(host) as (created, remote, invite):
            _, ticket = join(remote, invite)
            remote.post('/guest-api/presence', headers=ticket, json={'state':'ready'}).raise_for_status()
            host.post(show, headers=HOST).raise_for_status()
            assert created['room']['obs_path'] == BASE+'/output/program'
            outputs.append(host.get(state_path(created)).raise_for_status().json()['source'])
            host.post(BASE+'/close', headers=HOST).raise_for_status()
            assert host.get(state_path(created)).json()['source'] is None
    assert all(outputs) and len(set(outputs)) == 2


def test_backstage_messages_only_appear_in_the_host_and_guest_views(host):
    with remote_room(host) as (created, remote, invite):
        _, ticket = join(remote, invite)
        invalid = remote.post('/guest-api/messages', headers=invite, json={'text':'wrong ticket'})
        assert invalid.status_code == 404
        assert remote.post('/guest-api/messages', headers=ticket, json={'text':'x'*301}).status_code == 422
        public = host.post(BASE+'/messages', headers=HOST, json={'text':'Mic sounds good.'})
        public.raise_for_status()
        back = remote.post('/guest-api/messages', headers=ticket, json={'text':'Dziękuję!'}).raise_for_status().json()
        assert [(message['sender'], message['text']) for message in back['messages']] == [
            ('host','Mic sounds good.'), ('guest','Dziękuję!')]
        assert back['messages'][0]['id'] != back['messages'][1]['id']
        assert host.get(BASE).json()['room']['messages'] == back['messages']
        assert 'Dziękuję' not in host.get(state_path(created)).text
        assert 'Dziękuję' not in remote.get('/guest/').text


def test_guest_recording_upload_resumes_and_keeps_files_local(host):
    audio = sample_audio()
    midpoint = len(audio) // 2
    with remote_room(host) as (created, remote, invite):
        _, ticket = join(remote, invite)
        assert save_clip(remote, ticket, 'mic.txt', audio).status_code == 422
        assert save_clip(remote, invite, 'mic.wav', audio).status_code == 404
        remote.post('/guest-api/presence', headers=ticket, json={'state':'recording'}).raise_for_status()
        remote.post('/guest-api/presence', headers=ticket, json={'state':'ready'}).raise_for_status()
        host.post(BASE+'/stage/show', headers=HOST).raise_for_status()
        assert save_clip(remote, ticket, 'mic.wav', audio).json()['offset'] == 0
        assert remote.put('/guest-api/recording/0', headers=ticket, content=audio[:midpoint]).json() == {'offset':midpoint,'complete':False}
        assert save_clip(remote, ticket, 'mic.wav', audio).json()['offset'] == midpoint
        assert remote.put('/guest-api/recording/0', headers=ticket, content=audio[:midpoint]).json() == {'offset':midpoint,'complete':False}
        assert remote.put(f'/guest-api/recording/{midpoint}', headers=ticket, content=audio[midpoint:]).json() == {'offset':len(audio),'complete':True}

        info, = host.get(BASE).json()['recordings']
        assert info['name'] == NAME and info['size'] == len(audio) and info['offset_seconds'] <= 0
        recording = BASE+'/recordings/'+info['id']
        assert remote.get(recording, headers=ticket).status_code == 404
        exported = host.get(recording).raise_for_status()
        assert exported.headers['content-type'] == 'audio/wav' and exported.content == audio
        offset = host.put(recording+'/offset', headers=HOST, json={'seconds':1.25}).raise_for_status().json()
        assert offset['recordings'][0]['offset_seconds'] == 1.25
        saved = Store(host.app.state.store.root)
        assert saved.data['guest_room_recordings'][0]['id'] == info['id']
        assert not list(host.app.state.guest_room.storage.glob('*.part'))


def test_recording_retries_the_final_chunk_after_an_uncommitted_disk_write(host, monkeypatch):
    audio = sample_audio()
    midpoint = len(audio) // 2
    store = host.app.state.store
    with remote_room(host) as (_, remote, invite):
        _, ticket = join(remote, invite)
        save_clip(remote, ticket, 'mic.wav', audio).raise_for_status()
        remote.put('/guest-api/recording/0', headers=ticket, content=audio[:midpoint]).raise_for_status()

        def disk_failure():
            raise OSError('simulated metadata disk failure')

        with monkeypatch.context() as failing_disk:
            failing_disk.setattr(store, 'save', disk_failure)
            failed = remote.put(f'/guest-api/recording/{midpoint}', headers=ticket, content=audio[midpoint:])
            assert failed.status_code == 503
            assert 'retry' in failed.json()['detail']

        assert host.get(BASE).json()['recordings'] == []
        assert save_clip(remote, ticket, 'mic.wav', audio).json()['offset'] == midpoint
        part, = host.app.state.guest_room.storage.glob('*.part')
        assert part.read_bytes() == audio[:midpoint]
        result = remote.put(f'/guest-api/recording/{midpoint}', headers=ticket, content=audio[midpoint:]).raise_for_status()
        assert result.json() == {'offset':len(audio),'complete':True}
        assert save_clip(remote, ticket, 'mic.wav', audio).json()['offset'] == len(audio)
        info, = host.get(BASE).json()['recordings']
        assert host.get(BASE+'/recordings/'+info['id']).content == audio


class FakeCloudflared:
    def __init__(self):
        self.lines = deque([b'Unexpected https://other.example URL\n',
                            b'| https://mymio-test-link.trycloudflare.com |\n'])
        self.stdout = self
        self.returncode = None
        self.done = asyncio.Event()

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self.lines:
            return self.lines.popleft()
        await self.done.wait()
        raise StopAsyncIteration

    def terminate(self):
        self.returncode = -15
        self.done.set()

    async def wait(self):
        await self.done.wait()
        return self.returncode


def test_quick_tunnel_lifecycle_uses_only_the_guest_listener_port(host, monkeypatch):
    runtime = guest_room.guest_tunnel_binary
    monkeypatch.setattr(runtime, 'local_binary', lambda _root:None)
    monkeypatch.setattr(runtime, 'supported_asset', lambda:None)
    assert host.post(BASE+'/cloudflare', headers=HOST).status_code == 409
    calls = []
    installations = []
    checked_addresses = []

    def fake_install(root):
        installations.append(root)
        return 'fake-portable-cloudflared'

    async def fake_spawn(*argv, **options):
        process = FakeCloudflared()
        calls.append((argv, options, process))
        return process

    with remote_room(host) as (created, remote, _):
        assert host.post(BASE+'/cloudflare', headers=HOST).status_code == 409
        assert not installations and not calls
        monkeypatch.setattr(runtime, 'supported_asset', lambda:('cloudflared-test','0'*64))
        monkeypatch.setattr(runtime, 'install', fake_install)
        monkeypatch.setattr(guest_room.asyncio, 'create_subprocess_exec', fake_spawn)
        def check_invite(address):
            checked_addresses.append(address)
            return True
        monkeypatch.setattr(guest_room, 'quick_health', check_invite)
        host.post(BASE+'/cloudflare', headers=HOST).raise_for_status()

        async def wait_for_link():
            service = host.app.state.guest_room
            async with asyncio.timeout(1):
                while service.tunnel_state == 'starting':
                    await asyncio.sleep(.01)

        host.portal.call(wait_for_link)
        active = host.get(BASE).json()
        assert active['tunnel'] == 'ready'
        assert active['room']['invite_url'].startswith('https://mymio-test-link.trycloudflare.com/guest/#')
        assert checked_addresses == ['https://mymio-test-link.trycloudflare.com']
        assert installations == [host.app.state.store.root]
        (argv, _, process), = calls
        assert argv[0:2] == ('fake-portable-cloudflared', 'tunnel')
        assert argv[argv.index('--url')+1] == created['local_address']
        assert '--no-autoupdate' in argv
        assert remote.get('/guest-health').status_code == 200
        host.post(BASE+'/close', headers=HOST).raise_for_status()
        assert process.returncode == -15


def test_adding_the_guest_source_to_obs_is_idempotent_and_starts_backstage(host):
    class FakeOBS:
        def __init__(self):
            self.commands = asyncio.Lock()
            self.shared_source = None
            self.scenes = set()
            self.created = 0
            self.scene = 'Interview'

        def _connected_socket(self):
            return self

        async def _request(self, _socket, kind, data, _error):
            if kind == 'GetCurrentProgramScene':
                return {'currentProgramSceneName': self.scene}
            if kind == 'GetInputList':
                return {'inputs': [{'inputName':guest_room.OBS_GUEST_SOURCE}] if self.shared_source else []}
            if kind == 'CreateInput':
                assert data['inputSettings']['url'] == guest_room.OBS_GUEST_URL
                assert data['inputKind'] == 'browser_source'
                self.shared_source = data['inputSettings']
                self.scenes.add(data['sceneName'])
                self.created += 1
            if kind == 'GetInputSettings':
                return {'inputSettings': self.shared_source}
            if kind == 'GetSceneItemList':
                return {'sceneItems': [{'sourceName':guest_room.OBS_GUEST_SOURCE}] if self.scene in self.scenes else []}
            if kind == 'CreateSceneItem':
                assert data['sourceName'] == guest_room.OBS_GUEST_SOURCE
                self.scenes.add(self.scene)
            return {}

    obs = host.app.state.obs = FakeOBS()
    with remote_room(host) as (created, _, _):
        assert host.post(BASE+'/obs-source').status_code == 403
        assert host.post(BASE+'/obs-source', headers=HOST).raise_for_status().json() == {'scene':'Interview'}
        assert host.post(BASE+'/obs-source', headers=HOST).status_code == 200
        assert host.get(state_path(created)).json()['source'] is None
        obs.scene = 'Guest close-up'
        assert host.post(BASE+'/obs-source', headers=HOST).status_code == 200
        assert obs.created == 1 and obs.scenes == {'Interview', 'Guest close-up'}


def test_multiple_invites_are_isolated_and_program_follows_the_approved_layout(host):
    with remote_room(host) as (first, remote, invite):
        one = first['room']
        created = host.post(BASE+'/guests', headers=HOST, json={'name':'Kamil','title':'Guest analyst'}).raise_for_status().json()
        guest_a, guest_b = created['guests']
        assert guest_a['id'] == one['id'] and guest_b['slot'] == 2
        assert guest_b['camera_path'] == BASE+'/output/guest-2'
        invite_b = {'X-Guest-Ticket': urlsplit(guest_b['invite_url']).fragment}
        _, token_a = join(remote, invite)
        response_b = remote.post('/guest-api/join', headers=invite_b).raise_for_status().json()
        token_b = {'X-Guest-Ticket': response_b['ticket']}
        call_b = parse_qs(urlsplit(response_b['call_url']).query)
        screen_b = parse_qs(urlsplit(response_b['screen_url']).query)
        assert call_b['room'] == screen_b['room'] and call_b['push'] != screen_b['push']
        assert remote.post('/guest-api/messages', headers=token_a, json={'text':'For Ada only'}).status_code == 200
        assert remote.get('/guest-api/room', headers=token_b).json()['messages'] == []
        output = state_path(first)
        action_a = BASE+'/guests/'+guest_a['id']+'/stage/'
        action_b = BASE+'/guests/'+guest_b['id']+'/stage/'
        screen_action = BASE+'/guests/'+guest_b['id']+'/screen/'
        remote.post('/guest-api/presence', headers=token_a, json={'state':'ready'}).raise_for_status()
        host.post(action_a+'show', headers=HOST).raise_for_status()
        assert host.post(action_b+'show', headers=HOST).status_code == 409
        assert [f['name'] for f in host.get(output).json()['feeds']] == [NAME]
        remote.post('/guest-api/presence', headers=token_b, json={'state':'ready'}).raise_for_status()
        host.post(action_b+'show', headers=HOST).raise_for_status()
        assert [f['name'] for f in host.get(output).json()['feeds']] == [NAME, 'Kamil']
        assert host.post(screen_action+'show', headers=HOST).status_code == 409
        remote.post('/guest-api/presence', headers=token_b, json={'state':'screen_ready'}).raise_for_status()
        host.post(screen_action+'show', headers=HOST).raise_for_status()
        screen_source = host.get(BASE+'/output/screen-2/state').json()['source']
        assert screen_b['push'] == parse_qs(urlsplit(screen_source).query)['view']
        layout = BASE+'/layout'
        host.put(layout, headers=HOST, json={'layout':'screen','guest_id':guest_b['id']}).raise_for_status()
        state = host.get(output).json()
        assert state['layout'] == 'screen' and [f['kind'] for f in state['feeds']] == ['screen','camera','camera']
        assert parse_qs(urlsplit(state['feeds'][0]['source']).query, keep_blank_values=True)['noaudio'] == ['']
        remote.post('/guest-api/presence', headers=token_b, json={'state':'screen_stopped'}).raise_for_status()
        assert host.get(BASE).json()['layout'] == 'grid'
        assert host.get(BASE+'/output/screen-2/state').json()['source'] is None
        host.put(layout, headers=HOST, json={'layout':'solo','guest_id':guest_b['id']}).raise_for_status()
        feeds = host.get(output).json()['feeds']
        assert [f['name'] for f in feeds if f.get('visible', True)] == ['Kamil']
        assert feeds[1]['name'] == NAME and feeds[1]['volume'] == 100
        edit = {'name':'Kamil','title':'Analyst','volume':55,'muted':True}
        host.put(BASE+'/guests/'+guest_b['id'], headers=HOST, json=edit).raise_for_status()
        lead = host.get(output).json()['feeds'][0]
        assert lead['title'] == 'Analyst' and lead['volume'] == 0
        assert parse_qs(urlsplit(lead['source']).query, keep_blank_values=True)['noscreenshare'] == ['']
        assert host.post(action_b+'hide', headers=HOST).raise_for_status().json()['layout'] == 'grid'
        assert host.delete(BASE+'/guests/'+guest_b['id'], headers=HOST).status_code == 200
        assert remote.get('/guest-api/room', headers=token_b).status_code == 404
        assert [f['name'] for f in host.get(output).json()['feeds']] == [NAME]
        assert host.get(BASE+'/output/screen-2/state').json()['source'] is None


def test_guest_slots_are_bounded_and_can_be_reused_without_reusing_invites(host):
    with remote_room(host):
        for name in ('Second','Third','Fourth'):
            response = host.post(BASE+'/guests', headers=HOST, json={'name':name})
            response.raise_for_status()
        guests = response.json()['guests']
        assert [guest['slot'] for guest in guests] == [1,2,3,4]
        assert host.post(BASE+'/guests', headers=HOST, json={'name':'Fifth'}).status_code == 409
        original = guests[1]
        host.delete(BASE+'/guests/'+original['id'], headers=HOST).raise_for_status()
        replaced = host.post(BASE+'/guests', headers=HOST, json={'name':'New'}).json()['guests'][1]
        assert replaced['slot'] == 2
        assert replaced['camera_path'] == original['camera_path']
        assert replaced['invite_url'] != original['invite_url']

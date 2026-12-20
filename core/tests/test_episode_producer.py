import asyncio
from array import array
from collections import OrderedDict
from threading import Event
from types import SimpleNamespace
from urllib.parse import urlsplit

from fastapi import FastAPI
from fastapi.testclient import TestClient

from mymio_heart import studio_voice_command as voice
from mymio_heart.cue_cards import CueCards, router as cues_router
from mymio_heart.episode_producer import EpisodeProducer, match_spoken_line, readable_lines, router
from mymio_heart.guest_room import GuestRoom, Session, token
from mymio_heart.storage import Store


API = '/api/production/episode-producer'
CUES = '/api/cue-cards'
HEADERS = {'X-Mymio-Production-Tools': '1'}
CUE_HEADERS = {'X-Mymio-Cue-Cards': '1'}


class OBS:
    status = 'connected'
    scene = 'Intro'
    scenes = ('Intro', 'Interview')

    def __init__(self):
        self.calls = []
        self._action_lock = asyncio.Lock()

    async def targets(self, scene):
        assert scene == 'Intro'
        return {'items': ['Slide deck'], 'media': []}

    def _connected_socket(self):
        return self

    async def _program_scene(self, socket):
        assert socket is self
        return self.scene

    async def _scene_source(self, socket, scene, name):
        assert socket is self
        assert (scene, name) == ('Intro', 'Slide deck')
        return 1, False

    async def _set_visible(self, socket, scene, item_id, enabled):
        assert socket is self
        self.calls.append(('visibility', scene, item_id, enabled))


def workspace(root):
    app = FastAPI()
    app.include_router(router)
    app.include_router(cues_router)
    app.state.store = Store(root)
    app.state.obs = OBS()
    app.state.integrations = SimpleNamespace(launchpad_feed=SimpleNamespace(chat=OrderedDict()))
    app.state.cue_cards = CueCards(app)
    app.state.guest_room = room = GuestRoom(app.state, port=0)
    app.state.episode_producer = EpisodeProducer(app.state)

    async def start():
        room.port = 8773

    room.ensure_capture_receiver = start
    return app, TestClient(app, client=('127.0.0.1', 54124)), TestClient(room.receiver())


def card(client, path, **payload):
    revision = client.get(CUES).json()['revision']
    return client.post(CUES + path, headers=CUE_HEADERS, json={'revision': revision, **payload})


def plan(client, title='Interview show'):
    state = card(client, '/plans', title=title, cues=[
        {'title': 'Welcome', 'notes': 'A private reminder.', 'script': 'Welcome to the show.\nThe orchestra returned to Kraków.'},
        {'title': 'Second cue', 'script': 'Our interview starts here.'},
    ]).raise_for_status().json()
    return next(row for row in state['plans'] if row['id'] == state['saved_plan_id'])


def invite(host, remote, show, scope):
    row = host.post(API + '/invites', headers=HEADERS, json={
        'name': scope.title(), 'plan': show['id'], 'scope': scope,
    }).raise_for_status().json()['links'][-1]
    link = urlsplit(row['url'])
    assert not link.query and len(link.fragment) == 32
    assert link.path == '/producer/'
    join = {'X-Producer-Ticket': link.fragment}
    assert remote.get('/producer-api/desk', headers=join).status_code == 404
    response = remote.post('/producer-api/join', headers=join).raise_for_status().json()
    assert remote.post('/producer-api/join', headers=join).status_code == 409
    assert response['ticket'] != link.fragment
    return row, {'X-Producer-Ticket': response['ticket']}, response


def test_invites_limit_scope_and_remote_cue_never_switches_obs(tmp_path):
    app, host, remote = workspace(tmp_path)
    with host, remote:
        show = plan(host)
        other = plan(host, 'Other show')
        assert host.post(API + '/invites', json={'plan': show['id'], 'name': 'Alex'}).status_code == 403
        page = remote.get('/producer/').raise_for_status()
        assert page.headers['Cache-Control'] == 'no-store'
        assert page.headers['Permissions-Policy'] == 'camera=(), microphone=(), display-capture=()'
        assert remote.get(API + '/plan/' + show['id']).status_code == 404
        assert remote.get('/producer-api/desk').status_code == 404
        _, reader, view = invite(host, remote, show, 'read')
        link, operator, _ = invite(host, remote, show, 'operate')
        assert view['lines'] == ['Welcome to the show.', 'The orchestra returned to Kraków.']
        assert 'private reminder' not in str(view)
        assert other['title'] not in str(view)
        assert remote.get('/producer-api/desk', headers={**reader, 'Sec-Fetch-Site': 'cross-site'}).status_code == 403
        started = card(host, '/run', action='start', plan_id=show['id'], scene_switching=False).raise_for_status().json()
        move = {'action': 'next', 'revision': started['revision']}
        assert remote.post('/producer-api/cue', headers=reader, json=move).status_code == 403
        assert remote.post('/producer-api/cue', headers=operator, json=move).raise_for_status().json()['title'] == 'Second cue'
        assert remote.post('/producer-api/cue', headers=operator, json=move).status_code == 409
        run = card(host, '/run', action='set_scene_switching', scene_switching=True).raise_for_status().json()
        assert remote.post('/producer-api/cue', headers=operator,
                           json={'action': 'previous', 'revision': run['revision']}).status_code == 409
        assert app.state.obs.calls == []
        assert host.delete(API + '/invites/' + link['id'], headers=HEADERS).status_code == 200
        assert remote.get('/producer-api/desk', headers=operator).status_code == 404


def test_guest_lines_are_individual_and_media_requires_host_take(tmp_path):
    app, host, remote = workspace(tmp_path)
    room = app.state.guest_room
    alice = Session(token(), 'Alice', participant=token())
    bob = Session(token(), 'Bob', participant=token())
    room.sessions = {alice.id: alice, bob.id: bob}
    alice_headers = {'X-Guest-Ticket': alice.participant}
    bob_headers = {'X-Guest-Ticket': bob.participant}
    with host, remote:
        show = plan(host)
        key = show['id']
        cue = show['cues'][0]['id']
        share = {'plan': key, 'guest': alice.id, 'share': True}
        assert host.put(API + '/script', headers=HEADERS, json={
            'plan': key, 'guest': alice.id, 'cue': cue, 'text': 'Welcome from Alice',
        }).status_code == 200
        assert remote.get('/guest-api/episode-script', headers=alice_headers).status_code == 404
        assert host.put(API + '/sharing', headers=HEADERS, json=share).status_code == 200
        assert remote.get('/guest-api/episode-script', headers=bob_headers).status_code == 404
        assert remote.get('/guest-api/episode-script', headers=alice_headers).raise_for_status().json()['lines'] == ['Welcome from Alice']
        assert host.put(API + '/sharing', headers=HEADERS, json={**share, 'share': False}).status_code == 200
        assert remote.get('/guest-api/episode-script', headers=alice_headers).status_code == 404

        card(host, '/run', action='start', plan_id=key).raise_for_status()
        media = host.post(API + '/media', headers=HEADERS, json={
            'plan': key, 'label': 'Opening slides', 'scene': 'Intro', 'source': 'Slide deck', 'kind': 'show',
        }).raise_for_status().json()['media'][0]
        link, operator, _ = invite(host, remote, show, 'operate')
        assert remote.post('/producer-api/media', headers=operator, json={'item': media['id']}).status_code == 200
        assert app.state.obs.calls == []
        assert host.get(f'{API}/plan/{key}').json()['requests'][0]['item'] == media['id']
        assert host.delete(f'{API}/invites/{link["id"]}', headers=HEADERS).status_code == 200
        assert host.get(f'{API}/plan/{key}').json()['requests'] == []
        _, operator, _ = invite(host, remote, show, 'operate')
        assert remote.post('/producer-api/media', headers=operator, json={'item': media['id']}).status_code == 200
        target = f'{API}/plan/{key}/media/{media["id"]}/take'
        app.state.obs.scene = 'Interview'
        assert host.post(target, headers=HEADERS).status_code == 409
        app.state.obs.scene = 'Intro'
        result = host.post(target, headers=HEADERS).raise_for_status().json()
        assert not result['requests']
        assert app.state.obs.calls == [('visibility', 'Intro', 1, True)]


def test_follow_pauses_off_script_and_resets_when_restarting_cue(tmp_path):
    lines = readable_lines('Welcome to the show.\nThe orchestra returned to Kraków.')
    assert match_spoken_line(lines, 0, 'The orchestra returned to Kraków') == 1
    assert match_spoken_line(lines, 0, 'Can you take a look at this?') is None
    assert match_spoken_line([lines[1]] * 2, 0, lines[1]) is None
    app, host, _ = workspace(tmp_path)
    with host:
        show = plan(host)
        path = f'{API}/plan/{show["id"]}/follow'
        card(host, '/run', action='start', plan_id=show['id']).raise_for_status()
        app.state.episode_producer.heard(lines[1])
        assert host.get(path).json()['line'] == 1
        app.state.episode_producer.heard('Can you take a look at this?')
        assert host.get(path).json()['line'] == 1
        card(host, '/run', action='restart').raise_for_status()
        assert host.get(path).json()['line'] == 0


def test_follow_mic_uses_existing_local_recognizer_without_sending_captions(tmp_path, monkeypatch):
    app, host, _ = workspace(tmp_path)
    app.include_router(voice.router)
    origin = 'http://127.0.0.1:8765'
    app.state.allowed_origins = {origin}
    app.state.launchpad_connection = None
    app.state.live_captions = SimpleNamespace(private=False, privacy_epoch=0)
    app.state.obs.status = 'disconnected'
    recognized = Event()
    follow = app.state.episode_producer.heard

    def mark(text):
        follow(text)
        recognized.set()

    class LocalRecognizer:
        def __init__(self, store, *, phrase, language):
            assert phrase is None

        async def start(self):
            pass

        async def detect(self, pcm):
            return {'text': 'The orchestra returned to Kraków.', 'confidence': True}

        async def close(self):
            pass

    monkeypatch.setattr(app.state.episode_producer, 'heard', mark)
    monkeypatch.setattr(voice, 'VoiceDetector', LocalRecognizer)
    monkeypatch.setattr(voice, 'detector_status', lambda _: {'ready': True, 'model_id': 'whisper-tiny', 'install_model_ids': []})
    url = '/ws/studio/obs/voice-command?mode=prompter'
    with host:
        with host.websocket_connect(url, headers={'Origin': origin}) as socket:
            assert socket.receive_json()['fatal']
        show = plan(host)
        card(host, '/run', action='start', plan_id=show['id']).raise_for_status()
        with host.websocket_connect(url, headers={'Origin': origin}) as socket:
            assert socket.receive_json()['type'] == 'ready'
            for frame in [array('h', [2400, -2400] * 800).tobytes()] * 6 + [bytes(3200)] * 6:
                socket.send_bytes(frame)
            assert recognized.wait(2)
            assert host.get(f'{API}/plan/{show["id"]}/follow').json()['line'] == 1
        assert host.get('/api/studio/obs/voice-command').json()['armed'] is False

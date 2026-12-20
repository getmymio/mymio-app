import asyncio
from collections import OrderedDict
from threading import Event
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from mymio_heart.cue_cards import CueCards, router
from mymio_heart.storage import Store


API = '/api/cue-cards'
HEADERS = {'X-Mymio-Cue-Cards': '1'}


class LocalOBS:
    def __init__(self):
        self.status = 'connected'
        self.scenes = ('Starting', 'Gameplay')
        self.switches = []

    async def perform(self, action, *, scene):
        assert action == 'obs_scene'
        self.switches.append(scene)
        if self.status != 'connected':
            raise HTTPException(409, 'OBS is off.')


def workspace(root, host='127.0.0.1'):
    app = FastAPI()
    app.include_router(router)
    app.state.store = Store(root)
    app.state.obs = LocalOBS()
    app.state.integrations = SimpleNamespace(launchpad_feed=SimpleNamespace(chat=OrderedDict()))
    app.state.cue_cards = CueCards(app)
    return TestClient(app, client=(host, 54124))


def command(client, path, **payload):
    state = client.get(API).json()
    return client.post(API + path, json={'revision': state['revision'], **payload}, headers=HEADERS)


def show(client):
    response = command(client, '/plans', title='Polska próba', cues=[
        {'title': 'Welcome', 'notes': 'Mention the giveaway privately.', 'seconds': 120, 'scene': 'Starting'},
        {'title': 'Competition', 'notes': 'Ask about the last round.', 'scene': 'Gameplay'},
    ])
    assert response.status_code == 200
    saved = response.json()
    assert saved['saved_plan_id'] == saved['plans'][0]['id']
    return saved['plans'][0]


def test_show_advance_is_durable_versioned_and_private(tmp_path):
    with workspace(tmp_path) as client:
        plan = show(client)
        started = command(client, '/run', action='start', plan_id=plan['id']).json()
        assert started['run']['cue_id'] == plan['cues'][0]['id']
        assert started['run']['started_at'] and started['server_time']
        assert client.app.state.obs.switches == []
        action = client.portal.call(client.app.state.cue_cards.advance)
        assert action == 'Moved to the next cue.'
        assert client.get(API).json()['run']['cue_id'] == plan['cues'][1]['id']
        stale = client.post(API + '/run', json={'revision': started['revision'], 'action': 'previous'}, headers=HEADERS)
        assert stale.status_code == 409
        assert command(client, '/run', action='next').status_code == 409
        assert command(client, '/plans', id=plan['id'], title='Unsafe edit', cues=[{'title': 'New'}]).status_code == 409
    with workspace(tmp_path) as client:
        reopened = client.get(API).json()
        assert reopened['run']['cue_id'] == plan['cues'][1]['id']
        assert reopened['plans'][0]['cues'][0]['notes'] == 'Mention the giveaway privately.'
        restarted = command(client, '/run', action='restart').json()
        assert restarted['run']['cue_id'] == plan['cues'][0]['id']
        reset = command(client, '/run', action='reset_timer').json()
        assert reset['run']['started_at'] > restarted['run']['started_at']
        assert command(client, '/run', action='end').json()['run'] is None


def test_scene_switching_is_explicit_and_failure_does_not_lose_the_cue(tmp_path):
    with workspace(tmp_path) as client:
        plan = show(client)
        obs = client.app.state.obs
        result = command(client, '/run', action='start', plan_id=plan['id'], scene_switching=True).json()
        assert result['run']['scene_result']['status'] == 'switched'
        assert obs.switches == ['Starting']
        obs.status = 'disconnected'
        assert client.portal.call(client.app.state.cue_cards.advance) == 'Cue changed. OBS did not confirm the scene change.'
        result = client.get(API).json()
        assert result['run']['cue_id'] == plan['cues'][1]['id']
        assert result['run']['scene_result']['status'] == 'failed'
        assert result['obs'] == {'connected': False, 'scenes': []}
        obs.status = 'connected'
        retried = command(client, '/run', action='retry_scene').json()['run']
        assert retried['started_at'] == result['run']['started_at']
        assert retried['scene_result']['status'] == 'switched'
        assert command(client, '/run', action='set_scene_switching', scene_switching=False).status_code == 200
        assert command(client, '/run', action='previous').json()['run']['scene_result'] is None
        assert obs.switches == ['Starting', 'Gameplay', 'Gameplay']


def test_manual_pins_and_moderator_pins_stay_private_and_deduplicate(tmp_path):
    with workspace(tmp_path) as client:
        service = client.app.state.cue_cards
        feed = client.app.state.integrations.launchpad_feed
        feed.chat[('twitch', 'channel', 'p1')] = {'id': 'private-1', 'user': 'Viewer', 'text': 'How did you learn OBS?',
                                               'platform': 'twitch', 'created_at': '2026-12-11T10:45:00+00:00'}
        assert client.get(API + '/chat').json()['messages'][0]['id'] == 'private-1'
        question = command(client, '/questions', action='pin', id='private-1').json()['questions'][0]
        assert question['user'] == 'Viewer' and question['answered'] is False
        assert 'origin_id' not in question
        assert len(command(client, '/questions', action='pin', id='private-1').json()['questions']) == 1
        answered = command(client, '/questions', action='answer', id=question['id']).json()['questions'][0]
        assert answered['answered'] is True
        assert client.portal.call(service.pin_from_moderator, 'event:a', 'Moderator', 'twitch', 'When is your break?') is False
        assert command(client, '/preferences', moderator_pins=True).json()['moderator_pins'] is True
        assert service.wants_chat('twitch') and not service.wants_chat('x')
        assert client.portal.call(service.pin_from_moderator, 'event:a', 'Moderator', 'twitch', 'When is your break?') is True
        assert client.portal.call(service.pin_from_moderator, 'event:A', 'Moderator', 'twitch', 'Repeated') is False
        assert command(client, '/questions', action='add', text='Co to za gra?').json()['questions'][0]['platform'] is None
    with workspace(tmp_path) as client:
        assert [item['text'] for item in client.get(API).json()['questions']] == [
            'Co to za gra?', 'When is your break?', 'How did you learn OBS?']
        service = client.app.state.cue_cards
        assert client.portal.call(service.pin_from_moderator, 'event:a', 'Moderator', 'twitch', 'Repeated') is False


def test_direct_api_is_loopback_only_and_requires_mutation_header(tmp_path):
    with workspace(tmp_path, '192.0.2.24') as client:
        assert client.get(API).status_code == 403
        assert client.get(API + '/chat').status_code == 403
        assert client.post(API + '/preferences', json={'revision': 0, 'moderator_pins': True}, headers=HEADERS).status_code == 403
    with workspace(tmp_path) as client:
        assert client.get(API).headers['Cache-Control'] == 'private, no-store'
        assert client.post(API + '/preferences', json={'revision': 0, 'moderator_pins': True}).status_code == 403
        assert command(client, '/plans', title='Invalid', cues=[{'title': 'Test', 'seconds': 0}]).status_code == 422


def test_saved_show_controls_are_private_explicit_and_reusable(tmp_path):
    class ShowOBS(LocalOBS):
        scene = 'Starting'
        actions = []

        async def targets(self, scene):
            return {'items': ['Intro reel', 'Guest name'], 'media': ['Intro reel']}

        async def perform(self, action, **kwargs):
            self.actions.append((action, kwargs))
            return 'OBS confirmed the source.'

    class ShowPad:
        calls = []

        @staticmethod
        def _boards():
            return [{'id': 'recap', 'name': 'Recap board', 'tiles': ['private']}]

        async def command(self, action, data):
            self.calls.append((action, data))
            return {'message': 'Poll opened.'}

    with workspace(tmp_path) as client:
        obs = client.app.state.obs = ShowOBS()
        pad = client.app.state.launchpad = ShowPad()
        result = command(client, '/plans', title='Friday recap', cues=[{'title': 'Welcome', 'script': 'Welcome back!'}], setup={
            'intro': {'scene': 'Starting', 'source': 'Intro reel'},
            'outro': {'scene': 'Gone', 'source': 'Closing reel'},
            'name_graphic': {'scene': 'Starting', 'source': 'Guest name'},
            'board_id': 'recap', 'checklist': ['Listen to the rehearsal'],
            'polls': [{'target': 'twitch', 'platform': 'twitch', 'title': 'Favourite round?', 'choices': ['One', 'Two'], 'duration': 60}],
        })
        assert result.status_code == 200, result.text
        plan = result.json()['plans'][0]
        identifier = plan['id']
        assert client.get(API + '/show-options?scene=Starting').json() == {
            'boards': [{'id': 'recap', 'name': 'Recap board'}], 'items': ['Intro reel', 'Guest name'], 'media': ['Intro reel'],
        }
        readiness = client.get(f'{API}/plans/{identifier}/readiness').json()
        assert readiness['messages'] == ['OBS scene “Gone” is missing.']
        assert readiness['checklist'] == ['Listen to the rehearsal']
        assert command(client, '/show-action', action='intro').status_code == 409
        assert command(client, '/run', action='start', plan_id=identifier).status_code == 200
        assert not obs.actions and not pad.calls
        assert client.post(API + '/show-action', json={'revision': 2, 'action': 'intro'}).status_code == 403
        assert command(client, '/show-action', action='outro').status_code == 409
        assert command(client, '/show-action', action='intro').json()['show_message'] == 'OBS confirmed the source.'
        assert command(client, '/show-action', action='show_graphic').status_code == 200
        assert command(client, '/show-action', action='hide_graphic').status_code == 200
        assert [(action, kwargs['source']) for action, kwargs in obs.actions] == [
            ('obs_media', 'Intro reel'), ('obs_visibility', 'Guest name'), ('obs_visibility', 'Guest name'),
        ]
        assert obs.actions[1][1]['value'] is True and obs.actions[2][1]['value'] is False
        assert command(client, '/show-action', action='poll', poll_index=0).json()['show_message'] == 'Poll opened.'
        assert pad.calls[0][0] == 'chatbot_poll_start' and pad.calls[0][1]['title'] == 'Favourite round?'
        assert command(client, '/show-action', action='poll', poll_index=1).status_code == 404
        assert command(client, '/run', action='end').status_code == 200
        # Older clients send a cue without setup or script fields when editing the rundown.
        assert command(client, '/plans', id=identifier, title='Friday recap', cues=[{
            'id': plan['cues'][0]['id'], 'title': 'Welcome',
        }]).status_code == 200
    with workspace(tmp_path) as client:
        restored = client.get(API).json()['plans'][0]
        assert restored['cues'][0]['script'] == 'Welcome back!'
        assert restored['setup']['intro']['source'] == 'Intro reel'


def test_local_show_does_not_wait_for_chat_provider_refresh(tmp_path):
    entered, exited = Event(), Event()

    class SlowChat:
        async def refresh_listeners(self):
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                exited.set()

    with workspace(tmp_path) as client:
        plan = show(client)
        client.app.state.chatbot_live = SlowChat()
        service = client.app.state.cue_cards
        assert command(client, '/run', action='start', plan_id=plan['id']).status_code == 200
        assert entered.wait(1)
        assert service.wants_chat('twitch') and not service.allows_moderator_pins('twitch')
        assert command(client, '/preferences', moderator_pins=True).status_code == 200
        assert service.allows_moderator_pins('twitch')
        assert command(client, '/run', action='end').status_code == 200
        assert not exited.is_set()
        client.portal.call(service.close)
        assert exited.is_set()


def test_failed_save_keeps_persisted_plan_and_revision(tmp_path, monkeypatch):
    with workspace(tmp_path) as client:
        plan = show(client)
        before = client.get(API).json()

        def stalled_disk():
            raise OSError('Disk unavailable')

        monkeypatch.setattr(client.app.state.store, 'save', stalled_disk)
        failed = command(client, '/plans', id=plan['id'], title='New title', cues=[{'title': 'One'}])
        assert failed.status_code == 503
        assert client.get(API).json()['revision'] == before['revision']
        assert client.get(API).json()['plans'] == before['plans']
        assert client.app.state.store.data['cue_cards']['plans'] == before['plans']

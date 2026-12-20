from io import BytesIO
import json
from types import SimpleNamespace
from zipfile import ZipFile

from fastapi import FastAPI
from fastapi.testclient import TestClient

from mymio_heart.cue_cards import CueCards, router as cue_router
from mymio_heart.production_pack import router
from mymio_heart.storage import Store


TOOLS = '/api/production/packs'
HEADERS = {'X-Mymio-Production-Tools': '1'}


def workspace(root, host='127.0.0.1'):
    app = FastAPI()
    app.include_router(cue_router)
    app.include_router(router)
    state = app.state
    state.store = Store(root)
    state.obs = SimpleNamespace(status='connected', scenes=['Starting', 'Gameplay'])
    state.launchpad = SimpleNamespace(_boards=lambda: state.store.data.get('launchpad_boards', []),
                                      _check_sticky=lambda boards: None)
    state.cue_cards = CueCards(app)
    return TestClient(app, client=(host, 55000))


def test_show_pack_preview_then_import_remaps_without_changing_existing_plan(tmp_path):
    with workspace(tmp_path) as client:
        state = client.app.state
        board_id = '1' * 32
        style_id = '2' * 32
        state.store.data['launchpad_boards'] = [{
            'id': board_id, 'name': 'Show', 'revision': 0,
            'tiles': [
                {'id': '3' * 32, 'label': 'Take Starting', 'color': 'green', 'icon': 'video',
                 'steps': [{'action': 'obs_scene', 'scene': 'Starting'}]},
                {'id': '4' * 32, 'label': 'Personal voice', 'color': 'blue', 'icon': 'mic',
                 'steps': [{'action': 'quick_voice', 'profile_id': 'a' * 32}]},
            ],
        }]
        state.store.data['live_settings'] = {'appearances': [
            {'id': style_id, 'name': 'Green', 'appearance': {'accent': '#36b37e', 'background_color': '#212121'}},
        ]}
        save = client.post('/api/cue-cards/plans', headers={'X-Mymio-Cue-Cards': '1'}, json={
            'revision': 0, 'title': 'Weekly production',
            'cues': [{'title': 'Welcome', 'scene': 'Starting', 'script': 'Cześć!'}],
            'setup': {'board_id': board_id, 'intro': {'scene': 'Starting', 'source': 'Intro'}, 'intro_next_scene': 'Gameplay'},
        })
        assert save.status_code == 200, save.text
        plan_id = save.json()['saved_plan_id']
        exported = client.post(f'{TOOLS}/export/{plan_id}', headers=HEADERS,
                               data={'style_id': style_id}, files={'media': ('bumper.mp3', b'test media')})
        assert exported.status_code == 200, exported.text
        with ZipFile(BytesIO(exported.content)) as archive:
            assert archive.namelist() == ['media/bumper.mp3', 'show.json']
            manifest = json.loads(archive.read('show.json'))
            assert 'id' not in manifest['plan']
            assert manifest['skipped_buttons'] == ['Personal voice']
            assert manifest['style']['accent'] == '#36b37e'
        state.obs.scenes = ['New Start', 'Gameplay']
        upload = {'pack': ('show.zip', exported.content)}
        review = client.post(TOOLS + '/review', headers=HEADERS, files=upload)
        assert review.status_code == 200, review.text
        assert review.json()['scenes'] == ['Gameplay', 'Starting']
        assert len(state.cue_cards.data['plans']) == 1
        imported = client.post(TOOLS + '/import', headers=HEADERS, files=upload, data={'choices': json.dumps({
            'title': 'The same show on another computer', 'mapping': {'Starting': 'New Start'},
        })})
        assert imported.status_code == 200, imported.text
        copy_id = imported.json()['id']
        copied = state.cue_cards._plan(copy_id)
        assert copied['cues'][0]['scene'] == 'New Start'
        assert copied['cues'][0]['script'] == 'Cześć!'
        assert copied['setup']['intro'] == {'scene': 'New Start', 'source': 'Intro'}
        assert state.cue_cards._plan(plan_id)['cues'][0]['scene'] == 'Starting'
        assert state.store.data['launchpad_boards'][1]['tiles'][0]['steps'][0]['scene'] == 'New Start'
        assert client.get(f'{TOOLS}/media/{copy_id}/bumper.mp3').content == b'test media'


def test_pack_must_be_local_and_regular_paths_are_required(tmp_path):
    malformed = BytesIO()
    with ZipFile(malformed, 'w') as archive:
        archive.writestr('show.json', json.dumps({'version': 1, 'plan': {}}))
        archive.writestr('../escaped.txt', 'should never be written')
    files = {'pack': ('broken.zip', malformed.getvalue())}
    with workspace(tmp_path) as local:
        assert local.post(TOOLS + '/review', files=files).status_code == 403
        assert local.post(TOOLS + '/review', headers=HEADERS, files=files).status_code == 422
        assert local.app.state.cue_cards.data['plans'] == []
    with workspace(tmp_path, host='192.0.2.20') as remote:
        assert remote.get(TOOLS + '/options').status_code == 403

"""Native sound tags cannot become actions, including in old saved settings."""
from copy import deepcopy

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import pytest

from mymio_heart import chat_actions as actions
from mymio_heart.native_controls import NONVERBAL_TAGS
from mymio_heart.storage import Store


@pytest.fixture
def client(tmp_path):
    app = FastAPI()
    app.state.store = Store(tmp_path)
    app.include_router(actions.router)
    with TestClient(app) as session:
        yield session


@pytest.mark.parametrize('tag', NONVERBAL_TAGS)
@pytest.mark.parametrize('uppercase', [False, True])
def test_new_native_alias_save_is_rejected_before_any_metadata_mutation(client, tag, uppercase):
    previous = client.get('/api/chat/actions').json()
    stored = deepcopy(client.app.state.store.data)
    disk = client.app.state.store.path.read_bytes()
    changed = deepcopy(previous)
    alias = tag.upper() if uppercase else tag
    changed['actions'][0]['tags'].append(alias)
    response = client.put('/api/chat/actions', json=changed)
    assert response.status_code == 422
    assert alias in response.json()['detail']
    assert 'reserved for an OmniVoice sound' in response.json()['detail']
    assert client.app.state.store.data == stored
    assert client.app.state.store.path.read_bytes() == disk
    assert client.get('/api/chat/actions').json() == previous


def install_legacy_collisions(client):
    store = client.app.state.store
    configuration = deepcopy(actions.DEFAULT_CONFIGURATION)
    configuration['actions'].extend({'id': f'old-sound-{index}', 'name': f'Old sound {index}',
        'tags': [tag, f'#old-sound-{index}'], 'prompt': 'Give a short response.', 'enabled': True}
        for index, tag in enumerate(NONVERBAL_TAGS))
    store.data['chat_actions'] = configuration
    store.save()
    return configuration


def test_legacy_collisions_remain_readable_native_tags_unchanged_and_defaults_work(client):
    legacy = install_legacy_collisions(client)
    store = client.app.state.store
    disk = store.path.read_bytes()
    response = client.get('/api/chat/actions')
    assert response.status_code == 200
    assert len(response.json()['actions']) == len(legacy['actions'])
    for tag in NONVERBAL_TAGS:
        message = tag + ' Dziękuję za pomoc.'
        preview = client.post('/api/chat/actions/preview', json={'message': message})
        assert preview.status_code == 200
        assert preview.json()['action'] is None
        assert preview.json()['message'] == message
        upper = client.post('/api/chat/actions/preview', json={'message': tag.upper() + ' Hello.'})
        assert upper.json()['action'] is None
    question = client.post('/api/chat/actions/preview', json={'message': '[q] Dlaczego?'})
    flirt = client.post('/api/chat/actions/preview', json={'message': '[f] Hej!'})
    assert question.json()['action']['id'] == 'question' and question.json()['message'] == 'Dlaczego?'
    assert flirt.json()['action']['id'] == 'flirt' and flirt.json()['message'] == 'Hej!'
    ordinary_alias = client.post('/api/chat/actions/preview', json={'message': '#old-sound-0 Hello.'})
    assert ordinary_alias.json()['action']['id'] == 'old-sound-0'
    assert store.data['chat_actions'] == legacy and store.path.read_bytes() == disk


def test_legacy_configuration_can_be_opened_and_repaired_by_changing_reserved_aliases(client):
    install_legacy_collisions(client)
    opened = client.get('/api/chat/actions').json()
    for action in opened['actions']:
        action['tags'] = [tag for tag in action['tags'] if tag.casefold() not in {item.casefold() for item in NONVERBAL_TAGS}]
    saved = client.put('/api/chat/actions', json=opened)
    assert saved.status_code == 200, saved.text
    assert saved.json() == opened
    assert client.get('/api/chat/actions').json() == opened


def test_explicit_selection_keeps_native_prefix_in_viewer_text(client):
    install_legacy_collisions(client)
    message = '[laughter] Dziękuję!'
    result = client.post('/api/chat/actions/preview', json={'message': message, 'action_id': 'old-sound-0'}).json()
    assert result['action']['id'] == 'old-sound-0'
    assert result['action']['source'] == 'selected' and result['action']['matched_tag'] is None
    assert result['message'] == message


def test_actions_strip_only_their_matched_prefix_and_leave_adjacent_native_sound(client):
    result = client.post('/api/chat/actions/preview', json={'message': '[q][sigh] Dlaczego?'}).json()
    assert result['action']['id'] == 'question' and result['message'] == '[sigh] Dlaczego?'
    result = client.post('/api/chat/actions/preview', json={'message': '[sigh][q] Dlaczego?'}).json()
    assert result['action'] is None and result['message'] == '[sigh][q] Dlaczego?'


def test_only_native_bracket_names_are_reserved_other_commands_still_save_and_dispatch(client):
    values = client.get('/api/chat/actions').json()
    values['actions'][0]['tags'].extend(['#laughter'])
    values['actions'][1]['tags'].append('!sigh')
    values['actions'][2]['tags'].append('[happy]')
    saved = client.put('/api/chat/actions', json=values)
    assert saved.status_code == 200, saved.text
    for marker, action in [('#laughter', 'question'), ('!sigh', 'bless'), ('[happy]', 'flirt')]:
        result = client.post('/api/chat/actions/preview', json={'message': marker + ' Hej!'}).json()
        assert result['action']['id'] == action and result['message'] == 'Hej!'


def test_rejected_first_save_does_not_initialize_or_mutate_defaults(client):
    store = client.app.state.store
    before, defaults = deepcopy(store.data), deepcopy(actions.DEFAULT_CONFIGURATION)
    changed = deepcopy(defaults)
    changed['actions'][0]['tags'].append('[sigh]')
    response = client.put('/api/chat/actions', json=changed)
    assert response.status_code == 422
    assert store.data == before and 'chat_actions' not in store.data
    assert actions.DEFAULT_CONFIGURATION == defaults


@pytest.mark.parametrize('marker', ['[laughter]', '[LAUGHTER]', '[sigh]'])
def test_old_automatic_snapshots_cannot_consume_reserved_native_tags(client, marker):
    install_legacy_collisions(client)
    store = client.app.state.store
    previous = deepcopy(store.data)
    snapshot = {'action': {'id': 'old-sound-0', 'name': 'Old sound 0',
        'matched_tag': marker, 'source': 'tag'}, 'message': 'Dziękuję!',
        'prompt': 'Give a short response.', 'language': 'pl', 'prompt_language': None}
    with pytest.raises(HTTPException, match='reserved for an OmniVoice sound') as error:
        actions.validate_snapshot(store, snapshot)
    assert error.value.status_code == 422 and store.data == previous


@pytest.mark.parametrize(('source', 'marker'), [('selected', None), ('tag', '#old-sound-0')])
def test_explicit_or_non_reserved_legacy_snapshot_remains_usable(client, source, marker):
    install_legacy_collisions(client)
    snapshot = {'action': {'id': 'old-sound-0', 'name': 'Old sound 0',
        'matched_tag': marker, 'source': source}, 'message': '[laughter] Dziękuję!',
        'prompt': 'Give a short response.', 'language': 'pl', 'prompt_language': None}
    assert actions.validate_snapshot(client.app.state.store, snapshot) == snapshot

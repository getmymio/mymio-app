"""Tag dispatch, saved custom instructions and the real reply/review contract."""
import asyncio
from copy import deepcopy
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import pytest

from mymio_heart import chat, chat_actions as actions
from mymio_heart.live_queue import review_digest
from mymio_heart.storage import Store


@pytest.fixture
def client(tmp_path):
    app = FastAPI()
    app.state.store = Store(tmp_path)
    app.state.tasks = set()
    app.include_router(chat.router)
    app.include_router(actions.router)
    with TestClient(app) as session:
        yield session


def configure_companion(client, *, language='en', content_mode='open'):
    profile = client.post('/api/chat/personas', json={
        'name': 'Mio', 'language': language,
        'answers': {question['id']: 'Warm and curious.' for question in chat.QUESTIONS}}).json()
    selected = client.get('/api/chat/settings').json()
    selected.update(enabled=True, persona_id=profile['id'], language=language, content_mode=content_mode, reply_mode='fast')
    assert client.put('/api/chat/settings', json=selected).status_code == 200
    return profile


def test_defaults_are_persisted_without_overwriting_customizations_or_other_data(client):
    values = client.get('/api/chat/actions').json()
    assert values['enabled'] and len(values['actions']) == 8
    assert {item['id'] for item in values['actions']} == {'question', 'bless', 'flirt', 'thank', 'hype', 'welcome', 'roast', 'summary'}
    values['actions'][0].update(name='My questions', prompt='Give a practical answer in my style.')
    values['actions'] = values['actions'][:1]
    values['enabled'] = False
    assert client.put('/api/chat/actions', json=values).json() == values
    assert actions.configuration(Store(client.app.state.store.root)) == values
    assert client.app.state.store.data['profiles'] == []


@pytest.mark.parametrize('message,identifier,cleaned,tag', [
    ('  #QUESTION: How does rain form?  ', 'question', 'How does rain form?', '#QUESTION'),
    ('!ask Why?', 'question', 'Why?', '!ask'),
    ('#pytanie: Dlaczego?', 'question', 'Dlaczego?', '#pytanie'),
    ('#bless Alex on the exam', 'bless', 'Alex on the exam', '#bless'),
    ('#flirt: hello there', 'flirt', 'hello there', '#flirt'),
    ('#question #bless a nested tag', 'question', '#bless a nested tag', '#question'),
    ('#summary', 'summary', '', '#summary'),
    ('#questionnaire hello', None, '#questionnaire hello', None),
    ('#question? what', None, '#question? what', None),
    ('Tell #question to me', None, 'Tell #question to me', None),
    ('Hello there', None, 'Hello there', None),
    ('#unknown action', None, '#unknown action', None),
    ('[q]Question with no space', 'question', 'Question with no space', '[q]'),
    ('Hi,[q]whatgame?', None, 'Hi,[q]whatgame?', None),
    ('Can you [Q]: explain the controls?', None, 'Can you [Q]: explain the controls?', None),
    ('[unknown] hello [f] there', None, '[unknown] hello [f] there', None),
    ('Text [b]Alex[f]later', None, 'Text [b]Alex[f]later', None),
    ('[q][f]two tags', 'question', '[f]two tags', '[q]'),
    ('#hype later [q] question', 'hype', 'later [q] question', '#hype'),
    ('Someone said #question but [h] won!', None, 'Someone said #question but [h] won!', None),
    ('An [unknown] marker', None, 'An [unknown] marker', None),
])
def test_dispatch_uses_one_exact_leading_tag_only(client, message, identifier, cleaned, tag):
    result = client.post('/api/chat/actions/preview', json={'message': message})
    assert result.status_code == 200, result.text
    value = result.json()
    assert value['message'] == cleaned
    assert (value['action']['id'] if value['action'] else None) == identifier
    assert (value['action']['matched_tag'] if value['action'] else None) == tag
    assert bool(value['prompt']) == bool(identifier)
    if identifier:
        assert value['action']['source'] == 'tag'


def test_unicode_casefold_and_normalization_do_not_cut_the_wrong_number_of_characters(client):
    values = {'enabled': True, 'actions': [{'id': 'custom', 'name': 'Custom', 'tags': ['#Straße', '#błogosław', '[Straße]', '[ż]'], 'prompt': 'Offer a cheerful good wish.', 'enabled': True}]}
    assert client.put('/api/chat/actions', json=values).status_code == 200
    preview = client.post('/api/chat/actions/preview', json={'message': '#STRASSE: Alex'}).json()
    assert preview['action']['id'] == 'custom' and preview['message'] == 'Alex'
    preview = client.post('/api/chat/actions/preview', json={'message': '#BŁOGOSŁAW cześć'}).json()
    assert preview['action']['id'] == 'custom' and preview['message'] == 'cześć'
    preview = client.post('/api/chat/actions/preview', json={'message': '[STRASSE]Alex'}).json()
    assert preview['action']['id'] == 'custom' and preview['message'] == 'Alex'
    preview = client.post('/api/chat/actions/preview', json={'message': '[z\u0307]Alex'}).json()
    assert preview['action']['id'] == 'custom' and preview['message'] == 'Alex'


@pytest.mark.parametrize('change', [
    lambda data: data['actions'][1]['tags'].append('#QUESTION'),
    lambda data: data['actions'][1].update(id='question'),
    lambda data: data['actions'][0].update(tags=['#question', '#QUESTION']),
    lambda data: data['actions'][0].update(tags=[]),
    lambda data: data['actions'][0].update(tags=['question']),
    lambda data: data['actions'][0].update(tags=['#not a tag']),
    lambda data: data['actions'][0].update(tags=['#' + 'x' * 33]),
    lambda data: data['actions'][0].update(prompt=' '),
    lambda data: data['actions'][0].update(prompt='x' * 1201),
    lambda data: data['actions'][0].update(name='Bad\nname'),
    lambda data: data['actions'][0].update(prompt='bad\x00prompt'),
])
def test_invalid_actions_are_rejected_atomically(client, change):
    previous = client.get('/api/chat/actions').json()
    modified = deepcopy(previous)
    change(modified)
    assert client.put('/api/chat/actions', json=modified).status_code == 422
    assert client.get('/api/chat/actions').json() == previous


def test_disabled_actions_still_reserve_tags_and_off_modes_never_silently_run(client):
    values = client.get('/api/chat/actions').json()
    values['actions'][0]['enabled'] = False
    assert client.put('/api/chat/actions', json=values).status_code == 200
    preview = client.post('/api/chat/actions/preview', json={'message': '#question hello'}).json()
    assert preview['action'] is None and preview['message'] == '#question hello'
    assert client.post('/api/chat/actions/preview', json={'message': 'hello', 'action_id': 'question'}).status_code == 422
    values['actions'][1]['tags'].append('#question')
    assert client.put('/api/chat/actions', json=values).status_code == 422
    values['actions'][1]['tags'].pop()
    values['enabled'] = False
    assert client.put('/api/chat/actions', json=values).status_code == 200
    assert client.post('/api/chat/actions/preview', json={'message': '#bless Alex'}).json()['action'] is None
    assert client.post('/api/chat/actions/preview', json={'message': 'Alex', 'action_id': 'bless'}).status_code == 422


def test_saved_custom_action_can_be_added_selected_edited_and_removed(client):
    values = client.get('/api/chat/actions').json()
    values['actions'].append({'id': 'song-pick', 'name': ' Song pick ', 'tags': [' #song '],
                              'prompt': ' Recommend one song using the supplied mood. ', 'enabled': True})
    acknowledged = client.put('/api/chat/actions', json=values).json()
    assert acknowledged['actions'][-1]['name'] == 'Song pick'
    assert acknowledged['actions'][-1]['tags'] == ['#song']
    result = client.post('/api/chat/actions/preview', json={'message': 'Calm evening', 'action_id': 'song-pick'}).json()
    assert result['prompt'] == 'Recommend one song using the supplied mood.'
    assert result['action']['source'] == 'selected' and result['action']['matched_tag'] is None
    # An explicit selection wins; it does not erase a different tag's text.
    result = client.post('/api/chat/actions/preview', json={'message': '#hype a test', 'action_id': 'song-pick'}).json()
    assert result['action']['id'] == 'song-pick' and result['message'] == '#hype a test'
    acknowledged['actions'].pop()
    assert client.put('/api/chat/actions', json=acknowledged).status_code == 200
    assert client.post('/api/chat/actions/preview', json={'message': 'Calm evening', 'action_id': 'song-pick'}).status_code == 422


def test_selected_action_strips_only_its_own_leading_marker(client):
    result = client.post('/api/chat/actions/preview', json={'message': 'Hello [q]why [f]there [f]again', 'action_id': 'flirt'}).json()
    assert result['action'] == {'id': 'flirt', 'name': 'Flirt', 'matched_tag': None, 'source': 'selected'}
    assert result['message'] == 'Hello [q]why [f]there [f]again'
    result = client.post('/api/chat/actions/preview', json={'message': ' [f]there [f]again', 'action_id': 'flirt'}).json()
    assert result['action']['matched_tag'] == '[f]' and result['message'] == 'there [f]again'


def test_save_failure_restores_prior_action_configuration(client, monkeypatch):
    previous = client.get('/api/chat/actions').json()
    changed = deepcopy(previous)
    changed['actions'][0]['prompt'] = 'A new custom prompt.'
    monkeypatch.setattr(client.app.state.store, 'save', lambda: (_ for _ in ()).throw(OSError('disk full')))
    assert client.put('/api/chat/actions', json=changed).status_code == 503
    assert client.app.state.store.data['chat_actions'] == previous


def test_preview_is_local_without_runtime_model_or_inference(client, monkeypatch):
    monkeypatch.setattr(chat, '_infer', lambda *args: pytest.fail('Preview must not call a model'))
    assert not client.app.state.store.data.get('chat_models')
    assert client.post('/api/chat/actions/preview', json={'message': '#bless Sam'}).status_code == 200
    assert not client.app.state.store.data.get('chat_models')


def test_action_prompt_joins_one_system_message_and_preserves_language_and_open_mode(client, monkeypatch):
    profile = configure_companion(client, language='pl')
    captured = []
    async def infer(store, messages, *args):
        captured.append(messages)
        return {'text': 'Powodzenia na egzaminie!', 'device': 'cpu'}
    async def forbidden(*args):
        pytest.fail('Actions must not enable private review in Open mode')
    monkeypatch.setattr(chat, '_infer', infer)
    monkeypatch.setattr(chat, 'classify_live_text', forbidden)
    result = client.post('/api/chat/reply', json={'message': '#bless Alex na egzaminie'}).json()
    assert result['action'] == {'id': 'bless', 'name': 'Bless', 'matched_tag': '#bless', 'source': 'tag'}
    assert result['moderation']['decision'] == 'unreviewed'
    assert [item['role'] for item in captured[0]] == ['system', 'user']
    assert captured[0][1]['content'] == 'Alex na egzaminie'
    assert 'BIEŻĄCE ZADANIE ODPOWIEDZI: Bless' in captured[0][0]['content']
    assert 'Złóż' in captured[0][0]['content']
    assert captured[0][0]['content'].endswith('Odpowiedz wyłącznie po polsku.')
    assert 'Warm and curious.' in captured[0][0]['content']
    assert 'Never pressure donations' not in captured[0][0]['content']
    assert client.get('/api/chat/personas').json()[0]['answers'] == profile['answers']
    assert 'prompt' not in result['action']


def test_untagged_reply_keeps_original_prompt_and_payload(client, monkeypatch):
    profile = configure_companion(client)
    captured = []
    async def infer(store, messages, *args):
        captured.append(messages)
        return {'text': 'Hello there!', 'device': 'cpu'}
    monkeypatch.setattr(chat, '_infer', infer)
    result = client.post('/api/chat/reply', json={'message': 'Hello #hype everyone'}).json()
    assert result['action'] is None
    assert captured[0] == [{'role': 'system', 'content': chat.persona_prompt(profile, 'en', compact=True, content_mode='open')},
                           {'role': 'user', 'content': 'Hello #hype everyone'}]


def test_action_reply_uses_existing_review_and_final_text_receipt(client, monkeypatch):
    configure_companion(client, content_mode='standard')
    reviewed, published = [], []
    async def infer(*args):
        return {'text': 'Thank you for helping! Extra unwanted sentence.', 'device': 'cpu'}
    async def classify(store, text, kind):
        reviewed.append(text)
        return {'decision': 'allow', 'reason': 'Friendly gratitude.', 'available': True}
    async def publish(payload, **kwargs):
        published.append((payload, kwargs))
        return {'id': 'shared-queue', 'status': 'queued'}
    monkeypatch.setattr(chat, '_infer', infer)
    monkeypatch.setattr(chat, 'classify_live_text', classify)
    client.app.state.publish_donation = publish
    result = client.post('/api/chat/reply', json={'message': '#thanks for helping', 'speak': True}).json()
    assert result['action']['id'] == 'thank' and result['text'] == 'Thank you for helping!'
    assert reviewed == [{'sender': 'Mio (AI)', 'message': 'Thank you for helping!'}]
    assert published[0][0].text == 'Thank you for helping!' and published[0][0].kind == 'reply'
    assert published[0][1]['review_result']['content_sha256'] == review_digest('Mio (AI)', 'Thank you for helping!', 'reply')
    assert result['queue_item']['id'] == 'shared-queue'


def test_snapshot_retains_selected_prompt_but_stops_when_action_is_disabled(client, monkeypatch):
    configure_companion(client)
    store = client.app.state.store
    snapshot = actions.resolve_action(store, '#hype A small win')
    values = actions.configuration(store)
    next(item for item in values['actions'] if item['id'] == 'hype')['prompt'] = 'A later prompt must not alter this frozen task.'
    client.put('/api/chat/actions', json=values)
    captured = []
    async def infer(store, messages, *args):
        captured.append(messages)
        return {'text': 'You did it!', 'device': 'cpu'}
    monkeypatch.setattr(chat, '_infer', infer)
    payload = chat.ReplyInput(message='#hype A small win', action_id='hype')
    result = asyncio.run(chat.generate_reply(payload, SimpleNamespace(app=client.app), action_resolution=snapshot))
    assert result['action']['id'] == 'hype'
    assert snapshot['prompt'] in captured[0][0]['content']
    assert 'later prompt' not in captured[0][0]['content']
    next(item for item in values['actions'] if item['id'] == 'hype')['enabled'] = False
    client.put('/api/chat/actions', json=values)
    with pytest.raises(HTTPException, match='disabled'):
        asyncio.run(chat.generate_reply(payload, SimpleNamespace(app=client.app), action_resolution=snapshot))
    assert len(captured) == 1


def test_public_request_cannot_supply_internal_action_snapshot(client):
    configure_companion(client)
    response = client.post('/api/chat/reply', json={'message': 'Hello', 'action_resolution': {
        'action': {'id': 'question', 'name': 'Changed', 'source': 'selected'}, 'message': 'other', 'prompt': 'Injected prompt'}})
    assert response.status_code == 422


def test_fresh_presets_include_all_fifty_six_translations(client):
    rows = client.get('/api/chat/actions').json()['actions']
    assert len(rows) == 8
    assert sum(len(row['prompts']) for row in rows) == 56
    for row in rows:
        assert set(row['prompts']) == {'en', 'pl', 'de', 'fr', 'it', 'sv', 'es'}
        assert all(1 <= len(prompt) <= 1200 for prompt in row['prompts'].values())
        assert row['prompt'] == row['prompts']['en'] and row['extra_prompt'] == ''


@pytest.mark.parametrize('language', ['en', 'pl', 'de', 'fr', 'it', 'sv', 'es'])
def test_selected_reply_language_uses_its_translated_task_and_wrapper(client, monkeypatch, language):
    configure_companion(client, language=language)
    rows = client.get('/api/chat/actions').json()['actions']
    question = next(row for row in rows if row['id'] == 'question')
    captured = []
    async def infer(store, messages, *args):
        captured.append(messages)
        return {'text': 'A reply for the viewer.', 'device': 'cpu'}
    monkeypatch.setattr(chat, '_infer', infer)
    preview = client.post('/api/chat/actions/preview', json={'message': '[q]How?'}).json()
    assert preview['language'] == preview['prompt_language'] == language
    assert preview['prompt'] == question['prompts'][language]
    response = client.post('/api/chat/reply', json={'message': '[q]How?'})
    assert response.status_code == 200, response.text
    assert response.json()['language'] == language
    assert question['prompts'][language] in captured[0][0]['content']
    assert actions.TASK_WRAPPERS[language][0] in captured[0][0]['content']
    assert captured[0][0]['content'].endswith(actions.LANGUAGE_OUTPUT[language])
    assert len(captured[0]) == 2 and captured[0][1] == {'role': 'user', 'content': 'How?'}


def test_preview_language_override_and_extra_instructions_are_effective(client):
    values = client.get('/api/chat/actions').json()
    row = values['actions'][0]
    row['prompts']['pl'] = 'Odpowiedz krótko na pytanie widza.'
    row['extra_prompt'] = 'Dodaj krótką metaforę z gry.'
    assert client.put('/api/chat/actions', json=values).status_code == 200
    response = client.post('/api/chat/actions/preview', json={'message': '[q]Dlaczego?', 'language': 'pl'}).json()
    assert response['language'] == response['prompt_language'] == 'pl'
    assert response['prompt'] == row['prompts']['pl'] + '\n\n' + row['extra_prompt']


def test_legacy_saved_rules_keep_their_prompt_without_inventing_translations(client):
    store = client.app.state.store
    store.data['chat_actions'] = {'enabled': True, 'actions': [
        {'id': 'legacy', 'name': 'Legacy', 'tags': ['[old]'], 'prompt': 'My saved instructions.', 'enabled': True}]}
    store.save()
    acknowledged = client.get('/api/chat/actions').json()['actions'][0]
    assert acknowledged['prompt'] == 'My saved instructions.' and acknowledged['prompts'] == {} and acknowledged['extra_prompt'] == ''
    assert 'prompts' not in store.data['chat_actions']['actions'][0]
    resolved = client.post('/api/chat/actions/preview', json={'message': '[old]Hej', 'language': 'pl'}).json()
    assert resolved['prompt'] == 'My saved instructions.' and resolved['prompt_language'] is None


def test_older_put_preserves_translations_extras_and_updates_only_linked_english(client):
    values = client.get('/api/chat/actions').json()
    values['actions'][0]['extra_prompt'] = 'Keep my extra preference.'
    assert client.put('/api/chat/actions', json=values).status_code == 200
    previous = deepcopy(values['actions'][0]['prompts'])
    legacy = {'enabled': True, 'actions': [{key: value for key, value in row.items() if key not in ('prompts', 'extra_prompt')}
                                          for row in values['actions']]}
    legacy['actions'][0]['prompt'] = 'A new legacy English prompt.'
    response = client.put('/api/chat/actions', json=legacy)
    assert response.status_code == 200, response.text
    row = response.json()['actions'][0]
    assert row['extra_prompt'] == 'Keep my extra preference.'
    assert row['prompts'] == {**previous, 'en': 'A new legacy English prompt.'}


def test_explicit_fallback_can_differ_from_english_and_legacy_edit_does_not_detach_it(client):
    values = client.get('/api/chat/actions').json()
    row = values['actions'][0]
    row['prompt'] = 'My intentional default fallback.'
    row['prompts']['en'] = 'My independent English override.'
    row['prompts'].pop('sv')
    response = client.put('/api/chat/actions', json=values)
    assert response.status_code == 200, response.text
    english = client.post('/api/chat/actions/preview', json={'message': '[q]Hi', 'language': 'en'}).json()
    swedish = client.post('/api/chat/actions/preview', json={'message': '[q]Hej', 'language': 'sv'}).json()
    assert english['prompt'] == 'My independent English override.' and english['prompt_language'] == 'en'
    assert swedish['prompt'] == 'My intentional default fallback.' and swedish['prompt_language'] is None
    legacy = {'enabled': True, 'actions': [{key: value for key, value in entry.items() if key not in ('prompts', 'extra_prompt')}
                                          for entry in response.json()['actions']]}
    legacy['actions'][0]['prompt'] = 'A later default fallback.'
    new = client.put('/api/chat/actions', json=legacy).json()['actions'][0]
    assert new['prompt'] == 'A later default fallback.' and new['prompts']['en'] == 'My independent English override.'


def test_english_only_write_can_update_fallback_and_new_rows_need_a_valid_fallback(client):
    values = client.get('/api/chat/actions').json()
    values['actions'][0].pop('prompt')
    values['actions'][0]['prompts']['en'] = 'An edited English task.'
    result = client.put('/api/chat/actions', json=values)
    assert result.status_code == 200, result.text
    assert result.json()['actions'][0]['prompt'] == 'An edited English task.'
    values = result.json()
    values['actions'].append({'id': 'new', 'name': 'New', 'tags': ['[new]'], 'prompts': {'pl': 'Polskie instrukcje.'}, 'enabled': True})
    assert client.put('/api/chat/actions', json=values).status_code == 422
    values['actions'][-1]['prompts']['en'] = 'A new English fallback.'
    response = client.put('/api/chat/actions', json=values)
    assert response.status_code == 200 and response.json()['actions'][-1]['prompt'] == 'A new English fallback.'


@pytest.mark.parametrize('field,value', [('prompts', {'hi': 'Unsupported language.'}),
                                        ('prompts', {'pl': ' '}), ('prompts', {'pl': 'x' * 1201}),
                                        ('extra_prompt', 'x' * 601), ('extra_prompt', 'bad\x00extra')])
def test_translation_and_extra_limits_reject_without_changing_saved_actions(client, field, value):
    previous = client.get('/api/chat/actions').json()
    modified = deepcopy(previous)
    modified['actions'][0][field] = value
    assert client.put('/api/chat/actions', json=modified).status_code == 422
    assert client.get('/api/chat/actions').json() == previous


def test_long_prompt_plus_extra_fits_frozen_resolution_and_legacy_snapshot_still_works(client):
    values = client.get('/api/chat/actions').json()
    values['actions'][0].update(prompt='x' * 1200, prompts={}, extra_prompt='y' * 600)
    assert client.put('/api/chat/actions', json=values).status_code == 200
    resolution = actions.resolve_action(client.app.state.store, '[q]Message', language='pl')
    assert len(resolution['prompt']) == 1802
    assert actions.validate_snapshot(client.app.state.store, resolution)['language'] == 'pl'
    resolution.pop('language')
    resolution.pop('prompt_language')
    assert actions.validate_snapshot(client.app.state.store, resolution)['language'] is None


def test_frozen_language_survives_settings_change_and_mismatched_request_is_rejected(client, monkeypatch):
    configure_companion(client, language='pl')
    store = client.app.state.store
    snapshot = actions.resolve_action(store, '[b]Powodzenia', language='pl')
    settings = client.get('/api/chat/settings').json()
    settings['language'] = 'de'
    client.put('/api/chat/settings', json=settings)
    captured = []
    async def infer(store, messages, *args):
        captured.append(messages)
        return {'text': 'Powodzenia!', 'device': 'cpu'}
    monkeypatch.setattr(chat, '_infer', infer)
    result = asyncio.run(chat.generate_reply(chat.ReplyInput(message='[b]Powodzenia', language='pl'),
        SimpleNamespace(app=client.app), action_resolution=snapshot))
    assert result['language'] == 'pl' and snapshot['prompt'] in captured[0][0]['content']
    with pytest.raises(HTTPException, match='different reply language'):
        asyncio.run(chat.generate_reply(chat.ReplyInput(message='[b]Powodzenia', language='de'),
            SimpleNamespace(app=client.app), action_resolution=snapshot))

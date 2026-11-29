"""Fictional presets stay request-scoped and carry the actual localized prompt."""
from copy import deepcopy

import pytest

from mymio_heart import chat, sandbox_personas
from test_sandbox import inference, prepare, reply_options, setup


MARKERS = {
    'en': 'Reply only in English', 'pl': 'Odpowiadaj wyłącznie po polsku',
    'de': 'Antworte nur auf Deutsch', 'fr': 'Réponds uniquement en français',
    'it': 'Rispondi solo in italiano', 'sv': 'Svara bara på svenska',
    'es': 'Responde solo en español',
}
VOICE_MARKERS = {
    'en': ('chat voice', 'generic motivation', 'only if asked'),
    'pl': ('językiem tej postaci', 'ogólnym pocieszaniem', 'wyłącznie na pytanie'),
    'de': ('Gesprächsstil', 'allgemeiner Aufmunterung', 'nur auf Nachfrage'),
    'fr': ('voix conversationnelle', 'encouragement générique', 'uniquement sur demande'),
    'it': ('voce colloquiale', 'motivazione generica', 'soltanto se richiesto'),
    'sv': ('chattröst', 'allmän pepp', 'endast på begäran'),
    'es': ('voz coloquial', 'motivación genérica', 'únicamente si te lo piden'),
}


def saved_default(store):
    chat._initialise(store)
    store.add('chat_personas', {'id': 'saved-persona', 'name': 'My saved personality', 'language': 'en',
                               'answers': {item['id']: 'Saved private answer.' for item in chat.QUESTIONS}})
    store.data['chat_settings'] = {**deepcopy(chat.DEFAULT_SETTINGS), 'persona_id': 'saved-persona'}
    store.save()


def test_catalog_has_all_requested_characters_and_languages_without_native_work_or_saved_writes(setup, monkeypatch):
    client, store, renders = setup
    before = store.path.read_bytes()
    async def forbidden(*args, **kwargs):
        pytest.fail('Opening fictional presets must not run a model.')
    monkeypatch.setattr(chat, '_infer', forbidden)
    response = client.get('/api/sandbox/config')
    assert response.status_code == 200
    entries = response.json()['persona_presets']
    assert {item['inspired_by'] for item in entries} == {
        'Asmongold', 'Pokimane', 'Emiru', 'Sketch', 'Caedrel', 'TheBurntPeanut', 'Jynxzi', 'caseoh_',
        'IShowSpeed', 'Kai Cenat', 'Lacy', 'jasontheween', 'Payo', 'angryginge13', 'Valkyrae', 'Mammon', 'David Jasper',
        'Nervarien', 'Nieuczesana'}
    assert len(entries) == len({item['id'] for item in entries}) == 19
    for entry in entries:
        assert entry['strengths'] and entry['rough_edges']
        assert entry['avatar']['kind'] == 'svg'
        assert set(entry['prompts']) == set(MARKERS)
        assert len(set(entry['prompts'].values())) == 7
        for language, prompt in entry['prompts'].items():
            assert MARKERS[language] in prompt and entry['name'] in prompt
            assert all(marker in prompt for marker in VOICE_MARKERS[language])
            assert entry['inspired_by'] not in prompt
            assert '{name}' not in prompt
            assert 'sandbox' not in prompt.lower() and 'piaskowni' not in prompt.lower()
    assert 'Dawid' in next(entry for entry in entries if entry['id'] == 'jasper-side-quest')['tags']
    foxy = next(entry for entry in entries if entry['id'] == 'bad-hair-foxy')
    assert foxy['avatar'] == {'kind': 'svg', 'id': 'bad-hair-foxy'}
    assert foxy['grammatical_gender'] == 'feminine' and 'żeńskich form' in foxy['prompts']['pl']
    entries[0]['prompts']['pl'] = 'Edited caller copy'
    assert sandbox_personas.catalog()[0]['prompts']['pl'] != 'Edited caller copy'
    assert store.path.read_bytes() == before and renders == []
    assert 'chat_personas' not in store.data and 'chat_replies' not in store.data


@pytest.mark.parametrize('language,preset_id', list(zip(MARKERS, [
    'bald-possum', 'gilded-girl-scout', 'pixel-doll', 'first-down-doodle',
    'rat-professor', 'extra-crispy-nut', 'siege-goblin'])) + [('pl', 'bottom-flasher'), ('pl', 'bad-hair-foxy')])
def test_preset_replies_use_selected_translated_character_even_with_a_saved_default(setup, monkeypatch, language, preset_id):
    client, store, renders = setup
    saved_default(store)
    before, saved = store.path.read_bytes(), deepcopy(store.data)
    calls = inference(monkeypatch, text='A completed fixture reply.')
    options = reply_options(language=language, content_mode='open')
    options.update(preset_id=preset_id, persona_id=None, extra_prompt='Use one concrete example when useful.')
    options['settings']['persona_id'] = 'saved-persona'
    result = prepare(client, 'A private question?', kind='question', language=language, chat=options)
    chosen = sandbox_personas.preset(preset_id)
    assert result['reply']['persona_name'] == chosen['name']
    assert result['reply']['persona_preset_id'] == preset_id
    assert result['reply']['persona_inspired_by'] == chosen['inspired_by']
    assert result['reply']['persona_temporary'] is True
    assert len(calls) == 1 and calls[0]['mode'] == 'reply'
    instructions = calls[0]['messages'][0]['content']
    assert chosen['prompts'][language] in instructions
    assert MARKERS[language] in instructions and 'Use one concrete example' in instructions
    assert all(marker in instructions for marker in VOICE_MARKERS[language])
    assert 'sandbox' not in instructions.lower() and 'piaskowni' not in instructions.lower()
    assert 'Saved private answer.' not in instructions and chosen['inspired_by'] not in instructions
    assert store.path.read_bytes() == before and store.data == saved and not renders


def test_unknown_preset_is_rejected_before_text_repair_or_inference(setup, monkeypatch):
    client, store, renders = setup
    async def forbidden(*args, **kwargs):
        pytest.fail('An invalid preset must be rejected before native work.')
    monkeypatch.setattr(chat, '_infer', forbidden)
    response = client.post('/api/sandbox/prepare', json={
        'text': 'A question?', 'kind': 'question', 'chat': {'enabled': True, 'preset_id': 'missing'},
        'analysis': {'enabled': True, 'repair_diacritics': True}, 'review': {'mode': 'off'}})
    assert response.status_code == 404 and 'Choose another' in response.json()['detail']
    assert renders == []


@pytest.mark.parametrize('mode', ['fast', 'quality'])
def test_bottom_flasher_keeps_direct_masculine_polish_at_zero_fidelity(setup, monkeypatch, mode):
    client, _, renders = setup
    calls = inference(monkeypatch, text='Jako Bottom Flasher, ja bym najpierw ustalił konkrety.')
    options = reply_options(reply_mode=mode)
    options.update(preset_id='bottom-flasher', character_controls={'fidelity': 0, 'attitude': 0, 'energy': 0})
    result = prepare(client, '[q] Co o tym myślisz?', kind='question', language='pl', chat=options)
    instructions = calls[0]['messages'][0]['content']
    assert 'męskich form' in instructions and 'w pierwszej osobie' in instructions
    assert 'bywalczynią' not in instructions
    assert result['reply']['text'] == 'ja bym najpierw ustalił konkrety.'
    assert renders == []


def test_saved_and_fictional_persona_selection_are_mutually_exclusive(setup):
    client, store, renders = setup
    before = store.path.read_bytes()
    response = client.post('/api/sandbox/prepare', json={
        'text': 'A question?', 'chat': {'enabled': True, 'persona_id': 'saved-persona', 'preset_id': 'bald-possum'}})
    assert response.status_code == 422 and 'either a saved persona' in response.text
    assert store.path.read_bytes() == before and renders == []


def test_explicit_neutral_is_distinct_from_an_omitted_legacy_saved_default(setup, monkeypatch):
    client, store, renders = setup
    saved_default(store)
    before = store.path.read_bytes()
    calls = inference(monkeypatch)
    options = reply_options()
    options['settings']['persona_id'] = 'saved-persona'
    legacy = prepare(client, 'A question?', kind='question', chat=options)
    neutral = prepare(client, 'A question?', kind='question', chat={**options, 'persona_id': None})
    assert legacy['reply']['persona_name'] == 'My saved personality'
    assert legacy['reply']['persona_temporary'] is False
    assert neutral['reply']['persona_name'] == 'Neutral test persona'
    assert neutral['reply']['persona_temporary'] is True
    assert 'Saved private answer.' in calls[0]['messages'][0]['content']
    assert 'Saved private answer.' not in calls[1]['messages'][0]['content']
    assert store.path.read_bytes() == before and renders == []


def test_choosing_a_preset_with_replies_off_does_not_run_or_save_it(setup, monkeypatch):
    client, store, renders = setup
    async def forbidden(*args, **kwargs):
        pytest.fail('A selected but disabled fictional persona must not infer.')
    monkeypatch.setattr(chat, '_infer', forbidden)
    before = store.path.read_bytes()
    result = prepare(client, 'Only read this.', chat={'enabled': False, 'preset_id': 'plocek-prime'})
    assert result['reply'] is None and result['spoken_text'] == 'Only read this.'
    assert store.path.read_bytes() == before and renders == []


def test_character_controls_inherit_saved_persona_and_allow_a_private_override(setup, monkeypatch):
    client, store, renders = setup
    saved_default(store)
    saved = {'fidelity': 73, 'attitude': -30, 'energy': 20}
    store.data['chat_personas'][0]['character_controls'] = saved
    store.save()
    before = store.path.read_bytes()
    calls = inference(monkeypatch)
    options = {**reply_options(), 'persona_id': 'saved-persona'}
    config = client.get('/api/sandbox/config').json()
    assert config['character_controls_available'] is True
    assert config['personas'][0]['character_controls'] == saved
    base = prepare(client, 'What should chat try next?', kind='question', chat=options)
    playful = {'fidelity': 95, 'attitude': 100, 'energy': -75}
    changed = prepare(client, 'What should chat try next?', kind='question', chat={**options, 'character_controls': playful})
    assert base['reply']['character_controls'] == saved
    assert changed['reply']['character_controls'] == playful
    assert calls[0]['messages'][0]['content'] != calls[1]['messages'][0]['content']
    assert calls[0]['messages'][1]['content'] == calls[1]['messages'][1]['content']
    assert store.path.read_bytes() == before and store.data['chat_personas'][0]['character_controls'] == saved and not renders


def test_sample_character_controls_reach_the_same_builder_and_validate_range(setup, monkeypatch):
    client, store, _ = setup
    before = store.path.read_bytes()
    calls = inference(monkeypatch)
    options = {**reply_options(), 'preset_id': 'bald-possum'}
    brief = sandbox_personas.preset('bald-possum')['prompts']['en']
    prepare(client, 'Hello?', kind='question', language='en', chat=options)
    settings = {'fidelity': 0, 'attitude': -100, 'energy': 100}
    low = prepare(client, 'Hello?', kind='question', language='en', chat={**options, 'character_controls': settings})
    assert brief in calls[0]['messages'][0]['content']
    assert brief not in calls[1]['messages'][0]['content']
    assert low['reply']['character_controls'] == settings
    invalid = client.post('/api/sandbox/prepare', json={'text': 'Hello?', 'kind': 'question',
                          'chat': {**options, 'character_controls': {**settings, 'attitude': 101}}})
    assert invalid.status_code == 422 and len(calls) == 2 and store.path.read_bytes() == before

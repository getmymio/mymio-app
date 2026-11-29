from copy import deepcopy

import pytest

from mymio_heart import chat, reply_facts
from test_chat_triggers import approve, client, fake_generation, process, source, tip
from test_sandbox import inference, prepare, reply_options, setup, stage


def configure(client, mode, fallback='read'):
    result = client.put('/api/chat/settings/donation-mode', json={'donation_mode': mode, 'donation_fallback': fallback})
    assert result.status_code == 200, result.text
    return result.json()


def test_modes_preserve_other_settings_and_unupgraded_workspaces_keep_action_tags(client):
    prior = client.get('/api/chat/settings').json()
    assert prior['donation_mode'] is None
    assert source(client, tip(client, '[f] Good game')['id'])['_chat_trigger']['donation_route'] == 'action'
    assert not source(client, tip(client, 'Good game')['id']).get('_chat_trigger')
    configured = configure(client, 'answerer', 'commentator')
    assert configured == {**prior, 'donation_mode': 'answerer', 'donation_fallback': 'commentator'}
    omitted = {key: value for key, value in configured.items() if key not in ('donation_fallback', 'donation_mode')}
    saved = client.put('/api/chat/settings', json={**omitted, 'temperature': .35}).json()
    assert saved['temperature'] == .35
    assert saved['donation_mode'] == 'answerer'
    assert saved['donation_fallback'] == 'commentator'
    assert client.put('/api/chat/settings/donation-mode', json={'donation_mode': 'unknown'}).status_code == 422


@pytest.mark.parametrize('mode,fallback,message,expected', [
    ('impersonator', 'read', 'I paid 18 EUR for this game.', 'impersonator'),
    ('impersonator', 'read', '[Q] When is the next round?', 'impersonator'),
    ('commentator', 'read', '[q] When is the next round?', 'commentator'),
    ('answerer', 'read', 'When is the next round?', None),
    ('answerer', 'read', '[f] Great game!', None),
    ('answerer', 'read', '[q] When is the next round?', 'answerer'),
    ('answerer', 'impersonator', 'Great game!', 'impersonator'),
    ('answerer', 'commentator', 'Great game!', 'commentator'),
])
def test_live_routes_all_three_modes(client, mode, fallback, message, expected):
    configure(client, mode, fallback)
    row = source(client, tip(client, message)['id'])
    trigger = row.get('_chat_trigger')
    assert (trigger and trigger['donation_route']) == expected
    if expected is None:
        assert row.get('spoken_text', row['text']) == message


def test_answerer_matches_a_custom_question_alias_and_waits_for_source_review(client):
    configure(client, 'answerer')
    actions = client.get('/api/chat/actions').json()
    question = next(row for row in actions['actions'] if row['id'] == 'question')
    question['tags'] = ['[zapytaj]']
    assert client.put('/api/chat/actions', json=actions).is_success
    calls = fake_generation(client)
    assert not source(client, tip(client, '[q] Kiedy gramy?')['id']).get('_chat_trigger')
    assert not source(client, tip(client, 'Hej, [zapytaj] Kiedy gramy?')['id']).get('_chat_trigger')
    item = tip(client, '[ZaPyTaJ] Kiedy gramy?')
    assert not process(client)
    approve(client, item)
    assert process(client)
    assert calls[0][1]['message'] == 'Kiedy gramy?'


def test_sandbox_mode_matches_live_and_keeps_question_preview_independent(setup, monkeypatch):
    session, store, _ = setup
    inference(monkeypatch, text='Gramy w niedzielę.')
    settings = reply_options(donation_mode='answerer', donation_fallback='read')
    result = prepare(session, '[f] Kiedy będzie finał?', chat=settings)
    assert result['donation_route'] == 'read'
    assert result['reply'] is None
    assert result['spoken_text'] == '[f] Kiedy będzie finał?'
    result = prepare(session, '[Q] Kiedy będzie finał?', chat=settings)
    assert result['donation_route'] == 'answerer'
    assert result['reply']['text'] == 'Gramy w niedzielę.'
    assert result['spoken_text'] == 'Kiedy będzie finał? Gramy w niedzielę.'
    result = prepare(session, 'Kiedy będzie finał?', chat=settings, kind='question')
    assert 'donation_route' not in result
    assert result['spoken_text'] == 'Gramy w niedzielę.'
    assert not store.data.get('chat_replies')


@pytest.mark.parametrize('mode,rewritten,spoken', [
    ('impersonator', 'Mam za to 12 punktów. Kto gra?', 'Mam za to 12 punktów. Kto gra?'),
    ('commentator', 'Cenię tę pewność siebie.', 'Dostałem 12 punktów. Kto gra? Cenię tę pewność siebie.'),
])
def test_styles_keep_the_original_display_and_skip_public_lookups(setup, monkeypatch, mode, rewritten, spoken):
    session, _, _ = setup
    calls = inference(monkeypatch, text=rewritten)

    async def lookup(*args, **kwargs):
        pytest.fail('Donation restyling and commentary must never trigger public lookup.')

    monkeypatch.setattr(reply_facts, 'lookup', lookup)
    settings = reply_options(donation_mode=mode, current_facts=True)
    raw = '[q] Dostałem 12 punktów. Kto gra?'
    result = prepare(session, raw, language='pl', chat=settings)
    assert result['donation_route'] == mode and result['display_text'] == raw
    assert result['spoken_text'] == spoken
    assert result['reply']['display_text'] == rewritten
    system = calls[0]['messages'][0]['content']
    assert ('punkt widzenia widza' if mode == 'impersonator' else 'Dodaj krótki, własny komentarz') in system


def test_sandbox_reads_original_when_the_persona_changes_an_amount(setup, monkeypatch):
    session, _, _ = setup
    inference(monkeypatch, text='Wysłałem 30 EUR.')
    result = prepare(session, 'Wysłałem 12 EUR.', language='pl', chat=reply_options(donation_mode='impersonator'))
    assert result['renderable'] and result['reply'] is None
    assert result['spoken_text'] == 'Wysłałem 12 EUR.'
    assert stage(result, 'reply')['status'] == 'unavailable'


def test_live_impersonator_attaches_speech_to_the_existing_donation(client, monkeypatch):
    persona = client.post('/api/chat/personas', json={'name': 'Mio', 'language': 'pl',
        'answers': {item['id']: 'Przyjazny i zwięzły.' for item in chat.QUESTIONS}}).json()
    settings = client.get('/api/chat/settings').json()
    settings.update(persona_id=persona['id'], language='pl', current_facts=True)
    assert client.put('/api/chat/settings', json=settings).is_success
    configure(client, 'impersonator')
    inference(monkeypatch, text='Dostałem całe 12 punktów.')
    item = tip(client, 'Dostałem 12 punktów.')
    assert not process(client)
    approve(client, item)
    assert process(client)
    row = source(client, item['id'])
    assert row['_chat_trigger']['status'] == 'complete' and row['_chat_trigger']['reply_id'] is None
    assert row['text'] == 'Dostałem 12 punktów.'
    assert row['spoken_text'] == 'Dostałem całe 12 punktów.'
    assert row['status'] == 'held'
    alerts = client.app.state.store.data['live_alerts']
    assert [alert['id'] for alert in alerts] == [item['id']]

"""Skip unused vocal inference and retain incomplete replies for human review."""
import asyncio
import json

from fastapi.testclient import TestClient
import pytest

from mymio_heart import chat, persona_news, reply_facts
from mymio_heart.app import create_app
from mymio_heart.native_controls import NONVERBAL_TAGS
from test_chat import answers


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(chat, '_ready', lambda store, entry: entry['id'] == 'qwen3-0.6b-q8')
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'test'))
    with TestClient(create_app(tmp_path)) as session:
        persona = session.post('/api/chat/personas', json={'name': 'Mio', 'language': 'en', 'answers': answers()}).json()
        settings = session.get('/api/chat/settings').json()
        settings.update(enabled=True, persona_id=persona['id'], language='en', model_selection='manual', model_id='qwen3-0.6b-q8',
                        reply_mode='fast')
        assert session.put('/api/chat/settings', json=settings).status_code == 200
        session.put('/api/live/queue/settings', json={'review_mode': 'off', 'paused': True})
        yield session


def infer_result(monkeypatch, text, finish_reason, *, verdict='allow'):
    calls = []
    async def infer(store, messages, mode, maximum, temperature, timeout):
        calls.append(mode)
        if mode == 'classify':
            return {'text': json.dumps({'decision': verdict, 'reason': 'Local reply review.'})}
        if mode == 'expression':
            return {'text': '{"segments":[[0,"happy","normal","normal"]]}'}
        return {'text': text, 'finish_reason': finish_reason, 'device': 'cpu'}
    monkeypatch.setattr(chat, '_infer', infer)
    return calls


@pytest.mark.parametrize('message', [
    '[q]How does this setting work, and when should I use it?',
    'Compare these two settings and give a practical example',
])
def test_full_questions_get_the_larger_budget_without_sentence_caps(client, monkeypatch, message):
    settings = client.get('/api/chat/settings').json()
    settings.update(reply_mode='quality', max_tokens=512, content_mode='open')
    assert client.put('/api/chat/settings', json=settings).status_code == 200
    captured = []
    answer = ('Use a lower frame rate for a slower game. It takes less bandwidth. '
              'Raise it when fast motion matters. For example, test both during a camera pan.')

    async def infer(store, messages, mode, maximum, temperature, timeout):
        captured.append((messages, mode, maximum, timeout))
        return {'text': answer, 'finish_reason': 'stop'}

    monkeypatch.setattr(chat, '_infer', infer)
    response = client.post('/api/chat/reply', json={'message': message, 'private_test': True})
    assert response.status_code == 200, response.text
    assert response.json()['text'] == answer
    assert len(captured) == 1
    prompts, mode, maximum, timeout = captured[0]
    assert (mode, maximum, timeout) == ('reply', 512, 90)
    assert 'cover every part of the question' in prompts[0]['content']
    assert 'without headings or Markdown' in prompts[0]['content'] and 'under 900 characters' in prompts[0]['content']
    assert 'at most three short sentences' not in prompts[0]['content']


def test_full_settings_keep_casual_replies_quick():
    settings = {'reply_mode': 'quality', 'max_tokens': 512}
    assert chat.reply_budget(settings, {'action': None, 'message': 'Hello everyone!'}) == 128
    assert chat.reply_budget(settings, {'action': {'id': 'roast'}, 'message': 'What build?'}) == 128
    assert chat.reply_budget({**settings, 'reply_mode': 'fast'}, {'action': {'id': 'question'}}) == 64
    assert chat.reply_budget({**settings, 'max_tokens': 80}, {'action': None, 'message': 'Hej allihopa!'}) == 80


def test_fuller_live_reply_preserves_words_and_paragraphs_without_markdown(client, monkeypatch):
    settings = client.get('/api/chat/settings').json()
    settings.update(reply_mode='quality', language='pl')
    assert client.put('/api/chat/settings', json=settings).status_code == 200
    infer_result(monkeypatch, '### Dobre makro ###\n\n1. **Ustal cel.** Przykład? Walcz tylko po zebraniu drużyny!\n'
                 '2) *Sprawdź wizję.* Zostaw sobie 1.5 sekundy.\n\n- __Oceń ryzyko.__\n'
                 '2026. Nie mogę potwierdzić aktualnego wyniku. A 2 * 3 to 6.', 'stop')
    response = client.post('/api/chat/reply', json={'message': '[q] Na czym polega dobre makro?', 'private_test': True})
    assert response.status_code == 200, response.text
    reply = response.json()
    assert reply['text'] == ('Dobre makro\n\nUstal cel. Przykład? Walcz tylko po zebraniu drużyny!\n'
                            'Sprawdź wizję. Zostaw sobie 1.5 sekundy.\n\nOceń ryzyko.\n'
                            '2026. Nie mogę potwierdzić aktualnego wyniku. A 2 * 3 to 6.')
    assert reply['finish_reason'] == 'stop' and 'completion_warning' not in reply


def test_live_review_and_queue_get_only_the_spoken_persona_reply(client, monkeypatch):
    reviewed = []
    words = 'I would try the smaller change first.'
    expected = '[laughter] ' + words

    async def infer(store, messages, mode, *args):
        assert mode == 'reply'
        assert 'Use first person for your own opinions' in messages[0]['content']
        return {'text': 'If Mio were asked, she would say:\n“*chuckles* ' + words + '”', 'finish_reason': 'stop'}

    async def classify(store, fields, kind):
        reviewed.append((fields['message'], kind))
        return {'decision': 'allow', 'available': True, 'reason': 'Allowed fixture.'}

    monkeypatch.setattr(chat, '_infer', infer)
    monkeypatch.setattr(chat, 'classify_live_text', classify)
    response = client.post('/api/chat/reply', json={'message': '[q] Which change should I try?', 'speak': True})
    assert response.is_success, response.text
    result = response.json()
    assert result['text'] == result['queue_item']['text'] == expected
    assert reviewed == [(expected, 'reply')]


def test_enabled_stream_context_uses_only_the_connected_obs_scene(client, monkeypatch):
    client.app.state.store.data['stream_context_settings'] = {'enabled': True}
    obs = client.app.state.obs
    obs.scene = 'Boss fight'
    captured = []

    async def infer(store, messages, mode, *args):
        if mode == 'reply':
            captured.append(messages[-1]['content'])
            return {'text': 'We are playing the current segment.'}
        return {'text': '{"decision":"allow","reason":"Stream context."}'}

    monkeypatch.setattr(chat, '_infer', infer)
    for status in ('disconnected', 'connected'):
        obs.status = status
        response = client.post('/api/chat/reply', json={'message': 'What are we doing?', 'private_test': True})
        assert response.status_code == 200, response.text
    assert 'Boss fight' not in captured[0]
    assert '"scene": "Boss fight"' in captured[1]


def test_persona_reply_retries_with_same_viewer_question_when_optional_context_will_not_fit(client, monkeypatch):
    client.app.state.store.data['stream_context_settings'] = {'enabled': True}
    client.app.state.obs.status = 'connected'
    client.app.state.obs.scene = 'Boss fight'
    captured = []

    async def infer(store, messages, mode, *args):
        if mode == 'classify':
            return {'text': '{"decision":"allow","reason":"Safe to play."}'}
        captured.append(messages)
        if 'Quoted stream background' in messages[-1]['content']:
            raise chat.ChatContextError('This context is too large.')
        return {'text': 'Try to keep your build flexible.', 'finish_reason': 'stop'}

    monkeypatch.setattr(chat, '_infer', infer)
    question = 'How should I choose a build?'
    response = client.post('/api/chat/reply', json={'message': '[q] ' + question, 'private_test': True})
    assert response.is_success, response.text
    assert len(captured) == 2 and captured[1][-1]['content'] == question
    assert 'style_preferences' in captured[1][0]['content']
    assert response.json()['context_used'] == {'stream': False, 'recent_messages': 0, 'viewer_memory': False, 'viewer_label': None}


def test_chat_destination_limits_apply_before_any_automatic_approval(client, monkeypatch):
    settings = client.get('/api/chat/settings').json()
    settings.update(reply_mode='quality', content_mode='standard')
    assert client.put('/api/chat/settings', json=settings).is_success
    answer = 'Check the timer before committing.'
    captured = []

    async def infer(store, messages, mode, *args):
        captured.append((mode, messages[0]['content']))
        return {'text': answer + ' Then remember to ' + 'wait for vision ' * 15 + 'before entering.', 'finish_reason': 'stop'}

    monkeypatch.setattr(chat, '_infer', infer)
    generate = client.app.state.chatbot_live._generate
    result = client.portal.call(lambda: generate('How should I play this?', character_limit=120))
    assert result['text'] == answer and result['moderation']['decision'] == 'hold'
    assert 'character limit' in result['completion_warning']
    assert len(captured) == 1 and '120 characters including spaces' in captured[0][1]


def test_single_topical_google_result_uses_plain_prose_and_enters_the_live_queue(client, monkeypatch):
    settings = client.get('/api/chat/settings').json()
    settings.update(current_facts=True, content_mode='standard')
    assert client.put('/api/chat/settings', json=settings).status_code == 200
    calls, prompts = [], []
    timestamp = '2026-11-26T12:00:00+00:00'
    source = {'title': 'Windows 11 adds new Wi-Fi troubleshooting options',
              'url': 'https://news.google.com/rss/articles/example-result',
              'publisher': 'Example News', 'published_at': timestamp, 'provider': 'google_news'}
    internal = 'Provider-only trace data'
    opinion = 'New tools for diagnosing wireless problems are welcome if they save me time during a stream.'

    async def lookup(store, text, language, *, enabled, private):
        assert not private
        calls.append((text, language, enabled))
        return {'status': 'matched', 'requested': True, 'date': '2026-11-26', 'checked_at': timestamp,
                'sources': [{**source, 'internal': internal}]}

    async def infer(store, messages, mode, *args):
        prompts.append((mode, messages))
        if mode == 'classify':
            return {'text': '{"decision":"allow","reason":"Safe to play."}'}
        if mode == 'reply' and '<public_reference_data>' in messages[-1]['content']:
            return {'text': opinion, 'finish_reason': 'stop',
                    'usage': {'completion_tokens': 22}}
        return {'text': 'This answer reflects the source.'}

    monkeypatch.setattr(reply_facts, 'lookup', lookup)
    monkeypatch.setattr(chat, '_infer', infer)
    message = 'What is the latest Windows 11 update?'
    response = client.post('/api/chat/reply', json={'message': '[q] ' + message, 'speak': True})
    assert response.status_code == 200, response.text
    reply = response.json()
    playful = client.post('/api/chat/reply', json={'message': '[r] ' + message, 'private_test': True}).json()
    assert calls == [(message, 'en', True)]
    assert [mode for mode, _ in prompts] == ['reply', 'classify', 'reply', 'classify']
    fact_messages = prompts[0][1]
    assert [entry['role'] for entry in fact_messages] == ['system', 'user']
    assert 'A warm, playful answer.' in fact_messages[0]['content']
    assert 'Return only your own spoken reply.' in fact_messages[0]['content']
    assert ', '.join(NONVERBAL_TAGS) in fact_messages[0]['content']
    assert 'Leave out stage directions' in fact_messages[0]['content'].rsplit('</style_preferences>', 1)[-1]
    assert '<public_reference_data>' in fact_messages[1]['content']
    assert source['title'] in fact_messages[1]['content'] and source['url'] not in fact_messages[1]['content']
    assert internal not in json.dumps(fact_messages)
    assert opinion in prompts[1][1][-1]['content'] and source['title'] not in prompts[1][1][-1]['content']
    assert '<public_reference_data>' not in json.dumps(prompts[2][1]) and 'current_facts' not in playful
    assert 'reply_origin' not in reply and reply['model_id'] == settings['model_id']
    assert reply['text'] == opinion and source['url'] not in reply['text']
    assert reply['timings']['inference_seconds'] > 0.0 and reply['usage']['completion_tokens'] == 22
    assert reply['moderation']['decision'] == 'allow' and reply['queue_item']['status'] == 'queued'
    assert reply['current_facts'] == {'status': 'matched', 'checked_at': timestamp, 'sources': [source],
                                      'answer_method': 'persona_grounded', 'sources_used': [0],
                                      'analysis_model_id': settings['model_id']}
    history = client.get('/api/chat/history').json()
    assert history[1]['current_facts'] == reply['current_facts']
    assert message not in json.dumps(history) and internal not in json.dumps(history)


def test_single_off_topic_result_still_requires_explicit_source_selection(client, monkeypatch):
    settings = client.get('/api/chat/settings').json()
    settings.update(current_facts=True, content_mode='open')
    assert client.put('/api/chat/settings', json=settings).status_code == 200
    title = 'Nintendo announces new controller'
    joke = 'If the update is shy, I can put on elevator music while it makes up its mind.'
    calls = []

    async def lookup(store, text, language, *, enabled, private):
        return {'status': 'matched', 'requested': True, 'checked_at': '2026-11-26T12:00:00Z',
                'provider': 'bing_news', 'sources': [{
                    'title': title, 'url': 'https://publisher.com/controller', 'publisher': 'Example News',
                    'provider': 'bing_news', 'published_at': '2026-11-26T11:00:00Z',
                }]}

    async def infer(store, messages, mode, maximum, temperature, timeout):
        calls.append(mode)
        if mode == 'persona-facts':
            assert title in messages[-1]['content']
            return {'text': '[]\n' + joke, 'finish_reason': 'stop'}
        assert '<public_reference_data>' not in messages[-1]['content']
        return {'text': joke, 'finish_reason': 'stop'}

    monkeypatch.setattr(reply_facts, 'lookup', lookup)
    monkeypatch.setattr(chat, '_infer', infer)
    response = client.post('/api/chat/reply', json={
        'message': 'What is the latest Windows 11 update?', 'private_test': True,
    })
    assert response.status_code == 200, response.text
    reply = response.json()
    assert calls == ['persona-facts', 'reply'] and reply['text'] == joke
    assert reply['current_facts']['answer_method'] == 'persona_reaction'
    assert reply['current_facts']['sources_used'] == []


def test_turning_current_news_off_still_allows_a_local_character_reaction(client, monkeypatch):
    prompts = []
    joke = 'If the scoreboard takes any longer, I am giving its loading spinner player of the match.'

    async def lookup(store, text, language, *, enabled, private):
        assert enabled is False and private is True
        return {'status': 'off', 'requested': True, 'date': '2026-11-26', 'checked_at': None, 'sources': []}

    async def infer(store, messages, mode, *args):
        if mode == 'reply':
            prompts.append(messages)
            return {'text': joke, 'finish_reason': 'stop'}
        return {'text': '{"decision":"allow","reason":"Safe to play."}'}

    monkeypatch.setattr(reply_facts, 'lookup', lookup)
    monkeypatch.setattr(chat, '_infer', infer)
    response = client.post('/api/chat/reply', json={'message': 'What is the latest result?', 'private_test': True})
    assert response.status_code == 200, response.text
    reply = response.json()
    assert reply['text'] == joke and 'reply_origin' not in reply
    facts = reply['current_facts']
    assert facts['status'] == 'off' and facts['checked_at'] is None and facts['sources'] == facts['sources_used'] == []
    assert facts['answer_method'] == 'persona_reaction'
    assert len(prompts) == 1
    assert 'make a joke specific to the topic' in prompts[0][0]['content']
    assert '<public_reference_data>' not in prompts[0][1]['content']


@pytest.mark.parametrize(('mode', 'expected_tokens'), [('fast', 64), ('quality', 192)])
def test_live_source_free_reply_obeys_fast_and_fuller_modes(client, monkeypatch, mode, expected_tokens):
    settings = client.get('/api/chat/settings').json()
    settings.update(reply_mode=mode, content_mode='open', current_facts=True, max_tokens=512)
    assert client.put('/api/chat/settings', json=settings).is_success
    sentences = ['If the tournament runs on debate, the chat has already won.', 'I care more about a clean match.']

    async def lookup(store, text, language, *, enabled, private):
        assert enabled and not private
        return {'requested': True, 'status': 'no_sources', 'checked_at': None, 'sources': []}

    async def infer(store, messages, inference_mode, maximum, *_):
        assert inference_mode == 'reply' and maximum == expected_tokens
        assert ('Develop the reaction in a few sentences' in messages[0]['content']) == (mode == 'quality')
        return {'text': ' '.join(sentences), 'finish_reason': 'stop'}

    monkeypatch.setattr(reply_facts, 'lookup', lookup)
    monkeypatch.setattr(chat, '_infer', infer)
    response = client.post('/api/chat/reply', json={'message': '[q] What is the latest tournament news?'})
    assert response.is_success, response.text
    assert response.json()['text'] == ' '.join(sentences[:1] if mode == 'fast' else sentences)


@pytest.mark.parametrize(('unverified', 'supported'), [
    ('They won the final 3-0.', False),
    ('They won the final in 2027.', False),
    ('They won the final 2:1.', True),
])
def test_live_checks_score_and_year_against_the_sources_the_reply_chose(client, monkeypatch, unverified, supported):
    settings = client.get('/api/chat/settings').json()
    settings.update(content_mode='open', current_facts=True)
    assert client.put('/api/chat/settings', json=settings).is_success
    calls = []
    reaction = 'My money is on the crowd celebrating either way.'
    reports = [
        {'title': 'The Worlds final is over', 'excerpt': 'Reef won the Worlds final by a 2–1 margin.',
         'provider': 'bing_news', 'publisher': 'Sports report', 'published_at': '2026-11-26'},
        {'title': 'Projections for 2027', 'excerpt': 'A writer predicts a 3–0 result in the next edition.',
         'provider': 'bing_news', 'publisher': 'Sports opinion', 'published_at': '2026-11-26'},
    ]

    async def lookup(*_args, **_kwargs):
        return {'requested': True, 'status': 'matched', 'checked_at': None, 'sources': reports}

    async def infer(store, messages, mode, *_):
        calls.append(mode)
        if mode == 'persona-facts':
            return {'text': '[1]\n' + unverified, 'finish_reason': 'stop'}
        assert '<public_reference_data>' not in messages[-1]['content']
        return {'text': reaction, 'finish_reason': 'stop'}

    monkeypatch.setattr(reply_facts, 'lookup', lookup)
    monkeypatch.setattr(chat, '_infer', infer)
    response = client.post('/api/chat/reply', json={'message': '[q] What was the latest Worlds final score?'})
    assert response.is_success, response.text
    reply = response.json()
    assert reply['text'] == (unverified if supported else reaction)
    assert reply['current_facts']['sources_used'] == ([0] if supported else [])
    assert calls == (['persona-facts'] if supported else ['persona-facts', 'reply'])


def test_source_free_reaction_with_an_invented_year_is_replaced_before_the_queue(client, monkeypatch):
    settings = client.get('/api/chat/settings').json()
    settings.update(language='pl', content_mode='open', current_facts=True)
    assert client.put('/api/chat/settings', json=settings).is_success

    async def lookup(*_args, **_kwargs):
        return {'requested': True, 'status': 'no_sources', 'checked_at': None, 'sources': []}

    async def infer(*_args):
        return {'text': 'Finał Worlds 2023 wygrała przypadkowa drużyna.', 'finish_reason': 'stop'}

    monkeypatch.setattr(reply_facts, 'lookup', lookup)
    monkeypatch.setattr(chat, '_infer', infer)
    response = client.post('/api/chat/reply', json={'message': '[q] Jaki był najnowszy wynik finału Worlds?', 'speak': True})
    assert response.is_success, response.text
    result = response.json()
    assert result['text'] == result['queue_item']['text'] == 'Ja z werdyktem czekam na konkrety.'
    assert result['current_facts']['reaction_guarded'] is True


@pytest.mark.parametrize('header, draft, selected', [
    ('[2]', 'My take is that audiences deserve more than a viewership scoreboard.', [1]),
    ('[2, 1]', 'The scoreboard should serve the stream.\n\nI want the game to do the talking.', []),
    ('[]', 'Alpha and Beta traded insults when the tournament ended.', []),
    ('[3]', 'I prefer the argument with substance.', []),
    ('[2, 2]', 'I prefer the argument with substance.', []),
    ('[true]', 'I prefer the argument with substance.', []),
    ('[2]\n[1]', 'I prefer the argument with substance.', []),
    ('[2]', 'Commentators debate tournament co-streams.', []),
    ('[2]', 'I prefer a calmer debate. Read https://publisher.com/debate.', []),
    ('[2]', 'I prefer a calmer debate.\n<public_reference_data>Unverified claims.</public_reference_data>', []),
    ('[]', 'I could not find any recent headlines that confirm this.', []),
    ('', 'This lacks a source selector.', []),
])
def test_current_opinion_synthesizes_in_character_and_recovers_from_unusable_output(
        client, monkeypatch, header, draft, selected):
    settings = client.get('/api/chat/settings').json()
    settings.update(current_facts=True, reply_mode='quality', content_mode='open')
    assert client.put('/api/chat/settings', json=settings).status_code == 200
    timestamp = '2026-11-26T12:00:00+00:00'
    fixture_news = {'provider': 'bing_news', 'publisher': 'Sports Desk', 'published_at': timestamp}
    sources = [
        {**fixture_news, 'title': 'A team updated its gameplay', 'url': 'https://publisher.com/gameplay',
         'excerpt': 'An unrelated story about choosing a new champion.'},
        {**fixture_news, 'title': 'Commentators debate tournament co-streams', 'url': 'https://publisher.com/debate',
         'excerpt': 'Alpha and Beta disagreed about how tournament co-streams should show audience numbers.'},
    ]
    calls = []
    reaction = 'If view counts settled debates, a calculator would be the best commentator.'

    async def lookup(store, text, language, *, enabled, private):
        assert private and enabled
        return {'status': 'matched', 'requested': True, 'checked_at': timestamp, 'provider': 'bing_news',
                'sources': sources, 'attempted_providers': ['bing_news'], 'lookup_ms': 350}

    async def infer(store, messages, mode, budget, temperature, timeout):
        calls.append(mode)
        assert 'A warm, playful answer.' in messages[0]['content']
        assert ', '.join(NONVERBAL_TAGS) in messages[0]['content']
        assert 'Leave out stage directions' in messages[0]['content'].rsplit('</style_preferences>', 1)[-1]
        if mode == 'reply':
            prompt = messages[1]['content']
            assert 'esports drama and chat reactions' in prompt
            assert all(detail not in prompt for detail in ('<public_reference_data>', 'Alpha', 'Beta', 'traded insults'))
            return {'text': reaction, 'finish_reason': 'stop'}
        assert mode == 'persona-facts'
        _, _, source_data = messages[1]['content'].partition('<public_reference_data>')
        source_data, closing, viewer = source_data.partition('</public_reference_data>')
        assert closing and 'controversy between Alpha and Beta' in viewer
        assert 'https://' not in source_data
        evidence = json.loads(source_data)['reports']
        assert [(row['id'], row['title']) for row in evidence] == [(2, sources[1]['title'])]
        assert 'take a clear position' in messages[0]['content']
        output = header + '\n' + draft if header else draft
        return {'text': output, 'finish_reason': 'stop'}

    monkeypatch.setattr(reply_facts, 'lookup', lookup)
    monkeypatch.setattr(chat, '_infer', infer)
    response = client.post('/api/chat/reply', json={
        'message': '[q] What do you think of the esports controversy between Alpha and Beta?',
        'private_test': True,
    })
    assert response.status_code == 200, response.text
    reply = response.json()
    facts = reply['current_facts']
    assert calls == (['persona-facts'] if selected else ['persona-facts', 'reply'])
    assert 'reply_origin' not in reply
    assert facts['answer_method'] == ('persona_grounded' if selected else 'persona_reaction')
    assert reply['text'] == (draft if selected else reaction)
    assert all(row['title'] not in reply['text'] and row['excerpt'] not in reply['text'] for row in sources)
    assert facts['sources_used'] == selected
    assert facts['status'] == 'matched' and facts['attempted_providers'] == ['bing_news']


def test_dispute_evidence_matches_both_polish_names_and_preserves_source_positions():
    reports = [
        {'id': 1, 'title': 'Nervarien komentuje finał', 'excerpt': ''},
        {'id': 3, 'title': 'Rozmowa o sporze', 'excerpt': 'Nervarien i Bunkier odnieśli się do dyskusji.'},
    ]
    question = 'Co sądzisz o dramie esportowej pomiędzy Nervarienem i Bunkrem?'
    remaining = persona_news._dispute_reports(reports, question, 'pl')
    assert remaining == reports[1:]
    result = {'text': '[3]\nOceniam argumenty po treści, nie po liczbie reakcji.'}
    assert persona_news._with_sources(result, remaining)[1] == [2]
    assert persona_news._with_sources({**result, 'text': result['text'].replace('[3]', '[1]')}, remaining) is None


def test_current_reply_accepts_three_distinct_source_ids():
    reports = [{'id': index, 'title': f'Story {index}', 'excerpt': ''} for index in (1, 2, 3)]
    result = {'text': '[3, 1, 2]\nIt depends on which version you use.'}
    assert persona_news._with_sources(result, reports)[1] == [2, 0, 1]


def test_fact_reply_drops_a_short_dangling_phrase_at_its_token_limit():
    complete = 'Dla mnie pytania od widzów są dobrą zmianą.'
    assert persona_news._finished(complete + ' W końcu,', {'finish_reason': 'length'}) == complete
    for tag in NONVERBAL_TAGS:
        for emphasis in ('', '*', '**'):
            spoken = f'{complete} {emphasis}{tag}{emphasis}'
            assert persona_news._finished(spoken, {'finish_reason': 'length'}) == spoken
    longer = complete + ' ' + ('niedokończona myśl ' * 5).strip()
    assert persona_news._finished(longer, {'finish_reason': 'length'}) == longer


def test_long_full_replies_are_shortened_at_a_sentence_and_held(client, monkeypatch):
    settings = client.get('/api/chat/settings').json()
    settings.update(reply_mode='quality', max_tokens=512, content_mode='open')
    client.put('/api/chat/settings', json=settings)
    first_sentence = 'Start with these essentials: ' + ', '.join(f'point {offset}' for offset in range(60)) + '.'
    calls = infer_result(monkeypatch, first_sentence + ' ' + ('additional context ' * 80), 'stop')
    response = client.post('/api/chat/reply', json={'message': 'Explain what I should do next', 'speak': True})
    assert response.status_code == 200, response.text
    reply = response.json()
    assert reply['text'] == first_sentence and reply['finish_reason'] == 'length'
    assert 'shortened' in reply['completion_warning'] and reply['queue_item']['status'] == 'held'
    assert calls == ['reply']


@pytest.mark.parametrize('content_mode', ['standard', 'open'])
def test_incomplete_native_reply_stays_private_or_held_without_extra_model_calls(client, monkeypatch, content_mode):
    settings = client.get('/api/chat/settings').json()
    settings['content_mode'] = content_mode
    client.put('/api/chat/settings', json=settings)
    calls = infer_result(monkeypatch, 'I really appreciate the way you', 'length')
    result = client.post('/api/chat/reply', json={'message': 'Thank the viewer', 'speak': True}).json()
    assert result['finish_reason'] == 'length' and result['completion_warning']
    assert result['moderation']['decision'] == 'hold'
    assert result['queue_item']['status'] == 'held'
    assert result['delivery_plan']['available'] is False
    assert calls == ['reply']
    history = client.get('/api/chat/history').json()[0]
    assert history['text'] == result['text'] and history['completion_warning'] == result['completion_warning']


def test_completed_first_sentence_can_be_used_after_fast_output_hits_limit(client, monkeypatch):
    calls = infer_result(monkeypatch, 'Thanks for joining! Another unfinished idea', 'length')
    result = client.post('/api/chat/reply', json={'message': 'Thank the viewer', 'speak': True}).json()
    assert result['text'] == 'Thanks for joining!'
    assert result['finish_reason'] == 'length' and not result.get('completion_warning')
    assert result['moderation']['decision'] == 'allow'
    assert result['queue_item']['status'] == 'queued'
    # There is no selected voice: styles are deferred rather than loading AI
    # for a visual-only queue entry.
    assert calls == ['reply', 'classify']


@pytest.mark.parametrize('first', [
    'Gram np. w szachy z widzami.',
    'Ich spiele z.B. Schach.',
    '«Merci !»',
])
def test_fast_reply_preserves_spoken_abbreviations_and_closing_quotes(client, monkeypatch, first):
    infer_result(monkeypatch, first + ' Another thought.', 'stop')
    result = client.post('/api/chat/reply', json={'message': 'What do you play?', 'private_test': True}).json()
    assert result['text'] == first
    assert client.app.state.store.data['live_alerts'] == []


@pytest.mark.parametrize(('review_mode', 'verdict', 'initial_status'), [
    ('manual', 'allow', 'held'),
    ('off', 'hold', 'held'),
    ('llm', 'allow', 'queued'),
])
def test_completed_reply_gets_full_delivery_analysis_in_the_approved_queue(client, monkeypatch,
                                                                          review_mode, verdict, initial_status):
    client.app.state.store.add('profiles', {'id': 'voice-test', 'reference_id': 'reference', 'checkpoint_id': 'fixture', 'speed': 1})
    assert client.put('/api/live/queue/settings', json={'review_mode': review_mode, 'paused': True}).is_success
    calls = infer_result(monkeypatch, 'Thanks for joining!', 'stop', verdict=verdict)
    queue = client.app.state.live_queue
    spoken = []

    async def speak(payload):
        spoken.append(payload)
        return {'audio_url': '/api/audio/fixture.wav', 'duration': .1, 'sample_rate': 24000, 'words': []}

    async def immediate(seconds):
        await asyncio.sleep(0)

    queue.speak, queue.sleep = speak, immediate
    response = client.post('/api/chat/reply', json={'message': 'Thank the viewer', 'speak': True, 'profile_id': 'voice-test'})
    assert response.is_success, response.text
    result = response.json()
    assert result['delivery_plan']['source'] == 'punctuation'
    assert result['queue_item']['status'] == initial_status and not spoken
    assert calls == ['reply', 'classify']

    identifier = result['queue_item']['id']
    if initial_status == 'held':
        assert client.post(f'/api/live/queue/{identifier}/approve').is_success
    assert client.put('/api/live/queue/settings', json={'review_mode': review_mode, 'paused': False, 'cooldown_seconds': 0}).is_success

    async def delivered():
        async with asyncio.timeout(5):
            while queue.find(identifier)['status'] != 'delivered':
                await asyncio.sleep(.005)
        return queue.find(identifier)

    assert client.portal.call(delivered)['_speech_plan']['source'] == 'llm'
    assert len(spoken) == 1 and spoken[0].text == result['text']
    assert calls == ['reply', 'classify', 'expression']


def test_private_incomplete_reply_keeps_warning_without_creating_live_alert(client, monkeypatch):
    calls = infer_result(monkeypatch, 'An unfinished response that', 'length')
    result = client.post('/api/chat/reply', json={'message': 'Explain your thoughts', 'speak': False}).json()
    assert result['completion_warning'] and 'queue_item' not in result
    assert calls == ['reply']
    assert client.app.state.store.data['live_alerts'] == []

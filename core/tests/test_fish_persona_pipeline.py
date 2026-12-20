from fastapi.testclient import TestClient

from mymio_heart import chat, persona_news
from mymio_heart.app import create_app
from mymio_heart.fish_assets import CHECKPOINT_ID
from mymio_heart.persona_prompts import spoken_format
from test_chat_runtime import available_chat_model
from test_fish_speech_routing import fish


def test_fish_speech_output_keeps_a_canonical_reaction_and_removes_generated_directives():
    text = '[whispering, very quietly] <|speaker:0|>Oto <emphasis>[Rift Rivals]</emphasis>. [laughing] [B EY1 S] Dziękuję!'
    assert chat.spoken_reply(text, False, language='pl', checkpoint_id=CHECKPOINT_ID) == (
        'Oto [Rift Rivals]. [laughter] Dziękuję!')
    chat_only = spoken_format('pl', for_speech=False, checkpoint_id=CHECKPOINT_ID)
    assert 'Fish Audio' not in chat_only and '[laughter]' not in chat_only
    mute = spoken_format('pl', include_sound_tags=True, reaction_sounds=False, checkpoint_id=CHECKPOINT_ID)
    assert 'Fish Audio Drama 3' in mute and '[laughter]' not in mute


def test_source_grounded_format_reapplies_fish_dialogue_constraints():
    messages = [{'role': 'system', 'content': 'Reply as a friendly companion.'},
                {'role': 'user', 'content': 'How did the match go?'}]
    fish_prompt = persona_news._prompt(messages, messages[1]['content'], 'en', checkpoint_id=CHECKPOINT_ID)
    assert 'Fish Audio Drama 3' in fish_prompt[0]['content']
    assert 'Omit bracketed acting directions' in fish_prompt[0]['content']
    assert '[laughter]' in fish_prompt[0]['content']
    omni_prompt = persona_news._prompt(messages, messages[1]['content'], 'en', checkpoint_id='omnivoice')
    assert 'Fish Audio Drama 3' not in omni_prompt[0]['content'] and '[laughter]' in omni_prompt[0]['content']
    partial = 'This is a complete sentence that ends here. [laughs]'
    assert persona_news._finished(partial, {'finish_reason': 'length'}, fish=True) == partial


def test_routed_fish_voice_shapes_live_and_greenroom_persona_prompts(fish, monkeypatch):
    engine, checkpoint, reference, calls, _, _ = fish
    store = engine.store
    store.add('profiles', {'id': 'fish-voice', 'name': 'Fish voice', 'checkpoint_id': checkpoint['id'],
                           'reference_id': reference['id'], 'generation': {'language_id': 'pl'}})
    available_chat_model(monkeypatch)
    prompts = []

    async def infer(_store, messages, mode, *_args):
        assert mode == 'reply'
        prompts.append(messages[0]['content'])
        return {'text': '[speaks softly] <|speaker:0|>[laughing] Gramy dalej!', 'finish_reason': 'stop'}

    async def classify(*args, **kwargs):
        return {'decision': 'allow', 'available': True, 'reason': 'Clear.'}

    monkeypatch.setattr(chat, '_infer', infer)
    monkeypatch.setattr(chat, 'classify_live_text', classify)
    with TestClient(create_app(store.root)) as client:
        client.app.state.engine = engine
        assert client.put('/api/live/queue/settings', json={'paused': True, 'review_mode': 'off'}).is_success
        assert client.put('/api/live/settings', json={'rules': [{'min_amount': 0, 'profile_id': 'fish-voice'}]}).is_success
        persona = client.post('/api/chat/personas', json={'name': 'Mio', 'language': 'pl',
                             'answers': {question['id']: 'Mówię życzliwie i konkretnie.' for question in chat.QUESTIONS}})
        assert persona.is_success, persona.text
        settings = client.get('/api/chat/settings').json()
        assert client.put('/api/chat/settings', json={**settings, 'enabled': True, 'language': 'pl',
                          'persona_id': persona.json()['id']}).is_success
        reply = client.post('/api/chat/reply', json={'message': 'Co robimy?', 'speak': True})
        assert reply.is_success, reply.text
        live = reply.json()
        assert live['text'] == '[laughter] Gramy dalej!'
        assert live['delivery_plan']['engine'] == CHECKPOINT_ID
        assert live['queue_item']['profile_id'] == 'fish-voice'

        private = client.post('/api/sandbox/prepare', json={'kind': 'question', 'text': 'Co robimy?', 'profile_id': 'fish-voice',
            'language': 'pl', 'chat': {'enabled': True, 'extra_prompt': 'Użyj prostych słów.'}, 'review': {'mode': 'off'},
            'speech': {'mode': 'natural'}})
        assert private.is_success, private.text
        prepared = private.json()
        assert prepared['spoken_text'] == '[laughter] Gramy dalej!'
        assert prepared['delivery_plan']['checkpoint_id'] == CHECKPOINT_ID
        assert 'Fish Audio Drama 3' in prompts[0] and 'Fish Audio Drama 3' in prompts[1].split('Użyj prostych słów.', 1)[1]
        assert all('[laughter]' in prompt and '<|speaker:0|>' not in prompt for prompt in prompts)

        message = 'Hej! [laughs] Dobrze. [sighs]'
        donation = client.post('/api/sandbox/prepare', json={'kind': 'donation', 'text': message, 'profile_id': 'fish-voice',
            'analysis': {'enabled': True, 'symbol_mode': 'skip'}, 'review': {'mode': 'off'}, 'speech': {'mode': 'natural'}})
        assert donation.is_success, donation.text
        assert donation.json()['repaired_text'] == message
        assert donation.json()['spoken_text'] == 'Hej! [laughter] Dobrze. [sigh]'
        assert not calls

import asyncio
import threading
import wave

from fastapi.testclient import TestClient
import pytest

from mymio_heart import expressive_speech, fish_assets, fish_backend, live_voice_readiness
from mymio_heart.app import create_app
from mymio_heart.engine import EngineUnavailable, SpeechCancelled, SpeechEngine, write_pcm
from mymio_heart.live_queue import LiveQueue, _prepare_speech
from mymio_heart.persona_auditions import voice_signature
from mymio_heart.processing_presets import alert_store, capture_alert
from mymio_heart.storage import Store


@pytest.fixture
def fish(tmp_path, monkeypatch):
    store = Store(tmp_path)
    checkpoint = {'id': fish_assets.CHECKPOINT_ID, 'name': 'Fish Audio Drama 3', 'revision': 'test'}
    # Registration is independent of the runtime for this test. No real
    # weights, installer or speech workers are started.
    original_find = store.find
    monkeypatch.setattr(store, 'find', lambda collection, identifier:
        checkpoint if (collection, identifier) == ('checkpoints', checkpoint['id']) else
        original_find(collection, identifier))
    path = store.file('references', 'recording', 'wav')
    write_pcm(path, b'\x00\x10\x00\xf0' * 6800, 44100)
    reference = store.add('references', {'id': 'recording', 'path': str(path), 'transcript': 'Cześć, przykład głosu.'})
    status = {'available': True, 'weights_ready': True, 'message': 'Fish Audio Drama 3 is ready.', 'backend': 'vulkan'}
    monkeypatch.setattr(fish_assets, 'status', lambda store: status)
    monkeypatch.setattr('mymio_heart.vulkan_backend.available_host_bytes', lambda: 8 * 1024**3)
    monkeypatch.setattr(fish_assets, 'ready_assets', lambda store: {})
    monkeypatch.setattr(fish_backend, 'fingerprint', lambda assets: ('test-fish',))
    engine = SpeechEngine(store)
    calls, lifecycle = [], []
    monkeypatch.setattr(engine, '_load', lambda *args, **kwargs: pytest.fail('Fish was routed through OmniVoice.'))
    monkeypatch.setattr('mymio_heart.engine.runtime_capabilities', lambda *_: pytest.fail('Fish should not require PyTorch.'))

    class Worker:
        device = 'vulkan:0'
        sampling_rate = 44100

        def __init__(self, store, selected):
            assert selected is checkpoint
            self.running = False

        def start(self, cancelled):
            lifecycle.append('start')
            self.running = True

        def worker_status(self):
            return {'running': self.running, 'loaded': bool(calls)}

        def close(self):
            lifecycle.append('close')
            self.running = False

        def generate(self, ref, text, speed, controls, *, cancelled):
            assert engine.lock.locked()
            calls.append((ref['id'], text, speed, controls))
            if text == 'Cancel while rendering.':
                cancelled.set()
                raise fish_backend.FishCancelled('Stopped Fish speech.')
            return [0.12, -0.12] * 6800, self.sampling_rate

    monkeypatch.setattr(fish_backend, 'FishModel', Worker)
    engine.apply_memory_policy({'speech_mode': 'hot', 'idle_minutes': 5})
    yield engine, checkpoint, reference, calls, lifecycle, status
    engine.close()


def test_fish_reuses_owned_worker_and_keeps_omnivoice_options_private(fish):
    engine, checkpoint, reference, calls, lifecycle, _ = fish
    result = engine.synthesize_segments(
        [{'text': 'Dzięki! ', 'reference_id': reference['id'], 'emotion': 'happy', 'speech_type': 'normal'},
         {'text': 'Do zobaczenia.', 'reference_id': reference['id'], 'speed': .95}],
        checkpoint['id'], generation={'seed': 54, 'language_id': 'pl', 'num_step': 15}, align_words=False)
    assert calls == [
        ('recording', 'Dzięki! ', 1, {'seed': 54, 'language_id': 'pl', 'emotion': 'happy', 'speech_type': 'normal'}),
        ('recording', 'Do zobaczenia.', .95, {'seed': 55, 'language_id': 'pl', 'emotion': 'neutral', 'speech_type': 'normal'}),
    ]
    assert result['backend_used'] == 'fish_drama3_vulkan'
    assert result['sample_rate'] == 44100
    assert {span['backend_used'] for span in result['backend_spans']} == {'fish_drama3_vulkan'}
    with wave.open(str(engine.store.file('audio', result['id'], 'wav')), 'rb') as audio:
        assert audio.getframerate() == 44100 and audio.getnchannels() == 1
    packets = list(engine.stream_synthesize('Hej!', reference['id'], checkpoint['id'], align_words=False))
    assert packets[0]['sample_rate'] == 44100 and packets[-1]['type'] == 'audio_end'
    assert lifecycle == ['start']
    assert engine.release_model_memory()
    assert lifecycle == ['start', 'close']


def test_fish_unavailable_diagnostic_and_cancel_leave_no_published_audio(fish):
    engine, checkpoint, reference, calls, _, status = fish
    status.update(available=False, weights_ready=False, message='Install Fish Audio Drama 3.')
    with pytest.raises(EngineUnavailable, match='Install Fish Audio Drama 3'):
        engine.synthesize('Hej!', reference['id'], checkpoint['id'], align_words=False)
    assert not calls
    status.update(available=True, weights_ready=True)
    with pytest.raises(ValueError, match='fixed duration'):
        engine.synthesize('Hej!', reference['id'], checkpoint['id'], generation={'duration': 1.1}, align_words=False)
    assert not calls
    with pytest.raises(SpeechCancelled, match='Stopped Fish speech'):
        engine.synthesize('Cancel while rendering.', reference['id'], checkpoint['id'],
                          cancelled=threading.Event(), align_words=False)
    assert not list((engine.store.root / 'audio').iterdir())


def test_fish_readiness_checks_selected_model_and_reference(fish):
    engine, checkpoint, reference, _, _, status = fish
    profile = engine.store.add('profiles', {'id': 'voice', 'name': 'Fish voice', 'checkpoint_id': checkpoint['id'],
        'reference_id': reference['id'], 'samples': []})
    plan = {'checkpoint_id': checkpoint['id'], 'source': 'off', 'render_segments': [{'reference_id': reference['id']}]}
    assert expressive_speech.readiness(engine.store, plan)['renderable']
    assert not live_voice_readiness.inspect_routes(engine.store, filters={}, profile_id=profile['id'])['issues']
    status.update(available=False, weights_ready=False, message='Install Fish Audio Drama 3.')
    assert expressive_speech.readiness(engine.store, plan)['reasons'] == ['Install Fish Audio Drama 3.']
    issues = live_voice_readiness.inspect_routes(engine.store, filters={}, profile_id=profile['id'])['issues']
    assert issues[0]['code'] == 'missing_voice_model' and 'Fish Audio Drama 3' in issues[0]['message']


def test_one_expressive_live_alert_keeps_delivery_for_fish(fish, monkeypatch):
    engine, checkpoint, reference, calls, _, _ = fish
    store = engine.store
    store.add('profiles', {'id': 'voice', 'name': 'Fish voice', 'checkpoint_id': checkpoint['id'],
                         'reference_id': reference['id'], 'samples': []})

    async def plan(workspace, text, language, *_args, **_kwargs):
        return expressive_speech._plain_plan(text, language, 'punctuation', [
            {'text': text, 'emotion': 'excited', 'speech_type': 'shout', 'pace': 'brisk'}])

    monkeypatch.setattr('mymio_heart.speech_expression.plan_text', plan)
    item = capture_alert(store, {'kind': 'donation', 'profile_id': 'voice', 'text': 'Dawajcie!'}, force=True)
    _, _, request = asyncio.run(_prepare_speech(alert_store(store, item), item))
    assert request.checkpoint_id == checkpoint['id'] and len(request.segments) == 1
    generation = request.generation.model_dump() if request.generation else None
    result = engine.synthesize_segments([part.model_dump(exclude_none=True) for part in request.segments],
                                        request.checkpoint_id, request.speed, generation=generation, align_words=False)
    assert result['backend_used'] == 'fish_drama3_vulkan'
    assert calls[0][-1]['emotion'] == 'excited' and calls[0][-1]['speech_type'] == 'shout'


def test_live_route_checks_the_effective_duration_for_fish(fish):
    engine, checkpoint, reference, _, _, _ = fish
    store = engine.store
    profile = store.add('profiles', {'id': 'voice', 'name': 'Fish voice', 'checkpoint_id': checkpoint['id'],
                                    'reference_id': reference['id'], 'generation': {'duration': 2}})
    settings = {'filters': {}, 'profile_id': profile['id']}
    issues = live_voice_readiness.inspect_routes(store, **settings)['issues']
    assert [(issue['code'], 'voice’s generation settings' in issue['message']) for issue in issues] == [
        ('unsupported_voice_duration', True)]
    assert not live_voice_readiness.inspect_routes(store, generation={}, **settings)['issues']
    issues = live_voice_readiness.inspect_routes(store, generation={'duration': 3}, **settings)['issues']
    assert [(issue['code'], 'processing preset' in issue['message']) for issue in issues] == [
        ('unsupported_voice_duration', True)]


def test_live_and_private_receipts_follow_fish_runtime_changes(fish, monkeypatch):
    engine, checkpoint, reference, _, _, _ = fish
    store = engine.store
    store.add('profiles', {'id': 'voice', 'name': 'Fish voice', 'checkpoint_id': checkpoint['id'],
                           'reference_id': reference['id']})
    queue = LiveQueue(store, None, None)
    item = {'profile_id': 'voice', 'text': 'Cześć!'}
    plan = {**item, 'checkpoint_id': checkpoint['id'], 'render_segments': [{'reference_id': reference['id']}]}
    runtime = {'backend': 'vulkan', 'binary': 'first-runtime'}
    monkeypatch.setattr(fish_assets, 'ready_assets', lambda _: runtime)
    monkeypatch.setattr(fish_backend, 'fingerprint', lambda assets: (assets['binary'], assets['backend']))

    def signatures():
        return queue._reading_signature(item), voice_signature(store, plan)

    first = signatures()
    store.data['model_memory_settings'] = {'speech_backend': 'openvino', 'speech_cpu_mode': 'int8'}
    assert signatures() == first
    runtime['backend'] = 'cpu'
    second = signatures()
    assert all(before != after for before, after in zip(first, second))
    runtime['binary'] = 'repaired-runtime'
    assert all(before != after for before, after in zip(second, signatures()))


def test_fish_voice_through_live_sandbox_persona_audition_and_queue(fish, monkeypatch):
    engine, checkpoint, reference, calls, _, _ = fish
    store = engine.store
    store.add('profiles', {'id': 'voice', 'name': 'Fish voice', 'checkpoint_id': checkpoint['id'],
                           'reference_id': reference['id'], 'generation': {'language_id': 'pl'}})
    store.data['speech_expression_settings'] = {'enabled': False}
    store.save()
    monkeypatch.setattr(expressive_speech, 'speech_generation_capabilities',
                        lambda: pytest.fail('Fish preview checked OmniVoice capabilities.'))
    with TestClient(create_app(store.root)) as client:
        state = client.app.state
        state.engine = engine
        assert client.put('/api/live/queue/settings', json={'review_mode': 'off', 'cooldown_seconds': 0}).is_success
        state.live_queue.sleep = lambda _: asyncio.sleep(0)
        assert client.put('/api/live/settings', json={'default_profile_id': 'voice'}).is_success
        assert client.get('/api/live/voice-readiness').json()['issues'] == []
        preview = client.post('/api/sandbox/prepare', json={
            'kind': 'donation', 'text': 'Dziękuję za wsparcie! :)',
            'speech': {'mode': 'natural'}, 'review': {'mode': 'off'},
            'analysis': {'enabled': False},
        })
        assert preview.is_success, preview.text
        plan = preview.json()['delivery_plan']
        assert plan['checkpoint_id'] == checkpoint['id'] and plan['readiness']['renderable']
        assert plan['capabilities']['engine'] == 'Fish Audio Drama 3'
        assert plan['capabilities']['native_emotion_controls']
        assert 'num_step' not in plan['capabilities']['generation_controls']
        result = client.post('/api/sandbox/render', json={'run_token': preview.json()['run_token']})
        assert result.is_success, result.text
        assert result.json()['backend_used'] == 'fish_drama3_vulkan'

        audition = {'profile_id': 'voice', 'text': 'Wielkie dzięki! [laughter]',
                    'language': 'pl', 'mode': 'natural', 'use_live_pronunciations': True}
        result = client.post('/api/speech-expression/render', json=audition)
        assert result.is_success, result.text
        assert result.json()['backend_used'] == 'fish_drama3_vulkan'

        alert = client.post('/api/donations', json={'user': 'Viewer', 'amount': 2, 'text': 'Serdeczne dzięki!'})
        assert alert.is_success, alert.text
        identifier = alert.json()['id']

        async def delivered():
            async with asyncio.timeout(5):
                while state.live_queue.find(identifier)['status'] != 'delivered':
                    await asyncio.sleep(.01)

        client.portal.call(delivered)
        row = state.live_queue.find(identifier)
        assert row['audio_status'] == 'ready', row.get('_audio_error')
        assert row['_audio_timing']['backend_used'] == 'fish_drama3_vulkan'
        assert row['_audio_timing']['fish_mood'] == {'mood': 'balanced', 'mood_intensity': 60}
        assert row['_audio_timing']['checkpoint_id'] == checkpoint['id'] and 'num_step' not in row['_audio_timing']
    assert len(calls) == 3 and all(call[0] == reference['id'] and call[-1]['language_id'] == 'pl' for call in calls)


def test_style_status_follows_fish_voice_and_reports_optional_local_llm(fish, monkeypatch):
    from mymio_heart import chat, speech_expression

    engine, checkpoint, reference, calls, _, _ = fish
    store = engine.store
    store.data['primary_language'] = 'en'
    store.data['speech_expression_settings'] = {'donation_language': 'auto'}
    store.add('profiles', {'id': 'fish-reader', 'name': 'Polish reader', 'checkpoint_id': checkpoint['id'],
                           'reference_id': reference['id'], 'generation': {'language_id': 'pl'}})
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (False, None))
    monkeypatch.setattr(speech_expression, '_model', lambda *_args: None)
    monkeypatch.setattr(expressive_speech, 'speech_generation_capabilities',
                        lambda: pytest.fail('A Fish voice checked the OmniVoice runtime.'))
    with TestClient(create_app(store.root)) as client:
        response = client.get('/api/speech-expression/status', params={'profile_id': 'fish-reader'})
        assert response.is_success, response.text
        current = response.json()
        assert current['language'] == current['automatic_language'] == 'pl'
        assert current['primary_language'] == 'en' and not current['runtime_available']
        assert not current['available'] and 'runtime' in current['message']
        assert current['capabilities']['engine'] == 'Fish Audio Drama 3' and current['capabilities']['available']
        assert 'curious_turn' in current['capabilities']['acting_cues']
        preview = client.post('/api/speech-expression/preview', json={
            'profile_id': 'fish-reader', 'text': 'Olá, tudo bem?', 'language': 'pt-BR',
        })
        assert preview.is_success, preview.text
        assert preview.json()['language'] == 'pt' and preview.json()['source'] == 'punctuation'
        assert not calls


def test_long_fish_preview_uses_bounded_text_cues_and_preserves_the_script(fish, monkeypatch):
    from mymio_heart import speech_expression

    engine, checkpoint, reference, calls, _, _ = fish
    store = engine.store
    store.add('profiles', {'id': 'fish-reader', 'name': 'Reader', 'checkpoint_id': checkpoint['id'],
                           'reference_id': reference['id']})
    monkeypatch.setattr(speech_expression, '_model', lambda *_args: pytest.fail('A long script loaded the delivery LLM.'))
    script = 'Spokojna rozmowa to dobry pomysł. ' * 160 + 'Czy zaczynamy?'
    with TestClient(create_app(store.root)) as client:
        response = client.post('/api/speech-expression/plan', json={
            'profile_id': 'fish-reader', 'text': script, 'language': 'pl', 'mode': 'automatic',
        })
        assert response.is_success, response.text
        plan = response.json()
        assert plan['source'] == 'punctuation' and 'too long' in plan['reason']
        assert plan['segments'][-1]['acting_cue'] == 'curious_turn'
        assert ''.join(section['text'] for section in plan['render_segments']) == script
        assert not calls


def test_shared_rest_and_pcm_stream_use_the_engine_saved_on_the_voice(fish):
    import json

    engine, checkpoint, reference, calls, _, _ = fish
    store = engine.store
    store.add('profiles', {'id': 'voice', 'name': 'Fish voice', 'checkpoint_id': checkpoint['id'],
                           'reference_id': reference['id']})
    store.data['speech_expression_settings'] = {'mood': 'tense', 'mood_intensity': 80}
    store.save()
    request = {'profile_id': 'voice', 'reference_id': reference['id'], 'text': 'Dzień dobry!', 'align_words': False}
    with TestClient(create_app(store.root)) as client:
        client.app.state.engine = engine
        result = client.post('/api/synthesize', json=request)
        assert result.is_success, result.text
        assert result.json()['checkpoint_id'] == checkpoint['id']
        assert result.json()['sample_rate'] == 44100
        assert result.json()['fish_mood'] == {'mood': 'tense', 'mood_intensity': 80}
        assert (calls[-1][-1]['mood'], calls[-1][-1]['mood_intensity']) == ('tense', 80)

        quiet = client.post('/api/synthesize', json={**request, 'mood': 'dramatic', 'mood_intensity': 0})
        assert quiet.is_success, quiet.text
        assert quiet.json()['fish_mood'] == {'mood': 'dramatic', 'mood_intensity': 0}
        assert 'mood' not in calls[-1][-1]
        assert client.post('/api/synthesize', json={**request, 'mood_intensity': 60.5}).status_code == 422
        assert client.post('/api/synthesize', json={**request, 'mood': 'invented'}).status_code == 422

        with client.websocket_connect('/ws/stream') as stream:
            stream.send_json({**request, 'mood': 'warm', 'mood_intensity': 45})
            assert stream.receive_json()['status'] == 'generating'
            assert stream.receive_json()['sample_rate'] == 44100
            received_bytes = 0
            for _ in range(32):
                packet = stream.receive()
                if 'text' in packet:
                    completed = json.loads(packet['text'])
                    assert completed['type'] == 'audio_end'
                    assert completed['fish_mood'] == {'mood': 'warm', 'mood_intensity': 45}
                    break
                received_bytes += len(packet['bytes'])
            else:
                pytest.fail('The Fish PCM stream did not send its completion message.')
            assert received_bytes > 0
    assert len(calls) == 3
    assert (calls[-1][-1]['mood'], calls[-1][-1]['mood_intensity']) == ('warm', 45)
    assert store.data['speech_expression_settings'] == {'mood': 'tense', 'mood_intensity': 80}


def test_fish_timeline_reuse_includes_current_mood_and_strength(fish):
    engine, checkpoint, reference, calls, _, _ = fish
    engine.store.data['alignment_enabled'] = False
    engine.store.data['speech_expression_settings'] = {'mood': 'calm', 'mood_intensity': 55}
    block = {'id': 'line-one', 'text': 'Let me think for a second.'}

    def compile_cue(**mood):
        return engine.compile_timeline([block], reference['id'], checkpoint['id'], 1, **mood)

    assert compile_cue()['fish_mood'] == {'mood': 'calm', 'mood_intensity': 55}
    assert compile_cue()['cue_cache']['hits'] == 1
    assert compile_cue(mood_intensity=80)['cue_cache']['hits'] == 0
    assert compile_cue(mood='warm', mood_intensity=80)['cue_cache']['hits'] == 0
    assert compile_cue(mood='warm', mood_intensity=80)['cue_cache']['hits'] == 1
    assert [(call[-1]['mood'], call[-1]['mood_intensity']) for call in calls] == [('calm', 55), ('calm', 80), ('warm', 80)]


def test_fish_compatible_long_text_uses_one_native_request_and_keeps_source(fish):
    engine, checkpoint, reference, calls, _, _ = fish
    source = ('This sentence uses the same reference and delivery as the one before it. ' * 11).rstrip()
    assert 300 < len(source) < 1100
    engine.synthesize(source, reference['id'], checkpoint['id'], align_words=False)
    assert [call[1] for call in calls] == [source]


def test_native_fish_controls_stay_intact_at_span_boundaries():
    from mymio_heart.engine import fluent_streaming_chunks
    from mymio_heart.native_controls import fish_director_scope

    text = 'One two three. Four five six. [laughs] Another short line.'
    chunks = fluent_streaming_chunks(text, limit=36, fish=True)
    assert ''.join(chunks) == text and any('[laughs]' in chunk for chunk in chunks)
    direction = '[Quietly. Wait a beat. Whisper.]'
    text = 'One two three. Four five six. ' + direction + ' Next words.'
    with fish_director_scope(True):
        chunks = fluent_streaming_chunks(text, limit=36, fish=True)
    assert ''.join(chunks) == text and any(direction in chunk for chunk in chunks)


def test_private_author_can_opt_in_and_intonation_reaches_fish_without_leaking(fish, monkeypatch):
    engine, checkpoint, reference, _, _, _ = fish
    store = engine.store
    store.add('profiles', {'id': 'actor', 'name': 'Fish actor', 'checkpoint_id': checkpoint['id'],
                           'reference_id': reference['id']})
    store.save()
    compiled = []
    existing_generate = fish_backend.FishModel.generate

    def capture_text(model, ref, text, speed, controls, *, cancelled):
        compiled.append(fish_backend._text(text, ref, controls))
        return existing_generate(model, ref, text, speed, controls, cancelled=cancelled)

    monkeypatch.setattr(fish_backend.FishModel, 'generate', capture_text)
    cue = '[Quietly. Wait a beat.]'
    source = f'{cue} Is anyone there'
    speech = {'profile_id': 'actor', 'text': source, 'mode': 'manual', 'align_words': False,
              'segments': [{'text': source, 'intonation': 'question'}]}
    with TestClient(create_app(store.root)) as client:
        client.app.state.engine = engine
        reply = client.post('/api/speech-expression/render', json=speech)
        assert reply.is_success, reply.text
        reply = client.post('/api/speech-expression/render?cancel_on_disconnect=true',
                            json={**speech, 'fish_director_cues': True})
        assert reply.is_success, reply.text
        split = {**speech, 'fish_director_cues': True,
                 'segments': [{'text': '[Quietly. '}, {'text': 'Wait a beat.] Is anyone there'}]}
        assert client.post('/api/speech-expression/render', json=split).status_code == 422
        assert client.post('/api/speech-expression/render', json={**speech, 'fish_director_cues': True,
                                                                  'use_live_pronunciations': True}).status_code == 422
        direct = {'profile_id': 'actor', 'reference_id': reference['id'], 'text': source, 'align_words': False}
        assert client.post('/api/synthesize', json={**direct, 'fish_director_cues': True}).is_success
        assert client.post('/api/synthesize', json=direct).is_success
    assert compiled == [
        '[with questioning intonation] (Quietly. Wait a beat.) Is anyone there',
        source,
        source,
        '(Quietly. Wait a beat.) Is anyone there',
    ]


def test_fish_readiness_distinguishes_cold_low_memory_from_an_active_model(fish, monkeypatch):
    from types import SimpleNamespace
    from mymio_heart.fish_readiness import runtime_readiness

    engine, checkpoint, reference, calls, _, _ = fish
    ensure_host_memory = 'mymio_heart.vulkan_backend.available_host_bytes'
    monkeypatch.setattr(ensure_host_memory, lambda: 3 * 1024**3)
    cold = runtime_readiness(engine.store, engine)
    assert cold['installed'] and not cold['can_start'] and not cold['resident']
    assert cold['readiness_state'] == 'low_memory' and '6 GB' in cold['memory_message']

    current = SimpleNamespace(memory_status=lambda: {'checkpoint_id': 'omnivoice'})
    switch = runtime_readiness(engine.store, current)
    assert switch['readiness_state'] == 'release_other_model' and switch['can_start'] is None
    assert 'release' in switch['memory_message']

    monkeypatch.setattr(ensure_host_memory, lambda: 8 * 1024**3)
    engine.synthesize('Ready.', reference['id'], checkpoint['id'], align_words=False)
    assert len(calls) == 1
    monkeypatch.setattr(ensure_host_memory, lambda: 3 * 1024**3)
    warm = runtime_readiness(engine.store, engine)
    assert warm['resident'] and warm['can_start'] and warm['readiness_state'] == 'ready'
    assert warm['memory_message'] is None


def test_live_and_greenroom_preflight_fish_memory_and_recheck_before_render(fish, monkeypatch):
    engine, checkpoint, reference, calls, _, _ = fish
    store = engine.store
    store.add('profiles', {'id': 'fish-title', 'name': 'Fish voice', 'checkpoint_id': checkpoint['id'],
                           'reference_id': reference['id'], 'generation': {'language_id': 'pl'}})
    store.save()
    free = 3 * 1024**3
    monkeypatch.setattr('mymio_heart.vulkan_backend.available_host_bytes', lambda: free)
    with TestClient(create_app(store.root)) as client:
        client.app.state.engine = engine
        assert client.put('/api/live/settings', json={'default_profile_id': 'fish-title'}).is_success
        live = client.get('/api/live/voice-readiness').json()
        assert live['profile_ids'] == ['fish-title']
        assert live['issues'][0]['code'] == 'insufficient_voice_memory'
        assert '6 GB' in live['issues'][0]['message']
        request = {'kind': 'tts', 'text': 'Sprawdzam głos.', 'profile_id': 'fish-title',
                   'speech': {'mode': 'natural'}, 'review': {'mode': 'off'}, 'analysis': {'enabled': False}}
        preview = client.post('/api/sandbox/prepare', json=request)
        assert preview.is_success, preview.text
        plan = preview.json()['delivery_plan']
        assert not plan['readiness']['renderable'] and plan['readiness']['runtime_state'] == 'low_memory'
        assert '6 GB' in preview.json()['render_reasons'][0]
        assert not calls

        free = 8 * 1024**3
        assert not client.get('/api/live/voice-readiness').json()['issues']
        preview = client.post('/api/sandbox/prepare', json=request)
        assert preview.is_success and preview.json()['renderable']
        free = 3 * 1024**3
        render = client.post('/api/sandbox/render', json={'run_token': preview.json()['run_token']})
        assert render.status_code == 409 and render.json()['detail']['code'] == 'sandbox_voice_memory'
        assert not calls


def test_fish_mood_is_private_for_previews_and_frozen_for_queued_alerts(fish):
    from mymio_heart import speech_expression

    engine, checkpoint, reference, _, _, _ = fish
    store = engine.store
    store.add('profiles', {'id': 'voice', 'name': 'Fish narrator', 'checkpoint_id': checkpoint['id'],
                           'reference_id': reference['id']})
    store.data['speech_expression_settings'] = {'enabled': False, 'render_grouping': 'precise',
                                                'mood': 'warm', 'mood_intensity': 75}
    store.save()
    with TestClient(create_app(store.root)) as client:
        client.app.state.engine = engine
        live_store = client.app.state.store
        test = {'kind': 'tts', 'profile_id': 'voice', 'text': 'The door is open.',
                'speech': {'mode': 'natural'}, 'expression': {'enabled': False}}
        plan = client.post('/api/sandbox/prepare', json=test).json()['delivery_plan']
        assert (plan['mood'], plan['mood_intensity']) == ('warm', 75)
        plan = client.post('/api/sandbox/prepare', json={**test, 'speech': {
            'mode': 'natural', 'mood': 'dramatic', 'mood_intensity': 90,
        }}).json()['delivery_plan']
        assert (plan['mood'], plan['mood_intensity']) == ('dramatic', 90)
        assert speech_expression.settings(live_store)['mood'] == 'warm'

        alert = {'kind': 'donation', 'text': 'The door is open.', 'profile_id': 'voice'}
        old = capture_alert(live_store, alert)
        response = client.patch('/api/speech-expression/settings', json={'mood': 'calm', 'mood_intensity': 35})
        assert response.is_success, response.text
        assert response.json()['enabled'] is False and response.json()['render_grouping'] == 'precise'
        new = capture_alert(live_store, alert)
        for queued, expected in ((old, ('warm', 75)), (new, ('calm', 35))):
            _, _, request = asyncio.run(_prepare_speech(alert_store(live_store, queued), queued))
            assert (request.mood, request.mood_intensity) == expected

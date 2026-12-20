"""Explicit expressive preparation preserves text and uses saved voice choices."""
import asyncio
import json

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
import pytest
from pydantic import ValidationError

from omni_fixtures import install_omni_checkpoint

from mymio_heart import catalog, expressive_speech as expressive, speech_expression as expression
from mymio_heart.schemas import ScriptBlock
from mymio_heart.storage import Store


@pytest.fixture
def setup(tmp_path, monkeypatch):
    store = Store(tmp_path)
    for name in ('primary', 'happy'):
        path = tmp_path / (name + '.wav')
        path.write_bytes(b'Owned reference fixture')
        store.add('references', {'id': name, 'path': str(path), 'transcript': 'Exact words.'})
    install_omni_checkpoint(store, 'checkpoint')
    store.add('profiles', {'id': 'profile', 'name': 'My voice', 'reference_id': 'primary', 'checkpoint_id': 'checkpoint',
        'speed': 1.1, 'generation': {'seed': 42, 'num_step': 48, 'guidance_scale': 3},
        'samples': [{'reference_id': 'happy', 'emotion': 'happy', 'speech_type': 'normal'}]})
    monkeypatch.setattr(expressive, 'speech_generation_capabilities', lambda: {'available': True, 'native_emotion_controls': False})
    app = FastAPI()
    app.state.store = store
    app.include_router(expressive.router)
    @app.exception_handler(ValueError)
    async def invalid(request, error):
        return JSONResponse({'detail': str(error)}, status_code=400)
    renders, timelines = [], []
    async def render(payload):
        renders.append(payload)
        return {'id': 'audio', 'audio_url': '/api/audio/audio.wav', 'duration': 1}
    async def timeline(payload):
        timelines.append(payload)
        return {'id': 'timeline', 'audio_url': '/api/audio/timeline.wav', 'blocks': [], 'duration': 2}
    app.state.render_speech, app.state.submit_timeline = render, timeline
    with TestClient(app) as client:
        yield client, store, renders, timelines


def manual(text='Hello. Welcome!', **kwargs):
    return {'profile_id': 'profile', 'mode': 'manual', 'language': 'en', 'text': text,
        'segments': [{'text': 'Hello. ', 'emotion': 'neutral', 'speech_type': 'normal', 'pace': 'slow'},
                     {'text': 'Welcome!', 'emotion': 'happy', 'speech_type': 'normal', 'pace': 'brisk'}], **kwargs}


def test_private_pronunciation_matches_live_settings_preserving_reply_and_styles(setup):
    from mymio_heart import donation_analysis as reading
    client, store, renders, _ = setup
    store.data[reading.KEY] = {'enabled': True, 'replacements': [{'find':'Welcome', 'replace':'Witaj'}]}
    payload = manual(use_live_pronunciations=True, language='pl')
    response = client.post('/api/speech-expression/render', json=payload)
    assert response.status_code == 200, response.text
    receipt = response.json()['pronunciation']
    assert receipt['changed'] and receipt['spoken_text'] == renders[-1].text
    assert 'Witaj' in renders[-1].text and renders[-1].segments[-1].reference_id == 'happy'
    assert payload['text'] == 'Hello. Welcome!'
    store.data[reading.KEY]['enabled'] = False
    response = client.post('/api/speech-expression/render', json=payload)
    assert not response.json()['pronunciation']['changed'] and renders[-1].text == payload['text']


def test_private_alias_spanning_styles_spoken_once_and_explained(setup):
    from mymio_heart import donation_analysis as reading
    client, store, renders, _ = setup
    store.data[reading.KEY] = {'enabled': True, 'replacements': [{'find':'Hello. Welcome', 'replace':'Cześć'}]}
    result = client.post('/api/speech-expression/render', json=manual(use_live_pronunciations=True)).json()
    assert result['pronunciation']['warnings'] and result['delivery_plan']['mode'] == 'natural'
    assert renders[-1].text.count('Cześć') == 1


def test_saved_persona_reply_audition_prepares_visual_reactions_with_cleanup_off(setup):
    client, _, renders, _ = setup
    response = client.post('/api/speech-expression/render', json={
        'profile_id': 'profile', 'language': 'pl', 'mode': 'natural', 'use_live_pronunciations': True,
        'text': 'Dobre pytanie 😂 :D ❤️ 🎁 [sigh]',
    })
    assert response.is_success, response.text
    assert response.json()['pronunciation']['spoken_text'] == 'Dobre pytanie [laughter] [sigh]'
    assert renders[-1].text == 'Dobre pytanie [laughter] [sigh]'


def test_saved_persona_audition_mutes_visual_fallback_but_preserves_authored_native_tags(setup):
    from mymio_heart.donation_analysis import KEY

    client, store, renders, _ = setup
    store.data[KEY] = {'express_reactions': False}
    response = client.post('/api/speech-expression/render', json={
        'profile_id': 'profile', 'language': 'pl', 'mode': 'natural', 'use_live_pronunciations': True,
        'text': 'Dobre pytanie 😂 :D [sigh]',
    })
    assert response.is_success, response.text
    assert response.json()['pronunciation']['spoken_text'] == renders[-1].text == 'Dobre pytanie [sigh]'


def test_persona_auditions_reuse_media_only_for_same_request_and_keep_fixed_or_paired_seed(setup):
    client, store, renders, _ = setup
    store.file('audio', 'audio', 'wav').write_bytes(b'fixture')
    path = '/api/speech-expression/render?cancel_on_disconnect=true'
    opts = manual(audition_id='a' * 32, comparison_seed=731, align_words=False)
    first = client.post(path, json=opts)
    assert first.status_code == 200 and not first.json()['audition_reused']
    assert renders[-1].generation.seed == 42
    assert client.post(path, json=opts).json()['audition_reused'] and len(renders) == 1
    assert client.post(path, json={**opts, 'quality':'fast'}).status_code == 409
    store.data['profiles'][0]['generation']['seed'] = -1
    for digit, quality in [('b','fast'), ('c','profile')]:
        reply = client.post(path, json={**opts, 'audition_id': digit * 32, 'quality': quality})
        assert reply.status_code == 200
        assert reply.json()['delivery_plan']['generation']['seed'] == 731
    assert store.data['profiles'][0]['generation']['seed'] == -1


def test_concurrent_auditions_share_one_render_and_only_cancel_when_every_listener_leaves(tmp_path):
    from types import SimpleNamespace
    from mymio_heart.persona_auditions import PersonaAuditions
    async def exercise():
        store = Store(tmp_path)
        started, finished = asyncio.Event(), asyncio.Event()
        calls, cancelled = [], []
        async def render(value):
            calls.append(value)
            started.set()
            try:
                await finished.wait()
            except asyncio.CancelledError:
                cancelled.append(value)
                raise
            store.file('audio', 'shared', 'wav').write_bytes(b'fixture')
            return {'id': 'shared'}
        state = SimpleNamespace(store=store, render_speech=render)
        cache = PersonaAuditions()
        first = asyncio.create_task(cache.run(state,'first','same','audio'))
        await asyncio.wait_for(started.wait(), 2)
        second = asyncio.create_task(cache.run(state,'first','same','audio'))
        await asyncio.sleep(0)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        assert calls == ['audio'] and not cancelled
        finished.set()
        assert (await second)['audition_reused']
        started.clear()
        finished.clear()
        last = asyncio.create_task(cache.run(state,'second','other','new audio'))
        await asyncio.wait_for(started.wait(), 2)
        last.cancel()
        with pytest.raises(asyncio.CancelledError):
            await last
        assert cancelled == ['new audio'] and not cache.pending and 'second' not in cache.completed
    asyncio.run(exercise())


def test_manual_and_natural_work_without_analysis_and_do_not_publish_or_download(setup, monkeypatch):
    client, store, renders, timelines = setup
    async def forbidden(*args, **kwargs):
        pytest.fail('Manual/natural delivery must not invoke the LLM planner')
    monkeypatch.setattr(expression, 'plan_text', forbidden)
    response = client.post('/api/speech-expression/plan', json=manual())
    assert response.status_code == 200
    plan = response.json()
    assert plan['source'] == 'manual' and plan['model_id'] is None
    assert [s['reference_id'] for s in plan['segments']] == ['primary', 'happy']
    assert [s['speed'] for s in plan['segments']] == [0.968, 1.232]
    assert ''.join(s['text'] for s in plan['render_segments']) == 'Hello. Welcome!'
    assert plan['matched_count'] == 2 and plan['fallback_count'] == 0
    assert plan['readiness']['renderable'] and not renders and not timelines
    natural = client.post('/api/speech-expression/plan', json={'profile_id': 'profile', 'text': 'Hello. Welcome!', 'mode': 'natural'}).json()
    assert natural['source'] == 'natural' and len(natural['render_segments']) == 1
    assert natural['render_segments'][0]['reference_id'] == 'primary' and natural['fallback_count'] == 0
    assert store.data['donations'] == [] and store.data['jobs'] == []


def test_missing_recorded_style_explains_real_fallback(setup):
    client, _, _, _ = setup
    value = manual()
    value['segments'][1]['emotion'] = 'sad'
    result = client.post('/api/speech-expression/plan', json=value).json()
    assert result['fallback_count'] == 1
    segment = result['segments'][1]
    assert segment['emotion'] == 'sad' and segment['reference_id'] == 'primary'
    assert segment['reference_fallback'] and segment['reference_emotion'] == 'neutral'


def test_preview_reports_missing_assets_without_loading_native_models(setup, monkeypatch):
    client, store, renders, _ = setup
    store.data['checkpoints'] = []
    store.data['references'] = []
    monkeypatch.setattr(expressive, 'speech_generation_capabilities', lambda: {'available': False})
    response = client.post('/api/speech-expression/plan', json=manual())
    assert response.status_code == 200
    ready = response.json()['readiness']
    assert not ready['renderable'] and ready['missing_engine'] and ready['missing_model'] and ready['missing_vocabulary']
    assert ready['missing_references'] == ['primary', 'happy'] and ready['reasons']
    denied = client.post('/api/speech-expression/render', json=manual())
    assert denied.status_code == 409 and denied.json()['detail']['readiness']['missing_engine']
    assert not renders


def test_every_selected_recording_needs_a_transcript_to_avoid_hidden_asr_downloads(setup):
    client, store, _, _ = setup
    store.data['references'][0]['transcript'] = ''
    ready = client.post('/api/speech-expression/plan', json=manual()).json()['readiness']
    assert not ready['renderable'] and ready['missing_transcripts'] == ['primary']
    natural = client.post('/api/speech-expression/plan', json={'profile_id': 'profile', 'text': 'Hello'}).json()['readiness']
    assert not natural['renderable'] and natural['missing_transcripts'] == ['primary'] and natural['transcripts_required']
    assert any('automatic transcription model' in reason for reason in natural['reasons'])


def test_render_preserves_saved_generation_and_fast_only_changes_steps(setup):
    client, store, renders, _ = setup
    fast = client.post('/api/speech-expression/render', json=manual(quality='fast'))
    assert fast.status_code == 200 and fast.json()['delivery_plan']['source'] == 'manual'
    assert renders[0].generation.num_step == 16 and renders[0].generation.seed == 42 and renders[0].generation.guidance_scale == 3
    assert fast.json()['delivery_plan']['generation']['num_step'] == 16
    assert store.data['profiles'][0]['generation']['num_step'] == 48
    assert [s.reference_id for s in renders[0].segments] == ['primary', 'happy']
    profile = client.post('/api/speech-expression/render', json=manual())
    assert profile.status_code == 200 and renders[-1].generation.num_step == 48
    assert renders[-1].text == 'Hello. Welcome!'
    assert renders[-1].align_words is True
    audition = client.post('/api/speech-expression/render?cancel_on_disconnect=true', json=manual(align_words=False))
    assert audition.status_code == 200
    assert renders[-1].align_words is False and renders[-1].generation.num_step == 48
    assert [s.reference_id for s in renders[-1].segments] == ['primary', 'happy']
    assert not store.data.get('live_alerts')


def test_balanced_preview_only_changes_request_steps_and_keeps_saved_voice(setup):
    from copy import deepcopy
    client, store, renders, _ = setup
    store.data['profiles'][0]['generation']['num_step'] = 64
    before = deepcopy(store.data['profiles'][0])
    response = client.post('/api/speech-expression/render', json=manual(quality='balanced'))
    assert response.status_code == 200
    plan = response.json()['delivery_plan']
    assert plan['quality'] == 'balanced' and plan['generation']['num_step'] == 32
    assert renders[-1].generation.seed == 42 and renders[-1].generation.guidance_scale == 3
    assert renders[-1].text == 'Hello. Welcome!'
    assert [segment.reference_id for segment in renders[-1].segments] == ['primary', 'happy']
    assert store.data['profiles'][0] == before
    saved = client.post('/api/speech-expression/render', json=manual())
    assert saved.status_code == 200 and renders[-1].generation.num_step == 64
    assert store.data['profiles'][0] == before


def test_expressive_render_resolves_fixed_duration_and_quality_together(setup):
    from copy import deepcopy

    client, store, renders, _ = setup
    profile = store.find('profiles', 'profile')
    saved = {'experimental_preset': 'cpu10', 'num_step': 10, 'guidance_scale': 2.5, 'duration': 4, 'pad_duration': 0}
    profile['generation'] = deepcopy(saved)
    response = client.post('/api/speech-expression/render', json=manual(quality='balanced'))
    assert response.status_code == 200, response.text
    plan = response.json()['delivery_plan']
    assert 'fixed duration' in plan['reason'] and len(plan['render_segments']) == 1
    rendered = renders[-1]
    assert rendered.generation.num_step == 32 and rendered.generation.guidance_scale == 2
    assert rendered.generation.experimental_preset is None and rendered.generation.duration == 4 and rendered.generation.pad_duration == 0
    segment, = rendered.segments
    assert segment.text == rendered.text and segment.reference_id == 'primary' and segment.pause_after_ms == 0
    assert profile['generation'] == saved


def test_automatic_uses_one_existing_planner_and_exposes_honest_fallback(setup, monkeypatch):
    client, store, _, _ = setup
    calls = []
    async def planner(store, text, language):
        calls.append((text, language))
        return expressive._plain_plan(text, language, 'off', reason='Automatic delivery is off.')
    value = {'profile_id': 'profile', 'text': 'Hello. Welcome!', 'mode': 'automatic', 'language': 'pl'}
    with monkeypatch.context() as mock:
        mock.setattr(expression, 'plan_text', planner)
        result = client.post('/api/speech-expression/plan', json=value).json()
    assert calls == [('Hello. Welcome!', 'pl')]
    assert result['source'] == 'off' and result['reason'] == 'Automatic delivery is off.'
    assert len(result['segments']) == 1 and result['segments'][0]['reference_id'] == 'primary'
    monkeypatch.setattr(expression, '_model', lambda *_args: pytest.fail('A long script must skip the model.'))
    long = client.post('/api/speech-expression/plan', json={**value, 'text': 'x' * 4001}).json()
    assert len(calls) == 1 and long['source'] == 'punctuation' and 'too long' in long['reason']
    assert long['segments'][0]['text'] == 'x' * 4001


@pytest.mark.parametrize('patch', [
    {'text': 'rewritten'}, {'segments': []}, {'segments': [{'text': 'Hello.'}]},
    {'segments': [{'text': 'Hello. ', 'emotion': 'invented'}, {'text': 'Welcome!'}]},
    {'text': 'a\u0301 hello', 'segments': [{'text': 'a'}, {'text': '\u0301 hello'}]},
    {'text': '\U0001f468\u200d\U0001f469 hi', 'segments': [{'text': '\U0001f468'}, {'text': '\u200d\U0001f469 hi'}]},
    {'text': 'hello', 'segments': [{'text': 'he'}, {'text': 'llo'}]},
    {'text': 'Hello\0'}, {'text': '\ud800'}, {'text': '  '}, {'text': 'x' * 20001},
])
def test_invalid_manual_text_or_unicode_boundaries_never_reach_callbacks(setup, patch):
    client, _, renders, timelines = setup
    response = client.post('/api/speech-expression/plan', content=json.dumps({**manual(), **patch}),
                           headers={'Content-Type': 'application/json'})
    assert response.status_code == (400 if patch.get('text') == '\ud800' else 422)
    assert not renders and not timelines


def test_render_limit_missing_profile_and_exact_unicode_text(setup):
    client, _, renders, _ = setup
    assert client.post('/api/speech-expression/render', json={'profile_id': 'profile', 'text': 'x' * 5001}).status_code == 422
    assert client.post('/api/speech-expression/plan', json={'profile_id': 'missing', 'text': 'Hello'}).status_code == 404
    text = '  Zażółć. 👨‍👩‍👧‍👦 Tack!  '
    parts = [{'text': '  Zażółć. ', 'emotion': 'happy'}, {'text': '👨‍👩‍👧‍👦 Tack!  ', 'pace': 'slow'}]
    result = client.post('/api/speech-expression/render', json={'profile_id': 'profile', 'mode': 'manual', 'text': text, 'segments': parts})
    assert result.status_code == 200 and renders[-1].text == text
    assert ''.join(s.text for s in renders[-1].segments) == text


@pytest.mark.parametrize('duration', [None, 4])
def test_timeline_intersects_styles_once_and_returns_direct_timeline(setup, monkeypatch, duration):
    client, store, _, timelines = setup
    if duration is not None:
        store.find('profiles', 'profile')['generation']['duration'] = duration
    calls = []
    async def planner(store, text, language):
        calls.append(text)
        return expressive._plain_plan(text, language, 'llm', [
            {'text': 'Hello. ', 'emotion': 'neutral', 'speech_type': 'normal', 'pace': 'normal'},
            {'text': 'Welcome!', 'emotion': 'happy', 'speech_type': 'normal', 'pace': 'brisk'}])
    monkeypatch.setattr(expression, 'plan_text', planner)
    response = client.post('/api/speech-expression/timeline', json={'profile_id': 'profile', 'text': 'Hello. Welcome!',
        'mode': 'automatic', 'blocks': [{'id': 'one', 'text': 'Hello.'}, {'id': 'two', 'text': 'Welcome!'}]})
    assert response.status_code == 200 and response.json()['id'] == 'timeline' and 'delivery_plan' in response.json()
    assert calls == ['Hello. Welcome!']
    assert [b.text for b in timelines[0].blocks] == ['Hello.', 'Welcome!']
    assert [b.segments[0].reference_id for b in timelines[0].blocks] == ['primary', 'happy']
    assert timelines[0].generation.num_step == 48 and timelines[0].generation.duration == duration


@pytest.mark.parametrize('blocks', [[{'id': 'one', 'text': 'Welcome!'}, {'id': 'two', 'text': 'Hello.'}],
    [{'id': 'one', 'text': 'Hello.'}], [{'id': 'one', 'text': 'Hello.'}, {'id': 'one', 'text': 'Welcome!'}],
    [{'id': 'one', 'text': 'Hello. Welcome!', 'segments': [{'text': 'Hello. Welcome!', 'reference_id': 'happy'}]}]])
def test_invalid_timeline_order_missing_text_and_client_segment_override_are_rejected(setup, blocks):
    client, _, _, timelines = setup
    response = client.post('/api/speech-expression/timeline', json={**manual(), 'blocks': blocks})
    assert response.status_code in (400, 422) and not timelines


def test_block_schema_requires_exact_spoken_text():
    with pytest.raises(ValidationError, match='complete text'):
        ScriptBlock(id='one', text='Hello', segments=[{'text': 'Changed', 'reference_id': 'primary'}])


def test_bad_timeline_is_rejected_before_automatic_analysis(setup, monkeypatch):
    client, _, _, timelines = setup
    async def forbidden(*args, **kwargs):
        pytest.fail('Invalid source blocks must not start local analysis')
    monkeypatch.setattr(expression, 'plan_text', forbidden)
    response = client.post('/api/speech-expression/timeline', json={'profile_id': 'profile', 'mode': 'automatic',
        'text': 'Hello. Welcome!', 'blocks': [{'id': 'one', 'text': 'Welcome!'}]})
    assert response.status_code == 422 and not timelines


@pytest.mark.parametrize('language', ['en', 'pl', 'de', 'fr', 'it', 'sv', 'es'])
def test_explicit_target_language_conditions_speech_without_editing_saved_voice(setup, language):
    from copy import deepcopy
    client, store, renders, _ = setup
    store.data['profiles'][0]['generation']['language_id'] = 'pl'
    store.data['references'][0]['language_id'] = 'pl'
    before = deepcopy(store.data)
    response = client.post('/api/speech-expression/render', json={
        'profile_id': 'profile', 'mode': 'natural', 'language': language,
        'text': 'Merci pour votre soutien.'})
    assert response.status_code == 200, response.text
    assert response.json()['delivery_plan']['generation']['language_id'] == language
    assert renders[-1].generation.language_id == language
    assert renders[-1].generation.seed == 42
    assert renders[-1].generation.num_step == 48
    assert store.data == before


def test_live_voice_preview_and_studio_use_legacy_sicilian_take_and_unknown_keeps_digits(setup):
    import asyncio
    from mymio_heart.donation_flow import begin_analysis
    from mymio_heart.live_queue import _prepare_speech
    from mymio_heart.processing_presets import capture_alert
    client, store, renders, _ = setup
    profile = store.data['profiles'][0]
    profile['samples'] = [{'reference_id': 'primary', 'emotion': 'neutral', 'speech_type': 'normal'},
                          {'reference_id': 'happy', 'emotion': 'neutral', 'speech_type': 'normal'}]
    profile['generation'] = {'normalize_text': True, 'language_id': 'scn'}
    for ref in store.data['references']:
        ref['language'] = 'en' if ref['id'] == 'primary' else 'scn'
    value = {'profile_id':'profile','text':'Ciau!', 'mode':'natural'}
    result = client.post('/api/speech-expression/render', json=value)
    assert result.status_code == 200, result.text
    assert renders[-1].reference_id == 'happy' and renders[-1].generation.language_id == 'scn'
    studio = client.post('/api/speech-expression/timeline', json={**value, 'blocks':[{'id':'cue','text':'Ciau!'}]})
    assert studio.status_code == 200, studio.text
    assert setup[3][-1].generation.language_id == 'scn'
    alert = {'text':'Ciau!', 'id':'private', 'kind':'donation','profile_id':'profile'}
    _, _, request = asyncio.run(_prepare_speech(store, capture_alert(store, alert, force=True)))
    assert request.reference_id == 'happy' and request.generation.language_id == 'scn'
    # With unlabelled recordings the preferred language of the text reviewer
    # must not change the language of the cloned speech or expand its digits.
    profile['generation'].pop('language_id')
    for ref in store.data['references']:
        ref.pop('language')
    store.data['checkpoints'][0].update(language_codes=['en', 'pl'], languages=['English', 'Polish'])
    store.data['donation_analysis_settings'] = {'enabled': True}
    unknown = begin_analysis(store, capture_alert(store, alert, force=True), alert['text'])
    _, _, request = asyncio.run(_prepare_speech(store, unknown))
    assert request.generation.language_id is None


def test_explicit_timeline_language_reaches_the_shared_render_request(setup):
    client, store, _, timelines = setup
    store.data['profiles'][0]['generation']['language_id'] = 'pl'
    response = client.post('/api/speech-expression/timeline', json={
        'profile_id': 'profile', 'mode': 'natural', 'language': 'sv',
        'text': 'Tack! Hej igen.', 'blocks': [{'id': 'one', 'text': 'Tack!'}, {'id': 'two', 'text': 'Hej igen.'}]})
    assert response.status_code == 200, response.text
    assert timelines[-1].generation.language_id == 'sv'
    assert store.data['profiles'][0]['generation']['language_id'] == 'pl'


@pytest.mark.parametrize('saved', [None, {}, {'language_id': 'pl', 'seed': 7}])
def test_automatic_target_language_preserves_existing_profile_fallback(saved):
    from copy import deepcopy
    before = deepcopy(saved)
    value = expressive.generation_for_language(saved, 'auto')
    assert value == before and saved == before
    if isinstance(saved, dict):
        assert value is not saved
    selected = expressive.generation_for_language(saved, 'fr')
    assert selected['language_id'] == 'fr'
    assert saved == before

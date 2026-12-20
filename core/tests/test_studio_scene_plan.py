import asyncio
import json
import os
import sys
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from mymio_heart import studio_scene_plan as plan
from mymio_heart import studio_scene_plan_screen as screen
from mymio_heart.voice_import_source import ImportCancelled, ffmpeg_tool, run_process

SOURCE = 'a'*32
TICKET = 'b'*32
PATH = f'/api/studio/video/sources/{SOURCE}/scene-plan'
BODY = {'start': 0, 'end': 26, 'request_id': TICKET}
PRIVATE = 'student@example.invalid'


def event(at, *, hold=3):
    return {'before': at-.5, 'after': at+.5, 'at': at, 'hold': hold, 'kind': 'region',
            'focus': {'x': .4, 'y': .6}, 'contrast': .6, 'change': .01}


@pytest.fixture
def client(tmp_path, monkeypatch):
    app = FastAPI()
    app.include_router(plan.router)
    app.state.store = SimpleNamespace(root=tmp_path)
    folder = tmp_path / 'studio-video' / 'sources' / SOURCE
    folder.mkdir(parents=True)
    (folder / 'source.media').write_bytes(b'not media')
    (folder / 'source.json').write_text(json.dumps({'duration': 26}), encoding='utf-8')
    monkeypatch.setattr(plan.chat, '_settings', lambda store: {'language': 'pl'})
    monkeypatch.setattr(plan.chat, '_resolution', lambda store, language: {'selected_model_id': 'test', 'language': language})
    with TestClient(app) as api:
        yield api, folder


def test_recording_is_decoded_and_source_time_and_focus_survive_a_cached_replan(client, monkeypatch):
    pytest.importorskip('numpy')
    executable = ffmpeg_tool('ffmpeg', required=False)
    if not executable:
        pytest.skip('Local FFmpeg required for this integration test')
    api, folder = client
    run_process([
        executable, '-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:size=384x216:rate=20:duration=14',
        '-vf', "drawbox=x=252:y=40:w=72:h=28:color=white:t=fill:enable='gte(t,5)',"
               "drawbox=x=12:y=170:w=90:h=36:color=white:t=fill:enable='gte(t,11)'",
        '-vcodec', 'mpeg4', '-threads', '1', '-f', 'mp4', folder / 'source.media',
    ])
    body = dict(BODY, start=2, end=14, brief='Pokaż eksport',
                cues=[{'start': 4.5, 'end': 6.4, 'text': 'Eksportuję prezentację.'}])
    response = api.post(PATH, json=body)
    assert response.status_code == 200, response.content
    items = response.json()['items']
    assert len(items) == 2
    first, second = items
    assert first['at'] == pytest.approx(5, abs=.25)
    assert first['focus'] == pytest.approx({'x': .75, 'y': .25}, abs=.02)
    assert first['selected'] and first['fit'] and not second['selected']
    assert 2 <= first['start'] < first['before'] < first['at'] < first['after'] < first['end'] <= second['start']
    assert not list(folder.glob('screen-*'))
    assert 'Eksport' not in (folder/'scene-evidence.json').read_text('utf-8')
    monkeypatch.setattr(screen, 'run_process', lambda *args, **kwargs: pytest.fail('Decoded the same frames twice'))
    items = api.post(PATH, json={**body, 'cues': [], 'brief': ''}).json()['items']
    assert all(row['selected'] and row['quote'] == '' for row in items)
    assert api.app.state.studio_video_jobs == {}


def test_screen_retry_resumes_at_the_interrupted_window_and_invalidates_changed_sources(tmp_path, monkeypatch):
    pytest.importorskip('numpy')
    source = tmp_path / 'source.media'
    source.write_bytes(b'input')
    seen = []
    reports = []
    monkeypatch.setattr(screen, 'ffmpeg_tool', lambda *_: 'local')
    monkeypatch.setattr(screen, 'screen_events', lambda frames, left, *_: [{'at': left+10, 'after': left+11}])

    def decode(args, **kwargs):
        seen.append(float(args[args.index('-ss') + 1]))
        if len(seen) == 2:
            raise ImportCancelled()
        args[-1].write_bytes(bytes(screen.PACKET))

    monkeypatch.setattr(screen, 'run_process', decode)

    def review():
        return screen.scan(tmp_path, 0, 800, threading.Event(), lambda _, text: reports.append(text))

    with pytest.raises(ImportCancelled):
        review()
    assert seen == [0, 592]
    assert [row['at'] for row in review()] == [10, 602]
    assert seen == [0, 592, 592]
    assert any('Resuming' in text for text in reports)
    assert not list(tmp_path.glob('screen-*'))
    source.write_bytes(b'changed source')
    review()
    assert seen == [0, 592, 592, 0, 592]


def test_spinners_flashes_pointer_and_continuous_camera_do_not_trigger_scenes():
    np = pytest.importorskip('numpy')
    frames = np.zeros((72, screen.HEIGHT, screen.WIDTH), dtype=np.uint8)
    frames[12] = 255
    for i, frame in enumerate(frames):
        frame[0:24, 0:24] = 200*(i%2)
        frame[30:32, i:i+2] = 255
    frames[40:, 60:67, 88:102] = 210
    events = screen.screen_events(frames, 50, threading.Event())
    assert len(events) == 1
    assert events[0]['at'] == 60
    assert events[0]['kind'] == 'region'


def test_equal_brightness_colour_change_is_an_event():
    np = pytest.importorskip('numpy')
    frames = np.full((20, screen.HEIGHT, screen.WIDTH), 80, dtype=np.uint8)
    chroma = np.full((20, 2, screen.HEIGHT//2, screen.WIDTH//2), 100, dtype=np.uint8)
    chroma[8:, 1, 18:25, 25:38] = 212
    row, = screen.screen_events(frames, 0, threading.Event(), chroma)
    assert row['at'] == 2 and row['kind'] == 'region'


def test_short_budget_removes_optional_handles_but_keeps_sentences_and_review_requirements():
    stop = threading.Event()
    body = plan.SceneBrief(**BODY, target=2)
    rows = plan.evidence(body, [event(5)], stop)
    plan.assemble(body, rows)
    assert rows[0]['selected']
    assert rows[0]['end'] - rows[0]['start'] == pytest.approx(2)
    spoken = [{'start': 4, 'end': 7, 'text': 'Invite your team'}]
    body = plan.SceneBrief(**BODY, target=2, cues=spoken, brief='Invite')
    rows = plan.evidence(body, [event(5), event(10)], stop)
    plan.assemble(body, rows)
    assert not any(r['selected'] for r in rows)
    assert rows[0]['start'] <= 4 and rows[0]['end'] >= 7


def test_window_seams_have_context_but_a_single_owner():
    spans = list(screen.windows(20, 1750))
    assert spans == [(20, 620, 20, 616), (612, 1212, 616, 1208), (1204, 1750, 1208, 1750)]
    assert all(sum(a <= t < b for _, _, a, b in spans) == 1 for t in [20, 615.9, 616, 1208, 1749.9])


def test_opt_in_frame_text_has_private_covers_and_keeps_unverified_figures_out_of_the_draft(client, monkeypatch):
    api, _ = client
    monkeypatch.setattr(plan, 'scan', lambda *args: [event(3), event(12), event(21)])
    monkeypatch.setattr(plan, 'recognize', lambda *args: pytest.fail('OCR ran without opt-in'))
    response = api.post(PATH, json=BODY)
    assert response.status_code == 200

    def read(*args):
        return [{'id': i, 'lines': [{'text': text, 'x': 0, 'y': .85, 'w': .8, 'h': .15}]}
                for i, text in enumerate(['File exported', 'Total 50 euros', PRIVATE], 1)]

    monkeypatch.setattr(plan, 'recognize', read)
    response = api.post(PATH, json={**BODY, 'read_text': True, 'brief': 'export',
                                   'cues': [{'start': 11, 'end': 13, 'text': 'The total is 15.'}]})
    assert response.status_code == 200
    assert PRIVATE not in response.text
    result = response.json()
    ok, figures, hidden = result['items']
    assert ok['visible'] == 'File exported' and ok['selected'] and ok['fit']
    assert 'figures' in figures['flags'] and not figures['selected']
    assert hidden['flags'] == ['privacy'] and not hidden['selected']
    assert hidden['covers'][0] == pytest.approx({'x': 0, 'y': .838, 'w': .812, 'h': .162})


@pytest.mark.skipif(sys.platform != 'win32', reason='Native Windows text recognition')
def test_actual_windows_screen_reading_uses_local_frames_and_removes_temp_files(client):
    pytest.importorskip('numpy')
    pytest.importorskip('PIL')
    from PIL import Image, ImageDraw, ImageFont
    from mymio_heart import studio_scene_plan_ocr as ocr

    api, folder = client
    font = Path(os.environ['SystemRoot'])/'Fonts'/'arial.ttf'
    executable = ffmpeg_tool('ffmpeg', required=False)
    if not font.is_file() or not executable:
        pytest.skip('No test font or video encoder')
    image = Image.new('RGB', (720, 320), '#101215')
    ImageDraw.Draw(image).text((102, 132), 'Export the presentation', fill='white', font=ImageFont.truetype(str(font), 36))
    image.save(folder/'1.png')
    try:
        result = ocr.read_frames(folder, 'en', threading.Event())
    except (OSError, ValueError):
        pytest.skip('No local Windows language pack or system runtime')
    if not result[0]['language'].startswith('en'):
        pytest.skip('No English OCR language pack')
    run_process([executable, '-v', 'error', '-y', '-loop', '1', '-i', folder/'1.png', '-t', '4', '-threads', '1',
                 '-vcodec', 'mpeg4', '-f', 'mp4', folder/'source.media'])
    response = api.post(PATH, json=dict(BODY, end=4, brief='Export', read_text=True, language='en'))
    assert response.status_code == 200
    assert '1 of 1' in response.json()['notice']
    row, = response.json()['items']
    assert row['kind'] == 'still' and row['selected'] and 'Export' in row['visible']
    assert not list(folder.glob('read-*'))
    assert 'Export' not in (folder/'scene-evidence.json').read_text('utf-8')


def test_brief_quotes_do_not_turn_spoken_promises_or_secrets_into_proof(client, monkeypatch):
    api, _ = client
    monkeypatch.setattr(plan, 'scan', lambda *args: [event(3), event(10), event(21)])
    cues = [{'start': 2, 'end': 4, 'text': 'An export costs 10 euros.'},
            {'start': 9, 'end': 10, 'text': 'Sorry, I mean ten credits.'},
            {'start': 14, 'end': 15, 'text': 'Press the export button.'},
            {'start': 21, 'end': 22, 'text': 'My email is '+PRIVATE}]
    response = api.post(PATH, json=dict(BODY, brief='export', cues=cues))
    assert response.status_code == 200
    assert PRIVATE not in response.text
    items = response.json()['items']
    assert [r['flags'] for r in items] == [['claim'], ['correction'], ['speech_only'], ['privacy']]
    assert not any(r['selected'] for r in items)


@pytest.mark.parametrize('language,private,correction,claim', [
    ('en', 'Secret key', 'Actually', 'Unlimited'),
    ('pl', 'Klucz prywatny', 'Poprawka', 'Szybciej'),
    ('de', 'API-Schlüssel', 'Ich meine', 'Unbegrenzt'),
    ('fr', 'Clé privée', 'Je veux dire', 'Illimitée'),
    ('it', 'Chiave privata', 'Volevo dire', 'Più veloce'),
    ('es', 'Clave privada', 'Perdón', 'Más rápido'),
    ('sv', 'API-nyckel', 'Förlåt', 'Obegränsad'),
])
def test_language_review_does_not_publish_private_data_or_preselect_claims(language, private, correction, claim):
    body = plan.SceneBrief(**BODY, language=language, cues=[
        {'start': 2, 'end': 4, 'text': private + ' samplevalue'},
        {'start': 9, 'end': 11, 'text': correction},
        {'start': 20, 'end': 22, 'text': claim},
    ])
    items = plan.evidence(body, [event(3), event(10), event(21)], threading.Event())
    plan.assemble(body, items)
    assert [row['flags'] for row in items] == [['privacy'], ['correction'], ['claim']]
    assert 'samplevalue' not in json.dumps(items)
    assert not any(row['selected'] for row in items)


def test_time_budget_whole_quotes_no_repetition_and_chronology():
    stop = threading.Event()
    body = plan.SceneBrief(**BODY, target=10, available=2, cues=[
        {'start': 2, 'end': 4, 'text': 'Open this window.'}, {'start': 9, 'end': 11, 'text': 'Open this window!'},
        {'start': 13, 'end': 15, 'text': 'Select a person.'}, {'start': 20, 'end': 22, 'text': 'Send the invite.'},
    ])
    rows = plan.evidence(body, [event(t) for t in (3, 10, 14, 21)], stop)
    plan.assemble(body, rows)
    chosen = [r for r in rows if r['selected']]
    assert len(chosen) == 2
    assert sum(round((r['end']-r['start'])*30) for r in chosen) <= 300
    assert chosen[0]['end'] <= chosen[1]['start']
    assert chosen[0]['quote'].strip('.!') != chosen[1]['quote'].strip('.!')


@pytest.mark.parametrize('answer,valid', [
    ({'picks': [2]}, True), ({'picks': []}, False), ({'picks': [False]}, False),
    ({'picks': [2], 'url': 'file:///not-evidence'}, False), ({'picks': [3]}, False),
    ({'picks': [2, 2]}, False), ({'picks': [9000]}, False), (None, False),
])
def test_optional_local_planner_uses_only_supplied_ids_and_falls_back(client, monkeypatch, answer, valid):
    api, _ = client
    monkeypatch.setattr(plan, 'scan', lambda *args: [event(3), event(12), event(21)])
    cues = [{'start': 2, 'end': 4, 'text': 'Export the project.'},
            {'start': 12, 'end': 14, 'text': 'Export the presentation.'},
            {'start': 20, 'end': 22, 'text': PRIVATE}]

    async def rank(store, messages, mode, *args, **kwargs):
        assert mode == 'studio-edit'
        assert plan.chat._inference_selection.get()['language'] == 'en'
        assert PRIVATE not in str(messages)
        assert [event['id'] for event in json.loads(messages[1]['content'])['events']] == [1, 2]
        if answer is None:
            raise TimeoutError()
        return {'text': json.dumps(answer)}

    monkeypatch.setattr(plan.chat, '_infer', rank)
    response = api.post(PATH, json=dict(BODY, available=1, cues=cues, use_ai=True, brief='Export', language='en-GB'))
    assert response.status_code == 200
    result = response.json()
    chosen = [row for row in result['items'] if row['selected']]
    assert len(chosen) == 1 and chosen[0]['ai'] is valid
    assert bool(result['notice']) is not valid
    if valid:
        assert chosen[0]['id'] == 2 and chosen[0]['start'] <= 12 < 14 <= chosen[0]['end']


def test_no_inference_without_opt_in_and_no_work_with_invalid_source_or_times(client, monkeypatch):
    api, _ = client
    monkeypatch.setattr(plan.chat, '_resolution', lambda *args: pytest.fail('Model used without permission'))
    monkeypatch.setattr(plan, 'scan', lambda *args: [event(3)])
    assert api.post(PATH, json={**BODY, 'brief': 'Test', 'cues': [{'start': 2, 'end': 4, 'text': 'Test'}]}).status_code == 200
    monkeypatch.setattr(plan, 'scan', lambda *args: pytest.fail('Invalid request decoded media'))
    for params in ({'start': 27}, {'end': .8}, {'end': 4000}, {'target': 0}, {'available': 25}, {'url': 'file:///etc'},
                   {'request_id': 'x'}, {'cues': [{'start': 27, 'end': 29, 'text': 'Test'}]}):
        assert api.post(PATH, json={**BODY, **params}).status_code == 422
    assert api.post(PATH, json={**BODY, 'end': 30}).status_code == 400
    assert api.post(PATH.replace(SOURCE, 'missing'), json=BODY).status_code == 404
    api.app.state.studio_video_jobs['other'] = SOURCE, threading.Event()
    assert api.post(PATH, json=BODY).status_code == 409


def test_cancelled_request_stops_worker_before_unlocking_recording(client, monkeypatch):
    api, _ = client
    stopped = threading.Event()

    def wait(folder, start, end, stop, report):
        assert next(iter(api.app.state.studio_video_jobs.values())) == (SOURCE, stop)
        report(40, 'Reading frames')
        assert stop.wait(2)
        stopped.set()
        raise ImportCancelled()

    async def disconnected():
        return True

    monkeypatch.setattr(plan, 'scan', wait)
    request = SimpleNamespace(app=api.app, is_disconnected=disconnected)
    with pytest.raises(plan.HTTPException, match='stopped'):
        asyncio.run(plan.scene_plan(SOURCE, plan.SceneBrief(**BODY), request, plan.Response()))
    assert stopped.is_set()
    assert api.app.state.studio_video_jobs == {}
    assert api.app.state.studio_scene_scan is None


def test_picture_review_is_opt_in_excludes_sensitive_lines_and_recovers_from_worker_failure(client, monkeypatch):
    api, _ = client
    monkeypatch.setattr(plan, 'scan', lambda *args: [event(3), event(10), event(20)])
    monkeypatch.setattr(plan.vision, 'status', lambda store: 'ready')
    calls = []

    def compare(store, folder, rows, brief, stop, report):
        calls.append([row['id'] for row in rows])
        return {'1': 'unrelated', '2': 'match'}

    monkeypatch.setattr(plan.vision, 'compare', compare)
    body = {**BODY, 'brief': 'Export', 'cues': [{'start': 19, 'end': 21, 'text': PRIVATE}]}
    assert api.post(PATH, json=body).status_code == 200
    assert not calls
    first, second, last = api.post(PATH, json={**body, 'visual': True}).json()['items']
    assert calls == [[1, 2]] and first['flags'] == ['mismatch'] and not first['selected']
    assert second['visual'] == 'match' and second['selected']
    assert 'visual' not in last and 'privacy' in last['flags']

    def fail(*args):
        raise TimeoutError()

    monkeypatch.setattr(plan.vision, 'compare', fail)
    result = api.post(PATH, json={**body, 'visual': True}).json()
    assert 'could not verify' in result['notice']
    assert any(r['selected'] for r in result['items'])


def test_picture_pack_uses_only_the_pinned_download_and_project_local_path(client, monkeypatch):
    api, _ = client
    endpoint = '/api/studio/video/scene-vision'
    seen = []
    monkeypatch.setattr(plan.vision, 'status', lambda store: 'ready' if seen else 'projector')
    monkeypatch.setattr(plan.chat, '_download', lambda *args: seen.append(args))
    assert api.get(endpoint).json() == {'state': 'projector'}
    assert not seen
    assert api.post(endpoint+'/install').json() == {'state': 'ready'}
    (url, destination, size, digest, *_), = seen
    assert url == plan.vision.URL and destination == api.app.state.store.root/'chat/models/qwen3.5-0.8b-q4/mmproj-F16.gguf'
    assert size == 204987232 and digest == plan.vision.DIGEST


def test_installed_vision_worker_checks_real_pixels_in_a_separate_process(client):
    api, folder = client
    store = SimpleNamespace(root=Path(__file__).resolve().parents[2]/'data')
    executable = ffmpeg_tool('ffmpeg', required=False)
    if plan.vision.status(store) != 'ready' or not executable:
        pytest.skip('Optional local vision pack and FFmpeg required')
    run_process([
        executable, '-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:size=640x360:rate=10:duration=5',
        '-vf', "drawbox=x=140:y=95:w=360:h=140:color=blue:t=fill:enable='gte(t,2)'",
        '-vcodec', 'mpeg4', '-threads', '1', '-f', 'mp4', folder/'source.media',
    ])
    result = plan.vision.compare(store, folder, [{'id': 2, 'before': 1, 'after': 3}],
                                 'Show the blue rectangle appearing on a dark screen.', threading.Event(), lambda *_: None)
    assert result == {'2': 'match'}
    assert not list(folder.glob('vision-*'))

"""Exercise the host's private My Voices and job boundary with a fixture runtime."""

import json
from threading import Event
from types import SimpleNamespace

from fastapi.testclient import TestClient

from mymio_heart import akustia_extension, chat
from mymio_heart.app import create_app


ORIGIN = 'http://127.0.0.1:8765'
AUTH = {'Origin': ORIGIN, 'X-Mymio-Launchpad': '1'}
STUB = """
from .adapters import label

class Runtime:
    records_assignments = True
    vocal_gain_modes = True
    mix_remix_available = True
    pre_swap_pitch_available = True

    def __init__(self, home, ffmpeg):
        self.home = home
        home.mkdir(parents=True, exist_ok=True)
        self.rows = []
        self.ffmpeg = ffmpeg

    def set_ffmpeg(self, ffmpeg):
        self.ffmpeg = ffmpeg

    def catalog(self):
        return {'engines': {'music': {'ready': True, 'label': label}}, 'ffmpeg': bool(self.ffmpeg),
                'vocal_gain_modes': self.vocal_gain_modes,
                'mix_remix_available': self.mix_remix_available,
                'pre_swap_pitch_available': self.pre_swap_pitch_available}

    def jobs(self):
        return self.rows

    def import_upload(self, source, name):
        assert source.read_bytes() == b'input recording'
        assert name == 'song.wav'
        return {'id':'source', 'name':name, 'duration':10}

    async def submit(self, request, reference, *, reference_language=None, source_loader=None,
                     voice_details=None, youtube_details=None):
        if request.get('voice') == 'profile':
            assert reference.read_bytes() == b'approved take'
        (self.home / 'mix.wav').write_bytes(b'completed asset')
        row = {'id':'job1', 'kind':request['kind'], 'status':'completed',
               'language': request.get('language'), 'reference_language': reference_language,
               'accent_conversion': request.get('accent_conversion', False),
               'pre_swap_pitch': request.get('pre_swap_pitch'),
               'vocal_restoration': request.get('vocal_restoration'),
               'vocal_processing': request.get('vocal_processing'),
               'vocal_stages': request.get('vocal_stages'), 'youtube': source_loader is not None,
               'voice_details': voice_details, 'youtube_details': youtube_details,
               'artifacts':[{'name':'mix.wav', 'url':'/api/akustia/jobs/job1/assets/mix.wav'}]}
        self.rows.append(row)
        return row

    async def submit_singer_replacement(self, identifier, takes, pitches=None, pitch_sources=None,
                                        version_name='', voice_details=None, base_version_id=None,
                                        processing_settings=None):
        return {'id': 'replacement', 'split': identifier, 'assignments': sorted(takes),
                'valid': all(path.read_bytes() == b'approved take' for path in takes.values()),
                'pitch_sources': pitch_sources, 'voice_details': voice_details, 'base_version_id': base_version_id,
                'vocal_processing': processing_settings}

    async def rerun_split(self, identifier, stage, options, restoration):
        return {'id': 'rerun', 'split': identifier, 'stage': stage, 'options': options, 'restoration': restoration}

    async def recover_job(self, identifier, resume, source_factory=None, *, restart_stage=False):
        return {'id': 'recovered', 'previous': identifier, 'resume': resume, 'restart_stage': restart_stage}

    async def submit_remix(self, identifier, settings, stem, version_name):
        return {'kind': 'remix', 'parent_job_id': identifier, 'mix_settings': settings,
                'stem': stem, 'version_name': version_name}

    async def submit_pre_swap_pitch(self, identifier, adjustment, settings, version_name):
        return {'parent_job_id': identifier, 'pre_swap_pitch': adjustment, 'mix_settings': settings,
                'version_name': version_name}

    async def setup(self, engine, device):
        return {'id':'setup1', 'kind':'setup', 'engine':engine, 'device':device, 'status':'queued'}

    async def cancel(self, identifier):
        return {'id':identifier, 'status':'cancelled'}

    def asset(self, identifier, name):
        if identifier != 'job1' or name != 'mix.wav':
            raise FileNotFoundError(name)
        return self.home / name

    async def close(self):
        pass
"""


def install_fixture(app, root):
    package = root / 'extensions/akustia/package'
    (package / 'site').mkdir(parents=True)
    (package / 'backend').mkdir()
    (package / 'site/index.html').write_text('Akustia fixture', encoding='utf-8')
    (package / 'site/studio.js').write_text('export const fixture = true;', encoding='utf-8')
    (package / 'backend/akustia_runtime.py').write_text(STUB, encoding='utf-8')
    (package / 'backend/adapters.py').write_text('label = "fixture engine"', encoding='utf-8')
    app.state.extensions.active['akustia'] = ('0.1.0', package / 'site')


def test_song_prompt_refinement_is_explicit_local_and_preserves_the_brief(tmp_path, monkeypatch):
    model_id = 'qwen3-1.7b-q4'
    payload = {'topic': 'Święta <pod Tatrami>', 'language': 'pl',
               'genres': ['Carpathian folk', 'UK drill'], 'prompt': 'Raw white voice, no solo vocals'}
    calls = []

    async def infer(store, messages, mode, max_tokens, temperature, timeout, *, cancelled):
        assert mode == 'music-reprompt'
        assert (max_tokens, temperature, timeout) == (384, .2, 60)
        assert not cancelled.is_set()
        selection = chat._inference_selection.get()
        assert selection['selected_model_id'] == model_id
        assert selection['language'] == 'pl' and selection['explicit_user_request'] is True
        assert messages[0]['role'] == 'system' and messages[1]['role'] == 'user'
        assert '<' not in messages[1]['content']
        assert json.loads(messages[1]['content']) == {**payload, 'language': 'Polish'}
        calls.append(mode)
        return {'text': json.dumps({'tags': ['drawn-out fiddle notes', 'subtle 808 slide',
                                             'Close  female harmony', 'close female harmony']})}

    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, '0.3.20'))
    monkeypatch.setattr(chat, '_ready', lambda store, model: model['id'] == model_id)
    monkeypatch.setattr(chat, '_infer', infer)
    app = create_app(tmp_path)
    endpoint = '/api/akustia/song-prompt/refine'
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        catalog = client.get('/api/akustia/catalog').json()
        model = catalog['song_prompt_refinement']
        assert model == {'ready': True, 'model': 'Qwen3 1.7B - Balanced', 'setup_url': '/live/streamer/?tab=chat'}
        assert not calls
        assert client.post(endpoint, json=payload).status_code == 403
        assert client.post(endpoint, json=payload, headers={**AUTH, 'Origin': 'https://example.org'}).status_code == 403
        response = client.post(endpoint, json=payload, headers=AUTH)
        assert response.status_code == 200
        assert response.json() == {'tags': ['drawn-out fiddle notes', 'subtle 808 slide', 'Close female harmony'],
                                   'model': model['model']}
        assert calls == ['music-reprompt']
        assert client.get('/api/akustia/jobs').json() == {'jobs': []}


def test_song_prompt_refinement_checks_inputs_model_and_bounded_output(tmp_path, monkeypatch):
    payload = {'topic': 'A cold evening', 'language': 'en', 'genres': ['Folk'], 'prompt': 'close harmonies'}
    model_ready, output = False, None
    calls = []

    async def infer(*args, **kwargs):
        calls.append(1)
        if isinstance(output, Exception):
            raise output
        return {'text': output}

    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, '0.3.20'))
    monkeypatch.setattr(chat, '_ready', lambda store, model: model_ready)
    monkeypatch.setattr(chat, '_infer', infer)
    app = create_app(tmp_path)
    endpoint = '/api/akustia/song-prompt/refine'
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').json()['song_prompt_refinement']['ready'] is False
        assert client.post(endpoint, json=payload, headers=AUTH).status_code == 409
        model_ready = True
        for changes in ({'topic': ' '}, {'topic': 'x' * 361}, {'language': 'auto'}, {'genres': []},
                        {'genres': ['Folk', ' folk ', 'Drill']}, {'genres': list('ABCDEF')},
                        {'genres': ['a' * 121]}, {'prompt': 'x' * 1201}, {'model': 'other'}):
            assert client.post(endpoint, json={**payload, **changes}, headers=AUTH).status_code == 422
        assert not calls
        for output in ('not JSON', '{"tags":["fiddle", "short reverb", "70 BPM"]}',
                       json.dumps({'tags': ['fiddle', 'short reverb', 'x' * 61]}),
                       json.dumps({'tags': [f'tag {i}' for i in range(9)]}),
                       '{"tags":["fiddle", "reverb", "fiddle"]}'):
            assert client.post(endpoint, json=payload, headers=AUTH).status_code == 502
        output = RuntimeError('Internal runtime path')
        response = client.post(endpoint, json=payload, headers=AUTH)
        assert response.status_code == 409 and 'Internal runtime path' not in response.text
        output = '{"tags":["fiddle", "short reverb", "open white voice"]}'
        response = client.post(endpoint, json={**payload, 'genres': ['a' * 120]}, headers=AUTH)
        assert response.status_code == 200


def test_jobs_loads_older_renders_when_runtime_supports_pages(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/jobs').json() == {'jobs': []}
        runtime = app.state.akustia.runtime

        def page(before):
            return {'jobs': [{'id': 'older' if before else 'latest'}],
                    'next_cursor': None if before else 'latest', 'queue_positions_available': True}

        runtime.job_page = page
        assert client.get('/api/akustia/jobs').json()['next_cursor'] == 'latest'
        response = client.get('/api/akustia/jobs', params={'before': 'latest'})
        assert response.json() == {'jobs': [{'id': 'older'}],
                                   'next_cursor': None, 'queue_positions_available': True}


def test_quick_video_browses_mixes_and_forwards_validated_motion(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/video-sources').status_code == 404
        runtime = app.state.akustia.runtime
        runtime.quick_video_motion = True

        def sources(query, before):
            assert (query, before) == ('Próba', 'older')
            return {'mixes': [{'jobId': 'mix1', 'name': 'mix.wav', 'label': 'Próba'}], 'nextCursor': None}

        async def video(images, mode, position, transition, upload_id, job_id, stem, **options):
            assert len(images) == 1
            assert (mode, position, transition, upload_id, job_id, stem) == (
                'artwork', 'top-right', 'dip-black', None, 'mix1', 'mix.wav')
            return options

        runtime.video_sources = sources
        runtime.submit_video = video
        response = client.get('/api/akustia/video-sources', params={'q': 'Próba', 'before': 'older'})
        assert response.json()['mixes'][0]['label'] == 'Próba'
        assert response.headers['cache-control'] == 'no-store'
        route = '/api/akustia/videos'
        body = {'mode': 'artwork', 'position': 'top-right', 'transition': 'dip-black', 'job_id': 'mix1',
                'name': 'mix.wav', 'motion': 'bounce', 'motion_speed': 'fast', 'bounce_size': '18',
                'background': '#191F2C', 'aspect': 'square', 'version_name': 'Motion preview'}
        files = {'images': ('cover.png', b'prepared png', 'image/png')}
        response = client.post(route, data=body, files=files, headers=AUTH)
        assert response.status_code == 202, response.text
        assert response.json() == {'image_names': ['cover.png'], 'motion': 'bounce', 'motion_speed': 'fast',
                                   'bounce_size': 18, 'background': '#191F2C', 'aspect': 'square',
                                   'version_name': 'Motion preview'}
        for invalid in ({'bounce_size': '5'}, {'motion': 'unsupported'}, {'background': 'unsafe;1'}):
            assert client.post(route, data={**body, **invalid}, files=files, headers=AUTH).status_code == 422
        assert client.post(route, data=body, files=files).status_code == 403


def test_quick_video_lyrics_authorization_timing_and_marker(tmp_path, monkeypatch):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').status_code == 200
        runtime = app.state.akustia.runtime
        runtime.lyric_video_available = True
        transcribe = object()
        monkeypatch.setattr(akustia_extension, '_lyric_recognizer', lambda *_: (transcribe, 'whisper-base'))

        async def timing(job_id, name, lyrics, language, recognize, model):
            assert (job_id, name, lyrics, language, recognize, model) == (
                'song', 'mix.wav', 'Zażółć gęślą', 'pl', transcribe, 'whisper-base')
            return {'id': 'timing', 'status': 'queued'}

        runtime.submit_lyric_timing = timing
        runtime.lyric_timing_status = lambda identifier: {'id': identifier, 'status': 'completed', 'lines': []}
        body = {'job_id': 'song', 'name': 'mix.wav', 'lyrics': 'Zażółć gęślą', 'language': 'pl'}
        assert client.post('/api/akustia/lyric-timing', json=body).status_code == 403
        queued = client.post('/api/akustia/lyric-timing', json=body, headers=AUTH)
        assert queued.status_code == 202, queued.text
        status = client.get('/api/akustia/lyric-timing/' + queued.json()['id'])
        assert status.json()['status'] == 'completed'
        assert status.headers['cache-control'] == 'no-store'

        async def video(*args, **options):
            assert options['lyrics'] == {'lines': [{'text': 'Zażółć gęślą'}]}
            assert options['lyric_marker'] == b'prepared png'
            return {'id': 'video'}

        runtime.submit_video = video
        images = {'images': ('cover.png', b'prepared png', 'image/png'),
                  'lyric_marker': ('marker.png', b'prepared png', 'image/png')}
        form = {'job_id': 'song', 'name': 'mix.wav'}
        for invalid in ('null', '[1]', 'broken json'):
            assert client.post('/api/akustia/videos', data={**form, 'lyrics': invalid},
                               files=images, headers=AUTH).status_code == 422
        rendered = client.post('/api/akustia/videos',
                               data={**form, 'lyrics': json.dumps({'lines': [{'text': 'Zażółć gęślą'}]})},
                               files=images, headers=AUTH)
        assert rendered.status_code == 202, rendered.text


def test_quick_video_validates_reactive_options_and_supports_solid_background(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').status_code == 200
        runtime = app.state.akustia.runtime
        runtime.quick_video_motion = True
        route = '/api/akustia/videos'
        source = {'upload_id': 'track', 'mode': 'artwork'}
        effect = {'visualizer': 'circle', 'visualizer_palette': 'sunset',
                  'visualizer_position': 'middle', 'background_only': 'true'}

        def post(values, artwork=True):
            files = {key: (None, value) for key, value in values.items()}
            if artwork:
                files['images'] = ('art.png', b'prepared artwork', 'image/png')
            return client.post(route, files=files, headers=AUTH)

        assert post({**source, 'motion': 'audio-reactive'}).status_code == 409
        assert post({**source, **effect}, artwork=False).status_code == 409
        runtime.quick_video_reactive = True
        legacy_palettes = ['ice', 'sunset', 'mint', 'white']
        assert client.get('/api/akustia/catalog').json()['quick_video_palette_options'] == legacy_palettes
        assert post({**source, **effect, 'visualizer_palette': 'spectrum'}, artwork=False).status_code == 409
        runtime.quick_video_palettes = (*legacy_palettes, 'spectrum', 'aurora', 'ember', 'unknown')
        assert client.get('/api/akustia/catalog').json()['quick_video_palette_options'] == [
            *legacy_palettes, 'spectrum', 'aurora', 'ember',
        ]

        async def video(images, mode, position, transition, upload_id, job_id, stem, **options):
            assert upload_id == 'track' and not job_id and not stem
            return {'image_count': len(images), **options}

        runtime.submit_video = video
        response = post({**source, **effect}, artwork=False)
        assert response.status_code == 202, response.text
        assert response.json() == {'image_count': 0, 'image_names': [], 'visualizer': 'circle',
                                   'visualizer_palette': 'sunset', 'visualizer_position': 'middle',
                                   'background_only': True}
        for palette in ('spectrum', 'aurora', 'ember'):
            response = post({**source, **effect, 'visualizer_palette': palette}, artwork=False)
            assert response.status_code == 202, response.text
            assert response.json()['visualizer_palette'] == palette
        response = post({**source, 'motion': 'audio-reactive', 'audio_motion_strength': '73'})
        assert response.status_code == 202, response.text
        assert response.json()['audio_motion_strength'] == 73
        for invalid in ({'visualizer': 'none'}, {'visualizer_palette': '#123456'}, {'visualizer_position': 'left'},
                        {'audio_motion_strength': '101'}, {'background_only': 'false'}):
            assert post({**source, **effect, **invalid}, artwork=False).status_code == 422


def test_youtube_loader_preserves_actual_excerpt_for_the_recipe(tmp_path, monkeypatch):
    from mymio_heart import voice_import_runtime, voice_import_source

    executable = tmp_path / 'python.exe'
    executable.touch()
    master = tmp_path / 'source.wav'
    url = 'https://www.youtube.com/watch?v=DQ5WqbM6ybY'
    monkeypatch.setattr(voice_import_runtime, 'downloader_python', lambda _: executable)
    monkeypatch.setattr(voice_import_source, 'inspect_youtube',
                        lambda *_args, **_kw: {'suggested_start': 11, 'duration': 38, 'title': 'Próba wokalu'})

    def acquire(_python, _source, _folder, start, end, **_kw):
        assert (start, end) == (11, 38)
        return {'master_path': str(master), 'duration': 27, 'private_data': 'not part of the record'}

    monkeypatch.setattr(voice_import_source, 'acquire_master', acquire)
    info = akustia_extension.YouTubeSource(url=url)
    for capability in (False, True):
        loader = akustia_extension._runtime_youtube_loader(
            SimpleNamespace(records_source_metadata=capability), None, info)
        result = loader(tmp_path, lambda *_: None, Event())
        if capability:
            assert result == (master, {'title': 'Próba wokalu', 'start': 11, 'end': 38,
                                       'duration': 27, 'video_duration': 38})
        else:
            assert result == master


def test_installed_akustia_uses_only_the_selected_private_recording(tmp_path, monkeypatch):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        assert client.get('/api/akustia/catalog').status_code == 404
        install_fixture(app, tmp_path)

        store = app.state.store
        good = store.file('references', 'take', 'wav')
        pending = store.file('references', 'later', 'wav')
        elsewhere = tmp_path / 'outside.wav'
        prepared = tmp_path / 'reference-preparation' / 'balanced.wav'
        prepared.parent.mkdir()
        prepared.write_bytes(b'approved take')
        good.write_bytes(b'original take')
        pending.write_bytes(b'unconfirmed voice')
        elsewhere.write_bytes(b'outside library')
        store.data['references'] = [
            {'id': 'take', 'path': str(prepared), 'original_path': str(good), 'duration': 6, 'language_id': 'pl',
             'speech_type': 'narration', 'provenance': {'kind': 'voice-import',
                'source_url': 'https://youtu.be/DQ5WqbM6ybY', 'source_start': 18, 'source_end': 24,
                'source_cleanup': {'model_id': 'internal-tool'}}},
            {'id': 'later', 'path': str(pending), 'duration': 12},
            {'id': 'elsewhere', 'path': str(elsewhere), 'duration': 10},
        ]
        store.data['profiles'] = [{
            'id': 'voice', 'name': 'My recording', 'reference_id': 'take', 'pending_speaker_references': ['later'],
            'samples': [{'reference_id': 'take', 'label': 'Dry take', 'emotion': 'calm'},
                        {'reference_id': 'later'}, {'reference_id': 'elsewhere'}],
        }]

        assert client.get('/live/akustia/').text == 'Akustia fixture'
        for path in ('/live/akustia/', '/live/akustia/studio.js'):
            response = client.get(path)
            assert response.headers['Cache-Control'] == 'no-cache'
            cached = client.get(path, headers={'If-None-Match': response.headers['ETag']})
            assert cached.status_code == 304
            assert cached.headers['Cache-Control'] == 'no-cache'
        catalog = client.get('/api/akustia/catalog').json()
        assert catalog['engines']['music']['label'] == 'fixture engine'
        assert catalog['vocal_languages'] == ['en', 'pl', 'de', 'fr', 'it', 'sv', 'es']
        assert catalog['profiles'] == [{
            'id': 'voice', 'name': 'My recording',
            'samples': [{'id': 'take', 'label': 'Dry take', 'duration': 6, 'language': 'pl'}],
        }]
        uploaded = client.post('/api/akustia/uploads', files={'audio': ('song.wav', b'input recording')}, headers=AUTH)
        assert uploaded.status_code == 201 and uploaded.json()['id'] == 'source'
        request = {'kind': 'vocals', 'voice': 'profile', 'profile_id': 'voice', 'source_id': 'source',
                   'rights_confirmed': True, 'reference_id': 'take'}
        assert client.post('/api/akustia/jobs', json=request).status_code == 403
        assert client.post('/api/akustia/jobs', json={**request, 'reference_id': 'elsewhere'}, headers=AUTH).status_code == 422
        youtube = {'kind': 'split', 'rights_confirmed': True,
                   'youtube': {'url': 'https://youtu.be/DQ5WqbM6ybY', 'start': 0, 'end': 4}}
        monkeypatch.setattr(akustia_extension, '_youtube_loader', lambda _, source: lambda *_: source)
        youtube_job = client.post('/api/akustia/jobs', json=youtube, headers=AUTH).json()
        assert youtube_job['youtube']
        assert youtube_job['youtube_details'] == {'url': 'https://www.youtube.com/watch?v=DQ5WqbM6ybY',
                                                 'start': 0.0, 'end': 4.0}
        assert client.post('/api/akustia/jobs', json={**youtube, 'source_id': 'file'}, headers=AUTH).status_code == 422
        assert client.post('/api/akustia/jobs', json={**youtube, 'rights_confirmed': False}, headers=AUTH).status_code == 422
        assignment = {'singer': 'singer-01.wav', 'profile_id': 'voice', 'reference_id': 'take'}
        replacement_request = {'split_id': 'job1', 'assignments': [assignment], 'rights_confirmed': True}
        assert client.post('/api/akustia/singer-replacements', json=replacement_request).status_code == 403
        assert client.post('/api/akustia/singer-replacements', json=replacement_request, headers=AUTH).json()['valid']
        shared = {**assignment, 'singer': 'singers-shared.wav', 'pitch_job_id': 'saved-pitch'}
        response = client.post('/api/akustia/singer-replacements',
                               json={**replacement_request, 'assignments': [shared]}, headers=AUTH)
        assert response.status_code == 202
        assert response.json()['pitch_sources'] == {'singers-shared.wav': 'saved-pitch'}
        saved_voice = response.json()['voice_details']['singers-shared.wav']
        assert saved_voice['profile_name'] == 'My recording' and saved_voice['recording_label'] == 'Dry take'
        assert saved_voice['emotion'] == 'calm' and saved_voice['speech_type'] == 'narration'
        assert saved_voice['origin'] == {'kind': 'youtube', 'url': 'https://www.youtube.com/watch?v=DQ5WqbM6ybY',
                                         'start': 18, 'end': 24}
        assert not {'path', 'provenance', 'source_cleanup'} & saved_voice.keys()
        follow_up = {**replacement_request, 'base_version_id': 'starting-mix'}
        assert client.post('/api/akustia/singer-replacements', json=follow_up,
                           headers=AUTH).json()['base_version_id'] == 'starting-mix'
        rerun_url = '/api/akustia/jobs/job1/rerun-split'
        rerun = {'stage': 'restoration', 'vocal_restoration': 'apollo', 'singer_split': {'min_turn': .05}}
        assert client.post(rerun_url, json=rerun).status_code == 403
        response = client.post(rerun_url, json=rerun, headers=AUTH)
        assert response.status_code == 202
        assert response.json()['options']['min_turn'] == .05
        assert response.json()['restoration'] == 'apollo'
        recovery_url = '/api/akustia/jobs/job1/recover'
        assert client.post(recovery_url, json={'mode': 'resume'}).status_code == 403
        assert client.post(recovery_url, json={'mode': 'start'}, headers=AUTH).status_code == 422
        for mode in ('resume', 'retry', 'stage'):
            response = client.post(recovery_url, json={'mode': mode}, headers=AUTH)
            assert response.status_code == 202
            assert response.json()['resume'] == (mode == 'resume')
            assert response.json()['restart_stage'] == (mode == 'stage')
        wrong_take = {**replacement_request, 'assignments': [{**assignment, 'reference_id': 'elsewhere'}]}
        assert client.post('/api/akustia/singer-replacements', json=wrong_take, headers=AUTH).status_code == 422
        job = client.post('/api/akustia/jobs', json=request, headers=AUTH)
        assert job.status_code == 202
        assert job.json()['vocal_restoration'] is None  # The installed runtime supplies its own default.
        balanced = client.post('/api/akustia/jobs', json={**request, 'vocal_restoration': 'mossformer-sr'}, headers=AUTH)
        assert balanced.status_code == 202
        assert balanced.json()['vocal_restoration'] == 'mossformer-sr'
        stages = {'high_pass': False, 'dereverb': False, 'denoise': True, 'low_pass': True, 'restore': False}
        staged = client.post('/api/akustia/jobs', json={**request, 'vocal_stages': stages}, headers=AUTH)
        assert staged.status_code == 202 and staged.json()['vocal_stages'] == stages
        invalid = client.post('/api/akustia/jobs', json={**request, 'vocal_stages': {'restore': 'no'}}, headers=AUTH)
        assert invalid.status_code == 422
        assert client.post('/api/akustia/jobs', json={**request, 'vocal_restoration': 'storm'},
                           headers=AUTH).json()['vocal_restoration'] == 'storm'
        assert client.post('/api/akustia/jobs', json={**request, 'vocal_restoration': 'other'},
                           headers=AUTH).status_code == 422
        options = {'auto_gain': True, 'gain_rider': True, 'rider_range_db': 5, 'dynamics': False}
        processed = client.post('/api/akustia/jobs', json={**request, 'vocal_processing': options}, headers=AUTH)
        assert processed.status_code == 202
        assert processed.json()['vocal_processing'] == {**options, 'auto_gain_mode': 'manual', 'auto_gain_lufs': -18}
        modes = {**options, 'auto_gain_mode': 'automatic', 'gain_rider_mode': 'manual', 'rider_target_dbfs': -20}
        expected = {**modes, 'auto_gain_lufs': -18}
        for endpoint, params in (('/api/akustia/jobs', request), ('/api/akustia/singer-replacements', replacement_request)):
            rendered = client.post(endpoint, json={**params, 'vocal_processing': modes}, headers=AUTH)
            assert rendered.status_code == 202
            assert rendered.json()['vocal_processing'] == expected
        for invalid in ({'auto_gain': 'true'}, {'rider_range_db': 7}, {'rider_target_dbfs': -50},
                        {'auto_gain_mode': 'quick'}, {'gain_rider': True, 'gain_rider_mode': 'manual'}):
            result = client.post('/api/akustia/jobs', json={**request, 'vocal_processing': invalid}, headers=AUTH)
            assert result.status_code == 422
        assert client.get('/api/akustia/jobs').json()['jobs'][0]['id'] == job.json()['id']
        assert client.get('/api/akustia/jobs/job1/assets/mix.wav').content == b'completed asset'
        assert 'attachment' in client.get('/api/akustia/jobs/job1/assets/mix.wav?download=true').headers['content-disposition']
        assert client.get('/api/akustia/jobs/job1/assets/other.wav').status_code == 404
        assert client.get('/live/akustia/backend/adapters.py').status_code == 404
        assert client.post('/api/akustia/engines/ace-step/setup', json={'device': 'cpu'}, headers=AUTH).status_code == 202
        separation_setup = client.post('/api/akustia/engines/bs-roformer/setup', json={'device': 'auto'}, headers=AUTH)
        assert separation_setup.status_code == 202 and separation_setup.json()['engine'] == 'bs-roformer'
        cleanup_setup = client.post('/api/akustia/engines/frcrn/setup', json={'device': 'cpu'}, headers=AUTH)
        assert cleanup_setup.status_code == 202 and cleanup_setup.json()['engine'] == 'frcrn'
        for engine in ('apollo', 'storm'):
            restored_setup = client.post(f'/api/akustia/engines/{engine}/setup', json={'device': 'cpu'}, headers=AUTH)
            assert restored_setup.status_code == 202 and restored_setup.json()['engine'] == engine
        assert client.post('/api/akustia/engines/demucs/setup', json={'device': 'cpu'}, headers=AUTH).status_code == 422
        assert client.post('/api/akustia/engines/seed-vc-accent/setup', json={'device': 'cpu'}, headers=AUTH).status_code == 202
        replacement = {**request, 'kind': 'replace', 'language': 'pl'}
        ordinary = client.post('/api/akustia/jobs', json=replacement, headers=AUTH).json()
        assert ordinary['language'] is None and ordinary['reference_language'] is None
        accent = {**replacement, 'accent_conversion': True}
        opted_in = client.post('/api/akustia/jobs', json=accent, headers=AUTH)
        assert opted_in.status_code == 202
        assert opted_in.json()['accent_conversion'] is True
        assert opted_in.json()['language'] == opted_in.json()['reference_language'] == 'pl'
        for change in ({'language': 'fr'}, {'accent_conversion': 'true'}, {'kind': 'vocals'},
                       {'reference_language': 'pl'}, {'replacement_id': 'upload'}):
            assert client.post('/api/akustia/jobs', json={**accent, **change}, headers=AUTH).status_code == 422
        assert client.post('/api/akustia/jobs/job1/cancel', headers=AUTH).json()['status'] == 'cancelled'
        assert 'akustia' not in store.data

        prepared.unlink()
        assert akustia_extension._select_reference(store, 'voice', 'take') == (good, 'pl')


def test_vocal_language_reaches_singing_but_not_other_workflows(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        body = {'kind': 'vocals', 'prompt': 'A warm solo singer'}
        for language in ('en', 'pl', 'de', 'fr', 'it', 'sv', 'es'):
            result = client.post('/api/akustia/jobs', json={**body, 'language': language}, headers=AUTH)
            assert result.status_code == 202
            assert result.json()['language'] == language
        assert client.post('/api/akustia/jobs', json={**body, 'language': 'bad'}, headers=AUTH).status_code == 422
        for changes in ({'language': 'auto'}, {'kind': 'music', 'instrumental': True, 'language': 'pl'},
                        {'source_id': 'guide', 'language': 'de'}, {'kind': 'replace', 'language': 'fr'}):
            result = client.post('/api/akustia/jobs', json={**body, **changes}, headers=AUTH)
            assert result.status_code == 202
            assert result.json()['language'] is None


def test_akustia_remix_validates_and_forwards_mix_settings(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').json()['mix_remix_available']
        settings = {'vocal_gain_db': -2, 'backing_gain_db': -6, 'vocal_eq_compression': 'aggressive',
                    'vocal_reverb': 'spacy', 'mix_pitch': 2.5}
        body = {**settings, 'stem': 'dry-vocals.wav', 'version_name': 'Second mix'}
        route = '/api/akustia/jobs/job1/remix'
        assert client.post(route, json=body).status_code == 403
        for invalid in ({'mix_pitch': 13}, {'vocal_reverb': 'huge'}, {'vocal_gain_db': -31}):
            assert client.post(route, json={**body, **invalid}, headers=AUTH).status_code == 422
        response = client.post(route, json=body, headers=AUTH)
        assert response.status_code == 202
        assert response.json() == {'kind': 'remix', 'parent_job_id': 'job1', 'mix_settings': settings,
                                   'stem': 'dry-vocals.wav', 'version_name': 'Second mix'}


def test_pre_swap_pitch_retake_validates_pitch_and_only_forwards_explicit_mix_controls(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').json()['pre_swap_pitch_available']
        route = '/api/akustia/jobs/job1/pre-swap-pitch'
        payload = {'pre_swap_pitch': -2.5, 'vocal_gain_db': -3, 'version_name': 'Lower voice'}
        assert client.post(route, json=payload).status_code == 403
        assert client.post(route, json={**payload, 'pre_swap_pitch': 13}, headers=AUTH).status_code == 422
        result = client.post(route, json=payload, headers=AUTH)
        assert result.status_code == 202
        assert result.json() == {'parent_job_id': 'job1', 'pre_swap_pitch': -2.5,
                                 'mix_settings': {'vocal_gain_db': -3.0}, 'version_name': 'Lower voice'}
        unsupported = {'kind': 'music', 'pre_swap_pitch': 2.5}
        assert client.post('/api/akustia/jobs', json=unsupported, headers=AUTH).status_code == 422


def test_new_ffmpeg_is_applied_to_the_open_workspace(monkeypatch, tmp_path):
    binary = tmp_path / 'ffmpeg'
    monkeypatch.setattr(akustia_extension, 'ffmpeg_tool',
                        lambda *_args, **_kwargs: str(binary) if binary.exists() else None)
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        catalog = client.get('/api/akustia/catalog').json()
        assert catalog['ffmpeg_available'] is catalog['ffmpeg'] is False
        runtime = app.state.akustia.runtime

        binary.touch()
        catalog = client.get('/api/akustia/catalog').json()
        assert catalog['ffmpeg_available'] is catalog['ffmpeg'] is True
        assert app.state.akustia.runtime is runtime
        assert runtime.ffmpeg == str(binary)


def test_installed_update_blocks_new_jobs_on_the_old_worker(monkeypatch, tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').json()['restart_required'] is False
        assert client.post('/api/akustia/jobs', json={'kind': 'music'}, headers=AUTH).status_code == 202

        published = tmp_path / 'extensions/akustia/updated/site'
        monkeypatch.setattr(app.state.extensions, 'published', lambda _name: ('0.2.0', published))
        assert client.get('/api/akustia/catalog').json()['restart_required'] is True
        assert client.get('/api/akustia/jobs').json()['jobs'][0]['id'] == 'job1'
        blocked = client.post('/api/akustia/jobs', json={'kind': 'music'}, headers=AUTH)
        assert blocked.status_code == 409 and 'Restart Mymio' in blocked.json()['detail']
        assert client.post('/api/akustia/jobs/job1/cancel', headers=AUTH).status_code == 200

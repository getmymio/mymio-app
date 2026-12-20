"""Exercise the host's private My Voices and job boundary with a fixture runtime."""

import json
from threading import Event
from types import SimpleNamespace

import pytest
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
    remix_available = True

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

    async def submit_transform(self, kind, sources, settings, version_name=''):
        return {'id': 'transform', 'kind': kind, 'sources': sources, 'settings': settings, 'version_name': version_name}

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


def test_compatible_wav_download_uses_the_owned_artifact_and_cleans_temp_files(tmp_path, monkeypatch):
    app = create_app(tmp_path)
    url = '/api/akustia/jobs/job1/assets/mix.wav'
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').status_code == 200
        runtime = app.state.akustia.runtime
        (runtime.home / 'mix.wav').write_bytes(b'original')
        assert client.get(url + '?pcm=16').status_code == 422

        def export(source, destination, stop):
            assert source.read_bytes() == b'original'
            assert not stop.is_set()
            destination.write_bytes(b'converted')

        monkeypatch.setattr(runtime, 'work', runtime.home, raising=False)
        monkeypatch.setattr(runtime, 'export_pcm16', export, raising=False)
        response = client.get(url + '?pcm=16')
        assert response.status_code == 200
        assert response.content == b'converted'
        assert response.headers['content-disposition'] == 'attachment; filename="mix-16-bit.wav"'
        assert not list(runtime.work.glob('pcm16-download-*'))
        assert client.get(url).content == b'original'
        assert client.get(url + '?pcm=20').status_code == 422
        assert client.get('/api/akustia/jobs/unavailable/assets/mix.wav?pcm=16').status_code == 404


def test_streamed_audio_upload_stops_at_the_body_limit(tmp_path, monkeypatch):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        monkeypatch.setattr(akustia_extension, 'UPLOAD_LIMIT', len(b'input recording'))
        url = '/api/akustia/uploads?filename=song.wav'
        headers = {**AUTH, 'Content-Type': 'application/octet-stream'}
        assert client.post(url, content=iter([b'input ', b'recording']), headers=headers).json()['id'] == 'source'
        assert client.post(url, content=iter([b'input ', b'recording', b'extra']), headers=headers).status_code == 413
        assert not list(app.state.akustia.home.glob('input-*'))


def test_youtube_audio_uses_the_owned_upload_and_preview_boundary(tmp_path, monkeypatch):
    app = create_app(tmp_path)
    path = '/api/akustia/uploads/youtube'
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').json()['youtube_upload_available'] is False
        runtime = app.state.akustia.runtime
        runtime.youtube_upload_available = True
        identifier = '1' * 32
        audio = tmp_path / 'prepared.wav'
        audio.write_bytes(b'RIFFtest')
        calls = []

        def youtube_loader(store, selection, *, keep_metadata=False):
            assert keep_metadata and selection.start == 25 and selection.end == 32
            assert selection.url == 'https://www.youtube.com/watch?v=DQ5WqbM6ybY'
            return lambda *_: (audio, {'title': 'Example'})

        def import_youtube(selection, load, stop):
            calls.append(selection)
            assert load(tmp_path, stop)[0] == audio
            return {'id': identifier, 'name': 'Example', 'duration': 7}

        def preview(requested):
            if requested != identifier:
                raise FileNotFoundError
            return audio

        monkeypatch.setattr(akustia_extension, '_youtube_loader', youtube_loader)
        runtime.import_youtube_upload = import_youtube
        runtime.uploaded_audio = preview
        body = {'url': 'https://youtu.be/DQ5WqbM6ybY?t=25', 'end': 32}
        assert client.post(path, json=body).status_code == 403
        assert client.post(path, json={'url': 'https://example.com/listen'}, headers=AUTH).status_code == 422
        assert not calls
        prepared = client.post(path, json=body, headers=AUTH)
        assert prepared.status_code == 201
        assert len(calls) == 1
        response = client.get(prepared.json()['url'], headers={'Range': 'bytes=0-3'})
        assert response.status_code == 206 and response.content == b'RIFF'
        assert response.headers['content-type'] == 'audio/wav'
        assert client.get('/api/akustia/uploads/missing/audio').status_code == 404


def test_music_conditioning_respects_the_local_boundary_and_passes_only_declared_controls(tmp_path, monkeypatch):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').json()['conditioning_available'] is False
        runtime = app.state.akustia.runtime
        runtime.conditioning_available = True
        runtime.lrc_available = True
        calls = []
        expanded = {'caption': 'Soft folk fiddle and close harmonies', 'tags': ['folk fiddle', 'harmony'],
                    'lyrics': '[Chorus]\nStary las\nWita nas', 'provider': {'kind': 'ace_expand'}}

        def expand_prompt(prompt, lyrics, musical, cancelled):
            assert not cancelled.is_set()
            assert musical['bpm'] == 117 and musical['language'] == 'pl'
            assert musical['_workflow'] == 'music' and musical['_rewrite_seed'] == 0
            calls.append(('expand', prompt, lyrics))
            return expanded

        def format_caption(prompt, lyrics, musical, cancelled):
            calls.append(('format', prompt, lyrics))
            return {'caption': 'Gentle folk strings', 'provider': {'kind': 'ace_format'}}

        def preview(workflow, prompt, lyrics, options, *, rewrite_result=None, **kwargs):
            rewrite = rewrite_result or {}
            return {'caption': rewrite.get('caption', prompt), 'lyrics': rewrite.get('lyrics', lyrics),
                    'tags': rewrite.get('tags', ['folk fiddle']), 'metadata': options['musical'],
                    'rewrite_state': 'expanded' if 'lyrics' in rewrite else 'formatted'}

        async def submit(spec, reference, **options):
            return {'spec': spec, 'rewrite': options.get('rewrite_result')}

        monkeypatch.setattr(chat, '_infer', lambda *a, **kw: pytest.fail('Unexpected chat inference'))
        runtime.engines = SimpleNamespace(formatter_available=lambda: True, rewrite_music_caption=format_caption,
                                          expand_music_prompt=expand_prompt)
        runtime.preview_conditioning = preview
        runtime.submit = submit
        settings = {'rewrite_mode': 'creative_expand', 'musical': {'bpm': 117, 'language': 'pl'},
                    'inference': {'seed': 0, 'guidance_scale': 1.5}}
        path = '/api/akustia/conditioning/preview'
        request = {'workflow': 'music', 'prompt': 'folk fiddle', 'lyrics': '[Chorus]\nStary las', 'conditioning': settings}
        assert client.post(path, json=request).status_code == 403
        assert not calls
        previewed = client.post(path, json=request, headers=AUTH)
        assert previewed.status_code == 200
        assert previewed.json()['musical'] == {'bpm': 117, 'language': 'pl'}
        assert previewed.json()['rewrite_status'] == 'expanded'
        assert previewed.json()['rewritten'] == {key: expanded[key] for key in ('caption', 'lyrics', 'tags')}
        assert calls == [('expand', request['prompt'], request['lyrics'])]
        settings['rewrite_mode'] = 'ace_expand'
        queued = client.post('/api/akustia/jobs',
                             json={**{key: value for key, value in request.items() if key != 'workflow'},
                                   'kind': 'music', 'lrc_granularity': 'word_level'}, headers=AUTH)
        assert queued.status_code == 202
        assert queued.json()['spec']['conditioning']['inference']['seed'] == 0
        assert queued.json()['spec']['lrc_granularity'] == 'word_level'
        assert queued.json()['spec']['lyrics'] == request['lyrics']
        assert queued.json()['rewrite'] == expanded
        assert calls == [('expand', request['prompt'], request['lyrics'])]
        rejected = {**request, 'conditioning': {'inference': {'guidance_scale': 50}}}
        assert client.post(path, json=rejected, headers=AUTH).status_code == 422

        settings.update(rewrite_mode='ace_format', inference={'music_profile': 'xl-base', 'solver': 'dpm3m', 'seed': 0})
        native_preview = client.post(path, json=request, headers=AUTH)
        assert native_preview.status_code == 200
        assert native_preview.json()['rewritten'] == {
            'caption': 'Gentle folk strings', 'lyrics': request['lyrics'], 'tags': ['folk fiddle'],
        }
        assert calls[-1] == ('format', request['prompt'], request['lyrics'])

        runtime.conditioning_preview_receipts = True

        def record_preview(workflow, prompt, lyrics, options, *, remember=False, rewrite_result=None, **kwargs):
            receipt = preview(workflow, prompt, lyrics, options, rewrite_result=rewrite_result)
            return {**receipt, **({'preview_id': 'owned-preview'} if remember else {})}

        runtime.preview_conditioning = record_preview
        settings['rewrite_mode'] = 'ace_expand'
        result = client.post(path, json=request, headers=AUTH).json()
        count = len(calls)
        assert result['preview_id'] == 'owned-preview'
        queued = client.post('/api/akustia/jobs', json={
            'kind': 'music', 'prompt': request['prompt'], 'lyrics': request['lyrics'],
            'conditioning': {**settings, 'approved_preview': result['preview_id']},
        }, headers=AUTH)
        assert queued.status_code == 202
        assert queued.json()['spec']['conditioning']['approved_preview'] == result['preview_id']
        assert queued.json()['rewrite'] is None and len(calls) == count


def test_saved_lyric_timing_uses_the_owned_audio_and_requires_local_write(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').status_code == 200
        runtime = app.state.akustia.runtime
        runtime.saved_lyric_timing = lambda job, name, upload: {'found': False, 'target': [job, name, upload]}
        runtime.save_lyric_timing = lambda job, name, upload, lines, style, mode, language, accept: {
            'saved': 'draft1', 'lines': lines, 'style': style, 'target': [job, name, upload],
            'granularity': mode, 'language': language, 'accepted': accept,
        }
        path = '/api/akustia/lyric-timing/saved'
        reply = client.get(path, params={'job_id': 'audio1', 'name': 'vocal-stage-converted.flac'})
        assert reply.json() == {'found': False, 'target': ['audio1', 'vocal-stage-converted.flac', None]}
        body = {'upload_id': 'import1', 'lines': [{'text': 'Zażółć', 'start': 0, 'end': 1}],
                'style': {'effect': 'fade'}, 'granularity': 'word_level', 'language': 'pl', 'accept_estimates': True}
        assert client.post(path, json=body).status_code == 403
        saved = client.post(path, headers=AUTH, json=body)
        assert saved.status_code == 201
        assert saved.json()['target'] == [None, 'mix.wav', 'import1']
        assert saved.json()['language'] == 'pl' and saved.json()['accepted']


def test_lrc_exchange_and_partial_timing_preserve_owned_source_and_error_codes(tmp_path, monkeypatch):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        client.get('/api/akustia/catalog').raise_for_status()
        runtime = app.state.akustia.runtime
        runtime.lrc_available = runtime.lyric_video_available = True
        chart = {'duration': 12, 'lines': [{'text': 'Hello', 'start': 1, 'end': 2}]}
        runtime.import_lrc = lambda raw, duration: {**chart, 'original': raw, 'duration': duration}
        runtime.export_lrc = lambda lines, duration, granularity: {'lrc': '[00:01.00]Hello', 'granularity': granularity}
        monkeypatch.setattr(akustia_extension, '_lyric_recognizer', lambda *_: (object(), 'local'))

        async def timing(job_id, name, lyrics, language, recognize, model, **kwargs):
            assert job_id is None
            return kwargs

        runtime.submit_lyric_timing = timing
        base = '/api/akustia/lyric-timing'
        body = {'text': '[00:01.00]Hello', 'duration': 12}
        assert client.post(base + '/import', json=body).status_code == 403
        imported = client.post(base + '/import', json=body, headers=AUTH)
        assert imported.status_code == 200
        assert imported.json()['lines'] == chart['lines']
        exported = client.post(base + '/export', json={**chart, 'granularity': 'word_level'}, headers=AUTH)
        assert exported.json()['granularity'] == 'word_level'
        options = {'upload_id': 'recording', 'previous_job': 'earlier', 'granularity': 'word_level',
                   'region': {'start_time': 3, 'end_time': 6}}
        partial = client.post(base, json=options, headers=AUTH)
        assert partial.status_code == 202 and partial.json() == options
        assert client.post(base, json={**options, 'job_id': 'also-a-track'}, headers=AUTH).status_code == 422

        class WrongChart(ValueError):
            code = 'lrc_invalid'

        def invalid(*_):
            raise WrongChart('Choose an LRC with timestamped lyrics.')

        runtime.import_lrc = invalid
        failed = client.post(base + '/import', json=body, headers=AUTH)
        assert failed.status_code == 422 and failed.headers['x-akustia-error'] == 'lrc_invalid'


def test_song_prompt_refinement_is_explicit_local_and_preserves_the_brief(tmp_path, monkeypatch):
    payload = {'topic': 'Święta pod Tatrami', 'language': 'pl', 'workflow': 'music',
               'genres': ['Carpathian folk', 'UK drill'], 'prompt': 'Raw white voice, no solo vocals',
               'lyrics': '[Chorus]\nNocą nad Tatrami', 'musical': {'bpm': 70, 'key_scale': 'D minor'}}
    calls = []

    def format_caption(prompt, lyrics, musical, stop):
        assert not stop.is_set() and payload['prompt'] in prompt
        assert lyrics == payload['lyrics']
        assert musical['language'] == 'pl'
        assert musical['bpm'] == 70 and musical['key_scale'] == 'D minor'
        calls.append(prompt)
        return {'caption': 'Close female harmony, bowed folk fiddle, subtle bass slides',
                'provider': {'kind': 'ace_format'}}

    monkeypatch.setattr(chat, '_infer', lambda *a, **kw: pytest.fail('Unexpected chat inference'))
    app = create_app(tmp_path)
    endpoint = '/api/akustia/song-prompt/refine'
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').json()['song_prompt_refinement']['ready'] is False
        runtime = app.state.akustia.runtime
        runtime.engines = SimpleNamespace(formatter_available=lambda: True, rewrite_music_caption=format_caption)
        catalog = client.get('/api/akustia/catalog').json()
        status = catalog['song_prompt_refinement']
        assert status['ready'] and status['setup_url'].startswith('/live/akustia/')
        assert set(status['languages']) == set(catalog['vocal_languages'])
        assert all(item['ready'] for item in status['languages'].values())
        assert client.post(endpoint, json=payload).status_code == 403
        assert client.post(endpoint, json=payload, headers={**AUTH, 'Origin': 'https://example.org'}).status_code == 403
        assert not calls
        response = client.post(endpoint, json=payload, headers=AUTH)
        assert response.status_code == 200
        body = response.json()
        assert body['provider']['kind'] == 'ace_format'
        caption = body['caption']
        assert caption.index('Carpathian folk') < caption.index('UK drill')
        assert 'Polish' in caption and payload['topic'] in caption
        assert 'bowed folk fiddle' in caption and len(caption) <= 1200
        repeated = client.post(endpoint, json=payload, headers=AUTH)
        assert repeated.status_code == 200 and repeated.json() == body
        assert len(calls) == 1
        assert client.get('/api/akustia/jobs').json() == {'jobs': []}


def test_song_prompt_expansion_is_cached_separately_from_caption_formatting(tmp_path, monkeypatch):
    payload = {'prompt': 'Fiddle and drums', 'lyrics': '[Verse]\nPada śnieg',
               'musical': {'language': 'pl', 'bpm': 83, 'key_scale': 'C minor'}}
    expanded = {'caption': 'Fiddle, frame drum, two voices', 'lyrics': '[Verse]\nPada śnieg\nCichnie las',
                'tags': ['fiddle', 'frame drum'], 'suggested_metadata': {'time_signature': '3/4'},
                'provider': {'kind': 'ace_expand'}}
    calls = []

    def expand(prompt, lyrics, musical, stop):
        assert not stop.is_set() and payload['prompt'] in prompt
        assert lyrics == payload['lyrics'] and musical == {**payload['musical'], '_workflow': 'music'}
        calls.append('expand')
        return expanded

    def format_caption(*args):
        calls.append('format')
        return {'caption': 'Fiddle with soft percussion', 'lyrics': 'Do not replace the draft',
                'provider': {'kind': 'ace_format'}}

    monkeypatch.setattr(chat, '_infer', lambda *a, **kw: pytest.fail('Unexpected chat inference'))
    app = create_app(tmp_path)
    endpoint = '/api/akustia/song-prompt/refine'
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        client.get('/api/akustia/catalog').raise_for_status()
        app.state.akustia.runtime.engines = SimpleNamespace(
            formatter_available=lambda: True, rewrite_music_caption=format_caption, expand_music_prompt=expand,
        )
        formatted = client.post(endpoint, json={**payload, 'rewrite_mode': 'ace_format'}, headers=AUTH)
        assert formatted.status_code == 200 and formatted.json()['provider']['kind'] == 'ace_format'
        assert 'lyrics' not in formatted.json()
        request = {**payload, 'rewrite_mode': 'ace_expand'}
        assert client.post(endpoint, json=request).status_code == 403
        assert calls == ['format']
        response = client.post(endpoint, json=request, headers=AUTH)
        assert response.status_code == 200
        body = response.json()
        assert expanded['caption'] in body['caption']
        for key in ('lyrics', 'tags', 'suggested_metadata', 'provider'):
            assert body[key] == expanded[key]
        assert client.post(endpoint, json=request, headers=AUTH).json() == body
        assert calls == ['format', 'expand']

        del app.state.akustia.runtime.engines.expand_music_prompt
        legacy = client.post(endpoint, json={**payload, 'rewrite_mode': 'creative_expand'}, headers=AUTH)
        assert legacy.status_code == 200 and legacy.json() == formatted.json()
        assert client.post(endpoint, json=request, headers=AUTH).status_code == 409


def test_song_prompt_refinement_validates_inputs_and_reports_formatter_failures(tmp_path):
    payload = {'topic': 'A cold evening', 'language': 'en', 'genres': ['Folk'], 'prompt': 'close harmonies'}
    ready = False
    calls = []

    def format_caption(prompt, lyrics, musical, stop):
        calls.append(prompt)
        if 'timeout' in prompt:
            raise TimeoutError('Internal timing information')
        if 'bad result' in prompt:
            return {'caption': 'x' * 1201}
        if 'worker error' in prompt:
            raise RuntimeError('Internal runtime path')
        return None

    app = create_app(tmp_path)
    endpoint = '/api/akustia/song-prompt/refine'
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').status_code == 200
        runtime = app.state.akustia.runtime
        runtime.engines = SimpleNamespace(formatter_available=lambda: ready, rewrite_music_caption=format_caption)
        assert client.get('/api/akustia/catalog').json()['song_prompt_refinement']['ready'] is False
        assert client.post(endpoint, json=payload, headers=AUTH).status_code == 409
        ready = True
        for changes in ({'topic': ' ', 'prompt': ' '}, {'topic': 'x' * 361}, {'language': 'xx'},
                        {'genres': ['Folk', ' folk ', 'Drill']}, {'genres': list('ABCDEF')},
                        {'genres': ['a' * 121]}, {'prompt': 'x' * 1201}, {'lyrics': 'x' * 6001},
                        {'workflow': 'replace'}, {'model': 'other'}, {'musical': {'bpm': 301}},
                        {'rewrite_mode': 'unrecognized'}):
            assert client.post(endpoint, json={**payload, **changes}, headers=AUTH).status_code == 422
        runtime.engines.music_busy = lambda: True
        assert client.post(endpoint, json=payload, headers=AUTH).status_code == 429
        assert not calls
        runtime.engines.music_busy = lambda: False
        assert client.post(endpoint, json=payload, headers=AUTH).status_code == 502
        for prompt in ('bad result', 'worker error'):
            response = client.post(endpoint, json={**payload, 'prompt': prompt}, headers=AUTH)
            assert response.status_code == 502 and 'Internal runtime path' not in response.text
        response = client.post(endpoint, json={**payload, 'prompt': 'timeout'}, headers=AUTH)
        assert response.status_code == 504 and 'Internal timing information' not in response.text

        request = {**payload, 'rewrite_mode': 'ace_expand'}
        for lyrics in ('', '[Verse]\n[Chorus]', 'x' * 6001):
            runtime.engines.expand_music_prompt = lambda *args, words=lyrics: {'caption': 'New caption', 'lyrics': words}
            assert client.post(endpoint, json=request, headers=AUTH).status_code == 502


def test_direct_music_prompt_refinement_needs_no_chat_or_song_wizard(tmp_path, monkeypatch):
    calls = []

    def format_caption(prompt, lyrics, musical, stop):
        calls.append((prompt, lyrics))
        return {'caption': 'Dark pizzicato strings and resonant toms', 'provider': {'kind': 'ace_format'}}

    monkeypatch.setattr(chat, '_runtime_installed', lambda: (False, ''))
    app = create_app(tmp_path)
    endpoint = '/api/akustia/song-prompt/refine'
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').status_code == 200
        app.state.akustia.runtime.engines = SimpleNamespace(
            formatter_available=lambda: True, rewrite_music_caption=format_caption,
            expand_music_prompt=lambda *args: pytest.fail('Unexpected lyric expansion'),
        )
        for workflow in ('cover', 'mashup', 'vocal2bgm', 'repaint'):
            prompt = f'Strings and drums for {workflow}'
            payload = {'prompt': prompt, 'workflow': workflow, 'instrumental': workflow != 'vocal2bgm',
                       'rewrite_mode': 'ace_expand'}
            response = client.post(endpoint, json=payload, headers=AUTH)
            assert response.status_code == 200
            assert response.json()['provider']['kind'] == 'ace_format'
            assert 'resonant toms' in response.json()['caption']
            assert prompt in calls[-1][0] and calls[-1][1] == '[Instrumental]'
        assert len(calls) == 4


def test_remix_formats_with_reference_metadata_and_keeps_locked_tempo(tmp_path):
    app = create_app(tmp_path)
    calls = []

    def preview(kind, prompt, lyrics, options, *, settings, check_setup):
        assert check_setup and options['references'] == [{'upload_id': 'original'}]
        return {'metadata': {'key_scale': 'D minor', 'bpm': 90}}

    def format_caption(prompt, lyrics, musical, stop):
        calls.append((prompt, lyrics, musical))
        return {'caption': 'Slow guitars and upright bass', 'provider': {'kind': 'ace_format'}}

    async def submit(kind, sources, settings, **kwargs):
        return {'settings': settings, 'rewrite': kwargs.get('rewrite_result')}

    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').status_code == 200
        runtime = app.state.akustia.runtime
        runtime.engines = SimpleNamespace(formatter_available=lambda: True, rewrite_music_caption=format_caption)
        runtime.conditioning_available = runtime.conditioning_preview_receipts = True
        runtime.preview_conditioning = preview
        runtime.submit_transform = submit
        original = {'prompt': 'Slow rock', 'lyrics': '[Verse]\nMokry śnieg'}
        for mode in ('off', 'normalize_only', 'ace_format'):
            response = client.post('/api/akustia/jobs/remix', headers=AUTH, json={
                'kind': 'cover', 'sources': [{'upload_id': 'original'}], 'settings': original,
                'conditioning': {'rewrite_mode': mode, 'musical': {'bpm': 77}},
            })
            assert response.status_code == 202
            assert response.json()['settings'] == original
            if mode == 'ace_format':
                assert response.json()['rewrite']['caption'] == 'Slow guitars and upright bass'
            else:
                assert response.json()['rewrite'] is None and not calls
        assert calls == [('Slow rock', original['lyrics'], {'key_scale': 'D minor', 'bpm': 77})]

        def expand_fragment(prompt, lyrics, musical, stop):
            assert musical['_workflow'] == 'repaint'
            assert (musical['bpm'], musical['key_scale'], musical['duration_seconds']) == (77, 'D minor', 4)
            return {'caption': 'A hushed guitar break', 'lyrics': lyrics + '\nNa dłoniach topnieje',
                    'provider': {'kind': 'ace_expand'}}

        runtime.engines.expand_music_prompt = expand_fragment
        fragment = {**original, 'start_time': 12, 'end_time': 16}
        response = client.post('/api/akustia/jobs/remix', headers=AUTH, json={
            'kind': 'repaint', 'sources': [{'upload_id': 'original'}], 'settings': fragment,
            'conditioning': {'rewrite_mode': 'ace_expand', 'musical': {'bpm': 77}},
        })
        assert response.status_code == 202
        assert response.json()['settings'] == fragment
        assert response.json()['rewrite']['lyrics'] == original['lyrics'] + '\nNa dłoniach topnieje'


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


def test_vocal_mask_route_validates_and_passes_a_named_edit(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').json()['vocal_masks'] is False
        runtime = app.state.akustia.runtime
        url = '/api/akustia/jobs/prepared/vocal-masks'
        mask = {'source': 'singer-01.wav', 'action': 'move', 'start': 1.5, 'end': 3, 'target': 'new:Bridge'}
        payload = {'masks': [mask], 'version_name': 'Bridge edit'}
        assert client.post(url, json=payload).status_code == 403
        assert client.post(url, json=payload, headers=AUTH).status_code == 422

        async def apply(identifier, masks, *, version_name):
            return {'parent': identifier, 'masks': masks, 'version_name': version_name}

        runtime.vocal_masks = True
        runtime.submit_vocal_masks = apply
        assert client.get('/api/akustia/catalog').json()['vocal_masks'] is True
        result = client.post(url, json=payload, headers=AUTH)
        assert result.status_code == 202
        assert result.json() == {'parent': 'prepared', **payload}
        for invalid in ({'start': True}, {'end': 1.5}, {'target': ''}, {'action': 'keep'},
                        {'source': 'singers-original.wav'}):
            assert client.post(url, json={'masks': [{**mask, **invalid}]}, headers=AUTH).status_code == 422


def test_quick_video_validates_crop_for_initial_and_finished_versions(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').json()['quick_video_crop'] is False
        runtime = app.state.akustia.runtime

        async def render(_images, _mode, _position, _transition, _upload, _job, _name, **options):
            return options

        async def crop(identifier, area, *, version_name):
            return {'source': identifier, 'crop': area, 'version_name': version_name}

        runtime.submit_video = render
        runtime.submit_video_crop = crop
        area = {'x': .25, 'y': 0, 'width': .5, 'height': 1}
        body = {'upload_id': 'source', 'crop': json.dumps(area)}
        files = {'images': ('cover.png', b'prepared png', 'image/png')}
        assert client.post('/api/akustia/videos', data=body, files=files, headers=AUTH).status_code == 409
        runtime.quick_video_crop = True
        response = client.post('/api/akustia/videos', data=body, files=files, headers=AUTH)
        assert response.status_code == 202 and response.json()['crop'] == area

        url = '/api/akustia/jobs/video1/crop-video'
        payload = {'crop': area, 'version_name': 'Portrait crop'}
        assert client.post(url, json=payload).status_code == 403
        response = client.post(url, json=payload, headers=AUTH)
        assert response.status_code == 202 and response.json() == {'source': 'video1', **payload}
        for invalid in ({**area, 'x': .75}, {**area, 'height': .01}, {**area, 'y': False}, {**area, 'x': '0.25'}):
            assert client.post(url, json={'crop': invalid}, headers=AUTH).status_code == 422
        assert client.post('/api/akustia/videos', data={**body, 'crop': '[.5]'}, files=files,
                           headers=AUTH).status_code == 422


def test_quick_video_time_trim_accepts_a_range_in_both_workflows(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        catalog = '/api/akustia/catalog'
        assert client.get(catalog).json()['quick_video_trim'] is False
        runtime = app.state.akustia.runtime

        async def render(_images, _mode, _position, _transition, _upload, _job, _name, **options):
            return options

        async def trim(identifier, selection, *, version_name):
            return {'source': identifier, 'trim': selection, 'version_name': version_name}

        runtime.submit_video = render
        runtime.submit_video_trim = trim
        selection = {'start': 0.75, 'end': 3}
        frame = {'x': 0, 'y': 0, 'width': .75, 'height': 1}
        name = 'Short excerpt'
        initial = '/api/akustia/videos'
        finished = '/api/akustia/jobs/video1/trim-video'
        files = {'images': ('cover.png', b'prepared png', 'image/png')}
        form = {'upload_id': 'source', 'trim': json.dumps(selection), 'version_name': name}
        payload = {'trim': selection, 'version_name': name}

        assert client.post(initial, data=form, files=files, headers=AUTH).status_code == 409
        assert client.post(finished, json=payload).status_code == 403
        assert client.post(finished, json=payload, headers=AUTH).status_code == 409
        runtime.quick_video_trim = runtime.quick_video_crop = True
        assert client.get(catalog).json()['quick_video_trim'] is True

        response = client.post(initial, data={**form, 'crop': json.dumps(frame)}, files=files, headers=AUTH)
        assert response.status_code == 202
        assert response.json()['trim'] == selection
        assert response.json()['crop'] == frame
        assert response.json()['version_name'] == name
        response = client.post(finished, json=payload, headers=AUTH)
        assert response.status_code == 202 and response.json() == {'source': 'video1', **payload}
        for invalid in ({'start': -1}, {'start': True}, {'start': '1.5'}, {'end': 0.75}, {'end': 888}):
            invalid_trim = {**selection, **invalid}
            assert client.post(finished, json={'trim': invalid_trim}, headers=AUTH).status_code == 422
            assert client.post(initial, data={**form, 'trim': json.dumps(invalid_trim)}, files=files,
                               headers=AUTH).status_code == 422


def test_quick_video_accepts_crop_and_trim_as_one_finished_edit(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        catalog = '/api/akustia/catalog'
        assert client.get(catalog).json()['quick_video_edit'] is False
        runtime = app.state.akustia.runtime
        route = '/api/akustia/jobs/video1/edit-video'
        payload = {'crop': {'x': .25, 'y': 0, 'width': .5, 'height': 1},
                   'trim': {'start': .75, 'end': 3}, 'version_name': 'Portrait excerpt'}

        async def edit(identifier, **options):
            return {'source': identifier, **options}

        runtime.submit_video_edit = edit
        assert client.post(route, json=payload).status_code == 403
        assert client.post(route, json=payload, headers=AUTH).status_code == 409
        runtime.quick_video_edit = True
        assert client.get(catalog).json()['quick_video_edit'] is True
        assert client.post(route, json={}, headers=AUTH).status_code == 422
        response = client.post(route, json=payload, headers=AUTH)
        assert response.status_code == 202
        assert response.json() == {'source': 'video1', **payload}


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


def test_youtube_excerpt_resolves_accent_range_and_rejects_explicit_overrun(tmp_path, monkeypatch):
    from mymio_heart import voice_import_runtime, voice_import_source

    executable = tmp_path / 'python.exe'
    executable.touch()
    master = tmp_path / 'source.wav'
    source = {'suggested_start': 12, 'duration': 20, 'title': 'Example'}
    acquired = []
    monkeypatch.setattr(voice_import_runtime, 'downloader_python', lambda _: executable)
    monkeypatch.setattr(voice_import_source, 'inspect_youtube', lambda *_args, **_kw: source)

    def acquire(_python, _source, _folder, start, end, **_kw):
        acquired.append((start, end))
        return {'master_path': str(master), 'duration': end - start}

    monkeypatch.setattr(voice_import_source, 'acquire_master', acquire)
    selection = akustia_extension.YouTubeSource(url='https://youtu.be/DQ5WqbM6ybY?t=12', max_seconds=30)

    def load(info):
        loader = akustia_extension._runtime_youtube_loader(SimpleNamespace(records_source_metadata=True), None, info)
        return loader(tmp_path, lambda *_: None, Event())

    _, details = load(selection)
    assert (details['start'], details['end'], details['duration']) == (12, 20, 8)
    with pytest.raises(ValueError, match='20-second'):
        load(selection.model_copy(update={'end': 20.01}))
    source['duration'] = 80
    _, details = load(selection)
    assert (details['start'], details['end'], details['duration']) == (12, 42, 30)
    assert acquired == [(12, 20), (12, 42)]


def test_accent_youtube_preflight_reports_the_exact_excerpt_without_downloading(tmp_path, monkeypatch):
    from mymio_heart import voice_import_runtime, voice_import_source

    executable = tmp_path / 'media-tool.exe'
    executable.touch()
    inspected = []

    def inspect(_python, url, **_kwargs):
        inspected.append(url)
        return {'suggested_start': 0, 'duration': 22, 'title': 'Próba'}

    monkeypatch.setattr(akustia_extension, 'ffmpeg_tool', lambda *_args, **_kwargs: str(executable))
    monkeypatch.setattr(voice_import_runtime, 'downloader_python', lambda _: executable)
    monkeypatch.setattr(voice_import_source, 'inspect_youtube', inspect)
    monkeypatch.setattr(voice_import_source, 'acquire_master', lambda *_args, **_kwargs: pytest.fail('downloaded audio'))
    app = create_app(tmp_path)
    setup = {'url': 'https://youtu.be/DQ5WqbM6ybY?t=12'}
    route = '/api/akustia/uploads/youtube/accent-excerpt'
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.post(route, json=setup).status_code == 403
        assert inspected == []
        result = client.post(route, json=setup, headers=AUTH)
        assert result.status_code == 200, result.text
        assert result.json() == {'start': 12, 'end': 22, 'title': 'Próba', 'video_duration': 22, 'duration': 10}
        assert inspected == ['https://www.youtube.com/watch?v=DQ5WqbM6ybY']
        assert client.post(route, json={**setup, 'end': 23}, headers=AUTH).status_code == 422
        assert client.post(route, json={**setup, 'start': 10, 'end': 15}, headers=AUTH).json()['duration'] == 5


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


def test_music_transforms_validate_owned_sources_and_keep_their_order(tmp_path):
    endpoint = '/api/akustia/jobs/remix'
    payload = {'kind': 'mashup', 'version_name': 'Friday blend', 'settings': {'prompt': 'Breakbeat', 'seed': 0},
               'sources': [{'upload_id': 'first', 'weight': 0, 'offset': -0.35},
                           {'job_id': 'second', 'name': 'mix.wav', 'weight': 75, 'bpm': 120}]}
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 50020)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog', headers=AUTH).json()['remix_available'] is True
        assert client.post(endpoint, json=payload).status_code == 403
        assert client.post(endpoint, headers=AUTH, json=payload).json() == {'id': 'transform', **payload}
        for source in ({'upload_id': 'first', 'job_id': 'also', 'name': 'mix.wav'},
                       {'job_id': 'second', 'name': '../mix.wav'}, {'upload_id': 'first', 'weight': True}):
            assert client.post(endpoint, headers=AUTH, json={**payload, 'sources': [source]}).status_code == 422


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

        async def submit_mastering(identifier, preset, *, stem=None):
            return {'source': identifier, 'preset': preset, **({'stem': stem} if stem else {})}

        app.state.akustia.runtime.submit_mastering = submit_mastering
        polish = '/api/akustia/jobs/job1/polish'
        assert client.post(polish, json={'preset': 'warmth'}).status_code == 403
        assert client.post(polish, headers=AUTH, json={'preset': 'off'}).status_code == 422
        response = client.post(polish, headers=AUTH, json={'preset': 'warmth'})
        assert response.status_code == 202
        assert response.json() == {'source': 'job1', 'preset': 'warmth'}
        backing = client.post(polish, headers=AUTH, json={'preset': 'clarity', 'stem': 'backing.wav'})
        assert backing.json() == {'source': 'job1', 'preset': 'clarity', 'stem': 'backing.wav'}


def test_pitch_render_accepts_one_owned_vocal_reference(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').status_code == 200
        runtime = app.state.akustia.runtime
        calls = []

        async def submit_pitch(job_id, name, options, reference, reference_upload, **kwargs):
            calls.append((job_id, name, options, reference, reference_upload, kwargs))
            return {'id': 'pitch-result'}

        runtime.submit_pitch = submit_pitch
        route = '/api/akustia/pitch-shifts'
        link = {'job_id': 'saved-vocal', 'name': 'dry-vocals.wav'}
        payload = {'job_id': 'source', 'stem': 'vocals.wav', 'pitch': {'mode': 'match'},
                   'reference_result': link, 'rights_confirmed': True}
        assert client.post(route, json=payload).status_code == 403
        assert client.post(route, json=payload, headers=AUTH).status_code == 422
        runtime.linked_audio_results = True
        assert client.post(route, json={**payload, 'reference_upload_id': 'extra'}, headers=AUTH).status_code == 422
        assert client.post(route, json={**payload, 'rights_confirmed': False}, headers=AUTH).status_code == 422
        assert client.post(route, json={**payload, 'reference_result': {**link, 'name': '../dry-vocals.wav'}},
                           headers=AUTH).status_code == 422
        assert client.post(route, json=payload, headers=AUTH).status_code == 202
        assert calls == [('source', 'vocals.wav', {'mode': 'match', 'semitones': 0}, None, None,
                          {'reference_result': link})]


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


def test_linked_results_and_xl_setup_reach_the_runtime(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        assert client.get('/api/akustia/catalog').status_code == 200
        runtime = app.state.akustia.runtime
        runtime.linked_audio_results = True
        mix = {'job_id': 'mix-private', 'name': 'mix.wav'}
        vocal = {'job_id': 'vocal-private', 'name': 'vocal-stage-denoise.wav'}

        async def submit(spec, reference, **options):
            return {'source': spec.get('source_result'), 'replacement': spec.get('replacement_result'), 'voice': reference}

        runtime.submit = submit
        runtime.video_sources = lambda q, before, *, purpose: {'query': q, 'before': before, 'purpose': purpose}
        source = client.get('/api/akustia/video-sources?purpose=vocal&q=second')
        assert source.json() == {'query': 'second', 'before': None, 'purpose': 'vocal'}
        route = '/api/akustia/jobs'
        body = {'kind': 'replace', 'source_result': mix, 'replacement_result': vocal, 'rights_confirmed': True}
        assert client.post(route, json=body).status_code == 403
        assert client.post(route, headers=AUTH, json=body).json() == {'source': mix, 'replacement': vocal, 'voice': None}
        assert client.post(route, headers=AUTH, json={**body, 'source_id': 'other-source'}).status_code == 422
        assert client.post(route, headers=AUTH, json={**body,
            'replacement_result': {'job_id': 'mix-private', 'name': '../mix.wav'}}).status_code == 422
        for engine in ('ace-step-xl-base', 'ace-step-xl-sft'):
            setup = client.post(f'/api/akustia/engines/{engine}/setup', headers=AUTH, json={'device': 'cpu'})
            assert setup.status_code == 202
            assert setup.json()['engine'] == engine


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

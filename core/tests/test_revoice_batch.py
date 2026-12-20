from fractions import Fraction
import wave

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart.revoice_batch import plan_ranges
from mymio_heart.revoice_media import ffmpeg, inspect_source, wav_duration
from mymio_heart.voice_import_source import ffmpeg_tool


HEADERS = {'x-mymio-revoice': '1'}
API = '/api/revoice/batches'


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path), base_url='http://127.0.0.1:8765', client=('127.0.0.1', 60100)) as test:
        yield test


def test_full_length_range_and_short_tail():
    ranges = plan_ranges(22.29, 4876, 90)
    assert len(ranges) == 54
    assert ranges[0] == (22.29, 112.29)
    assert ranges[-1][1] == 4876
    assert all(left[1] == right[0] for left, right in zip(ranges, ranges[1:]))
    assert plan_ranges(5, 35.01, 30) == [(5, 34.7), (34.7, 35.01)]


def test_batch_queue_retries_failed_excerpts_and_preserves_project_ids(client, monkeypatch):
    service = client.app.state.revoice
    calls = []

    async def prepare(project, _):
        start = project['source']['start']
        assert project['source']['diarization_settings'] == settings
        assert project['source']['speaker_profile_ids'] == ['saved-guest']
        calls.append(start)
        if start == 30 and calls.count(30) == 1:
            service.write(project, cues=[{'source_text': 'The source transcription was saved.'}])
            raise ValueError('Test interruption')
        if start == 30:
            assert project['cues'][0]['source_text'] == 'The source transcription was saved.'
        service.write(project, status='ready', stage='Review the speakers', progress=100)

    monkeypatch.setattr(service, 'prepare', prepare)
    settings = {'clustering': 'hierarchical', 'step': .25, 'smooth': False, 'min_turn': .4}
    response = client.post(API, headers=HEADERS, json={'youtube_url': 'https://www.youtube.com/watch?v=VtySi0i0Yjw',
                                                     'start': 0, 'end': 63, 'excerpt_seconds': 30, 'cleanup': 'studio',
                                                     'diarizer': 'detailed', 'diarization_settings': settings,
                                                     'speaker_profile_ids': ['saved-guest']})
    assert response.status_code == 201, response.text
    batch = response.json()
    path = f'{API}/{batch["id"]}'
    assert [excerpt['status'] for excerpt in batch['excerpts']] == ['planned'] * 3
    assert client.post(path + '/prepare').status_code == 403
    assert client.post(path + '/prepare', headers=HEADERS).status_code == 202
    result = wait(client, path, 'partial')
    assert [excerpt['status'] for excerpt in result['excerpts']] == ['ready', 'failed', 'ready']
    assert result['prepared'] == 2
    assert result['excerpts'][1]['cue_count'] == 1
    assert client.post(path + '/prepare', headers=HEADERS).status_code == 202
    result = wait(client, path, 'review')
    assert result['prepared'] == 3
    assert calls == [0, 30, 60, 30]
    assert [item['id'] for item in result['excerpts']] == [item['id'] for item in batch['excerpts']]
    assert client.post(path + '/export', headers=HEADERS).status_code == 409


def wait(client, path, status):
    import time

    for _ in range(300):
        result = client.get(path).json()
        if result['status'] not in ('queued', 'running'):
            assert result['status'] == status, result
            return result
        time.sleep(.025)
    pytest.fail(f'Batch fixture stayed {result["status"]}')


def test_export_joins_ordered_video_audio_and_absolute_subtitles(client, monkeypatch):
    if not ffmpeg_tool('ffmpeg', required=False):
        pytest.skip('FFmpeg unavailable')
    service = client.app.state.revoice
    batches = client.app.state.revoice_batches
    id_response = client.post(API, headers=HEADERS, json={'youtube_url': 'https://www.youtube.com/watch?v=VtySi0i0Yjw',
                                                         'start': 4.1, 'end': 4.9, 'excerpt_seconds': 30})
    row = batches.batch(id_response.json()['id'])
    row['excerpts'][0]['end'] = 4.5
    row['excerpts'].append({'id': 'b' * 32, 'start': 4.5, 'end': 4.9, 'index': 2})
    batches.write(row)
    for item, size, color, value in zip(row['excerpts'], ('160x90', '90x160'), ('red', 'blue'), (16, 32)):
        child = batches.child(row, item)
        folder = service.folder(child['id'])
        raw = folder / 'dub.wav'
        with wave.open(str(raw), 'wb') as file:
            file.setparams((2, 2, 48000, 0, 'NONE', ''))
            file.writeframes(bytes((value, 0, value, 0)) * 19200)
        video = folder / 'dub.mp4'
        ffmpeg(['-f', 'lavfi', '-i', f'color={color}:s={size}:r=24:d=0.40', '-an',
                '-c:v', 'libx264', '-pix_fmt', 'yuv420p', video])
        subtitles = folder / 'translated.srt'
        text = 'Line 1\n\nSecond paragraph' if item['index'] == 1 else 'Line 2'
        subtitles.write_text(f'1\n00:00:00,100 --> 00:00:00,300\n{text}\n', 'utf-8')
        service.artifact(child, raw, 'dub-demo', 'Dub', 'audio', 'Dub')
        service.artifact(child, video, 'video-demo', 'Picture', 'video', 'Dub')
        service.artifact(child, subtitles, 'subtitles-demo', 'Captions', 'subtitles', 'Dub')
        service.write(child, status='complete', latest_render='demo')
    path = f'{API}/{row["id"]}'
    assert client.post(path + '/export', headers=HEADERS).status_code == 202
    done = wait(client, path, 'complete')
    assert done['rendered'] == 2
    assert done['verified_export'] and done['export_current']
    verification = client.get(path + '/artifacts/verification').json()
    assert verification.pop('verified_at')
    assert verification == {
        'status': 'verified_export', 'source_start': 4.1, 'source_end': 4.9,
        'duration_seconds': .8, 'excerpts': 2, 'audio_samples_per_channel': 38400, 'sample_rate': 48000,
        'subtitle_cues': 2, 'decoded_picture_frames': 19, 'picture_frame_rate': '24', 'retained_for_review': 0,
    }
    captions = client.get(path + '/artifacts/subtitles').text
    assert '00:00:00,100 --> 00:00:00,300\nLine 1\nSecond paragraph' in captions
    assert '00:00:00,500 --> 00:00:00,700\nLine 2' in captions
    outputs = {item['id']: batches.folder(row['id']) / item['path'] for item in batches.batch(row['id'])['artifacts']}
    assert wav_duration(outputs['audio']) == pytest.approx(.8)
    with wave.open(str(outputs['audio']), 'rb') as combined:
        assert combined.readframes(1) == bytes((16, 0, 16, 0))
        combined.setpos(19200)
        assert combined.readframes(1) == bytes((32, 0, 32, 0))
    result = inspect_source(outputs['video'])
    assert result['has_audio'] and result['duration'] == pytest.approx(.8, abs=.05)
    assert Fraction(result['frame_rate']) == 24
    assert (result['width'], result['height']) == (160, 90)

    # A new mask makes the old export historical. If its replacement fails
    # verification, the verified set of download files remains available.
    child = service.project(row['excerpts'][0]['id'])
    service.artifact(child, service.asset(child, 'video-demo'), 'sync-demo', 'New mask', 'video', 'Lip-sync')
    service.write(child, latest_sync={'render': 'demo', 'id': 'sync-demo'})
    assert client.get(path).json()['export_current'] is False
    original_join = batches.join

    def corrupt_audio(export, stop, inputs, work, *, initial=0):
        result = original_join(export, stop, inputs, work, initial=initial)
        with (work / 'project.wav').open('r+b') as audio:
            audio.seek(44)
            audio.write(b'\xff')
        return result

    monkeypatch.setattr(batches, 'join', corrupt_audio)
    assert client.post(path + '/export', headers=HEADERS).status_code == 202
    failed = wait(client, path, 'failed')
    assert 'Excerpt 1 audio' in failed['error']
    assert failed['export_revision'] == done['export_revision']
    assert failed['artifacts'] == done['artifacts']
    assert client.get(path + '/artifacts/video').status_code == 200
    assert client.get(path + '/artifacts/video', params={'revision': 'render-' + 'b' * 32}).status_code == 409

    # Loss of the publication manifest cannot replace existing downloads.
    monkeypatch.setattr(batches, 'join', original_join)
    original_write = batches.write

    def fail_publish(project, **changes):
        if changes.get('stage') == 'Full project ready':
            project.update(changes)
            raise OSError('Fixture could not publish its manifest')
        original_write(project, **changes)

    monkeypatch.setattr(batches, 'write', fail_publish)
    assert client.post(path + '/export', headers=HEADERS).status_code == 202
    failed = wait(client, path, 'failed')
    assert failed['export_revision'] == done['export_revision']
    assert failed['artifacts'] == done['artifacts']
    assert list(batches.folder(row['id']).glob('render-*')) == [batches.folder(row['id']) / done['export_revision']]


def test_original_comparison_stream_matches_full_export_timeline_and_supports_seeks(client):
    import io

    service = client.app.state.revoice
    batches = client.app.state.revoice_batches
    response = client.post(API, headers=HEADERS, json={
        'youtube_url': 'https://www.youtube.com/watch?v=VtySi0i0Yjw', 'start': 7.2, 'end': 8, 'excerpt_seconds': 30,
    })
    row = batches.batch(response.json()['id'])
    row['excerpts'][0]['end'] = 7.6
    row['excerpts'].append({'id': 'c' * 32, 'start': 7.6, 'end': 8, 'index': 2})
    batches.write(row)
    url = f'{API}/{row["id"]}'
    original_url = url + '/comparison/original'
    assert client.get(original_url).status_code == 409
    for item, value in zip(row['excerpts'], (16, 32)):
        child = batches.child(row, item)
        folder = service.folder(child['id'])
        for filename, sample in [('original.wav', value), ('dub.wav', value + 40)]:
            with wave.open(str(folder / filename), 'wb') as audio:
                audio.setparams((2, 2, 48000, 0, 'NONE', ''))
                audio.writeframes(bytes((sample, 0, sample, 0)) * 19200)
        subtitles = folder / 'translated.srt'
        subtitles.write_text('', 'utf-8')
        service.artifact(child, folder / 'original.wav', 'original', 'Original audio', 'audio', 'Source')
        service.artifact(child, folder / 'dub.wav', 'dub-demo', 'Dub', 'audio', 'Dub')
        service.artifact(child, subtitles, 'subtitles-demo', 'Captions', 'subtitles', 'Dub')
        service.write(child, status='complete', latest_render='demo')

    assert client.post(url + '/export', headers=HEADERS).status_code == 202
    finished = wait(client, url, 'complete')
    assert finished['original_comparison'] is True
    translated = client.get(url + '/artifacts/audio').content
    original = client.get(original_url)
    assert original.status_code == 200
    assert original.headers['accept-ranges'] == 'bytes'
    assert client.head(original_url).headers['content-length'] == str(len(original.content))
    with wave.open(io.BytesIO(original.content), 'rb') as audio, wave.open(io.BytesIO(translated), 'rb') as dub:
        assert audio.getnframes() == dub.getnframes() == 38400
        assert audio.readframes(1) == bytes((16, 0, 16, 0))
        assert dub.readframes(1) == bytes((56, 0, 56, 0))
    boundary = 44 + 19200 * 4
    seam = client.get(original_url, headers={'Range': f'bytes={boundary - 3}-{boundary + 3}'})
    assert seam.status_code == 206
    assert seam.headers['content-range'] == f'bytes {boundary - 3}-{boundary + 3}/{len(original.content)}'
    assert seam.content == b'\x00\x10\x00\x20\x00\x20\x00'
    assert client.get(original_url, headers={'Range': 'bytes=-4'}).content == bytes((32, 0, 32, 0))
    assert client.get(original_url, headers={'Range': 'bytes=999999999-'}).status_code == 416
    assert client.get(url).json()['export_revision'] == finished['export_revision']


def test_autodub_exports_review_draft_and_retries_only_unresolved_excerpts(client, monkeypatch):
    service = client.app.state.revoice
    calls, resumed_sync = [], []

    async def autodub(project, _):
        start = project['source']['start']
        if (project.get('automatic_lipsync_status') or {}).get('state') == 'running':
            resumed_sync.append(start)
            service.write(project, status='complete', automatic_lipsync_status={'render': 'draft', 'state': 'skipped'})
            return
        calls.append(start)
        folder = service.folder(project['id'])
        wav = folder / 'draft.wav'
        with wave.open(str(wav), 'wb') as audio:
            audio.setparams((2, 2, 48000, 0, 'NONE', ''))
            audio.writeframes(b'\x00' * (4 * round(project['duration'] * 48000)))
        srt = folder / 'draft.srt'
        srt.write_text(f'1\n00:00:00,100 --> 00:00:00,300\nLine {int(start)}\n', 'utf-8')
        service.artifact(project, wav, 'dub-draft', 'Audio', 'audio', 'Dub')
        service.artifact(project, srt, 'subtitles-draft', 'Captions', 'subtitles', 'Dub')
        unresolved = int(start == 30 and calls.count(30) == 1)
        cues = [{'id': 'guest', 'start': .4, 'end': .7, 'source_text': 'Nie wiem, czy się uda.',
                 'target_text': 'I am not sure it will work.'}] if unresolved else []
        warnings = [{'cue_id': 'guest', 'message': 'Speaker needs review.'}] if unresolved else []
        service.write(project, status='complete', latest_render='draft', draft_review_required=True,
                      unresolved_cues=unresolved, cues=cues, draft_warnings=warnings)

    monkeypatch.setattr(service, 'autodub', autodub, raising=False)
    response = client.post(API, headers=HEADERS, json={'youtube_url': 'https://www.youtube.com/watch?v=VtySi0i0Yjw',
                                                     'start': 0, 'end': 60.4, 'excerpt_seconds': 30})
    assert response.status_code == 201, response.text
    path = f'{API}/{response.json()["id"]}'
    assert client.post(path + '/autodub').status_code == 403
    assert client.post(path + '/autodub', headers=HEADERS).status_code == 202
    partial = wait(client, path, 'complete')
    assert partial['rendered'] == 3 and partial['complete_dubs'] == 2
    assert partial['review_export'] and partial['exportable'] and partial['review_cues'] == 1
    assert client.get(path + '/artifacts/review').json()['retained_for_review'] == 1
    verification = client.get(path + '/artifacts/verification').json()
    assert verification['status'] == 'verified_review_draft'
    assert verification['retained_for_review'] == 1 and verification['decoded_picture_frames'] is None
    assert verification['subtitle_cues'] == 3 and verification['reading_subtitle_cues'] == 4
    reading = client.get(path + '/artifacts/reading-subtitles').text
    assert '00:00:30,400 --> 00:00:30,700\nI am not sure it will work.' in reading
    assert 'I am not sure it will work.' not in client.get(path + '/artifacts/subtitles').text
    assert partial['excerpts'][1]['unresolved_cues'] == 1
    assert client.post(path + '/export', headers=HEADERS).status_code == 409
    batches = client.app.state.revoice_batches
    row = batches.batch(response.json()['id'])
    child = service.project(row['excerpts'][0]['id'])
    service.write(child, status='cancelled', automatic_lipsync_status={'render': 'draft', 'state': 'running'})
    batches.write(row, status='cancelled')
    assert client.post(path + '/autodub', headers=HEADERS).status_code == 202
    resumed = wait(client, path, 'complete')
    assert calls == [0, 30, 60]
    assert resumed_sync == [0]
    assert resumed['review_cues'] == 1
    row = batches.batch(response.json()['id'])
    batches.write(row, status='cancelled', retry_existing=True)
    assert client.post(path + '/autodub', headers=HEADERS).status_code == 202
    complete = wait(client, path, 'complete')
    assert calls == [0, 30, 60, 30]
    assert complete['complete_dubs'] == 3
    assert complete['draft_export'] and not complete['review_export']
    assert 'Full draft audio' in {file['label'] for file in complete['artifacts']}
    assert client.get(path + '/artifacts/reading-subtitles').status_code == 404
    assert '00:01:00,100 --> 00:01:00,300\nLine 60' in client.get(path + '/artifacts/subtitles').text


def test_recover_resumes_only_interrupted_automatic_jobs(tmp_path, monkeypatch):
    import asyncio
    from types import SimpleNamespace
    from mymio_heart.revoice_batch import RevoiceBatches
    from mymio_heart.revoice_extension import Revoice

    async def scenario():
        service = Revoice(SimpleNamespace(state=SimpleNamespace(store=SimpleNamespace(root=tmp_path))))
        batches = RevoiceBatches(service)
        resumed = []

        async def run(row, stop, retry_existing):
            resumed.append((row['id'], retry_existing))
            batches.write(row, status='complete', resume_on_start=False)

        monkeypatch.setattr(batches, 'autodub', run)
        for index, status, resume in [(1, 'running', True), (2, 'cancelled', False), (3, 'complete', False),
                                      (4, 'running', True)]:
            intent = {'retry_existing': True} if index == 4 else {}
            batches.write({'id': f'{index:x}' * 32, 'source': {}, 'status': status, 'active_action': 'autodub',
                           'resume_on_start': resume, 'excerpts': [], 'artifacts': [], 'stage': 'Drafting', **intent})
        await batches.recover()
        await asyncio.gather(*(task for task, _ in batches.tasks.values()))
        assert resumed == [('1' * 32, False), ('4' * 32, True)]
        assert batches.batch('2' * 32)['status'] == 'cancelled'

    asyncio.run(scenario())


def test_batch_preparation_reuses_local_source_and_retries_fallback_preview(client, monkeypatch):
    service = client.app.state.revoice
    batches = client.app.state.revoice_batches
    response = client.post(API, headers=HEADERS, json={'youtube_url': 'https://www.youtube.com/watch?v=VtySi0i0Yjw',
                                                     'end': 65, 'excerpt_seconds': 30})
    assert response.status_code == 201, response.text
    identifier = response.json()['id']
    path = f'{API}/{identifier}'
    batch = batches.batch(identifier)
    batches.write(batch, source_cache_status='pending')
    first = batches.child(batch, batch['excerpts'][0])
    service.write(first, status='ready')
    fallback = batches.child(batch, batch['excerpts'][1])
    for stage in ('original', 'dub-preview'):
        output = service.folder(fallback['id']) / f'{stage}.wav'
        output.touch()
        service.artifact(fallback, output, stage, stage, 'audio', 'Source')
    service.write(fallback, status='complete', latest_render='preview', preparation_incomplete=True)
    calls = []

    async def cache_source(row, stop):
        calls.append(('cache', row['active_excerpt']))
        batches.write(row, source_cache_status='excerpt-fallback')

    async def prepare(project, stop):
        calls.append(('prepare', project['id']))
        service.write(project, status='ready', preparation_incomplete=False)

    monkeypatch.setattr(batches, 'cache_source', cache_source)
    monkeypatch.setattr(service, 'prepare', prepare)
    planned = client.get(path).json()
    assert planned['prepared'] == 1
    assert planned['excerpts'][1]['rendered'] and planned['excerpts'][1]['preparation_incomplete']
    assert client.post(path + '/prepare', headers=HEADERS).status_code == 202
    complete = wait(client, path, 'review')
    missing = batch['excerpts'][2]['id']
    assert calls == [('prepare', fallback['id']), ('cache', missing), ('prepare', missing)]
    assert complete['prepared'] == 3 and complete['excerpts'][1]['rendered']
    assert client.post(path + '/prepare', headers=HEADERS).status_code == 202
    wait(client, path, 'review')
    assert len(calls) == 3


def test_manual_stop_survives_a_late_checkpoint_during_shutdown(tmp_path, monkeypatch):
    import asyncio
    from types import SimpleNamespace
    from mymio_heart.revoice_batch import RevoiceBatches
    from mymio_heart.revoice_extension import Revoice
    from mymio_heart.voice_import_source import ImportCancelled

    async def scenario():
        service = Revoice(SimpleNamespace(state=SimpleNamespace(store=SimpleNamespace(root=tmp_path))))
        batches = RevoiceBatches(service)
        began = asyncio.Event()
        identifier = 'f' * 32

        async def autodub(row, stop, retry_existing):
            began.set()
            while not stop.is_set():
                await asyncio.sleep(.01)
            batches.write(row, stage='Saving a completed excerpt')
            assert not batches.batch(identifier)['resume_on_start']
            raise ImportCancelled()

        monkeypatch.setattr(batches, 'autodub', autodub)
        row = {'id': identifier, 'source': {}, 'status': 'planned', 'excerpts': [], 'artifacts': []}
        batches.queue(row, 'autodub', True)
        await asyncio.wait_for(began.wait(), 3)
        batches.cancel(identifier)
        await batches.close()
        stopped = batches.batch(identifier)
        assert stopped['status'] == 'cancelled' and stopped['retry_existing']
        assert not stopped['resume_on_start']
        reopened = RevoiceBatches(service)
        await reopened.recover()
        assert not reopened.tasks

    asyncio.run(scenario())

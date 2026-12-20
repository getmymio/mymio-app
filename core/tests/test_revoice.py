import asyncio
import json
import math
from pathlib import Path
import shutil
from threading import Event
import time
from types import SimpleNamespace
import wave

from fastapi.testclient import TestClient
import pytest

from mymio_heart import revoice_media as media
from mymio_heart.app import create_app
from mymio_heart.engine import write_pcm
from mymio_heart.revoice_extension import ProjectSource, Revoice
from mymio_heart.revoice_worker import build_cues, caption_review, detailed_diarization, match_speakers
from mymio_heart.storage import Store
from mymio_heart.voice_import_source import ImportCancelled, ffmpeg_tool


HEADERS = {'X-Mymio-Revoice': '1'}


def tone(path, seconds, rate=48000):
    samples = (int(6500 * math.sin(index * 2 * math.pi * 233 / rate)) for index in range(round(seconds * rate)))
    write_pcm(path, b''.join(value.to_bytes(2, 'little', signed=True) for value in samples), rate)


def wait(client, identifier, status):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        current = client.get(f'/api/revoice/projects/{identifier}').json()
        if current['status'] == status:
            return current
        assert current['status'] != 'failed', current
        time.sleep(.03)
    pytest.fail(f'The project did not reach {status}: {current}')


def test_revoice_bounds_media_and_uses_only_canonical_youtube():
    with pytest.raises(ValueError, match='six minutes'):
        ProjectSource(youtube_url='https://youtu.be/VtySi0i0Yjw', start=0, end=361)
    with pytest.raises(ValueError, match='YouTube'):
        ProjectSource(youtube_url='https://localhost:8765/VtySi0i0Yjw', start=0, end=30)
    with pytest.raises(ValueError, match='each known voice once'):
        ProjectSource(youtube_url='https://youtu.be/VtySi0i0Yjw', start=0, end=30, speaker_profile_ids=['host', 'host'])
    payload = ProjectSource(youtube_url='https://youtu.be/VtySi0i0Yjw?si=ignored', start=2, end=30)
    assert payload.youtube_url == 'https://www.youtube.com/watch?v=VtySi0i0Yjw'


def test_guest_recording_handoff_reuses_authorized_local_media_and_creates_dub(tmp_path, monkeypatch):
    if not ffmpeg_tool('ffmpeg', required=False):
        pytest.skip('Test guest recording needs FFmpeg.')
    app = create_app(tmp_path)
    guest_id = 'b' * 32
    starting = '/api/revoice/uploads/from-guest/' + guest_id

    async def prepare(service, row, stop):
        assert service.upload(row['source']['upload_id'])['origin'] == 'guest_recording'
        service.write(row, status='ready')

    monkeypatch.setattr(Revoice, 'prepare', prepare)
    with TestClient(app, client=('127.0.0.1', 5000)) as client:
        room = app.state.guest_room
        room.storage.mkdir(parents=True)
        file = room.storage / (guest_id + '.wav')
        tone(file, 1.5)
        app.state.store.data['guest_room_recordings'] = [{'id': guest_id, 'name': 'Ada', 'extension': '.wav'}]
        assert client.post(starting).status_code == 403
        prepared = client.post(starting, headers=HEADERS).raise_for_status().json()
        assert prepared['origin'] == 'guest_recording' and prepared['expected_speakers'] == 1
        assert prepared['name'] == 'Ada.wav' and not prepared['has_video']
        assert 'path' not in prepared
        assert client.post(starting, headers=HEADERS).json() == prepared
        details = client.get('/api/revoice/uploads/' + prepared['id']).raise_for_status()
        assert details.headers['cache-control'] == 'no-store' and details.json() == prepared
        created = client.post('/api/revoice/projects', headers=HEADERS, json={'upload_id': prepared['id'],
            'start': 0., 'end': 1., 'source_language': 'pl', 'target_language': 'en',
            'expected_speakers': 1, 'editor_workflow': True}).raise_for_status().json()
        assert wait(client, created['id'], 'ready')['source']['upload_id'] == prepared['id']
        assert len(list((app.state.revoice.root / 'uploads').iterdir())) == 1


def test_full_queue_keeps_project_creation_clean_and_persists_a_queued_stop(tmp_path, monkeypatch):
    async def wait_for_stop(*args):
        await asyncio.Event().wait()

    monkeypatch.setattr(Revoice, 'prepare', wait_for_stop)
    app = create_app(tmp_path)
    route = '/api/revoice/projects'
    payload = {'youtube_url': 'https://youtu.be/VtySi0i0Yjw', 'start': 0., 'end': 3.}
    with TestClient(app, client=('127.0.0.1', 5000)) as client:
        accepted = [client.post(route, headers=HEADERS, json=payload) for _ in range(8)]
        assert all(result.status_code == 202 for result in accepted)
        service = app.state.revoice
        directories = list((service.root / 'projects').iterdir())
        assert client.post(route, headers=HEADERS, json=payload).status_code == 429
        assert list((service.root / 'projects').iterdir()) == directories
        identifier = accepted[-1].json()['id']
        assert client.post(f'{route}/{identifier}/cancel', headers=HEADERS).json()['stopping']
        current = wait(client, identifier, 'cancelled')
        assert current['stage'] == 'Stopped before processing began'
        recorded = json.loads((service.folder(identifier) / 'project.json').read_text('utf-8'))
        assert recorded['status'] == 'cancelled'
        assert recorded['resume_on_start'] is False
        assert client.post(route, headers=HEADERS, json=payload).status_code == 202


def test_unreadable_excerpt_does_not_break_project_history(tmp_path):
    app = create_app(tmp_path)
    route = '/api/revoice/projects'
    with TestClient(app, client=('127.0.0.1', 5000)) as client:
        service = app.state.revoice
        good, damaged = 'a' * 32, 'b' * 32
        for identifier in (good, damaged):
            service.folder(identifier).mkdir(parents=True)
        service.write({'id': good, 'status': 'ready', 'source': {'start': 0., 'end': 1.},
                       'artifacts': [], 'cues': [], 'speakers': []})
        (service.folder(damaged) / 'project.json').write_text('{"status":', 'utf-8')
        assert [item['id'] for item in client.get(route).json()] == [good]
        response = client.get(f'{route}/{damaged}')
        assert response.status_code == 409 and 'unreadable project data' in response.json()['detail']


def test_stopping_optional_automatic_lip_sync_keeps_the_current_dub_available(tmp_path, monkeypatch):
    service = Revoice(SimpleNamespace(state=SimpleNamespace(store=Store(tmp_path))))
    identifier = 'c' * 32
    service.folder(identifier).mkdir(parents=True)
    row = {'id': identifier, 'status': 'queued', 'stage': 'Waiting', 'artifacts': [],
           'source': {'start': 0., 'end': 1., 'target_language': 'en'}}

    async def render_then_stop(project, stop):
        service.write(project, latest_render='current-dub', stage='Applying lip-sync',
                      automatic_lipsync_status={'state': 'running', 'render': 'current-dub', 'applied': 0})
        stop.set()
        raise ImportCancelled()

    monkeypatch.setattr(service, 'render_timeline', render_then_stop)
    asyncio.run(service.run(row, 'render_timeline', Event()))
    saved = service.project(identifier)
    assert saved['status'] == 'complete' and saved['progress'] == 100
    assert saved['latest_render'] == 'current-dub'
    assert saved['automatic_lipsync_status']['state'] == 'stopped'


def test_speaker_boundary_splits_a_short_interjection_and_flags_overlap():
    tokens = [{'start': left, 'end': right, 'word': text, 'probability': .98} for left, right, text in
              [(14.4, 14.8, ' karty.'), (15., 15.23, ' Trzy?'), (15.8, 16.04, ' Trzy.'), (16.1, 16.4, ' Jasne.')]]
    turns = [{'start': left, 'end': right, 'speaker_id': speaker} for left, right, speaker in
             [(10, 14.9, 'persona-1'), (14.95, 15.32, 'persona-2'), (15.7, 20, 'persona-1')]]
    cues = build_cues(tokens, turns, [{'start': 15.86, 'end': 16.02}])
    assert [(cue['source_text'], cue['speaker']) for cue in cues] == [
        ('karty.', 'persona-1'), ('Trzy?', 'persona-2'), ('Trzy.', 'unassigned'), ('Jasne.', 'persona-1')]
    assert cues[1]['start'] == 15. and cues[1]['end'] == 15.23


def test_ambiguous_echo_question_gets_an_independent_cue():
    lead = {'start': 10., 'end': 10.3, 'word': 'Trzy?', 'probability': .9}
    reply = {**lead, 'start': 10.71, 'end': 10.89, 'word': ' Trzy.'}
    cues = build_cues([lead, reply], [{'start': 9., 'end': 14., 'speaker_id': 'persona-1'}], [])
    assert [cue['speaker'] for cue in cues] == ['unassigned', 'persona-1']
    assert [cue['source_text'] for cue in cues] == ['Trzy?', 'Trzy.']


def test_draft_flags_unrecognized_speech_and_rejects_source_echo():
    from mymio_heart.revoice_extension import looks_translated, speech_gaps
    assert speech_gaps([(0., 4.)], [{'start': 1., 'end': 3.8}], 4.) == [(0., 1.)]
    assert not looks_translated('Nie, nie, nie!', 'Nie, nie, nie!')
    assert not looks_translated('Mam teorię, że dobre karty są w pudełkach.', 'Mam teorię, że karty są w pudełkach.')
    assert looks_translated('Mam teorię, że dobre karty są w pudełkach.', 'I think the good cards are in the boxes.')


def test_draft_assembly_preserves_original_outside_replaced_cues(tmp_path):
    guide, line, result = (tmp_path / name for name in ('guide.wav', 'line.wav', 'result.wav'))
    for path, frames in ((guide, 48000), (line, 9600)):
        with wave.open(str(path), 'wb') as audio:
            audio.setparams((2, 2, 48000, 0, 'NONE', ''))
            audio.writeframes(b'\x34\x12\x78\x12' * frames)
    media.assemble(result, [(.25, .75, line)], 1., source_bed=guide)
    with wave.open(str(guide), 'rb') as original, wave.open(str(result), 'rb') as draft:
        assert draft.getnframes() == original.getnframes()
        assert draft.readframes(2400) == original.readframes(2400)
        draft.setpos(24000)
        assert draft.readframes(2400) == bytes(2400 * 4)
        original.setpos(40000)
        draft.setpos(40000)
        assert draft.readframes(2400) == original.readframes(2400)


def test_successful_studio_audio_stage_saves_playable_checkpoint(tmp_path):
    service = Revoice(SimpleNamespace(state=SimpleNamespace(store=Store(tmp_path))))
    row = {'id': 'a' * 32, 'artifacts': []}
    folder = service.folder(row['id'])
    folder.mkdir(parents=True)
    source, target = folder / 'source.wav', folder / 'restored.wav'
    tone(source, .2)

    args = (row, Event(), source, target, shutil.copyfile, (source, target), 'restored', 'Restored dialogue')
    assert asyncio.run(service.optional_audio_stage(*args)) == target
    assert service.asset(row, 'restored') == target
    assert row['artifacts'][0]['kind'] == 'audio'
    assert row['artifacts'][0]['stage'] == 'Restoration'
    target.unlink()
    assert asyncio.run(service.optional_audio_stage(*args)) == target
    assert target.is_file()


def test_studio_cleanup_filters_before_and_after_akustia_models(tmp_path, monkeypatch):
    calls, progress = [], []

    def copy_stage(name):
        def process(source, target, report, _stop):
            calls.append(name)
            report(name, 100, 'Done')
            shutil.copyfile(source, target)
        return process

    def split(source, folder, report, stop):
        stem, backing = folder / 'speech.wav', folder / 'music.wav'
        copy_stage('separation')(source, stem, report, stop)
        shutil.copyfile(source, backing)
        return stem, backing

    engines = SimpleNamespace(
        catalog=lambda: [{'id': model, 'ready': True} for model in
                         ('bs-roformer', 'mel-band-dereverb', 'mossformer-se', 'mossformer-sr')],
        separate=split, dereverb_vocal=copy_stage('dereverb'), enhance_vocal=copy_stage('denoise'),
        restore_vocal=lambda _model, *args: copy_stage('restore')(*args),
    )

    async def runtime():
        return SimpleNamespace(engines=engines)

    def filter_audio(source, target, _stop, *, high_pass=True, low_pass=True):
        calls.append((high_pass, low_pass))
        shutil.copyfile(source, target)
        return target

    def level(source, target, _stop):
        calls.append('level')
        shutil.copyfile(source, target)
        return target

    monkeypatch.setattr(media, 'clean', filter_audio)
    monkeypatch.setattr(media, 'level', level)
    service = Revoice(SimpleNamespace(state=SimpleNamespace(store=Store(tmp_path),
                                                            akustia=SimpleNamespace(new_job_runtime=runtime))))
    monkeypatch.setattr(service, 'stage', lambda _row, _name, value: progress.append(value))
    row = {'id': 'a' * 32, 'source': {'cleanup': 'studio', 'restoration': 'balanced'}, 'artifacts': [], 'duration': 1.}
    folder = service.folder(row['id'])
    folder.mkdir(parents=True)
    source = folder / 'original.wav'
    tone(source, 1.)
    service.artifact(row, source, 'original', 'Original audio', 'audio', 'Source')
    # A legacy fallback used the canonical checkpoint. It must be replaced.
    fallback = folder / 'source-preview.wav'
    shutil.copyfile(source, fallback)
    service.artifact(row, fallback, 'levelled', 'Original dialogue for review', 'audio', 'Level')

    result, *_ = asyncio.run(service.prepare_audio(row, Event()))

    assert result.name == 'levelled.wav'
    assert calls == ['separation', (True, False), 'dereverb', 'denoise', (False, True), 'restore', 'level']
    assert {29, 41, 46, 56} <= set(progress)
    calls.clear()
    assert asyncio.run(service.prepare_audio(row, Event()))[0] == result
    assert calls == []


def test_studio_cleanup_uses_installed_revoice_scene_model_and_reuses_saved_stems(tmp_path, monkeypatch):
    from mymio_heart import revoice_scene_separator

    if not ffmpeg_tool('ffmpeg', required=False):
        pytest.skip('FFmpeg is unavailable')
    calls = []
    service = Revoice(SimpleNamespace(state=SimpleNamespace(store=Store(tmp_path))))
    row = {'id': 'f' * 32, 'source': {'cleanup': 'studio', 'restoration': 'off'}, 'artifacts': [], 'duration': 1.}
    folder = service.folder(row['id'])
    folder.mkdir(parents=True)
    source = folder / 'original.wav'
    tone(source, 1.)
    service.artifact(row, source, 'original', 'Original audio', 'audio', 'Source')

    def separate(root, mode, source, work, report, stop, *, cpu_threads):
        calls.append((root, mode, cpu_threads))
        work.mkdir()
        stems = [(role, work / (role + '.wav')) for role in ('effects', 'music', 'dialogue')]
        for role, path in stems:
            shutil.copyfile(source, path)
        return stems

    monkeypatch.setattr(revoice_scene_separator, 'status', lambda _root: {'scene': {'ready': True}})
    monkeypatch.setattr(revoice_scene_separator, 'separate', separate)
    result, engines, installed = asyncio.run(service.prepare_audio(row, Event()))
    assert len(calls) == 1 and calls[0][:2] == (tmp_path, 'scene')
    assert engines is None and installed == set()
    assert result.name == 'levelled.wav'
    assert media.wav_duration(service.checkpoint(row, 'isolated')) == pytest.approx(1)
    assert media.wav_duration(service.checkpoint(row, 'background')) == pytest.approx(1)

    monkeypatch.setattr(revoice_scene_separator, 'status', lambda _root: {'scene': {'ready': False}})
    assert asyncio.run(service.prepare_audio(row, Event()))[0] == result
    assert len(calls) == 1


def test_degraded_draft_can_retry_without_using_source_as_cleanup_checkpoint(tmp_path, monkeypatch):
    if not ffmpeg_tool('ffmpeg', required=False):
        pytest.skip('FFmpeg is unavailable')
    source = tmp_path / 'guide.wav'
    tone(source, 2.)
    app = create_app(tmp_path / 'data')
    with TestClient(app, client=('127.0.0.1', 5000)) as client:
        service = app.state.revoice
        level = media.level
        stopped = False

        def fail_once(source, target, stop):
            nonlocal stopped
            if not stopped:
                stopped = True
                raise RuntimeError('Local cleanup stopped')
            return level(source, target, stop)

        def analyze(*_args):
            return {'language': 'en', 'cues': [], 'turns': [], 'overlaps': [],
                    'vad_checked': True, 'speech_intervals': []}

        monkeypatch.setattr(media, 'level', fail_once)
        monkeypatch.setattr(service, 'analyze', analyze)
        upload = client.post('/api/revoice/uploads', headers=HEADERS,
                             files={'file': ('guide.wav', source.read_bytes(), 'audio/wav')}).json()
        result = client.post('/api/revoice/projects', headers=HEADERS, json={'upload_id': upload['id'], 'start': 0,
                                                                            'end': 2, 'automatic_draft': True})
        assert result.status_code == 202, result.text
        identifier = result.json()['id']
        degraded = wait(client, identifier, 'complete')
        assert degraded['preparation_incomplete'] is True
        assert degraded['unresolved_cues'] == 1
        assert 'levelled' not in {item['id'] for item in degraded['artifacts']}
        previous_audio = next(item['url'] for item in degraded['artifacts'] if item['id'].startswith('dub-'))

        retry = client.post(f'/api/revoice/projects/{identifier}/prepare', headers=HEADERS)
        assert retry.status_code == 202, retry.text
        reviewed = wait(client, identifier, 'ready')
        assert not reviewed['preparation_incomplete']
        assert 'preparation' not in {note['stage'] for note in reviewed['processing_notes']}
        assert 'levelled' in {item['id'] for item in reviewed['artifacts']}
        assert client.get(previous_audio).status_code == 200


def test_local_video_reaches_review_and_segmented_dub(tmp_path, monkeypatch):
    if not ffmpeg_tool('ffmpeg', required=False):
        pytest.skip('FFmpeg is unavailable')
    source = tmp_path / 'clip.mp4'
    guide = tmp_path / 'guide.wav'
    tone(guide, 3.4)
    media.ffmpeg(['-f', 'lavfi', '-i', 'color=blue:s=320x180:r=25', *media.input_file(guide),
                  '-t', '3.4', '-c:v', 'libx264', '-c:a', 'aac', source])
    app = create_app(tmp_path / 'data')
    with TestClient(app, client=('127.0.0.1', 5000)) as client:
        assert client.get('/api/revoice/status').status_code == 200
        assert any(item['id'] == 'revoice' for item in client.get('/api/extensions').json()['extensions'])
        assert client.post('/api/revoice/projects', json={'youtube_url': 'https://youtu.be/VtySi0i0Yjw',
                                                          'start': 0, 'end': 3}).status_code == 403
        uploaded = client.post('/api/revoice/uploads', headers=HEADERS,
                               files={'file': ('clip.mp4', source.read_bytes(), 'video/mp4')})
        assert uploaded.status_code == 201, uploaded.text
        assert uploaded.json()['has_video']
        store = app.state.store
        reference = store.file('references', 'take', 'wav')
        tone(reference, 2)
        store.add('references', {'id': 'take', 'path': str(reference), 'transcript': 'Cześć.'})
        store.add('profiles', {'id': 'host', 'name': 'Host', 'reference_id': 'take', 'checkpoint_id': 'fish-drama3', 'speed': 1})
        store.add('profiles', {'id': 'guest', 'name': 'Guest', 'reference_id': 'take', 'checkpoint_id': 'omnivoice', 'speed': 1})
        calls = []

        async def speak(payload):
            calls.append((payload.profile_id, payload.text, payload.checkpoint_id, payload.generation.language_id))
            item = 'dummy-' + str(len(calls))
            tone(store.file('audio', item, 'wav'), .78)
            return {'id': item, 'audio_url': f'/api/audio/{item}.wav'}

        turns = [{'speaker_id': 'persona-1', 'start': 0., 'end': 1.2},
                 {'speaker_id': 'persona-2', 'start': 1.7, 'end': 3.}]
        packet = {'language': 'pl', 'overlaps': [], 'turns': turns, 'speaker_matches': {
            'persona-1': {'status': 'suggested', 'speaker_id': 'my-voice-host'},
            'persona-2': {'status': 'review', 'speaker_id': None, 'candidate_speaker_id': 'my-voice-host'},
        }, 'cues': [
            {'id': 'cue-1', 'speaker': 'persona-1', 'start': 0., 'end': 1.2, 'source_text': 'Cześć.',
             'target_text': '', 'confidence': .99},
            {'id': 'cue-2', 'speaker': 'persona-2', 'start': 1.7, 'end': 3., 'source_text': 'Trzy?',
             'target_text': '', 'confidence': .96}]}

        def analyze(_row, _audio, _stop, target, _detailed_turns=None):
            from mymio_heart.voice_import_files import atomic_json
            atomic_json(target, packet)
            return packet

        monkeypatch.setattr(app.state, 'render_speech', speak)
        monkeypatch.setattr(app.state.revoice, 'analyze', analyze)
        result = client.post('/api/revoice/projects', headers=HEADERS, json={
            'upload_id': uploaded.json()['id'], 'start': 0, 'end': 3.2, 'source_language': 'pl', 'target_language': 'en',
            'speaker_profile_ids': ['host']})
        assert result.status_code == 202, result.text
        identifier = result.json()['id']
        review = wait(client, identifier, 'ready')
        assert [speaker['profile_id'] for speaker in review['speakers']] == ['host', None]
        artifacts = {item['id']: item for item in review['artifacts']}
        assert {'picture', 'original', 'filtered', 'cleaned', 'levelled', 'source-subtitles'} <= artifacts.keys()
        for track in ('persona-1-track', 'persona-2-track', 'unassigned-track'):
            assert client.get(artifacts[track]['url']).headers['content-type'] == 'audio/flac'
        assert all('path' not in item for item in review['artifacts'])
        translated = [{'id': cue['id'], 'speaker': cue['speaker'], 'start': cue['start'], 'end': cue['end'],
                       'source_text': cue['source_text'], 'target_text': text} for cue, text in zip(review['cues'], ('Hello.', 'Three?'))]
        speakers = [{'id': 'persona-1', 'label': 'Host', 'profile_id': 'host'},
                    {'id': 'persona-2', 'label': 'Guest', 'profile_id': 'guest'}]
        assert client.post(f'/api/revoice/projects/{identifier}/render', headers=HEADERS,
                           json={'cues': [{**translated[0], 'end': 2.}, translated[1]], 'speakers': speakers}).status_code == 422
        result = client.post(f'/api/revoice/projects/{identifier}/render', headers=HEADERS,
                             json={'cues': translated, 'speakers': speakers})
        assert result.status_code == 202, result.text
        completed = wait(client, identifier, 'complete')
        assert calls == [('host', 'Hello.', 'fish-drama3', 'en'), ('guest', 'Three?', 'omnivoice', 'en')]
        version = completed['latest_render']
        dub = next(item for item in completed['artifacts'] if item['id'] == 'dub-' + version)
        file = client.get(dub['url'])
        audio = tmp_path / 'dub.wav'
        audio.write_bytes(file.content)
        with wave.open(str(audio), 'rb') as wav:
            assert wav.getnchannels() == 2 and wav.getframerate() == 48000
            assert wav.getnframes() / wav.getframerate() == pytest.approx(3.2, abs=.03)
        video = next(item for item in completed['artifacts'] if item['id'] == 'video-' + version)
        assert client.get(video['url']).headers['content-type'] == 'video/mp4'
        assert [item['label'] for item in completed['artifacts'] if item['stage'] == 'Lines'] == ['Dubbed cue 1', 'Dubbed cue 2']
        from mymio_heart import revoice_lipsync

        synced = []

        def sync(_store, picture, guide, destination, mask, stop, report, *, output_audio):
            assert guide.suffix == '.wav' and output_audio == picture
            synced.append(picture.name)
            shutil.copyfile(picture, destination)
            return {'frames': 20, 'backend': 'test'}

        monkeypatch.setattr(revoice_lipsync, 'available', lambda _: True)
        monkeypatch.setattr(revoice_lipsync, 'render', sync)
        for first in (0., 1.7):
            mask = {'x': .1, 'y': .1, 'width': .4, 'height': .6, 'start': first, 'end': first + .8}
            assert client.post(f'/api/revoice/projects/{identifier}/lipsync', headers=HEADERS, json=mask).status_code == 202
            latest = wait(client, identifier, 'complete')
        assert synced[0] == 'dub.mp4' and synced[1].startswith('sync-')
        assert [mask['start'] for mask in latest['latest_sync']['masks']] == [0., 1.7]

        assert client.post(f'/api/revoice/projects/{identifier}/render', headers=HEADERS,
                           json={'cues': translated, 'speakers': speakers}).status_code == 202
        rerender = wait(client, identifier, 'complete')
        assert rerender['latest_render'] != version
        assert len(calls) == 2, 'Both fixed takes should be reused when rerendering.'

        first_draft = client.post(f'/api/revoice/projects/{identifier}/autodub', headers=HEADERS)
        assert first_draft.status_code == 202
        auto = wait(client, identifier, 'complete')
        assert auto['draft_review_required'] and auto['unresolved_cues'] == 0
        accepted = client.post(f'/api/revoice/projects/{identifier}/accept-draft', headers=HEADERS)
        assert accepted.status_code == 200
        assert accepted.json()['approved_at'] and not accepted.json()['draft_review_required']
        assert len(calls) == 2

        pending = app.state.revoice.project(identifier)
        pending['speakers'][1]['profile_id'] = None
        app.state.revoice.write(pending)
        assert client.post(f'/api/revoice/projects/{identifier}/autodub', headers=HEADERS).status_code == 202
        draft = wait(client, identifier, 'complete')
        assert draft['draft_review_required'] and draft['unresolved_cues'] == 1
        assert draft['draft_warnings'][0]['cue_id'] == 'cue-2'
        assert client.post(f'/api/revoice/projects/{identifier}/accept-draft', headers=HEADERS).status_code == 409
        kept = client.post(f'/api/revoice/projects/{identifier}/render', headers=HEADERS, json={
            'cues': [translated[0], {**translated[1], 'keep_original': True}],
            'speakers': [{**speakers[0]}, {**speakers[1], 'profile_id': None}],
            'repair_draft': True})
        assert kept.status_code == 202
        reviewed = wait(client, identifier, 'complete')
        assert reviewed['unresolved_cues'] == 0 and reviewed['cues'][1]['keep_original']
        assert len(calls) == 2

        project = app.state.revoice.project(identifier)
        project['source']['auto_lipsync'] = True
        app.state.revoice.write(project)
        monkeypatch.setattr(revoice_lipsync, 'proposal_available', lambda _: True)

        def propose(_store, _picture, cues, _stop, *, source_audio, max_masks):
            assert source_audio.is_file() and max_masks == 1
            assert [cue['id'] for cue in cues] == ['cue-1']
            return {'status': 'ready', 'masks': [{'start': 0., 'end': .8, 'x': .1, 'y': .1, 'width': .4, 'height': .6}]}

        monkeypatch.setattr(revoice_lipsync, 'propose_masks', propose)
        assert client.post(f'/api/revoice/projects/{identifier}/autodub', headers=HEADERS).status_code == 202
        automated = wait(client, identifier, 'complete')
        assert automated['automatic_lipsync_status']['state'] == 'applied'
        assert automated['latest_sync']['render'] == automated['latest_render']


def test_known_profiles_use_only_verified_local_recordings(tmp_path, monkeypatch):
    from mymio_heart import reference_speaker_check

    store = Store(tmp_path)
    service = Revoice(SimpleNamespace(state=SimpleNamespace(store=store)))
    row = {'id': 'a' * 32, 'source': {'speaker_profile_ids': ['host', 'crowd', 'missing']}, 'artifacts': []}
    service.folder(row['id']).mkdir(parents=True)
    for name in ('crowd', 'host-take'):
        path = store.file('references', name, 'wav')
        tone(path, 1.)
        store.add('references', {'id': name, 'path': str(path)})
    store.add('profiles', {'id': 'host', 'name': 'Host', 'reference_id': 'host-take'})
    store.add('profiles', {'id': 'crowd', 'name': 'Crowd', 'reference_id': 'crowd'})

    def check(_store, path, **_kwargs):
        return {'status': 'single_speaker' if path.stem == 'host-take' else 'multiple_speakers'}

    monkeypatch.setattr(reference_speaker_check, 'check_reference_speakers', check)
    assert service.known_references(row, Event(), True) == [
        {'speaker_id': 'my-voice-host', 'path': str(store.file('references', 'host-take', 'wav'))}]
    assert row['processing_notes'][0]['message'].startswith('2 of 3 selected voice profiles could not be verified')


def test_translation_retries_only_missing_lines_with_a_second_installed_model(tmp_path, monkeypatch):
    import asyncio
    from types import SimpleNamespace
    from mymio_heart import chat
    from mymio_heart.revoice_extension import Revoice
    from mymio_heart.revoice_worker import translation_schema

    service = Revoice(SimpleNamespace(state=SimpleNamespace(store=SimpleNamespace(root=tmp_path))))
    calls = []

    def installed(_store, candidates, _language):
        selected = next((candidate for candidate in candidates
                         if candidate in ('gemma4-e4b-it-q4_0', 'qwen3-4b-q4')), None)
        return {'id': selected} if selected else None

    async def draft(_store, messages, *_args, **_kwargs):
        import json
        batch = json.loads(messages[-1]['content'])
        grammar = translation_schema(messages)
        assert grammar['required'] == [f'cue-{index}' for index in range(1, len(batch) + 1)]
        calls.append((chat._inference_selection.get()['selected_model_id'], [item['text'] for item in batch]))
        if len(batch) == 2:
            return {'text': '\n```json\n{"cue-1":"I got this."}\n```\n'}
        return {'text': json.dumps({'cue-1': 'No, no.'})}

    monkeypatch.setattr(chat, 'ready_language_model', installed)
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, 'Ready'))
    monkeypatch.setattr(chat, '_infer', draft)
    row = {'id': 'a' * 32, 'source': {'target_language': 'en'}, 'progress': 88, 'detected_language': 'pl',
           'active_action': 'autodub', 'cues': [
               {'id': 'line-editor-ab38', 'start': 0., 'end': 1., 'source_text': 'Mam to.', 'target_text': ''},
               {'id': 'line-editor-3191', 'start': 1., 'end': 2., 'source_text': 'Nie, nie.', 'target_text': ''},
               {'id': 'line-editor-4a70', 'start': 2., 'end': 3., 'source_text': 'Tak.', 'target_text': 'Yes.'},
           ]}
    asyncio.run(service.translate(row, Event()))
    assert calls == [('gemma4-e4b-it-q4_0', ['Mam to.', 'Nie, nie.']), ('qwen3-4b-q4', ['Nie, nie.'])]
    assert row['translation'] == 'ready' and [cue['target_text'] for cue in row['cues']] == ['I got this.', 'No, no.', 'Yes.']


def test_translation_preserves_numbers_and_picks_models_for_both_languages():
    from mymio_heart import chat
    from mymio_heart.revoice_extension import looks_translated, translation_model_candidates

    assert looks_translated('Temperatura spadła do −2,5 stopnia.', 'The temperature fell to -2.5 degrees.')
    assert not looks_translated('Temperatura spadła do −2,5 stopnia.', 'The temperature fell to 2.5 degrees.')
    assert not looks_translated('Wracam za 5 minut.', 'I’ll be back in 10 minutes.')
    assert not looks_translated('Wracam za 5 minut.', 'I’ll be back in a minute.')
    assert 'polanka-4b-v0.3-q4' in translation_model_candidates({'en', 'pl'})
    assert 'croissant-1.3b-q4' in translation_model_candidates({'en', 'fr'})
    assert 'croissant-1.3b-q4' not in translation_model_candidates({'pl', 'fr'})
    assert 'bielik-4.5b-v3-q4' not in translation_model_candidates({'en', 'pl'})
    euro = next(model for model in chat.MODELS if model['id'] == 'eurollm-1.7b-it-q4')
    assert {'en', 'pl', 'de', 'fr', 'it', 'es', 'sv'} <= set(euro['language_codes'])


def test_save_reviewed_speaker_registers_one_voice_and_reuses_duplicate_request(tmp_path, monkeypatch):
    if not ffmpeg_tool('ffmpeg', required=False):
        pytest.skip('FFmpeg is unavailable')
    from mymio_heart import reference_preparation, reference_speaker_check
    from mymio_heart.asset_integrity import sha256_file
    from mymio_heart.request_receipts import fingerprint

    app = create_app(tmp_path / 'data')
    speaker_checks = []
    with TestClient(app, client=('127.0.0.1', 5000)) as client:
        service = app.state.revoice
        identifier = 'a' * 32
        folder = service.folder(identifier)
        folder.mkdir(parents=True)
        sample = folder / 'sample.wav'
        tone(sample, 4)
        project = {'id': identifier, 'source': {'start': 0., 'end': 4., 'target_language': 'en', 'cleanup': 'standard'},
                   'status': 'ready', 'speakers': [{'id': 'persona-1', 'sample_artifact': 'sample'}],
                   'artifacts': [], 'detected_language': 'pl'}
        service.artifact(project, sample, 'sample', 'Speaker sample', 'audio', 'Speakers')
        app.state.store.add('checkpoints', {'id': 'test-voice'})
        def check_speaker(store, path):
            speaker_checks.append(path)
            return {'status': 'single_speaker'}

        monkeypatch.setattr(reference_speaker_check, 'check_reference_speakers', check_speaker)
        monkeypatch.setattr(reference_preparation, 'prepare_reference_clip',
                            lambda store, path: {'path': str(path), 'original_path': str(path)})
        payload = {'name': 'Reviewed speaker', 'transcript': 'Witam na streamie.', 'checkpoint_id': 'test-voice',
                   'confirmed_single_speaker': True, 'rights_confirmed': True}
        endpoint = f'/api/revoice/projects/{identifier}/speakers/persona-1/save-voice'
        assert client.post(endpoint, headers=HEADERS, json={**payload, 'rights_confirmed': False}).status_code == 422
        created = client.post(endpoint, headers=HEADERS, json=payload)
        assert created.status_code == 201, created.text
        profile = created.json()
        assert profile['generation']['language_id'] == 'pl'
        speakers = client.get('/api/profiles').json()
        assert [voice['id'] for voice in speakers] == [profile['id']]
        saved = client.post(endpoint, headers=HEADERS, json=payload)
        assert saved.status_code == 201, saved.text
        assert saved.json()['reference_id'] == profile['reference_id']
        assert len(app.state.store.data['references']) == 1
        assert len(speaker_checks) == 1

        reference = app.state.store.data['references'][0]
        reference['revoice_receipt'] = fingerprint({'project': identifier, 'speaker': 'persona-1',
                                                    'file': sample.name, 'settings': payload})
        reference['normalization'] = {'source_sha256': sha256_file(Path(reference['original_path']))}
        legacy = client.post(endpoint, headers=HEADERS, json=payload)
        assert legacy.json()['id'] == profile['id']
        assert len(speaker_checks) == 1

        tone(sample, 3.7)
        changed = client.post(endpoint, headers=HEADERS, json=payload)
        assert changed.status_code == 201, changed.text
        assert changed.json()['id'] != profile['id']
        assert len(speaker_checks) == 2


def test_duration_fit_requires_a_shorter_translation_instead_of_truncating(tmp_path):
    path = Path(tmp_path) / 'long.wav'
    tone(path, 2.)
    with pytest.raises(ValueError, match='Shorten its translation'):
        media.duration_match(path, tmp_path / 'short.wav', .5, 4, Event())


def test_duration_fit_removes_model_padding_and_fades_cue_edges(tmp_path):
    if not shutil.which(ffmpeg_tool('ffmpeg')):
        pytest.skip('FFmpeg is unavailable')
    raw = tmp_path / 'raw.wav'
    tone(raw, .55)
    with wave.open(str(raw), 'rb') as source:
        audible = source.readframes(source.getnframes())
    padded = tmp_path / 'padded.wav'
    write_pcm(padded, b'\x00' * 32000 + audible + b'\x00' * 42000, 48000)
    fitted = tmp_path / 'fit.wav'
    media.duration_match(padded, fitted, .65, 1, Event())
    assert .55 < media.wav_duration(fitted) <= .65
    target = tmp_path / 'assembled.wav'
    media.assemble(target, [(.2, .85, fitted)], 1.)
    with wave.open(str(target), 'rb') as audio:
        assert audio.getnframes() == 48000
        audio.setpos(9600)
        assert audio.readframes(1) == b'\x00' * 4


def test_duration_fit_reclaims_long_internal_silence_and_keeps_both_phrases(tmp_path):
    if not ffmpeg_tool('ffmpeg', required=False):
        pytest.skip('FFmpeg is unavailable')
    import numpy as np

    rate, seconds = 48_000, .32
    times = np.arange(round(rate * seconds)) / rate
    phrases = [(6500 * np.sin(2 * np.pi * frequency * times)).astype('<i2') for frequency in (233, 487)]
    source, target = tmp_path / 'long-pause.wav', tmp_path / 'fitted.wav'
    write_pcm(source, phrases[0].tobytes() + b'\x00\x00' * round(.8 * rate) + phrases[1].tobytes(), rate)
    media.duration_match(source, target, .77, 'edited-line', Event())
    with wave.open(str(target), 'rb') as output:
        actual = np.frombuffer(output.readframes(output.getnframes()), dtype='<i2')[::2]
    assert .65 < len(actual) / rate <= .805
    for section, expected in ((actual[:4800], 233), (actual[-4800:], 487)):
        spectrum = abs(np.fft.rfft(section * np.hanning(len(section))))
        assert np.argmax(spectrum) * rate / len(section) == pytest.approx(expected, abs=10)
    assert np.max(np.abs(actual[int(.32 * rate):int(.4 * rate)])) < 40


def test_level_keeps_audio_at_the_end_of_the_timeline(tmp_path):
    if not shutil.which(ffmpeg_tool('ffmpeg')):
        pytest.skip('FFmpeg is unavailable')
    source, target = tmp_path / 'start.wav', tmp_path / 'levelled.wav'
    tone(source, 3.21)
    media.level(source, target, Event())
    with wave.open(str(target), 'rb') as audio:
        assert audio.getnframes() == round(3.21 * 48000)
        audio.setpos(audio.getnframes() - 200)
        assert any(audio.readframes(200))


def test_acoustic_anchors_keep_ambiguous_excerpt_speakers_unassigned():
    speakers = {'persona-1': [[1., 0.], [.99, .14]], 'persona-2': [[.71, .71]],
                'persona-3': [[.14, .99], [0., 1.]]}
    references = {'host': [[1., 0.]], 'guest': [[0., 1.]]}
    matches = match_speakers(speakers, references)
    assert matches['persona-1']['speaker_id'] == 'host'
    assert matches['persona-2']['speaker_id'] is None
    assert matches['persona-2']['status'] == 'review'
    assert matches['persona-3']['speaker_id'] == 'guest'
    assert matches['persona-3']['sample_count'] == 2


def test_detailed_turns_ignore_same_speaker_overlap_and_clamp_source_bounds():
    rows = [(-.25, 2., 'Y'), (1., 2.25, 'Y'), (2., 3.5, 'M'), (3., 3.6, 'Y'),
            (4., 4.5, 'G'), (4.2, 5., 'G'), (5.95, 6.7, 'G')]
    turns, overlaps, evidence = detailed_diarization(rows, 6.)
    assert turns[0] == {'start': 0., 'end': 2., 'speaker_id': 'persona-1'}
    assert [turn['speaker_id'] for turn in turns] == ['persona-1', 'persona-1', 'persona-2',
                                                     'persona-1', 'persona-3', 'persona-3']
    assert overlaps == [{'start': 2., 'end': 2.25}, {'start': 3., 'end': 3.5}]
    assert {'start': 0., 'end': 2., 'speaker_id': 'persona-1', 'cosine_to_centroid': 1.} in evidence


def test_empty_detailed_scan_uses_standard_turns_and_does_not_guess_when_unavailable(tmp_path, monkeypatch):
    from mymio_heart import revoice_worker, voice_import_analysis

    class Models:
        def __init__(self, *_args):
            pass

        def speakers(self, _audio):
            return {'turns': [{'speaker_id': 'persona-2', 'start': 0., 'end': 1.}], 'overlaps': [], 'measurements': []}

        def transcribe(self, *_args, **_kwargs):
            return {'words': [{'start': .1, 'end': .7, 'word': 'Hello', 'probability': .9}], 'recognition_language': 'en'}

    monkeypatch.setattr(voice_import_analysis, 'AcousticModels', Models)
    path = tmp_path / 'excerpt.wav'
    tone(path, 1.)
    spec = {'root': str(tmp_path), 'audio': str(path), 'language': 'en', 'detailed_turns': [],
            'diarize': True, 'vad': False, 'asr_model': 'small', 'threads': 1, 'expected_speakers': 2}

    standard = revoice_worker.analyze(spec)
    assert standard['speaker_analysis'] == 'standard'
    assert standard['cues'][0]['speaker'] == 'persona-2'
    unavailable = revoice_worker.analyze({**spec, 'diarize': False})
    assert unavailable['speaker_analysis'] == 'unavailable'
    assert unavailable['cues'][0]['speaker'] == 'unassigned'
    single = revoice_worker.analyze({**spec, 'diarize': False, 'expected_speakers': 1})
    assert single['speaker_analysis'] == 'single'
    assert single['turns'][0]['speaker_id'] == 'persona-1'


def test_revoice_asr_shares_vad_and_preserves_words_at_a_hard_window_boundary(tmp_path, monkeypatch, capsys):
    from mymio_heart import revoice_worker, voice_import_analysis

    calls = []

    class Models:
        def __init__(self, *_args):
            pass

        def speech(self, audio):
            calls.append('vad')
            return {'intervals': [(0., 25.)]}

        def speakers(self, audio, *, speech_intervals):
            assert speech_intervals == [(0., 25.)]
            return {'turns': [{'speaker_id': 'persona-1', 'start': 0., 'end': 25.}], 'overlaps': [], 'measurements': []}

        def transcribe(self, audio, language, **options):
            assert options['detect_language_spans'] is False
            duration = len(audio) / voice_import_analysis.RATE
            calls.append(duration)
            if duration > 10.:
                words = [{'word': 'Świetny', 'start': 23.8, 'end': 24.14, 'probability': .71}]
            else:
                # The second decode sees the same word with its midpoint just
                # after 24 seconds. Its local clock starts at 23.35 seconds.
                words = [{'word': 'Świetny', 'start': .55, 'end': .83, 'probability': .98},
                         {'word': ' test', 'start': .94, 'end': 1.3, 'probability': .97}]
            return {'words': words, 'recognition_language': language}

    monkeypatch.setattr(voice_import_analysis, 'AcousticModels', Models)
    path = tmp_path / 'excerpt.wav'
    tone(path, 25.)
    spec = {'root': str(tmp_path), 'audio': str(path), 'language': 'pl', 'diarize': True, 'vad': True,
            'asr_model': 'small', 'threads': 1, 'expected_speakers': 1}
    result = revoice_worker.analyze(spec)
    assert calls[0] == 'vad' and calls[1:] == pytest.approx([24.65, 1.65])
    assert [cue['source_text'] for cue in result['cues']] == ['Świetny test']
    assert result['cues'][0]['words'][0]['start'] == pytest.approx(23.90)
    progress = [json.loads(line.removeprefix('MYMIO_PROGRESS '))['percent'] for line in capsys.readouterr().out.splitlines()]
    assert progress == sorted(progress) and progress[-1] == 100
    calls.clear()
    monkeypatch.setattr(Models, 'speech', lambda *_args: {'intervals': []})
    quiet = revoice_worker.analyze(spec)
    assert quiet['cues'] == [] and quiet['vad_checked'] is True
    assert calls == []


def test_caption_review_requires_time_alignment_and_neighboring_agreement():
    words = [{'start': position / 2, 'end': position / 2 + .4, 'word': word, 'probability': confidence}
             for position, (word, confidence) in enumerate((('Najlepsze', .95), (' dropy', .95), (' kremium.', .46)))]
    cues = [{'id': 'cue-1', 'words': words}]
    captions = [{'tStartMs': 12000, 'segs': [{'utf8': word, 'tOffsetMs': position * 500}
                                            for position, word in enumerate(('Najlepsze', ' dropy', ' premium.'))]}]
    review = caption_review(cues, captions, 12)
    assert [(item['recognized'], item['caption']) for item in review] == [('kremium.', 'premium')]
    assert caption_review(cues, captions, 6) == []
    assert cues[0]['words'][2]['word'] == ' kremium.'


def test_local_excerpt_selects_source_language_and_seeks_full_recording(tmp_path):
    if not shutil.which(ffmpeg_tool('ffmpeg')):
        pytest.skip('FFmpeg is unavailable')
    video = tmp_path / 'whole.mkv'
    media.ffmpeg(['-f', 'lavfi', '-i', 'color=black:s=64x64:r=24:d=9',
                  '-f', 'lavfi', '-i', 'sine=frequency=220:duration=9',
                  '-f', 'lavfi', '-i', 'sine=frequency=660:duration=2',
                  '-filter_complex', '[2:a]adelay=7000[late]', '-map', '0:v', '-map', '1:a', '-map', '[late]',
                  '-c:v', 'libx264', '-c:a', 'pcm_s16le', '-metadata:s:a:0', 'language=eng',
                  '-metadata:s:a:1', 'language=pol', video])
    inspected = media.inspect_upload(video)
    excerpt = tmp_path / 'excerpt'
    excerpt.mkdir()
    audio, picture = media.acquire(None, {'start': 7.2, 'end': 8.2, 'source_language': 'pl'},
                                   {**inspected, 'path': video}, excerpt, Event())
    assert media.inspect_source(picture)['duration'] == pytest.approx(1, abs=.05)
    import soundfile as sf
    signal, rate = sf.read(audio, always_2d=True)
    assert len(signal) / rate == pytest.approx(1, abs=.01)
    positive_crossings = ((signal[:-1, 0] < 0) & (signal[1:, 0] >= 0)).sum()
    assert positive_crossings == pytest.approx(660, abs=3)


def test_split_speaker_tracks_keep_overlap_together_and_preserve_timeline(tmp_path):
    import numpy as np
    import soundfile as sf

    audio = tmp_path / 'cleaned.wav'
    rate = 48000
    signal = np.arange(rate * 3, dtype='int32') % 4000 + 1000
    sf.write(audio, signal.astype('int16'), rate)
    turns = [{'speaker_id': 'persona-1', 'start': .2, 'end': 1.6},
             {'speaker_id': 'persona-2', 'start': 1.4, 'end': 2.7}]
    overlap = [{'start': .7, 'end': .9}]
    parts = media.speaker_stems(audio, tmp_path, turns, overlap, Event())
    tracks = {part['speaker_id']: sf.read(part['path'], dtype='int16')[0].astype('int32') for part in parts}
    assert set(tracks) == {'persona-1', 'persona-2', 'unassigned'}
    np.testing.assert_array_equal(sum(tracks.values()), signal)
    assert tracks['unassigned'][round(1.5 * rate)] > 0
    assert tracks['unassigned'][round(.8 * rate)] > 0
    assert tracks['persona-1'][round(.8 * rate)] == 0

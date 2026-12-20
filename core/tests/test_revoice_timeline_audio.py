from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path
from threading import Event
import time

from fastapi.testclient import TestClient
import numpy as np
import pytest
import soundfile as sf

from mymio_heart.app import create_app
from mymio_heart.revoice_media import SAMPLE_RATE
from mymio_heart.revoice_timeline import Timeline, load_timeline, timeline_cues
from mymio_heart.revoice_timeline_media import render_timeline_media
from mymio_heart.voice_import_files import atomic_json
from mymio_heart.voice_import_source import ffmpeg_tool


HEADERS = {'X-Mymio-Revoice': '1'}
PROJECT = 'a' * 32


def tone(path, duration, level=.2):
    samples = level * np.sin(np.arange(round(duration * SAMPLE_RATE)) * 2 * np.pi * 200 / SAMPLE_RATE)
    sf.write(path, np.repeat(samples[:, None], 2, axis=1), SAMPLE_RATE)


def register_excerpt(service):
    folder = service.folder(PROJECT)
    folder.mkdir(parents=True)
    row = {'id': PROJECT, 'status': 'ready', 'duration': 1.0, 'prepared_at': 'prepared',
           'source': {'start': 0., 'end': 1., 'source_language': 'pl', 'target_language': 'en', 'cleanup': 'standard'},
           'artifacts': [], 'speakers': [{'id': 'unassigned', 'label': 'Unassigned speech'}],
           'cues': [{'id': 'a', 'speaker': 'unassigned', 'start': .1, 'end': .5,
                     'source_text': 'Raz i dwa', 'target_text': ''}]}
    tone(folder / 'source.wav', 1.)
    service.artifact(row, folder / 'source.wav', 'levelled', 'Cleaned audio', 'audio', 'Level')
    return row


def changes(current, **kwargs):
    return {**{key: current[key] for key in ('revision', 'reviewed', 'tracks', 'regions', 'masks')}, **kwargs}


def test_timeline_requires_explicit_overlap_assignments_and_keeps_old_edits_safe(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 40320)) as client:
        service = app.state.revoice
        row = register_excerpt(service)
        route = f'/api/revoice/projects/{PROJECT}/timeline'
        current = client.get(route).json()
        assert current['revision'] == 0 and current['unresolved'] == ['a']
        assert client.put(route, json=changes(current, reviewed=True), headers=HEADERS).status_code == 422
        regions = current['regions']
        speech = next(region for region in regions if region['id'] == 'a')
        speech.update(start=.45, end=.85,
                      lines=[{'id': 'a', 'track_id': 'host', 'source_text': 'Raz', 'target_text': 'One'},
                             {'id': 'b', 'track_id': 'guest', 'source_text': 'Dwa', 'target_text': 'Two'}])
        tracks = [*current['tracks'], {'id': 'host', 'name': 'Host'}, {'id': 'guest', 'name': 'Guest'}]
        payload = changes(current, reviewed=True, tracks=tracks, regions=regions)
        response = client.put(route, json=payload, headers=HEADERS)
        assert response.status_code == 200, response.text
        saved = response.json()
        assert saved['reviewed'] and saved['revision'] == 1 and not saved['unresolved']
        assert client.put(route, json=payload, headers=HEADERS).status_code == 409
        _, cues = timeline_cues(load_timeline(service, row))
        assert [(cue['speaker'], cue['start'], cue['end']) for cue in cues] == [('host', .45, .85), ('guest', .45, .85)]
        waveform = client.get(f'{route}/waveform/levelled').json()
        assert waveform['duration'] == pytest.approx(1.) and max(waveform['peaks']) == pytest.approx(.2, abs=.002)


def test_auto_approval_keeps_short_lines_in_review(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 40320)) as client:
        register_excerpt(app.state.revoice)
        project = f'/api/revoice/projects/{PROJECT}'
        path = f'{project}/timeline'
        timeline = client.get(path).json()
        timeline['tracks'].append({'id': 'host', 'name': 'Host'})
        region = next(item for item in timeline['regions'] if item['id'] == 'a')
        region.update(end=.13)
        region['lines'][0].update(track_id='host', target_text='One and two.')
        saved = client.put(path, headers=HEADERS, json=changes(timeline, reviewed=True))
        assert saved.status_code == 200, saved.text
        revision = saved.json()['revision']
        assert client.post(f'{path}/script', headers=HEADERS, json={'revision': revision, 'auto_accept': True}).status_code == 202
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            row = client.get(project).json()
            if row['status'] not in ('queued', 'running'):
                break
            time.sleep(.02)
        assert row['status'] == 'ready' and row['timeline_workflow']['stage'] == 'draft'
        assert '0.05 seconds' in row['message']
        assert client.post(f'{path}/approve', headers=HEADERS, json={'revision': revision}).status_code == 422

        latest = client.get(path).json()
        next(item for item in latest['regions'] if item['id'] == 'a')['end'] = .15
        updated = client.put(path, headers=HEADERS, json=changes(latest)).json()
        assert client.post(f'{path}/approve', headers=HEADERS, json={'revision': updated['revision']}).status_code == 200


def test_mix_preview_rejects_timeline_saved_while_mixing(tmp_path, monkeypatch):
    from mymio_heart import revoice_timeline_media

    entered, release = Event(), Event()

    def mix(_service, _row, _timeline, _generated, _speech, path, *_args, **_kwargs):
        entered.set()
        assert release.wait(10)
        tone(path, 1.)

    monkeypatch.setattr(revoice_timeline_media, 'write_mix', mix)
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 40320)) as client:
        service = app.state.revoice
        register_excerpt(service)
        path = f'/api/revoice/projects/{PROJECT}/timeline'
        current = client.get(path).json()
        with ThreadPoolExecutor(max_workers=1) as tasks:
            preview = tasks.submit(client.post, f'{path}/preview?revision=0', headers=HEADERS)
            try:
                assert entered.wait(10)
                current['tracks'][0]['gain_db'] = -4
                saved = client.put(path, headers=HEADERS, json=changes(current))
                assert saved.status_code == 200, saved.text
            finally:
                release.set()
            response = preview.result(timeout=10)
        assert response.status_code == 409
        assert not any(asset['id'] == 'editor-preview' for asset in service.project(PROJECT)['artifacts'])
        assert client.post(f'{path}/preview?revision=0', headers=HEADERS).status_code == 409
        latest = client.post(f'{path}/preview?revision=1', headers=HEADERS)
        assert latest.status_code == 200 and latest.json()['revision'] == 1
        assert client.get(latest.json()['url']).status_code == 200


def test_original_track_comparison_aligns_shared_speech_and_uses_only_the_current_dub(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 40320)) as client:
        service = app.state.revoice
        row = register_excerpt(service)
        route = f'/api/revoice/projects/{PROJECT}/timeline'
        current = client.get(route).json()
        regions = current['regions']
        speech = next(region for region in regions if region['id'] == 'a')
        speech.update(start=.45, end=.85,
                      lines=[{'id': 'a', 'track_id': 'host', 'source_text': 'Raz', 'target_text': 'One'},
                             {'id': 'b', 'track_id': 'guest', 'source_text': 'Dwa', 'target_text': 'Two'}])
        tracks = [*current['tracks'], {'id': 'host', 'name': 'Host'}, {'id': 'guest', 'name': 'Guest'}]
        payload = changes(current, reviewed=True, tracks=tracks, regions=regions)
        saved = client.put(route, json=payload, headers=HEADERS).json()
        assert set(saved['comparison']['original_tracks']) >= {'host', 'guest', 'unassigned'}
        path = route + '/compare/host'
        comparison = client.post(path, json={'revision': saved['revision']}, headers=HEADERS).json()
        assert comparison['translated_url'] is None
        assert comparison['original_is_shared']
        original_url = comparison['original_url']
        original = client.get(original_url)
        assert original.headers['content-type'] == 'audio/flac'
        audio, rate = sf.read(BytesIO(original.content))
        assert rate == SAMPLE_RATE and len(audio) == SAMPLE_RATE
        assert not np.any(audio[:int(.45 * rate)]) and not np.any(audio[int(.85 * rate):])
        assert np.max(np.abs(audio[int(.45 * rate):int(.85 * rate)])) == pytest.approx(.2, abs=.002)
        prefix = client.get(original_url, headers={'Range': 'bytes=0-3'})
        assert prefix.status_code == 206 and prefix.content == b'fLaC'
        assert client.post(path, json={'revision': saved['revision']}, headers=HEADERS).json()['original_url'] == original_url

        serial = 'render-id'
        render = service.folder(PROJECT) / 'host-dub.wav'
        tone(render, 1., .4)
        row = service.project(PROJECT)
        service.artifact(row, render, f'timeline-stem-{serial}-1', 'Host', 'audio', 'Timeline stems', track_id='host')
        service.write(row, latest_render=serial, timeline_rendered={'revision': saved['revision'], 'render': serial})
        assert client.get(route).json()['comparison']['translated_tracks'] == ['host']
        translated = client.post(path, json={'revision': saved['revision']}, headers=HEADERS).json()['translated_url']
        assert client.get(translated).content == render.read_bytes()

        saved['tracks'][-1]['muted'] = True
        masks = [{'id': 'remove-section', 'track_id': 'host', 'start': .6, 'end': .7, 'action': 'remove'}]
        next_revision = client.put(route, json=changes(saved, masks=masks), headers=HEADERS).json()
        assert not next_revision['comparison']['translated_tracks']
        assert client.post(path, json={'revision': saved['revision']}, headers=HEADERS).status_code == 409
        assert client.get(original_url).status_code == 409
        edited_url = client.post(path, json={'revision': next_revision['revision']}, headers=HEADERS).json()['original_url']
        edited, _ = sf.read(BytesIO(client.get(edited_url).content))
        assert not np.any(edited[int(.6 * rate):int(.7 * rate)])
        assert np.allclose(edited[:int(.6 * rate)], audio[:int(.6 * rate)])


def test_timeline_mix_preserves_overlapping_takes_and_applies_range_routing(tmp_path):
    if not ffmpeg_tool('ffmpeg', required=False):
        pytest.skip('FFmpeg is unavailable')
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 40320)):
        service = app.state.revoice
        row = register_excerpt(service)
        folder = service.folder(PROJECT)
        revision = folder / 'test-render'
        revision.mkdir()
        source = folder / 'generated.wav'
        tone(source, 1.)
        current = Timeline.model_validate({'revision': 0, 'tracks': [
            {'id': 'host', 'name': 'Host'}, {'id': 'guest', 'name': 'Guest'}, {'id': 'echo', 'name': 'Moved'}],
            'regions': [{'id': 'both', 'track_id': 'host', 'artifact_id': 'levelled', 'start': 0., 'end': 1.,
                         'lines': [{'id': 'one', 'track_id': 'host'}, {'id': 'two', 'track_id': 'guest'}]}],
            'masks': [{'id': 'mask-one', 'track_id': 'host', 'action': 'mute', 'start': .25, 'end': .5},
                      {'id': 'mask-two', 'track_id': 'host', 'action': 'move', 'target_track_id': 'echo',
                       'start': .5, 'end': .75}]})
        _, mix, stems = render_timeline_media(service, row, current, {'one': source, 'two': source}, revision, Event())
        combined, rate = sf.read(mix)
        assert rate == SAMPLE_RATE and len(combined) == SAMPLE_RATE
        assert np.max(np.abs(combined[4800:9600])) == pytest.approx(.4, abs=.002)
        assert np.max(np.abs(combined[14400:19200])) == pytest.approx(.2, abs=.002)
        host, _ = sf.read(stems['host'])
        moved, _ = sf.read(stems['echo'])
        assert not np.any(host[24000:36000])
        assert np.max(np.abs(moved[26400:33600])) == pytest.approx(.2, abs=.002)

        shared = current.model_dump()
        shared['tracks'].append({'id': 'shared', 'name': 'Overlap', 'kind': 'unassigned'})
        shared['regions'][0]['track_id'] = 'shared'
        shared['masks'][0]['track_id'] = 'shared'
        _, mix, stems = render_timeline_media(service, row, Timeline.model_validate(shared),
                                             {'one': source, 'two': source}, revision, Event())
        combined, _ = sf.read(mix)
        assert not np.any(combined[14400:19200])
        assert set(stems) == {'host', 'guest', 'echo'}


def test_original_line_follows_its_assigned_stem_with_or_without_captions(tmp_path):
    if not ffmpeg_tool('ffmpeg', required=False):
        pytest.skip('FFmpeg is unavailable')
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 40320)) as client:
        service = app.state.revoice
        row = register_excerpt(service)
        path = f'/api/revoice/projects/{PROJECT}/timeline'
        initial = client.get(path).json()
        initial['tracks'].append({'id': 'host', 'name': 'Host', 'gain_db': -6})
        source = next(region for region in initial['regions'] if region['id'] == 'a')
        source['lines'][0].update(track_id='host', source_text='', keep_original=True)
        saved = client.put(path, headers=HEADERS, json=changes(initial, reviewed=True))
        assert saved.status_code == 200, saved.text
        assert saved.json()['unresolved'] == []
        current = load_timeline(service, row)
        revision = service.folder(PROJECT) / 'kept-render'
        revision.mkdir()
        _, _, stems = render_timeline_media(service, row, current, {}, revision, Event())
        assert 'host' in stems and 'unassigned' not in stems
        audio, _ = sf.read(stems['host'])
        assert np.max(np.abs(audio)) == pytest.approx(.2 * 10 ** (-6 / 20), abs=.002)

        current.tracks[-1].muted = True
        _, audio_path, stems = render_timeline_media(service, row, current, {}, revision, Event())
        assert 'host' not in stems and 'unassigned' not in stems
        audio, _ = sf.read(audio_path)
        assert not np.any(audio[round(.1 * SAMPLE_RATE):round(.5 * SAMPLE_RATE)])

        saved = saved.json()
        next(region for region in saved['regions'] if region['id'] == 'a')['artifact_id'] = None
        assert client.put(path, headers=HEADERS, json=changes(saved)).status_code == 422


def test_seed_preserves_untranscribed_overlap_without_doubling_original_audio(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 40320)) as client:
        service = app.state.revoice
        row = register_excerpt(service)
        service.write(row, overlaps=[{'start': .6, 'end': .75}, {'start': .7, 'end': .8}])
        route = f'/api/revoice/projects/{PROJECT}/timeline'
        document = client.get(route).json()
        regions = sorted(document['regions'], key=lambda value: value['start'])
        assert regions[0]['start'] == 0. and regions[-1]['end'] == 1.
        assert all(left['end'] == right['start'] for left, right in zip(regions, regions[1:]))
        missing_words = [region for region in regions if region['track_id'] == 'unassigned' and not region['lines']]
        assert [(region['start'], region['end']) for region in missing_words] == [(.6, .8)]
        assert all(region['id'] in document['unresolved'] for region in missing_words)


def test_focused_separation_queues_without_replacing_timeline_and_exposes_verified_source(tmp_path, monkeypatch):
    from mymio_heart import revoice_timeline

    if not ffmpeg_tool('ffmpeg', required=False):
        pytest.skip('FFmpeg is unavailable')

    async def no_runtime(service, row, asset_id, clip, work, stop, report):
        return clip, None, False

    def recognize(command, **kwargs):
        atomic_json(Path(command[-1]), {'turns': [{'speaker_id': 'persona-1', 'start': 0., 'end': .2}],
                                        'overlaps': [{'start': .2, 'end': .38}],
                                        'cues': [{'id': 'focus-a', 'speaker': 'persona-1', 'start': .02, 'end': .18,
                                                  'source_text': 'Raz'},
                                                 {'id': 'focus-b', 'speaker': 'unassigned', 'start': .22, 'end': .36,
                                                  'source_text': 'Dwa'}]})

    monkeypatch.setattr(revoice_timeline, '_focused_dialogue', no_runtime)
    monkeypatch.setattr(revoice_timeline, '_asr_settings', lambda _: ('tiny', True, True))
    monkeypatch.setattr(revoice_timeline, 'runtime_python', lambda _: 'python')
    monkeypatch.setattr(revoice_timeline, 'run_process', recognize)
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 40320)) as client:
        register_excerpt(app.state.revoice)
        route = f'/api/revoice/projects/{PROJECT}/timeline'
        response = client.post(route + '/separation', json={'revision': 0, 'start': .1, 'end': .5, 'region_id': 'a'},
                               headers=HEADERS)
        assert response.status_code == 202, response.text
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            timeline = client.get(route).json()
            if timeline['separation']['status'] != 'queued' and timeline['separation']['status'] != 'running':
                break
            time.sleep(.03)
        assert timeline['separation']['status'] == 'complete', timeline['separation']
        assert timeline['revision'] == 0 and timeline['unresolved'] == ['a']
        single, shared = timeline['separation']['proposals']
        assert single['start'] == pytest.approx(.12) and single['source_start'] == pytest.approx(.02)
        assert client.get(route + '/waveform/' + single['artifact_id']).status_code == 200
        assert shared['artifact_id'] is None and shared['track_id'] == 'unassigned'

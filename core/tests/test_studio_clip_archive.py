import os
import subprocess
import threading

from fastapi.testclient import TestClient
import pytest

from mymio_heart import studio_clip_farm as farm
from mymio_heart.app import create_app
from mymio_heart.storage import Store
from mymio_heart.voice_import_files import atomic_json
from mymio_heart.voice_import_source import ffmpeg_tool


EXPORTS = '/api/studio/video/clip-exports'
SOURCE, BATCH, CLIP = '1'*32, '2'*32, '3'*32


def review(root, title, job=None, layout='vertical'):
    source = root/'studio-video'/'sources'/SOURCE
    meta = dict(id=SOURCE, name='Łódź.mp4', twitch_clip={'id': 'TwitchClip-abc'},
                duration=1., has_audio=False)
    atomic_json(source/'source.json', meta)
    spec = dict(start=0., end=1., format=layout, panels=[dict(source='screen', x=0., y=0., w=1., h=1.)],
                scenes=[dict(start=0., end=1.)])
    clip = dict(id=CLIP, revision=1, title=title, spec=spec, status='accepted',
                files=dict(job=job, srt=False) if job else None)
    atomic_json(farm.batch_path(source, BATCH), dict(clips=[clip]))
    return source, meta


def test_every_version_survives_edits_source_removal_and_restart(tmp_path):
    ffmpeg = ffmpeg_tool('ffmpeg', required=False)
    if not ffmpeg:
        pytest.skip('FFmpeg required')
    store = Store(tmp_path)
    folder, meta = review(tmp_path, 'Żółta kartka')
    subprocess.run([ffmpeg, '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=d=1:s=320x180:r=12',
                    '-c:v', 'libx264', '-threads', '1', '-f', 'mp4', folder/'source.media'], check=True)
    batch = farm.batch_path(folder, BATCH).parent
    atomic_json(batch/'transcript.json', [dict(start=.1, end=.9, text='Pięknie!')])
    media = []
    for job, title, layout in [('a'*32, 'Żółta kartka', 'vertical'), ('b'*32, 'Replay', 'square')]:
        review(tmp_path, title, layout=layout)
        selected = farm.export_selection(folder, BATCH, {CLIP: 1})
        farm.encode(store, folder, meta, BATCH, selected, job, threading.Event(), lambda *_: None)
        mp4 = batch/job/(CLIP+'.mp4')
        media.append(mp4.read_bytes())
        mp4.unlink()
        mp4.with_suffix('.srt').unlink(missing_ok=True)
        (batch/'transcript.json').unlink(missing_ok=True)
    (folder/'source.json').unlink()
    (folder/'source.media').unlink()
    with TestClient(create_app(tmp_path)) as client:
        page = client.get(EXPORTS, params={'limit': 1}).raise_for_status().json()
        assert page['total'] == 2 and len(page['exports']) == 1
        latest = page['exports'][0]
        assert latest['title'] == 'Replay' and latest['format'] == 'square'
        assert latest['source_id'] == SOURCE and latest['source_name'] == 'Łódź.mp4'
        assert latest['duration'] == 1 and latest['srt_url'] is None
        assert client.get(latest['mp4_url']).content == media[1]
        assert client.get(EXPORTS + '/' + latest['id'] + '/srt').status_code == 404
        first, = client.get(EXPORTS, params={'offset': 1}).json()['exports']
        assert first['title'] == 'Żółta kartka' and first['format'] == 'vertical'
        assert client.get(first['mp4_url']).content == media[0]
        assert 'Pięknie!' in client.get(first['srt_url']).text
        assert client.get(EXPORTS, params={'q': 'ŻÓŁTA'}).json()['exports'] == [first]
        assert client.get(EXPORTS, params={'q': 'ŁÓDŹ'}).json()['total'] == 2
        from mymio_heart.studio_clip_archive import archived_twitch_ids
        assert archived_twitch_ids(client.app.state.store) == {'TwitchClip-abc'}


def test_removing_old_recording_before_opening_library_keeps_exports(tmp_path):
    job = 'c'*32
    folder, _ = review(tmp_path, 'My first cut', job)
    (folder/'source.media').write_bytes(b'original')
    output = farm.batch_path(folder, BATCH).parent/job
    output.mkdir()
    (output/(CLIP+'.mp4')).write_bytes(b'finished video')
    with TestClient(create_app(tmp_path)) as client:
        client.delete('/api/studio/video/sources/'+SOURCE).raise_for_status()
        item, = client.get(EXPORTS).raise_for_status().json()['exports']
        assert client.get(item['mp4_url']).content == b'finished video'


def test_existing_exports_are_imported_once_when_hardlinks_unavailable(tmp_path, monkeypatch):
    job = 'c'*32
    folder, _ = review(tmp_path, 'Before the upgrade', job)
    output = farm.batch_path(folder, BATCH).parent/job
    output.mkdir()
    media = output/(CLIP+'.mp4')
    media.write_bytes(b'finished video')
    (output/'draft.mp4').write_bytes(b'unrelated file')

    def unsupported(*_args, **_kwargs):
        raise OSError('No hard links on this volume')

    monkeypatch.setattr(os, 'link', unsupported)
    with TestClient(create_app(tmp_path)) as client:
        item, = client.get(EXPORTS).raise_for_status().json()['exports']
        assert item['title'] == 'Before the upgrade'
        assert client.get(EXPORTS).json()['exports'] == [item]
        assert media.read_bytes() == b'finished video'
        media.unlink()
        assert client.get(item['mp4_url']).content == b'finished video'
        assert client.get(EXPORTS + '/not-an-id/mp4').status_code == 404
        assert client.get(EXPORTS + '/' + item['id'] + '/json').status_code in (404, 422)


def test_recover_older_layout_even_if_review_changed_or_another_batch_is_unreadable(tmp_path):
    ffmpeg = ffmpeg_tool('ffmpeg', required=False)
    if not ffmpeg:
        pytest.skip('FFmpeg required')
    folder, _ = review(tmp_path, 'First win', layout='square')
    atomic_json(farm.batch_path(folder, 'e'*32), {'clips': None})
    job = farm.batch_path(folder, BATCH).parent/('d'*32)
    job.mkdir()
    media = job/(CLIP+'.mp4')
    subprocess.run([ffmpeg, '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=d=2:s=320x180:r=12',
                    '-c:v', 'libx264', '-threads', '1', media], check=True)
    with TestClient(create_app(tmp_path)) as client:
        first, = client.get(EXPORTS).raise_for_status().json()['exports']
        assert first['duration'] == 2 and first['format'] == 'landscape'
        assert client.get(first['mp4_url']).content == media.read_bytes()

import json
import subprocess
import threading
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.voice_import_source import ffmpeg_tool, ImportCancelled
from test_studio_clip_farm import BASE, finish

URL = 'twitch.tv/Example_1/clips?filter=clips&range=7d'
ENDPOINT = BASE + '/clip-twitch/clips'


def test_channel_route_rejects_untrusted_links(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        assert client.post(ENDPOINT, json={'url': 'https://example.org/me/clips'}).status_code == 422


def fake_channel(monkeypatch):
    from mymio_heart import studio_clip_channels as ch
    downloads = []

    def listing(login, stop, **auth):
        assert login == 'example_1'
        for slug in ('One', 'Two', 'One', 'Three'):
            yield dict(id=slug, title=f'Ładny / klip {slug}', creator='Sam', views=123, duration=12,
                       created_at='2025-12-12T12:00:00Z', url='https://clips.twitch.tv/' + slug)

    def download(cli, slug, target, stop, report):
        downloads.append(slug)
        target.write_bytes(b'video-' + slug.encode())

    monkeypatch.setattr(ch, 'iter_clips', listing)
    monkeypatch.setattr(ch, 'download_clip', download)
    monkeypatch.setattr(ch, 'ensure_cli', lambda *args: Path('TwitchDownloaderCLI'))
    monkeypatch.setattr(ch, 'inspect_source', lambda path: dict(duration=12.1, width=1280, height=720,
                        video_codec='h264', has_audio=True, audio_tracks=[]))
    return ch, downloads


def test_channel_import_skip_repeats_review_and_originals(tmp_path, monkeypatch):
    ch, downloads = fake_channel(monkeypatch)
    monkeypatch.setattr(ch, 'archived_twitch_ids', lambda store: {'Three'})
    with TestClient(create_app(tmp_path)) as client:
        response = client.post(ENDPOINT, json={'url': URL, 'token': 'only-in-memory'})
        result = finish(client, response)
        assert result['downloaded'] == 2 and result['skipped'] == 1
        assert downloads == ['One', 'Two']
        assert 'only-in-memory' not in json.dumps(client.app.state.store.data)
        library = client.get(ENDPOINT, params={'q': 'example_1', 'limit': 1}).json()
        assert library['total'] == 2 and len(library['clips']) == 1
        item = library['clips'][0]
        assert client.get(item['download_url']).content.startswith(b'video-')
        base = BASE + '/sources/' + item['source_id']
        assert client.get(base).json()['twitch_clip']['channel'] == 'example_1'
        batch = client.get(base + '/clip-farm').json()['batch']
        cut = batch['clips'][0]
        assert cut['title'] == item['title'] and cut['end'] == 12.1
        assert cut['status'] == 'pending' and batch['settings']['layout'] == 'fit'
        assert client.get(ENDPOINT + '?q=nothing').json()['total'] == 0
    with TestClient(create_app(tmp_path)) as client:
        result = finish(client, client.post(ENDPOINT, json={'url': URL}))
        assert result['downloaded'] == 0 and result['skipped'] == 3
        assert downloads == ['One', 'Two']


def test_channel_partial_failure_keeps_successes_and_retries_missing(tmp_path, monkeypatch):
    ch, downloads = fake_channel(monkeypatch)
    original, listing = ch.download_clip, ch.iter_clips

    def fail_second(cli, slug, target, stop, report):
        if slug == 'Two':
            target.write_bytes(b'partial')
            raise ch.ClipError('Clip unavailable.')
        original(cli, slug, target, stop, report)

    def partial(*args, **kwargs):
        yield from listing(*args, **kwargs)
        raise ch.ClipError('More pages require sign-in.')

    monkeypatch.setattr(ch, 'download_clip', fail_second)
    monkeypatch.setattr(ch, 'iter_clips', partial)
    with TestClient(create_app(tmp_path)) as client:
        result = finish(client, client.post(ENDPOINT, json={'url': URL}))
        assert result['failed'] == 1 and 'sign-in' in result['warning']
        assert client.get(ENDPOINT).json()['total'] == 2
        monkeypatch.setattr(ch, 'download_clip', original)
        monkeypatch.setattr(ch, 'iter_clips', listing)
        retry = finish(client, client.post(ENDPOINT, json={'url': URL}))
        assert retry['downloaded'] == 1 and retry['skipped'] == 2
        assert downloads == ['One', 'Three', 'Two']


def test_channel_cancel_keeps_only_completed_clips(tmp_path, monkeypatch):
    ch, downloads = fake_channel(monkeypatch)
    original = ch.download_clip
    started = threading.Event()

    def hold_second(cli, slug, target, stop, report):
        if slug == 'Two':
            target.write_bytes(b'incomplete')
            started.set()
            assert stop.wait(6)
            raise ImportCancelled()
        original(cli, slug, target, stop, report)

    monkeypatch.setattr(ch, 'download_clip', hold_second)
    with TestClient(create_app(tmp_path)) as client:
        job = client.post(ENDPOINT, json={'url':URL}).raise_for_status().json()['id']
        assert started.wait(5)
        client.post(BASE+'/jobs/'+job+'/cancel').raise_for_status()
        for _ in range(100):
            if client.get('/api/jobs/'+job).json()['status'] == 'cancelled':
                break
            time.sleep(.02)
        else:
            pytest.fail('Channel job did not stop')
        assert client.get(ENDPOINT).json()['total'] == 1
        monkeypatch.setattr(ch, 'download_clip', original)
        result = finish(client, client.post(ENDPOINT, json={'url':URL}))
        assert result['skipped'] == 1 and downloads == ['One', 'Two', 'Three']


def test_channel_to_real_export_and_dedup_after_deleting_recording(tmp_path, monkeypatch):
    from mymio_heart import studio_clip_channels as ch
    ffmpeg = ffmpeg_tool('ffmpeg', required=False)
    if not ffmpeg:
        pytest.skip('FFmpeg required')
    item = dict(id='Victory', title='Źródło', creator='Sam', views=42, duration=2,
                created_at='2026-01-01T00:00:00Z', url='https://clips.twitch.tv/Victory')

    def make_video(cli, slug, target, stop, report):
        subprocess.run([ffmpeg, '-loglevel','error','-f','lavfi','-i','testsrc2=d=2:s=320x180:r=24',
                        '-c:v','libx264','-threads','1',target],check=True)

    monkeypatch.setattr(ch, 'iter_clips', lambda *args, **kwargs: iter([item]))
    monkeypatch.setattr(ch, 'ensure_cli', lambda *_: Path('TwitchDownloaderCLI'))
    monkeypatch.setattr(ch, 'download_clip', make_video)
    with TestClient(create_app(tmp_path)) as client:
        finish(client, client.post(ENDPOINT, json={'url': URL}))
        source = BASE+'/sources/'+client.get(ENDPOINT).json()['clips'][0]['source_id']
        batch = client.get(source+'/clip-farm').json()['batch']
        clip, = batch['clips']
        endpoint = source+'/clip-farm/'+batch['id']
        spec = dict(start=0,end=clip['end'],format='landscape',scenes=clip['scenes'],
                    panels=[dict(source='screen',fit='contain',x=0,y=0,w=1,h=1)])
        decision = client.post(endpoint+'/clips/'+clip['id'],json=dict(
            status='accepted',revision=0,title='Ostatni punkt',spec=spec)).raise_for_status().json()
        finish(client, client.post(endpoint+'/export',json={'revisions':{clip['id']:decision['revision']}}))
        assert client.get(ENDPOINT).json()['clips'][0]['exported']
        client.delete(source).raise_for_status()
        result = finish(client, client.post(ENDPOINT, json={'url': URL}))
        assert result['skipped'] == 1 and not result['downloaded']
        entry, = client.get(BASE+'/clip-exports').json()['exports']
        assert entry['title'] == 'Ostatni punkt'
        assert client.get(entry['mp4_url']).content[4:8] == b'ftyp'

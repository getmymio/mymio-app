"""Twitch monitoring exercises the real Studio job runner against synthetic archives."""
import asyncio
from datetime import datetime, timezone
import json
import subprocess
from types import SimpleNamespace
import threading
import time

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from mymio_heart import studio_clip_watch as watch
from mymio_heart import studio_clip_farm as farm
from mymio_heart.app import create_app
from mymio_heart.storage import Store, new_id
from mymio_heart.studio_video import controls
from mymio_heart.voice_import_files import atomic_json
from mymio_heart.voice_import_source import ffmpeg_tool

HEAD = {'X-Mymio-YouTube':'1'}


def make_state(path):
    return SimpleNamespace(store=Store(path), tasks=set(),
                           activity=SimpleNamespace(record_job=lambda job: None))


def recording(store, vod_id, start, end, key=None):
    key = key or new_id()
    folder = store.root / 'studio-video' / 'sources' / key
    folder.mkdir(parents=True)
    (folder / 'source.media').touch()
    (folder / 'source.json').write_text(json.dumps(dict(
        id=key, twitch=dict(vod_id=vod_id, start=start, end=end, group=key))))
    return key


def test_helix_discovers_only_finished_public_archives(monkeypatch):
    paths = []
    now = time.time()
    def vod(key, age):
        return dict(id=key, stream_id=key, viewable='public', type='archive', duration='1h3m2s',
                    created_at=datetime.fromtimestamp(now-age, timezone.utc).isoformat())

    def fetch(request, stop):
        path = request.full_url.split('?')[0].split('/')[-1]
        paths.append(path)
        if path == 'validate':
            assert request.get_header('Authorization') == 'OAuth fake-token'
            return {'client_id': 'testApp'}
        assert request.get_header('Authorization') == 'Bearer fake-token'
        assert 'fake-token' not in request.full_url
        if path == 'users':
            assert 'login=streamer' in request.full_url
            return {'data': [{'id': '204'}]}
        if path == 'streams':
            return {'data': [{'id': '3'}]}
        assert 'type=archive' in request.full_url and 'user_id=204' in request.full_url
        return {'data': [vod('3', 3900), vod('2', 4000), {**vod('1', 4200), 'viewable': 'private'}]}

    monkeypatch.setattr(watch, '_fetch', fetch)
    [item] = watch.archives('streamer', 'fake-token', threading.Event())
    assert item.id == '2' and item.seconds == 3782
    assert paths == ['validate', 'users', 'streams', 'videos']


def test_watch_routes_opt_in_validation_and_session_privacy(tmp_path):
    app = FastAPI()
    app.include_router(watch.router)
    app.state.clip_watch = watch.ClipWatch(make_state(tmp_path))
    path = '/api/studio/video/clip-watch'
    with TestClient(app, client=('127.0.0.1', 5155)) as client:
        assert not client.get(path).json()['enabled']
        assert client.post(path, json=dict(enabled=True, channel='alice')).status_code == 403
        assert client.post(path, headers=HEAD, json=dict(enabled=True, channel='twitch.tv.example/alice')).status_code == 422
        response = client.post(path, headers=HEAD, json=dict(enabled=True, token='test-credential'))
        assert response.status_code == 422 and 'test-credential' not in response.text
        result = client.post(path, headers=HEAD, json=dict(enabled=True, channel='https://twitch.tv/ALICE/videos',
                                             token='session-only', chat=False))
        assert result.status_code == 200
        assert result.json()['channel'] == 'alice' and result.json()['connected']
        assert 'session-only' not in result.text
        assert client.post(path + '/check', headers=HEAD).status_code == 200
        assert 'session-only' not in (tmp_path / 'studio-video' / 'clip-watch.json').read_text()
        assert not watch.ClipWatch(make_state(tmp_path)).status()['connected']
        assert not client.post(path, headers=HEAD, json={'enabled': False}).json()['enabled']


def test_cannot_start_monitoring_if_opt_in_cannot_be_saved(tmp_path, monkeypatch):
    service = watch.ClipWatch(make_state(tmp_path))
    def disk_full(*args):
        raise OSError('disk full')
    monkeypatch.setattr(watch, 'atomic_json', disk_full)
    with pytest.raises(HTTPException) as exc:
        service.configure(watch.WatchSettings(enabled=True, channel='alice', token='secret'))
    assert exc.value.status_code == 503
    assert not service.status()['enabled'] and not service.status()['connected']


def test_no_history_by_default_busy_studio_and_retry_after_restart(tmp_path, monkeypatch):
    now = time.time()
    listed = [watch.Archive(id='74', seconds=60, finished=now-600)]
    monkeypatch.setattr(watch, 'archives', lambda channel, token, stop: listed)
    prepared, starts = [], []

    def download(store, key, cfg, stop, report):
        starts.append((cfg.url, cfg.start, cfg.chat))
        recording(store, cfg.url, cfg.start, 60, key)
        return {'source_ids': [key]}

    def prepare(store, key, stop, report):
        prepared.append(key)
        if len(prepared) == 2:
            raise watch.ClipError('A temporary error.')
        return dict(prepared=3, batch_id=new_id(), message='Done')

    monkeypatch.setattr(watch, 'import_vod', download)
    monkeypatch.setattr(watch, 'prepare_source', prepare)

    async def run():
        state = make_state(tmp_path)
        state.launchpad = SimpleNamespace(twitch=SimpleNamespace(_current=lambda: SimpleNamespace(token='token')))
        service = watch.ClipWatch(state)
        service.configure(watch.WatchSettings(channel='alice', enabled=True))
        await service.tick(force=True)
        assert not starts and not service.status()['queued']
        first = recording(state.store, '75', 0, 30)
        listed.insert(0, watch.Archive(id='75', seconds=60, finished=now+1))
        controls(state)['other'] = ('manual', threading.Event())
        await service.tick(force=True)
        assert not starts and service.status()['queued'] == 1
        controls(state).clear()
        await service.tick()
        await asyncio.gather(*state.tasks)
        await service.tick()
        assert state.store.data['jobs'][0]['status'] == 'failed'
        assert service.status()['queued'] == 1 and len(starts) == 1
        assert prepared[0] == first
        await service.close()
        restored = make_state(tmp_path)
        restored.launchpad = state.launchpad
        service = watch.ClipWatch(restored)
        await service.tick(force=True)
        await asyncio.gather(*restored.tasks)
        await service.tick(force=True)
        assert starts == [('75', 30, True)]
        assert service.status()['last_source_ids'] == prepared[:2]
        assert prepared == [first, prepared[1], prepared[1]]
        assert not service.status()['queued'] and not controls(restored)
        assert restored.store.data['jobs'][-1]['status'] == 'complete'
        await service.close()

    asyncio.run(run())


def test_explicit_latest_only_and_manual_cancel_not_requeued(tmp_path, monkeypatch):
    listed = [watch.Archive(id=str(i), seconds=60, finished=time.time()-i*3600) for i in (3, 1, 2)]
    monkeypatch.setattr(watch, 'archives', lambda *args: listed)
    started = []
    ready = threading.Event()
    def download(store, key, cfg, stop, report):
        started.append(cfg.url)
        ready.set()
        stop.wait(2)
        raise watch.ImportCancelled()
    monkeypatch.setattr(watch, 'import_vod', download)

    async def run():
        state = make_state(tmp_path)
        service = watch.ClipWatch(state)
        service.configure(watch.WatchSettings(channel='alice', enabled=True, token='fake', include_latest=True))
        await service.tick(force=True)
        assert service.status()['running']
        assert await asyncio.to_thread(ready.wait, 1)
        controls(state)[service.status()['job_id']][1].set()
        await asyncio.gather(*state.tasks)
        await service.tick(force=True)
        assert started == ['1'] and not service.status()['queued'] and not controls(state)
        await service.close()

    asyncio.run(run())


def test_background_disable_during_scan_discards_late_results(tmp_path, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    def scan(channel, token, stop):
        entered.set()
        release.wait(2)
        return [watch.Archive(id='85', seconds=60, finished=time.time())]
    monkeypatch.setattr(watch, 'archives', scan)

    async def run():
        state = make_state(tmp_path)
        service = watch.ClipWatch(state)
        service.start()
        await asyncio.sleep(0)
        assert not entered.is_set()
        service.configure(watch.WatchSettings(enabled=True, channel='alice', token='fake'))
        assert await asyncio.to_thread(entered.wait, 1)
        assert service.status()['checking']
        service.configure(watch.WatchSettings(enabled=False))
        release.set()
        await service.close()
        assert not state.tasks and not service.status()['queued'] and not service.status()['connected']

    asyncio.run(run())


def test_invalid_twitch_session_requires_reconnect_preserving_latest_request(tmp_path, monkeypatch):
    calls = []
    def expire(request, stop):
        calls.append(request.full_url)
        raise watch.ClipError('Twitch denied access. Check your Twitch authorization and retry.')
    monkeypatch.setattr(watch, '_fetch', expire)

    async def run():
        service = watch.ClipWatch(make_state(tmp_path))
        service.configure(watch.WatchSettings(enabled=True, channel='alice', token='expired', include_latest=True))
        await service.tick(force=True)
        assert not service.status()['connected'] and service.saved.include_latest
        await service.tick(force=True)
        assert len(calls) == 1
        await service.close()

    asyncio.run(run())


def test_app_watch_prepares_two_split_recording_drafts_then_skips_duplicate(tmp_path, monkeypatch):
    """Keep real lifecycle, worker, scoring-to-encode handoff and queue. No remote I/O."""
    tool = ffmpeg_tool('ffmpeg', required=False)
    if not tool:
        pytest.skip('FFmpeg required')
    path = '/api/studio/video/clip-watch'
    rows = [watch.Archive(id='555', seconds=4, finished=time.time()-600)]
    monkeypatch.setattr(watch, 'archives', lambda *args: list(rows))
    imported = []
    def download(store, key, cfg, stop, report):
        imported.append(cfg.url)
        ids = [key, new_id()]
        for i, part in enumerate(ids):
            folder = store.root / 'studio-video' / 'sources' / part
            meta = dict(id=part, name='Part.mp4', duration=2., has_audio=False, video_codec='h264',
                        twitch=dict(vod_id=cfg.url, start=i*2, end=i*2+2, group=key))
            atomic_json(folder/'source.json', meta)
            subprocess.run([tool,'-loglevel','error','-f','lavfi','-i',
                            f'testsrc2=d=2:s=320x180:r={12+i}','-c:v','libx264','-threads','1',
                            '-f','mp4',folder/'source.media'],check=True)
        return {'source_ids':ids}
    monkeypatch.setattr(watch, 'import_vod', download)
    monkeypatch.setattr(farm, 'entire_recording', lambda *args: ([], [], 'en', [], []))
    monkeypatch.setattr(farm.brain, 'discover', lambda *args, **kwargs: dict(warnings=[], clips=[
        dict(start=0.,end=2.,title='Test',category='laugh',score=86,reason='Strong reaction',peak=1.)]))
    monkeypatch.setattr(farm.eyes,'detect',lambda *_:dict(scenes=[dict(start=0.,end=2.,regions={})]))
    settings = dict(enabled=True, token='temp-test', channel='testname', include_latest=True)
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 5110)) as client:
        assert not client.get(path).json()['enabled']
        client.post(path, headers=HEAD, json=settings).raise_for_status()
        for _ in range(160):
            status = client.get(path).json()
            if status['last_source_ids']:
                break
            time.sleep(.1)
        assert len(status['last_source_ids']) == 2, status
        queue = client.get('/api/studio/video/clip-week').json()['items']
        assert sorted((row['origin'], row['start'], row['status']) for row in queue) == [
            ('twitch:555', 0., 'draft'), ('twitch:555', 2., 'draft')]
    assert app.state.clip_watch.task.done()
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 5111)) as client:
        assert not client.get(path).json()['connected']
        client.post(path, headers=HEAD, json=settings).raise_for_status()
        for _ in range(20):
            if not client.get(path).json()['checking']:
                break
            time.sleep(.05)
        assert not client.get(path).json()['queued'] and imported == ['555']

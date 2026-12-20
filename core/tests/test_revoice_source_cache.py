import asyncio
import json
from threading import Event
from types import SimpleNamespace

import pytest

from mymio_heart import revoice_source_cache as cache
from mymio_heart.revoice_batch import RevoiceBatches
from mymio_heart.revoice_extension import Revoice
from mymio_heart.voice_import_source import ImportCancelled


SOURCE = 'https://www.youtube.com/watch?v=VtySi0i0Yjw'
AUDIO = {'format_id': '251', 'language': 'pl', 'language_preference': 10}


@pytest.fixture
def shared_source(tmp_path, monkeypatch):
    row = {'id': 'a' * 32, 'name': 'Full video', 'end': 1200,
           'source': {'youtube_url': SOURCE, 'source_language': 'pl'}}
    destination = tmp_path / 'uploads' / row['id']
    info = {'duration': 1200, 'video_id': 'VtySi0i0Yjw', 'url': SOURCE,
            'audio_tracks': [{'format_id': '251', 'language': 'pl', 'role': 'original',
                              'identity': ['pl', 'original', '', '']}]}
    monkeypatch.setattr(cache.shutil, 'disk_usage', lambda _: SimpleNamespace(free=5 * cache.MAX_UPLOAD))
    monkeypatch.setattr(cache, 'downloader_python', lambda _: 'downloader')
    monkeypatch.setattr(cache, '_ytdlp', lambda _: ['downloader'])
    monkeypatch.setattr(cache, 'inspect_youtube', lambda *_args, **_kwargs: info)
    monkeypatch.setattr(cache, 'inspect_upload', lambda _: {'duration': 1200.18, 'has_video': True,
                                                          'audio_tracks': [{'index': 0, 'language': 'pl'}]})
    return row, destination


def test_cache_keeps_partial_files_and_publishes_verified_original(shared_source, monkeypatch):
    row, destination = shared_source
    attempts = []

    def download(command, **kwargs):
        kwargs['check_running']()
        assert '--continue' in command and '--download-sections' not in command
        assert command[command.index('-f') + 1].endswith('+251')
        scratch = next(destination.glob('master-*'))
        attempts.append(scratch)
        if len(attempts) == 1:
            (scratch / 'master.f251.webm.part').write_bytes(b'partial')
            raise ImportCancelled()
        assert (scratch / 'master.f251.webm.part').read_bytes() == b'partial'
        (scratch / 'master.mkv').write_bytes(b'verified media')
        return 'revoice-formats:' + json.dumps([{'format_id': '399'}, AUDIO])

    monkeypatch.setattr(cache, 'run_process', download)
    with pytest.raises(ImportCancelled):
        cache.download_batch_source(None, row, destination, Event())
    assert not (destination / 'upload.json').exists()
    receipt = cache.download_batch_source(None, row, destination, Event())
    assert attempts[0] == attempts[1]
    assert receipt['youtube_video_id'] == 'VtySi0i0Yjw'
    assert receipt['duration'] == 1200.18
    assert (destination / 'source.media').read_bytes() == b'verified media'
    assert json.loads((destination / 'upload.json').read_text('utf-8')) == receipt
    assert not list(destination.glob('master-*'))


def test_wrong_audio_is_never_published(shared_source, monkeypatch):
    row, destination = shared_source

    def wrong_track(*_args, **_options):
        scratch = next(destination.glob('master-*'))
        (scratch / 'master.mkv').write_bytes(b'wrong media')
        return 'revoice-format:' + json.dumps({**AUDIO, 'language': 'en'})

    monkeypatch.setattr(cache, 'run_process', wrong_track)
    with pytest.raises(ValueError, match='original audio track'):
        cache.download_batch_source(None, row, destination, Event())
    assert not (destination / 'source.media').exists()
    assert not (destination / 'upload.json').exists()
    assert not list(destination.glob('master-*'))


def test_stop_after_media_validation_keeps_the_download_unpublished(shared_source, monkeypatch):
    row, destination = shared_source
    stop = Event()
    inspect = cache.inspect_upload

    def download(*_args, **_options):
        scratch = next(destination.glob('master-*'))
        (scratch / 'master.mkv').write_bytes(b'verified media')
        return 'revoice-format:' + json.dumps(AUDIO)

    def inspect_then_stop(path):
        result = inspect(path)
        stop.set()
        return result

    monkeypatch.setattr(cache, 'run_process', download)
    monkeypatch.setattr(cache, 'inspect_upload', inspect_then_stop)
    with pytest.raises(ImportCancelled):
        cache.download_batch_source(None, row, destination, stop)
    assert not (destination / 'upload.json').exists()
    assert not (destination / 'source.media').exists()
    assert next(destination.glob('master-*/master.mkv')).read_bytes() == b'verified media'


def test_batch_reuses_verified_cache_and_keeps_the_original_url(shared_source, monkeypatch):
    row, destination = shared_source
    root = destination.parent.parent
    service = Revoice(SimpleNamespace(state=SimpleNamespace(store=SimpleNamespace(root=root))))
    service.root = root
    batches = RevoiceBatches(service)
    row['source_cache_status'] = 'pending'
    calls = []

    def download(*_args, **_options):
        calls.append(True)
        scratch = next(destination.glob('master-*'))
        (scratch / 'master.mkv').write_bytes(b'verified media')
        return 'revoice-formats:' + json.dumps([{'format_id': '399'}, AUDIO])

    monkeypatch.setattr(cache, 'run_process', download)
    asyncio.run(batches.cache_source(row, Event()))
    restarted = RevoiceBatches(service)
    restored = restarted.batch(row['id'])
    asyncio.run(restarted.cache_source(restored, Event()))
    assert restored['source_cache_status'] == 'ready'
    assert calls == [True]
    for index, char in enumerate(('b', 'c'), 1):
        child = restarted.child(restored, {'id': char * 32, 'index': index,
                                          'start': 30 * (index - 1), 'end': 30 * index})
        assert child['source']['youtube_url'] == SOURCE
        assert service.upload(child['source_cache_id'])['path'] == destination / 'source.media'

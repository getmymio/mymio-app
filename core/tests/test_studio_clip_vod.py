import json
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart import studio_clip_vod as vod
from mymio_heart.voice_import_source import ImportCancelled, MediaToolError
from test_studio_clip_farm import BASE, finish

URL = 'https://www.twitch.tv/videos/123456?t=1m'
ENDPOINT = BASE + '/clip-twitch'


@pytest.fixture
def mock_vod(monkeypatch):
    def command(args, **options):
        calls.append(args)
        assert args[args.index('-u') + 1] == '123456'
        assert '--collision' in args and options['cancel']
        output = Path(args[args.index('-o') + 1])
        if args[1] == 'videodownload':
            output.write_bytes(b'movie')
        else:
            output.write_text(json.dumps({'comments': [
                {'_id': str(i), 'commenter': {'display_name': 'Alice'}, 'message': {'body': 'wow OMEGA'},
                 'content_offset_seconds': stamp} for i, stamp in enumerate([59.9, 60, 60.25, 84, 107.5, 108])
            ]}))
    def emotes(snapshot, channel_id, stop, report):
        assert channel_id == '42'
        return {**snapshot, 'emotes': {'OMEGA': 'png'}}
    calls = []
    monkeypatch.setattr(vod, 'run_process', command)
    monkeypatch.setattr(vod, '_metadata', lambda key: dict(lengthSeconds=108, title='A/B', owner={'id': '42'}))
    monkeypatch.setattr(vod, 'ensure_cli', lambda stop, report: Path('TwitchDownloaderCLI'))
    monkeypatch.setattr(vod, 'ffmpeg_tool', lambda tool: 'ffmpeg')
    monkeypatch.setattr(vod, 'inspect_source', lambda path: dict(duration=24, has_audio=True, video_codec='h264', audio_tracks=[]))
    monkeypatch.setattr(vod, 'enrich', emotes)
    return calls


def test_link_ingestion_multiple_parts_and_local_offsets(tmp_path, mock_vod, monkeypatch):
    monkeypatch.setattr(vod, 'MAX_SPAN', 24)
    headers = {'X-Mymio-Request-Id': 'a' * 32}
    with TestClient(create_app(tmp_path / 'heart')) as client:
        post = lambda: client.post(ENDPOINT, json={'url': URL, 'start': 60, 'quality': '720p60'}, headers=headers)
        first = post()
        result = finish(client, first)
        assert post().json()['id'] == first.json()['id']
        assert len(mock_vod) == 4
        assert len(result['source_ids']) == 2
        assert result['source_id'] == result['source_ids'][0]
        for i, sid in enumerate(result['source_ids']):
            root = BASE + '/sources/' + sid
            info = client.get(root).json()['twitch']
            chat = client.get(root + '/clip-chat').json()
            assert info['chat_version'] == chat['version']
            assert info['message_count'] == 2 and info['emote_count'] == 1
            assert info['start'] == 60 + i * 24
            assert [item['time'] for item in chat['entries']] == ([0, 0.25] if not i else [0, 23.5])
            assert chat['emotes']['OMEGA'] == 'png'
            assert chat['entries'][0]['text'] == 'wow OMEGA'
        assert 'Alice' not in str(result)
    assert all('720p60' in cmd and 'Exact' in cmd for cmd in mock_vod if cmd[1] == 'videodownload')


@pytest.mark.parametrize('url', ['https://twitch.tv.bad.com/videos/123', 'https://bad.com@twitch.tv/videos/1',
                                'https://twitch.tv/directory', 'https://twitch.tv/videos/34/../2', 'file:///videos/123',
                                'https://twitch.tv:443/videos/1', 'https://twitch.tv/videos/3%20--path', '0'])
def test_reject_invalid_sources(url):
    with pytest.raises(ValueError):
        vod.TwitchImport(url=url)


def test_disabled_chat_and_failed_chat_keep_video(tmp_path, mock_vod, monkeypatch):
    store = SimpleNamespace(root=tmp_path)
    run = vod.run_process
    def fail(args, **kw):
        if args[1] == 'chatdownload':
            raise MediaToolError('failed', 'private diagnostic')
        return run(args, **kw)
    monkeypatch.setattr(vod, 'run_process', fail)
    for chat in (False, True):
        key = vod.new_id()
        vod.import_vod(store, key, vod.TwitchImport(url=URL, start=84, chat=chat), threading.Event(), lambda *_: None)
        _, source = vod.video.get_source(store, key)
        info = source['twitch']
        assert not info['chat_version']
        assert bool(info['notice']) == chat and 'private diagnostic' not in str(info)


def test_stopped_or_truncated_download_never_publishes(tmp_path, mock_vod, monkeypatch):
    store = SimpleNamespace(root=tmp_path)
    cfg = vod.TwitchImport(url=URL)
    with pytest.raises(vod.ClipError):
        vod.import_vod(store, vod.new_id(), cfg, threading.Event(), lambda *_: None)
    def cancel(*args, **kwargs):
        raise ImportCancelled()
    monkeypatch.setattr(vod, 'run_process', cancel)
    with pytest.raises(ImportCancelled):
        vod.import_vod(store, vod.new_id(), cfg, threading.Event(), lambda *_: None)
    assert not list(tmp_path.rglob('source*.*'))
    assert not list(tmp_path.rglob('*.json'))


def test_busy_chat_splits_into_smaller_parts_and_survives_bad_timestamps(tmp_path, mock_vod, monkeypatch):
    store = SimpleNamespace(root=tmp_path)
    original = vod.run_process

    def download(args, **options):
        original(args, **options)
        if args[1] == 'chatdownload' and args[args.index('-b')+1] == '60s':
            path = Path(args[args.index('-o')+1])
            rows = json.loads(path.read_text())['comments']
            if args[args.index('-e')+1] == '108s':
                raise vod._BusyChat()
            path.write_text(json.dumps({'comments': [*rows, {'content_offset_seconds': 'invalid'}]}))

    monkeypatch.setattr(vod, 'run_process', download)
    cfg = vod.TwitchImport(url=URL, start=60, seven_tv=False)
    result = vod.import_vod(store, vod.new_id(), cfg, threading.Event(), lambda *_: None)
    parts = [vod.video.get_source(store, key)[1]['twitch'] for key in result['source_ids']]
    assert [(p['start'], p['end'], p['message_count'], p['emote_count']) for p in parts] == [
        (60, 84, 2, 0), (84, 108, 2, 0)]


def test_bounds_checked_before_downloader(tmp_path, mock_vod):
    with pytest.raises(ValueError):
        vod.TwitchImport(url=URL, start=60, end=59)
    with pytest.raises(vod.ClipError):
        vod.import_vod(SimpleNamespace(root=tmp_path), vod.new_id(),
                       vod.TwitchImport(url=URL, end=109), threading.Event(), lambda *_: None)
    assert not mock_vod


def test_fetch_chat_in_small_windows_keep_a_single_continuous_video(tmp_path, mock_vod, monkeypatch):
    monkeypatch.setattr(vod, 'CHAT_WINDOW', 12)
    store = SimpleNamespace(root=tmp_path)
    key = vod.new_id()
    cfg = vod.TwitchImport(url=URL, start=60, end=84)
    vod.import_vod(store, key, cfg, threading.Event(), lambda *_: None)
    assert [call[1] for call in mock_vod] == ['chatdownload', 'chatdownload', 'videodownload']
    folder, meta = vod.video.get_source(store, key)
    assert [row['time'] for row in vod.replay.read_chat(folder)['entries']] == [0, .25]
    assert not meta['twitch']['notice']

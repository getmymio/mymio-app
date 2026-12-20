import asyncio
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from mymio_heart import greenroom_media as greenroom
from mymio_heart.studio_video_media import inspect_source
from mymio_heart.voice_import_source import ffmpeg_tool, run_process


REHEARSAL_ID = '1' * 32


@pytest.fixture
def recording(tmp_path):
    ffmpeg = ffmpeg_tool('ffmpeg', required=False)
    if not ffmpeg:
        pytest.skip('FFmpeg is unavailable')
    path = tmp_path / 'rehearsal ć.mkv'
    run_process([ffmpeg, '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10',
                 '-f', 'lavfi', '-i', 'sine=frequency=523:sample_rate=48000',
                 '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono',
                 '-map', '0:v', '-map', '1:a', '-map', '2:a', '-t', '1', '-c:v', 'libx264',
                 '-c:a', 'aac', '-metadata:s:a:0', 'title=Mic and alerts', path], timeout=10)
    return path


def test_rehearsal_prepares_playable_audio_tracks_and_preserves_the_original(recording, tmp_path):
    original = recording.read_bytes()
    review = asyncio.run(greenroom.prepare_media(tmp_path, REHEARSAL_ID, str(recording)))
    public = review.public()
    assert public['filename'] == recording.name
    assert public['media_note'] is None
    assert public['playback_url'] == public['tracks'][0]['playback_url']
    assert [track['label'] for track in public['tracks']] == ['Mic and alerts', 'Recorded track 2']
    assert -30 < public['tracks'][0]['peak_dbfs'] < 0
    assert public['tracks'][1]['peak_dbfs'] < -60
    assert all(inspect_source(file.path)['has_audio'] for file in review.previews.values())
    assert recording.read_bytes() == original
    review.workspace.cleanup()


def test_media_only_serves_the_current_owned_recording_and_checks_original_identity(recording, tmp_path, monkeypatch):
    def unavailable(_):
        raise ValueError('Fixture has no preview tool.')

    monkeypatch.setattr(greenroom, 'inspect_source', unavailable)
    review = asyncio.run(greenroom.prepare_media(tmp_path, REHEARSAL_ID, str(recording)))
    public = review.public()
    assert public['playback_url'] is None
    assert 'Download the original' in public['media_note']
    app = FastAPI()
    app.include_router(greenroom.router)
    app.state.greenroom = SimpleNamespace(rehearsal_media=lambda key: review if key == REHEARSAL_ID else None)
    with TestClient(app, client=('127.0.0.1', 52500)) as client:
        original = client.get(public['download_url'], headers={'Range': 'bytes=2-8'})
        assert original.status_code == 206
        assert original.content == recording.read_bytes()[2:9]
        assert original.headers['cache-control'] == 'private, no-store'
        assert 'filename*=' in original.headers['content-disposition']
        assert client.head(public['download_url']).status_code == 200
        assert client.get(public['download_url'].replace(REHEARSAL_ID, '2' * 32)).status_code == 404
        assert client.get(review.url('track-9')).status_code == 404
        assert client.get(public['download_url'], headers={'Sec-Fetch-Site': 'cross-site'}).status_code == 403
        with recording.open('ab') as stream:
            stream.write(b'changed')
        assert client.get(public['download_url']).status_code == 404
    with TestClient(app, client=('192.0.2.1', 52500)) as client:
        assert client.get(public['download_url']).status_code == 403


def test_dark_silent_capture_still_has_a_preview_and_gives_actionable_feedback(tmp_path):
    ffmpeg = ffmpeg_tool('ffmpeg', required=False)
    if not ffmpeg:
        pytest.skip('FFmpeg is unavailable')
    path = tmp_path / 'black.mkv'
    run_process([ffmpeg, '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=160x90:r=10', '-t', '1',
                 '-c:v', 'libx264', path], timeout=10)
    review = asyncio.run(greenroom.prepare_media(tmp_path, REHEARSAL_ID, str(path)))
    public = review.public()
    assert public['tracks'] == [] and public['playback_url'] == review.url('preview')
    assert 'without any audio tracks' in public['media_note']
    assert 'almost black' in public['media_note']
    review.workspace.cleanup()

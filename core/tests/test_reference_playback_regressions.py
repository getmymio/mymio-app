import io
import wave

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app


def recording(amplitude):
    output = io.BytesIO()
    with wave.open(output, 'wb') as audio:
        audio.setparams((1, 2, 24000, 0, 'NONE', 'not compressed'))
        audio.writeframes(int(amplitude).to_bytes(2, 'little', signed=True) * 12000)
    return output.getvalue()


@pytest.fixture
def playback(tmp_path):
    original, prepared = tmp_path / 'original.wav', tmp_path / 'prepared.wav'
    original.write_bytes(recording(800))
    prepared.write_bytes(recording(1600))
    with TestClient(create_app(tmp_path)) as client:
        client.app.state.store.add('references', {'id': 'reference', 'name': 'Cześć 👩🏽‍💻', 'transcript': 'Exact words.',
            'duration': .5, 'path': str(prepared), 'original_path': str(original)})
        yield client, original, prepared


def test_original_and_prepared_endpoints_serve_the_correct_unmodified_files(playback):
    client, original, prepared = playback
    assert client.get('/api/references/reference/audio').content == prepared.read_bytes()
    assert client.get('/api/references/reference/original').content == original.read_bytes()


@pytest.mark.parametrize('missing', ['original', 'prepared'])
def test_one_missing_variant_does_not_break_or_replace_the_other(playback, missing):
    client, original, prepared = playback
    (original if missing == 'original' else prepared).unlink()
    unavailable = 'original' if missing == 'original' else 'audio'
    available = 'audio' if missing == 'original' else 'original'
    response = client.get(f'/api/references/reference/{unavailable}')
    assert response.status_code == 404
    assert 'recording' in response.json()['detail'].lower()
    assert client.get(f'/api/references/reference/{available}').status_code == 200
    assert client.app.state.store.find('references', 'reference')['transcript'] == 'Exact words.'


def test_legacy_recording_without_an_original_variant_plays_the_saved_file(playback):
    client, _, prepared = playback
    client.app.state.store.find('references', 'reference').pop('original_path')
    assert client.get('/api/references/reference/original').content == prepared.read_bytes()


def test_byte_ranges_support_playback_and_metadata_checks(playback):
    client, _, prepared = playback
    response = client.get('/api/references/reference/audio', headers={'Range': 'bytes=0-43'})
    assert response.status_code == 206
    assert response.content == prepared.read_bytes()[:44]
    assert response.headers['content-range'] == f'bytes 0-43/{prepared.stat().st_size}'

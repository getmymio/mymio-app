from io import BytesIO
import json

from fastapi.testclient import TestClient
import numpy as np
import pytest
import soundfile as sf

from mymio_heart.app import create_app
from mymio_heart.revoice_media import SAMPLE_RATE
from mymio_heart.revoice_timeline import load_timeline, source_artifacts
from mymio_heart.voice_import_files import atomic_json
from mymio_heart.voice_import_source import ffmpeg_tool


PROJECT = 'd' * 32
ROOT = f'/api/revoice/projects/{PROJECT}/timeline'
EXCHANGE = f'{ROOT}/exchange'
HEADERS = {'X-Mymio-Revoice': '1'}


@pytest.fixture
def excerpt(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 40320)) as client:
        service = app.state.revoice
        folder = service.folder(PROJECT)
        folder.mkdir(parents=True)
        row = {'id': PROJECT, 'status': 'ready', 'duration': 1.2, 'prepared_at': 'prepared',
               'source': {'start': 0., 'end': 1.2, 'source_language': 'pl', 'target_language': 'en', 'cleanup': 'standard'},
               'artifacts': [], 'speakers': [], 'cues': []}
        source = folder / 'original.wav'
        original = np.linspace(0, .7, round(row['duration'] * SAMPLE_RATE))
        sf.write(source, np.repeat(original[:, None], 2, axis=1), SAMPLE_RATE, subtype='PCM_16')
        service.artifact(row, source, 'original', 'Original audio', 'audio', 'Source')
        atomic_json(folder / 'timeline.json', {
            'revision': 0,
            'tracks': [{'id': 'host', 'name': 'Host', 'gain_db': -24}, {'id': 'guest', 'name': 'Guest'}],
            'regions': [{'id': 'interview', 'track_id': 'host', 'artifact_id': 'original', 'source_start': .2,
                         'start': .4, 'end': .9, 'lines': [{'id': 'line-1', 'track_id': 'host', 'source_text': 'Cześć.'},
                                                        {'id': 'line-2', 'track_id': 'guest', 'source_text': 'Witaj.'}]}],
            'masks': [{'id': 'host-fade', 'track_id': 'host', 'start': .4, 'end': .8, 'action': 'fade-in'}],
        })
        yield client, service, source


def prepare(client, **selection):
    result = client.post(f'{EXCHANGE}/prepare', headers=HEADERS, json={'revision': 0, **selection})
    assert result.status_code == 200, result.text
    return result.json()


def returned(client, receipt, stems):
    return client.post(f'{EXCHANGE}/{receipt["id"]}/returns', headers=HEADERS,
                       data={'stems': json.dumps([{'role': role, 'label': label} for role, label, *_ in stems])},
                       files=[('files', (name, contents, 'application/octet-stream')) for _, _, name, contents in stems])


def wave_bytes(samples, rate=SAMPLE_RATE, format='WAV'):
    audio = BytesIO()
    sf.write(audio, samples, rate, format=format, subtype='PCM_16')
    return audio.getvalue()


def test_round_trip_preserves_moved_clip_time_and_imports_resampled_stems(excerpt):
    if not ffmpeg_tool('ffmpeg', required=False):
        pytest.skip('FFmpeg is required to resample the return tracks.')
    client, service, source = excerpt
    original_bytes = source.read_bytes()
    ready = prepare(client, start=.45, end=.85, region_id='interview', track_id='host')
    assert ready['shared_original'] and ready['label'] == 'Host'
    exported = client.get(ready['download_url'])
    assert exported.headers['content-type'] == 'audio/wav'
    assert 'attachment;' in exported.headers['content-disposition']
    original, rate = sf.read(source)
    selection, export_rate = sf.read(BytesIO(exported.content))
    assert rate == export_rate == SAMPLE_RATE
    assert np.array_equal(selection, original[round(.25 * rate):round(.65 * rate)])
    assert client.get(ready['download_url'], headers={'Range': 'bytes=0-3'}).content == b'RIFF'
    assert prepare(client, start=.45, end=.85, region_id='interview', track_id='host')['id'] == ready['id']

    stems = [('restored_dialogue', 'Dialogue after repair', 'dialogue.wav', exported.content),
             ('music', 'Music after separation', 'music.flac', wave_bytes(np.full(12800, .15), 32000, 'FLAC'))]
    result = returned(client, ready, stems)
    assert result.status_code == 201, result.text
    data = result.json()
    assert returned(client, ready, stems).json() == data
    row = service.project(PROJECT)
    assert source.read_bytes() == original_bytes
    assert load_timeline(service, row).revision == 0
    assert len(row['artifacts']) == 3
    for proposal in data['proposals']:
        assert proposal['artifact_id'] in source_artifacts(row)
        assert (proposal['start'], proposal['end'], proposal['source_start']) == (.45, .85, 0)
        audio, rate = sf.read(BytesIO(client.get(proposal['url']).content))
        assert rate == SAMPLE_RATE and audio.shape == (19200, 2)
    assert data['proposals'][1]['role'] == 'music'


def test_track_selection_keeps_source_timing_without_baking_in_track_controls(excerpt):
    client, _, source = excerpt
    ready = prepare(client, start=.1, end=1.1, track_id='guest')
    assert ready['shared_original'] and ready['label'] == 'Guest'
    original, rate = sf.read(source)
    selected, _ = sf.read(BytesIO(client.get(ready['download_url']).content))
    assert len(selected) == SAMPLE_RATE
    assert np.array_equal(selected[round(.3 * rate):round(.8 * rate)], original[round(.2 * rate):round(.7 * rate)])
    assert not selected[:round(.3 * rate)].any() and not selected[round(.8 * rate):].any()
    host = prepare(client, start=.4, end=.8, track_id='host')
    dry, _ = sf.read(BytesIO(client.get(host['download_url']).content))
    assert np.array_equal(dry, original[round(.2 * rate):round(.6 * rate)])


def test_rejects_misaligned_return_atomically_and_detects_stale_exchange(excerpt):
    client, service, source = excerpt
    unauthorized = client.post(f'{EXCHANGE}/prepare', json={'revision': 0, 'start': .0, 'end': 1.2})
    assert unauthorized.status_code == 403
    ready = prepare(client, start=0, end=1.2)
    valid = ('speaker', 'One', 'one.wav', source.read_bytes())
    short = ('music', 'Truncated music', 'truncated.wav', wave_bytes(np.zeros((4800, 2))))
    error = returned(client, ready, [valid, short])
    assert error.status_code == 422 and 'the original 1.20-second range' in error.json()['detail']
    assert len(service.project(PROJECT)['artifacts']) == 1
    timeline = client.get(ROOT).json()
    timeline['tracks'][0]['muted'] = True
    updated = client.put(ROOT, headers=HEADERS, json={key: timeline[key] for key in ('revision', 'tracks', 'regions', 'masks')})
    assert updated.status_code == 200
    assert returned(client, ready, [valid]).status_code == 409
    assert len(service.project(PROJECT)['artifacts']) == 1

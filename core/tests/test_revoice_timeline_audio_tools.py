from io import BytesIO
from time import monotonic, sleep

from fastapi.testclient import TestClient
import numpy as np
import pytest
import soundfile as sf

from mymio_heart.app import create_app
from mymio_heart.revoice_media import SAMPLE_RATE
from mymio_heart import revoice_scene_separator, revoice_music_separator
from mymio_heart.voice_import_source import ffmpeg_tool


PROJECT = 'd' * 32
TIMELINE = f'/api/revoice/projects/{PROJECT}/timeline'
TOOLS = TIMELINE + '/audio-tools'
HEADERS = {'X-Mymio-Revoice': '1'}


def tone(frequency, peak):
    return peak * np.sin(np.arange(SAMPLE_RATE) * 2 * np.pi * frequency / SAMPLE_RATE)


def stereo(path, values):
    sf.write(path, np.column_stack((values, values)), SAMPLE_RATE, subtype='PCM_16')


def excerpt(service, *, stems=False):
    folder = service.folder(PROJECT)
    folder.mkdir(parents=True)
    row = {'id': PROJECT, 'status': 'ready', 'duration': 1., 'prepared_at': 'prepared',
           'source': {'start': 0., 'end': 1., 'source_language': 'pl', 'target_language': 'en', 'cleanup': 'standard'},
           'artifacts': [], 'speakers': [{'id': 'host', 'label': 'Host'}],
           'cues': [{'id': 'clip', 'speaker': 'host', 'start': .15, 'end': .85,
                     'source_text': 'Próba mikrofonu.', 'target_text': ''}]}
    dialogue, background = tone(700, .15), tone(40, .1)
    path = folder / 'original.wav'
    stereo(path, dialogue + background)
    service.artifact(row, path, 'original', 'Original audio', 'audio', 'Source')
    if stems:
        for kind, values in (('isolated', dialogue), ('background', background)):
            path = folder / (kind + '.wav')
            stereo(path, values)
            service.artifact(row, path, kind, kind, 'audio', 'Isolation')
    return row


def run_tool(client, **settings):
    started = client.post(TOOLS, headers=HEADERS, json={'revision': 0, 'start': .2, 'end': .7, **settings})
    assert started.status_code == 202, started.text
    assert started.json()['status'] == 'queued'
    return completed_tool(client)


def completed_tool(client):
    until = monotonic() + 15
    while monotonic() < until:
        response = client.get(TOOLS)
        assert response.status_code == 200, response.text
        job = response.json()['job']
        if job['status'] not in ('running', 'queued'):
            assert job['status'] == 'complete', job
            return job
        sleep(.03)
    pytest.fail('The local audio tool did not finish.')


def samples(client, url):
    response = client.get(url)
    assert response.status_code == 200
    values, rate = sf.read(BytesIO(response.content))
    assert rate == SAMPLE_RATE and values.shape == (SAMPLE_RATE // 2, 2)
    return values[:, 0]


def amplitude(values, frequency):
    coefficient = np.exp(-2j * np.pi * frequency * np.arange(len(values)) / SAMPLE_RATE)
    return 2 * abs(values @ coefficient) / len(values)


@pytest.mark.skipif(not ffmpeg_tool('ffmpeg', required=False), reason='Local FFmpeg is unavailable')
def test_local_voice_restore_preserves_clip_original_and_can_be_applied(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 40320)) as client:
        service = app.state.revoice
        row = excerpt(service)
        original_path = service.asset(row, 'original')
        before = original_path.read_bytes()
        assert client.get(TOOLS).json()['capabilities']['restore']
        outside = client.post(TOOLS, headers=HEADERS, json={'revision': 0, 'region_id': 'clip', 'mode': 'restore',
                                                          'start': 0, 'end': .5})
        assert outside.status_code == 422
        job = run_tool(client, mode='restore', region_id='clip', profile='wind', strength=100, denoise=False)
        assert job['start'] == .2 and job['end'] == .7
        proposal, = job['proposals']
        assert proposal['role'] == 'restored' and proposal['source_start'] == 0
        orig = samples(client, job['original_url'])
        restored = samples(client, proposal['url'])
        assert amplitude(restored, 40) < amplitude(orig, 40) * .15
        assert amplitude(restored, 700) == pytest.approx(amplitude(orig, 700), rel=.04)
        assert before == original_path.read_bytes()

        current = client.get(TIMELINE).json()
        assert current['revision'] == 0
        region = next(item for item in current['regions'] if item['id'] == 'clip')
        region.update(artifact_id=proposal['artifact_id'], source_start=0, start=.2, end=.7)
        saved = client.put(TIMELINE, headers=HEADERS,
                           json={key: current[key] for key in ('revision', 'reviewed', 'tracks', 'regions', 'masks')})
        assert saved.status_code == 200, saved.text
        wave = client.get(TIMELINE + '/waveform/' + proposal['artifact_id'])
        assert wave.status_code == 200 and wave.json()['duration'] == pytest.approx(.5)
        stale = client.post(TOOLS, headers=HEADERS, json={'revision': 0, 'mode': 'restore', 'start': .2, 'end': .7})
        assert stale.status_code == 409


@pytest.mark.skipif(not ffmpeg_tool('ffmpeg', required=False), reason='Local FFmpeg is unavailable')
def test_soundtrack_preview_reuses_aligned_stems_without_a_model_download(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 40320)) as client:
        excerpt(app.state.revoice, stems=True)
        assert client.get(TOOLS).json()['capabilities']['split']
        job = run_tool(client, mode='split')
        assert job['notes'] == ['Reused the original dialogue separation.']
        by_role = {proposal['role']: samples(client, proposal['url']) for proposal in job['proposals']}
        assert set(by_role) == {'dialogue', 'backing'}
        assert amplitude(by_role['dialogue'], 700) == pytest.approx(.15, abs=.0001)
        assert amplitude(by_role['backing'], 40) == pytest.approx(.1, abs=.0001)
        assert np.max(np.abs(sum(by_role.values()) - samples(client, job['original_url']))) < 1e-4
        assert client.get(TIMELINE).json()['revision'] == 0


@pytest.mark.skipif(not ffmpeg_tool('ffmpeg', required=False), reason='Local FFmpeg is unavailable')
def test_spectral_fallback_preserves_transient_timing_and_the_end_of_the_clip(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 40320)) as client:
        service = app.state.revoice
        row = excerpt(service)
        original = np.zeros(SAMPLE_RATE)
        event = .7 * np.hanning(200)
        original[13_000:13_200] = event
        original[33_350:33_550] = event
        stereo(service.asset(row, 'original'), original)
        job = run_tool(client, mode='restore', profile='outdoor', strength=100, low_cut=False, denoise=True)
        restored = samples(client, job['proposals'][0]['url'])
        before = samples(client, job['original_url'])
        assert job['notes'] == ['CPU spectral noise reduction.']
        assert abs(np.argmax(restored[:5000]) - np.argmax(before[:5000])) <= 2
        assert abs(np.argmax(restored[-400:]) - np.argmax(before[-400:])) <= 2
        assert max(restored[-400:]) > .5


@pytest.mark.skipif(not ffmpeg_tool('ffmpeg', required=False), reason='Local FFmpeg is unavailable')
def test_native_speaker_setup_and_track_processing_keep_two_unique_stems(tmp_path, monkeypatch):
    state = {'ready': False}
    calls = []

    def install(root, mode, report, stop):
        assert (root, mode, stop.is_set()) == (tmp_path, 'speakers', False)
        report('Downloading weights', 50)
        state['ready'] = True

    def separate(root, mode, source, work, report, stop, *, cpu_threads):
        assert (root, mode, stop.is_set()) == (tmp_path, 'speakers', False)
        assert cpu_threads == 1
        calls.append(mode)
        original, rate = sf.read(source)
        assert original.shape == (rate // 2, 2)
        report('Separating overlapping speech', 50)
        outputs = []
        for index, gain in enumerate((.4, .6)):
            path = work / f'person-{index}.wav'
            sf.write(path, original * gain, rate, subtype='FLOAT')
            outputs.append(('speaker', path))
        return outputs

    monkeypatch.setattr(revoice_scene_separator, 'status',
                        lambda root: {'scene': {'ready': False, 'message': ''},
                                      'speakers': {**state, 'message': 'Two-voice separation'}})
    monkeypatch.setattr(revoice_scene_separator, 'install', install)
    monkeypatch.setattr(revoice_scene_separator, 'separate', separate)
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 40320)) as client:
        excerpt(app.state.revoice)
        app.state.store.data['model_memory_settings'] = {'audio_cpu_threads': 1}
        request = {'revision': 0, 'start': .2, 'end': .7, 'mode': 'speakers', 'track_id': 'host'}
        unavailable = client.post(TOOLS, headers=HEADERS, json=request)
        assert unavailable.status_code == 409, unavailable.text
        setup = client.post(TOOLS + '/install', headers=HEADERS, json={'mode': 'speakers'})
        assert setup.status_code == 202, setup.text
        assert completed_tool(client)['kind'] == 'install'
        assert client.get(TOOLS).json()['models']['speakers']['ready']
        job = run_tool(client, mode='speakers', track_id='host')
        assert job['kind'] == 'process'
        before = samples(client, job['original_url'])
        assert np.max(np.abs(before)) > .2
        assert [stem['label'] for stem in job['proposals']] == ['Speaker 1', 'Speaker 2']
        assert len({stem['artifact_id'] for stem in job['proposals']}) == 2
        for stem, gain in zip(job['proposals'], (.4, .6)):
            assert (stem['start'], stem['end'], stem['role']) == (.2, .7, 'speaker')
            assert np.allclose(samples(client, stem['url']), before * gain, atol=5e-5)
        assert client.get(TIMELINE).json()['revision'] == 0

        current = client.get(TIMELINE).json()
        current['tracks'][0]['name'] = 'Renamed speaker'
        change = client.put(TIMELINE, headers=HEADERS,
                            json={key: current[key] for key in ('revision', 'reviewed', 'tracks', 'regions', 'masks')})
        assert change.status_code == 200, change.text
        reused = run_tool(client, mode='speakers', track_id='host', revision=1)
        assert reused['reused'] and reused['revision'] == 1
        assert reused['proposals'] == job['proposals']
        assert calls == ['speakers']

        original = app.state.revoice.checkpoint(app.state.revoice.project(PROJECT), 'original')
        stereo(original, tone(500, .1))
        replaced = run_tool(client, mode='speakers', track_id='host', revision=1)
        assert not replaced['reused'] and len(calls) == 2
        assert replaced['original_url'] != job['original_url']


@pytest.mark.skipif(not ffmpeg_tool('ffmpeg', required=False), reason='Local FFmpeg is unavailable')
def test_partial_native_stems_fail_without_publishing_any_previews(tmp_path, monkeypatch):
    monkeypatch.setattr(revoice_music_separator, 'status', lambda root: {'music': {'ready': True}})
    monkeypatch.setattr(revoice_music_separator, 'separate', lambda *args, **kwargs: [('vocals', args[2])])
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 40320)) as client:
        service = app.state.revoice
        excerpt(service)
        request = {'revision': 0, 'start': .2, 'end': .7, 'mode': 'music'}
        started = client.post(TOOLS, headers=HEADERS, json=request)
        assert started.status_code == 202, started.text
        until = monotonic() + 15
        while monotonic() < until:
            job = client.get(TOOLS).json()['job']
            if job['status'] not in ('running', 'queued'):
                break
            sleep(.03)
        assert job['status'] == 'failed' and 'incomplete' in job['message']
        assert [asset['id'] for asset in service.project(PROJECT)['artifacts']] == ['original']


@pytest.mark.skipif(not ffmpeg_tool('ffmpeg', required=False), reason='Local FFmpeg is unavailable')
def test_scene_and_music_reuse_save_model_passes_when_switching_tools(tmp_path, monkeypatch):
    calls = []

    def separate(root, mode, source, work, report, stop, **options):
        calls.append((mode, bool(options.get('drums_only'))))
        signal, rate = sf.read(source, dtype='float32')
        roles = {'scene': ('dialogue', 'music', 'effects'), **revoice_music_separator.ROLES}[mode]
        result = []
        for role in roles:
            path = work / f'{role}.wav'
            sf.write(path, signal / len(roles), rate, subtype='PCM_16')
            result.append((role, path))
        return result

    for separator, modes in ((revoice_music_separator, ('music', 'drums')),
                             (revoice_scene_separator, ('scene', 'speakers'))):
        monkeypatch.setattr(separator, 'status', lambda root, modes=modes: {mode: {'ready': True} for mode in modes})
        monkeypatch.setattr(separator, 'separate', separate)
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 40320)) as client:
        excerpt(app.state.revoice)
        run_tool(client, mode='scene')
        split = run_tool(client, mode='split')
        assert 'Reused the scene stems' in split['notes'][0]
        run_tool(client, mode='music')
        drums = run_tool(client, mode='drums')
        assert 'Reused the isolated drums' in drums['notes'][0]
        assert calls == [('scene', False), ('music', False), ('drums', True)]

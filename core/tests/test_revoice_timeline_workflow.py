import math
import time
import wave

from fastapi.testclient import TestClient
import pytest

from mymio_heart import revoice_media as media, revoice_timeline_speech as speech
from mymio_heart.app import create_app
from mymio_heart.revoice_timeline_workflow import lip_sync_candidates, timeline_subtitles
from mymio_heart.voice_import_files import atomic_json
from mymio_heart.voice_import_source import ffmpeg_tool


HEADERS = {'X-Mymio-Revoice': '1'}


def await_status(client, path, expected):
    until = time.monotonic() + 30
    while time.monotonic() < until:
        row = client.get(path).json()
        if row['status'] == expected:
            return row
        assert row['status'] != 'failed', row
        time.sleep(.04)
    pytest.fail(f'Expected {expected}, got {row}')


def test_review_and_approve_overlapping_speech_before_rendering_video(tmp_path, monkeypatch):
    if not ffmpeg_tool('ffmpeg', required=False):
        pytest.skip('FFmpeg is required for timeline exports.')
    original = tmp_path / 'opening.mp4'
    media.ffmpeg(['-f', 'lavfi', '-i', 'color=royalblue:s=320x180:r=25:d=2', '-f', 'lavfi', '-i',
                  'sine=frequency=313:duration=2', '-c:v', 'libx264', '-c:a', 'aac', original])
    app = create_app(tmp_path / 'data')
    calls = []
    cue = {'id': 'shared', 'speaker': 'unassigned', 'start': .3, 'end': 1.5,
           'source_text': 'Cześć.', 'target_text': '', 'confidence': .98}
    packet = {'language': 'pl', 'turns': [], 'overlaps': [{'start': .3, 'end': 1.5}], 'cues': [cue]}

    def analyze(_row, _audio, _stop, target, _turns=None):
        atomic_json(target, packet)
        return packet

    async def skip_previews(*args):
        return None

    async def translate(_row, _stop, cues, save, **_options):
        calls.append('translate')
        save(cues=[{**line, 'target_text': line['target_text'] or 'Yes.'} for line in cues], translation='ready')

    async def direct(_service, _row, line, _voice, _stop):
        calls.append(('direct', line['target_text']))
        return {'source': 'llm', 'model_text': '[brightly] ' + line['target_text']}

    async def synthesize(_service, _row, line, _voice, _direction, folder, stop):
        calls.append(('synthesize', line['target_text']))
        result = folder / (line['id'] + '.wav')
        frequency = 640 if line['id'] == 'alice-line' else 940
        media.ffmpeg(['-f', 'lavfi', '-i', f'sine=frequency={frequency}:duration=0.9',
                      '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', result], stop)
        return result

    monkeypatch.setattr(speech, 'readiness', lambda _: {'available': True, 'can_start': True})
    monkeypatch.setattr(speech, 'validate_profile', lambda *args: None)
    monkeypatch.setattr(speech, 'direct_line', direct)
    monkeypatch.setattr(speech, 'synthesize_line', synthesize)
    with TestClient(app, client=('127.0.0.1', 5000)) as client:
        service = app.state.revoice
        monkeypatch.setattr(service, 'analyze', analyze)
        monkeypatch.setattr(service, 'reference_previews', skip_previews)
        monkeypatch.setattr(service, 'translate_cues', translate)
        for person in ('alice', 'bob'):
            service.store.add('profiles', {'id': person, 'name': person.title(), 'reference_id': person, 'checkpoint_id': 'omnivoice'})
        uploaded = client.post('/api/revoice/uploads', headers=HEADERS,
                               files={'file': (original.name, original.read_bytes(), 'video/mp4')})
        assert uploaded.status_code == 201, uploaded.text
        project = client.post('/api/revoice/projects', headers=HEADERS, json={
            'upload_id': uploaded.json()['id'], 'start': 0, 'end': 1.9, 'editor_workflow': True,
            'source_language': 'pl', 'target_language': 'en',
        })
        assert project.status_code == 202, project.text
        path = f'/api/revoice/projects/{project.json()["id"]}'
        timeline = path + '/timeline'
        await_status(client, path, 'ready')
        assert not calls
        assert client.post(path + '/autodub', headers=HEADERS).status_code == 409
        assert client.post(path + '/render', headers=HEADERS, json={'speakers': [], 'cues': []}).status_code == 409
        seed = client.get(timeline).json()
        assert seed['unresolved'] == ['shared']
        edit = {key: seed[key] for key in ('revision', 'tracks', 'regions', 'masks')}
        edit['reviewed'] = True
        assert client.put(timeline, headers=HEADERS, json=edit).status_code == 422
        edit['tracks'].extend({'id': person, 'name': person.title(), 'profile_id': person} for person in ('alice', 'bob'))
        region = next(item for item in edit['regions'] if item['id'] == 'shared')
        region.update(start=.45, end=1.65, lines=[
            {'id': 'alice-line', 'track_id': 'alice', 'source_text': 'Cześć.', 'target_text': 'Hello there.'},
            {'id': 'bob-line', 'track_id': 'bob', 'source_text': 'Tak.', 'target_text': ''},
        ])
        saved = client.put(timeline, headers=HEADERS, json=edit)
        assert saved.status_code == 200, saved.text
        revision = saved.json()['revision']
        blocked = client.post(timeline + '/render', headers=HEADERS, json={'revision': revision})
        assert blocked.status_code in (409, 422)
        assert not calls
        script = client.post(timeline + '/script', headers=HEADERS, json={'revision': revision, 'auto_accept': True})
        assert script.status_code == 202, script.text
        await_status(client, path, 'ready')
        approved = client.get(timeline).json()
        assert approved['workflow']['stage'] == 'approved' and approved['revision'] > revision
        assert calls == ['translate']
        generated = client.post(timeline + '/render', headers=HEADERS, json={'revision': approved['revision']})
        assert generated.status_code == 202, generated.text
        final = await_status(client, path, 'complete')
        assert calls == ['translate', ('direct', 'Hello there.'), ('direct', 'Yes.'),
                         ('synthesize', 'Hello there.'), ('synthesize', 'Yes.')]
        assert len([item for item in final['artifacts'] if item['stage'] == 'Timeline stems']) >= 2
        assert final['timeline_rendered']['lipsync_cues'] == []
        assets = {item['id']: item for item in final['artifacts']}
        subtitle = client.get(assets['subtitles-' + final['latest_render']]['url'])
        assert 'Alice: Hello there.\nBob: Yes.' in subtitle.text
        output = client.get(assets['video-' + final['latest_render']]['url'])
        assert output.status_code == 200 and output.headers['content-type'] == 'video/mp4'
        audio = client.get(assets['mix-' + final['latest_render']]['url'])
        file = tmp_path / 'result.wav'
        file.write_bytes(audio.content)
        with wave.open(str(file), 'rb') as wav:
            assert math.isclose(wav.getnframes() / wav.getframerate(), 1.9)

        current = client.get(timeline).json()
        next(item for item in current['tracks'] if item['id'] == 'alice')['gain_db'] = -4
        edit = {key: current[key] for key in ('revision', 'reviewed', 'tracks', 'regions', 'masks')}
        adjusted = client.put(timeline, headers=HEADERS, json=edit)
        assert adjusted.status_code == 200, adjusted.text
        approved = adjusted.json()
        assert approved['reviewed'] and approved['revision'] > current['revision']
        assert approved['workflow']['stage'] == 'approved'
        assert approved['workflow']['revision'] == approved['revision']
        assert not approved['comparison']['translated_tracks']

        calls.clear()
        store = service.store
        with store.lock:
            store.find('profiles', 'bob')['speed'] = 1.15
            store.save()
        repeated = client.post(timeline + '/render', headers=HEADERS, json={'revision': approved['revision']})
        assert repeated.status_code == 202, repeated.text
        changed = await_status(client, path, 'complete')
        assert calls == [('direct', 'Yes.'), ('synthesize', 'Hello there.'), ('synthesize', 'Yes.')]
        assert changed['latest_render'] != final['latest_render']

        next(item for item in approved['regions'] if item['id'] == 'shared')['lines'][0]['target_text'] = 'Hello again.'
        edit = {key: approved[key] for key in ('revision', 'reviewed', 'tracks', 'regions', 'masks')}
        rewritten = client.put(timeline, headers=HEADERS, json=edit).json()
        assert rewritten['reviewed'] and not rewritten['workflow']
        assert client.post(timeline + '/render', headers=HEADERS, json={'revision': rewritten['revision']}).status_code == 409


def test_postpones_lip_sync_for_overlaps_but_keeps_solo_cues():
    first = {'id': 'a', 'speaker': 'alice', 'start': .2, 'end': 2., 'target_text': 'First.'}
    second = {'id': 'b', 'speaker': 'bob', 'start': 1., 'end': 1.3, 'target_text': 'Second.'}
    third = {'id': 'c', 'speaker': 'bob', 'start': 2.1, 'end': 2.6, 'target_text': 'Third.'}
    assert [cue['id'] for cue in lip_sync_candidates([first, second, third])] == ['c']
    content = timeline_subtitles([{'id': 'alice', 'label': 'Alice'}, {'id': 'bob', 'label': 'Bob'}],
                                 [first, second, third])
    assert '00:00:01,000 --> 00:00:01,300\nAlice: First.\nBob: Second.' in content


def test_subtitles_keep_spoken_words_for_original_lines_unless_overridden():
    cues = [{'speaker': 'alice', 'start': .2, 'end': .7, 'source_text': 'Chodź tutaj.',
             'target_text': '', 'keep_original': True},
            {'speaker': 'alice', 'start': .8, 'end': .9, 'source_text': 'Czekaj.',
             'target_text': 'Wait.', 'keep_original': True}]
    content = timeline_subtitles([{'id': 'alice', 'label': 'Alice'}], cues)
    assert 'Chodź tutaj.' in content
    assert 'Wait.' in content and 'Czekaj.' not in content

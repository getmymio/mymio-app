import subprocess
import time

import pytest
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.studio_highlights import FRAME_BYTES, picture_signals, plan_clips, select_moments
from mymio_heart.studio_sound_worker import reaction_markers
from mymio_heart.voice_import_source import ffmpeg_tool


def test_combines_independent_evidence_and_preserves_a_second_moment():
    result = select_moments([(8, 'Picture change', .7), (8.5, 'Laughter', .85), (9, 'Sound level jump', .9),
                             (9.5, 'Laughter', .85), (30, 'Picture change', .6)], 50, 90)
    assert len(result) == 2
    assert sorted(result[0]['evidence']) == ['Laughter', 'Picture change', 'Sound level jump']
    assert 58 <= result[0]['time'] <= 60
    assert result[1] == {'time': 80, 'evidence': ['Picture change']}


def test_picture_scan_downranks_single_frame_flash_and_finds_sustained_action(tmp_path):
    frames = tmp_path/'frames.rgb'
    levels = [0]*10 + [255, 0] + [0]*10 + [20, 40, 60, 80, 100] + [100]*10
    frames.write_bytes(b''.join(bytes([level])*FRAME_BYTES for level in levels))
    [(time, label, strength)] = picture_signals(frames)
    assert time == 12.0 and label == 'Sustained picture activity'
    assert .1 < strength < .4


def test_clip_planner_picks_independent_evidence_and_never_cuts_timed_words():
    words = [{'start': i, 'end': i+.68, 'text': ' word'} for i in range(3, 73)]
    cues = [{'start': block[0]['start'], 'end': block[-1]['end'], 'text': 'Spoken in the recording.', 'words': block}
            for i in range(0, len(words), 5) if (block := words[i:i+5])]
    moments = [
        {'time': 14, 'evidence': ['Sound level jump', 'Cheering', 'Scream']},
        {'time': 39, 'evidence': ['Sustained picture activity', 'Laughter']},
        {'time': 40, 'evidence': ['Laughter']},
        {'time': 68, 'evidence': ['Picture change']},
    ]
    clips = plan_clips(moments, cues, 2., 75., 20, 3)
    assert len(clips) == 3
    assert clips[0]['evidence'] == moments[1]['evidence']
    for clip, peak in zip(clips, (39, 14, 68)):
        assert 2 <= clip['start'] <= peak < clip['end'] <= 75
        assert 12 <= clip['end']-clip['start'] <= 20.000001
        for word in words:
            assert not word['start'] < clip['start'] < word['end']
            assert not word['start'] < clip['end'] < word['end']
    ordered = sorted(clips, key=lambda clip: clip['start'])
    assert all(left['end'] <= right['start'] for left, right in zip(ordered, ordered[1:]))


def test_no_visible_activity_uses_grounded_complete_speech_and_returns_nothing_for_silence():
    cues = [
        {'start': 4, 'end': 6.5, 'text': 'Po przerwie'},
        {'start': 6.6, 'end': 10, 'text': 'zmieniliśmy taktykę.'},
        {'start': 11, 'end': 17, 'text': 'A potem'},
    ]
    [clip] = plan_clips([], cues, 0, 30, 15, 1)
    assert (clip['start'], clip['end']) == (4, 10)
    assert clip['title'] == 'Po przerwie zmieniliśmy taktykę.'
    assert clip['evidence'] == ['Spoken passage']
    assert plan_clips([], [], 0, 30, 15, 3) == []
    assert plan_clips([{'time': 5, 'evidence': ['Laughter']}], cues, 0, 30, 15, 0) == []


def test_brief_reaction_requires_a_top_label_and_corroboration():
    def row(time,score,top):
        return {'start':time,'end':time+.975,'labels':[{'name':top,'score':score}],'delivery_laughter':score}
    rows=[row(0,.32,'Laughter'),row(.48,.27,'Speech'),row(1,.01,'Speech')]
    assert [s['kind'] for s in reaction_markers(rows)]==['laughter']
    assert reaction_markers([row(0,.32,'Laughter'),row(.48,.01,'Speech')])==[]
    assert reaction_markers([row(0,.35,'Speech'),row(.48,.25,'Speech')])==[]


def finished(client, response):
    assert response.status_code == 202, response.text
    end = time.monotonic()+20
    while time.monotonic() < end:
        job = client.get('/api/jobs/'+response.json()['id']).json()
        if job['status'] == 'complete':
            return job['result']
        assert job['status'] in ('running', 'queued'), job
        time.sleep(.05)
    pytest.fail('The highlight scan did not finish')


@pytest.mark.parametrize('audio', [True, False])
def test_live_studio_real_scene_cut_optional_audio_and_cached_result(tmp_path, monkeypatch, audio):
    tool = ffmpeg_tool('ffmpeg', required=False)
    if not tool:
        pytest.skip('FFmpeg unavailable')
    src = tmp_path/'play.mp4'
    cmd = [tool, '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=96x64:r=10:d=5',
           '-f', 'lavfi', '-i', 'color=white:s=96x64:r=10:d=5']
    if audio:
        cmd += ['-f', 'lavfi', '-i', 'sine=f=400:duration=10,volume=0.7:enable=gte(t\\,5),volume=0:enable=lt(t\\,5)']
    cmd += ['-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]']
    if audio:
        cmd += ['-map', '2:a', '-c:a', 'aac']
    subprocess.run([*cmd, '-threads', '1', '-c:v', 'libx264', src], check=True)
    with TestClient(create_app(tmp_path/'data')) as client:
        meta = client.post('/api/studio/video/sources', files={'file': ('play.mp4', src.read_bytes())}).json()
        endpoint = '/api/studio/video/sources/'+meta['id']+'/scout'
        assert client.post(endpoint, json={'start': 8, 'end': 20}).status_code == 400
        flat = finished(client, client.post(endpoint, json={'start': 1, 'end': 3}))
        assert flat['moments'] == []
        request = {'start': 2, 'end': 9}
        result = finished(client, client.post(endpoint, json=request))
        assert result['start'] == 2 and result['end'] == 9
        assert len(result['moments']) == 1
        assert result['moments'][0]['time'] == pytest.approx(5, abs=.5)
        assert 'Picture change' in result['moments'][0]['evidence']
        assert ('Sound level jump' in result['moments'][0]['evidence']) is audio
        assert ('YAMNet' in result['notice']) is audio
        monkeypatch.setattr('mymio_heart.studio_highlights.run_process', lambda *a,**k: pytest.fail('Repeated scan decoded the source again'))
        assert finished(client, client.post(endpoint, json={'start': 1, 'end': 3})) == flat
        assert finished(client, client.post(endpoint, json=request)) == result

"""Real room-tone rendering through the Studio API, including repeated source material."""
import io
import math
from array import array
import subprocess
import wave

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from mymio_heart.app import create_app
from mymio_heart.studio_room_tone import ToneUnavailable, nearby_bed
from mymio_heart.studio_video import VideoEdit
from mymio_heart.voice_import_source import ffmpeg_tool
from test_studio_video_editor import wait_job


def test_rejects_invalid_and_noisy_selections():
    cut = {'start': 0, 'end': 7}
    patch = {'start': 1, 'end': 2, 'cut': 0}
    for invalid in [[dict(patch, end=9)], [dict(patch, cut=1)], [dict(patch, end=6)],
                    [dict(patch, start=-.1)], [patch, patch]]:
        with pytest.raises(ValidationError):
            VideoEdit(ranges=[cut], room_tone=invalid)
    with pytest.raises(ToneUnavailable):
        nearby_bed(io.BytesIO(b'\0\x50' * 48000 * 6), 48000, 96000, 144000)


def rms(pcm, seconds):
    values = array('h', pcm[round(seconds*48000)*4:round((seconds+.12)*48000)*4])
    return math.sqrt(sum(x*x for x in values)/len(values))


def test_preview_export_occurrence_timing_subtitles_and_cache(tmp_path):
    ffmpeg = ffmpeg_tool('ffmpeg', required=False)
    if not ffmpeg:
        pytest.skip('FFmpeg is unavailable')
    src = tmp_path/'source.mkv'
    # A quiet continuous 240 Hz sound, two louder words. Edited source starts 5 s into the recording.
    subprocess.run([ffmpeg, '-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=160x90:r=25:d=9',
        '-f', 'lavfi', '-i', 'aevalsrc=0.005*sin(2*PI*240*t)+0.3*sin(2*PI*960*t)*(between(t\\,6.05\\,6.45)+between(t\\,7.05\\,7.45)):s=48000:d=9',
        '-map','0:v','-map','1:a','-c:v','libx264','-threads','1','-c:a','flac',src], check=True)
    with TestClient(create_app(tmp_path/'data')) as client:
        source = client.post('/api/studio/video/sources', files={'file':(src.name,src.read_bytes())}).json()
        base = '/api/studio/video/sources/'+source['id']
        query = {'track':0,'start':6,'end':6.5,'cut_start':5,'cut_end':8}
        response = client.get(base+'/room-tone', params=query)
        assert response.status_code == 200, response.text[:200]
        with wave.open(io.BytesIO(response.content),'rb') as stream:
            assert stream.getnchannels() == 2 and stream.getframerate() == 48000
            assert stream.getnframes() == round(2.3*48000)
            sample = stream.readframes(stream.getnframes())
        assert 20 < rms(sample, 1) < 220
        assert rms(sample, 2) > 2000
        unedited = client.get(base+'/room-tone', params=dict(query, original=True))
        with wave.open(io.BytesIO(unedited.content), 'rb') as stream:
            assert rms(stream.readframes(stream.getnframes()), 1) > 2000
        assert client.get(base+'/room-tone', params=dict(query, end=7, cut_end=6.4)).status_code == 400
        assert client.get(base+'/room-tone', params=dict(query, track=6)).status_code == 400

        def export(body):
            job = client.post(base+'/export', json=body)
            assert job.status_code == 202, job.text
            task = wait_job(client, job.json())
            assert task['status'] == 'complete', task
            return task['result']

        options = {'ranges':[{'start':5,'end':8}]*2, 'captions':[
            {'start':6,'end':7.5,'text':'Um yes','words':[
                {'start':6,'end':6.5,'text':'Um'},{'start':7,'end':7.5,'text':' yes'}]}]}
        assert not export(options)['reused_video']
        options['room_tone'] = [{'cut':1,'start':6,'end':6.5}]
        result = export(options)
        assert not result['reused_video'] and result['duration'] == 6
        assert export(options)['reused_video']
        assert client.get(result['srt_url']).text.count('Um') == 1
        output = tmp_path/'edited.mp4'
        output.write_bytes(client.get(result['video_url']).content)
        pcm = subprocess.check_output([ffmpeg,'-v','error','-i',output,'-map','0:a','-f','s16le','-ac','2','-ar','48000','-'])
        assert abs(len(pcm)/(48000*4)-6) < .05
        assert rms(pcm,1.15) > 2000 and rms(pcm,2.15) > 2000 and rms(pcm,5.15) > 2000
        assert 20 < rms(pcm,4.15) < 220
        frames = subprocess.check_output([ffmpeg,'-v','error','-i',output,'-map','0:v','-f','framemd5','-'])
        assert len([line for line in frames.splitlines() if not line.startswith(b'#')]) == 150

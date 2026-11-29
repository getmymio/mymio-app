"""Exercise Studio's separate microphone and publish tracks with real media."""
import array
import io
import json
import subprocess
import wave

import pytest
from fastapi.testclient import TestClient

from mymio_heart import studio_video
from mymio_heart.app import create_app
from mymio_heart.studio_video_media import inspect_source
from mymio_heart.voice_import_source import ffmpeg_tool
from test_studio_video_editor import wait_job


def peak(wav):
    with wave.open(wav, 'rb') as stream:
        return max(abs(v) for v in array.array('h',stream.readframes(stream.getnframes())))


def test_two_track_replay_preview_analysis_export_and_legacy_source(tmp_path, monkeypatch):
    ffmpeg = ffmpeg_tool('ffmpeg', required=False)
    if not ffmpeg:
        pytest.skip('FFmpeg is unavailable')
    src = tmp_path/'replay.mkv'
    subprocess.run([ffmpeg,'-v','error','-f','lavfi','-i','color=black:s=160x90:r=10:d=3',
                    '-f','lavfi','-i','anullsrc=r=48000:cl=mono',
                    '-f','lavfi','-i','sine=f=440:r=48000:d=3,volume=0:enable=lt(t\\,1.5)',
                    '-map','0:v','-map','1:a','-map','2:a','-metadata:s:a:0','title=Stream mix',
                    '-metadata:s:a:1','title=Microphone','-metadata:s:a:1','language=pol',
                    '-c:v','libx264','-threads','1','-c:a','flac','-t','3',src],check=True)
    # Also verify metadata discovery on installations with just the bundled FFmpeg.
    with monkeypatch.context() as patch:
        patch.setattr('mymio_heart.studio_video_media.ffmpeg_tool', lambda name, **kw: ffmpeg if name=='ffmpeg' else None)
        tracks = inspect_source(src)['audio_tracks']
        assert [(r['index'],r['title']) for r in tracks]==[(0,'Stream mix'),(1,'Microphone')]
        assert tracks[1]['language']=='pol'
    with TestClient(create_app(tmp_path/'data')) as client:
        source = client.post('/api/studio/video/sources', files={'file':(src.name,src.read_bytes())}).json()
        assert source['audio_tracks']==tracks
        base = '/api/studio/video/sources/'+source['id']
        meta_path=tmp_path/'data'/'studio-video'/'sources'/source['id']/'source.json'
        legacy = {k:v for k,v in source.items() if k!='audio_tracks'}
        meta_path.write_text(json.dumps(legacy),encoding='utf-8')
        assert client.get(base).json()['audio_tracks']==tracks
        assert 'audio_tracks' not in json.loads(meta_path.read_text('utf-8'))
        for track,expected in ((0,False),(1,True)):
            sample=client.get(base+'/audio-preview',params={'track':track,'start':1.5})
            assert sample.status_code==200,sample.text[:160]
            assert (peak(io.BytesIO(sample.content))>100) is expected
        assert client.get(base+'/audio-preview',params={'track':2}).status_code==400
        for kind in ('scout','analyze','export'):
            options={'ranges':[{'start':1.5,'end':2.5}]} if kind=='export' else {}
            assert client.post(base+'/'+kind,json={**options,'audio_track':3}).status_code==400

        def job(kind, body):
            response=client.post(base+'/'+kind,json=body)
            assert response.status_code==202,response.text
            final=wait_job(client,response.json())
            assert final['status']=='complete',final
            return final['result']

        assert job('scout',{'reactions':False})['moments']==[]
        mic_scan=job('scout',{'reactions':False,'audio_track':1})
        assert any('Sound level jump' in m['evidence'] for m in mic_scan['moments'])

        # Inspect the actual extracted Whisper input; no language model download is needed for routing.
        runner=studio_video.run_process
        def recognize_fixture(command,**kwargs):
            if any(str(p).endswith('studio_video_asr.py') for p in command):
                from pathlib import Path
                is_mic=peak(str(command[5]))>100
                cues=[{'start':1.5,'end':2.5,'text':'Microphone detected.'}] if is_mic else []
                Path(command[6]).write_text(json.dumps({'cues':cues,'language':'pl'}),encoding='utf-8')
                return ''
            return runner(command,**kwargs)
        monkeypatch.setattr(studio_video,'recognize_model',lambda store:'whisper-tiny')
        monkeypatch.setattr(studio_video,'runtime_python',lambda store:'whisper-test-runtime')
        monkeypatch.setattr(studio_video,'run_process',recognize_fixture)
        assert job('analyze',{})['cues']==[]
        assert job('analyze',{'audio_track':1})['cues'][0]['text']=='Microphone detected.'

        for track in (0,1):
            edit={'ranges':[{'start':1.5,'end':2.5}],'format':'channel_pair','audio_track':track}
            result=job('export',edit)
            assert not result['reused_video']
            for field in ('video_url','vertical_url'):
                export=tmp_path/(field+'.mp4')
                export.write_bytes(client.get(result[field]).content)
                pcm=subprocess.check_output([ffmpeg,'-v','error','-i',export,'-map','0:a:0','-f','s16le','-'])
                assert (max(abs(v) for v in array.array('h',pcm))>100) is bool(track)
            assert job('export',edit)['reused_video']

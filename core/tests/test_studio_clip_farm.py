import threading
import time
import subprocess

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart import studio_clip_farm as farm
from mymio_heart.studio_highlights import select_moments
from mymio_heart.voice_import_source import ffmpeg_tool

BASE = '/api/studio/video'
CONFIG = dict(categories=['trigger'], triggers=['hey chat'], threshold=50, min_seconds=2, max_seconds=5,
              captions=[dict(start=1, end=3, text='Hey chat, come here!'),
                        dict(start=11, end=13, text='HEY CHAT. Let us go!')])


def finish(client, result):
    assert result.status_code == 202, result.text
    for _ in range(700):
        job = client.get('/api/jobs/' + result.json()['id']).json()
        if job['status'] == 'complete':
            return job['result']
        assert job['status'] in ('running', 'queued'), job
        time.sleep(.07)
    pytest.fail('Clip Farm timed out')


def test_upload_discover_review_restore_reframe_and_render(tmp_path):
    ffmpeg = ffmpeg_tool('ffmpeg', required=False)
    if not ffmpeg:
        pytest.skip("FFmpeg required")
    src = tmp_path/'one.mp4'
    subprocess.run([ffmpeg, '-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=duration=16:size=320x180:rate=12',
                    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=16', '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', src], check=True)
    with TestClient(create_app(tmp_path/'heart')) as client:
        def upload(name):
            return client.post(BASE+'/clip-recordings', params={'name':name}, content=src.read_bytes())
        assert upload('../stream.mp4').status_code == 400
        response = upload('Łódź stream.mp4')
        assert response.status_code == 201, response.text
        url = BASE+'/sources/'+response.json()['id']+'/clip-farm'
        assert client.get(url).json()['batch'] is None
        for changes in [dict(min_seconds=6),dict(categories=['???']),dict(audio_track=9),dict(threshold=101)]:
            assert client.post(url, json={**CONFIG, **changes}).status_code in (400,422)
        hdr = {'x-mymio-request-id': '8'*32}
        job = client.post(url, json=CONFIG, headers=hdr)
        result = finish(client, job)
        assert client.post(url, json=CONFIG, headers=hdr).json()['id'] == job.json()['id']
        assert result['count']==2, client.get(url).json()
        batch = client.get(url).json()['batch']
        assert batch['cue_count'] == 2 and batch['id']==result['batch_id']
        root = url+'/'+batch['id']
        first, second = batch['clips']
        for clip, status in [(first,'accepted'),(second,'rejected')]:
            spec = dict(start=clip['start'],end=clip['end'],format='vertical',scenes=clip['scenes'],
                        panels=[dict(source='screen',x=0,y=0,w=1,h=.68),dict(source='object',x=0,y=.68,w=1,h=.32)])
            target=root+'/clips/'+clip['id']
            data=dict(spec=spec,revision=0,status=status)
            change=client.post(target,json=data)
            assert change.status_code == 200, change.text
            assert client.post(target,json=data).status_code == 409
        assert client.post(root+'/export',json={'revisions':{second['id']:1}}).status_code==409
        target=root+'/clips/'+first['id']
        finish(client,client.post(target+'/frame',json={'revision':1,'target':dict(x=.3,y=.2,w=.25,h=.4)}))
        updated=client.get(url).json()['batch']['clips'][0]
        assert updated['status']=='pending' and updated['revision']==2
        assert client.post(target,json=dict(spec=updated['spec'],status='accepted',revision=2)).status_code==200
        finish(client,client.post(root+'/export',json={'revisions':{first['id']:3}}))
        saved=client.get(url).json()['batch']['clips']
        assert saved[0]['files']['srt'] and saved[1]['files'] is None
        dl=root+'/files/'+first['id']
        assert b'ftyp' in client.get(dl+'/mp4').content[:16]
        assert 'hey chat' in client.get(dl+'/srt').text.lower()
        assert client.get(root+'/files/'+second['id']+'/mp4').status_code==404
        rerun = {**CONFIG, 'reuse_captions':batch['id'], 'captions':[], 'threshold':100}
        assert client.post(url,json={**rerun, 'reuse_captions':'../../elsewhere'}).status_code==422
        finish(client,client.post(url,json=rerun))
        assert client.get(url).json()['batch']['cue_count']==2
        assert client.get(url).json()['batch']['clips']==[]
        assert client.get(url+'?batch='+batch['id']).json()['batch']['clips'][0]['status']=='accepted'


def test_object_tracking_preserves_manual_cameras_chat_and_cuts():
    camera = dict(x=.04, y=.12, w=.26, h=.21)
    chat = dict(x=.7, y=.3, w=.3, h=.7)
    old = [dict(start=2, end=3, regions={'camera': camera, 'chat': chat}),
           dict(start=3, end=6, regions={'camera2': camera, 'object': camera})]
    path = [dict(start=2, end=4, regions={'object':camera, 'camera':chat},
                 track=[dict(camera,time=2), dict(camera,time=4,x=.54)]),
            dict(start=4, end=6, regions={})]
    a,b,c = farm.apply_object_track(old, path)
    assert a['regions']['camera']==camera and a['regions']['chat']==chat
    assert a['track'][-1]==b['track'][0] and a['track'][-1]['x']==pytest.approx(.29)
    assert b['start']==3 and b['end']==4 and b['regions']['camera2']==camera
    assert c['start']==4 and c['regions']=={'camera2':camera} and not c['track']


def test_full_recording_passes_are_gap_free_cached_and_cancellable(tmp_path,monkeypatch):
    seen=[]
    def transcript(store,folder,model,start,end,*args):
        seen.append((start,end))
        return dict(cues=[dict(start=start,end=start+1,text='Cześć!')],language='pl')
    def scan(store,folder,meta,start,end,*args,**kwargs):
        assert kwargs['full']
        return dict(methods=['YAMNet'],notice='',moments=[dict(time=end-1,evidence=['Scream'])])
    monkeypatch.setattr(farm.video,'analyze',transcript)
    monkeypatch.setattr(farm.video,'scan',scan)
    stop=threading.Event()
    def run():
        return farm.entire_recording(None,tmp_path,dict(duration=14400),farm.Discover(categories=['fun']),
                                     'whisper-base',stop,lambda *a:None)
    cues, moments, language, _, _=run()
    assert len(cues)==len(moments)==len(seen)==30
    assert language=='pl' and seen[0][0]==0 and seen[-1][1]==14400
    assert all(a[1]==b[0] for a,b in zip(seen,seen[1:]))
    assert run()[0]==cues and len(seen)==30
    stop.set()
    with pytest.raises(farm.ImportCancelled):
        run()
    hits=[(i*3,'Laughter',.83) for i in range(44)]
    assert len(select_moments(hits,0,135,full=True))==44
    assert len(select_moments(hits,0,135))==8

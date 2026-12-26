import asyncio
import subprocess
import threading
import time
from types import SimpleNamespace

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


@pytest.mark.parametrize("extension", [".mp4", ".TS"])
def test_upload_discover_review_restore_reframe_and_render(tmp_path, extension):
    ffmpeg = ffmpeg_tool('ffmpeg', required=False)
    if not ffmpeg:
        pytest.skip("FFmpeg required")
    src = tmp_path/('one' + extension)
    subprocess.run([ffmpeg, '-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=duration=16:size=320x180:rate=12',
                    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=16', '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', src], check=True)
    with TestClient(create_app(tmp_path/'heart')) as client:
        def upload(name):
            return client.post(BASE+'/clip-recordings', params={'name':name}, content=src.read_bytes())
        assert upload('../stream.mp4').status_code == 400
        response = upload('Łódź stream' + extension)
        assert response.status_code == 201, response.text
        recording = response.json()
        assert recording['name'] == 'Łódź stream' + extension
        assert recording['has_audio'] and len(recording['audio_tracks']) == 1
        assert recording['duration'] == pytest.approx(16, abs=.2)
        media = client.get(recording['media_url'], headers={'Range': 'bytes=0-31'})
        assert media.status_code == 206
        assert media.headers['content-type'] == 'video/mp4'
        assert b'ftyp' in media.content[:16]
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
        chat_url = BASE+'/sources/'+recording['id']+'/clip-chat'
        if extension == '.TS':
            attached = client.post(chat_url, json=dict(kind='file', content='[00:00:01] Ola: Piękna akcja!'))
            assert attached.status_code == 200, attached.text
            version = attached.json()['version']
        for clip, status in [(first,'accepted'),(second,'rejected')]:
            spec = dict(start=clip['start'],end=clip['end'],format='vertical',scenes=clip['scenes'],
                        panels=[dict(source='screen',x=0,y=0,w=1,h=.68),dict(source='object',x=0,y=.68,w=1,h=.32)])
            target=root+'/clips/'+clip['id']
            if extension == '.TS' and status == 'accepted':
                spec['chat'] = dict(version=version, style='tiktok', anonymous=True)
                spec['subtitles'] = dict(enabled=True, position='top-center', lines=[
                    {'words': [{'start': clip['start'], 'end': clip['start']+.8, 'text':'Cześć!', 'effect':'pop'}]}
                ])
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
        if extension == '.TS':
            assert updated['spec']['chat']['version'] == version
            assert updated['spec']['subtitles']['lines'][0]['words'][0]['effect'] == 'pop'
            newer = client.post(chat_url, json=dict(kind='file', content='[00:00:02] Bartek: Inna gra'))
            assert newer.json()['version'] != version
        finish(client,client.post(root+'/export',json={'revisions':{first['id']:3}}))
        saved=client.get(url).json()['batch']['clips']
        assert saved[0]['files']['srt'] and saved[1]['files'] is None
        dl=root+'/files/'+first['id']
        assert b'ftyp' in client.get(dl+'/mp4').content[:16]
        if extension == '.TS':
            assert client.get(dl+'/srt').text.splitlines() == ['1', '00:00:00,000 --> 00:00:00,800', 'Cześć!']
        else:
            assert 'hey chat' in client.get(dl+'/srt').text.lower()
        assert client.get(root+'/files/'+second['id']+'/mp4').status_code==404
        if extension == '.TS':
            assert client.delete(chat_url).status_code == 200
            missing = client.post(root+'/export',json={'revisions':{first['id']:3}})
            assert missing.status_code == 409 and 'chat' in missing.text
        rerun = {**CONFIG, 'reuse_captions':batch['id'], 'captions':[], 'threshold':100}
        assert client.post(url,json={**rerun, 'reuse_captions':'../../elsewhere'}).status_code==422
        finish(client,client.post(url,json=rerun))
        assert client.get(url).json()['batch']['cue_count']==2
        assert client.get(url).json()['batch']['clips']==[]
        assert client.get(url+'?batch='+batch['id']).json()['batch']['clips'][0]['status']=='accepted'


def test_clip_farm_rejects_typescript_with_transport_stream_extension(tmp_path):
    with TestClient(create_app(tmp_path/'heart')) as client:
        response = client.post(BASE+'/clip-recordings', params={'name':'example.ts'},
                               content=b'export const foo = true;')
        assert response.status_code == 400
        assert client.get(BASE+'/sources').json()['sources'] == []


def test_cancelled_ts_upload_stops_the_indexer_before_discarding_staging(tmp_path, monkeypatch):
    if not ffmpeg_tool('ffmpeg', required=False):
        pytest.skip("FFmpeg required")
    children = []
    start = farm.video.spawn_owned
    discard = farm.shutil.rmtree
    stopped_at_cleanup = []

    def remember(*args, **kwargs):
        child, job = start(*args, **kwargs)
        children.append(child)
        return child, job

    async def interrupted():
        yield b'\x47' + bytes(187)
        raise asyncio.CancelledError()

    def cleanup(*args, **kwargs):
        stopped_at_cleanup.append(bool(children) and children[0].poll() is not None)
        return discard(*args, **kwargs)

    monkeypatch.setattr(farm.video, 'spawn_owned', remember)
    monkeypatch.setattr(farm.shutil, 'rmtree', cleanup)
    state = SimpleNamespace(store=SimpleNamespace(root=tmp_path))
    request = SimpleNamespace(app=SimpleNamespace(state=state), headers={'content-length': '376'},
                              stream=interrupted)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(farm.import_stream(request, 'live.ts'))
    assert stopped_at_cleanup == [True]
    assert not list((tmp_path/'studio-video'/'sources').iterdir())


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

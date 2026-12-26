"""Offline review, scheduling and recovery. No credentials or external calls."""
import subprocess
import threading
import time
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from mymio_heart import studio_clip_week as week, studio_clip_outbox as outbox
from mymio_heart import studio_clip_archive as archive, studio_clip_farm as farm
from mymio_heart.app import create_app
from mymio_heart.storage import Store
from mymio_heart.voice_import_files import atomic_json
from mymio_heart.voice_import_source import ffmpeg_tool

BASE = '/api/studio/video/clip-week'
HEAD = {'X-Mymio-YouTube':'1'}
KEY = 'a'*32
CHANNEL = 'UC'+'a'*22


def source(store):
    folder = store.root/'studio-video'/'sources'/KEY
    meta = dict(id=KEY, name='Test.mp4', duration=2., has_audio=False, video_codec='h264')
    atomic_json(folder/'source.json', meta)
    return folder, meta


def fake_archive(store, byte='a'):
    folder, meta = source(store)
    path = folder/'clip-farm'/('b'*32)/(byte*32)/('f'*32+'.mp4')
    path.parent.mkdir(parents=True)
    path.write_bytes(byte.encode())
    archive.save_export(store, path, meta, 'Clip', 'vertical', 2.)
    return archive._target(store, path).name


def test_prepare_renders_subtitled_draft_once_and_keeps_rejection(tmp_path, monkeypatch):
    ffmpeg = ffmpeg_tool('ffmpeg', required=False)
    if not ffmpeg:
        pytest.skip('FFmpeg required')
    store = Store(tmp_path)
    folder, meta = source(store)
    subprocess.run([ffmpeg, '-loglevel','error','-f','lavfi','-i','testsrc2=d=2:s=320x180:r=12',
                    '-c:v','libx264','-threads','1','-f','mp4',folder/'source.media'],check=True)
    def scan(*args):
        return ([dict(start=.1,end=1.,text='Jak pięknie!')], [], 'pl', [], [])
    def discover(*args,**kwargs):
        return dict(clips=[dict(start=0.,end=2.,title='Ładny moment',category='laugh',score=86,
                                reason='Strong reaction',peak=1.)],warnings=[])
    monkeypatch.setattr(farm, 'entire_recording', scan)
    monkeypatch.setattr(farm.brain,'discover',discover)
    monkeypatch.setattr(farm.eyes,'detect',lambda *_:dict(scenes=[dict(start=0.,end=2.,regions={})]))
    prepare = lambda: week.prepare_source(store,KEY,threading.Event(),lambda *_:None)
    first = prepare()
    assert first['prepared'] == 1
    item = outbox.rows(store)[0]
    assert item['status'] == 'draft' and item['title'] == 'Ładny moment'
    spec = farm.read_batch(folder, first['batch_id'])['clips'][0]['spec']
    assert spec['subtitles']['lines'][0]['words'][0]['text'] == 'Jak'
    assert (archive._root(store)/item['id']/'clip.mp4').stat().st_size > 1000
    with TestClient(create_app(tmp_path),client=('127.0.0.1',5110)) as client:
        client.post(BASE+'/review',json=dict(id=item['id'],revision=0,status='rejected',
                                            title='No',description=''),headers=HEAD).raise_for_status()
    assert prepare()['prepared'] == 0
    assert len(list(archive._entries(store))) == 1
    assert outbox.rows(store)[0]['status'] == 'rejected'


def test_only_explicit_approved_current_revisions_upload_and_keep_history(tmp_path,monkeypatch):
    calls = []
    monkeypatch.setattr(outbox.publisher,'status',lambda _:dict(connected=True,channel_id=CHANNEL))
    def upload(store,path,**opts):
        calls.append((path.read_bytes(),opts))
        opts['report'](50,'Uploading')
        return dict(video_id='xyz',url='https://youtu.be/xyz',privacy='private',publish_at=opts['publish_at'])
    monkeypatch.setattr(outbox.publisher,'upload_video',upload)
    store = Store(tmp_path)
    keys = [fake_archive(store,k) for k in ['b','c']]
    at = (datetime.now(timezone.utc)+timedelta(days=1)).isoformat()
    body = dict(channel_id=CHANNEL, made_for_kids=False, confirmed=True,
                items=[dict(id=k,revision=0,publish_at=at) for k in keys])
    with TestClient(create_app(tmp_path),client=('127.0.0.1',5110)) as client:
        send = lambda: client.post(BASE+'/send',headers=HEAD,json=body)
        assert client.post(BASE+'/add',json=dict(id=keys[0])).status_code == 403
        for key in keys:
            for _ in range(2):
                client.post(BASE+'/add',headers=HEAD,json=dict(id=key)).raise_for_status()
        assert len(outbox.rows(store)) == 2 and send().status_code == 409
        for item in body['items']:
            review = dict(id=item['id'],revision=0,title='Approved',description='Hello',status='approved')
            client.post(BASE+'/review',headers=HEAD,json=review).raise_for_status()
            assert client.post(BASE+'/review',headers=HEAD,json=review).status_code == 409
            item['revision'] = 1
        assert send().status_code == 409  # same time
        body['items'].pop()
        body['channel_id'] = CHANNEL+'b'
        assert send().status_code == 409
        body['channel_id'] = CHANNEL
        assert not calls
        send().raise_for_status()
        for _ in range(100):
            if any(i['status']=='scheduled' for i in outbox.rows(store)):
                break
            time.sleep(.05)
        assert send().status_code == 409
    assert len(calls)==1 and calls[0][1]['title']=='Approved'
    assert {r['status'] for r in outbox.rows(Store(tmp_path))} == {'scheduled','approved'}


def test_multiple_ranges_use_source_clock_and_cannot_post_twice(tmp_path, monkeypatch):
    store = Store(tmp_path)
    video = 'aBc123-_456'
    first = archive.location(dict(youtube=dict(video_id=video, start=60)), 40, 70)
    second = archive.location(dict(youtube=dict(video_id=video, start=90)), 20, 50)
    assert outbox.overlaps(first, second)
    keys = [fake_archive(store, letter) for letter in 'ef']
    original, added = outbox.add_draft(store, keys[0], where=first)
    assert added and original['source_link'].endswith('?t=100')
    assert video not in original['description']
    assert not outbox.add_draft(store, keys[1], where=second, automatic=True)[1]
    outbox.add_draft(store, keys[1], where=second)
    with outbox.transaction(store) as db:
        for key in keys:
            outbox.put(db,outbox.current(db,key),status='approved')
    monkeypatch.setattr(outbox.publisher,'status',lambda _:dict(connected=True,channel_id=CHANNEL))
    request = outbox.Send(confirmed=True, made_for_kids=False, channel_id=CHANNEL,
                          items=[outbox.Slot(id=key,revision=1) for key in keys])
    with pytest.raises(outbox.HTTPException) as exc:
        outbox.enqueue(store,request)
    assert exc.value.status_code == 409
    assert all(r['status']=='approved' for r in outbox.rows(store))


def test_recovery_and_missed_schedule_never_release_immediately(tmp_path, monkeypatch):
    store = Store(tmp_path)
    for letter, state in [('a','uploading'), ('b','queued')]:
        item, _ = outbox.add_draft(store, fake_archive(store, letter))
        with outbox.transaction(store) as db:
            outbox.put(db,item,status=state, publish_at='2000-01-01T10:00:00Z', channel_id=CHANNEL)
    def forbidden(*args, **kwargs):
        pytest.fail('Expired or interrupted uploads cannot start again silently.')
    monkeypatch.setattr(outbox.publisher,'upload_video',forbidden)
    worker = outbox.Outbox(store)
    expired = worker.take()
    worker.transfer(expired)
    assert all(row['status']=='failed' for row in outbox.rows(store))
    assert worker.take() is None


def test_subtitle_word_boundaries_and_camera_plan():
    cues = [dict(start=2.,end=6.,text='Hi there',words=[
        dict(text=' Hi',start=2.,end=4.),
        dict(text=' there!',start=3.9,end=6.)])]
    camera = dict(x=.1,y=.2,w=.3,h=.3)
    spec = week.layout(dict(start=3.,end=5.,scenes=[dict(start=3.,end=5.,regions=dict(camera=camera))]),cues)
    assert spec.panels[1].follow and spec.panels[1].source=='camera'
    assert [(w.text,w.start,w.end) for w in spec.subtitles.lines[0].words]==[('Hi',3.,4.), ('there!',4.,5.)]

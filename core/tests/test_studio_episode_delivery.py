import json
from pathlib import Path
from types import SimpleNamespace
from xml.etree import ElementTree
from zipfile import ZipFile

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from mymio_heart import studio_episode_delivery as delivery, studio_episode_review as reviews
from mymio_heart.storage import Store
from mymio_heart.studio_episode_exports import catalog
from mymio_heart.studio_video import directory
from mymio_heart.voice_import_source import ffmpeg_tool, run_process


EDITION = 'a'*32
SOURCE = 'b'*32
HEADERS = {'X-Mymio-Production-Tools':'1'}


def saved_export(store):
    folder = directory(store,'exports',EDITION)
    folder.mkdir(parents=True)
    file=folder/'edit.mp4'
    store.data['jobs']=[{'id':EDITION,'kind':'studio_video_export','status':'complete','source_id':SOURCE,
                        'created_at':'2026-12-16T13:00:00Z',
                        'result':{'duration':5.5,'format':'source','source_name':'Episode 001.mp4',
                                  'ranges':[{'start':0,'end':2.75},{'start':5,'end':7.75}]}}]
    (folder/'captions.srt').write_text('1\n00:00:00,500 --> 00:00:02,300\nCześć, witajcie na naszym pierwszym spotkaniu!\n\n'
                                    '2\n00:00:02,500 --> 00:00:05,100\nToday we talk about making a cleaner broadcast.\n','utf-8')
    return file,store.data['jobs'][0]


def test_scoped_review_range_comments_and_revoke(tmp_path):
    app=FastAPI()
    app.include_router(reviews.router)
    proxy=FastAPI()
    app.state.store=Store(tmp_path)
    movie,_=saved_export(app.state.store)
    movie.write_bytes(b'review-video-fixture')

    async def ensure():
        pass

    app.state.guest_room=SimpleNamespace(snapshot=lambda:{'public_address':'https://reviews.example.test',
                                                           'local_address':'http://127.0.0.1:8773'},ensure_capture_receiver=ensure)
    app.state.studio_episode_review=reviews.EpisodeReview(app.state)
    reviews.add_review_routes(proxy,app.state)
    with (TestClient(app,client=('127.0.0.1',52001)) as host,
          TestClient(proxy,base_url='https://reviews.example.test') as guest):
        assert host.post('/api/studio/episodes/reviews',json={'export_id':EDITION,'title':'Guest draft'}).status_code==403
        invite=host.post('/api/studio/episodes/reviews',headers=HEADERS,json={'export_id':EDITION,'title':'Guest draft'}).raise_for_status().json()
        private='/episode-review-data/'+invite['id']
        page='/episode-review/'+invite['id']+'/'
        assert invite['fragment'] not in guest.get(page).raise_for_status().text
        assert guest.get(private+'/video').status_code==404
        join=guest.post(private+'/join',headers={'X-Episode-Review':invite['fragment']}).raise_for_status()
        assert 'Secure' in join.headers['set-cookie'] and 'HttpOnly' in join.headers['set-cookie']
        assert 'export_id' not in join.json() and invite['fragment'] not in join.text
        part=guest.get(private+'/video',headers={'Range':'bytes=0-5'})
        assert part.status_code==206 and part.content==b'review'
        assert guest.post(private+'/comments',content='x'*6001).status_code==413
        assert guest.post(private+'/comments',headers={'Sec-Fetch-Site':'cross-site'},json={'name':'Pat','text':'Blocked','second':0}).status_code==403
        note=guest.post(private+'/comments',json={'name':'Pat','text':'More room in this shot','second':2.35}).raise_for_status().json()
        assert note['second']==2.35
        before=host.get('/api/studio/episodes/reviews').raise_for_status().json()
        assert before['reviews'][0]['comments']==[note] and invite['fragment'] not in json.dumps(before)
        host.put('/api/studio/episodes/reviews/'+invite['id']+'/comments/'+note['id'],headers=HEADERS,json={'resolved':True}).raise_for_status()
        assert guest.get(private).raise_for_status().json()['comments'][0]['resolved'] is True
        host.delete('/api/studio/episodes/reviews/'+invite['id'],headers=HEADERS).raise_for_status()
        assert guest.get(private+'/video').status_code==404
        assert not app.state.studio_episode_review.has_active_links()


def test_publish_and_editor_archives_use_real_media_and_approved_cut(tmp_path):
    import threading
    binary=ffmpeg_tool('ffmpeg',required=False)
    if not binary:
        pytest.skip('FFmpeg is unavailable')
    store=Store(tmp_path)
    rendered,job=saved_export(store)
    run_process([binary,'-v','error','-y','-f','lavfi','-i','testsrc2=size=160x90:rate=25',
                 '-f','lavfi','-i','sine=frequency=420:sample_rate=48000','-t','5.5',
                 '-c:v','libx264','-threads','2','-c:a','aac',rendered],timeout=40)
    source=directory(store,'sources',SOURCE)
    source.mkdir(parents=True)
    (source/'source.media').write_bytes(rendered.read_bytes())
    microphone='e'*32
    recording=directory(store,'sources',microphone)
    recording.mkdir(parents=True)
    run_process([binary,'-v','error','-y','-i',rendered,'-map','0:a:0','-c:a','libopus','-f','webm',recording/'source.media'])
    (recording/'source.json').write_text(json.dumps({'name':'Guest microphone.webm','duration':5.5,'width':0,'height':0,
                                                    'has_audio':True}),'utf-8')
    (source/'source.json').write_text(json.dumps({'name':'Recording.mp4','duration':8,'width':160,'height':90,'frame_rate':'25/1',
        'has_audio':True,'episode_tracks':[{'source_id':microphone,'name':'Guest microphone','kind':'audio','offset_seconds':1}]}),'utf-8')
    store.data[delivery.HIGHLIGHTS]={'markers':[{'source_id':SOURCE,'recording_seconds':6,'title':'Approved moment'},
                                               {'source_id':SOURCE,'recording_seconds':4,'title':'Cut from this edition'}]}
    assert catalog(store)[0]['ranges'][1]['offset']==2.75
    for kind,identifier in (('publish','c'*32),('editor','d'*32)):
        request=delivery.Package(export_id=EDITION,title='Cześć Mymio',format=kind,clips=1)
        result=delivery.bundle(store,job,rendered,5.5,[],request,identifier,threading.Event(),lambda percent,message:None)
        package=directory(store,'episode-packages',identifier)/'episode.zip'
        with ZipFile(package) as zipped:
            assert {'Episode.mp4','Captions.srt','Show-notes.txt','Episode.json'}<=set(zipped.namelist())
            payload=json.loads(zipped.read('Episode.json'))
            assert payload['highlights']==[{'second':3.75,'title':'Approved moment'}]
            assert 'Cut from this edition' not in zipped.read('Show-notes.txt').decode()
            if kind=='publish':
                assert {'Episode.wav','Episode.mp3','Thumbnail.jpg','Portrait-01.mp4','Trailer.mp4'}<=set(zipped.namelist())
                assert zipped.read('Episode.wav')[:4]==b'RIFF'
            else:
                assert payload['editor_uses_originals'] and 'Media/01-Recording.mp4' in zipped.namelist()
                assert zipped.read('Media/02-Guest-microphone.wav')[:4]==b'RIFF'
                premiere=ElementTree.fromstring(zipped.read('Episode-premiere.xml'))
                assert [node.text for node in premiere.findall('./sequence/media/video/track/clipitem/in')]==['0','125']
                assert [node.text for node in premiere.findall('./sequence/media/audio/track[2]/clipitem/start')]==['25','69']
                final_cut=ElementTree.fromstring(zipped.read('Episode.fcpxml'))
                assert len(final_cut.findall('./library/event/project/sequence/spine/asset-clip'))==2
        assert result['title']=='Cześć Mymio'

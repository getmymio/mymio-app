import asyncio
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from mymio_heart.episode_capture import EpisodeCapture, router
from mymio_heart.episode_capture_media import assemble_episode
from mymio_heart.guest_room import GuestRoom
from mymio_heart.revoice_extension import Revoice
from mymio_heart.revoice_media import ffmpeg
from mymio_heart.storage import Store
from mymio_heart.studio_video import get_source
from mymio_heart.voice_import_source import ffmpeg_tool


HOST = {'X-Mymio-Guest-Room': '1'}
API = '/api/production/episodes'
GUEST = '/record-api'


def workspace(folder, monkeypatch):
    app = FastAPI()
    app.include_router(router)
    app.state.store = Store(folder)
    app.state.guest_room = GuestRoom(app.state)
    app.state.revoice = Revoice(app)
    capture = EpisodeCapture(app.state)
    app.state.episode_capture = capture

    async def receiver_stub():
        pass
    monkeypatch.setattr(app.state.guest_room,'ensure_capture_receiver',receiver_stub)
    host = TestClient(app,client=('127.0.0.1',54120))
    guest = TestClient(app.state.guest_room.receiver(),client=('198.51.100.13',54120))
    return capture,host,guest


def issue(host,episode,body):
    created=host.post(f'{API}/{episode}/invites',headers=HOST,json=body)
    assert created.is_success,created.text
    return {'X-Mymio-Episode-Ticket':created.json()['url'].rsplit('#',1)[1]},created.json()['invite']['id']


def test_async_pickup_is_scoped_resumable_and_requires_approval(tmp_path,monkeypatch):
    capture,host,guest=workspace(tmp_path,monkeypatch)
    assert host.post(API,json={'title':'Talk'}).status_code==403
    project=host.post(API,headers=HOST,json={'title':'Talk'}).json()['id']
    assert host.post(f'{API}/{project}/invites',headers=HOST,json={'mode':'pickup','name':'A','start':20,'end':19}).status_code==422
    signed,invite=issue(host,project,{'mode':'pickup','name':'Ada','prompt':'Say this sentence.','start':4,'end':7})
    other,_=issue(host,project,{'mode':'later','name':'Bea'})
    info=guest.get(GUEST+'/invitation',headers=signed).json()
    assert info['prompt']=='Say this sentence.' and info['start']==4 and info['end']==7 and info['ready']
    assert guest.get(GUEST+'/invitation',headers={**signed,'Sec-Fetch-Site':'cross-site'}).status_code==403
    assert guest.get('/record/').is_success
    assert guest.get('/record/episode-record.js').is_success
    assert guest.get(API).status_code==404

    take,track='a'*32,'b'*32
    body={'id':take,'tracks':[{'id':track,'kind':'audio','container':'webm'}]}
    start=guest.post(GUEST+'/takes',headers=signed,json=body)
    assert start.is_success and start.json()['tracks'][0]['offset']==0
    route=f'{GUEST}/takes/{take}/tracks/{track}'
    assert guest.put(route+'/0',headers=other,content=b'bad').status_code==404
    assert guest.put(route+'/0',headers=signed,content=b'abcd').json()=={'offset':4}
    assert guest.put(route+'/0',headers=signed,content=b'abcd').json()=={'offset':4}
    assert guest.post(GUEST+'/takes',headers=signed,json=body).json()['tracks'][0]['offset']==4
    assert guest.put(route+'/4',headers=signed,content=b'efg').json()=={'offset':7}
    finish=f'{GUEST}/takes/{take}/complete'
    assert guest.post(finish,headers=signed,json={'tracks':[{'id':track,'bytes':8}],'duration':2}).status_code==409
    completion={'tracks':[{'id':track,'bytes':7}],'duration':2}
    assert guest.post(finish,headers=signed,json=completion).json()['complete']
    assert guest.post(finish,headers=signed,json=completion).json()['complete']
    current=host.get(f'{API}/{project}',headers=HOST).json()['takes'][0]
    assert current['complete'] and not current['approved'] and current['offset']==4
    assert host.put(f'{API}/{project}/takes/{take}',headers=HOST,json={'approved':True,'position':5}).json()['takes'][0]['approved']
    assert host.get(f'{API}/{project}/takes/{take}/tracks/{track}',headers=HOST).content==b'abcdefg'
    listed=host.get(f'{API}/{project}',headers=HOST).text
    assert 'fingerprint' not in listed and signed['X-Mymio-Episode-Ticket'] not in listed
    assert host.post(f'{API}/{project}/invites/{invite}/revoke',headers=HOST).is_success
    assert guest.get(GUEST+'/invitation',headers=signed).status_code==404
    assert host.get(f'{API}/{project}/takes/{take}/tracks/{track}',headers=HOST).content==b'abcdefg'
    assert capture.records()[project]['takes'][take]['position']==5


def test_live_episode_clock_requires_explicit_start_and_allows_recovery(tmp_path,monkeypatch):
    capture,host,guest=workspace(tmp_path,monkeypatch)
    project=host.post(API,headers=HOST,json={'title':'Interview'}).json()['id']
    signed,_=issue(host,project,{'mode':'live','name':'Ada'})
    take={'id':'f'*32,'tracks':[{'id':'e'*32,'kind':'camera','container':'webm'}]}
    assert guest.post(GUEST+'/takes',headers=signed,json=take).status_code==409
    started=host.post(f'{API}/{project}/clock/start',headers=HOST).json()
    assert guest.get(GUEST+'/invitation',headers=signed).json()['ready']
    assert host.post(f'{API}/{project}/clock/stop',headers=HOST).is_success
    assert guest.post(GUEST+'/takes',headers=signed,json=take).status_code==409
    assert guest.post(GUEST+'/takes',headers=signed,json={**take,'capture_time':started['start']+.2}).is_success
    saved=capture.records()[project]['takes'][take['id']]
    assert saved['offset']==pytest.approx(.2,abs=.002)
    assert saved['accuracy_seconds']>0


def test_named_link_survives_live_room_close(tmp_path,monkeypatch):
    capture,host,_=workspace(tmp_path,monkeypatch)
    project=host.post(API,headers=HOST,json={'title':'After party'}).json()['id']
    _,invite=issue(host,project,{'mode':'later','name':'Ada'})
    async def exercise():
        await capture.room.set_address('https://studio.example.net',allow_empty=True)
        await capture.room.close(keep_receiver=capture.room.capture_links_active())
        assert capture.room.public_address=='https://studio.example.net'
    asyncio.run(exercise())
    assert host.post(f'{API}/{project}/invites/{invite}/revoke',headers=HOST).is_success
    assert not capture.room.capture_links_active()


def test_existing_guest_take_can_be_added_to_review_once(tmp_path,monkeypatch):
    capture,host,_=workspace(tmp_path,monkeypatch)
    project=host.post(API,headers=HOST,json={'title':'Interview'}).json()['id']
    recording_id=uuid4().hex
    raw=tmp_path/'source.wav'
    raw.write_bytes(b'original track')
    started=host.post(f'{API}/{project}/clock/start',headers=HOST).json()['start']
    recording={'name':'Ada','mode':'audio','at':started,'capture_started_at':started,
               'offset_uncertainty_seconds':.01}
    monkeypatch.setattr(capture.room,'recording',lambda identifier:(recording,raw))
    host.post(f'{API}/{project}/clock/stop',headers=HOST)
    route=f'{API}/{project}/guest-takes/{recording_id}'
    first=host.post(route,headers=HOST).json()['takes']
    second=host.post(route,headers=HOST).json()['takes']
    assert first==second and len(first)==1
    take=first[0]
    assert take['complete'] and not take['approved'] and take['offset']==0
    assert capture.track_path(capture.episode(project),take,take['tracks'][0])==raw
    assert raw.read_bytes()==b'original track'


def test_revoice_handoff_pairs_camera_and_same_take_microphone(tmp_path,monkeypatch):
    if not ffmpeg_tool('ffmpeg',required=False):
        pytest.skip('FFmpeg is unavailable')
    capture,host,guest=workspace(tmp_path,monkeypatch)
    project=host.post(API,headers=HOST,json={'title':'Interview'}).json()['id']
    episode=capture.episode(project)
    camera={'id':uuid4().hex,'kind':'camera','container':'mp4','delay_ms':5}
    mic={'id':uuid4().hex,'kind':'audio','container':'webm','delay_ms':20}
    take={'id':uuid4().hex,'name':'Ada','complete':True,'duration':1.0,'tracks':[camera]}
    row={**episode,'takes':{take['id']:take}}
    capture.save(row)
    location=capture.track_path(episode,take,camera)
    location.parent.mkdir(parents=True)
    ffmpeg(['-f','lavfi','-i','color=c=red:s=192x108:r=25:d=1','-c:v','libx264','-pix_fmt','yuv420p',location])
    base=f'{API}/{project}/takes/{take["id"]}/tracks/'
    camera_route=base+camera['id']+'/revoice'
    headers={**HOST,'X-Mymio-Revoice':'1'}
    assert host.post(camera_route,headers=HOST).status_code==403
    assert guest.post(camera_route,headers=headers).status_code==404
    assert 'same take' in host.post(camera_route,headers=headers).json()['detail']

    take['tracks'].append(mic)
    source=capture.track_path(episode,take,mic)
    ffmpeg(['-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=1','-c:a','libopus','-live','1',source])
    capture.save(row)
    video=host.post(camera_route,headers=headers)
    assert video.is_success,video.text
    assert video.json()['origin']=='episode_track' and video.json()['has_video']
    assert video.json()['duration']==pytest.approx(1.,abs=.15)
    assert host.post(camera_route,headers=headers).json()==video.json()
    audio=host.post(base+mic['id']+'/revoice',headers=headers)
    assert audio.is_success,audio.text
    assert not audio.json()['has_video'] and audio.json()['expected_speakers']==1
    assert source.is_file() and location.is_file()


def test_studio_prepares_independent_audio_video_on_shared_clock(tmp_path,monkeypatch):
    if not ffmpeg_tool('ffmpeg',required=False):
        pytest.skip('FFmpeg is unavailable')
    capture,host,_=workspace(tmp_path,monkeypatch)
    project=host.post(API,headers=HOST,json={'title':'Two tracks'}).json()['id']
    signed,invite=issue(host,project,{'mode':'live','name':'Ada'})
    original=capture.episode(project)
    rows=[]
    for kind,container,offset in [('camera','mp4',0.),('audio','wav',.6)]:
        take_id,track_id=uuid4().hex,uuid4().hex
        track={'id':track_id,'kind':kind,'container':container,'delay_ms':0}
        take={'id':take_id,'invite':invite,'mode':'live','name':'Ada','offset':offset,'position':None,
              'duration':1.25,'time':offset,'complete':True,'approved':True,'tracks':[track],'accuracy_seconds':.05}
        media=capture.track_path(original,take,track)
        media.parent.mkdir(parents=True)
        if kind=='audio':
            ffmpeg(['-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=1.25','-c:a','pcm_s16le',media])
        else:
            ffmpeg(['-f','lavfi','-i','color=c=red:s=192x108:r=25:d=1.25','-c:v','libx264','-pix_fmt','yuv420p',media])
        rows.append(take)
    episode={**original,'takes':{row['id']:row for row in rows}}
    source=assemble_episode(capture,episode)
    assert source['episode_id']==project
    assert source['duration']==pytest.approx(1.85,abs=.12)
    assert source['episode_duration']==pytest.approx(1.85,abs=.12)
    assert source['has_audio'] and source['width']==960
    assert [track['kind'] for track in source['episode_tracks']]==['camera','audio']
    assert source['episode_tracks'][1]['offset_seconds']==.6
    assert all(get_source(capture.store,track['source_id'])[0].is_dir() for track in source['episode_tracks'])
    raw_tracks=source['episode_tracks']
    again=assemble_episode(capture,episode)
    assert again['episode_tracks']==raw_tracks

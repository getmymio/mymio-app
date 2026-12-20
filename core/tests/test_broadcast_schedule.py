import asyncio
from datetime import timedelta
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from mymio_heart.broadcast_event_providers import create_hosted, create_twitch, create_youtube
from mymio_heart.broadcast_playlist import OBSPlaylist, managed_video
from mymio_heart.broadcast_schedule import ArmInput, BroadcastSchedule, EventInput, PresetInput, PublishInput, stamp, utcnow
from mymio_heart.voice_import_files import atomic_json


@pytest.fixture
def anyio_backend():
    return 'asyncio'


class OBS:
    status = 'connected'
    host = '127.0.0.1'
    scenes = ['Opening', 'Playlist', 'Manual']

    def __init__(self, sending=True):
        self.commands = asyncio.Lock()
        self.socket = object()
        self.sending = sending
        self.calls = []
        self.scene = 'Opening'
        self.input_reads = 0
        self.manual_switch = False

    def _connected_socket(self):
        return self.socket

    async def _request(self, socket, method, payload, _):
        assert socket is self.socket
        self.calls.append((method, payload))
        if method == 'GetSceneList':
            return {'scenes': [{'sceneName': scene} for scene in self.scenes]}
        if method == 'GetSceneCollectionList':
            return {'currentSceneCollectionName': 'Default'}
        if method == 'GetStreamStatus':
            return {'outputActive': self.sending}
        if method == 'GetCurrentProgramScene':
            return {'currentProgramSceneName': self.scene}
        if method == 'SetCurrentProgramScene':
            self.scene = payload['sceneName']
        elif method == 'CreateInput':
            self.input_reads = 0
            return {'sceneItemId': 5}
        elif method == 'GetVideoSettings':
            return {'baseWidth': 1920, 'baseHeight': 1080}
        elif method == 'GetMediaInputStatus':
            self.input_reads += 1
            if self.manual_switch:
                self.scene = 'Manual'
            return {'mediaState': 'OBS_MEDIA_STATE_PLAYING' if self.input_reads == 1 else 'OBS_MEDIA_STATE_ENDED',
                    'mediaCursor': self.input_reads}
        return {}


def state(tmp_path):
    store = SimpleNamespace(root=tmp_path, data={}, find=lambda *_: None)
    return SimpleNamespace(store=store, obs=OBS())


def recording(current):
    identifier = 'a'*32
    folder = current.store.root / 'studio-video' / 'sources' / identifier
    folder.mkdir(parents=True)
    (folder / 'source.media').write_bytes(b'owned MP4 test')
    atomic_json(folder / 'source.json', {'width': 1920, 'height': 1080, 'duration': 1, 'name': 'Show.mp4'})
    return {'id': identifier, 'kind': 'recording'}


def schedule_input(**fields):
    return EventInput.model_validate({'title': 'Thursday show', 'scheduled_at': stamp(utcnow()+timedelta(hours=1)), **fields})


@pytest.mark.anyio
async def test_local_show_preset_revisions_and_missed_job_recovery(tmp_path):
    current = state(tmp_path)
    clip = recording(current)
    schedule = BroadcastSchedule(current)
    preset = await schedule.save_preset(PresetInput.model_validate({'name':'Weekly','title':'Thursday show','clips':[clip]}))
    assert (await schedule.save_preset(PresetInput.model_validate({'name':'weekly','title':'New title'})))['id'] == preset['id']
    row = await schedule.save(schedule_input(clips=[clip]))
    assert row['status'] == 'planned' and not current.obs.calls
    with pytest.raises(HTTPException, match='This show changed'):
        await schedule.save(schedule_input(revision=5),row['id'])
    arm = ArmInput(scene='Playlist',expected_program='Opening',confirm=True)
    armed = await schedule.arm(row['id'],arm)
    assert armed['status'] == 'armed'
    async with schedule.lock:
        await schedule.update(armed,scheduled_at=stamp(utcnow()-timedelta(minutes=3)))
    rebooted = BroadcastSchedule(current)
    await rebooted.tick()
    result = rebooted.lookup(row['id'])
    assert result['status'] == 'missed' and result['armed'] is None
    assert all(action not in {'StartStream','CreateInput'} for action,_ in current.obs.calls)
    assert BroadcastSchedule(current).lookup(row['id']) == result


@pytest.mark.anyio
@pytest.mark.parametrize('active,manual', [(True,False),(True,True),(False,False)])
async def test_playlist_uses_only_owned_input_and_leaves_stream_controls_with_obs(tmp_path, active, manual):
    current=state(tmp_path)
    current.obs.sending=active
    current.obs.manual_switch=manual
    clip=recording(current)
    reports=[]

    async def progress(item,total):
        reports.append((item,total))

    row={'id':'b'*32,'clips':[clip,clip], 'armed':{'scene':'Playlist','expected_program':'Opening','collection':'Default'}}
    player=OBSPlaylist(current,row,progress)
    if active and not manual:
        await player.play()
        assert reports == [(1,2),(2,2)]
        assert current.obs.scene == 'Opening'
        assert [item['inputName'] for action,item in current.obs.calls if action=='RemoveInput'] == [
            'Mymio Playlist bbbbbbbbbbbb 1', 'Mymio Playlist bbbbbbbbbbbb 2']
    else:
        with pytest.raises(HTTPException,match='program changed' if manual else 'Start the stream'):
            await player.play()
        assert current.obs.scene == ('Manual' if manual else 'Opening')
        assert sum(action=='CreateInput' for action,_ in current.obs.calls) == int(manual)
    assert not any(action in {'StartStream','StopStream','SetStreamServiceSettings'} for action,_ in current.obs.calls)
    for action, payload in current.obs.calls:
        if action == 'CreateInput':
            assert payload['inputSettings']['local_file'] == str(managed_video(current.store,clip)['path'])


@pytest.mark.anyio
async def test_youtube_publication_sets_time_and_preserves_manual_stream_start():
    calls=[]
    session=SimpleNamespace(write=True,owner='my-channel')

    async def provider(auth, method, resource, params, body):
        calls.append((auth, method, resource, params, body))
        return {'id':'bYLwCtKiB7Q','snippet':{'channelId':'my-channel'}}

    control=SimpleNamespace(_current=lambda:session,_requests=asyncio.Lock(),_api=provider)
    current=SimpleNamespace(launchpad=SimpleNamespace(youtube=control))
    row={'title':'Episode', 'description':'Description', 'scheduled_at':'2027-01-21T15:00:00Z','ends_at':'2027-01-21T16:00:00Z'}
    result=await create_youtube(current,row,PublishInput(provider='youtube',confirm=True))
    assert result['url']=='https://www.youtube.com/watch?v=bYLwCtKiB7Q'
    assert calls[0][1:4]==('POST','liveBroadcasts',{'part':'snippet,status,contentDetails'})
    assert calls[0][4]['contentDetails']=={'enableAutoStart':False,'enableAutoStop':False}
    assert calls[0][4]['status']['privacyStatus']=='private'


@pytest.mark.anyio
async def test_youtube_links_a_current_broadcast_without_creating_a_duplicate():
    calls=[]
    session=SimpleNamespace(write=True,owner='my-channel')

    async def provider(auth, method, resource, params):
        calls.append((auth,method,resource,params))
        return {'items':[{'id':'bYLwCtKiB7Q','snippet':{'channelId':session.owner,'title':'Existing show'},
                          'status':{'lifeCycleStatus':'ready'}}]}

    control=SimpleNamespace(_current=lambda:session,_requests=asyncio.Lock(),_api=provider)
    state=SimpleNamespace(launchpad=SimpleNamespace(youtube=control))
    selection=PublishInput(provider='youtube',confirm=True,existing_youtube='https://youtu.be/bYLwCtKiB7Q')
    result=await create_youtube(state,{},selection)
    assert result['status']=='linked' and result['title']=='Existing show'
    assert calls==[(session,'GET','liveBroadcasts',{'id':'bYLwCtKiB7Q','part':'snippet,status'})]


@pytest.mark.anyio
async def test_twitch_schedule_uses_the_connected_broadcaster_and_an_iana_zone():
    calls=[]
    session=SimpleNamespace(token='fixture',client_id='fixture-app',user_id='42',login='streamer',scopes={'channel:manage:schedule'})

    async def provider(method, host, path, headers, query, body):
        calls.append((method,host,path,headers,query,body))
        return 200,{'data':{'segments':[{'id':'new-twitch-show'}]}}

    control=SimpleNamespace(_current=lambda:session,_requests=asyncio.Lock(),_request=provider)
    current=SimpleNamespace(launchpad=SimpleNamespace(twitch=control))
    result=await create_twitch(current,{'scheduled_at':'2027-01-21T15:00:00Z','title':'Fixture show','timezone':'Europe/London','minutes':60})
    assert result['url']=='https://www.twitch.tv/streamer/schedule'
    assert calls[0][:3]==('POST','api.twitch.tv','/helix/schedule/segment')
    assert calls[0][4]=={'broadcaster_id':'42'}
    assert calls[0][5]['timezone']=='Europe/London' and calls[0][5]['is_recurring'] is False


@pytest.mark.anyio
async def test_hosted_restream_keeps_confirmed_destinations_if_next_attachment_fails(monkeypatch):
    from mymio_heart import broadcast_event_providers as provider

    token='fixture token'
    video_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    event_id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    destination='cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    calls=[]
    async def relay(method, path, supplied, body=None):
        assert supplied==token
        calls.append((method,path,body))
        if path=='storage/files':
            return {'files':[{'id':video_id,'status':'Ready'}]}
        if path=='channels':
            return [{'id':11,'platformId':5},{'id':12,'platformId':29},{'id':13,'platformId':99}]
        if path=='events/new':
            return {'id':event_id}
        if body['channelId']==12:
            raise HTTPException(502,'Fixture timeout')
        return {'id':destination}

    saved=[]
    async def acknowledge(record):
        saved.append(record)
    monkeypatch.setattr(provider,'restream',relay)
    current=SimpleNamespace(broadcast_outputs=SimpleNamespace(access_token=lambda:token))
    spec=PublishInput(provider='restream',restream_file=video_id,destinations=[11,12],confirm=True)
    result=await create_hosted(current,{'scheduled_at':'2027-01-20T21:00:00Z','title':'Recorded show','description':''},spec,acknowledge)
    assert result['id']==event_id and result['status']=='partial' and result['destinations']==[11]
    assert saved[0]['destinations']==[] and saved[1]['destinations']==[11]
    assert calls[2][2]['streamType']=='file' and calls[2][2]['fileId']==video_id
    assert calls[3][2]['privacyStatus']=='private' and calls[3][2]['createEventPost'] is False


def test_live_route_is_desktop_only_and_writes_require_operator_header(tmp_path):
    from mymio_heart.app import create_app

    base='/api/broadcast-schedule'
    app=create_app(tmp_path/'data')
    with TestClient(app,base_url='http://127.0.0.1:8765',client=('127.0.0.1',53400)) as client:
        payload = {'title':'Desktop show','scheduled_at':stamp(utcnow()+timedelta(hours=2)),'timezone':'Europe/London'}
        assert client.post(base+'/events',json=payload).status_code==403
        saved=client.post(base+'/events',json=payload,headers={'X-Mymio-Broadcast-Schedule':'1'})
        assert saved.status_code==201,saved.text
        assert client.get(base).json()['events'][0]['id']==saved.json()['id']
        remote=TestClient(app,base_url='http://127.0.0.1:8765',client=('192.0.2.50',53402))
        assert remote.get(base).status_code==403

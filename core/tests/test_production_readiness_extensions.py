import asyncio
import json
from types import SimpleNamespace
import time

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from mymio_heart import production_meld, production_readiness, production_snapshots, production_source_record
from mymio_heart.storage import Store


HEADERS = {'X-Mymio-Production-Tools':'1'}
REVIEW = '/api/production/readiness'
SNAPSHOTS = '/api/production/snapshots'
SOURCES = '/api/production/source-records'


class OBS:
    status = 'connected'
    scene = 'Interview'
    host = '127.0.0.1'

    def __init__(self):
        self.socket = object()
        self.commands = asyncio.Lock()
        self.calls = []
        self.stream = False
        self.record = False
        self.filters = []
        self.vendor_failure = False
        self.visible = True
        self.muted = False
        self.volume = .85

    def _connected_socket(self):
        return self.socket

    async def _request(self,socket,kind,data,error):
        assert socket is self.socket
        self.calls.append((kind,data))
        if kind=='GetCurrentProgramScene':
            return {'currentProgramSceneName':self.scene}
        if kind=='GetStats':
            return {'cpuUsage':8.3,'activeFps':30,'renderSkippedFrames':4,'outputSkippedFrames':0}
        if kind=='GetStreamStatus':
            return {'outputActive':self.stream,'outputReconnecting':False}
        if kind=='GetRecordStatus':
            return {'outputActive':self.record}
        if kind in ('StartStream','StopStream'):
            self.stream = kind=='StartStream'
            return {}
        if kind=='GetSceneCollectionList':
            return {'currentSceneCollectionName':'Main collection'}
        if kind=='GetProfileList':
            return {'currentProfileName':'Show'}
        if kind=='GetInputList':
            return {'inputs':[{'inputUuid':'cam-d1','inputName':'Cam','unversionedInputKind':'dshow_input'}]}
        if kind=='GetSceneList':
            return {'scenes':[{'sceneUuid':'scene-d1','sceneName':'Interview'}]}
        if kind=='GetSceneItemList':
            assert data['sceneName']=='Interview'
            return {'sceneItems':[{'sceneItemId':1,'sceneItemEnabled':self.visible,'sourceUuid':'cam-d1','sourceName':'Cam'}]}
        if kind=='GetInputMute':
            return {'inputMuted':self.muted}
        if kind=='GetInputVolume':
            return {'inputVolumeMul':self.volume}
        if kind=='SetSceneItemEnabled':
            self.visible=data['sceneItemEnabled']
            return {}
        if kind=='SetInputMute':
            self.muted=data['inputMuted']
            return {}
        if kind=='SetInputVolume':
            self.volume=data['inputVolumeMul']
            return {}
        if kind=='GetSourceFilterDefaultSettings':
            assert data['filterKind']=='source_record_filter'
            return {}
        if kind=='GetSourceFilterList':
            return {'filters':[row for row in self.filters if row['sourceName']==data['sourceName']]}
        if kind=='CreateSourceFilter':
            self.filters.append({**data,'filterEnabled':True})
            return {}
        if kind=='SetSourceFilterSettings':
            row = next(row for row in self.filters if row['sourceName']==data['sourceName'] and row['filterName']==data['filterName'])
            row['filterSettings'].update(data['filterSettings'])
            return {}
        if kind=='CallVendorRequest':
            assert data['vendorName']=='source-record'
            entry = data['requestData']
            row = next(row for row in self.filters if row['sourceName']==entry['source'] and row['filterName']==entry['filter'])
            if self.vendor_failure:
                raise HTTPException(504, 'OBS did not answer.')
            row['filterSettings']['record_mode'] = 1 if data['requestType']=='record_start' else 0
            return {'responseData':{'success':True}}
        if kind=='RemoveSourceFilter':
            self.filters = [row for row in self.filters if row['filterName']!=data['filterName']]
            return {}
        raise AssertionError(kind)


def workspace(tmp_path,host='127.0.0.1'):
    app = FastAPI()
    app.include_router(production_readiness.router)
    app.include_router(production_snapshots.router)
    app.include_router(production_source_record.router)
    state = app.state
    state.store=Store(tmp_path)
    state.obs=OBS()
    state.tasks=set()
    state.source_records=production_source_record.SourceRecords(state)

    async def destinations():
        return {'main':{'status':'sending' if state.obs.stream else 'offline'},'destinations':[]}

    state.broadcast_outputs=SimpleNamespace(snapshot=destinations)
    return TestClient(app,client=(host,59002))


def test_preflight_is_read_only_until_confirmed_with_current_scene(tmp_path):
    with workspace(tmp_path) as client:
        obs=client.app.state.obs
        result=client.get(REVIEW).raise_for_status().json()
        assert result['scene']=='Interview' and result['render_lag']==4
        assert all(not name.startswith(('Start','Stop')) for name,_ in obs.calls)
        assert client.post(REVIEW+'/output',json={'program':'Interview','active':True}).status_code==403
        assert client.post(REVIEW+'/output',headers=HEADERS,json={'program':'Old scene','active':True}).status_code==409
        assert client.post(REVIEW+'/output',headers=HEADERS,json={'program':'Interview','active':True}).raise_for_status().json()['broadcast']['main']['status']=='sending'


def test_youtube_owner_and_schedule_validated_before_update():
    session=SimpleNamespace(owner='channel-1',write=True,video_id='video-1',title='Original')
    writes=[]

    async def api(auth,method,path,query,body=None):
        assert auth is session and path=='liveBroadcasts'
        if method=='PUT':
            writes.append(body)
            return {'id':'video-1'}
        owner='channel-1' if query['id']=='video-1' else 'different-owner'
        return {'items':[{'id':query['id'],'status':{'lifeCycleStatus':'ready'},'snippet':{
            'channelId':owner,'scheduledStartTime':'2027-01-01T16:00:00Z','description':'Keep this text','categoryId':'20'}}]}

    service=SimpleNamespace(youtube=SimpleNamespace(_current=lambda:session,_api=api,_requests=asyncio.Lock()))

    async def scenario():
        value = production_readiness.ChannelChange(platform='youtube', target='video-1',title='Updated')
        await production_readiness.change_channel(service,value)
        assert writes == [{'id':'video-1','snippet':{'title':'Updated','scheduledStartTime':'2027-01-01T16:00:00Z',
                                                     'description':'Keep this text','categoryId':'20'}}]
        try:
            await production_readiness.change_channel(service,value.model_copy(update={'target':'another-video'}))
        except HTTPException as error:
            assert error.status_code==409
        else:
            raise AssertionError('Unexpected permission to update a different channel')
    asyncio.run(scenario())


def test_snapshots_compare_staleness_and_restore_off_air(tmp_path):
    with workspace(tmp_path) as client:
        obs=client.app.state.obs
        saved=client.post(SNAPSHOTS,headers=HEADERS,json={'name':'Before the intro'}).raise_for_status().json()
        obs.visible,obs.volume=False,.4
        path=SNAPSHOTS+'/'+saved['id']
        comparison=client.get(path+'/compare').raise_for_status().json()
        assert len(comparison['changes'])==2 and comparison['can_restore']
        body={'compare_token':comparison['compare_token']}
        obs.stream=True
        assert client.post(path+'/restore',headers=HEADERS,json=body).status_code==409
        obs.stream=False
        client.app.state.obs_audio_mixer=SimpleNamespace(privacy_active=True)
        assert client.get(path+'/compare').raise_for_status().json()['can_restore'] is False
        assert client.post(path+'/restore',headers=HEADERS,json=body).status_code==409
        client.app.state.obs_audio_mixer.privacy_active=False
        obs.muted=True
        assert client.post(path+'/restore',headers=HEADERS,json=body).status_code==409
        latest=client.get(path+'/compare').raise_for_status().json()
        assert client.post(path+'/restore',headers=HEADERS,json={'compare_token':latest['compare_token']}).status_code==200
        assert (obs.visible,obs.volume,obs.muted)==(True,.85,False)


def test_source_record_arms_offline_and_imports_only_matching_files(tmp_path,monkeypatch):
    with workspace(tmp_path) as client:
        state=client.app.state
        service=state.source_records
        selected={'collection':'Main collection','sources':['cam-d1']}
        state.obs.record=True
        assert client.put(SOURCES,headers=HEADERS,json=selected).status_code==409
        state.obs.record=False
        assert client.put(SOURCES,headers=HEADERS,json=selected).raise_for_status().json()['armed']==['cam-d1']
        settings=state.obs.filters[0]['filterSettings']
        assert settings['record_mode']==3 and settings['stream_mode']==0
        entry=service.managed()['Main collection']['cam-d1']
        path=service.root/entry['folder']/'Mymio-fixture.mkv'
        path.write_bytes(b'fixture')
        result={'id':'show-1','start':time.time()-20,'end':time.time()-5,'program':None,'takes':[entry],'imports':{}}
        state.store.data[production_source_record.SHOWS]=[result]
        copies=[]
        monkeypatch.setattr(production_source_record,'import_obs_media',lambda store,folder,filename,recording_identity:{
            'id':copies.append(filename) or 't' * 32,'duration':5})
        monkeypatch.setattr(production_source_record,'get_source',lambda store,identifier:({},{}))
        first=client.post(SOURCES+'/show-1/import',headers=HEADERS).raise_for_status().json()
        assert first['warnings']==[] and len(first['imports'])==1
        assert client.post(SOURCES+'/show-1/import',headers=HEADERS).status_code==200 and len(copies)==1
        assert client.get(SOURCES+'/show-1/alignment').raise_for_status().json()['offsets_are_estimates']
        assert client.put(SOURCES,headers=HEADERS,json={**selected,'sources':[]}).status_code==200
        assert not state.obs.filters and path.is_file()


def test_source_record_scene_profile_and_independent_recovery(tmp_path):
    with workspace(tmp_path) as client:
        obs=client.app.state.obs
        scope={'collection':'Main collection'}
        selection={**scope,'sources':['scene:scene-d1'],'track':2,'mode':'manual'}
        available=client.get(SOURCES+'?discover=true').raise_for_status().json()
        assert {'id':'scene:scene-d1','name':'Interview','kind':'scene'} in available['choices']
        saved={**selection,'name':'Guest close-up'}
        assert client.put(SOURCES+'/profiles',json=saved).status_code==403
        assert client.put(SOURCES+'/profiles',headers=HEADERS,json=saved).raise_for_status().json()[0]['track']==2
        armed=client.put(SOURCES,headers=HEADERS,json=selection).raise_for_status().json()
        assert armed['mode']=='manual' and armed['profiles'][0]['name']=='Guest close-up'
        settings=obs.filters[0]['filterSettings']
        assert settings['record_mode']==0 and settings['different_audio'] and settings['audio_track']==2
        obs.stream=True
        obs.vendor_failure=True
        assert client.post(SOURCES+'/independent/start',headers=HEADERS,json=scope).status_code==409
        assert client.get(SOURCES).raise_for_status().json()['manual']['phase']=='unconfirmed'
        assert client.post(SOURCES+'/independent/start',headers=HEADERS,json=scope).status_code==409
        obs.vendor_failure=False
        client.post(SOURCES+'/independent/stop',headers=HEADERS,json=scope).raise_for_status()
        started=client.post(SOURCES+'/independent/start',headers=HEADERS,json=scope).raise_for_status().json()
        assert started['manual']['phase']=='requested' and settings['record_mode']==1
        assert obs.stream and not obs.record
        finished=client.post(SOURCES+'/independent/stop',headers=HEADERS,json=scope).raise_for_status().json()
        assert finished['manual'] is None and settings['record_mode']==0
        assert finished['shows'][-1]['takes'][0]['name']=='Interview' and finished['shows'][-1]['independent']
        assert not {'StartRecord','StopRecord','StartStream','StopStream'} & {method for method,_ in obs.calls}
        assert client.request('DELETE',SOURCES+'/profiles',headers=HEADERS,json=saved).raise_for_status().json()==[]


def test_meld_webchannel_projects_only_safe_fields_and_takes_explicit_stage():
    program='a' * 32
    preview='b' * 32
    layer='c' * 32

    class Socket:
        def __init__(self):
            self.sent=[]

        async def send(self,value):
            self.sent.append(json.loads(value))

        async def recv(self):
            if self.sent[-1]['id']==2:
                return '{"type":10,"id":2,"data":null}'
            return json.dumps({'type':10,'id':1,'data':{'meld':{
                'methods':[['showScene',12],['showStagedScene',30],['setProperty',44]],
                'properties':[[0,'session',[],{'items':{
                    program:{'type':'scene','name':'Game','current':True},
                    preview:{'type':'scene','name':'Talk','staged':True},
                    layer:{'type':'layer','name':'Private feed','parent':program,'url':'https://private.example/secret'},
                }}]],
            }}})

    async def scenario():
        socket=Socket()
        channel=production_meld.Channel(socket)
        await channel.start()
        assert 'setProperty' not in channel.snapshot()['controls']
        assert 'private.example' not in json.dumps(channel.snapshot())
        await production_meld.command(channel,production_meld.MeldCommand(action='take',program=program,target=preview))
        assert socket.sent[-1]=={'type':6,'object':'meld','method':12,'args':[preview],'id':2}
    asyncio.run(scenario())

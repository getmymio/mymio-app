import asyncio
import copy
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from mymio_heart.obs import OBSRequestRejected
from mymio_heart.production_sources import router


BASE = '/api/production/sources'
HEADERS = {'X-Mymio-Production-Tools':'1'}


class SourceObs:
    status = 'connected'

    def __init__(self):
        self.commands = asyncio.Lock()
        self.socket = object()
        self.calls = []
        self.stream = False
        self.record = False
        self.camera = False
        self.other_outputs = []
        self.filter_enabled = True
        self.reject_replacement = False
        self.scene_items = {'Program':[], 'Prep':[{'sceneItemId':5,'sceneItemIndex':0,'sourceName':'Camera',
            'inputKind':'dshow_input','sceneItemEnabled':True,'sceneItemLocked':False,'sceneItemTransform':{
                'sourceWidth':1920,'sourceHeight':1080,'width':960,'height':540,'rotation':0,'alignment':5,
                'positionX':12,'positionY':32,'cropTop':12,'scaleX':.5,'scaleY':.5}}]}
        self.inputs = [{'inputName':'Camera','inputKind':'dshow_input'}, {'inputName':'Backup','inputKind':'dshow_input'}]

    def _connected_socket(self):
        return self.socket

    async def _request(self, socket, method, payload, error):
        assert socket is self.socket
        self.calls.append((method,copy.deepcopy(payload)))
        if method == 'GetSceneCollectionList':
            return {'currentSceneCollectionName':'Main show'}
        if method == 'GetSceneList':
            return {'currentProgramSceneName':'Program','currentPreviewSceneName':'Prep',
                    'scenes':[{'sceneName':name} for name in self.scene_items]}
        if method == 'GetSceneItemList':
            return {'sceneItems':copy.deepcopy(self.scene_items[payload['sceneName']])}
        if method == 'GetVideoSettings':
            return {'baseWidth':1920,'baseHeight':1080}
        if method == 'GetInputList':
            return {'inputs':copy.deepcopy(self.inputs)}
        if method == 'GetInputKindList':
            return {'inputKinds':['dshow_input','browser_source','spout_capture']}
        if method == 'GetVersion':
            return {'availableRequests':['GetVirtualCamStatus','StartVirtualCam','StopVirtualCam']}
        if method == 'GetStats':
            return {'activeFps':59.9,'cpuUsage':11.5,'renderSkippedFrames':4,'outputSkippedFrames':7,'averageFrameRenderTime':1.5}
        if method == 'GetStreamStatus':
            return {'outputActive':self.stream}
        if method == 'GetRecordStatus':
            return {'outputActive':self.record}
        if method == 'GetVirtualCamStatus':
            return {'outputActive':self.camera}
        if method == 'GetOutputList':
            return {'outputs':self.other_outputs}
        if method == 'GetSourceScreenshot':
            return {'imageData':'data:image/jpeg;base64,/9j/2Q=='}
        if method == 'GetSourceActive':
            return {'videoActive':False,'videoShowing':True}
        if method == 'GetSourceFilterList':
            return {'filters':[{'filterName':'Noise Gate','filterEnabled':self.filter_enabled,'filterSettings':{'private':'value'}}]}
        if method == 'CreateScene':
            self.scene_items[payload['sceneName']] = []
            return {}
        if method == 'SetSourceFilterEnabled':
            self.filter_enabled = payload['filterEnabled']
            return {}
        if method in {'StartVirtualCam','StopVirtualCam'}:
            self.camera = method == 'StartVirtualCam'
            return {}
        if method == 'OpenInputPropertiesDialog':
            return {}
        items = self.scene_items[payload['sceneName']]
        if method in {'CreateInput','CreateSceneItem'}:
            name = payload.get('inputName') or payload['sourceName']
            if method == 'CreateInput':
                self.inputs.append({'inputName':name,'inputKind':payload['inputKind']})
            item = {'sceneItemId':max((row['sceneItemId'] for row in items),default=0)+1,'sceneItemIndex':len(items),
                    'sourceName':name,'sceneItemEnabled':payload['sceneItemEnabled']}
            items.append(item)
            return {'sceneItemId':item['sceneItemId']}
        item = next(row for row in items if row['sceneItemId']==payload.get('sceneItemId'))
        if method == 'SetSceneItemTransform':
            item.setdefault('sceneItemTransform',{}).update(payload['sceneItemTransform'])
        elif method == 'SetSceneItemIndex':
            item['sceneItemIndex'] = payload['sceneItemIndex']
        elif method == 'SetSceneItemEnabled':
            if self.reject_replacement and item['sceneItemId']!=5:
                raise OBSRequestRejected(409,error)
            item['sceneItemEnabled'] = payload['sceneItemEnabled']
        elif method == 'RemoveSceneItem':
            items.remove(item)
        else:
            raise AssertionError(method)
        return {}


@pytest.fixture
def setup():
    app = FastAPI()
    app.include_router(router)
    obs = app.state.obs = SourceObs()
    with TestClient(app,client=('127.0.0.1',5400)) as client:
        yield SimpleNamespace(client=client,obs=obs,app=app)


def snapshot(setup):
    return setup.client.get(BASE).raise_for_status().json()


def change(setup, path, target=True, **data):
    if target:
        current = snapshot(setup)
        data = {'scene':current['scene'],'revision':current['revision'],**data}
    return setup.client.post(BASE+path,json=data,headers=HEADERS)


def test_read_and_preview_do_not_touch_obs_output(setup):
    data = snapshot(setup)
    assert data['preview']=='Prep' and data['program']=='Program' and data['spout'] is True
    assert data['items'][0]['geometry']['crop_top']==12 and data['items'][0]['geometry']['x']==12
    assert data['performance']=={'fps':59.9,'cpu':11.5,'render_ms':1.5,'skipped_frames':7,'missed_frames':4}
    assert data['virtual_camera']=={'active':False,'controls':True,'supported':True}
    inspection = setup.client.get(BASE+'/check?scene=Prep&item=5').raise_for_status().json()
    assert inspection['active'] is False and inspection['showing'] is True
    assert inspection['filters']==[{'name':'Noise Gate','enabled':True}]
    frame = setup.client.get(BASE+'/preview?scene=Prep').raise_for_status()
    assert frame.headers['content-type']=='image/jpeg' and frame.headers['cache-control']=='no-store'
    assert all(method.startswith('Get') for method,_ in setup.obs.calls)


def test_layout_checks_revision_crop_and_other_active_video_outputs(setup):
    before = snapshot(setup)
    layout = {'item':5,'x':0,'y':44,'width':800,'height':555,'crop_top':20}
    assert change(setup,'/layout',**{**layout,'crop_right':1920}).status_code==422
    setup.obs.record=True
    assert change(setup,'/layout',**layout).status_code==409
    setup.obs.record=False
    setup.obs.other_outputs=[{'outputActive':True,'outputKind':'ffmpeg_muxer','outputFlags':{'OBS_OUTPUT_ENCODED':True}}]
    assert snapshot(setup)['other_output'] is True
    assert change(setup,'/layout',**layout).status_code==409
    setup.obs.other_outputs[0]['outputKind']='replay_buffer'
    result = change(setup,'/layout',**layout).raise_for_status().json()
    assert result['items'][0]['geometry']['crop_top']==20
    assert change(setup,'/layout',revision=before['revision'],**layout).status_code==409
    assert sum(method=='SetSceneItemTransform' for method,_ in setup.obs.calls)==1


def test_add_browser_source_hidden_and_reject_nonlocal_admin(setup):
    kwargs = {'source':'Alerts','kind':'browser_source','mode':'new'}
    assert change(setup,'/source',url='file:///private',**kwargs).status_code==422
    assert change(setup,'/source',url='http://localhost:8765/live/overlay/',**kwargs).status_code==200
    saved = next(payload for method,payload in setup.obs.calls if method=='CreateInput')
    assert saved['sceneItemEnabled'] is False and saved['sceneName']=='Prep'
    assert saved['inputSettings']['url']=='http://localhost:8765/live/overlay/'
    assert change(setup,'/scene',target=False,name='Rehearsal',collection='Main show').status_code==200
    assert 'Rehearsal' in setup.obs.scene_items and all(not method.startswith('SetCurrent') for method,_ in setup.obs.calls)
    assert setup.client.post(BASE+'/scene',json={'name':'Unsafe','collection':'Main show'}).status_code==403
    with TestClient(setup.app,client=('192.168.1.75',5400)) as remote:
        assert remote.get(BASE).status_code==403
        assert remote.get(BASE+'/preview?scene=Prep').status_code==403


def test_live_visibility_filter_confirmation_and_native_properties(setup):
    setup.obs.stream=True
    assert change(setup,'/visibility',item=5,enabled=False).status_code==409
    assert change(setup,'/visibility',item=5,enabled=False,confirm_program=True).status_code==200
    assert change(setup,'/properties',item=5).raise_for_status().json()=={'opened':True}
    assert ('OpenInputPropertiesDialog',{'inputName':'Camera'}) in setup.obs.calls
    args = {'item':5,'enabled':False,'name':'Noise Gate','confirm_program':True,'confirm_shared':True}
    assert change(setup,'/filter',expected=False,**args).status_code==409
    assert change(setup,'/filter',expected=True,**args).raise_for_status().json()=={'enabled':False}
    assert ('SetSourceFilterEnabled',{'sourceName':'Camera','filterName':'Noise Gate','filterEnabled':False}) in setup.obs.calls


def test_replacement_retains_old_item_and_recovers_if_show_fails(setup):
    setup.obs.reject_replacement=True
    assert change(setup,'/source',mode='existing',source='Backup',replace_item=5).status_code==409
    assert [(item['sourceName'],item['sceneItemEnabled']) for item in setup.obs.scene_items['Prep']]==[('Camera',True)]
    setup.obs.reject_replacement=False
    updated = change(setup,'/source',mode='existing',source='Backup',replace_item=5).raise_for_status().json()
    assert [(item['name'],item['enabled']) for item in updated['items']]==[('Camera',False),('Backup',True)]
    assert any(method=='SetSceneItemIndex' and payload['sceneItemIndex']==0 for method,payload in setup.obs.calls)


def test_virtual_camera_has_compare_and_set_and_reports_confirmed_state(setup):
    assert change(setup,'/virtual-camera',target=False,expected=True,active=False,confirm=True).status_code==409
    assert not any(method in {'StartVirtualCam','StopVirtualCam'} for method,_ in setup.obs.calls)
    assert change(setup,'/virtual-camera',target=False,expected=False,active=True,confirm=True).raise_for_status().json()=={'active':True}
    assert snapshot(setup)['virtual_camera']['active'] is True
    assert change(setup,'/virtual-camera',target=False,expected=True,active=False,confirm=True).raise_for_status().json()=={'active':False}

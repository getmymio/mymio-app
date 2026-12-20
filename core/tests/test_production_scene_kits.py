import asyncio
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from mymio_heart.obs import OBSRequestRejected
from mymio_heart.production_scene_kits import router
from mymio_heart.storage import Store


BASE='/api/production/scene-kits'
HEAD={'x-mymio-production-tools':'1'}
DRAFT={'title':'Tournament','theme':'broadcast','camera':'Webcam','content':'Game','portrait_canvas':'portrait-id'}


class KitObs:
    status='connected'

    def __init__(self):
        self.commands=asyncio.Lock()
        self.socket=object()
        self.calls=[]
        self.collection='Show'
        self.program='Live Now'
        self.visible=set()
        self.inputs=[{'inputName':'Webcam','inputUuid':'cam','inputKind':'dshow_input'},
                     {'inputName':'Game','inputUuid':'game','inputKind':'game_capture'},
                     {'inputName':'Existing overlay','inputUuid':'alerts','inputKind':'browser_source'}]
        self.scenes={'main':{'name':'Live Now','canvas':None,'items':[]}}
        self.fail=None

    def _connected_socket(self):
        return self.socket

    async def _request(self,socket,command,data,error):
        assert socket is self.socket
        self.calls.append((command,data))
        if self.fail==command:
            raise HTTPException(409,error)
        if command=='GetSceneCollectionList':
            return {'currentSceneCollectionName':self.collection}
        if command=='GetInputList':
            return {'inputs':self.inputs}
        if command=='GetInputSettings':
            return {'inputSettings':{'url':'http://127.0.0.1:8765/live/overlay/'}}
        if command=='GetVideoSettings':
            return {'baseWidth':1920,'baseHeight':1080}
        if command=='GetCanvasList':
            return {'canvases':[{'canvasName':'Portrait','canvasUuid':'portrait-id','canvasFlags':{},
                'canvasVideoSettings':{'baseWidth':1080,'baseHeight':1920}}]}
        if command=='GetSceneList':
            return {'currentProgramSceneName':self.program,
                    'scenes':[{'sceneName':row['name']} for row in self.scenes.values() if row['canvas']==data.get('canvasUuid')]}
        if command=='CallVendorRequest':
            return {'responseData':{'success':True,'scene':'Portrait Live'}}
        if command=='CreateScene':
            identifier='stage-'+str(len(self.scenes))
            self.scenes[identifier]={'name':data['sceneName'],'canvas':data.get('canvasUuid'),'items':[]}
            return {'sceneUuid':identifier}
        if command=='GetSourceActive':
            return {'videoActive':data.get('sourceUuid') in self.visible,'videoShowing':False}
        scene_id=data.get('sceneUuid') or next((key for key,row in self.scenes.items() if row['name']==data.get('sceneName')),None)
        if command=='RemoveScene':
            del self.scenes[scene_id]
        elif command=='SetSceneItemTransform':
            self.scenes[scene_id]['items'][data['sceneItemId']-1]['sceneItemTransform']=data['sceneItemTransform']
        elif command=='CreateInput' or command=='CreateSceneItem':
            items=self.scenes[scene_id]['items']
            source=next((row['inputName'] for row in self.inputs if row['inputUuid']==data.get('sourceUuid')),None)
            items.append({'sceneItemId':len(items)+1,'sourceName':source or data.get('inputName')})
            return {'sceneItemId':len(items)}
        elif command=='GetSceneItemList':
            return {'sceneItems':self.scenes[scene_id]['items']}
        elif command=='GetSourceScreenshot':
            return {'imageData':'data:image/jpeg;base64,/9j/2Q=='}
        else:
            raise AssertionError(command)
        return {}


@pytest.fixture
def setup(tmp_path):
    app=FastAPI()
    app.include_router(router)
    obs=app.state.obs=KitObs()
    app.state.store=Store(tmp_path)
    with TestClient(app,client=('127.0.0.1',5400)) as client:
        yield SimpleNamespace(client=client,obs=obs,store=app.state.store)


def test_scene_kit_stages_paired_drafts_without_taking_program_and_safely_undoes(setup):
    client,obs=setup.client,setup.obs
    assert client.get(BASE).raise_for_status().json()['portraits'][0]['name']=='Portrait'
    assert client.post(BASE+'/preview',json=DRAFT).status_code==403
    preview=client.post(BASE+'/preview',headers=HEAD,json=DRAFT).raise_for_status().json()
    assert len(preview['scenes'])==8 and list(obs.scenes)==['main']
    staged=client.post(BASE+'/stage',headers=HEAD,json={**DRAFT,'preview_id':preview['preview_id']}).raise_for_status().json()
    assert obs.program=='Live Now'
    assert len(staged['scenes'])==8 and len(staged['pairs'])==4
    assert len(setup.store.data['production_portrait']['pairs'])==4
    assert sum(row['canvas']=='portrait-id' for row in obs.scenes.values())==4
    assert not any(method.startswith('SetCurrent') for method,_ in obs.calls)
    assert sum(data.get('sourceUuid')=='alerts' for method,data in obs.calls if method=='CreateSceneItem')==4
    assert client.get(f"{BASE}/frame/{staged['id']}/0").headers['content-type']=='image/jpeg'
    obs.visible.add(staged['scenes'][0]['uuid'])
    assert client.delete(f"{BASE}/{staged['id']}",headers=HEAD).status_code==409
    obs.visible.clear()
    assert client.delete(f"{BASE}/{staged['id']}",headers=HEAD).status_code==200
    assert list(obs.scenes)==['main'] and setup.store.data['production_portrait']['pairs']==[]


def test_preview_rejects_a_stale_collection_and_partial_failure_rolls_back(setup):
    client,obs=setup.client,setup.obs
    preview=client.post(BASE+'/preview',headers=HEAD,json=DRAFT).raise_for_status().json()
    obs.collection='Changed'
    data={**DRAFT,'preview_id':preview['preview_id']}
    assert client.post(BASE+'/stage',headers=HEAD,json=data).status_code==409
    assert list(obs.scenes)==['main']
    obs.collection='Show'
    obs.fail='CreateSceneItem'
    assert client.post(BASE+'/stage',headers=HEAD,json=data).status_code==409
    assert list(obs.scenes)==['main'] and setup.store.data.get('obs_scene_kit_receipts') is None


def test_legacy_obs_has_landscape_kit_and_escaped_local_art(setup):
    client,obs=setup.client,setup.obs
    request=obs._request

    async def legacy(socket,command,data,error):
        if command=='GetCanvasList':
            raise OBSRequestRejected(409,error)
        return await request(socket,command,data,error)

    obs._request=legacy
    assert client.get(BASE).raise_for_status().json()['portraits']==[]
    result=client.post(BASE+'/preview',headers=HEAD,json={**DRAFT,'portrait_canvas':None}).raise_for_status().json()
    assert all(row['orientation']=='landscape' for row in result['scenes'])
    html=client.get(BASE+'/art',params={'theme':'broadcast','role':'starting','accent':'#24aaff','title':'<b>Test</b>'})
    assert html.status_code==200 and '&lt;b&gt;Test&lt;/b&gt;' in html.text
    assert "default-src 'none'" in html.headers['content-security-policy']

import copy
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from mymio_heart import production_sources, production_transitions
from mymio_heart.production_sources import MASK_NAME
from test_production_sources import HEADERS, SourceObs


TRANSITIONS = '/api/production/transitions'
SOURCES = '/api/production/sources'


class ProductionObs(SourceObs):
    def __init__(self):
        super().__init__()
        self._action_lock = self.commands.__class__()
        self.program, self.preview = 'Program','Prep'
        self.transition = {'transitionName':None,'transitionDuration':None}
        self.mask = None

    async def _request(self,socket,method,payload,error):
        if method == 'GetSceneList':
            return {'currentProgramSceneName':self.program,'currentPreviewSceneName':self.preview,
                    'scenes':[{'sceneName':name} for name in self.scene_items]}
        if method == 'GetVersion':
            return {}
        if method == 'GetStudioModeEnabled':
            return {'studioModeEnabled':True}
        if method == 'GetSceneTransitionList':
            return {'currentSceneTransitionName':'Fade','transitions':[{'transitionName':'Fade','transitionFixed':False},
                {'transitionName':'Stinger','transitionFixed':True}]}
        if method == 'GetSceneSceneTransitionOverride':
            return self.transition.copy()
        if method == 'SetSceneSceneTransitionOverride':
            self.transition.update({key:payload[key] for key in self.transition})
            return {}
        if method == 'TriggerStudioModeTransition':
            self.calls.append((method,self.transition.copy()))
            self.program,self.preview = self.preview,self.program
            return {}
        if method == 'GetSourceFilterKindList':
            return {'sourceFilterKinds':['mask_filter_v2','mask_filter']}
        if method == 'GetSourceFilterList':
            return {'filters':[copy.deepcopy(self.mask)] if self.mask else []}
        if method == 'CreateSourceFilter':
            assert payload['sourceName'] == 'Camera'
            self.mask = {'filterName':payload['filterName'],'filterKind':payload['filterKind'],
                         'filterEnabled':True,'filterSettings':payload['filterSettings']}
            return {}
        if method == 'SetSourceFilterEnabled':
            self.mask['filterEnabled'] = payload['filterEnabled']
            return {}
        return await super()._request(socket,method,payload,error)


@pytest.fixture
def director(tmp_path):
    app = FastAPI()
    app.include_router(production_sources.router)
    app.include_router(production_transitions.router)
    obs = app.state.obs = ProductionObs()
    app.state.store = SimpleNamespace(root=tmp_path)
    with TestClient(app,client=('127.0.0.1',5400)) as client:
        yield client,obs


def test_override_by_scene_and_one_time_take_restore_native_override(director):
    client,obs = director
    base = client.get(TRANSITIONS).raise_for_status().json()
    payload = {'scene':'Prep','revision':base['revision'],'name':'Fade','duration_ms':550}
    assert client.put(TRANSITIONS,json=payload).status_code == 403
    obs.stream = True
    assert client.put(TRANSITIONS,json=payload,headers=HEADERS).status_code == 409
    obs.stream = False
    saved = client.put(TRANSITIONS,json=payload,headers=HEADERS).raise_for_status().json()
    once = {**payload,'revision':saved['revision'],'name':'Stinger','duration_ms':None,'program':'Program','confirmed':True}
    assert client.post(TRANSITIONS+'/take',json={**once,'program':'Prep'},headers=HEADERS).status_code == 409
    assert client.post(TRANSITIONS+'/take',json={**once,'duration_ms':450},headers=HEADERS).status_code == 422
    taken = client.post(TRANSITIONS+'/take',json=once,headers=HEADERS).raise_for_status().json()
    assert taken['snapshot']['program'] == 'Prep'
    assert ('TriggerStudioModeTransition',{'transitionName':'Stinger','transitionDuration':None}) in obs.calls
    assert obs.transition == {'transitionName':'Fade','transitionDuration':550}


def test_mask_writes_alpha_png_for_verified_input_and_can_bypass(director):
    client,obs = director
    current = client.get(SOURCES).raise_for_status().json()
    mask = client.get(SOURCES+'/mask?scene=Prep&item=5').raise_for_status().json()
    body = {'scene':'Prep','item':5,'revision':current['revision'],'mask_revision':mask['revision'],
            'source':'Camera','shape':'diamond','confirm_shared':True}
    assert client.put(SOURCES+'/mask',json={**body,'confirm_shared':False},headers=HEADERS).status_code == 422
    assert client.put(SOURCES+'/mask',json={**body,'shape':'image','image':'invalid'},headers=HEADERS).status_code == 422
    obs.record = True
    assert client.put(SOURCES+'/mask',json=body,headers=HEADERS).status_code == 409
    obs.record = False
    applied = client.put(SOURCES+'/mask',json=body,headers=HEADERS).raise_for_status().json()
    assert applied['enabled'] is True and applied['shape'] == 'diamond'
    assert obs.mask['filterName'] == MASK_NAME and obs.mask['filterKind'] == 'mask_filter_v2'
    with Image.open(obs.mask['filterSettings']['image_path']) as opened:
        assert opened.getpixel((0,0))[3] == 0 and opened.getpixel((256,256))[3] == 255
    assert client.put(SOURCES+'/mask',json={**body,'shape':'off'},headers=HEADERS).status_code == 409
    cleared = client.put(SOURCES+'/mask',json={**body,'shape':'off','mask_revision':applied['revision']},headers=HEADERS)
    assert cleared.raise_for_status().json()['enabled'] is False

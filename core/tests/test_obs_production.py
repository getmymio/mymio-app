"""Exercise private production actions and the event-gated media transition."""
import asyncio
from collections import OrderedDict
from contextlib import asynccontextmanager
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from mymio_heart.cue_cards import CueCards, router as cue_router
from mymio_heart.obs_production import ObsProduction, router
from mymio_heart.storage import Store


BASE = '/api/obs-production'
OWNER = {'X-Mymio-Obs-Production': '1'}


class OBS:
    def __init__(self):
        self.status = 'connected'
        self.socket = object()
        self._action_lock = asyncio.Lock()
        self.scene_revision = 0
        self.collection = 'Main'
        self.program = 'Desk'
        self.preview = None
        self.studio_mode = False
        self.scenes = ['Desk', 'Opening', 'Holding', 'Interview']
        self.calls = []
        self.loop = False
        self.media = 'OBS_MEDIA_STATE_STOPPED'
        self.visible = False

    def _connected_socket(self):
        if self.status != 'connected':
            raise HTTPException(409, 'OBS disconnected.')
        return self.socket

    @property
    def scene(self):
        return self.program

    async def targets(self, scene):
        return {'items': ['Clip'], 'media': ['Clip']} if scene == 'Desk' else {'items': [], 'media': []}

    def send(self, event, **data):
        if event == 'CurrentProgramSceneChanged':
            self.program = data['sceneName']
            self.scene_revision += 1
        self.production.observe_event(self.socket, event, data)

    async def _request(self, socket, command, data, error):
        assert socket is self.socket
        self.calls.append((command, data))
        if command == 'GetStudioModeEnabled':
            return {'studioModeEnabled': self.studio_mode}
        if command == 'GetSceneList':
            return {'currentProgramSceneName':self.program,'currentPreviewSceneName':self.preview,
                    'scenes':[{'sceneName':name} for name in self.scenes]}
        if command == 'GetSceneCollectionList':
            return {'currentSceneCollectionName':self.collection}
        if command == 'SetStudioModeEnabled':
            self.studio_mode = data['studioModeEnabled']
            self.preview = self.program if self.studio_mode else None
        if command == 'SetCurrentPreviewScene':
            self.preview = data['sceneName']
        if command == 'TriggerStudioModeTransition':
            next, self.preview = self.preview, self.program
            self.send('CurrentProgramSceneChanged', sceneName=next)
        if command == 'SetCurrentProgramScene':
            self.send('CurrentProgramSceneChanged', sceneName=data['sceneName'])
        if command == 'GetInputSettings':
            return {'inputKind':'ffmpeg_source','inputSettings':{'is_local_file':True,'looping':self.loop}}
        if command == 'GetMediaInputStatus':
            return {'mediaState':self.media}
        return {}

    async def _scene_items(self, socket, program):
        return [{'sourceName':'Clip','sourceUuid':'clip-uuid','sceneItemId':21,'sceneItemEnabled':self.visible}]

    async def _scene_source(self, socket, program, source):
        return 21, self.visible

    async def _media(self, socket, source, program, show):
        self.calls.append(('Restart', source))
        self.visible = True
        self.media = 'OBS_MEDIA_STATE_PLAYING'
        self.send('MediaInputPlaybackStarted', inputName=source,inputUuid='clip-uuid')

    async def scene_image(self, socket, scene):
        return 'data:image/jpeg;base64,/9j/2Q=='


def workspace(root, host='127.0.0.1'):
    @asynccontextmanager
    async def lifespan(app):
        try:
            yield
        finally:
            await app.state.obs_production.close()

    app = FastAPI(lifespan=lifespan)
    app.include_router(router)
    app.include_router(cue_router)
    app.state.store, app.state.obs = Store(root), OBS()
    app.state.obs_production = app.state.obs.production = ObsProduction(app.state)
    app.state.cue_cards = CueCards(app)
    app.state.integrations = SimpleNamespace(launchpad_feed=SimpleNamespace(chat=OrderedDict()))
    return TestClient(app,client=(host,43833))


def mutate(client, path, **body):
    return client.post(BASE+path, headers=OWNER, json=body)


def end_clip(client, obs, source='Clip', identity='clip-uuid', state='OBS_MEDIA_STATE_ENDED'):
    async def notify():
        obs.media = state
        obs.send('MediaInputPlaybackEnded', inputName=source,inputUuid=identity)
        await asyncio.sleep(.03)
    client.portal.call(notify)


def test_preview_is_private_take_verifies_both_scenes_and_holding_restores(tmp_path):
    with workspace(tmp_path,'192.0.2.20') as client:
        assert client.get(BASE).status_code == 403
        assert mutate(client,'/mode').status_code == 403
    with workspace(tmp_path) as client:
        assert client.post(BASE+'/mode').status_code == 403
        assert mutate(client,'/preview',scene='Opening').status_code == 409
        assert mutate(client,'/mode').raise_for_status().json()['studio_mode']
        staged = mutate(client,'/preview',scene='Opening').raise_for_status().json()
        assert staged['program'] == 'Desk' and staged['preview'] == 'Opening'
        frames = client.get(BASE+'/frames')
        assert frames.headers['Cache-Control'] == 'private, no-store'
        assert frames.json()['preview']['name'] == 'Opening'
        assert mutate(client,'/take',program='Desk',scene='Interview').status_code == 409
        assert mutate(client,'/take',program='Interview',scene='Opening').status_code == 409
        assert mutate(client,'/take',program='Desk',scene='Opening').raise_for_status().json()['program'] == 'Opening'

        assert client.put(BASE+'/holding', headers=OWNER, json={'collection':'Main','scene':'Holding'}).status_code == 200
        held = mutate(client,'/hold',program='Opening').raise_for_status().json()
        assert held['program'] == 'Holding' and held['return_scene'] == 'Opening'
        assert mutate(client,'/restore',program='Desk').status_code == 409
        restored = mutate(client,'/restore',program='Holding').raise_for_status().json()
        assert restored['program'] == 'Opening' and restored['return_scene'] is None
        mutate(client,'/hold',program='Opening').raise_for_status()
        obs = client.app.state.obs
        client.portal.call(lambda:obs.send('CurrentProgramSceneChanged',sceneName='Desk'))
        assert mutate(client,'/restore',program='Desk').status_code == 409

    with workspace(tmp_path) as client:
        assert client.get(BASE).json()['holding'] == 'Holding'
        assert client.get(BASE).json()['return_scene'] is None
        client.app.state.obs.collection = 'Unrelated'
        assert client.get(BASE).json()['holding'] is None
        assert client.put(BASE+'/holding', headers=OWNER, json={'collection':'Main','scene':'Holding'}).status_code == 409


def test_media_advance_requires_matching_natural_end_and_respects_operator(tmp_path):
    with workspace(tmp_path) as client:
        obs = client.app.state.obs
        body = {'program':'Desk','source':'Clip','next_scene':'Interview'}
        obs.loop = True
        assert mutate(client,'/media',**body).status_code == 422
        obs.loop = False
        assert mutate(client,'/media',**body).raise_for_status().json()['automation']['next_scene'] == 'Interview'
        assert mutate(client,'/media',**body).status_code == 409
        end_clip(client,obs,identity='different-uuid')
        assert obs.program == 'Desk'

        end_clip(client,obs,state='OBS_MEDIA_STATE_STOPPED')
        assert obs.program == 'Desk' and client.get(BASE).json()['automation'] is None
        mutate(client,'/media',**body).raise_for_status()
        mutate(client,'/media/cancel').raise_for_status()
        end_clip(client,obs)
        assert obs.program == 'Desk'

        mutate(client,'/media',**body).raise_for_status()
        client.portal.call(lambda:obs.send('CurrentProgramSceneChanged',sceneName='Holding'))
        end_clip(client,obs)
        assert obs.program == 'Holding' and client.get(BASE).json()['automation'] is None

        mutate(client,'/media',**{**body,'program':'Holding'}).raise_for_status()
        end_clip(client,obs)
        assert obs.program == 'Interview'
        assert 'OBS accepted' in client.get(BASE).json()['media_message']
        assert [call for call in obs.calls if call[0]=='SetCurrentProgramScene']==[
            ('SetCurrentProgramScene',{'sceneName':'Interview'})]


def test_saved_intro_arms_media_only_when_the_operator_plays_it(tmp_path):
    with workspace(tmp_path) as client:
        obs = client.app.state.obs

        def cue(path, **body):
            prefix = '/api/cue-cards'
            revision = client.get(prefix).json()['revision']
            return client.post(prefix+path, headers={'X-Mymio-Cue-Cards': '1'}, json={'revision': revision, **body})

        plan = cue('/plans', title='Friday show', cues=[{'title': 'Opening'}], setup={
            'intro': {'scene': 'Desk', 'source': 'Clip'}, 'intro_next_scene': 'Interview',
        }).raise_for_status().json()['plans'][0]
        cue('/run', action='start', plan_id=plan['id']).raise_for_status()
        assert client.get(BASE).json()['automation'] is None
        assert obs.program == 'Desk'

        played = cue('/show-action', action='intro').raise_for_status().json()
        assert 'will switch to “Interview”' in played['show_message']
        assert client.get(BASE).json()['automation']['next_scene'] == 'Interview'
        assert obs.program == 'Desk'
        end_clip(client, obs)
        assert obs.program == 'Interview'

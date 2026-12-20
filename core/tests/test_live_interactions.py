"""Interaction rehearsal, effect receipts and failure handling across the Live API."""
from contextlib import asynccontextmanager
import asyncio
from io import BytesIO
import time
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from mymio_heart.live_interactions import BASE, LiveInteractions, router


WRITE = {'X-Mymio-Production-Tools':'1'}


def route(root):
    app = FastAPI()
    app.include_router(router)
    app.state.store = SimpleNamespace(root=root)
    app.state.allowed_origins = frozenset({'http://testserver'})
    app.state.obs = SimpleNamespace(scene='Desk', scenes=['Desk','Game'], status='connected')
    return app


def workspace(folder, host='127.0.0.1'):
    @asynccontextmanager
    async def lifecycle(app):
        app.state.live_interactions = LiveInteractions(app.state)
        app.state.live_interactions.start()
        yield
        await app.state.live_interactions.close()

    app = route(folder)
    app.router.lifespan_context = lifecycle
    return TestClient(app, client=(host,40880))


def recipe(identifier, trigger, *steps, **options):
    return {'id':identifier,'name':identifier.title(),'trigger':trigger,'steps':list(steps),'cooldown_seconds':0,**options}


def snapshot(client):
    return client.get(BASE).raise_for_status().json()


def publish(client, recipes, layers=None):
    settings = snapshot(client)['settings']
    settings.update(enabled=True,recipes=recipes,layers=layers or [])
    return client.put(BASE,headers=WRITE,json=settings).raise_for_status().json()


def control(client, action):
    return client.post(BASE+'/control',headers=WRITE,json={'action':action}).raise_for_status().json()


def output(client):
    return client.get(BASE+'/output/state').raise_for_status().json()


def offer(client, kind, **event):
    async def send():
        return client.app.state.live_interactions.offer(kind,**event)

    return client.portal.call(send)


def finished(client):
    end = time.monotonic()+2
    while time.monotonic()<end:
        view = snapshot(client)
        if not view['pending']:
            return view
        time.sleep(.012)
    raise AssertionError('Interactions did not settle.')


def test_rehearsal_uses_draft_and_reports_the_path_without_live_effects(tmp_path):
    test_rule = recipe('example',{'kind':'donation','currency':'PLN','minimum':8},
                       {'type':'score','value':2}, {'type':'wait','seconds':1.25},
                       {'type':'branch','field':'score','operator':'gte','value':2,'then':[
                           {'type':'message','text':'Thanks {actor} · {amount} {currency}'},
                           {'type':'game','game':'wheel','choices':['Apple','Pear']},
                           {'type':'highlight','text':'Interesting'}],
                        'otherwise':[{'type':'message','text':'Try again'}]})
    with workspace(tmp_path) as client:
        case = {'recipe':test_rule,'sample':{'kind':'donation','amount':8,'currency':'PLN','actor':'Żółw'},
                'seed':12,'layers':[{'id':'ticker','kind':'timer','label':'Draft timer'}]}
        denied = client.post(BASE+'/rehearse',headers=WRITE,json={**case,'sample':{**case['sample'],'currency':'EUR'}}).raise_for_status().json()
        assert not denied['matched'] and denied['actions']==[]
        result = client.post(BASE+'/rehearse',headers=WRITE,json=case).raise_for_status().json()
        result_again = client.post(BASE+'/rehearse',headers=WRITE,json=case).raise_for_status().json()
        assert result['matched'] and result['scoreboard']==[{'actor':'Żółw','score':2}]
        assert [action['type'] for action in result['actions']]==['message','game']
        assert result['actions'][0]['text']=='Thanks Żółw · 8 PLN'
        assert result['actions'][0]['starts_in_ms']==1250
        assert result['actions'][1]['result']==result_again['actions'][1]['result']
        token = result['preview_url'].partition('token=')[2]
        assert client.get(BASE+f'/preview/state?token={token}').raise_for_status().json()['layers'][0]['id']=='ticker'
        assert output(client)['actions']==[] and snapshot(client)['scoreboard']==[] and snapshot(client)['history']==[]


def test_live_hit_is_deduplicated_and_can_unlock_a_milestone(tmp_path):
    throw = recipe('throw',{'kind':'reward','platform':'twitch','reward_id':'snow'},
                   {'type':'spawn','prop':'snowball','interactive':True,'count':2})
    hit = recipe('catch',{'kind':'impact','target':'hand'}, {'type':'score','value':1},
                 {'type':'counter','target':'caught','value':1,'threshold':2})
    reward = recipe('goal',{'kind':'milestone','target':'caught'}, {'type':'message','text':'Goal met thanks to {actor}'})
    with workspace(tmp_path) as client:
        publish(client,[throw,hit,reward],[{'id':'hand','kind':'zone','label':'Hand target'},{'id':'caught','kind':'counter','label':'Caught'}])
        offer_event = {'key':'redeem-1','actor':'Night Owl','platform':'twitch','reward_id':'snow'}
        assert offer(client,'reward',**offer_event)==1
        assert offer(client,'reward',**offer_event)==0
        finished(client)
        live = output(client)
        prop = live['actions'][0]
        headers = {'X-Mymio-Interactions':'1','X-Mymio-Interaction-Token':live['feedback_token']}
        impact = {'effect_id':prop['id'],'target_id':'hand','object_id':0}
        assert client.post(BASE+'/output/impact',json=impact).status_code==403
        assert client.post(BASE+'/output/impact',headers=headers,json=impact).json()=={'accepted':True}
        assert client.post(BASE+'/output/impact',headers=headers,json=impact).json()=={'accepted':False}
        assert client.post(BASE+'/output/impact',headers=headers,json={**impact,'object_id':8}).json()=={'accepted':False}
        assert client.post(BASE+'/output/impact',headers=headers,json={**impact,'object_id':1}).json()=={'accepted':True}
        result = finished(client)
        assert result['scoreboard']==[{'actor':'Night Owl','score':2}] and result['counters']=={'caught':2}
        assert output(client)['actions'][-1]['text']=='Goal met thanks to Night Owl'
    with workspace(tmp_path) as client:
        assert snapshot(client)['counters']=={'caught':2}
        assert offer(client,'reward',**offer_event)==0
        assert output(client)['actions']==[]


def test_pause_clear_ends_a_waiting_interaction_without_running_future_steps(tmp_path):
    slow = recipe('slow',{'kind':'manual'},{'type':'spawn','prop':'heart'},{'type':'wait','seconds':10},{'type':'score','value':10})
    with workspace(tmp_path) as client:
        publish(client,[slow])
        client.post(BASE+'/recipes/slow/run',headers=WRITE).raise_for_status()
        old = output(client)
        result = control(client,'pause_clear')
        assert result['paused'] and output(client)['actions']==[]
        assert old['feedback_token']!=output(client)['feedback_token']
        assert finished(client)['scoreboard']==[]
        assert snapshot(client)['history'][0]['status']=='stopped'
        assert client.post(BASE+'/recipes/slow/run',headers=WRITE).status_code==409
        assert not control(client,'resume')['paused']


def test_scene_scope_moderator_filter_and_setup_conflicts(tmp_path):
    scoped = recipe('hello',{'kind':'chat','platform':'kick','command':'!hello','role':'moderator'},
                    {'type':'visibility','target':'score','visible':True})
    with workspace(tmp_path) as client:
        first = publish(client,[scoped],[{'id':'score','kind':'text','label':'Score','visible':False,'shared':False,'scenes':['Game']},
                                        {'id':'always','kind':'text','label':'Always'}])
        assert [layer['id'] for layer in output(client)['layers']]==['always']
        assert offer(client,'chat',key='4',platform='kick',text='!hello')==0
        assert offer(client,'chat',key='5',platform='youtube',text='!hello',role='moderator')==0
        assert offer(client,'chat',key='6',platform='kick',text='!hello',role='moderator')==1
        finished(client)
        client.app.state.obs.scene = 'Game'
        assert output(client)['layers'][0]['visible']
        assert client.put(BASE,headers=WRITE,json={**first['settings'],'revision':0}).status_code==409
    with workspace(tmp_path,'192.0.2.20') as remote:
        assert remote.get(BASE+'/output/state').status_code==403
        assert remote.get(BASE+'/preview/').status_code==403


def test_asset_upload_only_accepts_verified_images_and_keeps_resource_urls_local(tmp_path):
    image = BytesIO()
    Image.new('RGBA',(16,16),'#abdde9').save(image,format='PNG')
    with workspace(tmp_path) as client:
        assert client.post(BASE+'/media',headers=WRITE,files={'file':('bogus.png',b'<svg/>','image/png')}).status_code==422
        saved = client.post(BASE+'/media',headers=WRITE,files={'file':('texture.png',image.getvalue(),'image/png')}).raise_for_status().json()
        asset = client.get(saved['src']).raise_for_status()
        assert asset.headers['content-type']=='image/png' and asset.content==image.getvalue()
        candidate = snapshot(client)['settings']
        candidate['layers'] = [{'id':'image','kind':'image','label':'Remote','src':'https://example.net/image.png'}]
        assert client.put(BASE,headers=WRITE,json=candidate).status_code==422


def test_animation_completion_requires_matching_target_and_is_deduplicated(tmp_path):
    animate = recipe('animate',{'kind':'chat','command':'spin'},
                     {'type':'animate','target':'model','keyframes':[{'at':0,'x':.25,'scale':1},{'at':.035,'scale':1.3}]})
    completion = recipe('animation-completion',{'kind':'animation_end','target':'model'},{'type':'score','value':3})
    with workspace(tmp_path) as client:
        publish(client,[animate,completion],[{'id':'model','kind':'model','label':'Moving model'}])
        assert offer(client,'chat',key='cmd-1',platform='twitch',text='!SPIN',actor='Sam')==1
        finished(client)
        live = output(client)
        record = live['actions'][0]
        headers = {'X-Mymio-Interactions':'1','X-Mymio-Interaction-Token':live['feedback_token']}
        assert client.post(BASE+'/output/complete',headers=headers,json={'effect_id':record['id'],'target_id':'different'}).json()=={'accepted':False}
        assert client.post(BASE+'/output/complete',headers=headers,json={'effect_id':record['id'],'target_id':'model'}).json()=={'accepted':True}
        assert client.post(BASE+'/output/complete',headers=headers,json={'effect_id':record['id'],'target_id':'model'}).json()=={'accepted':False}
        assert finished(client)['scoreboard']==[{'actor':'Sam','score':3}]


def test_launchpad_reentry_cannot_repeat_an_ancestor_recipe(tmp_path):
    chained = recipe('cycle',{'kind':'manual'},{'type':'launchpad','target':'same'},{'type':'score','value':12})
    with workspace(tmp_path) as client:
        service = client.app.state.live_interactions

        async def loop(identifier, *, wait, check_current):
            assert identifier=='same' and wait
            await asyncio.sleep(0)
            check_current(None)
            service.run_recipe('cycle')

        client.app.state.launchpad = SimpleNamespace(_boards=lambda:[{'name':'Demo','tiles':[{'id':'same','label':'Cycle again'}]}],_run_tile=loop)
        publish(client,[chained])
        client.post(BASE+'/recipes/cycle/run',headers=WRITE).raise_for_status()
        history = finished(client)['history']
        assert len(history)==1 and history[0]['status']=='failed'
        assert 'already ran' in history[0]['trace'][0]['message']
        assert not snapshot(client)['scoreboard']

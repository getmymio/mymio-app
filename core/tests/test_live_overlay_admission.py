"""Exercise the same overlay routing, retention and setup writes used by Live."""
import asyncio
import base64
import json
import wave
from io import BytesIO

from fastapi.testclient import TestClient
import pytest

from mymio_heart import live_queue
from mymio_heart.app import create_app
from mymio_heart.live_history_art import history_sizes
from mymio_heart.storage import Store


def test_repeated_images_share_one_queue_budget_but_distinct_images_still_count(tmp_path, monkeypatch):
    monkeypatch.setattr(live_queue, 'MAX_PENDING_BYTES', 17000)
    images = ['data:image/gif;base64,'+base64.b64encode(b'GIF89a\x01\0\x01\0'+bytes([n])*5000).decode()
              for n in (7,8,9)]
    with TestClient(create_app(tmp_path)) as client:
        assert client.put('/api/live/queue/settings', json={'paused': True, 'review_mode': 'off'}).is_success
        def design(image):
            assert client.put('/api/live/appearance', json={'background_asset': image}).is_success
        def tip(text):
            return client.post('/api/donations', json={'user':'Viewer','text':text,'is_test':True}).json()
        design(images[0])
        rows = [tip(str(i)) for i in range(3)]
        assert all(row['status'] == 'queued' for row in rows)
        assert rows[0]['appearance']['background_asset'] == images[0]
        first, second = [size for _,size in history_sizes(rows[:2])]
        assert first-second >= len(images[0])-50
        design(images[1])
        assert tip('different')['status'] == 'rejected'
        assert len(client.get('/api/donations').json()) == 4


def test_sound_gain_is_snapshotted_and_zero_skips_the_intro(tmp_path):
    wav = BytesIO()
    with wave.open(wav, 'wb') as out:
        out.setparams((1,2,8000,8000,'NONE','not compressed'))
        out.writeframes(b'\x03\x00'*8000)
    with TestClient(create_app(tmp_path)) as client:
        response = client.post('/api/live/sounds', files={'file': ('intro.wav', wav.getvalue(), 'audio/wav')})
        assert response.status_code == 201
        sound = response.json()
        route = '/api/live/sounds/'+sound['id']
        assert sound['volume'] == 1
        assert client.put('/api/live/queue/settings', json={'paused': True, 'review_mode': 'off'}).is_success
        assert client.put('/api/live/settings', json={'alert_sound_id':sound['id']}).is_success
        def tip():
            return client.post('/api/donations', json={'user':'Viewer','text':'Test'}).json()
        original = tip()
        assert client.patch(route, json={'volume':0.3}).json()['volume'] == .3
        lower = tip()
        assert client.patch(route, json={'volume':0}).is_success
        assert tip()['alert_sound'] is None
        assert client.get('/api/live/sounds').json()[0]['volume'] == 0
        assert client.app.state.live_queue.find(original['id'])['alert_sound']['volume'] == 1
        assert client.app.state.live_queue.find(lower['id'])['alert_sound']['volume'] == .3
        assert client.get(sound['audio_url']).content == wav.getvalue()
        assert client.patch(route,json={'volume':1.1}).status_code == 422


@pytest.mark.parametrize('route,key,change', [
    ('/api/live/appearance', 'live_appearance', {'avatar':'owl'}),
    ('/api/live/settings', 'live_settings', {'banned_words':['never-saved']}),
])
def test_failed_save_preserves_the_design_used_for_subsequent_donations(tmp_path,monkeypatch,route,key,change):
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        old = client.get(route).json()
        stored = json.dumps(store.data.get(key))
        with monkeypatch.context() as patch:
            def failed():
                raise OSError('disk is full')
            patch.setattr(store, 'save', failed)
            assert client.put(route,json={**old,**change}).status_code == 503
        assert json.dumps(store.data.get(key)) == stored and client.get(route).json() == old
        item = client.post('/api/donations',json={'text':'never-saved','user':'Viewer'}).json()
        assert item['text'] == 'never-saved' and item['appearance']['avatar'] == 'cat'


def test_missing_routed_voice_preserves_contribution_and_requires_a_new_voice_choice(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        assert client.put('/api/live/queue/settings',json={'paused':True,'review_mode':'off'}).is_success
        store=client.app.state.store
        store.add('profiles',{'id':'old','name':'Old','reference_id':'sample','speed':1,'checkpoint_id':'speech'})
        assert client.put('/api/live/settings',json={'default_profile_id':'old'}).is_success
        store.data['profiles']=[]
        store.save()
        # An explicitly selected stale voice still gives the caller an actionable request error.
        explicit=client.post('/api/donations',json={'text':'One','user':'Viewer','profile_id':'old'})
        assert explicit.status_code == 400
        item=client.post('/api/donations',json={'text':'Two','user':'Viewer','amount':6})
        assert item.status_code == 202 and item.json()['profile_id'] == 'old'
        assert client.get('/api/donations').json()[-1]['id']==item.json()['id']
        assert client.post('/api/live/queue/resume').is_success
        async def wait_for_visual():
            async with asyncio.timeout(3):
                while not client.app.state.events.active_delivery():
                    await asyncio.sleep(.01)
        client.portal.call(wait_for_visual)
        frame=client.app.state.events.active_delivery()
        assert frame['donation']['id']==item.json()['id'] and frame['outcome']['type']=='donation_error'
        operator=client.get('/api/live/queue?view=operator').json()
        assert 'My Voices' in operator['items'][0]['audio_error']


def test_oversized_chunked_intro_is_stopped_before_storage(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        def body():
            yield b'--mymio\r\nContent-Disposition: form-data; name="file"; filename="intro.wav"\r\n\r\n'
            for _ in range(5):
                yield bytes(1024*1024)
            yield b'\r\n--mymio--\r\n'
        response = client.post('/api/live/sounds', content=body(),
            headers={'Content-Type':'multipart/form-data; boundary=mymio'})
        assert response.status_code == 413
        assert client.get('/api/live/sounds').json()==[]
        assert not (tmp_path/'alert_sounds').exists()


def test_operator_history_views_keep_financial_fields_without_embedding_images_or_plans(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store=client.app.state.store
        png='data:image/png;base64,'+'A'*1040000
        row={'id':'legacy-tip','kind':'donation','amount':15.5,'currency':'PLN','text':'Cześć!','user':'Nova',
            'profile_id':'voice','created_at':'2026-11-21T08:30:00Z','source':'streamlabs','status':'delivered',
            'appearance':{'custom_assets':[png],'background_asset':png},'alert_sound':{'id':'intro'},
            'analysis':{'warnings':['large detail'*300]},'_speech_plan':{'private':'private-text'}}
        store.data['donations']=[row]
        for route in ('/api/donations','/api/streamer/dashboard'):
            full=client.get(route)
            compact=client.get(route+'?view=summary')
            assert len(compact.content)<2048 and len(full.content)>2000000
            contents=compact.json()
            recent=contents[0] if isinstance(contents,list) else contents['recent'][0]
            assert recent=={**{key:row[key] for key in ('id','kind','amount','currency','text','user','profile_id','created_at','source','status')}, 'is_test':False}
            assert b'private-text' not in compact.content and b'data:image' not in compact.content
            if isinstance(contents,dict):
                assert contents['totals']==full.json()['totals']==[{'currency':'PLN','amount':15.5,'count':1}]


def test_start_after_interrupted_playback_agrees_across_history_queue_and_dashboard(tmp_path):
    store=Store(tmp_path)
    row={'id':'interrupted','user':'Alice','text':'Hello','kind':'donation','amount':23,'currency':'PLN',
         'source':'streamlabs','created_at':'2026-11-21T08:00:00Z','delivered_at':'2026-11-21T08:00:20Z',
         'status':'delivering','delivery_phase':'displaying','reviewed_by':'llm'}
    store.data['live_alerts']=[dict(row)]
    store.data['donations']=[dict(row)]
    store.save()
    with TestClient(create_app(tmp_path)) as client:
        history=client.get('/api/donations?view=summary').json()[0]
        totals=client.get('/api/streamer/dashboard?view=summary').json()
        assert history==totals['recent'][0] and history['status']=='held'
        assert history['delivery_phase']=='interrupted' and totals['donation_count']==1
        assert client.get('/api/live/queue?view=operator').json()['counts']['held']==1
        assert client.app.state.events.active_delivery() is None


def test_operator_queue_actions_return_only_the_review_projection(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store=client.app.state.store
        art='data:image/png;base64,'+'A'*1040000
        row={'id':'held-tip','kind':'donation','user':'Nova','text':'Held','status':'held','amount':3,'currency':'EUR',
             'created_at':'2026-11-21T00:00:00Z','appearance':{'background_asset':art},'review_reason':'Manual review'}
        store.data['live_alerts']=[row]
        store.data['donations']=[row]
        def act(route):
            response=client.post('/api/live/queue/'+route+'?view=operator')
            assert response.is_success and len(response.content)<6000
            assert b'data:image' not in response.content
            return response.json()
        assert act('pause')['settings']['paused']
        assert act('held-tip/approve')['status']=='queued'
        assert act('held-tip/reject')['status']=='rejected'
        assert act('clear')['counts']['rejected']==1
        assert not act('resume')['settings']['paused']
        assert art in client.post('/api/live/queue/pause').text


def test_admission_does_not_decode_all_saved_gifs_again_for_each_received_tip(tmp_path, monkeypatch):
    art='data:image/gif;base64,'+base64.b64encode(b'GIF89a\x01\0\x01\0'+bytes(6000)).decode()
    with TestClient(create_app(tmp_path)) as client:
        assert client.put('/api/live/queue/settings',json={'paused':True,'review_mode':'off'}).is_success
        assert client.put('/api/live/settings',json={'appearances':[{'id':'design','name':'Library design','appearance':{'custom_assets':[art]}}],
                                                   'default_appearance_id':'design'}).is_success
        store = client.app.state.store
        store.data['live_processing_settings']={'routing':True,'mapped_appearance':True}
        decodes = []
        decode = base64.b64decode
        def count(*args, **kwargs):
            decodes.append(len(args[0]))
            return decode(*args,**kwargs)
        monkeypatch.setattr(base64,'b64decode',count)
        for text in ('First','Second'):
            item=client.post('/api/donations',json={'text':text,'user':'Viewer'}).json()
            assert item['appearance']['custom_assets']==[art]
        assert decodes==[]
        # Live preset application or in-place edits of the settings still invalidate the snapshot.
        store.data['live_settings']['appearances'][0]['appearance']['custom_assets']=[]
        item=client.post('/api/donations',json={'text':'Third','user':'Viewer'}).json()
        assert item['appearance']['custom_assets']==[]

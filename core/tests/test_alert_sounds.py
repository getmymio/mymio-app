import asyncio
import io
import wave
from datetime import datetime

from fastapi.testclient import TestClient
from mymio_heart.app import create_app


def wav(seconds):
    data = io.BytesIO()
    with wave.open(data, 'wb') as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(8000)
        out.writeframes(b'\x00\x00' * int(seconds * 8000))
    return data.getvalue()


def upload(client, seconds=1, name='intro.wav'):
    return client.post('/api/live/sounds', files={'file': (name, wav(seconds), 'audio/wav')})


def test_overlay_soundtrack_uses_independent_gains_and_keeps_queued_files(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        client.put('/api/live/queue/settings', json={'paused': True, 'review_mode': 'off'}).raise_for_status()
        intro = upload(client).json()
        other = upload(client, name='large.wav').json()
        endpoint = '/api/live/background-sounds'
        background = client.post(endpoint, files={'file': ('rain.wav', wav(14), 'audio/wav')}).json()
        assert client.get(background['audio_url']).content == wav(14)
        assert upload(client, 14).status_code == 422
        assert client.post(endpoint, files={'file': ('long.wav', wav(121), 'audio/wav')}).status_code == 422
        mix = {'intro_mode': 'custom', 'intro_id': intro['id'], 'intro_volume': .42,
               'background_id': background['id'], 'background_volume': .21, 'loop_background': False}
        client.put('/api/live/appearance', json={'soundtrack': mix}).raise_for_status()
        assert client.delete(endpoint+'/'+background['id']).status_code == 409
        client.put('/api/live/settings', json={'rules': [{'min_amount': 50, 'sound_id':other['id']},
                                                          {'min_amount': 100, 'sound_mode':'none'}]}).raise_for_status()
        rows = [client.post('/api/donations', json={'user':'Mia','amount':n,'text':'Hej!'}).json() for n in (1,50,100)]
        assert [row['alert_sound']['volume'] for row in rows[:2]] == [.42, 1]
        assert rows[1]['alert_sound']['id'] == other['id'] and rows[2]['alert_sound'] is None
        assert all(row['background_sound']['volume'] == .21 and not row['background_sound']['loop'] for row in rows)
        preview = client.post('/api/live/sounds/preview', json={'soundtrack':mix}).json()
        assert preview['alert_sound']==rows[0]['alert_sound'] and preview['background_sound']==rows[0]['background_sound']
        assert client.put('/api/live/appearance', json={'soundtrack': {'background_id':'missing'}}).status_code == 400
        client.put('/api/live/appearance', json={}).raise_for_status()
        assert client.delete(endpoint+'/'+background['id']).status_code == 409
        assert client.get('/api/donations').json()[-1]['background_sound']['volume'] == .21


def test_background_only_source_plays_within_the_alert_window(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        audio = client.post('/api/live/background-sounds', files={'file': ('bed.wav',wav(20),'audio/wav')}).json()
        client.put('/api/live/appearance', json={'soundtrack':{'background_id':audio['id']}}).raise_for_status()
        client.put('/api/live/queue/settings', json={'review_mode':'off','display_seconds':2,'cooldown_seconds':0}).raise_for_status()
        with client.websocket_connect('/ws/events?delivery=2') as ws:
            assert ws.receive_json()['type']=='connected'
            client.post('/api/donations',json={'user':'Test','amount':2,'text':'Hello!'}).raise_for_status()
            frame=ws.receive_json()
            while frame['type']!='live_delivery':
                frame=ws.receive_json()
            row=frame['donation']
            assert row['background_sound']['id']==audio['id'] and row['background_sound']['volume']==.18
            assert frame['outcome']['type']=='donation_audio' and frame['outcome']['audio_url'] is None
            assert (datetime.fromisoformat(row['expires_at'])-datetime.fromisoformat(row['delivered_at'])).total_seconds()<3


def test_reupload_of_the_same_named_audio_reuses_library_space_and_keeps_saved_gain(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        sound=upload(client).json()
        client.patch('/api/live/sounds/'+sound['id'],json={'volume':.23}).raise_for_status()
        repeated=upload(client).json()
        assert repeated['id']==sound['id'] and repeated['volume']==.23
        assert len(client.get('/api/live/sounds').json())==1
        renamed=upload(client,name='separate.wav').json()
        assert renamed['id']!=sound['id']
        other=client.post('/api/live/background-sounds',files={'file':('intro.wav',wav(1),'audio/wav')}).json()
        assert other['audio_url']!=sound['audio_url'] and other['volume']==1


def test_sound_upload_validation_storage_and_safe_removal(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        assert upload(client, 10.01).status_code == 422
        assert client.post('/api/live/sounds', files={'file': ('broken.wav', b'not wave', 'audio/wav')}).status_code == 422
        response = upload(client, 10)
        assert response.status_code == 201
        sound = response.json()
        assert sound['duration'] == 10
        assert client.get(sound['audio_url']).content == wav(10)
        assert client.put('/api/live/settings', json={'alert_sound_id':sound['id']}).status_code == 200
        assert client.delete(f"/api/live/sounds/{sound['id']}").status_code == 409
        assert client.put('/api/live/settings', json={'alert_sound_id':None}).status_code == 200
        assert client.delete(f"/api/live/sounds/{sound['id']}").status_code == 200
        assert client.get(sound['audio_url']).status_code == 404


def test_amount_rules_use_a_style_for_every_amount_and_snapshot_the_selected_sound(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        client.put('/api/live/queue/settings', json={'paused':True,'review_mode':'off'})
        default,large = upload(client, 1, 'default.wav').json(),upload(client, 2, 'large.wav').json()
        settings = {'alert_sound_id':default['id'],'appearances':[{'id':'big','name':'Big','appearance':{'avatar':'cat'}}],
                    'rules':[{'min_amount':10,'profile_id':None,'appearance_id':'big','sound_id':large['id'],'display_seconds':15,'cooldown_seconds':3},
                             {'min_amount':100,'profile_id':None,'sound_mode':'none'}]}
        assert client.put('/api/live/settings', json=settings).status_code == 200
        def tip(amount, kind='donation'):
            response = client.post('/api/donations', json={'user':'Nova','text':'Hello','amount':amount,'currency':'GBP','kind':kind})
            assert response.status_code == 202
            return response.json()
        small, exact, big = tip(0),tip(10),tip(50)
        assert small['appearance'] and small['appearance_id'] is None and small['alert_sound']['id'] == default['id']
        assert exact['appearance_id'] == 'big' and exact['alert_sound']['id'] == large['id']
        assert exact['display_seconds'] == 15 and exact['cooldown_seconds'] == 3
        assert big['appearance_id'] == 'big' and big['alert_sound']['id'] == large['id']
        silent = tip(100)
        assert silent['appearance'] and silent['alert_sound'] is None
        assert tip(50, kind='reply')['alert_sound'] is None
        assert client.put('/api/live/settings', json={}).status_code == 200
        assert client.delete(f"/api/live/sounds/{large['id']}").status_code == 409


def test_sound_only_delivery_reserves_the_sound_time_and_reaches_the_overlay(tmp_path):
    async def wait_until(predicate):
        async with asyncio.timeout(5):
            while not predicate():
                await asyncio.sleep(.01)
    with TestClient(create_app(tmp_path)) as client:
        sound = upload(client, 3).json()
        client.put('/api/live/settings', json={'alert_sound_id':sound['id']})
        client.put('/api/live/queue/settings', json={'review_mode':'off','display_seconds':2,'cooldown_seconds':0})
        events=[]
        async def publish(event):
            events.append(event)
        client.app.state.events.publish=publish
        response=client.post('/api/donations',json={'user':'Nova','text':'Hello','amount':2,'currency':'GBP'})
        assert response.status_code == 202
        client.portal.call(wait_until,lambda:any(event['type']=='donation_audio' for event in events))
        donation=next(event['donation'] for event in events if event['type']=='donation')
        audio=next(event for event in events if event['type']=='donation_audio')
        assert donation['alert_sound']['id']==sound['id']
        assert audio['audio_url'] is None
        assert (datetime.fromisoformat(audio['expires_at'])-datetime.fromisoformat(audio['delivered_at'])).total_seconds() >= 3


def test_sound_and_voice_duration_are_both_reserved_before_the_next_alert(tmp_path):
    async def wait_until(predicate):
        async with asyncio.timeout(5):
            while not predicate():
                await asyncio.sleep(.01)
    with TestClient(create_app(tmp_path)) as client:
        sound=upload(client, 3).json()
        store=client.app.state.store
        store.add('profiles', {'id':'voice-test','reference_id':'ref','checkpoint_id':'fixture','speed':1})
        client.put('/api/live/settings',json={'alert_sound_id':sound['id'],'default_profile_id':'voice-test'})
        client.put('/api/live/queue/settings',json={'review_mode':'off','paused':True,'display_seconds':2,'cooldown_seconds':1})
        queue=client.app.state.live_queue
        events=[]
        async def publish(event): events.append(event)
        async def speak(_): return {'audio_url':'/api/audio/voice.wav','duration':6,'sample_rate':24000}
        async def no_wait(_): pass
        client.app.state.events.publish=publish
        queue.speak,queue.sleep=speak,no_wait
        item=client.post('/api/donations',json={'user':'Nova','text':'Hello','amount':2,'currency':'GBP'}).json()
        client.post('/api/live/queue/resume')
        client.portal.call(wait_until,lambda:queue.find(item['id'])['status']=='delivered')
        audio=next(event for event in events if event['type']=='donation_audio')
        assert (datetime.fromisoformat(audio['expires_at'])-datetime.fromisoformat(audio['delivered_at'])).total_seconds() >= 9
        assert (datetime.fromisoformat(audio['next_at'])-datetime.fromisoformat(audio['expires_at'])).total_seconds() == 1


def test_removed_sound_blocks_applying_a_preset_that_still_uses_it(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        sound=upload(client).json()
        settings=client.get('/api/processing-presets').json()['current']
        settings['filters']['alert_sound_id']=sound['id']
        settings['review']['mode']='off'
        settings['analysis']['enabled']=False
        settings['speech']['mode']='natural'
        created=client.post('/api/processing-presets',json={'name':'Sound preset','settings':settings})
        assert created.status_code==201
        preset=next(item for item in created.json()['presets'] if item['name']=='Sound preset')
        assert client.delete(f"/api/live/sounds/{sound['id']}").status_code==200
        assert client.post(f"/api/processing-presets/{preset['id']}/apply").status_code==409

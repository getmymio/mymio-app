import asyncio
import sqlite3
from threading import Event
from uuid import uuid4
from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart.live_audio import expire_clips, register_render
from mymio_heart.schemas import SynthesisRequest
from starlette.requests import Request
from fastapi import HTTPException


def render(store):
    identifier = uuid4().hex
    store.file('audio', identifier, 'wav').write_bytes(b'isolated test')
    return {'id':identifier, 'audio_url':f'/api/audio/{identifier}.wav', 'sample_rate':24000, 'duration':1}


def test_retention_is_opt_in_and_never_removes_kept_studio_or_older_audio(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        kept, expired, studio = [render(store) for _ in range(3)]
        register_render(store,'first',kept,'Nova')
        register_render(store,'second',expired,'Mira')
        with sqlite3.connect(store.root/'live-audio.sqlite3') as db:
            db.execute("UPDATE clips SET created=0")
        assert expire_clips(store,0)==0
        assert client.put('/api/live/audio-library/'+kept['id'],json={'kept':True}).json()['sender']=='Nova'
        assert expire_clips(store,1)==1
        assert store.file('audio',kept['id'],'wav').is_file() and store.file('audio',studio['id'],'wav').is_file()
        assert not store.file('audio',expired['id'],'wav').exists()
        assert client.put('/api/live/audio-library/'+studio['id'],json={'kept':True}).status_code==404
        assert [row['id'] for row in client.get('/api/live/audio-library').json()['items']]==[kept['id']]
        assert client.put('/api/live/queue/settings',json={'prepare_next':True,'audio_retention_days':7}).is_success
        old_client = client.put('/api/live/queue/settings',json={'paused':True}).json()
        assert old_client['prepare_next'] and old_client['audio_retention_days']==7


async def until(test):
    async with asyncio.timeout(6):
        while not test():
            await asyncio.sleep(.01)


def submit_voice_alert(client, text, *, approve=True):
    item = client.post('/api/donations', json={'user':'Test viewer', 'text':text, 'amount':1, 'profile_id':'v'}).json()
    if approve:
        assert client.post(f"/api/live/queue/{item['id']}/approve").is_success
    return item['id']


def generation(client, **changes):
    url = '/api/live/queue?view=operator'
    response = (client.put('/api/live/queue/generation?view=operator', json=changes) if changes else client.get(url))
    assert response.is_success
    return response.json()['generation']


def test_generation_can_finish_the_current_alert_during_playback_pause_and_hold_next(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        queue, store = client.app.state.live_queue, client.app.state.store
        store.add('profiles', {'id':'v', 'reference_id':'r', 'checkpoint_id':'c', 'speed':1})
        store.data['speech_expression_settings'] = {'enabled':False}
        client.put('/api/live/queue/settings', json={'review_mode':'manual', 'paused':True, 'cooldown_seconds':0})
        generation(client, generate_while_paused=True)
        entered, release = asyncio.Event(), asyncio.Event()
        calls, published = [], []

        async def speak(request):
            calls.append(request.text)
            if len(calls) == 1:
                entered.set()
                await release.wait()
            return render(store)

        async def publish(packet):
            published.append(packet)

        queue.speak, queue.events.publish = speak, publish
        queue.sleep = lambda _: asyncio.sleep(0)
        first = submit_voice_alert(client, 'First')
        client.portal.call(entered.wait)
        second = submit_voice_alert(client, 'Second')
        held = submit_voice_alert(client, 'Needs review', approve=False)
        current = generation(client, generation_paused=True)
        assert current['active_id'] == first and current['waiting_ids'] == [second]

        client.portal.call(release.set)
        client.portal.call(until, lambda: first in queue.prepared_readings)
        assert generation(client)['ready_ids'] == [first]
        assert client.get('/api/live/queue?view=summary').json()['generation'] == {
            'active':False, 'ready_count':1, 'waiting_count':1}
        assert not any(packet['type'] == 'donation_audio' for packet in published)
        assert client.post('/api/live/queue/resume').is_success
        client.portal.call(until, lambda: queue.find(second)['delivery_phase'] == 'waiting_generation')
        assert [packet['id'] for packet in published if packet['type'] == 'donation_audio'] == [first]
        assert len(calls) == 1 and queue.find(held)['status'] == 'held'
        generation(client, generation_paused=False)
        client.portal.call(until, lambda: queue.find(second)['status'] == 'delivered')
        assert calls == ['First', 'Second']
        assert [packet['id'] for packet in published if packet['type'] == 'donation_audio'] == [first, second]


def test_prepared_paused_audio_obeys_watermark_hold_and_shutdown(tmp_path, monkeypatch):
    from mymio_heart import live_queue
    monkeypatch.setattr(live_queue, 'PAUSED_AUDIO_WATERMARK_BYTES', 1)
    with TestClient(create_app(tmp_path)) as client:
        queue, store = client.app.state.live_queue, client.app.state.store
        store.add('profiles', {'id':'v', 'reference_id':'r', 'checkpoint_id':'c', 'speed':1})
        store.data['speech_expression_settings'] = {'enabled':False}
        client.put('/api/live/queue/settings', json={'review_mode':'off', 'paused':True})
        generation(client, generate_while_paused=True)
        calls = []

        async def speak(request):
            calls.append(request.text)
            return render(store)

        queue.speak = speak
        first, second = [submit_voice_alert(client, text, approve=False) for text in ('First', 'Second')]
        client.portal.call(until, lambda: first in queue.prepared_readings)
        current = generation(client)
        assert current['buffer_full'] and current['waiting_ids'] == [second] and calls == ['First']
        first_id = queue.prepared_readings[first][1].result['id']
        held = client.post(f'/api/live/queue/{first}/hold?view=operator').json()
        assert held['status'] == 'held' and held['reviewed_by'] is None
        assert not store.file('audio', first_id, 'wav').exists()
        client.portal.call(until, lambda: second in queue.prepared_readings)
        assert generation(client)['ready_ids'] == [second]
        assert len(store.data['donations']) == 2
        assert not client.get('/api/live/audio-library').json()['items']
    assert not list((tmp_path/'audio').glob('*.wav'))


def test_holding_a_reviewing_alert_keeps_the_analysis_result_without_approving_it(tmp_path, monkeypatch):
    from mymio_heart import donation_flow
    with TestClient(create_app(tmp_path)) as client:
        queue, store = client.app.state.live_queue, client.app.state.store
        entered, release = asyncio.Event(), asyncio.Event()

        def begin_analysis(_store, item, *_args, **_kwargs):
            return {**item, 'status':'reviewing', '_analysis_pending':True}

        async def prepare(_store, _item):
            entered.set()
            await release.wait()
            return {'text':'Prepared text', '_analysis_pending':False}

        monkeypatch.setattr(donation_flow, 'begin_analysis', begin_analysis)
        monkeypatch.setattr(donation_flow, 'prepare_alert', prepare)
        item = client.post('/api/donations', json={'user':'Test viewer', 'text':'Needs prep', 'amount':1}).json()
        identifier = item['id']
        client.portal.call(entered.wait)
        try:
            held = client.post(f'/api/live/queue/{identifier}/hold?view=operator').json()
            assert held['status'] == 'held' and held['_analysis_pending']
            assert client.post(f'/api/live/queue/{identifier}/approve').status_code == 409
        finally:
            client.portal.call(release.set)
        client.portal.call(until, lambda: not queue.find(identifier)['_analysis_pending'])
        assert queue.find(identifier)['status'] == 'held'
        assert queue.find(identifier)['text'] == 'Prepared text'
        assert len(store.data['donations']) == 1


@pytest.mark.parametrize(('action', 'status'), [('hold', 'held'), ('reject', 'rejected')])
def test_pending_moderation_can_stop_publication_during_generation(tmp_path, action, status):
    with TestClient(create_app(tmp_path)) as client:
        queue, store = client.app.state.live_queue, client.app.state.store
        store.add('profiles', {'id':'v', 'reference_id':'r', 'checkpoint_id':'c', 'speed':1})
        store.data['speech_expression_settings'] = {'enabled':False}
        client.put('/api/live/queue/settings', json={'review_mode':'off', 'cooldown_seconds':0})
        entered, release = asyncio.Event(), asyncio.Event()
        clips = []

        async def speak(_request):
            entered.set()
            await release.wait()
            clip = render(store)
            clips.append(clip)
            return clip

        queue.speak = speak
        identifier = submit_voice_alert(client, 'Waiting for speech', approve=False)
        client.portal.call(asyncio.wait_for, entered.wait(), 4)
        try:
            assert generation(client)['active_id'] == identifier
            acted = client.post(f'/api/live/queue/{identifier}/{action}?view=operator')
            assert acted.is_success and acted.json()['status'] == status
            assert len(store.data['donations']) == 1
        finally:
            client.portal.call(release.set)
        client.portal.call(until, lambda: clips and not store.file('audio', clips[0]['id'], 'wav').exists())
        assert not queue.find(identifier).get('delivered_at')
        assert not client.get('/api/live/audio-library').json()['items']


def test_generation_controls_keep_other_settings_and_survive_restart(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        initial = {'paused':True, 'review_mode':'manual', 'cooldown_seconds':11, 'prepare_next':True}
        assert client.put('/api/live/queue/settings', json=initial).is_success
        generation(client, generate_while_paused=True, generation_paused=True)
        confirmed = client.get('/api/live/queue/settings').json()
        assert all(confirmed[key] == value for key, value in initial.items())
        saved = client.put('/api/live/queue/settings', json={'review_mode':'manual', 'cooldown_seconds':8}).json()
        assert saved['paused'] and saved['prepare_next'] and saved['generate_while_paused'] and saved['generation_paused']
        assert client.put('/api/live/queue/generation', json={'generation_paused':'yes'}).status_code == 422
    with TestClient(create_app(tmp_path)) as client:
        assert client.get('/api/live/queue/settings').json() == saved


def test_private_preview_disconnect_releases_engine_before_next_reading(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        started, cancelled = Event(), Event()
        def slow(**kwargs):
            started.set()
            assert kwargs['cancelled'].wait(4)
            cancelled.set()
            raise ValueError('Stopped')
        client.app.state.engine.synthesize=slow
        endpoint=next(r.endpoint for r in client.app.routes if getattr(r,'path',None)=='/api/synthesize')
        async def scenario():
            async def receive():
                await until(started.is_set)
                return {'type':'http.disconnect'}
            request=Request({'type':'http','method':'POST','path':'/api/synthesize','headers':[]},receive)
            with pytest.raises(HTTPException,match='499'):
                await endpoint(SynthesisRequest(text='First',reference_id='r',checkpoint_id='c'),request,True)
            assert cancelled.is_set() and not client.app.state.engine_access.locked()
        client.portal.call(scenario)


def test_private_http_preview_completes_while_browser_is_connected(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store=client.app.state.store
        client.app.state.engine.synthesize=lambda **kwargs:render(store)
        response=client.post('/api/synthesize?cancel_on_disconnect=true',
                             json={'text':'Ready','checkpoint_id':'test','reference_id':'test'})
        assert response.status_code==200
        assert client.get(response.json()['audio_url']).is_success


def test_unpublished_render_is_removed_if_heart_stops_while_scene_is_paused(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        queue=client.app.state.live_queue
        store=client.app.state.store
        store.add('profiles',{'id':'v','reference_id':'r','checkpoint_id':'c','speed':1})
        store.data['speech_expression_settings']={'enabled':False}
        client.put('/api/live/queue/settings',json={'review_mode':'off'})
        async def speak(_request):
            queue.scene_policy=lambda:{'paused':True}
            return render(store)
        queue.speak=speak
        item=client.post('/api/donations',json={'user':'test','text':'Private','amount':1,'profile_id':'v'}).json()
        client.portal.call(until,lambda:queue.find(item['id']).get('delivery_phase')=='waiting_scene')
        assert list((tmp_path/'audio').glob('*.wav'))
    assert not list((tmp_path/'audio').glob('*.wav'))


@pytest.mark.parametrize('action',['deliver','reject','pause','scene','profile-change','recorded-performance','rename','unreviewed','disabled',
                                   'training','parked-training','stale-training'])
def test_one_approved_reading_may_overlap_display_but_never_publish_early(tmp_path, action):
    with TestClient(create_app(tmp_path)) as client:
        queue=client.app.state.live_queue
        store=client.app.state.store
        store.add('profiles',{'id':'v','reference_id':'r','checkpoint_id':'c','speed':1})
        if action == 'recorded-performance':
            store.add('references', {'id': 'r', 'transcript': 'Fixture'})
        store.data['speech_expression_settings']={'enabled':False}
        client.put('/api/live/queue/settings',json={'paused':True,'review_mode':'off' if action=='unreviewed' else 'manual',
                   'cooldown_seconds':0,'prepare_next':action!='disabled'})
        display, waiting, calls, events = asyncio.Event(), [], [], []
        rendered_urls = []
        async def speak(request):
            calls.append((request.text,request.speed))
            result = render(store)
            rendered_urls.append(result['audio_url'])
            return result
        async def sleep(_seconds):
            if not waiting:
                waiting.append(True)
                await display.wait()
        async def publish(event):
            events.append(event)
        queue.speak,queue.sleep,queue.events.publish=speak,sleep,publish
        def submit(text):
            item=client.post('/api/donations',json={'user':'test','text':text,'amount':1,'profile_id':'v'}).json()
            if action!='unreviewed':
                client.post(f'/api/live/queue/{item["id"]}/approve')
            return item['id']
        first=submit('First')
        client.post('/api/live/queue/resume')
        client.portal.call(until,lambda:waiting)
        second=submit('Second')
        third=submit('Third')
        if action in ('unreviewed','disabled'):
            client.portal.call(asyncio.sleep,.05)
            assert calls==[('First',1)]
        else:
            client.portal.call(until,lambda:len(calls)==2)
            assert queue.find(second)['status']=='queued'
            assert [e['id'] for e in events if e['type']=='donation_audio']==[first]
            assert calls==[('First',1),('Second',1)]
        if action=='reject':
            client.post(f'/api/live/queue/{second}/reject')
        if action in ('pause','parked-training'):
            client.post('/api/live/queue/pause')
            client.portal.call(until,lambda:queue.ahead_task is None)
            if action == 'pause':
                client.post('/api/live/queue/resume')
        if action=='scene':
            queue.scene_policy=lambda:{'paused':True}
            client.portal.call(queue.wake)
            client.portal.call(until,lambda:queue.ahead_task is None)
            queue.scene_policy=lambda:{'paused':False}
            client.portal.call(queue.wake)
        if action=='profile-change':
            store.data['profiles'][0]['speed']=1.5
        if action == 'recorded-performance':
            assert client.patch('/api/references/r', json={'preserve_performance': True}).is_success
        if action=='rename':
            store.data['profiles'][0]['name']='New library name'
        if 'training' in action:
            job = {'id':'training', 'kind':'training', 'status':'running'}
            store.data['jobs'].append(job)
            if action == 'stale-training':
                store.data['profiles'][0]['speed'] = 1.5
            if action == 'parked-training':
                client.post('/api/live/queue/resume')
        client.portal.call(display.set)
        if 'training' in action:
            if action == 'stale-training':
                client.portal.call(until, lambda: queue.find(second).get('delivery_phase') == 'waiting_training')
                assert not any(e.get('id') == second and e['type'] == 'donation_audio' for e in events)
            else:
                client.portal.call(until,lambda:queue.find(second)['status']=='delivered')
                assert queue.find(second)['_audio_timing']['prepared_ahead']
            assert calls==[('First',1),('Second',1)]
            job['status'] = 'complete'
            client.portal.call(queue.wake)
        client.portal.call(until,lambda:queue.find(third)['status']=='delivered')
        assert [e['id'] for e in events if e['type']=='donation_audio']==([first,third] if action=='reject' else [first,second,third])
        assert len(client.get('/api/live/audio-library').json()['items'])==(2 if action=='reject' else 3)
        if action in ('deliver','rename','pause','scene','training','parked-training'):
            assert calls==[('First',1),('Second',1),('Third',1)]
            assert queue.find(second)['_audio_timing']['prepared_ahead']
        if action in ('profile-change','stale-training'):
            assert ('Second',1.5) in calls
        if action == 'recorded-performance':
            assert calls == [('First',1),('Second',1),('Second',1),('Third',1)]
            # A reference edit can wake the worker before the first alert ends.
            # Only the regenerated take may reach the output, regardless of timing.
            assert [e['audio_url'] for e in events if e['type']=='donation_audio' and e['id']==second] == [rendered_urls[2]]
        assert len(list((tmp_path/'audio').glob('*.wav')))==(2 if action=='reject' else 3)

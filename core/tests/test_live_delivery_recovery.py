import asyncio
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from fastapi.testclient import TestClient

from mymio_heart import live_queue, playback_receipts
from mymio_heart.app import create_app


async def prepare_test_reading(store, item):
    segment = {"text": live_queue.speech_wording(item)}
    plan = {"source": "off", "segments": [segment], "render_segments": [segment]}
    return plan, plan, SimpleNamespace(align_words=False, generation=None)


async def wait_until(predicate):
    async with asyncio.timeout(3):
        while not predicate():
            await asyncio.sleep(.01)


def test_recover_active_approved_voice_and_keep_legacy_events(tmp_path, monkeypatch):
    async def render(payload):
        return {"audio_url": "/api/audio/test.wav", "duration": .5}

    monkeypatch.setattr(live_queue, "_prepare_speech", prepare_test_reading)
    with TestClient(create_app(tmp_path)) as client:
        queue = client.app.state.live_queue
        queue.speak = render
        client.put("/api/live/queue/settings", json={"review_mode": "manual"})
        setting = client.put("/api/live/playback/source", json={"enabled": True}).json()
        headers = {"Authorization": "Bearer "+setting['source_token']}
        with client.websocket_connect('/ws/events') as legacy, client.websocket_connect('/ws/events?delivery=2') as modern:
            assert legacy.receive_json()['version'] == 1
            assert modern.receive_json()['version'] == 2
            item = client.post("/api/donations", json={"user":"Ada","text":"Cześć","amount":2}).json()
            assert client.post(f"/api/live/queue/{item['id']}/approve").is_success
            client.portal.call(wait_until, client.app.state.events.active_delivery)
            frame = modern.receive_json()
            while frame['type'] != 'live_delivery':
                assert frame['type'] not in ('donation','donation_audio')
                frame=modern.receive_json()
            row = legacy.receive_json()
            while row['type'] != 'donation':
                row = legacy.receive_json()
            assert row['donation'] == frame['donation']
            assert legacy.receive_json() == frame['outcome']
        assert frame['outcome']['audio_url'] == '/api/audio/test.wav'
        with client.websocket_connect('/ws/events?delivery=2') as restored:
            assert restored.receive_json()['active_delivery'] == frame
        attempt = {'alert_id':item['id'], 'delivery':frame['donation']['delivered_at']}
        assert client.post('/api/live/playback/resume',json=attempt).status_code == 403
        def may_play():
            return client.post('/api/live/playback/resume', headers=headers,json=attempt).json()['play']
        assert may_play()
        body={**attempt,'instance':'aaaaaaaa-1111-2222-3333-444444444444','state':'blocked','muted':False,'sequence':1}
        assert client.post('/api/live/playback/receipts', headers=headers,json=body).is_success
        assert may_play()
        body.update(instance='bbbbbbbb-1111-2222-3333-444444444444',state='playing')
        assert client.post('/api/live/playback/receipts',headers=headers,json=body).is_success
        assert not may_play()
        assert client.post('/api/live/playback/receipts',headers=headers,json={**body,'sequence':2,'state':'ended'}).is_success
        assert not may_play()
        past=(datetime.now(timezone.utc)-timedelta(seconds=1)).isoformat()
        client.app.state.events.current_delivery['donation']['expires_at']=past
        with client.websocket_connect('/ws/events?delivery=2') as reopened:
            assert 'active_delivery' not in reopened.receive_json()


def test_reject_prepared_alert_behind_scene_hold_and_deliver_next(tmp_path, monkeypatch):
    gate, did_start = asyncio.Event(), asyncio.Event()
    async def render(payload):
        did_start.set()
        await gate.wait()
        return {"audio_url": "/api/audio/test.wav", "duration": .1}

    monkeypatch.setattr(live_queue, '_prepare_speech', prepare_test_reading)
    with TestClient(create_app(tmp_path)) as client:
        queue=client.app.state.live_queue
        queue.speak=render
        client.put('/api/live/queue/settings',json={'review_mode':'off'})
        def tip(text):
            return client.post('/api/donations',json={'user':'Ada','text':text,'amount':2}).json()['id']
        first=tip('Held in the scene')
        client.portal.call(wait_until, did_start.is_set)
        client.post('/api/live/queue/pause')
        client.portal.call(gate.set)
        client.portal.call(wait_until, lambda: queue.find(first).get('delivery_phase') == 'waiting_scene')
        assert client.post(f'/api/live/queue/{first}/reject').json()['status']=='rejected'
        assert client.app.state.events.active_delivery() is None
        second=tip('Next voice')
        client.post('/api/live/queue/resume')
        client.portal.call(wait_until, lambda: (client.app.state.events.active_delivery() or {}).get('donation', {}).get('id') == second)


def test_existing_receipts_upgrade_and_reloaded_blocked_source_reports_failure(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store=client.app.state.store
        token=client.put('/api/live/playback/source',json={'enabled':True}).json()['source_token']
        row={'id':'prior','status':'delivered','audio_status':'ready','delivered_at':'attempt','_playback_source':playback_receipts.source_config(store)['version']}
        store.data['live_alerts'].append(row)
        with closing(sqlite3.connect(playback_receipts.receipt_file(store))) as db, db:
            db.execute('CREATE TABLE receipts(alert_id TEXT,delivery TEXT,instance TEXT,seq INTEGER,state TEXT,muted INTEGER,at TEXT,UNIQUE(alert_id,delivery))')
            db.execute("INSERT INTO receipts VALUES ('prior','attempt','original',3,'blocked',0,'now')")
        def recorded():
            return playback_receipts.operator_receipts(store,[row])[('prior','attempt')]
        assert recorded()['state']=='blocked'
        body={'alert_id':'prior','delivery':'attempt','instance':'aaaaaaaa-1111-2222-3333-444444444444','state':'failed','muted':False,'sequence':1,'reason':'expired','intro_skipped':True}
        assert client.post('/api/live/playback/receipts',headers={'Authorization':'Bearer '+token},json=body).is_success
        receipt=recorded()
        assert receipt['state']=='failed' and receipt['reason']=='expired' and receipt['intro_skipped']

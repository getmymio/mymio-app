import json
import pytest
from fastapi.testclient import TestClient
from mymio_heart.app import create_app
from mymio_heart.overlay_artwork import OverlayArtwork
from mymio_heart.streamer import WidgetFeed, widget_snapshot


def test_widgets_follow_contributions_and_public_delivery_separately(tmp_path):
    with TestClient(create_app(tmp_path)) as api:
        api.put('/api/live/queue/settings', json={'paused':True,'review_mode':'manual'}).raise_for_status()
        goal=api.post('/api/streamer/goals', json={'name':'Mic','currency':'PLN','target_amount':100}).json()
        with (api.websocket_connect('/ws/widgets?kind=recent') as recent,
              api.websocket_connect('/ws/widgets?kind=total&currency=PLN') as total,
              api.websocket_connect('/ws/widgets?kind=goal&id='+goal['id']) as progress):
            assert recent.receive_json()=={'type':'widget','value':{'recent':None}}
            assert total.receive_json()['value']=={'currency':'PLN','amount':0}
            assert progress.receive_json()['value']['goal']['current_amount']==0
            payload={'user':'Ada','text':'PRIVATE spoken message','amount':4,'currency':'PLN','is_test':False}
            row=api.post('/api/donations',json=payload).json()
            assert row['status']=='held'
            assert total.receive_json()['value']=={'currency':'PLN','amount':4}
            assert progress.receive_json()['value']['goal']['current_amount']==4
            assert api.get('/api/streamer/widget?kind=recent').json()=={'recent':None}
            api.post('/api/live/queue/'+row['id']+'/reject').raise_for_status()
            api.post('/api/donations',json={**payload,'is_test':True}).raise_for_status()
            row=api.post('/api/donations',json={**payload,'user':'Visible donor'}).json()
            api.post('/api/live/queue/'+row['id']+'/approve').raise_for_status()
            api.put('/api/live/queue/settings',json={'paused':False,'review_mode':'manual'}).raise_for_status()
            assert recent.receive_json()['value']=={'recent':{'user':'Visible donor','amount':4,'currency':'PLN'}}
            assert api.get('/api/streamer/widget?kind=total&currency=PLN').json()['amount']==8
            api.delete('/api/streamer/goals/'+goal['id']).raise_for_status()
            # Depending on when a peer reads, it may receive the contribution update first.
            while progress.receive_json()['value']['goal'] is not None:
                pass
        assert not api.app.state.events.widgets.subscribers
        with api.websocket_connect('/ws/widgets?kind=recent') as reconnect:
            assert reconnect.receive_json()['value']['recent']['user']=='Visible donor'
        assert api.get('/api/streamer/widget?kind=total&currency=invalid').status_code==400


def test_latest_supporter_follows_airtime_after_late_approval():
    class FakeStore:
        data = {'donations': []}
    store = FakeStore()
    real = {'source': 'streamlabs', 'currency': 'PLN', 'amount': 4, 'status': 'delivered'}
    store.data['donations'] = [
        {**real, 'user': 'Approved later', 'status': 'delivering', 'delivery_phase': 'displaying',
         'delivered_at': '2026-11-21T10:23:00+01:00'},
        {**real, 'user': 'Already aired', 'delivered_at': '2026-11-21T09:22:00Z'},
        {**real, 'user': 'Rejected', 'status': 'rejected', 'created_at': '2026-11-21T09:30:00Z'},
    ]
    assert widget_snapshot(store, ('recent', ''))['recent']['user'] == 'Approved later'


def test_restarting_during_display_keeps_public_supporter_while_reapproval_is_pending(tmp_path):
    public = {'user': 'Already on air', 'amount': 7, 'currency': 'PLN'}
    with TestClient(create_app(tmp_path)) as api:
        api.put('/api/live/queue/settings', json={'review_mode': 'manual', 'display_seconds': 100}).raise_for_status()
        donation = api.post('/api/donations', json={**public, 'text': 'Aired once', 'is_test': False}).json()
        with api.websocket_connect('/ws/widgets?kind=recent') as recent:
            assert recent.receive_json()['value'] == {'recent': None}
            api.post(f"/api/live/queue/{donation['id']}/approve").raise_for_status()
            assert recent.receive_json()['value'] == {'recent': public}

    with TestClient(create_app(tmp_path)) as api:
        assert api.app.state.live_queue.find(donation['id'])['status'] == 'held'
        api.post(f"/api/live/queue/{donation['id']}/reject").raise_for_status()
        api.post('/api/donations', json={**public, 'user': 'Private', 'text': 'Awaiting approval', 'is_test': False}).raise_for_status()
        assert api.get('/api/streamer/widget?kind=recent').json() == {'recent': public}
        with api.websocket_connect('/ws/widgets?kind=recent') as recent:
            assert recent.receive_json()['value'] == {'recent': public}


def test_approval_after_arrival_history_eviction_updates_public_supporter(tmp_path):
    public = {'user': 'Long-held supporter', 'amount': 5, 'currency': 'PLN'}
    with TestClient(create_app(tmp_path)) as api:
        api.put('/api/live/queue/settings', json={'review_mode': 'manual'}).raise_for_status()
        pending = api.post('/api/donations', json={**public, 'text': 'Late approval', 'is_test': False}).json()
        store = api.app.state.store
        # Fill the retained arrival history in one fixture write. The high-level
        # receive endpoint triggers eviction while the held alert stays in the queue.
        with store.lock:
            for n in range(499):
                store.data['donations'].append({'id': f'old{n}', 'is_test': True, 'amount': 1})
            store.save()
        api.post('/api/donations', json={**public, 'text': 'Test', 'is_test': True}).raise_for_status()
        assert len(store.data['donations']) == 500
        assert all(row['id'] != pending['id'] for row in store.data['donations'])
        api.post(f"/api/live/queue/{pending['id']}/approve").raise_for_status()
        with api.websocket_connect('/ws/events?delivery=2') as live:
            frame = live.receive_json()
            while not (frame.get('active_delivery') or frame['type'] == 'live_delivery'):
                frame = live.receive_json()
            assert (frame.get('active_delivery') or frame)['donation']['id'] == pending['id']
        assert api.get('/api/streamer/widget?kind=recent').json() == {'recent': public}


def test_upgrade_recovers_formerly_aired_legacy_alert_without_publishing_private_rows(tmp_path):
    from mymio_heart.storage import Store
    store = Store(tmp_path)
    common = {'source': 'streamlabs', 'amount': 3, 'currency': 'PLN', 'created_at': '2026-11-21T10:00:00Z'}
    store.data['donations'] = [
        {**common, 'id': 'aired', 'user': 'Public', 'status': 'held', 'delivery_phase': 'interrupted',
         'delivered_at': '2026-11-21T10:02:00Z'},
        {**common, 'id': 'held', 'user': 'Still private', 'status': 'held', 'delivery_phase': 'interrupted'},
        {**common, 'id': 'test', 'user': 'Sandbox', 'status': 'delivered', 'source': 'sandbox',
         'delivered_at': '2026-11-21T11:00:00Z'},
        {**common, 'id': 'reply', 'user': 'Bot', 'status': 'delivered', 'kind': 'reply',
         'delivered_at': '2026-11-21T12:00:00Z'},
    ]
    store.save()
    with TestClient(create_app(tmp_path)) as api:
        latest = {'user': 'Public', 'amount': 3, 'currency': 'PLN'}
        assert api.get('/api/streamer/widget?kind=recent').json() == {'recent': latest}
        assert api.app.state.store.data['live_latest_supporter'] == latest


def test_failed_release_transaction_keeps_latest_supporter_private(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as api:
        api.put('/api/live/queue/settings', json={'review_mode': 'manual', 'paused': True}).raise_for_status()
        row = api.post('/api/donations', json={'user': 'Private', 'amount': 4, 'text': 'Do not show yet',
                                               'currency': 'PLN', 'is_test': False}).json()
        queue = api.app.state.live_queue
        api.post(f"/api/live/queue/{row['id']}/approve").raise_for_status()
        queue.transition(row['id'], status='delivering', delivery_phase='preparing')
        def fail_save():
            raise OSError('Storage unavailable')
        with monkeypatch.context() as patch:
            patch.setattr(queue.store, 'save', fail_save)
            with pytest.raises(OSError):
                queue.transition(row['id'], delivery_phase='displaying', delivered_at='2026-11-21T09:00:00Z')
        assert queue.find(row['id'])['delivery_phase'] == 'preparing'
        assert api.get('/api/streamer/widget?kind=recent').json() == {'recent': None}


def test_slow_widgets_keep_only_latest_matching_snapshot():
    class FakeStore:
        data={'donations':[]}
    store=FakeStore()
    feed=WidgetFeed(store)
    pln=feed.subscribe(('total','PLN'))
    usd=feed.subscribe(('total','USD'))
    usd.get_nowait()
    for _ in range(20):
        store.data['donations'].append({'source':'streamlabs','currency':'PLN','amount':2})
        feed.refresh('total')
    assert pln.qsize()==1 and pln.get_nowait()['value']['amount']==40
    assert usd.empty()


def test_connection_image_dictionary_handles_budget_reset_and_reconnect():
    a='data:image/png;base64,'+'a'*6100
    b='data:image/gif;base64,'+'b'*6100
    design={'custom_assets':[a,a],'background_asset':a}
    original={'type':'live_delivery','donation':{'appearance':design,'text':'Witam'}}
    encoder=OverlayArtwork(budget=10000)
    first=encoder.encode({'type':'connected','active_delivery':original})['active_delivery']
    assert first['artwork']==[a] and first['donation']['appearance']['custom_assets']==['mymio-art:0']*2
    repeat=encoder.encode(original)
    assert 'artwork' not in repeat and len(json.dumps(repeat))<180
    switch=encoder.encode({'type':'appearance','appearance':{'background_asset':b}})
    assert switch['artwork_reset'] and switch['artwork']==[b]
    assert encoder.encode(original)['artwork_reset']
    assert OverlayArtwork().encode(original)['artwork']==[a]
    assert design['custom_assets']==[a,a] and design['background_asset']==a

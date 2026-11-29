import json

from fastapi.testclient import TestClient

from mymio_heart import stream_widget_tools
from mymio_heart.app import create_app


DESKTOP = {'X-Mymio-Launchpad': '1', 'Origin': 'http://127.0.0.1:8765'}
COUNTDOWN = '/api/streamer/countdown'


def test_countdown_updates_obs_and_survives_restart(tmp_path, monkeypatch):
    seconds = [1_800_000_000.0]
    monkeypatch.setattr(stream_widget_tools, 'time', lambda: seconds[0])
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 50000)) as client:
        assert client.post(COUNTDOWN+'/start').status_code == 403
        initial = client.get(COUNTDOWN, headers=DESKTOP).json()['countdown']
        settings = {'revision': initial['revision'], 'title': 'Krótka przerwa', 'finish_text': 'Wracamy!', 'duration_seconds': 90}
        assert client.put(COUNTDOWN, headers=DESKTOP, json=settings).is_success
        assert client.put(COUNTDOWN, headers=DESKTOP, json=settings).status_code == 409

        with client.websocket_connect('/ws/widgets?kind=countdown', headers=DESKTOP) as obs:
            assert obs.receive_json()['value']['countdown']['duration_seconds'] == 90
            assert client.post(COUNTDOWN+'/start', headers=DESKTOP).is_success
            started = obs.receive_json()['value']['countdown']
            assert started['ends_at_ms'] == int(seconds[0]*1000)+90000
            assert client.post(COUNTDOWN+'/start', headers=DESKTOP).status_code == 409
            seconds[0] += 31.25
            assert client.post(COUNTDOWN+'/pause', headers=DESKTOP).is_success
            paused = obs.receive_json()['value']['countdown']
            assert paused['paused_ms'] == 58750 and paused['ends_at_ms'] is None

        # Continue the same timer from the normal Launchpad command route.
        seconds[0] += 100
        with client.websocket_connect('/ws/launchpad', headers=DESKTOP) as ws:
            assert ws.receive_json()['state']['stream_tools']['countdown'] == paused
            ws.send_json({'type': 'command', 'id': 'resume-countdown', 'op': 'countdown_control', 'data': {'operation': 'resume'}})
            while (reply := ws.receive_json())['type'] != 'reply':
                pass
            assert reply['ok'] and reply['result']['countdown']['ends_at_ms'] == int(seconds[0]*1000)+58750

    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50000)) as restarted:
        persisted = restarted.get('/api/streamer/widget?kind=countdown').json()['countdown']
        assert persisted['title'] == 'Krótka przerwa'
        assert persisted['ends_at_ms'] == int(seconds[0]*1000)+58750
        assert restarted.post(COUNTDOWN+'/reset', headers=DESKTOP).json()['countdown']['ends_at_ms'] is None


def test_activity_overlay_receives_provider_events_and_only_safe_donation_fields(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, client=('127.0.0.1', 50000)) as client:
        assert client.get('/api/streamer/widget?kind=activity&id=999').status_code == 400
        with client.websocket_connect('/ws/widgets?kind=activity&id=3', headers=DESKTOP) as obs:
            assert obs.receive_json()['value']['activity'] == []
            app.state.store.data['donations'] = [
                {'id':'sent','user':'Approved tip','source':'streamlabs','amount':12,'currency':'GBP',
                 'status':'delivered','created_at':'2026-11-26T01:00:00Z','text':'private input'},
                {'id':'held','user':'Held tip','source':'streamlabs','amount':14,'currency':'GBP','status':'held','created_at':'2026-11-26T01:01:00Z'},
                {'id':'test','user':'Rehearsal','source':'local','amount':16,'currency':'GBP','is_test':True,
                 'status':'delivered','created_at':'2026-11-26T01:02:00Z'},
            ]
            async def ingest():
                app.state.integrations.receive('streamelements', {
                    'type':'message','topic':'channel.activities','room':'channel',
                    'data':{'type':'follower','provider':'kick','activityId':'follow-id','channel':'channel',
                            'createdAt':'2026-11-26T01:03:00Z','data':{'displayName':'New follower','providerId':'private-provider-id'}}})
            client.portal.call(ingest)
            frame = obs.receive_json()
            assert [row['user'] for row in frame['value']['activity']] == ['New follower', 'Approved tip']
            assert set(frame['value']['activity'][0]) == {'id','kind','platform','user','amount','currency','created_at'}
            assert 'private' not in json.dumps(frame)

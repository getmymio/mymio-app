import asyncio
from datetime import datetime, timezone
import json
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from mymio_heart import show_recap
from mymio_heart.show_highlights import DATA_KEY
from mymio_heart.storage import Store


API = '/api/production/show-recap'
SHOW = 'a' * 32
RECORDING = 'b' * 32
HEADERS = {'X-Mymio-Production-Tools': '1'}
START = 1_800_000_000


def date(offset):
    return datetime.fromtimestamp(START + offset, timezone.utc).isoformat()


def workspace(tmp_path, monkeypatch):
    app = FastAPI()
    app.include_router(show_recap.router)
    app.state.store = store = Store(tmp_path)
    store.data[DATA_KEY] = {'active': SHOW, 'shows': [{
        'id': SHOW, 'title': 'Community night', 'started_at': date(0), 'ended_at': date(120),
    }], 'markers': []}
    app.state.show_recap = show_recap.ShowRecapStore(app.state)
    clock = [START + 45.]
    monkeypatch.setattr(show_recap, 'time', lambda: clock[0])
    folder = tmp_path / 'studio-video' / 'sources' / RECORDING
    folder.mkdir(parents=True)
    (folder/'source.media').write_bytes(b'Test fixture.')
    (folder/'source.json').write_text(json.dumps({
        'id': RECORDING, 'name': 'OBS program', 'duration': 150.,
        'media_url': f'/api/studio/video/sources/{RECORDING}/media',
    }), encoding='utf-8')
    return app, clock


def test_recap_uses_only_live_counts_for_the_bound_platforms(tmp_path, monkeypatch):
    app, clock = workspace(tmp_path, monkeypatch)
    recap = app.state.show_recap
    session = SimpleNamespace(owner='owner',video_id='video',chat_id='chat')
    kick_session = SimpleNamespace(user_id=8,scopes={'channel:read'})

    async def twitch(command, _):
        assert command=='twitch_stream'
        return {'stream':{'live': True,'viewer_count': 41}}

    async def kick(active, method, path, query):
        assert active is kick_session and method=='GET' and path=='/channels' and query['broadcaster_user_id']==8
        return {'data':[{'broadcaster_user_id': 7,'stream':{'is_live':True,'viewer_count':500}},
                        {'broadcaster_user_id': 8,'stream':{'is_live':True,'viewer_count':29}}]}

    async def youtube(active, method, path, query):
        assert active is session and method=='GET' and path=='videos' and query['id']=='video'
        return {'items':[{'id':'video','snippet':{'channelId':'owner'},
            'liveStreamingDetails':{'actualStartTime':date(0),'concurrentViewers':'31'}}]}

    app.state.launchpad = SimpleNamespace(twitch=SimpleNamespace(status=lambda:{'capabilities':{'stream_preview':True}},execute=twitch),
        kick=SimpleNamespace(_current=lambda:kick_session,_api=kick),youtube=SimpleNamespace(_current=lambda:session,_api=youtube))
    asyncio.run(recap.sample_audience(SHOW))
    recap.flush()
    data=recap.detail(SHOW)
    assert data['audience_peaks']=={'twitch':41,'kick':29,'youtube':31}
    assert {(row['title'],row['show_seconds']) for row in data['events'] if row['kind']=='audience'}=={
        ('Twitch peak · 41 viewers',45.),('Kick peak · 29 viewers',45.),('YouTube peak · 31 viewers',45.)}


def test_recap_matches_recording_pauses_and_preserves_exact_marks(tmp_path, monkeypatch):
    app, clock = workspace(tmp_path, monkeypatch)
    recap = app.state.show_recap
    clock[0] = START - 10
    recap.recording_event('key', 'OBS_WEBSOCKET_OUTPUT_STARTED')
    clock[0] = START + 20
    recap.recording_event('key', 'OBS_WEBSOCKET_OUTPUT_PAUSED')
    clock[0] = START + 35
    recap.recording_event('key', 'OBS_WEBSOCKET_OUTPUT_RESUMED')
    clock[0] = START + 130
    recap.recording_event('key', 'OBS_WEBSOCKET_OUTPUT_STOPPED')
    recap.bind(RECORDING, 'key')
    app.state.store.data[DATA_KEY]['markers'] = [{
        'id': 'one', 'title': 'Marker with an exact clock', 'kind': 'manual', 'created_at': date(42),
        'show_id': SHOW, 'source_id': RECORDING, 'recording_seconds': 40., 'full_replay': False,
    }, {
        'id': 'two', 'title': 'During the pause', 'kind': 'manual', 'created_at': date(27),
        'show_id': SHOW, 'source_id': None, 'recording_seconds': None, 'full_replay': False,
    }]
    recap.add(SHOW, 'poll', 'vote', START + 45, {'title': 'Next map?', 'choices': [{'name':'Forest','votes':3}]})
    with TestClient(app, client=('127.0.0.1', 54124)) as client:
        response = client.get(f'{API}/{SHOW}').raise_for_status()
        assert response.headers['Cache-Control'] == 'no-store'
        data = response.json()
        assert [row['id'] for row in data['recordings']] == [RECORDING]
        assert [(row['title'], row['recordings']) for row in data['events']] == [
            ('During the pause', {}),
            ('Marker with an exact clock', {RECORDING: 40.}),
            ('Next map?', {RECORDING: 40.}),
        ]
        assert data['metrics']['polls'] == 1
        assert data['metrics']['chat_messages'] is None
        assert data['metrics']['sampled_dropped_frames'] is None


def test_aggregate_chat_tips_and_output_with_local_evidence(tmp_path, monkeypatch):
    app, clock = workspace(tmp_path, monkeypatch)
    recap = app.state.show_recap
    for i in range(5):
        row = {'id':str(i),'platform':'twitch','created_at':date(30+i),'text':'Do not retain this message','user':'Do not retain this viewer'}
        recap.chat(row)
        recap.chat(row)
    recap.chat({'id':'older','platform':'youtube','created_at':date(-2)})
    store = app.state.store
    store.data['donations'] = [
        {'id':'one','kind':'donation','created_at':date(15),'user':'A donor','amount':6.25,'currency':'PLN','is_test':False},
        {'id':'two','kind':'donation','created_at':date(-8),'user':'Before the show','amount':1,'currency':'USD','is_test':False},
        {'id':'three','kind':'donation','created_at':date(18),'user':'Test donor','amount':1,'currency':'USD','is_test':True},
    ]
    states = iter([
        {'status':'sending','duration_ms':90000,'dropped_frames':5},
        {'status':'reconnecting','duration_ms':105000,'dropped_frames':7},
        {'status':'sending','duration_ms':120000,'dropped_frames':9},
        {'status':'sending','duration_ms':10000,'dropped_frames':1},
    ])

    async def obs():
        return next(states)

    app.state.broadcast_outputs = SimpleNamespace(obs=obs, destinations=lambda: [])
    for index in range(4):
        clock[0] = START + 45 + 15 * index
        asyncio.run(recap.sample_outputs())
    report = recap.detail(SHOW)
    assert report['metrics'] == {'chat_messages':5,'tips':1,'polls':None,'output_changes':1,'sampled_dropped_frames':4}
    assert [row['kind'] for row in report['events']] == ['tip', 'chat', 'output']
    assert '6.25 PLN' in report['events'][0]['description']
    assert 'Do not retain' not in json.dumps(report)
    assert b'Do not retain' not in recap.path.read_bytes()
    assert 'reconnecting' in report['events'][-1]['title']


def test_checklist_is_persistent_idempotent_and_private(tmp_path, monkeypatch):
    app, _ = workspace(tmp_path, monkeypatch)
    with TestClient(app, client=('127.0.0.1', 54124)) as client:
        assert client.get(API).json()['shows'][0]['id'] == SHOW
        route = f'{API}/{SHOW}/checklist'
        payload = {'title': 'Review the intro', 'event_id':'highlight:one', 'origin':'inbox:one'}
        assert client.post(route,json=payload).status_code == 403
        item = client.post(route,headers=HEADERS,json=payload).raise_for_status().json()['checklist'][0]
        assert client.post(route,headers=HEADERS,json=payload).json()['checklist'] == [item]
        path = f'{route}/{item["id"]}'
        assert client.patch(path,headers=HEADERS,json={'done':True}).json()['checklist'][0]['done'] is True
        app.state.show_recap = show_recap.ShowRecapStore(app.state)
        assert client.get(f'{API}/{SHOW}').json()['checklist'][0]['done'] is True
        assert client.delete(path,headers=HEADERS).json()['checklist'] == []
    with TestClient(app, client=('192.0.2.10', 54124)) as remote:
        assert remote.get(API).status_code == 403
        assert remote.get(f'{API}/{SHOW}').status_code == 403


def test_can_match_imported_video_without_writing_to_the_recording(tmp_path, monkeypatch):
    app, _ = workspace(tmp_path, monkeypatch)
    app.state.store.data[DATA_KEY]['markers'] = [{
        'id':'some-mark','title':'Marked moment','created_at':date(25), 'show_id':SHOW,
        'source_id':None, 'recording_seconds':None,'full_replay':False,
    }]
    with TestClient(app, client=('127.0.0.1', 54124)) as client:
        path = f'{API}/{SHOW}'
        assert client.get(path).json()['events'][0]['recordings'] == {}
        candidate = {'source':RECORDING, 'show_at':10., 'media_at':5.}
        assert client.put(path+'/match',headers=HEADERS,json={**candidate,'media_at':151}).status_code == 422
        result = client.put(path+'/match',headers=HEADERS,json=candidate).raise_for_status().json()
        assert result['events'][0]['recordings'] == {RECORDING: 20.}
        assert result['matched_source'] == RECORDING

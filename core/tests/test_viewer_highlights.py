import json
from contextlib import asynccontextmanager
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from mymio_heart import viewer_highlights
from mymio_heart.storage import Store


BASE = viewer_highlights.BASE
CONTROL = {'X-Mymio-Production-Tools':'1'}
SOURCE = '1'*32


def client(tmp_path, host='127.0.0.1'):
    @asynccontextmanager
    async def current(app):
        app.state.obs = SimpleNamespace(status='connected')
        app.state.store = Store(tmp_path)
        app.state.viewer_highlights = viewer_highlights.ViewerHighlights(app.state)
        app.state.viewer_highlights.start()
        yield
        await app.state.viewer_highlights.close()

    app = FastAPI(lifespan=current)
    app.include_router(viewer_highlights.router)
    return TestClient(app,client=(host,49120))


def test_capture_review_trim_and_export_keep_request_and_original(tmp_path, monkeypatch):
    folder = tmp_path/'studio-video'/'sources'/SOURCE
    folder.mkdir(parents=True)
    (folder/'source.media').write_bytes(b'original')
    (folder/'source.json').write_text(json.dumps({'name':'review.mp4','duration':30}),encoding='utf-8')

    async def save(state, *, save):
        assert save
        return {'id':SOURCE,'duration':30}

    def encode(source,target,start,end,cancel):
        assert source == folder/'source.media'
        assert (start,end) == (9000,21000)
        assert not cancel.is_set()
        target.write_bytes(b'approved')

    monkeypatch.setattr(viewer_highlights,'open_replay',save)
    monkeypatch.setattr(viewer_highlights,'encode_selection',encode)
    monkeypatch.setattr(viewer_highlights,'encode_gif',encode)

    with client(tmp_path) as workspace:
        desk = workspace.app.state.viewer_highlights

        async def ready():
            await desk.job

        async def requested():
            return await desk.request(viewer='Kasia',event_id='reward:event-1')

        assert workspace.post(BASE).status_code == 403
        queued = workspace.portal.call(requested)
        assert queued['status'] == 'capturing'
        workspace.portal.call(ready)
        original = workspace.get(BASE).raise_for_status().json()['requests'][0]
        assert original['status'] == 'review' and 'event_id' not in original
        assert original['viewer'] == 'Kasia' and workspace.portal.call(requested)['id'] == original['id']
        assert workspace.get(original['preview']).content == b'original'
        path = f'{BASE}/{original["id"]}'
        assert workspace.get(path+'/download/mp4').status_code == 404
        assert workspace.post(path+'/export',headers=CONTROL,json={'format':'gif','start_ms':0,'end_ms':16000}).status_code == 422
        assert workspace.post(path+'/export',headers=CONTROL,json={'format':'mp4','start_ms':29000,'end_ms':31000}).status_code == 422
        for format in ('mp4','gif'):
            workspace.post(path+'/export',headers=CONTROL,json={'format':format,'start_ms':9000,'end_ms':21000}).raise_for_status()
            workspace.portal.call(ready)
            assert workspace.get(path+'/download/'+format).content == b'approved'
        assert workspace.get(original['preview']).content == b'original'
    with client(tmp_path) as workspace:
        records = workspace.get(BASE).json()['requests']
        assert len(records) == 1 and records[0]['status'] == 'ready'
        assert set(records[0]['exports']) == {'mp4','gif'}


def test_failed_replay_tells_viewer_what_to_fix_and_remote_cannot_access(tmp_path, monkeypatch):
    async def fail(state, *, save):
        raise HTTPException(409, 'Start the replay buffer before requesting a highlight.')

    monkeypatch.setattr(viewer_highlights, 'open_replay', fail)
    with client(tmp_path) as workspace:
        workspace.post(BASE,headers=CONTROL).raise_for_status()
        async def finished():
            await workspace.app.state.viewer_highlights.job
        workspace.portal.call(finished)
        [request] = workspace.get(BASE).json()['requests']
        assert request['status'] == 'failed' and 'Start the replay buffer' in request['message']
        assert workspace.delete(f'{BASE}/{request["id"]}',headers=CONTROL).json()['requests'] == []
    with client(tmp_path,'192.0.2.10') as remote:
        assert remote.get(BASE).status_code == 403

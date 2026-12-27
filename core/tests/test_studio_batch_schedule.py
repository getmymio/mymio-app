"""Exercise scheduled batches against a temporary archive and simulated channel."""
import asyncio
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import pytest

from mymio_heart import studio_clip_outbox as box
from mymio_heart.storage import Store

CHANNEL = 'example-channel'


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(box.publisher, 'status', lambda _: dict(connected=True, channel_id=CHANNEL))
    return Store(tmp_path)


def drafts(store, count, *, first_day=1, state='draft'):
    slots = []
    now = datetime.now(timezone.utc)
    with box.transaction(store) as db:
        for i in range(count):
            key = f'{i:032x}'
            path = box.archive._root(store)/key
            path.mkdir(parents=True)
            clip = path/'clip.mp4'
            clip.write_bytes(key.encode())
            fields = dict(title=f'Lesson {i}', source_name='Example', created_at=now.isoformat(), format='vertical')
            box.archive.atomic_json(path/'export.json', fields)
            box.put(db, dict(fields, id=key, revision=0, status=state, digest=box.digest(clip),
                             description='A short example', publish_at=None))
            slots.append(dict(id=key, revision=0, publish_at=(now+timedelta(days=first_day+i)).isoformat()))
    return slots


def request(slots, **kwargs):
    return box.Send(channel_id=CHANNEL, made_for_kids=False, items=slots,
                    **dict({'confirmed': True, 'approve_drafts': True}, **kwargs))


def test_474_drafts_require_explicit_approval_and_one_atomic_commit(store):
    slots = drafts(store, 474)
    for options in ({'confirmed':False}, {'approve_drafts':False}):
        with pytest.raises(HTTPException):
            box.enqueue(store, request(slots, **options))
    with pytest.raises(HTTPException):
        box.enqueue(store, request([*slots[:-1], dict(slots[-1], revision=2)]))
    assert {r['status'] for r in box.rows(store)} == {'draft'}
    box.enqueue(store, request(slots))
    saved = box.rows(store)
    assert len(saved)==474 and len({r['publish_at'] for r in saved})==474
    assert all(r['status']=='queued' and r['revision']==1 and r['privacy']=='private' for r in saved)
    with pytest.raises(HTTPException):
        box.enqueue(store, request(slots))
    assert box.rows(store)==saved


def test_bulk_confirmation_rejects_invalid_saved_metadata_before_queuing(store):
    slots = drafts(store, 2, state='approved')
    with box.transaction(store) as db:
        second = box.current(db, slots[1]['id'])
        second['description'] = 'ą'*2501
        box.put(db, second)
    with pytest.raises(HTTPException) as exc:
        box.enqueue(store, box.Send(channel_id=CHANNEL, confirmed=True, made_for_kids=False, items=slots))
    assert exc.value.status_code==422
    assert all(r['status']=='approved' for r in box.rows(store))


def test_earlier_slot_wakes_sleeping_worker_and_later_slot_survives_restart(store, monkeypatch):
    later, sooner = drafts(store, 2, first_day=8, state='approved')
    sooner['publish_at'] = (datetime.now(timezone.utc)+timedelta(hours=6)).isoformat()
    calls = []

    def send(_store, path, **params):
        calls.append(params['upload_id'])
        return dict(video_id='123', url='local', privacy='private', publish_at=params['publish_at'])

    monkeypatch.setattr(box.publisher, 'upload_video', send)
    monkeypatch.setattr(box.publisher, 'close', lambda _: None)
    enqueue = lambda slot: box.enqueue(store, box.Send(channel_id=CHANNEL, confirmed=True,
                                                      made_for_kids=False, items=[slot]))
    enqueue(later)
    assert box.Outbox(store).take() is None

    async def check():
        worker = box.Outbox(store)
        worker.start()
        try:
            await asyncio.sleep(.08)
            assert not calls
            enqueue(sooner)
            worker.start()
            for _ in range(200):
                if calls:
                    break
                await asyncio.sleep(.01)
            assert calls==[sooner['id']]
        finally:
            await asyncio.wait_for(worker.close(), 2)

    asyncio.run(check())
    assert next(r['status'] for r in box.rows(store) if r['id']==later['id'])=='queued'
    monkeypatch.setattr(box, 'datetime', clock_after(timedelta(days=2)))
    assert box.Outbox(store).take()['id']==later['id']


def clock_after(delta):
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime.now(tz)+delta
    return Clock


@pytest.mark.parametrize('code,reason', [(403,'quotaExceeded'),(400,'uploadLimitExceeded'),
                                         (403,'rateLimitExceeded'),(429,'')])
def test_quota_holds_whole_queue_across_restart_then_retries_in_order(store, monkeypatch, code, reason):
    slots = drafts(store, 2, state='approved')
    box.enqueue(store, box.Send(channel_id=CHANNEL, confirmed=True, made_for_kids=False, items=slots))

    def throttle(*a, **kw):
        box.publisher._check(code, {'error':{'errors':[{'reason':reason}]}})

    monkeypatch.setattr(box.publisher,'upload_video',throttle)
    worker = box.Outbox(store)
    worker.transfer(worker.take())
    assert all(r['status']=='queued' for r in box.rows(store))
    restarted = box.Outbox(store)
    assert restarted.take() is None
    first, second = reversed(box.rows(store))
    assert 'retry' in first['message'].lower()
    monkeypatch.setattr(box, 'datetime', clock_after(timedelta(hours=23)))
    assert restarted.take()['id']==first['id']


def test_cancel_deferred_upload_removes_it_from_the_plan(store, monkeypatch):
    slot, = drafts(store, 1, first_day=28)
    box.enqueue(store,request([slot]))
    worker = box.Outbox(store)
    req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(clip_outbox=worker)),
                          client=SimpleNamespace(host='127.0.0.1'), headers={'X-Mymio-YouTube':'1'})
    row = box.cancel(box.Version(id=slot['id'],revision=1),req)
    assert row['status']=='approved' and not row['publish_at']
    monkeypatch.setattr(box,'datetime',clock_after(timedelta(days=25)))
    assert worker.take() is None


def test_only_the_original_channel_unblocks_pending_uploads(store, monkeypatch):
    slots = drafts(store, 2, state='approved')
    box.enqueue(store, box.Send(channel_id=CHANNEL, confirmed=True, made_for_kids=False, items=slots))
    auth = dict(connected=False)
    monkeypatch.setattr(box.publisher, 'status', lambda _:auth)
    worker = box.Outbox(store)
    assert worker.take() is None
    rows = box.rows(store)
    assert all(r['status']=='queued' for r in rows)
    assert 'reconnect' in rows[-1]['message'].lower()
    auth.update(connected=True,channel_id='different')
    assert worker.take() is None
    auth.update(channel_id=CHANNEL)
    assert worker.take()['id']==slots[0]['id']


def test_auth_loss_during_upload_requeues_the_same_slot(store, monkeypatch):
    slots = drafts(store, 2, state='approved')
    box.enqueue(store, box.Send(channel_id=CHANNEL, confirmed=True, made_for_kids=False, items=slots))

    def expire(*args, **kwargs):
        box.publisher._check(400, {'error':'invalid_grant'})

    monkeypatch.setattr(box.publisher, 'upload_video',expire)
    worker = box.Outbox(store)
    first = worker.take()
    worker.transfer(first)
    rows = box.rows(store)
    assert all(r['status']=='queued' for r in rows)
    assert 'reconnect' in rows[-1]['message'].lower()
    assert rows[-1]['publish_at']==first['publish_at']


def test_desktop_shutdown_preserves_an_in_flight_schedule_for_resume(store, monkeypatch):
    slot, = drafts(store, 1)
    box.enqueue(store, request([slot]))
    worker = box.Outbox(store)

    def paused(*args, **params):
        if params['stop'].wait(3):
            raise box.ImportCancelled()
        pytest.fail('Worker did not stop')

    monkeypatch.setattr(box.publisher, 'upload_video', paused)

    async def shutdown():
        worker.start()
        for _ in range(100):
            if worker.active:
                break
            await asyncio.sleep(.01)
        assert worker.active
        await asyncio.wait_for(worker.close(),2)

    asyncio.run(shutdown())
    row, = box.rows(store)
    assert row['status']=='queued'
    assert box.Outbox(store).take()['publish_at']==row['publish_at']


def test_user_cancel_always_beats_a_simultaneous_shutdown(store, monkeypatch):
    slot, = drafts(store, 1)
    box.enqueue(store, request([slot]))
    worker = box.Outbox(store)
    item = worker.take()
    req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(clip_outbox=worker)),
                          client=SimpleNamespace(host='127.0.0.1'), headers={'X-Mymio-YouTube':'1'})
    box.cancel(box.Version(id=slot['id'],revision=item['revision']),req)
    asyncio.run(worker.close())
    def paused(*args, **kwargs):
        raise box.ImportCancelled()
    monkeypatch.setattr(box.publisher,'upload_video',paused)
    worker.transfer(item)
    row, = box.rows(store)
    assert row['status']=='failed'
    assert box.Outbox(store).take() is None


def receipts(store):
    slots = drafts(store, 2, first_day=40)
    with box.transaction(store) as db:
        for i,slot in enumerate(slots):
            row = box.current(db,slot['id'])
            row.update(status='private',video_id=f'video{i}',url=f'https://youtu.be/video{i}',
                       channel_id=CHANNEL, uploaded_at='2026-10-01T12:00:00Z')
            box.put(db,row)
            (box.archive._root(store)/slot['id']/'clip.mp4').unlink()
    return slots


def test_schedule_existing_preserves_receipt_without_local_video_or_upload(store, monkeypatch):
    slots = receipts(store)
    body = box.PrivateSchedule(channel_id=CHANNEL, confirmed=True, items=slots)
    with pytest.raises(HTTPException):
        box.enqueue_private(store,body)
    monkeypatch.setattr(box.publisher,'status',lambda _:dict(connected=True,channel_id=CHANNEL,can_schedule_private=True))
    for invalid in (dict(confirmed=False),dict(channel_id='other'),
                    dict(items=[slots[0],dict(slots[1],publish_at=slots[0]['publish_at'])])):
        with pytest.raises(HTTPException):
            box.enqueue_private(store,body.model_copy(update=invalid) if 'items' not in invalid else
                                box.PrivateSchedule(channel_id=CHANNEL, confirmed=True, **invalid))
    assert all(r['status']=='private' for r in box.rows(store))
    box.enqueue_private(store,body)
    worker = box.Outbox(store)
    req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(clip_outbox=worker)),
                          client=SimpleNamespace(host='127.0.0.1'), headers={'X-Mymio-YouTube':'1'})
    cancelled=box.cancel(box.Version(id=slots[1]['id'],revision=1),req)
    assert cancelled['status']=='private' and not cancelled['publish_at']
    monkeypatch.setattr(box.publisher,'upload_video',lambda *a, **kw:pytest.fail('Would reupload'))
    monkeypatch.setattr(box.publisher,'schedule_video',lambda _, **kw:dict(video_id=kw['video_id'],publish_at=kw['publish_at']))
    item = worker.take()
    assert item['schedule_existing'] and item['video_id']=='video0'
    worker.transfer(item)
    saved = next(r for r in box.rows(store) if r['id']==item['id'])
    assert saved['status']=='scheduled' and saved['url']=='https://youtu.be/video0'
    assert saved['uploaded_at']=='2026-10-01T12:00:00Z'
    assert saved['publish_at']==item['publish_at']
    assert worker.take() is None


def test_failed_date_change_can_only_retry_as_a_date_change(store, monkeypatch):
    slots = receipts(store)
    monkeypatch.setattr(box.publisher,'status',lambda _:dict(connected=True,channel_id=CHANNEL,can_schedule_private=True))
    box.enqueue_private(store,box.PrivateSchedule(channel_id=CHANNEL, confirmed=True, items=slots))
    def denied(*args,**kwargs):
        raise box.publisher.PublishError('This video is no longer eligible.')
    monkeypatch.setattr(box.publisher,'schedule_video',denied)
    worker = box.Outbox(store)
    item=worker.take()
    worker.transfer(item)
    failed = next(r for r in box.rows(store) if r['id']==item['id'])
    assert failed['status']=='private' and failed['video_id']=='video0' and 'eligible' in failed['message']
    assert not failed['publish_at']
    retry = dict(slots[0],revision=failed['revision'])
    with pytest.raises(HTTPException):
        box.enqueue(store,request([retry]))
    box.enqueue_private(store,box.PrivateSchedule(channel_id=CHANNEL, confirmed=True, items=[retry]))


def test_schedule_private_endpoint_needs_desktop_consent_and_releases_existing_receipts(store, monkeypatch):
    app = FastAPI()
    app.state.store = store
    app.state.clip_outbox = box.Outbox(store)
    app.include_router(box.router)
    slots = receipts(store)
    monkeypatch.setattr(box.publisher,'status',lambda _:dict(connected=True,channel_id=CHANNEL,can_schedule_private=True))
    monkeypatch.setattr(box.publisher,'schedule_video',lambda _, **kw:dict(video_id=kw['video_id'],publish_at=kw['publish_at']))
    body = dict(channel_id=CHANNEL, confirmed=True, items=slots)
    url = '/api/studio/video/clip-week/schedule-private'
    headers = {'X-Mymio-YouTube':'1'}
    with TestClient(app, client=('127.0.0.1', 5211)) as client:
        assert client.post(url,json=body).status_code==403
        assert client.post(url,json={**body, 'confirmed':False},headers=headers).status_code==400
        sent = client.post(url,json=body,headers=headers)
        assert sent.status_code==202 and sent.json()=={'queued':2}
        for _ in range(100):
            if all(row['status']=='scheduled' for row in box.rows(store)):
                break
            time.sleep(.01)
        assert all(row['status']=='scheduled' for row in box.rows(store))
        assert client.post(url,json=body,headers=headers).status_code==409

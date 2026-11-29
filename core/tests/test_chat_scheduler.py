import asyncio
import json
from types import SimpleNamespace
import threading

from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
import pytest

from mymio_heart import chat, chat_runtime, chat_scheduler, observability, sandbox
from mymio_heart.storage import Store
from test_chat_runtime import available_chat_model


def test_live_priority_fifo_and_shared_workspace_for_private_snapshots(tmp_path):
    store = Store(tmp_path)
    snapshot = SimpleNamespace(runtime_owner=store)
    mutex = chat._lock(store)

    async def scenario():
        order = []
        async def request(workspace, mode, label):
            async with chat_scheduler.inference_slot(workspace, mutex, mode, 5) as (_, details):
                assert mutex.locked() and chat_scheduler.has_active_inference(workspace)
                order.append((label, details['queue_priority']))

        async with chat_scheduler.inference_slot(store, mutex, 'persona-improve', 5):
            tasks = [asyncio.create_task(request(store, 'persona-improve', 'editing'))]
            with chat_scheduler.inference_priority('preview'):
                tasks.append(asyncio.create_task(request(snapshot, 'classify', 'private review')))
            for mode, label in [('donation-repair', 'repair'), ('reply', 'first reply'),
                                ('classify', 'first review'), ('persona-facts', 'second reply'),
                                ('classify', 'second review')]:
                tasks.append(asyncio.create_task(request(store, mode, label)))
            await asyncio.sleep(0)
            assert not order
        await asyncio.gather(*tasks)
        assert order == [('first review', 'live_review'), ('second review', 'live_review'),
                         ('first reply', 'live_reply'), ('second reply', 'live_reply'),
                         ('repair', 'live_preparation'), ('private review', 'preview'), ('editing', 'background')]
        assert not mutex.locked() and not chat_scheduler.has_active_inference(store)

    asyncio.run(scenario())


def test_private_overflow_keeps_a_live_review_slot_available(tmp_path, monkeypatch):
    store = Store(tmp_path)
    mutex = chat._lock(store)
    monkeypatch.setitem(chat_scheduler.LANES, 'preview', (1, .5))

    async def request(mode):
        async with chat_scheduler.inference_slot(store, mutex, mode, 1) as (_, details):
            return details

    async def scenario():
        async with chat_scheduler.inference_slot(store, mutex, 'persona-improve', 1):
            with chat_scheduler.inference_priority('preview'):
                preview = asyncio.create_task(request('classify'))
                await asyncio.sleep(0)
                with pytest.raises(chat_scheduler.InferenceQueueError) as error:
                    await request('reply')
            assert error.value.reason == 'queue_full'
            assert error.value.details == {'queue_priority': 'preview', 'queue_depth': 1, 'queue_wait_seconds': 0}
            review = asyncio.create_task(request('classify'))
            await asyncio.sleep(0)
        assert (await review)['queue_priority'] == 'live_review'
        assert (await preview)['queue_priority'] == 'preview'

    asyncio.run(scenario())


@pytest.mark.parametrize('active', [False, True])
def test_deadline_reports_worker_or_maintenance_contention_without_releasing_the_holder(tmp_path, active):
    store = Store(tmp_path)
    mutex = chat._lock(store)

    async def blocked(reason):
        with pytest.raises(chat_scheduler.InferenceQueueError) as error:
            async with chat_scheduler.inference_slot(store, mutex, 'classify', .05):
                pytest.fail('An expired request must not get the worker.')
        assert error.value.reason == reason and error.value.details['queue_wait_seconds'] > 0
        assert mutex.locked()

    async def scenario():
        if active:
            async with chat_scheduler.inference_slot(store, mutex, 'persona-guide', 1):
                await blocked('queue_deadline')
        else:
            with mutex:
                assert not chat_scheduler.has_active_inference(store)
                await blocked('workspace_lock')
        async with chat_scheduler.inference_slot(store, mutex, 'classify', 1):
            assert mutex.locked()

    asyncio.run(scenario())


def test_waiting_cancellations_free_slots_without_releasing_another_owner(tmp_path):
    store = Store(tmp_path)
    mutex = chat._lock(store)
    stop = threading.Event()

    async def should_not_run(cancelled=None):
        async with chat_scheduler.inference_slot(store, mutex, 'classify', 1, cancelled):
            pytest.fail('Cancelled work must not reach inference.')

    async def scenario():
        with mutex:
            first = asyncio.create_task(should_not_run())
            second = asyncio.create_task(should_not_run(stop))
            await asyncio.sleep(0)
            first.cancel()
            stop.set()
            for task in (first, second):
                with pytest.raises(asyncio.CancelledError):
                    await task
            assert mutex.locked()
        async with chat_scheduler.inference_slot(store, mutex, 'classify', 1) as (_, details):
            assert details['queue_depth'] == 0
        assert not mutex.locked()

    asyncio.run(scenario())


def test_shared_generation_uses_remaining_budget_and_exposes_safe_queue_metrics(tmp_path, monkeypatch):
    store = Store(tmp_path)
    mutex = chat._lock(store)
    available_chat_model(monkeypatch)
    budgets = []

    def native(workspace, entry, messages, mode, maximum, temperature, remaining, *, cancelled):
        assert mutex.locked()
        budgets.append(remaining)
        return {'text': 'Reply', 'timings': {'decode_seconds': .07}}

    monkeypatch.setattr(chat, '_run_local', native)

    async def scenario():
        async with chat_scheduler.inference_slot(store, mutex, 'persona-improve', 1):
            request = asyncio.create_task(chat._infer(store, [], 'reply', 40, .1, 1.0))
            await asyncio.sleep(.06)
            assert not request.done()
        result = await request
        assert result['queue_priority'] == 'live_reply' and result['queue_depth'] == 0
        assert result['timings']['queue_wait_seconds'] > .05
        assert result['timings']['decode_seconds'] == .07
        assert budgets == [pytest.approx(1.0 - result['timings']['queue_wait_seconds'])]
        assert not mutex.locked()

    asyncio.run(scenario())


def test_live_reply_with_public_lookup_can_wait_behind_real_background_work(tmp_path, monkeypatch):
    store = Store(tmp_path)
    app = FastAPI()
    app.state.store = store
    app.include_router(chat.router)
    available_chat_model(monkeypatch)
    chat._initialise(store)
    store.data['chat_personas'].append({'id': 'persona', 'name': 'Mio', 'language': 'en',
                                        'answers': {name: 'Helpful' for name in chat.QUESTION_IDS}})
    store.data['chat_settings'].update(enabled=True, persona_id='persona', current_facts=True, content_mode='open')
    entered = threading.Event()
    release = threading.Event()
    looked_up = asyncio.Event()
    modes = []

    def native(workspace, entry, messages, mode, maximum, temperature, timeout, *, cancelled):
        modes.append(mode)
        if mode == 'persona-improve':
            entered.set()
            assert release.wait(3)
        return {'text': 'A reply.'}

    async def lookup(*args, **kwargs):
        assert chat_scheduler.has_active_inference(store)
        looked_up.set()
        return {'status': 'not_requested', 'requested': False, 'sources': [], 'checked_at': None}

    monkeypatch.setattr(chat, '_run_local', native)
    monkeypatch.setattr(chat.reply_facts, 'lookup', lookup)

    async def scenario():
        async with AsyncClient(transport=ASGITransport(app=app), base_url='http://testserver') as client:
            background = asyncio.create_task(chat._infer(store, [], 'persona-improve', 40, .1, 3))
            try:
                assert await asyncio.to_thread(entered.wait, 2)
                response = asyncio.create_task(client.post('/api/chat/reply', json={'message': '[q] Who won the latest game?'}))
                await asyncio.wait_for(looked_up.wait(), timeout=2)
                assert not response.done()
            finally:
                release.set()
                await background
            reply = await response
            assert reply.status_code == 200, reply.text
            assert reply.json()['timings']['queue_wait_seconds'] > 0
            assert modes == ['persona-improve', 'reply']

    asyncio.run(scenario())


def test_logs_keep_safe_queue_fields_when_the_native_worker_times_out(tmp_path, monkeypatch):
    store = Store(tmp_path)
    available_chat_model(monkeypatch)
    events = []
    monkeypatch.setattr(observability, 'observe', lambda _, **event: events.append(event))

    def native(*args, **kwargs):
        raise chat_runtime.WorkerTimeout('PRIVATE native detail')

    monkeypatch.setattr(chat, '_run_local', native)
    with pytest.raises(chat_runtime.WorkerTimeout):
        asyncio.run(chat._infer(store, [], 'reply', 40, .1, 1.0))
    failed = next(row for row in events if row['event'] == 'llm_failed')
    assert failed['details']['reason_code'] == 'worker_timeout'
    assert failed['details']['queue_priority'] == 'live_reply'
    assert failed['details']['queue_wait_seconds'] >= 0
    assert 'PRIVATE' not in str(events)


@pytest.mark.parametrize(('path', 'payload'), [
    ('/api/chat/reply', {'message': '[q] What should we play?', 'private_test': True}),
    ('/api/sandbox/prepare', {'kind': 'question', 'text': '[q] What should we play?', 'chat': {'enabled': True}}),
])
def test_disconnected_private_ai_requests_signal_worker_before_releasing_live_slot(tmp_path, monkeypatch, path, payload):
    store = Store(tmp_path)
    app = FastAPI()
    app.state.store = store
    app.include_router(chat.router)
    app.include_router(sandbox.router)
    available_chat_model(monkeypatch)
    chat._initialise(store)
    store.data['chat_personas'].append({'id': 'persona', 'name': 'Mio', 'language': 'en',
                                       'answers': {name: 'Helpful' for name in chat.QUESTION_IDS}})
    store.data['chat_settings'].update(persona_id='persona', enabled=True)
    entered, signalled = threading.Event(), threading.Event()

    def native(*args, cancelled):
        entered.set()
        assert cancelled.wait(3), 'The HTTP disconnect left native AI running.'
        assert chat._lock(store).locked()
        signalled.set()
        raise chat_runtime.InferenceCancelled('Stopped.')

    monkeypatch.setattr(chat, '_run_local', native)

    async def scenario():
        incoming, replies = asyncio.Queue(), []
        await incoming.put({'type': 'http.request', 'body': json.dumps(payload).encode(), 'more_body': False})
        scope = {'type': 'http', 'asgi': {'version': '3.0'}, 'http_version': '1.1', 'method': 'POST',
                 'path': path, 'query_string': b'', 'headers': [(b'content-type', b'application/json')], 'scheme': 'http'}

        async def send(message):
            replies.append(message)

        task = asyncio.create_task(app(scope, incoming.get, send))
        try:
            assert await asyncio.to_thread(entered.wait, 2), replies
            await incoming.put({'type': 'http.disconnect'})
            await asyncio.wait_for(task, 2)
            assert signalled.is_set()
            assert replies[0]['status'] == 499
            assert not chat._lock(store).locked()
            assert not store.data['chat_replies']
        finally:
            if not task.done():
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    asyncio.run(scenario())

import asyncio
import json

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.integrations import ConnectRequest, IntegrationManager, normalize_streamelements, normalize_streamlabs
from mymio_heart.storage import Store


# Payload shapes follow each provider's official socket documentation. They are
# fixtures, not a claim that an account/token was authenticated in these tests.
STREAMLABS_TIP = {"type": "donation", "for": "streamlabs", "event_id": "evt_test", "message": [{"id": 96164121, "name": "Nova", "amount": "13.37", "message": "Thanks for the stream!", "currency": "GBP", "_id": "donation-doc-example"}]}
STREAMELEMENTS_TIP = {"id": "01JMFBZF7KSRDDXXV0EH7G8X6G", "type": "message", "topic": "channel.tips", "room": "channel-1", "data": {"donation": {"user": {"username": "Styler", "email": "private@example.test"}, "message": "Hello!", "amount": 4.2, "currency": "USD"}, "_id": "67b5f39d07ecd4c594e60f73", "channel": "channel-1", "approved": "allowed", "status": "success"}}


def test_real_provider_shapes_normalize_only_needed_fields():
    identifier, tip = normalize_streamlabs(STREAMLABS_TIP)[0]
    assert identifier == "96164121"
    assert tip["amount"] == 13.37
    assert tip["currency"] == "GBP"
    identifier, tip = normalize_streamelements(STREAMELEMENTS_TIP)[0]
    assert identifier == "67b5f39d07ecd4c594e60f73"
    assert tip["user"] == "Styler"
    assert "email" not in json.dumps(tip)


def test_unapproved_or_unpaid_tips_are_ignored():
    for key, value in (("status", "pending"), ("approved", "blocked")):
        payload = json.loads(json.dumps(STREAMELEMENTS_TIP))
        payload["data"][key] = value
        assert normalize_streamelements(payload) == []
    assert normalize_streamlabs({"type": "subscription", "message": []}) == []


def test_provider_duplicates_survive_reconnection_and_restart(tmp_path):
    async def scenario():
        received = asyncio.Event()
        delivered = []

        async def deliver(payload, provider, identifier):
            delivered.append((payload, provider, identifier))
            received.set()
            return {}
        manager = IntegrationManager(Store(tmp_path), deliver)
        manager.start()
        manager.receive("streamlabs", STREAMLABS_TIP)
        manager.receive("streamlabs", STREAMLABS_TIP)
        await asyncio.wait_for(received.wait(), timeout=2)
        await asyncio.sleep(0)
        assert len(delivered) == 1
        assert manager.states["streamlabs"].duplicates == 1
        await manager.close()
        restored = IntegrationManager(Store(tmp_path), deliver)
        restored.receive("streamlabs", STREAMLABS_TIP)
        assert restored.pending.empty()
        assert restored.states["streamlabs"].duplicates == 1
    asyncio.run(scenario())


def test_invalid_amount_and_bounded_provider_queue(tmp_path):
    manager = IntegrationManager(Store(tmp_path), None)
    bad = json.loads(json.dumps(STREAMLABS_TIP))
    bad["message"][0]["amount"] = "NaN"
    manager.receive("streamlabs", bad)
    assert manager.states["streamlabs"].invalid == 1
    for index in range(101):
        payload = json.loads(json.dumps(STREAMLABS_TIP))
        payload["message"][0]["id"] = index + 1
        manager.receive("streamlabs", payload)
    assert manager.pending.qsize() == 100
    assert manager.states["streamlabs"].dropped == 1


def test_malformed_streamlabs_item_does_not_discard_valid_tips_in_same_batch(tmp_path):
    async def scenario():
        delivered = []

        async def deliver(payload, provider, identifier):
            delivered.append(identifier)
            return {}

        manager = IntegrationManager(Store(tmp_path), deliver)
        valid = STREAMLABS_TIP["message"][0]
        manager.receive("streamlabs", {**STREAMLABS_TIP, "message": [
            {**valid, "id": 1},
            {**valid, "id": 2, "amount": "invalid"},
            None,
            {**valid, "id": 3},
        ]})
        await asyncio.wait_for(manager.pending.join(), timeout=2)
        assert delivered == ["1", "3"]
        assert manager.states["streamlabs"].invalid == 2
        assert manager.states["streamlabs"].accepted == 2
        await manager.close()

    asyncio.run(scenario())


def test_connections_never_echo_or_persist_credentials(tmp_path, monkeypatch):
    secret = "my-secret-provider-token"
    monkeypatch.setattr("mymio_heart.integrations.dependencies_available", lambda provider: True)

    async def connecting_only(self, provider):
        await asyncio.Event().wait()
    monkeypatch.setattr(IntegrationManager, "_run", connecting_only)
    with TestClient(create_app(tmp_path)) as client:
        response = client.post("/api/integrations/streamelements/connect", json={"token": secret, "channel_id": "channel-1"})
        assert response.status_code == 202
        assert response.json()["status"] == "connecting"
        assert response.json()["credentials_persisted"] is False
        assert secret not in response.text
        assert secret not in client.get("/api/integrations").text
        assert secret not in (tmp_path / "metadata.json").read_text()
        invalid = client.post("/api/integrations/streamelements/connect", json={"token": secret, "channel_id": "bad channel"})
        assert invalid.status_code == 400
        assert secret not in invalid.text
        disconnected = client.post("/api/integrations/streamelements/disconnect").json()
        assert disconnected["status"] == "disconnected"
        assert disconnected["token_configured"] is False


def test_missing_optional_dependency_is_truthful(tmp_path, monkeypatch):
    monkeypatch.setattr("mymio_heart.integrations.dependencies_available", lambda provider: False)
    with TestClient(create_app(tmp_path)) as client:
        response = client.post("/api/integrations/streamlabs/connect", json={"token": "not-a-live-token"})
        assert response.status_code == 503
        assert client.get("/api/integrations").json()[1]["status"] == "disconnected"


def test_provider_messages_enter_existing_moderation_and_mapping(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        client.put("/api/live/settings", json={"patterns": ["spoiler"], "filter_mode": "reject"})
        manager = client.app.state.integrations
        blocked = json.loads(json.dumps(STREAMLABS_TIP))
        blocked["message"][0]["message"] = "spoiler"
        client.portal.call(manager.receive, "streamlabs", blocked)
        # A barrier queued after receive allows the background dispatcher to run.
        client.portal.call(asyncio.sleep, 0.02)
        assert client.get("/api/donations").json() == []
        assert manager.states["streamlabs"].blocked == 1
        accepted = json.loads(json.dumps(STREAMLABS_TIP))
        accepted["message"][0]["id"] = 2
        client.portal.call(manager.receive, "streamlabs", accepted)
        client.portal.call(asyncio.sleep, 0.02)
        donation = client.get("/api/donations").json()[0]
        assert donation["source"] == "streamlabs"
        assert donation["provider_event_id"] == "2"
        assert donation["currency"] == "GBP"
        assert donation["text"] == "Thanks for the stream!"


@pytest.mark.parametrize('admitted', [False, True])
def test_interrupted_provider_tip_is_reviewed_or_reconciled_once_on_restart(tmp_path, admitted):
    with TestClient(create_app(tmp_path)) as client:
        client.put('/api/live/queue/settings', json={'review_mode': 'off', 'paused': True})
        client.post('/api/streamer/goals', json={'name': 'Goal', 'currency': 'GBP', 'target_amount': 100}).raise_for_status()
        manager = client.app.state.integrations
        original = manager.deliver

        async def interrupt(*args, **kwargs):
            if admitted:
                await original(*args, **kwargs)
            manager.closing = True
            raise asyncio.CancelledError()

        manager.deliver = interrupt
        client.portal.call(manager.receive, 'streamlabs', STREAMLABS_TIP)
        client.portal.call(manager.pending.join)
        persisted = json.loads((tmp_path / 'metadata.json').read_text(encoding='utf-8'))
        assert persisted['integration_pending']['identifier'] == '96164121'
        assert bool(persisted['donations']) is admitted
        original_id = persisted['donations'][0]['id'] if admitted else None

    with TestClient(create_app(tmp_path)) as client:
        manager = client.app.state.integrations

        async def settled():
            while manager.store.data.get('integration_pending') is not None:
                await asyncio.sleep(.01)

        client.portal.call(lambda: asyncio.wait_for(settled(), timeout=2))
        donations = client.get('/api/donations').json()
        assert len(donations) == 1
        assert donations[0]['provider_event_id'] == '96164121'
        assert client.get('/api/streamer/goals').json()[0]['current_amount'] == 13.37
        queue = client.get('/api/live/queue').json()['items']
        assert len(queue) == 1
        if admitted:
            assert queue[0]['id'] == original_id
        else:
            assert queue[0]['status'] == 'held'
            assert 'Review it before it appears' in queue[0]['review_reason']
        client.portal.call(manager.receive, 'streamlabs', STREAMLABS_TIP)
        assert manager.states['streamlabs'].duplicates == (2 if admitted else 1)
        assert client.get('/api/streamer/goals').json()[0]['current_amount'] == 13.37


def test_recovered_provider_tip_still_runs_the_current_word_filter(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        client.put('/api/live/settings', json={'patterns': ['Thanks'], 'filter_mode': 'reject'}).raise_for_status()
        manager = client.app.state.integrations

        async def interrupt(*args, **kwargs):
            manager.closing = True
            raise asyncio.CancelledError()

        manager.deliver = interrupt
        client.portal.call(manager.receive, 'streamlabs', STREAMLABS_TIP)
        client.portal.call(manager.pending.join)

    with TestClient(create_app(tmp_path)) as client:
        manager = client.app.state.integrations

        async def settled():
            while manager.store.data.get('integration_pending') is not None:
                await asyncio.sleep(.01)

        client.portal.call(lambda: asyncio.wait_for(settled(), timeout=2))
        assert client.get('/api/donations').json() == []
        assert manager.states['streamlabs'].blocked == 1
        client.portal.call(manager.receive, 'streamlabs', STREAMLABS_TIP)
        assert manager.states['streamlabs'].duplicates == 1


def test_provider_delivery_failure_does_not_kill_dispatcher(tmp_path):
    async def scenario():
        event = asyncio.Event()

        async def blocked(*_):
            event.set()
            raise HTTPException(429, "queue full")
        manager = IntegrationManager(Store(tmp_path), blocked)
        manager.start()
        manager.receive("streamlabs", STREAMLABS_TIP)
        await asyncio.wait_for(event.wait(), timeout=2)
        assert manager.states["streamlabs"].blocked == 1
        assert not manager.worker.done()
        await manager.close()
    asyncio.run(scenario())


def test_streamelements_connects_only_after_subscription_ack(tmp_path, monkeypatch):
    async def scenario():
        subscribed = asyncio.Event()
        delivered = asyncio.Event()
        incoming = asyncio.Queue()
        sent = []

        class Connection:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *_):
                pass

            async def recv(self):
                return await incoming.get()

            async def send(self, value):
                sent.append(json.loads(value))
                subscribed.set()

        monkeypatch.setattr("websockets.asyncio.client.connect", lambda *args, **kwargs: Connection())

        async def deliver(*_):
            delivered.set()
            return {}
        manager = IntegrationManager(Store(tmp_path), deliver)
        manager.start()
        state = manager.states["streamelements"]
        state.credentials = ConnectRequest(token="secret-token", channel_id="channel-1")
        state.status = "connecting"
        task = asyncio.create_task(manager._streamelements(state))
        incoming.put_nowait(json.dumps({"type": "welcome", "data": {"client_id": "test"}}))
        await asyncio.wait_for(subscribed.wait(), timeout=2)
        assert state.status == "connecting"
        assert sent[0]["data"]["topic"] == "channel.tips"
        assert sent[0]["data"]["room"] == "channel-1"
        incoming.put_nowait(json.dumps({"type": "response", "nonce": sent[0]["nonce"], "data": {"message": "subscribed"}}))
        incoming.put_nowait(json.dumps(STREAMELEMENTS_TIP))
        await asyncio.wait_for(delivered.wait(), timeout=2)
        assert state.status == "connected"
        assert "secret-token" not in json.dumps(state.public())
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await manager.close()
    asyncio.run(scenario())


def test_streamlabs_namespace_authentication_refusal_is_safe(tmp_path, monkeypatch):
    import socketio

    class RefusingClient:
        failed_namespaces = ["/"]

        def __init__(self, **kwargs):
            assert kwargs["logger"].disabled
            assert kwargs["engineio_logger"].disabled

        def event(self, callback):
            return callback

        def on(self, event):
            return lambda callback: callback

        async def connect(self, *_, **__):
            raise socketio.exceptions.ConnectionError("upstream-secret-token")

        async def disconnect(self):
            pass

        async def shutdown(self):
            pass

    async def scenario():
        monkeypatch.setattr(socketio, "AsyncClient", RefusingClient)
        manager = IntegrationManager(Store(tmp_path), None)
        status = await manager.connect("streamlabs", ConnectRequest(token="upstream-secret-token"))
        assert status["status"] == "connecting"
        await asyncio.wait_for(manager.states["streamlabs"].task, timeout=2)
        status = manager.states["streamlabs"].public()
        assert status["status"] == "error"
        assert status["token_configured"] is False
        assert "upstream-secret-token" not in json.dumps(status)
        await manager.close()
    asyncio.run(scenario())


def test_transient_storage_failure_retries_once_without_losing_later_alerts(tmp_path, monkeypatch):
    async def scenario():
        store = Store(tmp_path)
        original_save = store.save
        failed = asyncio.Event()
        retry_allowed = asyncio.Event()
        delivered = []
        writes = 0

        def transient_write():
            nonlocal writes
            writes += 1
            if writes == 1:
                failed.set()
                raise OSError("private disk detail, never display")
            original_save()

        async def deliver(payload, provider, identifier):
            delivered.append(identifier)
            return {}

        async def controlled_retry(_delay):
            await retry_allowed.wait()

        monkeypatch.setattr(store, "save", transient_write)
        manager = IntegrationManager(store, deliver)
        monkeypatch.setattr(manager, "_pause_retry", controlled_retry)
        state = manager.states["streamlabs"]
        state.status = "connected"
        state.credentials = ConnectRequest(token="session-secret")
        manager.receive("streamlabs", STREAMLABS_TIP)
        await asyncio.wait_for(failed.wait(), timeout=2)
        status = manager.public_status("streamlabs")
        assert status["status"] == "connected"
        assert status["token_configured"] is True
        assert status["dispatch_status"] == "retrying"
        assert status["dispatch_retries"] == 1
        assert "private" not in json.dumps(status)
        assert delivered == []
        # The same waiting event is not queued twice, and a later alert waits
        # behind it instead of being lost when the storage call fails.
        manager.receive("streamlabs", STREAMLABS_TIP)
        next_tip = json.loads(json.dumps(STREAMLABS_TIP))
        next_tip["message"][0]["id"] = 96164122
        manager.receive("streamlabs", next_tip)
        retry_allowed.set()
        await asyncio.wait_for(manager.pending.join(), timeout=2)
        assert delivered == ["96164121", "96164122"]
        assert state.accepted == 2
        assert state.duplicates == 1
        assert manager.public_status("streamlabs")["dispatch_status"] == "ready"
        assert not manager.worker.done()
        assert "session-secret" not in (tmp_path / "metadata.json").read_text()
        await manager.close()
    asyncio.run(scenario())


def test_delivery_failure_is_not_replayed_and_next_alert_recovers_health(tmp_path):
    async def scenario():
        attempted = []

        async def deliver(payload, provider, identifier):
            attempted.append(identifier)
            if len(attempted) == 1:
                # A consumer may have partial side effects before this failure.
                # Replaying the callback could produce duplicate speech.
                raise OSError("private callback detail")
            return {}

        manager = IntegrationManager(Store(tmp_path), deliver)
        manager.states["streamlabs"].status = "connected"
        manager.receive("streamlabs", STREAMLABS_TIP)
        await asyncio.wait_for(manager.pending.join(), timeout=2)
        assert manager.public_status("streamlabs")["dispatch_status"] == "degraded"
        assert manager.public_status("streamlabs")["status"] == "connected"
        assert manager.states["streamlabs"].dropped == 1
        manager.receive("streamlabs", STREAMLABS_TIP)
        next_tip = json.loads(json.dumps(STREAMLABS_TIP))
        next_tip["message"][0]["id"] = 96164122
        manager.receive("streamlabs", next_tip)
        await asyncio.wait_for(manager.pending.join(), timeout=2)
        assert attempted == ["96164121", "96164122"]
        assert manager.states["streamlabs"].accepted == 1
        assert manager.public_status("streamlabs")["dispatch_status"] == "ready"
        assert not manager.worker.done()
        await manager.close()
    asyncio.run(scenario())


def test_failed_dispatch_task_restarts_for_already_queued_alerts(tmp_path, monkeypatch):
    async def scenario():
        delivered = []

        async def deliver(payload, provider, identifier):
            delivered.append(identifier)
            return {}

        manager = IntegrationManager(Store(tmp_path), deliver)
        normal_dispatch = manager._dispatch
        attempts = 0

        async def fail_once():
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise RuntimeError("private worker error")
            await normal_dispatch()

        monkeypatch.setattr(manager, "_dispatch", fail_once)
        manager.receive("streamlabs", STREAMLABS_TIP)
        failed_worker = manager.worker
        await asyncio.wait_for(manager.pending.join(), timeout=2)
        assert attempts == 2
        assert failed_worker.done()
        assert manager.worker is not failed_worker
        assert not manager.worker.done()
        assert delivered == ["96164121"]
        assert manager.public_status("streamlabs")["dispatch_status"] == "ready"
        await manager.close()
    asyncio.run(scenario())


def test_shutdown_never_resurrects_a_failed_dispatcher(tmp_path, monkeypatch):
    async def scenario():
        manager = IntegrationManager(Store(tmp_path), None)
        attempts = 0

        async def failed_dispatch():
            nonlocal attempts
            attempts += 1
            raise RuntimeError("worker failed during shutdown")

        monkeypatch.setattr(manager, "_dispatch", failed_dispatch)
        manager.receive("streamlabs", STREAMLABS_TIP)
        await asyncio.sleep(0)
        await manager.close()
        manager.receive("streamlabs", STREAMLABS_TIP)
        manager.start()
        await asyncio.sleep(0)
        assert attempts == 1
        assert manager.worker is None
        assert manager.pending.empty()
        assert not any(manager.inflight.values())
    asyncio.run(scenario())

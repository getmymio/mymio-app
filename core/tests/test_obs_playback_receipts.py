import asyncio
import json
from types import SimpleNamespace

from fastapi.testclient import TestClient

from mymio_heart import live_queue, playback_receipts
from mymio_heart.app import create_app


def test_dispatch_and_private_receipts_follow_one_real_approved_attempt(tmp_path, monkeypatch):
    async def plan(store, item):
        segment = {"text": live_queue.speech_wording(item)}
        mapped = {"source": "off", "segments": [segment], "render_segments": [segment]}
        return mapped, mapped, SimpleNamespace(align_words=False, generation=None)

    async def render(request):
        return {"audio_url": "/api/audio/example.wav", "duration": .2}

    monkeypatch.setattr(live_queue, "_prepare_speech", plan)
    with TestClient(create_app(tmp_path)) as client:
        manager = client.app.state.live_queue
        async def wait_for_dispatch():
            hub = client.app.state.events
            async with asyncio.timeout(5):
                while hub.current_delivery is None:
                    await asyncio.sleep(.01)
            return hub.current_delivery["outcome"]

        manager.speak = render
        manager.sleep = lambda _: asyncio.sleep(0)
        assert client.get("/api/live/playback/source").json() == {"enabled": False, "source_token": None}
        client.put("/api/live/queue/settings", json={"review_mode":"manual"})
        paired = client.put("/api/live/playback/source", json={"enabled": True})
        assert paired.headers["cache-control"] == "no-store"
        token = paired.json()["source_token"]
        headers = {"Authorization":"Bearer " + token}
        assert client.put("/api/live/playback/source", json={"enabled":True}).json()["source_token"] == token
        with client.websocket_connect("/ws/events") as socket:
            socket.receive_json()
            item = client.post("/api/donations", json={"user":"Ada", "text":"Hello!", "amount":3, "currency":"GBP"}).json()
            body = {"alert_id":item["id"], "delivery":"guess", "instance":"12345678-1234-1234-1234-0123456789ab",
                    "sequence":1, "state":"playing", "muted":False}
            assert client.post("/api/live/playback/receipts", json=body, headers=headers).status_code == 409
            assert client.post(f"/api/live/queue/{item['id']}/approve").is_success
            assert client.portal.call(wait_for_dispatch)["type"] == "donation_audio"
            events = [socket.receive_json()]
            while events[-1]["type"] != "donation_audio":
                events.append(socket.receive_json())
        event = events[-1]
        assert event["playback_confirmation"] is True
        assert token not in json.dumps(events) and "_playback_source" not in json.dumps(events)
        body["delivery"] = event["delivered_at"]
        def operator():
            return client.get("/api/live/queue?view=operator").json()["items"][0]["playback"]
        def record(**fields):
            return client.post("/api/live/playback/receipts", json={**body, **fields}, headers=headers)
        assert operator() == {"state":"unconfirmed"}
        assert client.post("/api/live/playback/receipts", json=body).status_code == 403
        assert record(state="blocked").status_code == 204
        assert operator()["state"] == "blocked"
        assert record(sequence=2, muted=True).status_code == 204
        assert operator()["state"] == "playing" and operator()["muted"]
        assert record(sequence=1, state="blocked").status_code == 204
        assert record(sequence=3, state="failed", instance="bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb").status_code == 204
        assert operator()["state"] == "playing"
        assert record(sequence=3, state="ended").status_code == 204
        assert record(sequence=4, state="blocked").status_code == 204
        assert operator()["state"] == "ended" and not operator()["muted"]
        assert "playback" not in client.get("/api/donations").json()[0]
        assert client.put("/api/live/playback/source", json={"enabled":False}).json()["source_token"] is None
        assert record().status_code == 403
        assert operator()["state"] == "ended"
        assert client.put("/api/live/playback/source", json={"enabled":True}).json()["source_token"] != token
        assert manager.find(item["id"])["status"] == "delivered"
    with TestClient(create_app(tmp_path)) as reopened:
        assert reopened.get("/api/live/queue?view=operator").json()["items"][0]["playback"]["state"] == "ended"


def test_receipts_are_bounded_and_disabled_workspaces_create_no_database(tmp_path, monkeypatch):
    monkeypatch.setattr(playback_receipts, "MAX_RECEIPTS", 2)
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        client.get("/api/live/queue?view=operator")
        assert not playback_receipts.receipt_file(store).exists()
        token = client.put("/api/live/playback/source", json={"enabled":True}).json()["source_token"]
        for number in range(3):
            row = {"id":f"alert-{number}", "created_at":str(number), "delivered_at":str(number), "status":"delivered",
                   "audio_status":"ready", "_playback_source":playback_receipts.source_config(store)["version"]}
            store.data["live_alerts"].append(row)
            payload = {"alert_id":row["id"], "delivery":str(number), "instance":"cccccccc-1111-2222-3333-444444444444",
                       "sequence":1, "state":"ended", "muted": False}
            assert client.post("/api/live/playback/receipts", headers={"Authorization":"Bearer "+token}, json=payload).status_code == 204
        rows = playback_receipts.operator_receipts(store, store.data["live_alerts"])
        assert set(rows) == {("alert-1","1"), ("alert-2","2")}

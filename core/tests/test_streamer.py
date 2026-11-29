import json

import pytest
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.schemas import DonationRequest


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path)) as session:
        yield session


def goal(client, **changes):
    response = client.post("/api/streamer/goals", json={"name": "New microphone", "currency": "GBP", "target_amount": 100, **changes})
    assert response.status_code == 201
    return response.json()


def tip(client, amount=10, **changes):
    return client.post("/api/donations", json={"user": "Nova", "amount": amount, "currency": "GBP", "text": "Thank you!", **changes})


def test_goals_crud_cannot_reset_contributions_and_persist(client):
    item = goal(client)
    assert item["current_amount"] == 0
    assert item["active"] is True
    assert item["include_test"] is False
    assert tip(client, 25).status_code == 202
    updated = client.patch(f"/api/streamer/goals/{item['id']}", json={"name": "Microphone stand", "target_amount": 120}).json()
    assert updated["current_amount"] == 25
    assert updated["target_amount"] == 120
    assert client.patch(f"/api/streamer/goals/{item['id']}", json={"current_amount": 0}).status_code == 422
    assert client.patch(f"/api/streamer/goals/{item['id']}", json={"currency": "EUR"}).status_code == 409
    stored = json.loads(client.app.state.store.path.read_text(encoding="utf-8"))["streamer_goals"][0]
    assert stored["current_amount"] == 25
    assert client.delete(f"/api/streamer/goals/{item['id']}").json() == {"id": item["id"], "deleted": True}
    assert client.get("/api/streamer/goals").json() == []


def test_goal_progress_excludes_tests_inactive_goals_and_other_currencies(client):
    real = goal(client)
    opted_in = goal(client, name="Sandbox goal", include_test=True)
    inactive = goal(client, name="Paused", active=False)
    euro = goal(client, name="Euro goal", currency="EUR")
    assert tip(client, 50, is_test=True).json()["is_test"] is True
    assert tip(client, 0.1).status_code == 202
    assert tip(client, 0.2).status_code == 202
    values = {item["id"]: item["current_amount"] for item in client.get("/api/streamer/goals").json()}
    assert values == {real["id"]: 0.3, opted_in["id"]: 50.3, inactive["id"]: 0, euro["id"]: 0}
    assert client.get("/api/donations").json()[0]["is_test"] is True


def test_rejected_donation_does_not_change_a_goal(client):
    goal(client)
    client.put("/api/live/settings", json={"banned_words": ["spoiler"], "filter_mode": "reject"})
    assert tip(client, 25, text="spoiler").status_code == 400
    assert client.get("/api/streamer/goals").json()[0]["current_amount"] == 0
    assert client.get("/api/donations").json() == []


def test_provider_goals_are_idempotent_after_history_eviction_and_restart(tmp_path):
    payload = DonationRequest(user="Nova", amount=25, currency="GBP", text="Real provider tip", is_test=True)
    with TestClient(create_app(tmp_path)) as client:
        goal(client)
        accepted = client.portal.call(client.app.state.publish_donation, payload, "streamlabs", "evt-one")
        assert accepted["is_test"] is False
        client.app.state.store.data["donations"] = []
        client.app.state.store.save()
    with TestClient(create_app(tmp_path)) as client:
        duplicate = client.portal.call(client.app.state.publish_donation, payload, "streamlabs", "evt-one")
        assert duplicate == {"id": accepted["id"], "duplicate": True}
        assert client.get("/api/streamer/goals").json()[0]["current_amount"] == 25
        assert client.get("/api/donations").json() == []
        next_payload = payload.model_copy(update={"amount": 37})
        client.portal.call(client.app.state.publish_donation, next_payload, "streamlabs", "evt-two")
        assert client.get("/api/streamer/goals").json()[0]["current_amount"] == 62
        dashboard = client.get("/api/streamer/dashboard").json()
        assert dashboard["period"] == "retained_history"
        assert dashboard["donation_count"] == 1
        assert dashboard["totals"] == [{"currency": "GBP", "amount": 37, "count": 1}]


def test_acceptance_commit_rolls_back_goals_history_and_ledger_on_write_error(client, monkeypatch):
    goal(client)
    store = client.app.state.store
    original = store.save

    def failed_write():
        raise OSError("fixture disk write failure")

    monkeypatch.setattr(store, "save", failed_write)
    payload = DonationRequest(user="Nova", amount=10, currency="GBP", text="Hello")
    with pytest.raises(OSError):
        client.portal.call(client.app.state.publish_donation, payload, "streamlabs", "evt-one")
    assert store.data["streamer_goals"][0]["current_amount"] == 0
    assert store.data["donations"] == []
    assert store.data["streamer_tip_ledger"] == {}
    monkeypatch.setattr(store, "save", original)
    client.portal.call(client.app.state.publish_donation, payload, "streamlabs", "evt-one")
    assert store.data["streamer_goals"][0]["current_amount"] == 10
    assert len(store.data["donations"]) == 1


def test_dashboard_labels_history_window_and_filters_tests(client):
    tip(client, 5)
    tip(client, 20, is_test=True)
    tip(client, 3, currency="EUR")
    dashboard = client.get("/api/streamer/dashboard").json()
    assert dashboard["period"] == "retained_history"
    assert dashboard["donation_count"] == 2
    assert dashboard["totals"] == [{"currency": "EUR", "amount": 3, "count": 1}, {"currency": "GBP", "amount": 5, "count": 1}]
    assert dashboard["today_timezone"] == "UTC"
    assert all(item.get("is_test") is False for item in dashboard["recent"])
    assert client.get("/api/streamer/dashboard?include_test=true").json()["donation_count"] == 3


def test_goal_events_arrive_for_creation_and_accepted_tip(client):
    with client.websocket_connect("/ws/events") as socket:
        assert socket.receive_json()["type"] == "connected"
        created = goal(client)
        event = socket.receive_json()
        assert event["type"] == "goals"
        assert event["goals"][0]["id"] == created["id"]
        tip(client, 12)
        event = socket.receive_json()
        assert event["type"] == "goals"
        assert event["goals"][0]["current_amount"] == 12


def test_legacy_sandbox_entries_are_not_reported_as_real_donations(client):
    store = client.app.state.store
    base = {"id": "legacy-local", "user": "Nova", "amount": 50, "currency": "GBP", "text": "Test", "created_at": "2026-11-03T12:00:00+00:00"}
    store.data["donations"] = [base, {**base, "id": "legacy-provider", "source": "streamlabs", "amount": 20}]
    store.save()
    dashboard = client.get("/api/streamer/dashboard").json()
    assert dashboard["donation_count"] == 1
    assert dashboard["totals"] == [{"currency": "GBP", "amount": 20, "count": 1}]
    history = client.get("/api/donations").json()
    assert history[0]["is_test"] is True
    assert history[1]["is_test"] is False
    assert client.get("/api/streamer/dashboard?include_test=true").json()["donation_count"] == 2
    assert "is_test" not in store.data["donations"][0]


def test_goals_start_with_future_contributions_only(client):
    tip(client, 25)
    item = goal(client)
    assert item["current_amount"] == 0
    tip(client, 5)
    assert client.get("/api/streamer/goals").json()[0]["current_amount"] == 5


@pytest.mark.parametrize("amount", ["NaN", "Infinity", "-Infinity"])
def test_nonfinite_donation_amounts_cannot_change_goals(client, amount):
    goal(client)
    assert tip(client, amount).status_code == 422
    assert client.get("/api/streamer/goals").json()[0]["current_amount"] == 0
    assert client.get("/api/donations").json() == []


@pytest.mark.parametrize("amount", ["NaN", "Infinity", "-Infinity", -1, 0])
def test_invalid_goal_amounts_are_refused(client, amount):
    response = client.post("/api/streamer/goals", json={"name": "Goal", "currency": "GBP", "target_amount": amount})
    assert response.status_code == 422

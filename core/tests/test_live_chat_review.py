"""A previous adverse chat verdict cannot be erased by queue reclassification."""
import asyncio
import json

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart import chat


@pytest.mark.parametrize("first_verdict", ["hold", "block", "unavailable"])
def test_spoken_chat_reply_retains_initial_review_before_public_delivery(tmp_path, monkeypatch, first_verdict):
    async def infer(store, messages, mode, *args):
        if mode == "reply":
            return {"text": "A generated reply needing review.", "device": "cpu"}
        if first_verdict == "unavailable":
            raise RuntimeError("Fixture local review unavailable")
        return {"text": json.dumps({"decision": first_verdict, "reason": "The first review needs a human decision."})}

    monkeypatch.setattr(chat, "_infer", infer)
    with TestClient(create_app(tmp_path)) as client:
        persona = client.post("/api/chat/personas", json={"name": "Test companion", "answers": {key: "Friendly concise answers." for key in chat.QUESTION_IDS}}).json()
        settings = client.get("/api/chat/settings").json()
        settings.update(enabled=True, persona_id=persona["id"])
        assert client.put("/api/chat/settings", json=settings).status_code == 200
        events, second_checks = [], []
        original = client.app.state.events.publish

        async def publish(event):
            events.append(event)
            await original(event)

        async def second_allow(*args):
            second_checks.append(True)
            return {"decision": "allow", "available": True, "reason": "A second classifier would allow this."}

        client.app.state.events.publish = publish
        client.app.state.live_queue.classifier = second_allow
        response = client.post("/api/chat/reply", json={"message": "A fixture question", "speak": True})
        assert response.status_code == 200
        item = response.json()["queue_item"]
        assert item["status"] == "held"
        client.portal.call(asyncio.sleep, 0.03)
        assert client.app.state.live_queue.find(item["id"])["status"] == "held"
        assert events == []
        assert second_checks == []

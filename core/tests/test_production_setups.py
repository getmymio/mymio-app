import asyncio
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from mymio_heart.obs import OBSRequestRejected
from mymio_heart.production_setups import router
from mymio_heart.storage import Store


ROOT = "/api/production/setups"
HEADERS = {"X-Mymio-Production-Tools": "1"}


class OBS:
    def __init__(self):
        self.socket = object()
        self.commands = asyncio.Lock()
        self.profile = "Personal"
        self.collection = "Desk"
        self.scene = "Starting"
        self.recording = False
        self.replay = False
        self.replay_available = True
        self.secondary = False
        self.connected = True
        self.loses_collection_ack = False
        self.calls = []

    def _connected_socket(self):
        if not self.connected:
            raise HTTPException(409, "Connect OBS.")
        return self.socket

    async def _request(self, socket, kind, data, failure):
        assert socket is self.socket
        self.calls.append(kind)
        scenes = {"Desk": ["Starting", "Other shot"], "Stage": ["Opening", "Guests"]}
        if kind == "GetProfileList":
            return {"currentProfileName": self.profile, "profiles": ["Personal", "Live"]}
        if kind == "GetSceneCollectionList":
            return {"currentSceneCollectionName": self.collection, "sceneCollections": list(scenes)}
        if kind == "GetSceneList":
            return {"currentProgramSceneName": self.scene,
                    "scenes": [{"sceneName": name} for name in scenes[self.collection]]}
        if kind in {"GetStreamStatus", "GetVirtualCamStatus"}:
            return {"outputActive": False}
        if kind == "GetReplayBufferStatus":
            if not self.replay_available:
                raise OBSRequestRejected(409, failure, obs_code=604)
            return {"outputActive": self.replay}
        if kind == "GetRecordStatus":
            return {"outputActive": self.recording}
        if kind == "GetOutputList":
            return {"outputs": [{"outputActive": self.secondary}]}
        if kind == "SetCurrentProfile":
            self.profile = data["profileName"]
        elif kind == "SetCurrentSceneCollection":
            self.collection = data["sceneCollectionName"]
            self.scene = scenes[self.collection][0]
            if self.loses_collection_ack:
                raise HTTPException(503, failure)
        elif kind == "SetCurrentProgramScene":
            self.scene = data["sceneName"]
        else:
            raise AssertionError(kind)
        return {}


def workspace(tmp_path, address="127.0.0.1"):
    app = FastAPI()
    app.include_router(router)
    state = app.state
    state.store = Store(tmp_path)
    state.store.data["profiles"] = [{"id": "voice1", "name": "Everyday"}]
    state.store.data["cue_cards"] = {"plans": [{"id": "plan1", "title": "Guest list"}]}
    state.obs = OBS()
    state.launchpad = SimpleNamespace(_boards=lambda: [{"id": "main", "name": "Main"}])
    state.broadcast_outputs = SimpleNamespace(plans=lambda: [{"id": "outputs1", "name": "Main and portrait"}])
    state.obs_audio_mixer = SimpleNamespace(privacy_active=False)
    return TestClient(app, client=(address, 12), headers=HEADERS), state


def save(client, name="Interview", choices=None):
    body = {"profile": "Live", "collection": "Stage", "scene": "Guests",
            "voice": "voice1", "cue_plan": "plan1", "board": "main", "output_plan": "outputs1"}
    response = client.post(ROOT, json={"name": name, "choices": body if choices is None else choices})
    assert response.status_code == 200, response.text
    return response.json()


def apply(client, identifier, review=None):
    review = review or client.get(ROOT + "/review/" + identifier).json()
    return client.post(ROOT + "/apply", json={"setup": identifier, "token": review["token"]})


def test_apply_rehearse_and_restore_exact_previous_workspace(tmp_path):
    client, state = workspace(tmp_path)
    with client:
        old = client.get(ROOT).json()["current"]
        row = save(client)
        state.obs.replay_available = False
        assert client.put(f"{ROOT}/{row['id']}/checklist", json={
            "items": ["sound"], "expected": row["version"]}).status_code == 409
        status = apply(client, row["id"])
        assert status.status_code == 200, status.text
        assert status.json()["current"] == row["choices"]
        assert (state.obs.profile, state.obs.collection, state.obs.scene) == ("Live", "Stage", "Guests")
        assert [call for call in state.obs.calls if call.startswith("Set")] == [
            "SetCurrentProfile", "SetCurrentSceneCollection", "SetCurrentProgramScene"]
        assert client.get(ROOT + "/selection").json() == {"board": "main", "cue_plan": "plan1", "output_plan": "outputs1"}
        checks = client.put(f"{ROOT}/{row['id']}/checklist", json={"items": ["sound"], "expected": row["version"]})
        assert checks.json()["checked"] == ["sound"]
        assert apply(client, row["id"]).json()["previous"]["choices"] == old
        assert apply(client, "previous").json()["current"] == old
        assert client.get(ROOT).json()["setups"][0]["checked"] == ["sound"]
        assert state.store.data["live_settings"]["default_profile_id"] is None


def test_preview_token_output_guards_and_remote_access(tmp_path):
    client, state = workspace(tmp_path)
    with client:
        row = save(client)
        review = client.get(ROOT + "/review/" + row["id"]).json()
        state.obs.scene = "Other shot"
        assert apply(client, row["id"], review).status_code == 409
        for attribute in ("recording", "replay", "secondary"):
            setattr(state.obs, attribute, True)
            denied = apply(client, row["id"])
            assert denied.status_code == 409 and "Stop active" in denied.text
            setattr(state.obs, attribute, False)
        state.obs_audio_mixer.privacy_active = True
        blocked = apply(client, row["id"])
        assert blocked.status_code == 409 and "Privacy Shield" in blocked.text
        assert not any(call.startswith("Set") for call in state.obs.calls)
    external, _ = workspace(tmp_path / "external", "192.168.2.1")
    with external:
        assert external.get(ROOT).status_code == 403


def test_partial_transition_has_a_persisted_explicit_recovery(tmp_path):
    client, state = workspace(tmp_path)
    with client:
        row = save(client, choices={"profile": "Live", "collection": "Stage", "scene": "Missing", "voice": "voice1"})
        state.obs.loses_collection_ack = True
        failed = apply(client, row["id"])
        assert failed.status_code == 409 and "Restore previous setup" in failed.text
        assert state.obs.collection == "Stage"
        assert state.store.data["live_settings"]["default_profile_id"] is None
        assert Store(tmp_path).data["production_setups"]["recovery"] is True
        assert client.get(ROOT + "/review/" + row["id"]).status_code == 409
        assert apply(client, "previous").status_code == 200
        assert (state.obs.profile, state.obs.collection, state.obs.scene) == ("Personal", "Desk", "Starting")
        assert client.get(ROOT).json()["recovery"] is False


def test_offline_mymio_setup_and_deleted_link(tmp_path):
    client, state = workspace(tmp_path)
    with client:
        state.obs.connected = False
        row = save(client, choices={"voice": "voice1"})
        state.store.data["profiles"] = []
        denied = apply(client, row["id"])
        assert denied.status_code == 409 and "default voice is missing" in denied.text
        state.store.data["profiles"] = [{"id": "voice1", "name": "Everyday"}]
        assert apply(client, row["id"]).status_code == 200
        assert state.store.data["live_settings"]["default_profile_id"] == "voice1"


def test_rollback_explains_default_when_a_previous_link_was_deleted(tmp_path):
    client, state = workspace(tmp_path)
    with client:
        state.store.data["live_settings"]["default_profile_id"] = "voice1"
        row = save(client, name="Silent show", choices={})
        assert apply(client, row["id"]).status_code == 200
        state.store.data["profiles"] = []
        review = client.get(ROOT + "/review/previous").json()
        assert not review["reasons"]
        assert review["notes"] == ["The previous default voice is unavailable. This selection will be cleared."]
        assert apply(client, "previous", review).status_code == 200

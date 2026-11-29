"""Export receipts reconcile lost responses without encoding the video twice."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import io
from pathlib import Path
import threading

from fastapi import HTTPException, Request, UploadFile
from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart import studio
from test_studio import put_voice, until

KEY = "e" * 32
OTHER = "f" * 32
VIDEO = b"Receipt fixture video bytes, never decoded"


def encoder(monkeypatch):
    calls = []

    class Completed:
        returncode = None

        async def communicate(self):
            self.returncode = 0
            return None, b""

    async def spawn(*command, **kwargs):
        calls.append(command)
        Path(command[-1]).write_bytes(b"Receipt fixture output")
        return Completed()

    monkeypatch.setattr(studio.shutil, "which", lambda _: "fixture-ffmpeg")
    monkeypatch.setattr(studio.asyncio, "create_subprocess_exec", spawn)
    return calls


def submit(client, key=KEY, video=VIDEO, *, filename="my-video.mp4", mime="video/mp4", **changes):
    data = {"audio_id": "voice", "request_id": key, **changes}
    return client.post("/api/studio/export", data=data,
                       files={"video": (filename, video, mime)})


def complete(client, identifier):
    client.portal.call(until, lambda: client.app.state.store.find("jobs", identifier)["status"] == "complete")


def lookup(client, key=KEY):
    return client.get(f"/api/studio/export-requests/{key}")


@pytest.mark.parametrize("key", ["", "E" * 32, "e" * 31, "e" * 33, "z" * 32, "e" * 32 + "\n"])
def test_export_receipt_id_is_strict_even_for_explicit_empty_form(tmp_path, key):
    with TestClient(create_app(tmp_path)) as client:
        result = submit(client, key)
        assert result.status_code == 422, result.text
        assert client.app.state.store.data["jobs"] == []
        assert "_request_receipts" not in client.app.state.store.data
        assert not getattr(client.app.state.store, "_pending_request_receipts", set())


@pytest.mark.parametrize("key", ["E" * 32, "e" * 31, "e" * 33, "z" * 32])
def test_lookup_rejects_invalid_ids_without_creating_receipts(tmp_path, key):
    with TestClient(create_app(tmp_path)) as client:
        before = deepcopy(client.app.state.store.data)
        assert lookup(client, key).status_code == 422
        assert client.app.state.store.data == before


def test_unknown_lookup_is_structured_and_read_only(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        before = deepcopy(store.data)
        monkeypatch.setattr(store, "save", lambda: pytest.fail("Lookup must never save"))
        result = lookup(client)
        assert result.status_code == 200
        assert result.json() == {"request_id": KEY, "state": "not_found", "job": None}
        assert store.data == before


def test_lost_first_response_lookup_and_same_id_retry_start_only_one_export(tmp_path, monkeypatch):
    calls = encoder(monkeypatch)
    app = create_app(tmp_path)
    committed, release = threading.Event(), threading.Event()
    first_response = {"waiting": True}

    @app.middleware("http")
    async def hold_first_response(request, call_next):
        response = await call_next(request)
        if request.method == "POST" and request.url.path == "/api/studio/export" and first_response["waiting"]:
            first_response["waiting"] = False
            committed.set()
            assert await asyncio.to_thread(release.wait, 8)
        return response

    with TestClient(app) as client, ThreadPoolExecutor(max_workers=1) as workers:
        put_voice(app.state.store)
        original = workers.submit(submit, client)
        try:
            assert committed.wait(5)
            job = lookup(client).json()["job"]
            assert job["request_id"] == KEY and job["kind"] == "video_export"
            complete(client, job["id"])
            before = deepcopy(app.state.store.data)
            replay = submit(client)
            assert replay.status_code == 202 and replay.json()["id"] == job["id"]
            assert replay.json()["status"] == "complete"
            assert len(calls) == 1 and len(app.state.store.data["jobs"]) == 1
            assert app.state.store.data == before
            assert "fingerprint" not in lookup(client).text
            assert str(tmp_path).replace("\\", "\\\\") not in lookup(client).text
        finally:
            release.set()
        assert original.result(5).json()["id"] == job["id"]


def test_receipt_survives_restart_and_replay_ignores_missing_original_dependencies(tmp_path, monkeypatch):
    calls = encoder(monkeypatch)
    with TestClient(create_app(tmp_path)) as client:
        put_voice(client.app.state.store)
        first = submit(client)
        assert first.status_code == 202
        identifier = first.json()["id"]
        complete(client, identifier)
        client.app.state.store.file("audio", "voice", "wav").unlink()
    monkeypatch.setattr(studio.shutil, "which", lambda _: None)
    with TestClient(create_app(tmp_path)) as restarted:
        store = restarted.app.state.store
        before = deepcopy(store.data)
        monkeypatch.setattr(store, "save", lambda: pytest.fail("Replay must not save again"))
        result = lookup(restarted)
        assert result.status_code == 200 and result.json()["state"] == "accepted"
        assert result.json()["job"]["request_id"] == KEY
        replay = submit(restarted)
        assert replay.status_code == 202 and replay.json() == result.json()["job"]
        assert store.data == before and len(calls) == 1


def test_byte_identical_renamed_reselected_file_replays_without_filename_binding(tmp_path, monkeypatch):
    calls = encoder(monkeypatch)
    with TestClient(create_app(tmp_path)) as client:
        put_voice(client.app.state.store)
        first = submit(client)
        complete(client, first.json()["id"])
        renamed = submit(client, filename="Copied and renamed.webm", mime="application/octet-stream")
        assert renamed.status_code == 202 and renamed.json()["id"] == first.json()["id"]
        assert len(calls) == 1 and len(client.app.state.store.data["jobs"]) == 1


@pytest.mark.parametrize("changes,video", [
    ({}, b"Different source bytes of the same intent"),
    ({"audio_id": "another-voice"}, VIDEO),
    ({"trim_start": "0.2"}, VIDEO),
    ({"trim_end": "1.5"}, VIDEO),
    ({"original_volume": "0.3"}, VIDEO),
    ({"burn_captions": "true"}, VIDEO),
])
def test_same_id_cannot_change_any_source_or_immutable_export_setting(tmp_path, monkeypatch, changes, video):
    calls = encoder(monkeypatch)
    with TestClient(create_app(tmp_path)) as client:
        put_voice(client.app.state.store)
        first = submit(client)
        complete(client, first.json()["id"])
        before = deepcopy(client.app.state.store.data)
        conflict = submit(client, video=video, **changes)
        assert conflict.status_code == 409, conflict.text
        assert "different content" in conflict.json()["detail"]
        assert client.app.state.store.data == before and len(calls) == 1


def test_pending_upload_is_lookup_visible_rejects_duplicate_and_releases_on_cancellation(tmp_path, monkeypatch):
    encoder(monkeypatch)
    with TestClient(create_app(tmp_path)) as client:
        put_voice(client.app.state.store)

        async def scenario():
            entered, release = asyncio.Event(), asyncio.Event()

            class Slow(UploadFile):
                async def read(self, size=-1):
                    entered.set()
                    await release.wait()
                    return self.file.read(size)

            request = Request({"type": "http", "app": client.app})
            upload = Slow(file=io.BytesIO(VIDEO))
            pending = asyncio.create_task(studio.export_video(request, upload, "voice", request_id=KEY))
            await entered.wait()
            state = await studio.export_request_status(KEY, request)
            assert state == {"request_id": KEY, "state": "pending", "job": None}
            duplicate = UploadFile(file=io.BytesIO(VIDEO))
            with pytest.raises(HTTPException) as conflict:
                await studio.export_video(request, duplicate, "voice", request_id=KEY)
            assert conflict.value.status_code == 409 and duplicate.file.closed
            pending.cancel()
            with pytest.raises(asyncio.CancelledError):
                await pending
            release.set()
            assert upload.file.closed
            assert not getattr(client.app.state, "video_export_active", False)
            assert not getattr(client.app.state, "video_uploading", False)
            assert client.app.state.store.data["jobs"] == []
            assert not client.app.state.store.data.get("_request_receipts")
            assert not client.app.state.store._pending_request_receipts
            assert (await studio.export_request_status(KEY, request))["state"] == "not_found"

        client.portal.call(scenario)


def test_accepted_receipt_precedes_pending_and_replays_while_another_export_is_active(tmp_path, monkeypatch):
    calls = encoder(monkeypatch)
    with TestClient(create_app(tmp_path)) as client:
        put_voice(client.app.state.store)
        first = submit(client)
        complete(client, first.json()["id"])
        store = client.app.state.store
        store._pending_request_receipts.add(f"video_export:{KEY}")
        try:
            assert lookup(client).json()["state"] == "accepted"
        finally:
            store._pending_request_receipts.clear()
        client.app.state.video_export_active = True
        try:
            assert submit(client).json()["id"] == first.json()["id"]
            assert len(calls) == 1
        finally:
            client.app.state.video_export_active = False


def test_receipt_and_job_commit_failure_roll_back_and_clean_owned_upload(tmp_path, monkeypatch):
    calls = encoder(monkeypatch)
    with TestClient(create_app(tmp_path)) as client:
        put_voice(client.app.state.store)
        store = client.app.state.store
        before = deepcopy(store.data)

        def unavailable():
            raise OSError("Fixture storage failure")

        with monkeypatch.context() as failure:
            failure.setattr(store, "save", unavailable)
            result = submit(client)
        assert result.status_code == 503
        assert store.data == before
        assert not store._pending_request_receipts
        assert not client.app.state.video_export_active and not client.app.state.video_uploading
        assert list((tmp_path / "video").iterdir()) == [] and calls == []
        assert lookup(client).json()["state"] == "not_found"


def test_known_receipt_missing_job_is_unavailable_not_safe_not_found(tmp_path, monkeypatch):
    encoder(monkeypatch)
    with TestClient(create_app(tmp_path)) as client:
        put_voice(client.app.state.store)
        first = submit(client)
        complete(client, first.json()["id"])
        store = client.app.state.store
        store.data["jobs"] = []
        before = deepcopy(store.data)
        state = lookup(client)
        assert state.status_code == 200
        assert state.json() == {"request_id": KEY, "state": "unavailable", "job": None}
        replay = submit(client)
        assert replay.status_code == 409
        assert store.data == before


@pytest.mark.parametrize("corruption", [None, [], {"collection": "profiles", "fingerprint": "a" * 64, "resource_id": "missing"},
                                        {"collection": "jobs", "fingerprint": "not-a-hash", "resource_id": "missing"},
                                        {"collection": "jobs", "fingerprint": "a" * 64, "resource_id": "../escape"}])
def test_corrupt_saved_receipt_is_error_for_lookup_and_submit_not_not_found(tmp_path, corruption):
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        store.data["_request_receipts"] = {f"video_export:{KEY}": corruption}
        before = deepcopy(store.data)
        assert lookup(client).status_code == 503
        assert submit(client).status_code == 503
        assert store.data == before
        assert not store._pending_request_receipts


@pytest.mark.parametrize("corruption", [None, [], "invalid"])
def test_corrupt_receipt_collection_is_not_treated_as_an_unknown_submission(tmp_path, corruption):
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        store.data["_request_receipts"] = corruption
        assert lookup(client).status_code == 503
        assert submit(client).status_code == 503
        assert store.data["_request_receipts"] == corruption
        assert store.data["jobs"] == [] and not store._pending_request_receipts


@pytest.mark.parametrize("change", [{"kind": "training"}, {"request_id": OTHER}, {"status": "unknown"},
                                   {"message": {"private": "bad"}}, {"progress": float("nan")}])
def test_corrupt_bound_job_does_not_attach_another_task_or_invalid_ui_state(tmp_path, monkeypatch, change):
    encoder(monkeypatch)
    with TestClient(create_app(tmp_path)) as client:
        put_voice(client.app.state.store)
        first = submit(client)
        complete(client, first.json()["id"])
        client.app.state.store.find("jobs", first.json()["id"]).update(change)
        assert lookup(client).status_code == 503
        assert submit(client).status_code == 503

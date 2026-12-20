"""Studio desktop HTTP + authenticated-session protocol on a private test websocket port."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import json
import subprocess
import threading
import time

import pytest
from fastapi.testclient import TestClient
from websockets.asyncio.server import serve

from mymio_heart.obs import Connect
from mymio_heart.studio_obs import import_replay
from mymio_heart.voice_import_source import ffmpeg_tool


URL = "/api/studio/obs/replay"
RECORDINGS = "/api/studio/obs/recordings"
DESKTOP = {"X-Mymio-Launchpad": "1"}


class MockOBS:
    def __init__(self, recordings):
        self.folder = recordings
        self.last = ""
        self.active = False
        self.enabled = True
        self.emit = True
        self.advance = True
        self.calls = []
        self.save_seen = threading.Event()
        self.recording = False
        self.record_seconds = 0
        self.confirm_start_after = 0
        self.start_attempted = False
        self.reject_start = False
        self.won_by_other_controller = False
        self.drop_record_ack = False
        self.socket = None

    async def handler(self, ws):
        self.socket = ws
        await ws.send(json.dumps({"op": 0, "d": {}}))
        identification = json.loads(await ws.recv())["d"]
        assert identification["eventSubscriptions"] & (1 << 6)
        await ws.send(json.dumps({"op": 2, "d": {"negotiatedRpcVersion": 1}}))
        async for frame in ws:
            message = json.loads(frame)["d"]
            kind = message["requestType"]
            self.calls.append(kind)
            data, ok = {}, True
            if kind == "GetSceneList":
                data = {"currentProgramSceneName": "Game", "scenes": [{"sceneName": "Game"}]}
            elif kind == "GetReplayBufferStatus":
                data, ok = {"outputActive": self.active}, self.enabled
            elif kind == "StartReplayBuffer":
                self.active = self.enabled
                ok = self.active
            elif kind == "GetRecordStatus":
                if self.start_attempted and not self.reject_start:
                    if self.confirm_start_after:
                        self.confirm_start_after -= 1
                    else:
                        self.recording = True
                data = {"outputActive": self.recording, "outputPaused": False, "outputDuration": self.record_seconds * 1000}
            elif kind == "StartRecord":
                self.start_attempted = True
                ok = not self.reject_start
                if self.won_by_other_controller:
                    self.recording = True
                if self.drop_record_ack:
                    continue
            elif kind == "GetRecordDirectory":
                data = {"recordDirectory": str(self.folder)}
            elif kind == "GetLastReplayBufferReplay":
                ok, data = self.active, {"savedReplayPath": self.last}
            elif kind == "SaveReplayBuffer":
                self.save_seen.set()
                if self.advance:
                    self.last = str(self.folder / "Clutch.mp4")
                if self.emit:
                    # OBS may notify that the file was saved before acknowledging the command.
                    await ws.send(json.dumps({"op": 5, "d": {"eventType": "ReplayBufferSaved",
                        "eventData": {"savedReplayPath": self.last}}}))
            else:
                pytest.fail("Unexpected OBS command: " + kind)
            await ws.send(json.dumps({"op": 7, "d": {"requestId": message["requestId"], "requestType": kind,
                "requestStatus": {"result": ok, "code": 100 if ok else 604}, "responseData": data}}))

    async def recording_event(self, output_path, phase="STOPPED"):
        await self.socket.send(json.dumps({"op": 5, "d": {"eventType": "RecordStateChanged",
            "eventData": {"outputActive": phase == "STARTED", "outputState": "OBS_WEBSOCKET_OUTPUT_" + phase,
                "outputPath": str(output_path)}}}))

    async def recording_split(self, next_path):
        await self.socket.send(json.dumps({"op": 5, "d": {"eventType": "RecordFileChanged",
            "eventData": {"newOutputPath": str(next_path)}}}))


@contextmanager
def desktop(tmp_path):
    from mymio_heart.app import create_app
    app = create_app(tmp_path / "mymio")
    with TestClient(app, client=("127.0.0.1", 51000)) as client:
        recordings = tmp_path / "OBS"
        recordings.mkdir()
        fake = MockOBS(recordings)
        assert client.get(URL).json()["connected"] is False

        async def connect():
            server = await serve(fake.handler, "127.0.0.1", 0)
            await app.state.obs.connect(Connect(port=server.sockets[0].getsockname()[1]))
            async with asyncio.timeout(5):
                while app.state.obs.status != "connected":
                    await asyncio.sleep(.005)
            return server

        server = client.portal.call(connect)
        try:
            yield client, fake, app.state.obs.replay
        finally:
            async def close():
                await app.state.obs.close()
                server.close()
                await server.wait_closed()
            client.portal.call(close)


def test_desktop_replay_start_save_and_import_hotkey_preserve_real_footage_and_draft(tmp_path):
    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        pytest.skip("Test recording needs FFmpeg.")
    with desktop(tmp_path) as (client, obs, _):
        file = obs.folder / "Clutch.mp4"
        subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=10:duration=1",
                        "-f", "lavfi", "-i", "sine=f=440:d=1", "-threads", "1", "-c:v", "libx264", "-c:a", "aac", str(file)], check=True)
        assert client.post(URL + "/capture").status_code == 403
        assert client.post(URL + "/capture", headers=DESKTOP).status_code == 409
        assert "SaveReplayBuffer" not in obs.calls
        obs.enabled = False
        assert client.get(URL).json()["active"] is None
        assert "enable it" in client.post(URL + "/start", headers=DESKTOP).json()["detail"]
        obs.enabled = True
        for _ in range(2):
            assert client.post(URL + "/start", headers=DESKTOP).json()["active"] is True
        assert obs.calls.count("StartReplayBuffer") == 1
        assert client.post(URL + "/last", headers=DESKTOP).status_code == 409
        result = client.post(URL + "/capture", headers=DESKTOP)
        assert result.status_code == 201, result.text
        source = result.json()
        assert source["name"] == "Clutch.mp4" and source["duration"] == pytest.approx(1, abs=.1) and source["has_audio"]
        assert str(obs.folder) not in result.text
        assert client.get(source["media_url"]).content == file.read_bytes()
        assert client.post(URL + "/last", headers=DESKTOP).json()["id"] == source["id"]
        assert len(client.get("/api/studio/video/sources").json()["sources"]) == 1
        client.delete("/api/studio/video/sources/" + source["id"]).raise_for_status()
        assert client.post(URL + "/last", headers=DESKTOP).json()["id"] != source["id"]
        assert file.is_file() and obs.calls.count("SaveReplayBuffer") == 1


def test_lost_event_recovers_only_a_new_replay_and_duplicate_press_never_saves_twice(tmp_path, monkeypatch):
    from mymio_heart import studio_video
    monkeypatch.setattr(studio_video, "inspect_source", lambda _: {"duration": 1, "width": 160, "height": 90, "has_audio": False})
    with desktop(tmp_path) as (client, obs, replay):
        replay.saved_timeout = .3
        obs.active, obs.emit = True, False
        (obs.folder / "Clutch.mp4").write_bytes(b"fixture")
        obs.last = str(obs.folder / "Previous.mp4")
        with ThreadPoolExecutor() as pool:
            saving = pool.submit(client.post, URL + "/capture", headers=DESKTOP)
            assert obs.save_seen.wait(2)
            assert client.post(URL + "/capture", headers=DESKTOP).status_code == 409
            assert saving.result(timeout=5).status_code == 201
        obs.advance = False
        failed = client.post(URL + "/capture", headers=DESKTOP)
        assert failed.status_code == 504 and "has not confirmed a new replay" in failed.json()["detail"]
        assert obs.calls.count("SaveReplayBuffer") == 2
        assert len(client.get("/api/studio/video/sources").json()["sources"]) == 1


def test_saved_path_must_be_local_and_within_the_obs_record_directory(tmp_path):
    from fastapi import HTTPException
    from mymio_heart.storage import Store
    folder = tmp_path / "recordings"
    folder.mkdir()
    outside = tmp_path / "other.mp4"
    outside.write_bytes(b"outside")
    store = Store(tmp_path / "data")
    for filename in [str(outside), "../other.mp4", "//remote/share/clip.mp4", str(folder / "missing.mp4")]:
        with pytest.raises(HTTPException) as caught:
            import_replay(store, str(folder), filename)
        assert caught.value.status_code == 409
    assert not (store.root / "studio-video" / "sources").exists()


def wait_for_recording(client, status):
    for _ in range(150):
        state = client.get(RECORDINGS).json()
        if state["status"] == status:
            return state
        time.sleep(.02)
    pytest.fail(f"Expected {status}, found {state!r}")


def test_highlight_links_when_the_matching_obs_recording_is_imported(tmp_path, monkeypatch):
    from mymio_heart import studio_video

    monkeypatch.setattr(studio_video, "inspect_source", lambda _: {"duration": 30, "width": 160, "height": 90, "has_audio": False})
    highlights = '/api/studio/show-highlights'
    with desktop(tmp_path) as (client, obs, _):
        path = obs.folder / 'Broadcast.mkv'
        path.write_bytes(b'recording fixture')
        obs.recording = True
        obs.record_seconds = 16.4
        client.portal.call(obs.recording_event, path, 'STARTED')
        marked = client.post(highlights + '/markers', json={'title': 'Round ends'}, headers=DESKTOP).raise_for_status().json()
        assert marked['markers'][0]['recording_seconds'] == 16.4
        assert marked['markers'][0]['source_id'] is None
        assert str(path) not in str(marked)
        client.portal.call(obs.recording_event, path)
        wait_for_recording(client, 'detected')
        source = client.post(RECORDINGS + '/last', headers=DESKTOP).raise_for_status().json()
        linked = client.get(highlights).raise_for_status().json()['markers'][0]
        assert linked['source_id'] == source['id']
        assert linked['recording_seconds'] == 16.4


def test_finished_recording_automation_only_imports_finalized_confirmed_local_media(tmp_path):
    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        pytest.skip("Test recording needs FFmpeg.")
    with desktop(tmp_path) as (client, obs, _):
        path = obs.folder / "Whole stream.mp4"
        subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=10:duration=1",
            "-threads", "1", "-c:v", "libx264", str(path)], check=True)
        assert client.get(RECORDINGS).json()["enabled"] is False
        assert client.put(RECORDINGS, json={"enabled": True}).status_code == 403
        assert client.patch(RECORDINGS, headers=DESKTOP, json={"path": str(path)}).status_code == 405
        client.portal.call(obs.recording_event, path, "STARTED")
        client.portal.call(obs.recording_event, path, "STOPPING")
        assert client.get(RECORDINGS).json()["status"] == "idle"
        client.portal.call(obs.recording_event, path)
        state = wait_for_recording(client, "detected")
        assert state["can_import"] and str(path) not in str(state)
        assert client.get("/api/studio/video/sources").json()["sources"] == []
        assert client.post(RECORDINGS + "/last").status_code == 403
        first = client.post(RECORDINGS + "/last", headers=DESKTOP)
        assert first.status_code == 201 and first.json()["origin"] == "obs_recording"
        assert client.get(first.json()["media_url"]).content == path.read_bytes()
        assert client.post(RECORDINGS + "/last", headers=DESKTOP).json()["id"] == first.json()["id"]

        assert client.put(RECORDINGS, headers=DESKTOP, json={"enabled": True}).json()["enabled"]
        next_path = obs.folder / "Next.mp4"
        next_path.write_bytes(path.read_bytes())
        client.portal.call(obs.recording_event, next_path)
        for _ in range(150):
            recordings = client.get("/api/studio/video/sources").json()["sources"]
            if len(recordings) == 2:
                break
            time.sleep(.02)
        assert [row["name"] for row in recordings] == ["Next.mp4", "Whole stream.mp4"]
        assert not any(command in obs.calls for command in ("StartRecord", "StopRecord", "SaveReplayBuffer"))
        assert path.is_file() and next_path.is_file()

        outside = tmp_path / "outside.mp4"
        outside.write_bytes(path.read_bytes())
        client.portal.call(obs.recording_event, outside)
        assert not wait_for_recording(client, "failed")["can_import"]
        assert len(client.get("/api/studio/video/sources").json()["sources"]) == 2


def test_late_manual_recording_import_rejects_a_reused_file(tmp_path):
    with desktop(tmp_path) as (client, obs, _):
        path = obs.folder / "Recording.mp4"
        path.write_bytes(b"first file")
        client.portal.call(obs.recording_event, path)
        wait_for_recording(client, "detected")
        path.write_bytes(b"another recording reused the same filename")
        outcome = client.post(RECORDINGS + "/last", headers=DESKTOP)
        assert outcome.status_code == 409 and "changed" in outcome.json()["detail"]
        assert client.get("/api/studio/video/sources").json()["sources"] == []


def test_split_recording_imports_every_known_segment_after_stop(tmp_path, monkeypatch):
    from mymio_heart import studio_video
    monkeypatch.setattr(studio_video, "inspect_source", lambda _: {"duration":1,"width":160,"height":90,"has_audio":False})
    with desktop(tmp_path) as (client, obs, _):
        first, second = obs.folder / "Part 1.mkv", obs.folder / "Part 2.mkv"
        first.write_bytes(b"first split")
        second.write_bytes(b"second split")
        assert client.put(RECORDINGS, headers=DESKTOP, json={"enabled":True}).json()["enabled"]
        client.portal.call(obs.recording_event, first, "STARTED")
        client.portal.call(obs.recording_split, second)
        assert client.get(RECORDINGS).json()["status"] == "idle"
        # OBS may continue to report the first output path in the final state event.
        client.portal.call(obs.recording_event, first, "STOPPED")
        for _ in range(150):
            recordings = client.get("/api/studio/video/sources").json()["sources"]
            if len(recordings) == 2:
                break
            time.sleep(.02)
        assert [r["name"] for r in recordings] == ["Part 2.mkv", "Part 1.mkv"]
        wait_for_recording(client, "ready")
        last = client.post(RECORDINGS + "/last", headers=DESKTOP)
        assert last.json()["id"] == recordings[0]["id"]
        client.portal.call(obs.recording_event, first, "STOPPED")
        # Whether the duplicate arrives before or after the next status read, it
        # must resolve to the already imported source instead of making a third copy.
        wait_for_recording(client, "ready")
        assert len(client.get("/api/studio/video/sources").json()["sources"]) == 2


def test_operator_clip_button_keeps_board_responsive_and_moderators_cannot_capture(tmp_path, monkeypatch):
    import time
    from fastapi import HTTPException
    from mymio_heart import studio_video

    copying, done = threading.Event(), threading.Event()
    def inspect(_):
        copying.set()
        assert done.wait(5)
        return {"duration": 1, "width": 160, "height": 90, "has_audio": False}
    monkeypatch.setattr(studio_video, "inspect_source", inspect)

    with desktop(tmp_path) as (client, obs, _):
        service = client.app.state.launchpad
        obs.active = True
        (obs.folder / "Clutch.mp4").write_bytes(b"fixture")
        tiles = [
            {"id": "clip", "label": "Clip to Studio", "icon": "scene", "color": "blue", "steps": [{"action": "obs_replay_capture"}]},
            {"id": "pause", "label": "Pause", "icon": "pause", "color": "blue", "steps": [{"action": "queue_pause", "value": True}]},
        ]
        client.portal.call(service.command, "save_board", {"revision": 0, "tiles": tiles})
        assert client.portal.call(service.snapshot)["obs"]["studio_replay"] is None
        async def as_moderator():
            await service.command("run_tile", {"tile_id": "clip"}, role="moderator")
        with pytest.raises(HTTPException) as denied:
            client.portal.call(as_moderator)
        assert denied.value.status_code == 403 and "SaveReplayBuffer" not in obs.calls
        try:
            assert client.post("/api/launchpad/run/clip").status_code == 403
            started = client.post("/api/launchpad/run/clip", headers=DESKTOP)
            assert started.status_code == 200 and str(obs.folder) not in started.text
            assert copying.wait(2)
            assert client.portal.call(service.snapshot)["obs"]["studio_replay"]["status"] == "saving"
            assert client.post("/api/launchpad/run/clip", headers=DESKTOP).status_code == 409
            assert client.post("/api/launchpad/run/pause", headers=DESKTOP).status_code == 200
        finally:
            done.set()
        end = time.monotonic() + 5
        while time.monotonic() < end:
            activity = client.portal.call(service.snapshot)["obs"]["studio_replay"]
            if activity["status"] == "ready":
                break
            time.sleep(.02)
        assert activity["status"] == "ready" and str(obs.folder) not in str(activity)
        assert obs.calls.count("SaveReplayBuffer") == 1
        assert len(client.get("/api/studio/video/sources").json()["sources"]) == 1
        obs.active = False
        blocked = client.post("/api/launchpad/run/clip", headers=DESKTOP)
        assert blocked.status_code == 409 and "Start the replay buffer" in blocked.text
        assert client.portal.call(service.snapshot)["obs"]["studio_replay"]["status"] == "failed"

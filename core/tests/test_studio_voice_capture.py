"""Confirmed speech actions over the real client and a private OBS v5 protocol fixture."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import threading

from fastapi import HTTPException
import pytest

from mymio_heart.studio_obs import start_voice_recording, start_voice_replay
from test_studio_obs_replay import desktop


def test_voice_command_saves_first_replay_once_even_if_listener_leaves(tmp_path, monkeypatch):
    from mymio_heart import studio_video

    probing, finish = threading.Event(), threading.Event()

    def inspect(_):
        probing.set()
        assert finish.wait(5)
        return {"duration": 3, "width": 160, "height": 90, "has_audio": True}

    monkeypatch.setattr(studio_video, "inspect_source", inspect)
    with desktop(tmp_path) as (client, obs, _):
        state = client.app.state
        obs.active = True
        (obs.folder / "Clutch.mp4").write_bytes(b"fixture")

        async def command():
            task = start_voice_replay(state)
            assert not task.done()
            with pytest.raises(HTTPException, match="already handling"):
                start_voice_replay(state)
            listener = asyncio.ensure_future(asyncio.shield(task))
            listener.cancel()
            with pytest.raises(asyncio.CancelledError):
                await listener
            return await task

        with ThreadPoolExecutor() as pool:
            receipt = pool.submit(client.portal.call, command)
            try:
                assert probing.wait(3)
                assert state.studio_replay_activity["status"] == "saving"
                assert client.get('/api/studio/video/sources').json()['sources'] == []
            finally:
                finish.set()
            assert receipt.result(5)["name"] == "Clutch.mp4"
        assert state.studio_replay_activity["status"] == "ready"
        assert obs.calls.count("SaveReplayBuffer") == 1
        assert len(client.get('/api/studio/video/sources').json()['sources']) == 1


def test_voice_replay_reports_stopped_buffer_and_never_starts_recording(tmp_path):
    with desktop(tmp_path) as (client, obs, _):
        async def command():
            await start_voice_replay(client.app.state)

        with pytest.raises(HTTPException, match="Start the replay buffer"):
            client.portal.call(command)
        assert client.app.state.studio_replay_activity["status"] == "failed"
        assert "StartRecord" not in obs.calls and "SaveReplayBuffer" not in obs.calls


def test_forward_recording_confirms_a_delayed_start_and_repeated_triggers_are_idempotent(tmp_path):
    with desktop(tmp_path) as (client, obs, _):
        obs.enabled = False
        obs.confirm_start_after = 2

        async def commands():
            return await asyncio.gather(start_voice_recording(client.app.state), start_voice_recording(client.app.state))

        assert client.portal.call(commands) == [True, False]
        assert obs.recording and obs.calls.count("StartRecord") == 1
        assert all(c in ("GetSceneList", "GetRecordStatus", "StartRecord") for c in obs.calls)


def test_forward_recording_leaves_existing_recording_in_obs_and_handles_racing_controller(tmp_path):
    with desktop(tmp_path) as (client, obs, _):
        obs.recording = True
        assert client.portal.call(start_voice_recording, client.app.state) is False
        assert "StartRecord" not in obs.calls
        obs.recording = False
        obs.reject_start = True
        with pytest.raises(HTTPException, match="encoder settings"):
            client.portal.call(start_voice_recording, client.app.state)
        obs.won_by_other_controller = True
        assert client.portal.call(start_voice_recording, client.app.state) is False
        assert obs.recording and "StopRecord" not in obs.calls
        client.portal.call(client.app.state.obs.close)
        with pytest.raises(HTTPException):
            client.portal.call(start_voice_recording, client.app.state)


def test_forward_recording_recovers_lost_acknowledgement_without_second_mutation(tmp_path):
    with desktop(tmp_path) as (client, obs, _):
        client.app.state.obs.timeout_seconds = .15
        obs.drop_record_ack = True
        assert client.portal.call(start_voice_recording, client.app.state) is True
        assert obs.calls.count("StartRecord") == 1 and obs.recording

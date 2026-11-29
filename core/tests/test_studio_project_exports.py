"""Long project audio, cleanup and fairness at the normal Studio/Live entry points."""
import asyncio
import hashlib
import threading
import wave

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart.engine import SpeechCancelled, assemble_timeline, write_pcm
from mymio_heart.schemas import SynthesisRequest, TimelineRequest
from mymio_heart.storage import Store, new_id


@pytest.mark.parametrize("durations", [(149, 150), (150, 150), (151, 151), (240, 180, 180)])
def test_long_timeline_preserves_all_frames_and_caption_bounds(tmp_path, durations):
    store, rate = Store(tmp_path), 8000
    expected, cues = hashlib.sha256(), []
    for index, seconds in enumerate(durations):
        pcm = (index + 1).to_bytes(2, "little") * (seconds * rate)
        expected.update(pcm)
        identifier = new_id()
        write_pcm(store.file("audio", identifier, "wav"), pcm, rate)
        cues.append(({"id": str(index), "text": f"Cue {index}."}, {"id": identifier}, index == 0, None))
    project, hits = assemble_timeline(store, cues, lambda: None)
    assert hits == 1 and project["duration"] == sum(durations)
    assert [cue["end"] for cue in project["blocks"]] == [sum(durations[:i+1]) for i in range(len(durations))]
    with wave.open(str(store.file("audio", project["id"], "wav")), "rb") as source:
        assert source.getnframes() == sum(durations) * rate
        observed = hashlib.sha256()
        while packet := source.readframes(32768):
            observed.update(packet)
        assert observed.digest() == expected.digest()
    for extension in ("srt", "vtt"):
        captions = store.file("audio", project["id"], extension).read_text("utf-8")
        assert all(cue[0]["text"] in captions for cue in cues)
    assert not list((store.root / "audio").glob("*.part"))


def test_failure_during_project_copy_removes_all_partial_exports(tmp_path):
    store, identifier = Store(tmp_path), new_id()
    wav = store.file("audio", identifier, "wav")
    write_pcm(wav, b"\x01\x00" * 150000, 8000)
    checks = 0
    def stop():
        nonlocal checks
        checks += 1
        if checks == 4:
            raise SpeechCancelled("Stopped.")
    fixture = [({"id": "one", "text": "Start."}, {"id": identifier}, False, None)]
    with pytest.raises(SpeechCancelled):
        assemble_timeline(store, fixture, stop)
    assert list(wav.parent.iterdir()) == [wav]
    with wav.open("rb+") as output:
        output.truncate(wav.stat().st_size - 10)
    with pytest.raises(ValueError, match="truncated"):
        assemble_timeline(store, fixture, lambda: None)
    assert list(wav.parent.iterdir()) == [wav]


@pytest.mark.parametrize("stop_while_live", [False, True])
def test_waiting_speech_runs_between_cues_without_parallel_native_work(tmp_path, monkeypatch, stop_while_live):
    with TestClient(create_app(tmp_path)) as client:
        app = client.app.state
        engine = app.engine
        monkeypatch.setattr(engine, "validate", lambda *a: ({}, {}))
        first, resume, live_owns, finish_live = (threading.Event() for _ in range(4))
        calls = []
        guard = threading.Lock()
        def native(text, reference_id, checkpoint_id, speed, **options):
            assert guard.acquire(False), "two native renders overlapped"
            try:
                calls.append(text)
                if text == "First.":
                    first.set()
                    assert resume.wait(5)
                if text == "Live." and stop_while_live:
                    live_owns.set()
                    assert finish_live.wait(5)
                identifier = new_id()
                write_pcm(app.store.file("audio", identifier, "wav"), b"\x01\x00" * 400, 8000)
                return {"id": identifier, "audio_url": f"/api/audio/{identifier}.wav", "duration": .05, "sample_rate": 8000}
            finally:
                guard.release()
        monkeypatch.setattr(engine, "synthesize", native)
        async def run():
            project = asyncio.create_task(app.submit_timeline(TimelineRequest(reference_id="r",
                blocks=[{"id": "a", "text": "First."}, {"id": "b", "text": "Second."}])))
            try:
                assert await asyncio.to_thread(first.wait, 5)
                speech = asyncio.create_task(app.render_speech(SynthesisRequest(text="Live.", reference_id="r")))
                for _ in range(100):
                    if app.speech_scheduler.members == 2:
                        break
                    await asyncio.sleep(.01)
                assert app.speech_scheduler.members == 2
            finally:
                resume.set()
            if stop_while_live:
                try:
                    assert await asyncio.to_thread(live_owns.wait, 5)
                    project.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await asyncio.wait_for(project, 2)
                    assert app.engine_access.locked() and app.speech_scheduler.turn.locked()
                finally:
                    finish_live.set()
                live = await speech
                assert list((tmp_path / "audio").iterdir()) == [app.store.file("audio", live["id"], "wav")]
            else:
                result, _ = await asyncio.gather(project, speech)
                assert result["duration"] == .1
            assert not app.engine_access.locked()
        client.portal.call(run)
        assert calls == (["First.", "Live."] if stop_while_live else ["First.", "Live.", "Second."])


def test_cancelled_cue_does_not_start_the_rest_of_the_project(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        app = client.app.state
        monkeypatch.setattr(app.engine, "validate", lambda *a: ({}, {}))
        first = threading.Event()
        calls = []
        def native(text, reference_id, checkpoint_id, speed, *, cancelled, **kwargs):
            calls.append(text)
            first.set()
            assert cancelled.wait(4)
            raise SpeechCancelled("Stopped.")
        monkeypatch.setattr(app.engine, "synthesize", native)
        async def run():
            job = asyncio.create_task(app.submit_timeline(TimelineRequest(reference_id="r",
                blocks=[{"id": "a", "text": "First."}, {"id": "b", "text": "Second."}])))
            assert await asyncio.to_thread(first.wait, 5)
            job.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(job, 5)
            assert not app.engine_access.locked() and app.speech_scheduler.members == 0
        client.portal.call(run)
        assert calls == ["First."]
        assert not list((tmp_path / "audio").iterdir())


def test_timeline_reports_disk_space_failure_with_retry_guidance(tmp_path, monkeypatch):
    import errno
    with TestClient(create_app(tmp_path)) as client:
        def full(**kwargs):
            raise OSError(errno.ENOSPC, "No space left on device")
        monkeypatch.setattr(client.app.state.engine, "compile_timeline", full)
        response = client.post("/api/timeline", json={"reference_id": "voice", "blocks": [{"id": "a", "text": "Hi."}]})
        assert response.status_code == 507
        assert "Free space on the workspace drive" in response.json()["detail"]

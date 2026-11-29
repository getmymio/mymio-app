"""Real PCM fixtures exercise alignment boundaries, persistence, and cleanup."""
import array
import io
import json
from pathlib import Path
from types import SimpleNamespace
import wave

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
import pytest

from mymio_heart import training_data
from mymio_heart.storage import Store
from mymio_heart.training_data import PCMQuality, get_training_samples, inspect_wav, parse_manifest, prepare_dataset, router


def pcm_wav(seconds=1, rate=8000, value=1000, channels=1):
    output = io.BytesIO()
    with wave.open(output, "wb") as audio:
        audio.setnchannels(channels)
        audio.setsampwidth(2)
        audio.setframerate(rate)
        audio.writeframes(array.array("h", [value] * int(seconds * rate) * channels).tobytes())
    return output.getvalue()


def dataset_client(tmp_path):
    app = FastAPI()
    app.state.store = Store(tmp_path)
    app.include_router(router)

    @app.exception_handler(ValueError)
    async def invalid_input(request: Request, error: ValueError):
        return JSONResponse({"detail": str(error)}, status_code=400)
    return TestClient(app), app.state.store


def test_long_audio_slices_exact_frames_and_keeps_supplied_text(tmp_path):
    source = tmp_path / "source.wav"
    raw = array.array("h", [100 + index // 8000 for index in range(40 * 8000)])
    with wave.open(str(source), "wb") as audio:
        audio.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        audio.writeframes(raw.tobytes())
    manifest = json.dumps({"segments": [{"start": 1, "end": 2, "text": "First exact sentence."}, {"start": 10.5, "end": 12.5, "text": "A differently timed sentence."}]}).encode()
    result = prepare_dataset(source, tmp_path, "Long recording", "dataset", "", manifest, ".json")
    assert result["clip_count"] == 2
    assert result["duration"] == 3
    assert result["clips"][0]["transcript"] == "First exact sentence."
    assert result["clips"][1]["source_start"] == 10.5
    with wave.open(result["clips"][1]["path"], "rb") as clip:
        assert clip.readframes(clip.getnframes()) == raw[84000:100000].tobytes()
    assert source.exists()


def test_long_recording_requires_alignment_instead_of_guessing(tmp_path):
    source = tmp_path / "source.wav"
    source.write_bytes(pcm_wav(seconds=31))
    with pytest.raises(ValueError, match="does not guess"):
        prepare_dataset(source, tmp_path, "Recording", "dataset", "Some words that have no timing.")


@pytest.mark.parametrize("segments,message", [
    ([{"start": 0, "end": 2, "text": "one"}, {"start": 1, "end": 3, "text": "two"}], "overlaps"),
    ([{"start": 39, "end": 41, "text": "one"}], "inside"),
    ([{"start": 0, "end": 0.1, "text": "one"}], "0.3"),
    ([{"start": 0, "end": 31, "text": "one"}], "0.3"),
    ([{"start": 0, "end": 1, "text": "   "}], "exact transcript"),
    ([{"start": float("nan"), "end": 1, "text": "one"}], "finite"),
    ([{"start": False, "end": 1, "text": "one"}], "finite"),
])
def test_invalid_manifest_segments_are_rejected(segments, message):
    with pytest.raises(ValueError, match=message):
        parse_manifest(json.dumps({"segments": segments}).encode(), ".json", 40)


def test_srt_preserves_multiline_exact_transcript_and_millisecond_boundaries():
    manifest = b"1\r\n00:00:01,125 --> 00:00:03,250\r\nHello there.\r\nA second line.\r\n\r\n2\r\n00:00:04,000 --> 00:00:05,000\r\nGoodbye.\r\n"
    segments = parse_manifest(manifest, ".srt", 10)
    assert segments == [{"start": 1.125, "end": 3.25, "text": "Hello there.\nA second line."}, {"start": 4.0, "end": 5.0, "text": "Goodbye."}]


def test_truncated_riff_header_does_not_allocate_claimed_audio(tmp_path):
    path = tmp_path / "broken.wav"
    data = pcm_wav(seconds=2)
    path.write_bytes(data[:len(data) // 2])
    with pytest.raises(ValueError, match="truncated"):
        inspect_wav(path)


def test_unsigned_eight_bit_silence_is_not_mistaken_for_loud_audio():
    quality = PCMQuality(1)
    quality.add(bytes([128]) * 100)
    with pytest.raises(ValueError, match="silence"):
        quality.result()


def test_full_scale_samples_report_quality_without_changing_audio():
    quality = PCMQuality(2)
    quality.add(array.array("h", [32767, -32768, 0, 100] * 100).tobytes())
    result = quality.result()
    assert result["clipped_fraction"] == 0.5
    assert any("full-scale" in warning for warning in result["warnings"])


def test_upload_lists_and_serves_transcribed_training_clip(tmp_path):
    client, store = dataset_client(tmp_path)
    with client:
        response = client.post("/api/training/datasets", files={"file": ("voice.wav", pcm_wav(), "audio/wav")}, data={"name": "A training clip", "transcript": "Exactly what I said."})
        assert response.status_code == 201, response.text
        dataset = response.json()
        assert dataset["clip_count"] == 1
        assert "path" not in dataset["clips"][0]
        assert client.get(dataset["clips"][0]["url"]).status_code == 200
        assert client.get("/api/training/datasets").json()[0]["id"] == dataset["id"]
        assert client.get("/api/training/datasets/" + dataset["id"]).json()["name"] == "A training clip"
        samples = get_training_samples(store, [dataset["id"], dataset["id"]])
        assert len(samples) == 1
        assert samples[0]["transcript"] == "Exactly what I said."
        assert Path(samples[0]["path"]).is_file()
        assert not (Path(samples[0]["path"]).parent / "source.wav").exists()


def test_long_srt_upload_produces_three_labeled_clips(tmp_path):
    client, store = dataset_client(tmp_path)
    srt = b"1\n00:00:00,000 --> 00:00:02,000\nOne.\n\n2\n00:00:10,000 --> 00:00:12,000\nTwo.\n\n3\n00:00:30,000 --> 00:00:32,000\nThree.\n"
    with client:
        response = client.post("/api/training/datasets", files={"file": ("long.wav", pcm_wav(seconds=40), "audio/wav"), "manifest": ("long.srt", srt, "text/plain")}, data={"name": "Long session"})
        assert response.status_code == 201, response.text
        result = response.json()
        assert result["alignment"] == "srt"
        assert [clip["transcript"] for clip in result["clips"]] == ["One.", "Two.", "Three."]
        assert len(get_training_samples(store, [result["id"]])) == 3


def test_failed_silent_upload_removes_staging_and_never_saves_metadata(tmp_path):
    client, store = dataset_client(tmp_path)
    with client:
        response = client.post("/api/training/datasets", files={"file": ("silent.wav", pcm_wav(value=0), "audio/wav")}, data={"transcript": "This was not actually spoken."})
    assert response.status_code == 400
    assert "silence" in response.json()["detail"]
    assert not store.data.get("training_datasets")
    assert list((tmp_path / "training" / "datasets").iterdir()) == []


def test_training_upload_byte_limit_cleans_staged_data(tmp_path, monkeypatch):
    monkeypatch.setattr(training_data, "MAX_TRAINING_UPLOAD", 1000)
    client, store = dataset_client(tmp_path)
    with client:
        response = client.post("/api/training/datasets", files={"file": ("too-large.wav", pcm_wav(), "audio/wav")}, data={"transcript": "Transcript."})
    assert response.status_code == 413
    assert not store.data.get("training_datasets")
    assert list((tmp_path / "training" / "datasets").iterdir()) == []


def test_missing_or_external_dataset_files_are_rejected(tmp_path):
    store = Store(tmp_path / "workspace")
    other = tmp_path / "outside.wav"
    other.write_bytes(pcm_wav())
    store.data["training_datasets"] = [{"id": "dataset", "clips": [{"id": "clip", "path": str(other)}]}]
    with pytest.raises(ValueError, match="missing from this workspace"):
        get_training_samples(store, ["dataset"])
    with pytest.raises(ValueError, match="no longer exists"):
        get_training_samples(store, ["other"])


def test_low_disk_is_actionable_and_prevents_training_upload(tmp_path, monkeypatch):
    monkeypatch.setattr(training_data.shutil, "disk_usage", lambda path: SimpleNamespace(free=10 * 1024 * 1024))
    client, _ = dataset_client(tmp_path)
    with client:
        response = client.post("/api/training/datasets", files={"file": ("voice.wav", pcm_wav(), "audio/wav")}, data={"transcript": "Transcript."})
    assert response.status_code == 507
    assert "Free at least" in response.json()["detail"]


def test_known_oversized_body_is_rejected_before_multipart_parsing(tmp_path):
    client, store = dataset_client(tmp_path)
    with client:
        response = client.post("/api/training/datasets", content=b"not a multipart body", headers={"Content-Length": str(training_data.MAX_TRAINING_UPLOAD + training_data.MAX_MANIFEST_UPLOAD + 100000), "Content-Type": "multipart/form-data; boundary=invalid"})
    assert response.status_code == 413
    assert not store.data.get("training_datasets")
    assert not (tmp_path / "training" / "datasets").exists()

"""Multi-sample profile storage, legacy compatibility and delivery matching."""
from copy import deepcopy
import io
from pathlib import Path
import wave

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart.voice_samples import EMOTIONS, SPEECH_TYPES, profile_samples, reference_in_use, select_reference


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path)) as session:
        yield session


def audio():
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(24000)
        output.writeframes((b"\xe8\x03" * 60 + b"\x18\xfc" * 60) * 100)
    return buffer.getvalue()


def recording(client, name="My voice", **fields):
    result = client.post("/api/references", files={"file": ("recording.wav", audio(), "audio/wav")},
                         data={"name": name, "transcript": "The exact words in this recording.", **fields})
    assert result.status_code == 201, result.text
    return result.json()


def create_profile(client, primary, samples=None, **fields):
    return client.post("/api/profiles", json={"name": "My expressive voice", "reference_id": primary["id"],
                                            **({"samples": samples} if samples is not None else {}), **fields})


def sample(reference, **fields):
    return {"reference_id": reference["id"], "emotion": "neutral", "speech_type": "normal", **fields}


def test_recording_delivery_labels_roundtrip_and_paths_stay_private(client):
    result = recording(client, emotion="excited", speech_type="conversation")
    assert result["emotion"] == "excited" and result["speech_type"] == "conversation"
    assert "path" not in result
    assert client.get("/api/references").json() == [result]
    assert client.get(result["url"]).content == audio()
    options = client.get("/api/voice-samples/options").json()
    assert options["max_samples"] == 12
    assert {item["id"] for item in options["emotions"]} == set(EMOTIONS)
    assert {item["id"] for item in options["speech_types"]} == set(SPEECH_TYPES)


@pytest.mark.parametrize("fields", [{"emotion": "unknown"}, {"speech_type": "unknown"}])
def test_unknown_recording_labels_do_not_create_recordings(client, fields):
    result = client.post("/api/references", files={"file": ("recording.wav", audio(), "audio/wav")}, data=fields)
    assert result.status_code == 422
    assert client.get("/api/references").json() == []


def test_legacy_single_reference_keeps_its_primary_and_accepts_old_empty_transcript(client):
    primary = recording(client, transcript="")
    result = create_profile(client, primary)
    assert result.status_code == 201, result.text
    profile = result.json()
    assert profile["samples"] == [] and profile["reference_id"] == primary["id"]
    assert select_reference(profile, "neutral", "normal") == {
        "reference_id": primary["id"], "matched": True, "fallback": False, "match": "exact"}
    assert profile_samples(profile)[0]["reference_id"] == primary["id"]


def test_profile_can_map_and_update_multiple_samples_without_changing_id_or_live_rules(client):
    primary, happy, whisper = [recording(client, name=name) for name in ("Primary", "Happy", "Whisper")]
    values = [sample(primary), sample(happy, emotion="happy", label="Bright welcome"),
              sample(whisper, speech_type="whisper")]
    response = create_profile(client, primary, values)
    assert response.status_code == 201, response.text
    profile = response.json()
    assert client.put("/api/live/settings", json={"default_profile_id": profile["id"]}).status_code == 200
    profile["name"] = "Updated voice"
    profile["samples"][1]["emotion"] = "excited"
    updated = client.put("/api/profiles/" + profile["id"], json=profile)
    assert updated.status_code == 200, updated.text
    assert updated.json()["id"] == profile["id"]
    assert updated.json()["samples"][1]["emotion"] == "excited"
    assert client.get("/api/live/settings").json()["default_profile_id"] == profile["id"]
    assert select_reference(updated.json(), "excited")["reference_id"] == happy["id"]


def test_older_client_update_preserves_samples_but_explicit_empty_list_clears_them(client):
    primary, happy = recording(client), recording(client)
    profile = create_profile(client, primary, [sample(happy, emotion="happy")]).json()
    old_body = {key: profile[key] for key in ("name", "reference_id", "checkpoint_id", "speed")}
    old_body["speed"] = 0.9
    result = client.put("/api/profiles/" + profile["id"], json=old_body)
    assert result.status_code == 200 and result.json()["samples"] == profile["samples"]
    result = client.put("/api/profiles/" + profile["id"], json={**old_body, "samples": []})
    assert result.status_code == 200 and result.json()["samples"] == []


def test_primary_is_a_fallback_even_if_not_duplicated_in_samples(client):
    primary, happy = recording(client), recording(client)
    profile = create_profile(client, primary, [sample(happy, emotion="happy")]).json()
    assert len(profile_samples(profile)) == 2
    assert select_reference(profile, "happy")["reference_id"] == happy["id"]
    result = select_reference(profile, "sad", "whisper")
    assert result == {"reference_id": primary["id"], "matched": False, "fallback": True, "match": "primary"}


def test_new_manual_voice_uses_everyday_and_can_add_a_chant(client):
    anchor, styled = recording(client), recording(client, speech_type='chant')
    rejected = create_profile(client, styled)
    assert rejected.status_code == 422 and 'Everyday' in rejected.text
    created = create_profile(client, anchor, [sample(anchor), sample(styled, speech_type='chant')])
    assert created.status_code == 201, created.text
    assert select_reference(created.json())['reference_id'] == anchor['id']
    assert select_reference(created.json(), 'excited', 'chant')['reference_id'] == styled['id']


def test_additional_samples_require_transcripts_and_all_files_must_exist(client):
    primary, extra = recording(client), recording(client, transcript="")
    response = create_profile(client, primary, [sample(extra)])
    assert response.status_code == 422 and "transcript" in response.text
    reference = client.app.state.store.find("references", primary["id"])
    Path(reference["path"]).unlink()
    response = create_profile(client, primary)
    assert response.status_code == 422 and "missing" in response.text
    assert client.get("/api/profiles").json() == []


def test_legacy_empty_primary_requires_transcript_before_adding_more_samples(client):
    primary, extra = recording(client, transcript=""), recording(client)
    profile = create_profile(client, primary).json()
    result = client.put("/api/profiles/" + profile["id"], json={**profile, "samples": [sample(extra, emotion="happy")]})
    assert result.status_code == 422 and "including the primary" in result.text
    assert client.get("/api/profiles").json() == [profile]


@pytest.mark.parametrize("samples", [
    [{"reference_id": "recording", "emotion": "happy"}, {"reference_id": "recording", "emotion": "sad"}],
    [{"reference_id": "r" + str(index)} for index in range(12)],
    [{"reference_id": "recording", "emotion": "fake"}],
    [{"reference_id": "recording", "speech_type": "fake"}],
    [{"reference_id": "../escape"}],
])
def test_invalid_or_duplicate_or_overlarge_samples_are_rejected_before_storage(client, samples):
    result = client.post("/api/profiles", json={"name": "My voice", "reference_id": "primary", "samples": samples})
    assert result.status_code == 422
    assert client.get("/api/profiles").json() == []


def test_multiple_distinct_samples_can_share_labels_and_first_exact_match_is_stable():
    profile = {"reference_id": "base", "samples": [
        {"reference_id": "happy-one", "emotion": "happy", "speech_type": "normal"},
        {"reference_id": "happy-two", "emotion": "happy", "speech_type": "normal"},
        {"reference_id": "whisper", "emotion": "neutral", "speech_type": "whisper"},
    ]}
    original = deepcopy(profile)
    assert select_reference(profile, "happy", "normal")["reference_id"] == "happy-one"
    assert select_reference(profile, "happy", "whisper") == {
        "reference_id": "whisper", "matched": False, "fallback": True, "match": "speech_type"}
    assert select_reference(profile, "happy", "narration") == {
        "reference_id": "happy-one", "matched": False, "fallback": True, "match": "emotion"}
    assert select_reference(profile, "sad", "shout")["reference_id"] == "base"
    assert profile == original


def test_ordinary_delivery_can_use_matching_emotion_but_never_invents_a_whisper():
    profile = {"reference_id": "base", "samples": [
        {"reference_id": "happy-chat", "emotion": "happy", "speech_type": "conversation"},
        {"reference_id": "sad-whisper", "emotion": "sad", "speech_type": "whisper"}]}
    assert select_reference(profile, "happy", "normal")["reference_id"] == "happy-chat"
    assert select_reference(profile, "sad", "normal")["reference_id"] == "base"


def test_reference_in_use_covers_primary_and_every_additional_mapping(client):
    primary, extra, unused = recording(client), recording(client), recording(client)
    create_profile(client, primary, [sample(extra, emotion="tender")])
    assert reference_in_use(client.app.state.store, primary["id"])
    assert reference_in_use(client.app.state.store, extra["id"])
    assert not reference_in_use(client.app.state.store, unused["id"])


def test_profile_create_and_edit_save_failures_keep_previous_profiles(client, monkeypatch):
    primary = recording(client)
    profile = create_profile(client, primary).json()
    before = deepcopy(client.app.state.store.data["profiles"])
    monkeypatch.setattr(client.app.state.store, "save", lambda: (_ for _ in ()).throw(OSError("Disk unavailable")))
    assert create_profile(client, primary).status_code == 503
    assert client.app.state.store.data["profiles"] == before
    result = client.put("/api/profiles/" + profile["id"], json={**profile, "name": "A changed name"})
    assert result.status_code == 503
    assert client.app.state.store.data["profiles"] == before


def test_recording_save_failure_rolls_back_metadata_and_cleans_its_audio(client, monkeypatch):
    first = recording(client)
    before = deepcopy(client.app.state.store.data["references"])
    monkeypatch.setattr(client.app.state.store, "save", lambda: (_ for _ in ()).throw(OSError("Disk unavailable")))
    result = client.post("/api/references", files={"file": ("recording.wav", audio(), "audio/wav")})
    assert result.status_code == 503
    assert client.app.state.store.data["references"] == before
    assert [file.stem for file in (client.app.state.store.root / "references").glob("*.wav")] == [first["id"]]


def test_native_generation_options_roundtrip_and_legacy_edits_keep_them(client):
    primary, extra = recording(client), recording(client)
    result = create_profile(client, primary, [sample(extra, emotion="calm")], generation={"num_step": 48, "seed": 1234, "postprocess_output": False, "guidance_scale": 1.5})
    assert result.status_code == 201, result.text
    profile = result.json()
    generation = profile["generation"]
    assert generation["num_step"] == 48 and generation["seed"] == 1234
    assert generation["postprocess_output"] is False and generation["guidance_scale"] == 1.5
    assert "nfe_step" not in generation and "target_rms" not in generation
    legacy = {key: profile[key] for key in ("name", "reference_id", "checkpoint_id", "speed")}
    legacy["name"] = "Renamed voice"
    updated = client.put("/api/profiles/" + profile["id"], json=legacy)
    assert updated.status_code == 200
    assert updated.json()["generation"] == generation and updated.json()["samples"] == profile["samples"]
    reset = client.put("/api/profiles/" + profile["id"], json={**legacy, "generation": None})
    assert reset.status_code == 200 and reset.json()["generation"] is None
    assert reset.json()["samples"] == profile["samples"]


@pytest.mark.parametrize("options", [
    {"num_step": 0}, {"num_step": 129}, {"seed": -2}, {"seed": 4294967296},
    {"guidance_scale": -1}, {"guidance_scale": 10.1}, {"t_shift": 0},
    {"duration": 301}, {"audio_chunk_duration": 2}, {"fade_duration": 1.1}, {"native_emotion": "happy"},
])
def test_invalid_native_generation_options_do_not_create_profiles(client, options):
    primary = recording(client)
    result = create_profile(client, primary, generation=options)
    assert result.status_code == 422
    assert client.get("/api/profiles").json() == []


@pytest.mark.parametrize("value", [float("nan"), float("inf"), -float("inf")])
def test_generation_control_values_must_be_finite(value):
    from pydantic import ValidationError
    from mymio_heart.schemas import GenerationOptions
    for field in ("guidance_scale", "t_shift", "position_temperature", "class_temperature", "layer_penalty_factor",
                  "pad_duration", "fade_duration", "audio_chunk_duration", "audio_chunk_threshold", "duration"):
        with pytest.raises(ValidationError):
            GenerationOptions.model_validate({field: value})


def test_segment_schema_preserves_exact_text_and_exposes_only_native_generation_options():
    from mymio_heart.schemas import SynthesisRequest
    result = SynthesisRequest.model_validate({"text": "Hello. Good luck!", "reference_id": "primary", "generation": {"seed": 12},
        "segments": [{"text": "Hello. ", "reference_id": "neutral", "emotion": "neutral"},
                     {"text": "Good luck!", "reference_id": "happy", "emotion": "happy", "speech_type": "conversation", "speed": 1.1}]})
    assert "".join(segment.text for segment in result.segments) == result.text
    assert result.segments[0].text.endswith(" ")
    assert result.generation.seed == 12
    assert 'align_words' not in result.generation.model_dump()
    assert SynthesisRequest(text="Legacy single sample", reference_id="primary").model_dump(exclude_none=True) == {
        "text": "Legacy single sample", "reference_id": "primary", "checkpoint_id": "omnivoice", "speed": 1.0, "align_words": True}


@pytest.mark.parametrize("segments", [
    [], [{"text": "Different", "reference_id": "primary"}],
    [{"text": "Hello", "reference_id": "primary"}, {"text": "world", "reference_id": "primary"}],
    [{"text": " ", "reference_id": "primary"}],
    [{"text": "Hello world", "reference_id": "../escape"}],
    [{"text": "Hello world", "reference_id": "primary", "emotion": "unknown"}],
    [{"text": "Hello world", "reference_id": "primary", "speed": 3}],
    [{"text": "x", "reference_id": "primary"}] * 5,
])
def test_segment_schema_rejects_rewrites_invalid_delivery_and_unbounded_spans(segments):
    from pydantic import ValidationError
    from mymio_heart.schemas import SynthesisRequest
    with pytest.raises(ValidationError):
        SynthesisRequest.model_validate({"text": "Hello world", "reference_id": "primary", "segments": segments})

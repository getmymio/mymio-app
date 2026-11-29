import copy
import json

from mymio_heart.storage import Store
from mymio_heart.alignment import profile_language
from mymio_heart.schemas import GenerationOptions


def test_saved_voice_moves_engine_without_changing_recordings_or_routing(tmp_path):
    audio = tmp_path / "my-recording.wav"
    audio.write_bytes(b"unchanged user recording")
    profile = {"id": "voice", "name": "Łukasz", "reference_id": "ref", "checkpoint_id": "f5-polish",
               "samples": [{"reference_id": "ref", "emotion": "happy", "speech_type": "normal"}],
               "speed": 1.1, "generation": {"nfe_step": 64, "seed": 42, "target_rms": .1}}
    data = {"references": [{"id": "ref", "path": str(audio), "transcript": "Dziękuję!"}],
            "profiles": [copy.deepcopy(profile)], "checkpoints": [{"id": "f5-polish", "model": "F5TTS_Base", "language_codes": ["pl"]}],
            "jobs": [], "donations": [{"id": "donation", "amount": 5, "profile_id": "voice"}],
            "live_settings": {"default_profile_id": "voice", "rules": [{"profile_id": "voice", "min_amount": 5}]}}
    (tmp_path / "metadata.json").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    store = Store(tmp_path)
    migrated = store.find("profiles", "voice")
    assert migrated["checkpoint_id"] == "omnivoice"
    assert {key: migrated["generation"][key] for key in ("num_step", "seed", "language_id")} == {"num_step": 32, "seed": 42, "language_id": "pl"}
    assert GenerationOptions.model_validate(migrated["generation"]).guidance_scale == 2
    assert migrated["samples"] == profile["samples"] and migrated["speed"] == 1.1
    assert store.data["references"] == data["references"] and audio.read_bytes() == b"unchanged user recording"
    assert store.data["donations"] == data["donations"] and store.data["live_settings"] == data["live_settings"]
    backup = (tmp_path / "migrations/before-omnivoice.json").read_bytes()
    assert json.loads(backup)["profiles"] == [profile]
    Store(tmp_path)
    assert (tmp_path / "migrations/before-omnivoice.json").read_bytes() == backup


def test_multilingual_checkpoint_does_not_override_selected_profile_language():
    checkpoint = {"language_codes": ["en", "pl", "sv"], "languages": ["English", "Polish", "Swedish"]}
    assert profile_language({"generation": {"language_id": "pl"}}, checkpoint) == "pl"
    assert profile_language({}, checkpoint) is None


def test_existing_wire_options_cannot_override_new_canonical_controls():
    options = GenerationOptions.model_validate({"num_step": 16, "nfe_step": 64, "guidance_scale": 1.5,
                                                "cfg_strength": 3, "target_rms": .1})
    assert options.num_step == 16 and options.guidance_scale == 1.5
    assert "target_rms" not in options.model_dump()

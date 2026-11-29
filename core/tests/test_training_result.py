import json

import pytest

from mymio_heart.training_result import checkpoint_from_result


def test_adapter_result_keeps_shared_base_and_pins_its_own_files(tmp_path):
    base = tmp_path / "base"
    base.mkdir()
    run = tmp_path / "run"
    adapter = run / "checkpoints/adapter"
    adapter.mkdir(parents=True)
    (adapter / "adapter_config.json").write_text('{}', encoding="utf-8")
    (adapter / "adapter_model.safetensors").write_bytes(b"test adapter")
    (run / "result.json").write_text(json.dumps({"model": "OmniVoice", "base_path": str(base), "adapter_path": str(adapter), "language_ids": ["pl"]}), encoding="utf-8")
    result = checkpoint_from_result({"id": "omnivoice", "path": str(base)}, run, "My adaptation", "trained")
    assert result["path"] == str(base.resolve()) and result["supports_training"] is False
    assert len(result["adapter_files"]) == 2 and all(len(f["sha256"]) == 64 for f in result["adapter_files"])
    assert result["training_languages"] == ["pl"]


def test_adapter_result_cannot_escape_owned_output(tmp_path):
    run = tmp_path / "run"
    run.mkdir()
    (run / "result.json").write_text(json.dumps({"model": "OmniVoice", "base_path": str(tmp_path), "adapter_path": str(tmp_path)}), encoding="utf-8")
    with pytest.raises(ValueError, match="outside"):
        checkpoint_from_result({"path": str(tmp_path)}, run, "Invalid", "bad")

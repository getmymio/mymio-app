"""Validate an owned OmniVoice training result before exposing its adapter."""
import hashlib
import json
from pathlib import Path


def checkpoint_from_result(checkpoint, folder, name, identifier):
    folder = Path(folder).resolve()
    result = json.loads((folder / "result.json").read_text(encoding="utf-8"))
    base = Path(checkpoint["path"]).resolve()
    if result.get("model") != "OmniVoice" or Path(result.get("base_path") or "").resolve() != base:
        raise ValueError("The training result does not match its selected OmniVoice base model.")
    adapter = Path(result.get("adapter_path") or "").resolve()
    if not adapter.is_relative_to(folder) or not adapter.is_dir():
        raise ValueError("The training adapter is outside its owned output folder.")
    files = []
    for filename in ("adapter_config.json", "adapter_model.safetensors"):
        path = adapter / filename
        if not path.is_file() or path.stat().st_size == 0 or not path.resolve().is_relative_to(folder):
            raise ValueError("Training did not produce a complete local OmniVoice adapter.")
        with path.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        files.append({"filename": filename, "size_bytes": path.stat().st_size, "sha256": digest})
    return {**checkpoint, "id": identifier, "name": name, "engine": "omnivoice", "model": "OmniVoice",
            "path": str(base), "base_path": str(base), "base_checkpoint_id": checkpoint["id"],
            "adapter_path": str(adapter), "adapter_files": files,
            "supports_training": False, "training_method": "lora", "source_url": None,
            "training_languages": result.get("language_ids", []),
            "evaluation_sentence": result.get("evaluation_sentence"), "evaluation_language": result.get("evaluation_language")}

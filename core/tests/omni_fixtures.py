"""Tiny integrity-checked bundles for workflow tests that mock native generation."""
import hashlib
import json


def install_omni_checkpoint(store, identifier="base", *, language="pl", name="Fixture voice"):
    folder = store.root / "checkpoints" / identifier / "fixture"
    content = {
        "config.json": json.dumps({"architectures": ["OmniVoice"], "model_type": "omnivoice"}).encode(),
        "model.safetensors": b"fixture weights; never passed to a real tensor loader",
        "tokenizer.json": b'{"model":{"type":"BPE"}}',
        "tokenizer_config.json": b'{"tokenizer_class":"Qwen2Tokenizer"}',
        "audio_tokenizer/config.json": b'{"model_type":"higgs_audio_tokenizer"}',
        "audio_tokenizer/preprocessor_config.json": b'{"sampling_rate":24000}',
        "audio_tokenizer/model.safetensors": b"fixture codec; native generation is mocked",
    }
    assets = []
    for filename, data in content.items():
        path = folder / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        assets.append({"filename": filename, "size_bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()})
    names = {"en": "English", "pl": "Polish", "de": "German", "fr": "French", "it": "Italian", "sv": "Swedish", "es": "Spanish"}
    checkpoint = {"id": identifier, "name": name, "engine": "omnivoice", "model": "OmniVoice",
                  "repo": "fixture/OmniVoice", "revision": "1" * 40, "filename": "model.safetensors",
                  "path": str(folder), "vocab_path": str(folder / "tokenizer.json"),
                  "config_path": str(folder / "config.json"), "audio_tokenizer_path": str(folder / "audio_tokenizer"),
                  "files": assets, "languages": [names.get(language, language)], "language_codes": [language],
                  "supports_training": True}
    store.data["checkpoints"] = [c for c in store.data["checkpoints"] if c["id"] != identifier] + [checkpoint]
    store.save()
    return checkpoint

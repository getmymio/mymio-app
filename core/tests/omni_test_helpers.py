"""Small test doubles for engine lifecycle tests; native API tests are separate."""
from pathlib import Path


def bundle(directory: Path) -> dict:
    for name in ("config.json", "tokenizer.json", "tokenizer_config.json", "model.safetensors",
                 "audio_tokenizer/config.json", "audio_tokenizer/preprocessor_config.json", "audio_tokenizer/model.safetensors"):
        target = directory / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"fixture")
    return {"id": "omnivoice", "model": "OmniVoice", "engine": "omnivoice", "path": str(directory), "revision": "a" * 40}


def bridge(monkeypatch):
    """Stub only the heavy native boundary; retain real PCM/lifecycle/publishing."""
    from mymio_heart import omnivoice_runtime
    def generate(model, reference, text, speed, store, controls, *, cancelled=None):
        if cancelled is not None and cancelled.is_set():
            raise omnivoice_runtime.GenerationCancelled("Speech rendering was stopped before its audio was published.")
        result = model.generate(ref_audio=reference["path"], ref_text=reference["transcript"], text=text, speed=speed, **controls)
        if cancelled is not None and cancelled.is_set():
            raise omnivoice_runtime.GenerationCancelled("Speech rendering was stopped before its audio was published.")
        return result[:2]
    monkeypatch.setattr(omnivoice_runtime, "generate_audio", generate)

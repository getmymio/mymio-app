"""Isolated native OmniVoice LoRA worker, launched only through the GUI API.

Uses the bundled codec, native WebDataset processor/collator, PEFT builder and
OmniTrainer. Original recordings and base weights are never modified.
"""
import json
import math
import hashlib
import io
import os
import tarfile
import sys
import time
from collections import deque
from pathlib import Path
from typing import Callable


HARDWARE_FAILURE_PREFIX = "MYMIO_TRAINING_HARDWARE_FAILURE "
HARDWARE_FAILURE_MESSAGE = {
    "gpu_memory": "The NVIDIA GPU ran out of memory during fine-tuning. Close other GPU-heavy apps and retry. You can also create a cloned voice from a recording without training.",
    "cuda_runtime": "Fine-tuning lost access to NVIDIA CUDA. Check the NVIDIA driver and run Mymio Setup / repair for the CUDA runtime. Voice cloning from a recording is available on CPU.",
}


def _hardware_failure(error):
    message = str(error).casefold()
    if "out of memory" in message and ("cuda" in message or type(error).__name__ == "OutOfMemoryError"):
        return "gpu_memory"
    if "cuda" in message and any(word in message for word in ("driver", "device", "kernel", "runtime", "gpu")):
        return "cuda_runtime"
    return None


def report(message: str, progress: float | None = None, eta_seconds: int | None = None, **details):
    # tqdm writes partial carriage-return lines to stderr. The API merges both
    # streams, so start a new line before emitting its parseable JSON record.
    print("\nMYMIO_PROGRESS " + json.dumps({"message": message, "progress": progress, "eta_seconds": eta_seconds, **details}), flush=True)


class TrainingProgress:
    """Count successful optimizer calls; estimate time from measured intervals.

    The first update includes model/dataloader startup, so it contributes no
    interval. ETA stays unknown until two subsequent intervals are observed.
    Reports are throttled, while every actual optimizer update is counted.
    """
    def __init__(self, total_updates: int, emit: Callable = report, clock: Callable[[], float] = time.monotonic, interval: float = 1.0):
        if total_updates < 1:
            raise ValueError("Training needs at least one optimizer update.")
        self.total_updates = total_updates
        self.emit = emit
        self.clock = clock
        self.interval = interval
        self.completed_updates = 0
        self.previous_update: float | None = None
        self.last_report: float | None = None
        self.intervals: deque[float] = deque(maxlen=30)

    def update(self) -> None:
        current = self.clock()
        self.completed_updates += 1
        if self.previous_update is not None and current > self.previous_update:
            self.intervals.append(current - self.previous_update)
        self.previous_update = current
        remaining = max(0, self.total_updates - self.completed_updates)
        eta = math.ceil(sum(self.intervals) / len(self.intervals) * remaining) if len(self.intervals) >= 2 and remaining else None
        if self.last_report is None or current - self.last_report >= self.interval or not remaining:
            message = f"Training update {self.completed_updates:,} of {self.total_updates:,}. Keep Mymio open." if remaining else "Training updates finished. Saving your voice checkpoint."
            self.emit(message, min(98.0, 2 + self.completed_updates / self.total_updates * 96), eta_seconds=eta, completed_updates=self.completed_updates, total_updates=self.total_updates, phase="training" if remaining else "saving")
            self.last_report = current


def attach_optimizer_progress(trainer, tracker: TrainingProgress, synchronize: Callable[[], None] | None = None):
    """Attach to the real optimizer inside Accelerate, not checkpoint saves.

    PyTorch invokes a post-step hook only when optimizer.step() is executed.
    Accelerate skips that raw step on an overflow, so such calls are not counted.
    CUDA synchronization makes the measured event an actual completed update.
    """
    optimizer = getattr(trainer.optimizer, "optimizer", trainer.optimizer)
    if not hasattr(optimizer, "register_step_post_hook"):
        raise RuntimeError("This optimizer cannot report completed updates. Repair the OmniVoice training installation.")

    def completed(_optimizer, _args, _kwargs):
        if synchronize is not None:
            synchronize()
        tracker.update()
    return optimizer.register_step_post_hook(completed)


def prepare_audio(samples: list[dict], folder: Path, torch, torchaudio, emit: Callable = report) -> list[dict]:
    """Prepare stable mono PCM clips using bandlimited sinc resampling.

    No text alignment, denoising, or automatic speech cuts are invented here.
    Dataset manifests already supplied exact clip boundaries and transcripts.
    """
    from .training_data import inspect_wav, training_mono
    folder.mkdir(parents=True, exist_ok=True)
    resamplers = {}
    prepared = []
    for index, sample in enumerate(samples, 1):
        metadata = inspect_wav(Path(sample["path"]))
        if not 0.3 <= metadata["duration"] <= 30 or not sample["transcript"].strip():
            raise ValueError("Every training clip needs an exact transcript and a duration of 0.3–30 seconds.")
        import soundfile as sf
        mono, rate, channel = training_mono(sample["path"])
        audio = torch.from_numpy(mono).unsqueeze(0)
        if rate != 24000:
            if rate not in resamplers:
                resamplers[rate] = torchaudio.transforms.Resample(rate, 24000, resampling_method="sinc_interp_kaiser", lowpass_filter_width=64, rolloff=0.95, beta=14.0)
            audio = resamplers[rate](audio)
        peak = float(audio.abs().max())
        if peak > 0.999:
            audio = audio * (0.999 / peak)
        duration = audio.shape[-1] / 24000
        if not 0.3 <= duration <= 30:
            raise ValueError("A resampled training clip is outside 0.3–30 seconds. Adjust its manifest boundaries.")
        path = folder / f"clip-{index:04d}.wav"
        sf.write(str(path), audio.squeeze(0).cpu().numpy(), 24000, subtype="PCM_16")
        prepared.append({**sample, "path": str(path.resolve()), "duration": duration, 'channel_selection': channel})
        emit(f"Prepared recording {index:,} of {len(samples):,}.", index / len(samples), phase="preparing", prepared_samples=index, total_samples=len(samples))
    return prepared


class TrainingBudgetExceeded(RuntimeError):
    pass


class TrainingBudget:
    def __init__(self, seconds: float = 7200, clock=time.monotonic):
        if not isinstance(seconds, (int, float)) or isinstance(seconds, bool) or not math.isfinite(seconds) or not 1 <= seconds <= 7200:
            raise ValueError("Training's time budget must be between one second and two hours.")
        self.clock, self.seconds = clock, float(seconds)
        self.started = clock()

    def check(self, tracker=None):
        elapsed = self.clock() - self.started
        estimate = 0
        if tracker is not None and len(tracker.intervals) >= 2:
            estimate = sum(tracker.intervals) / len(tracker.intervals) * max(0, tracker.total_updates - tracker.completed_updates)
        if elapsed >= self.seconds or elapsed + estimate > self.seconds:
            raise TrainingBudgetExceeded("This training run exceeds its two-hour time budget based on completed updates. Use fewer training passes or reference-based voice cloning.")


def _write_json(path: Path, value) -> None:
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(path)


def _digest(path: Path) -> str:
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def validate_training_samples(samples: list[dict]) -> None:
    if not isinstance(samples, list) or len(samples) < 3:
        raise ValueError("Record at least three valid transcribed speech samples.")
    transcripts = set()
    for sample in samples:
        text = sample.get("transcript") if isinstance(sample, dict) else None
        if not isinstance(text, str) or not text.strip():
            raise ValueError("Every training recording needs its exact transcript.")
        from .training_checks import transcript_key
        key = transcript_key(text)
        if not key:
            raise ValueError("Every training recording needs spoken words in its exact transcript.")
        transcripts.add(key)
    if len(transcripts) < 3:
        raise ValueError("Training needs at least three different transcripts. Repeated takes of one sentence can be used for reference-based cloning; record several different prompts before finetuning.")


def encode_dataset(samples: list[dict], base_path: Path, output: Path, language: str | None,
                   budget: TrainingBudget, *, emit=report) -> dict:
    """Use the same local Higgs codec/feature extractor as upstream tokenization.

    WebDataset tar entries contain int16 (codebooks, frames) .npy arrays; exact
    labels live in UTF-8 JSONL. Manifest tuples are JSON, not whitespace-delimited
    data.lst paths, so Windows user folders containing spaces remain valid.
    """
    import gc
    import numpy as np
    import soundfile as sf
    import torch
    from transformers import AutoFeatureExtractor, HiggsAudioV2TokenizerModel

    output.mkdir(parents=True, exist_ok=True)
    codec_path = base_path / "audio_tokenizer"
    extractor = AutoFeatureExtractor.from_pretrained(str(codec_path), local_files_only=True)
    codec = HiggsAudioV2TokenizerModel.from_pretrained(str(codec_path), device_map="cuda:0", local_files_only=True)
    codec.eval()
    tar_path, labels_path = output / "audio-tokens.tar", output / "labels.jsonl"
    temporary_tar, temporary_labels = tar_path.with_suffix(".tar.part"), labels_path.with_suffix(".jsonl.part")
    labels = []
    try:
        with tarfile.open(temporary_tar, "w") as archive, temporary_labels.open("w", encoding="utf-8", newline="\n") as label_file:
            for index, sample in enumerate(samples, 1):
                budget.check()
                audio, rate = sf.read(sample["path"], dtype="float32", always_2d=True)
                if rate != 24000 or audio.shape[1] != 1:
                    raise ValueError("Prepared training audio must be mono 24 kHz PCM.")
                # Upstream JsonlDatasetReader uses the same 0.9 peak level.
                values = audio[:, 0]
                values = values / (float(np.max(np.abs(values))) + 1e-7) * .9
                with torch.inference_mode():
                    inputs = extractor(raw_audio=values, sampling_rate=24000, return_tensors="pt").to(codec.device)
                    tokens = codec.encode(inputs["input_values"]).audio_codes.squeeze(0)
                channels = getattr(codec.config, "num_quantizers", 8)
                if tokens.ndim != 2 or tokens.shape[0] != channels or not tokens.shape[1] or not bool(torch.isfinite(tokens).all()):
                    raise ValueError("A recording did not produce a valid complete audio-token sequence.")
                # Published OmniVoice audio IDs are 0..1023; int16 is the
                # official shard format, not a quantization of audio weights.
                if bool((tokens < 0).any()) or bool((tokens > 32767).any()):
                    raise ValueError("Audio token IDs cannot be stored in the native training format.")
                key = f"clip-{index:04d}"
                buffer = io.BytesIO()
                np.save(buffer, tokens.to(torch.int16).cpu().numpy(), allow_pickle=False)
                encoded = buffer.getvalue()
                member = tarfile.TarInfo(key + ".npy")
                member.size = len(encoded)
                archive.addfile(member, io.BytesIO(encoded))
                label = {"id": key, "text": sample["transcript"], "language_id": sample.get("language_id") or language or "None",
                         "num_tokens": int(tokens.shape[1]), "audio_duration": sample["duration"],
                         "source_reference_id": sample.get("id")}
                labels.append(label)
                label_file.write(json.dumps(label, ensure_ascii=False) + "\n")
                emit(f"Encoded recording {index:,} of {len(samples):,}.", 1 + index / len(samples), phase="encoding", encoded_samples=index, total_samples=len(samples))
                budget.check()
        temporary_tar.replace(tar_path)
        temporary_labels.replace(labels_path)
    finally:
        temporary_tar.unlink(missing_ok=True)
        temporary_labels.unlink(missing_ok=True)
        del codec, extractor
        gc.collect()
        torch.cuda.empty_cache()
    manifest = {"format": "mymio-local-webdataset-v1", "tar_uri": tar_path.resolve().as_uri(),
                "labels_path": str(labels_path.resolve()), "num_items": len(labels),
                "duration": sum(sample["duration"] for sample in samples), "labels": labels}
    _write_json(output / "manifest.json", manifest)
    return manifest


def build_training_config(config: dict, prepared_count: int, base: Path, output: Path, *, bf16: bool):
    from omnivoice.training.config import TrainingConfig
    from .schemas import TrainingRequest
    options = TrainingRequest.model_validate({"name": config.get("name", "Voice adapter"),
        **{key: config[key] for key in ("epochs", "lora_r", "lora_alpha", "lora_dropout", "learning_rate") if key in config}})
    if isinstance(config.get("epochs"), bool) or not isinstance(config.get("epochs"), int) or not 1 <= config["epochs"] <= 1000:
        raise ValueError("Choose between one and 1,000 training passes.")
    if prepared_count < 3:
        raise ValueError("Record at least three valid transcribed speech samples.")
    base_config = json.loads((base / "config.json").read_text(encoding="utf-8"))
    steps = prepared_count * config["epochs"]
    return TrainingConfig(
        output_dir=str(output), data_config=str(output / "dataset" / "manifest.json"),
        init_from_checkpoint=str(base), use_lora=True, lora_r=options.lora_r, lora_alpha=options.lora_alpha, lora_dropout=options.lora_dropout,
        audio_vocab_size=base_config["audio_vocab_size"], audio_mask_id=base_config["audio_mask_id"],
        num_audio_codebook=base_config["num_audio_codebook"], audio_codebook_weights=base_config["audio_codebook_weights"],
        steps=steps, learning_rate=options.learning_rate, attn_implementation="sdpa", mixed_precision="bf16" if bf16 else "fp16",
        batch_tokens=2048, min_sample_tokens=1, max_sample_tokens=2048, max_batch_size=1,
        gradient_accumulation_steps=1, num_workers=0, use_pinyin_ratio=0, instruct_ratio=0, only_instruct_ratio=0,
        save_steps=max(1, prepared_count), logging_steps=1, eval_steps=steps + 1, keep_last_n_checkpoints=1,
        use_deepspeed=False, resume_from_checkpoint=None, seed=42,
    )


def build_train_loader(manifest: dict, config, tokenizer):
    """Native processor/collator with strict validation and Windows-safe URLs."""
    from torch.utils.data import DataLoader
    from omnivoice.data.dataset import WebDatasetReader
    from omnivoice.data.processor import OmniVoiceSampleProcessor
    from omnivoice.data.collator import PaddingDataCollator
    from omnivoice.data.batching import StreamLengthGroupDataset

    class LocalTokenReader(WebDatasetReader):
        def __iter__(self):
            # WebDataset's StreamingOpen bypasses url2pathname for file URLs
            # on Windows, so /C:/...%20... cannot be opened. Open our own local
            # shards with pathlib; keep the native SampleDecoder and labels.
            import numpy as np
            import random
            from urllib.parse import urlparse
            from urllib.request import url2pathname
            for uri in self.urls:
                path = Path(url2pathname(urlparse(uri).path))
                with tarfile.open(path, "r") as archive:
                    members = [member for member in archive if member.isfile() and member.name.endswith(".npy")]
                    if len(members) != manifest["num_items"]:
                        raise ValueError("The local training token shard is incomplete. Prepare the dataset again.")
                    random.Random(self.epoch).shuffle(members)
                    for member in members:
                        if member.size > 8 * 1024 * 1024:
                            raise ValueError("A local training token array is unexpectedly large. Prepare the dataset again.")
                        with archive.extractfile(member) as source:
                            array = np.load(io.BytesIO(source.read()), allow_pickle=False)
                        yield self.sample_decoder({"__url__": uri, "__key__": Path(member.name).stem, "npy": array})

    processor = OmniVoiceSampleProcessor(text_tokenizer=tokenizer, num_channels=config.num_audio_codebook,
        audio_mask_id=config.audio_mask_id, prompt_ratio_range=config.prompt_ratio_range,
        mask_ratio_range=config.mask_ratio_range, drop_cond_ratio=config.drop_cond_ratio,
        language_ratio=config.language_ratio, use_pinyin_ratio=0, instruct_ratio=0, only_instruct_ratio=0)
    # Native batching otherwise silently drops overlong/malformed samples.
    # Validate every encoded clip once before starting optimizer work.
    for label in manifest["labels"]:
        style = "<|lang_start|>" + label["language_id"] + "<|lang_end|><|instruct_start|>None<|instruct_end|>"
        length = len(tokenizer(style).input_ids) + len(tokenizer("<|text_start|>" + label["text"] + "<|text_end|>").input_ids) + label["num_tokens"]
        if length > config.max_sample_tokens:
            raise ValueError("A training clip is too long for the local training memory budget. Split it using exact transcript boundaries and retry.")
    raw = LocalTokenReader([(manifest["tar_uri"], manifest["labels_path"], manifest["num_items"], manifest["duration"])], evaluation=False)
    grouped = StreamLengthGroupDataset(raw, batch_duration=config.batch_tokens, min_length=1,
        max_length=config.max_sample_tokens, max_sample=1, processor=processor, length_fn=lambda row: row["length"])
    return DataLoader(grouped, batch_size=None, num_workers=0, collate_fn=PaddingDataCollator(processor, config.batch_tokens), pin_memory=True)


def export_adapter(model, tokenizer, directory: Path, *, step: int, config) -> Path:
    """Save the official PEFT deployment files, without duplicating frozen base weights."""
    target = directory / f"checkpoint-{step}"
    if (target / "adapter_config.json").is_file() and (target / "adapter_model.safetensors").is_file():
        return target
    temporary = directory / f"checkpoint-{step}.part"
    temporary.mkdir(parents=True, exist_ok=True)
    model.save_pretrained(str(temporary), safe_serialization=True)
    tokenizer.save_pretrained(str(temporary))
    if not (temporary / "adapter_config.json").is_file() or not (temporary / "adapter_model.safetensors").is_file():
        raise RuntimeError("The training runtime did not export a complete LoRA adapter.")
    _write_json(temporary / "mymio_training.json", {"model": "OmniVoice", "base_path": config.init_from_checkpoint,
                "scheduled_step": step, "use_lora": True, "checkpoint_scope": "Adapter deployment files only; optimizer resume state is not stored."})
    temporary.replace(target)
    # Rotate only exact, own numeric checkpoint directories inside this job.
    for old in directory.glob("checkpoint-*"):
        if old != target and old.is_dir() and old.name.removeprefix("checkpoint-").isdigit():
            if not old.resolve().is_relative_to(directory.resolve()):
                raise RuntimeError("Refusing to rotate a checkpoint outside this training job.")
            import shutil
            shutil.rmtree(old)
    return target


def adapter_result(adapter: Path, base: Path, checkpoint: dict, *, completed: int, total: int,
                   scheduled: int, language_ids: list[str]) -> dict:
    files = [{"filename": name, "size_bytes": (adapter / name).stat().st_size, "sha256": _digest(adapter / name)}
             for name in ("adapter_config.json", "adapter_model.safetensors")]
    return {"model": "OmniVoice", "engine": "omnivoice", "path": str(base), "base_path": str(base),
            "adapter_path": str(adapter), "adapter_files": files, "language_ids": language_ids,
            "language_id": language_ids[0] if len(language_ids) == 1 else None,
            "completed_updates": completed, "total_updates": total,
            "skipped_optimizer_updates": max(0, scheduled - completed),
            "training": "native-omnivoice-lora", "base_revision": checkpoint.get("revision")}


def run(config_path: str):
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    import torch
    if not torch.cuda.is_available() or getattr(getattr(torch, "version", None), "hip", None):
        raise RuntimeError("OmniVoice finetuning needs an available NVIDIA CUDA GPU. Recording and voice cloning remain available on CPU.")
    if any(int(os.environ.get(name, "1")) != 1 for name in ("WORLD_SIZE", "LOCAL_WORLD_SIZE")):
        raise RuntimeError("Mymio trains on one local GPU. Remove external distributed-training settings and retry.")
    from peft import PeftModel
    import torchaudio
    from accelerate import Accelerator
    from accelerate.utils import set_seed
    from omnivoice.training.builder import build_model_and_tokenizer
    from omnivoice.training.trainer import OmniTrainer
    from .omnivoice_runtime import model_files

    config = json.loads(Path(config_path).read_text(encoding="utf-8"))
    checkpoint = config["checkpoint"]
    model_files(checkpoint)
    if checkpoint.get("adapter_path"):
        raise ValueError("Start training from the base OmniVoice model. Retraining an existing adapter is not supported by this wizard.")
    output, base = Path(config["output"]).resolve(), Path(checkpoint["path"]).resolve()
    output.mkdir(parents=True, exist_ok=True)
    budget = TrainingBudget(config.get("max_seconds", 7200))
    validate_training_samples(config["references"])
    report("Preparing your exact transcribed recordings for OmniVoice.", 0, phase="preparing")
    samples = prepare_audio(config["references"], output / "prepared-audio", torch, torchaudio)
    budget.check()
    language = config.get("language_id")
    manifest = encode_dataset(samples, base, output / "dataset", language, budget)
    native = build_training_config(config, len(samples), base, output, bf16=bool(torch.cuda.is_bf16_supported()))
    set_seed(native.seed)
    report("Loading the base model and preparing your small voice adapter.", 2, phase="preparing")
    model, tokenizer = build_model_and_tokenizer(native)
    if not isinstance(model, PeftModel) or not any(parameter.requires_grad for parameter in model.parameters()):
        raise RuntimeError("The installed runtime did not enable trainable OmniVoice LoRA adapters.")
    llm = getattr(model, "llm", None)
    if llm is not None:
        llm.config.use_cache = False
        checkpointing = getattr(llm, "gradient_checkpointing_enable", None)
        if callable(checkpointing):
            checkpointing(gradient_checkpointing_kwargs={"use_reentrant": False})
    loader = build_train_loader(manifest, native, tokenizer)

    class LocalTrainer(OmniTrainer):
        def _init_accelerator(self):
            # Native single-GPU training loop, without optional TensorBoard,
            # external launchers, distributed workers or console-only setup.
            return Accelerator(gradient_accumulation_steps=self.config.gradient_accumulation_steps,
                mixed_precision=self.config.mixed_precision, log_with=None, step_scheduler_with_optimizer=False)

        def save_checkpoint(self, step):
            budget.check()
            self.accelerator.wait_for_everyone()
            export_adapter(self.accelerator.unwrap_model(self.model), self.tokenizer, output,
                           step=step, config=self.config)

    trainer = LocalTrainer(model=model, config=native, train_dataloader=loader, tokenizer=tokenizer)
    if trainer.accelerator.num_processes != 1 or trainer.accelerator.device.type != "cuda":
        raise RuntimeError("OmniVoice training must run in one local CUDA process.")
    tracker = TrainingProgress(native.steps)
    hook = attach_optimizer_progress(trainer, tracker, synchronize=lambda: torch.cuda.synchronize(trainer.accelerator.device))
    optimizer = getattr(trainer.optimizer, "optimizer", trainer.optimizer)
    if not hasattr(optimizer, "register_step_pre_hook"):
        hook.remove()
        raise RuntimeError("This optimizer cannot enforce the training time budget. Repair the OmniVoice installation.")
    budget_hook = optimizer.register_step_pre_hook(lambda *_: budget.check(tracker))
    _write_json(output / "native-training-config.json", native.__dict__)
    report("Training your voice adapter. ETA will appear after completed updates.", 2,
           completed_updates=0, total_updates=native.steps, phase="training")
    try:
        trainer.train()
    finally:
        budget_hook.remove()
        hook.remove()
    if tracker.completed_updates < 1:
        raise RuntimeError("No optimizer updates completed. The base voice weights were not changed.")
    adapter = output / f"checkpoint-{trainer.global_step}"
    language_ids = sorted({label["language_id"] for label in manifest["labels"] if label["language_id"] != "None"})
    result = adapter_result(adapter, base, checkpoint, completed=tracker.completed_updates, total=native.steps,
                            scheduled=trainer.global_step, language_ids=language_ids)
    if config.get("reserved_ids"):
        result.update(evaluation_sentence=config["evaluation_sentence"], evaluation_language=config.get("evaluation_language"))
    _write_json(output / "result.json", result)
    report(f"Saved your voice adapter after {tracker.completed_updates:,} completed optimizer updates.", 99,
           completed_updates=tracker.completed_updates, total_updates=native.steps, phase="saving")


if __name__ == "__main__":
    try:
        run(sys.argv[1])
    except (OSError, RuntimeError) as error:
        if failure := _hardware_failure(error):
            print("\n" + HARDWARE_FAILURE_PREFIX + failure, flush=True)
        raise



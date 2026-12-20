"""Local-only OmniVoice integration. Model math and audio processing stay upstream.

The model package owns sampling, duration estimation, reference preprocessing,
voice attributes and audio decoding. Mymio owns installation, prompt reuse,
request limits, cancellation, scoped CPU layout acceleration and PCM transport.
"""
from __future__ import annotations

from collections import OrderedDict
from contextlib import contextmanager
from contextvars import ContextVar
from functools import lru_cache
import hashlib
import importlib.metadata
import importlib.util
import json
import math
import numbers
import pickle
import re
from pathlib import Path
import time
import unicodedata
import weakref

MAX_SECONDS = 300
MAX_PROMPTS = 24
MAX_DISK_PROMPTS = 128
PROMPT_VERSION = "omnivoice-prompt-v1"
_speech_passage = ContextVar("mymio_speech_passage", default=None)


class GenerationCancelled(RuntimeError):
    _mymio_cancelled = True


@contextmanager
def _passage_progress(index, total):
    """Preserve the caller's delivery-pass position through native stages."""
    if _speech_passage.get() is not None:
        yield
        return
    token = _speech_passage.set({"passage_index": index, "passage_total": total})
    try:
        yield
    finally:
        _speech_passage.reset(token)


def _report_stage(store, stage, *, progress=None, progress_basis="unknown", eta_seconds=None,
                  message=None, details=None):
    """Update only the currently owned operation, without exposing speech text."""
    from .observability import current_operation_id, get_observer
    identifier = current_operation_id()
    if identifier is not None:
        get_observer(store).update(identifier, stage=stage, progress=progress,
            progress_basis=progress_basis, eta_seconds=eta_seconds, status="running", message=message,
            details={**(_speech_passage.get() or {}), **(details or {})})


def _audio_decoder(model):
    """Find the native Higgs/DAC module actually invoked by codec.decode()."""
    codec = getattr(model, "audio_tokenizer", None)
    decoder = getattr(codec, "acoustic_decoder", None)
    if callable(getattr(decoder, "register_forward_pre_hook", None)):
        return decoder
    return getattr(codec, "decoder", None)


@lru_cache(maxsize=1)
def _pinned_chunk_planner():
    """The chunk calculation is specific to the OmniVoice revision we ship."""
    try:
        url = json.loads(importlib.metadata.distribution("omnivoice").read_text("direct_url.json") or "{}").get("url")
    except (importlib.metadata.PackageNotFoundError, OSError, ValueError, AttributeError):
        return False
    return url == "https://github.com/k2-fsa/OmniVoice/archive/08be0b4ccbac3e13e374e86fbfead4b4cac343e2.zip"


@contextmanager
def _observe_chunk_plan(model, state):
    original = getattr(model, "_generate_chunked", None)
    if getattr(original, "__module__", "") != "omnivoice.models.omnivoice" or not _pinned_chunk_planner():
        yield
        return

    from omnivoice.utils.text import chunk_text_punctuation

    def chunked(task, gen_config):
        state.pop("chunk_total", None)
        if task.batch_size == 1 and task.texts[0] and task.target_lens[0] > 0:
            # Read the model's own preprocessed input and exact target length.
            # This cheap planner call leaves its sampling and codec untouched.
            tokens_per_char = task.target_lens[0] / len(task.texts[0])
            budget = int(gen_config.audio_chunk_duration * model.audio_tokenizer.config.frame_rate / tokens_per_char)
            state["chunk_total"] = len(chunk_text_punctuation(text=task.texts[0], chunk_len=budget, min_chunk_len=3))
        return original(task, gen_config)

    previous = vars(model).get("_generate_chunked")
    # Mymio supplies a single text here. The short route does one task.
    state["chunk_total"] = 1
    model._generate_chunked = chunked
    try:
        yield
    finally:
        if previous is None:
            del model._generate_chunked
        else:
            model._generate_chunked = previous


@contextmanager
def _native_progress(model, store, steps):
    """Observe completed native passes; never change inputs, outputs or RNG.

    Each upstream GenerationTask owns a stable input_ids tensor. Its next
    task gets a fresh tensor. Report its position and step work separately,
    since decode and publication still follow the final diffusion step.
    """
    from .observability import Observer, current_operation_id, get_observer
    identifier, observer = current_operation_id(), get_observer(store)
    if identifier is None or not isinstance(observer, Observer):
        yield
        return
    handles, state = [], {"task_index": 0, "sampling_steps": 0, "sampling_seconds": 0.0}
    register = getattr(model, "register_forward_pre_hook", None)
    llm = getattr(model, "llm", None)
    valid_steps = type(steps) is int and steps > 0

    def chunk_details():
        index = state["task_index"]
        total = state.get("chunk_total")
        return {"scope": "stage", "task_index": index, "chunk_index": index,
                **({"chunk_total": total} if total and total >= index else {})}

    def begin_task(owner, args, kwargs):
        inputs = kwargs.get("input_ids", args[0] if args else None)
        if inputs is None or inputs is state.get("inputs"):
            return
        state.update(inputs=inputs, completed=0, started=time.perf_counter(), last_elapsed=0.0,
                     task_index=state["task_index"] + 1)
        details = chunk_details()
        _report_stage(store, "Generating speech", progress=0 if valid_steps else None,
            progress_basis="diffusion_steps" if valid_steps else "unknown",
            message="The model generates speech in chunks. Decoding and audio checks follow.",
            details={**details, **({"completed_steps": 0, "total_steps": steps} if valid_steps else {})})
        if details.get("chunk_total", 1) > 1 or details["chunk_index"] > 1:
            position = str(details["chunk_index"])
            if "chunk_total" in details:
                position += f" of {details['chunk_total']}"
            observer.emit(category="speech", event="speech_chunk_started", operation_id=identifier,
                message=f"Generating speech chunk {position}.",
                details={**details, **(_speech_passage.get() or {}), **({"total_steps": steps} if valid_steps else {})})

    def completed_pass(owner, args, output):
        if output is None or not state.get("task_index") or not valid_steps:
            return
        count = state["completed"] + 1
        state["completed"] = count
        elapsed = max(0.0, time.perf_counter() - state["started"])
        state["sampling_steps"] += 1
        state["sampling_seconds"] += max(0.0, elapsed - state["last_elapsed"])
        state["last_elapsed"] = elapsed
        # Unexpected future native layouts remain indeterminate; never claim
        # more than the actual observed fixed-step generation task supports.
        supported = count <= steps
        remaining = elapsed * (steps - count) / count if supported else None
        _report_stage(store, "Generating speech", progress=100 * count / steps if supported else None,
            progress_basis="diffusion_steps" if supported else "unknown", eta_seconds=remaining,
            message="Time remaining is estimated for the current chunk.",
            details={**chunk_details(), "completed_steps": count,
                     "total_steps": steps, "elapsed_seconds": elapsed, "eta_estimated": True})

    def decoder_details():
        index, total = state.get("decode_index", 0), state.get("chunk_total")
        return {"scope": "stage", **({"chunk_index": index, "chunk_total": total} if total and 1 <= index <= total else {})}

    def decoding(owner, args):
        state["decode_index"] = state.get("decode_index", 0) + 1
        _report_stage(store, "Decoding speech audio", details=decoder_details())

    def decoded(owner, args, output):
        if output is not None:
            _report_stage(store, "Finishing decoded audio", details=decoder_details())

    try:
        if callable(register) and callable(getattr(llm, "register_forward_hook", None)):
            handles.append(register(begin_task, with_kwargs=True))
            handles.append(llm.register_forward_hook(completed_pass, always_call=True))
        decoder = _audio_decoder(model)
        if callable(getattr(decoder, "register_forward_pre_hook", None)):
            handles.append(decoder.register_forward_pre_hook(decoding))
            handles.append(decoder.register_forward_hook(decoded, always_call=True))
        with _observe_chunk_plan(model, state):
            yield
        if state["task_index"] > 1 and state["sampling_steps"]:
            observer.emit(category="speech", event="speech_chunks_generated", operation_id=identifier,
                message=f"Generated {state['task_index']} speech chunks in {state['sampling_steps']} model steps.",
                details={**(_speech_passage.get() or {}), "chunks": state["task_index"],
                         "sampling_steps": state["sampling_steps"], "sampling_seconds": round(state["sampling_seconds"], 3)})
    finally:
        for handle in reversed(handles):
            handle.remove()
        state.clear()


def _weight_files(directory: Path) -> list[Path]:
    single = directory / "model.safetensors"
    if single.is_file():
        return [single]
    index = directory / "model.safetensors.index.json"
    if not index.is_file():
        raise ValueError("The OmniVoice model weights are missing. Download or repair OmniVoice in Models.")
    value = json.loads(index.read_text(encoding="utf-8"))
    names = sorted(set(value.get("weight_map", {}).values()))
    if not names or any(not isinstance(name, str) for name in names):
        raise ValueError("The OmniVoice weight index is invalid. Repair this model in Models.")
    files = [directory / name for name in names]
    if any(not item.resolve().is_relative_to(directory.resolve()) or not item.is_file() for item in files):
        raise ValueError("The OmniVoice model is incomplete. Repair this model in Models.")
    return [index, *files]


def model_files(checkpoint: dict) -> list[Path]:
    """Require the complete local bundle so upstream never fetches a codec/ASR."""
    if str(checkpoint.get("engine", "omnivoice")).lower() != "omnivoice" or checkpoint.get("model") != "OmniVoice":
        raise ValueError("This is a legacy speech model. Select OmniVoice in Models.")
    directory = Path(checkpoint.get("path") or "")
    if not directory.is_dir():
        raise ValueError("Download OmniVoice in Models before generating speech.")
    required = [directory / name for name in (
        "config.json", "tokenizer.json", "tokenizer_config.json",
        "audio_tokenizer/config.json", "audio_tokenizer/preprocessor_config.json",
    )]
    if any(not item.is_file() or item.stat().st_size == 0 for item in required):
        raise ValueError("OmniVoice's local tokenizer or codec files are missing. Repair this model in Models.")
    return [*required, *_weight_files(directory), *_weight_files(directory / "audio_tokenizer"), *adapter_files(checkpoint)]


def validate_checkpoint_assets(store, checkpoint: dict) -> None:
    """Check the local bundle without importing a model runtime."""
    from .catalog import adapter_ready, bundle_ready

    paths = model_files(checkpoint)
    if any(path.stat().st_size <= 0 for path in paths):
        raise ValueError("An OmniVoice model file is empty. Repair the model in Models before generating speech.")
    if (checkpoint.get("files") and not bundle_ready(store, checkpoint)) or not adapter_ready(store, checkpoint):
        raise ValueError("The OmniVoice model or adapter failed its integrity check. Repair the model in Models before generating speech.")


def adapter_files(checkpoint: dict) -> list[Path]:
    path = checkpoint.get("adapter_path")
    if not path:
        return []
    directory = Path(path)
    required = [directory / "adapter_config.json", directory / "adapter_model.safetensors"]
    if not directory.is_dir() or any(not item.is_file() or not item.stat().st_size for item in required):
        raise ValueError("This trained voice adapter is incomplete. Retrain it or select the base OmniVoice model.")
    return required


def checkpoint_fingerprint(checkpoint: dict, *, store=None) -> tuple:
    if checkpoint.get('id') == 'fish-drama3':
        from .fish_assets import checkpoint_fingerprint as fish_fingerprint, ready_assets
        stamp = fish_fingerprint(checkpoint)
        if store is None:
            return stamp
        from .fish_backend import fingerprint as worker_fingerprint
        return (*stamp, worker_fingerprint(ready_assets(store)))
    manifest = tuple(sorted((item.get("filename"), item.get("size_bytes"), item.get("sha256")) for item in checkpoint.get("adapter_files", [])))
    return (checkpoint.get("revision"), manifest, *(tuple((str(item.resolve()), item.stat().st_size,
             item.stat().st_mtime_ns, item.stat().st_ino)) for item in model_files(checkpoint)))


def load_model(checkpoint: dict, device: str, store):
    model_files(checkpoint)
    if checkpoint.get("adapter_path"):
        # Only app-managed, hash-registered adapters are available in the
        # catalog. The official loader merges into memory, never base files.
        manifests = {item["filename"]: item for item in checkpoint.get("adapter_files", [])}
        for item in adapter_files(checkpoint):
            expected = manifests.get(item.name)
            if not expected or not expected.get("sha256"):
                raise ValueError("This voice adapter has not been registered with verified files. Retrain it in Mymio.")
            with item.open("rb") as source:
                digest = hashlib.file_digest(source, "sha256").hexdigest()
            if digest != expected["sha256"] or item.stat().st_size != expected["size_bytes"]:
                raise ValueError("This trained voice adapter has changed. Retrain it or select the base OmniVoice model.")
    import torch
    from omnivoice import OmniVoice
    # CPU FP32 + SDPA matches the model selected in the user's listening test.
    # CPU FP16 and unverified BF16/autocast are deliberately not substituted.
    native_device = "cuda" if device == "rocm" else device
    model = OmniVoice.from_pretrained(
        str(Path(checkpoint["path"]).resolve()), device_map=native_device,
        dtype=torch.float16 if device in ("cuda", "rocm", "xpu") else torch.float32,
        attn_implementation="sdpa", load_asr=False, local_files_only=True,
    )
    if checkpoint.get("adapter_path"):
        from omnivoice.utils.lora import load_lora_adapter
        model = load_lora_adapter(model, str(Path(checkpoint["adapter_path"]).resolve()), merge=True)
    # OmniVoice recomputes the complete bidirectional sequence at every
    # diffusion step and consumes only hidden states. Autoregressive K/V
    # caches are never passed back in; retaining/copying them wastes memory.
    # Scope this to our inference instance, after any adapter merge. Neither
    # the saved config nor the separate chat model is changed.
    llm_config = getattr(getattr(model, "llm", None), "config", None)
    if llm_config is not None and hasattr(llm_config, "use_cache"):
        llm_config.use_cache = False
    model.eval()
    from .speech_cpu import requested_mode, quantize_llm
    model._mymio_cpu_precision = "fp32"
    if device == "cpu" and requested_mode(store) == "int8":
        model._mymio_int8_layers = quantize_llm(model, torch)
        model._mymio_cpu_precision = "int8"
    model._mymio_prompt_cache = OrderedDict()
    model._mymio_checkpoint_fingerprint = checkpoint_fingerprint(checkpoint)
    model._mymio_cpu_last_threads = None

    model_ref, store_ref = weakref.ref(model), weakref.ref(store)
    def status():
        from .speech_cpu import requested_mode, requested_threads
        current, workspace = model_ref(), store_ref()
        if current is None or workspace is None:
            return {}
        precision = current._mymio_cpu_precision
        return {"requested_mode": requested_mode(workspace), "mode": precision,
                "requested_threads": requested_threads(workspace),
                "effective_threads": current._mymio_cpu_last_threads,
                "hardware_supported": None, "fallback": False,
                "acceleration": dict(getattr(current, "_mymio_cpu_acceleration_stats", {})),
                "message": ("OmniVoice uses experimental INT8 CPU linear layers with a full-precision audio codec. Lower precision can change pronunciation and voice matching. Automatic uses up to eight CPU threads." if precision == "int8" else
                            "OmniVoice uses full-precision CPU speech with native SDPA attention. Automatic skips unused padded transformer positions on supported requests; Compatibility keeps the original layout. Automatic uses up to eight CPU threads.")}

    # Keep the existing Settings/status contract without advertising F5's BF16
    # sampling wrapper for an entirely different architecture.
    model._mymio_cpu_sampler = status
    return model


def _package_version() -> str:
    try:
        return importlib.metadata.version("omnivoice")
    except importlib.metadata.PackageNotFoundError:
        return "source"


def normalization_capabilities() -> dict:
    """No FST/native imports during application status requests."""
    numbers = importlib.util.find_spec("num2words") is not None
    native_english = importlib.util.find_spec("tn") is not None
    return {"available": numbers or native_english,
            "english": "native" if native_english else "integers" if numbers else "not-installed",
            "other_languages": "integers" if numbers else "not-installed",
            "message": "Number reading uses the selected speech or recording language. With no known language, digits are kept as written. English can use native normalization. Other supported languages convert standalone integers while preserving decimals, dates, IDs and native speech tags."}


def _normalization(text: str, language, options: dict, *, native_numbers=True) -> str:
    if not options.get("normalize_text"):
        return text
    if not language or str(language).strip().casefold() == 'auto':
        # The script cannot establish the language in which digits should be read.
        options["normalize_text"] = False
        return text
    capability = normalization_capabilities()
    language_code = str(language).strip().casefold() if language is not None else None
    english = language_code in ("en", "eng", "english")
    chinese = language_code in ("zh", "zho", "chinese")
    if native_numbers and ((english and capability["english"] == "native") or chinese):
        from omnivoice.utils.text import normalize_text
        spoken = normalize_text(text, "en" if english else "zh")
    else:
        if (native_numbers and english and capability["english"] == "not-installed") or not capability["available"]:
            raise ValueError("Number normalization is not installed. Run Mymio Setup / repair or switch number normalization off.")
        try:
            from num2words import num2words
        except ImportError as error:
            raise ValueError("Number normalization is not installed for this language. Run Mymio Setup / repair or switch number normalization off.") from error
        code = language_code or "en"
        code = {"english":"en", "eng":"en", "polish":"pl", "pol":"pl",
                "german":"de", "deu":"de", "french":"fr", "fra":"fr",
                "italian":"it", "ita":"it", "swedish":"sv", "swe":"sv",
                "spanish":"es", "spa":"es"}.get(code, code)
        # Convert only standalone integers, including before sentence-ending
        # punctuation. Native non-English fallback replaces every digit run,
        # which can turn decimals, dates, model names and IDs into bad speech.
        # Keep all protected native tags/phonemes byte-for-byte.
        def integer(match):
            token = match.group()
            if len(token) > 36 or (len(token) > 1 and token.startswith("0")):
                return token
            try:
                return num2words(int(token), lang=code)
            except (NotImplementedError, ValueError, OverflowError):
                return token
        protected = r"\[[^\]\r\n]*\]"
        if not native_numbers:
            protected += r"|<\|phoneme_start\|>[^<>\r\n]+<\|phoneme_end\|>"
        pieces = re.split(f"({protected})", text)
        for index in range(0, len(pieces), 2):
            pieces[index] = re.sub(r"(?<![\w.,:/+\-$€£¥%])\d+(?![\w:/+\-$€£¥%]|[.,]\d)", integer, pieces[index])
        spoken = "".join(pieces)
    # Preflight and generation must estimate/read the identical expanded text.
    # Otherwise a short string of digits can bypass our duration limit and
    # normalization runs a second time inside native generation.
    if len(spoken) > 20000:
        raise ValueError("Reading these numbers creates too much speech. Split the message into shorter passages.")
    options["normalize_text"] = False
    return spoken


def _speech_linebreaks(text: str) -> str:
    """Keep word boundaries before upstream deletes CR/LF in _combine_text.

    This is derived model input. User text, transcripts and recordings are
    unchanged. Both duration estimation and generation consume this same form.
    """
    return re.sub(r"[ \t]*[\r\n]+[ \t]*", " ", text)


def prepare_text(text: str, language, options: dict, *, native_numbers=True) -> str:
    """The same derived text for duration planning and native generation."""
    return _normalization(_speech_linebreaks(unicodedata.normalize("NFC", text)), language, options,
                          native_numbers=native_numbers)


def reference_prompt(model, reference: dict, store, preprocess: bool):
    from .engine import _render_measurements
    timings = _render_measurements.get()
    if timings is None:
        return _reference_prompt(model, reference, store, preprocess)
    started = time.perf_counter()
    try:
        return _reference_prompt(model, reference, store, preprocess)
    finally:
        timings['preparation_seconds'] += time.perf_counter() - started


def _reference_prompt(model, reference: dict, store, preprocess: bool):
    text = reference.get("transcript")
    if not isinstance(text, str) or not text.strip():
        raise ValueError("Add the exact transcript to this voice recording before generating speech. Automatic reference transcription is not enabled.")
    _report_stage(store, "Preparing voice recording")
    path = Path(reference["path"])
    with path.open("rb") as source:
        content_hash = hashlib.file_digest(source, "sha256").hexdigest()
    # Match target-text normalization before tokenization and duration planning.
    # Canonical text also retains existing NFC cache keys while bypassing old
    # decomposed-text prompts. The user's saved transcript stays unchanged.
    normalized_text = unicodedata.normalize("NFC", text)
    identity = {"format": PROMPT_VERSION, "runtime": _package_version(),
                "checkpoint": getattr(model, "_mymio_checkpoint_fingerprint", None),
                "reference_sha256": content_hash, "transcript": normalized_text, "preprocess": preprocess}
    prepared_text = _speech_linebreaks(normalized_text)
    if prepared_text != normalized_text:
        # Existing one-line prompts remain reusable. Old multiline prompts
        # must be regenerated rather than loading a fused-word transcript.
        identity["transcript_preprocessing"] = "linebreak-spaces-v1"
    key = hashlib.sha256(json.dumps(identity, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()
    cache = getattr(model, "_mymio_prompt_cache", None)
    if cache is None:
        cache = model._mymio_prompt_cache = OrderedDict()
    if key in cache:
        cache.move_to_end(key)
        return cache[key]

    import torch
    from omnivoice import VoiceClonePrompt
    directory = store.root / "voice-prompts" / "omnivoice"
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / (key + ".pt")
    prompt = None
    if target.is_file():
        try:
            prompt = VoiceClonePrompt.load(str(target), map_location="cpu")
            _validate_prompt(prompt, torch)
        except (OSError, ValueError, RuntimeError, EOFError, KeyError, TypeError, pickle.UnpicklingError):
            # This is an app-owned derived cache, never an uploaded checkpoint.
            # Re-encode a corrupt/incompatible cache from the unchanged WAV.
            target.unlink(missing_ok=True)
            prompt = None
    if prompt is None:
        with torch.inference_mode():
            prompt = model.create_voice_clone_prompt(str(path), ref_text=prepared_text, preprocess_prompt=preprocess)
        _validate_prompt(prompt, torch)
        prompt.ref_audio_tokens = prompt.ref_audio_tokens.detach().cpu()
        from .storage import new_id
        temporary = directory / (key + "." + new_id() + ".tmp")
        try:
            prompt.save(str(temporary))
            temporary.replace(target)
        finally:
            temporary.unlink(missing_ok=True)
    cache[key] = prompt
    while len(cache) > MAX_PROMPTS:
        cache.popitem(last=False)
    # Derived prompts are small, but edits/retired recordings must not leave
    # an unbounded disk cache. Only this managed cache's own .pt files rotate.
    files = sorted(directory.glob("*.pt"), key=lambda item: item.stat().st_mtime_ns)
    for old in files[:-MAX_DISK_PROMPTS]:
        if old != target:
            old.unlink(missing_ok=True)
    return prompt


def _validate_prompt(prompt, torch):
    tokens = prompt.ref_audio_tokens
    if (not isinstance(prompt.ref_text, str) or not prompt.ref_text.strip()
            or not math.isfinite(float(prompt.ref_rms)) or prompt.ref_rms <= 0
            or not torch.is_tensor(tokens) or tokens.ndim != 2 or not tokens.numel()
            or tokens.dtype not in (torch.int16, torch.int32, torch.int64)
            or not bool(torch.isfinite(tokens).all())):
        raise ValueError("The reference recording did not produce a valid OmniVoice prompt. Check that it contains clear speech and an exact transcript.")


def _report_fixed_pacing(store, estimator, spoken, prompt, frame_rate, target):
    """Compare a requested speech budget to this speaker's ordinary 1x timing."""
    try:
        frames = estimator(spoken, prompt.ref_text, prompt.ref_audio_tokens.shape[-1], 1.0)
    except (ArithmeticError, TypeError, ValueError, RuntimeError):
        # An unavailable diagnostic must not block a deliberate Studio cue length.
        return
    if isinstance(frames, bool) or not isinstance(frames, numbers.Real) or not math.isfinite(frames) or frames <= 0:
        return
    natural = float(frames) / frame_rate
    # A few codec frames on a short word are too little evidence to flag.
    if abs(target - natural) < max(.4, .25 * natural):
        return
    from .observability import observe
    direction = "stretch" if target > natural else "rush"
    observe(store, category="speech", event="fixed_duration_pacing", level="warning",
            message=f"The {target:.2f}-second target may {direction} this reading. "
                    f"The reference suggests {natural:.2f} seconds at normal speed. "
                    "Turn off fixed duration to compare the natural pace.",
            details={"target_seconds": target, "estimated_seconds": round(natural, 3)})


@contextmanager
def _cancel_hook(model, cancelled):
    def check(*_):
        if cancelled is not None and cancelled.is_set():
            raise GenerationCancelled("Speech rendering was stopped before its audio was published.")
    check()
    handles = []
    try:
        # Upstream has no public streaming/cancellation callback. Temporary
        # hooks interrupt between native diffusion passes without editing its
        # implementation, tensor math or installed source.
        for owner in (getattr(model, "llm", None), _audio_decoder(model)):
            register = getattr(owner, "register_forward_pre_hook", None)
            if callable(register) and cancelled is not None:
                handles.append(register(check))
        yield check
        check()
    finally:
        for handle in handles:
            handle.remove()


def generate_audio(model, reference: dict, text: str, speed: float, store,
                   controls: dict, *, cancelled=None) -> tuple[object, int]:
    import numpy as np
    import torch
    from .speech_cpu import _cpu_threads, requested_threads, requested_mode
    if isinstance(speed, bool) or not isinstance(speed, numbers.Real) or not math.isfinite(speed) or not 0.5 <= speed <= 2:
        raise ValueError("Speech speed must be between 0.5 and 2.")
    if not isinstance(text, str) or not text.strip() or "\x00" in text or len(text) > 5000:
        raise ValueError("Enter between one and 5,000 characters of meaningful speech text without null characters.")
    options = dict(controls)
    seed = options.pop("seed", None)
    from .language_codes import generation_language
    language = generation_language(options, reference)
    options.pop("language_id", None)
    if options.get("duration") is not None and options["duration"] > MAX_SECONDS:
        raise ValueError("Speech duration must not exceed five minutes.")
    languages = getattr(model, "supported_language_ids", None)
    names = getattr(model, "supported_language_names", None)
    if language and callable(languages):
        accepted = set(languages())
        accepted_names = {item.lower() for item in names()} if callable(names) else set()
        if language not in accepted and language.lower() not in accepted_names:
            raise ValueError("OmniVoice does not recognize this language. Choose a supported language in the voice settings.")
    _report_stage(store, "Preparing speech text")
    spoken = prepare_text(text, language, options)
    device = str(getattr(model, "device", "cpu")).split(":", 1)[0]
    threads = requested_threads(store) or min(8, __import__("os").cpu_count() or 1)
    with _cancel_hook(model, cancelled) as check, _cpu_threads(torch, threads if device == "cpu" else 0):
        if device == "cpu":
            model._mymio_cpu_last_threads = torch.get_num_threads()
        prompt = reference_prompt(model, reference, store, options.get("preprocess_prompt", True))
        check()
        estimator = getattr(model, "_estimate_target_tokens", None)
        frame_rate = getattr(getattr(getattr(model, "audio_tokenizer", None), "config", None), "frame_rate", None)
        if callable(estimator) and isinstance(frame_rate, numbers.Real) and frame_rate > 0:
            if options.get("duration") is None:
                frames = estimator(spoken, prompt.ref_text, prompt.ref_audio_tokens.shape[-1], float(speed))
                if frames > frame_rate * MAX_SECONDS:
                    raise ValueError("This passage is estimated to exceed the five-minute speech limit. Split it into shorter passages.")
            else:
                _report_fixed_pacing(store, estimator, spoken, prompt, frame_rate, options["duration"])
        # Fork only the already-used device; CPU generation never initializes
        # CUDA just to seed randomness. Restore RNG state after fixed seeds.
        devices = [model.device] if device in ("cuda", "xpu") else []
        rng_settings = {"device_type": "xpu"} if device == "xpu" else {}
        mps_state = torch.mps.get_rng_state() if seed is not None and device == "mps" else None
        try:
            with torch.random.fork_rng(devices=devices, enabled=seed is not None, **rng_settings):
                if seed is not None:
                    torch.random.default_generator.manual_seed(seed)
                    if device in ("cuda", "xpu"):
                        accelerator = getattr(torch, device)
                        with accelerator.device(model.device):
                            accelerator.manual_seed(seed)
                    elif device == "mps":
                        torch.mps.manual_seed(seed)
                with torch.inference_mode():
                    from .speech_acceleration import accelerate_cpu
                    stats = {"requested": device == "cpu" and requested_mode(store) == "auto"}
                    try:
                        # Retain native sampling, precision, reference and codec.
                        # Only recognized FP32 CPU layouts omit unused CFG pads.
                        # Compatibility/INT8/GPU requests keep their native path.
                        with _native_progress(model, store, options.get("num_step", 32)), accelerate_cpu(model, pack_cfg=stats["requested"], stats=stats):
                            generated = model.generate(text=spoken, language=language, speed=float(speed), voice_clone_prompt=prompt, **options)
                    finally:
                        model._mymio_cpu_acceleration_stats = stats
        finally:
            if mps_state is not None:
                torch.mps.set_rng_state(mps_state)
        check()
    _report_stage(store, "Checking generated audio")
    if not isinstance(generated, (list, tuple)) or len(generated) != 1:
        raise RuntimeError("OmniVoice returned an invalid number of audio buffers.")
    audio = np.asarray(generated[0])
    rate = getattr(model, "sampling_rate", None)
    if isinstance(rate, bool) or not isinstance(rate, numbers.Real) or not math.isfinite(rate) or int(rate) != rate or not 8000 <= rate <= 192000:
        raise RuntimeError("The model returned an invalid sample rate.")
    if audio.ndim != 1 or not len(audio):
        raise RuntimeError("The model returned an empty or invalid audio buffer.")
    if not np.isfinite(audio).all() or not np.any(audio):
        raise RuntimeError("The model returned non-finite or silent audio.")
    if len(audio) > int(rate) * MAX_SECONDS:
        raise RuntimeError("The generated speech exceeds the five-minute output limit. Shorten the message.")
    return audio, int(rate)

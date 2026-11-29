"""Optional local, audio-derived word timestamps. No duration-based fake alignment."""
import asyncio
import gc
import importlib.util
import json
import logging
import math
import re
import sys
import threading
import unicodedata
from difflib import SequenceMatcher
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from .audio_hardware import CAPTION_ACCELERATORS, TINY_CAPTION_THREADS, caption_preference, caption_target, threads_for
from .storage import Store, new_id
from .asset_integrity import FileVerifier
from .language_codes import WHISPER_LANGUAGE_CODES as _WHISPER_CODES
from . import media_word_timing

MODEL = "openai/whisper-tiny"
_manifest = json.loads(Path(__file__).with_name("alignment_manifest.json").read_text(encoding="utf-8"))
_verifier = FileVerifier()
_logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/alignment", tags=["Word timing"])
_lock = threading.Lock()
_pipeline = None
_loaded_path: str | None = None
_loaded_threads: int | None = None
_loaded_device: str | None = None
_target_device: str | None = None

_LANGUAGE_NAMES = {"english": "en", "polish": "pl", "german": "de", "french": "fr", "italian": "it",
                   "swedish": "sv", "spanish": "es", "chinese": "zh", "japanese": "ja", "korean": "ko",
                   "portuguese": "pt", "russian": "ru", "greek": "el", "finnish": "fi", "dutch": "nl",
                   "danish": "da", "norwegian": "no", "hungarian": "hu", "turkish": "tr", "arabic": "ar",
                   "czech": "cs", "slovak": "sk", "ukrainian": "uk", "romanian": "ro", "bulgarian": "bg"}


def profile_language(profile: dict | None, checkpoint: dict | None = None) -> str | None:
    """A multilingual engine's selected voice language belongs to the profile."""
    if isinstance(profile, dict):
        generation = profile.get("generation") or {}
        from .language_codes import generation_language, speech_language_id
        code = speech_language_id(generation_language(generation, profile))
        if code:
            return code
    return checkpoint_language(checkpoint, speech=True)


def voice_language_context(store, profile: dict | None, checkpoint: dict | None = None) -> dict:
    """Resolve declared voice metadata without guessing from text or names.

    A saved voice language is intentional. Otherwise use the single known
    language across its recordings, then an unambiguous trained checkpoint.
    Mixed recording labels cannot silently select the first sample language.
    This reads metadata only and never loads ASR or writes a profile.
    """
    selected = profile_language(profile)
    if selected:
        return {'language': selected, 'source': 'profile'}
    if isinstance(profile, dict):
        from .voice_samples import profile_with_reference_languages
        samples = (profile_with_reference_languages(store, profile)['samples'] if profile.get('reference_id')
                   else profile.get('samples', []))
        labels = {profile_language(sample) for sample in samples}
        with store.lock:
            if checkpoint is None:
                checkpoint = next((item for item in store.data.get('checkpoints', [])
                                   if item.get('id') == profile.get('checkpoint_id')), None)
        labels.discard(None)
        if len(labels) == 1:
            return {'language': next(iter(labels)), 'source': 'sample'}
    selected = checkpoint_language(checkpoint, speech=True)
    return {'language': selected, 'source': 'checkpoint' if selected else None}


def checkpoint_language(checkpoint: dict | None, *, speech=False) -> str | None:
    """Use an unambiguous declared language, never guess from text or a name.

    Legacy display labels can predate a source's full multilingual metadata.
    Prefer explicit ISO codes; named-only metadata needs an immutable source
    revision before it can constrain recognition. Mixed/unknown codes remain
    automatic, rather than selecting the first language in a model's list.
    """
    if not isinstance(checkpoint, dict):
        return None
    codes, languages = checkpoint.get("language_codes"), checkpoint.get("languages")
    if codes is not None and (not isinstance(codes, list) or any(not isinstance(value, str) for value in codes)):
        return None
    if languages is not None and (not isinstance(languages, list) or any(not isinstance(value, str) for value in languages)):
        return None
    if languages and len(set(value.casefold() for value in languages)) > 1:
        return None
    if codes:
        from .language_codes import speech_language_id
        normalized = {speech_language_id(value) if speech else value.casefold() for value in codes}
        if len(normalized) != 1 or None in normalized or (not speech and not normalized <= _WHISPER_CODES):
            return None
        code = next(iter(normalized))
        named = (speech_language_id(languages[0]) if speech else _LANGUAGE_NAMES.get(languages[0].casefold())) if languages else None
        return None if named is not None and named != code else code
    if not isinstance(checkpoint.get("revision"), str) or not re.fullmatch(r"[a-fA-F0-9]{40}", checkpoint["revision"]):
        return None
    if speech and languages:
        from .language_codes import speech_language_id
        return speech_language_id(languages[0])
    return _LANGUAGE_NAMES.get(languages[0].casefold()) if languages else None


def recognizer_status(store: Store) -> dict:
    """Inspect the owned cache without importing the speech runtime."""
    tiny_path, media_path = str(model_folder(store)), str(media_word_timing.model_path(store))
    selected_path = media_path if store.data.get('alignment_backend') == 'media-base' else tiny_path
    active = _pipeline is not None and _loaded_path == selected_path
    return {"loaded": _pipeline is not None and _loaded_path in (tiny_path, media_path), "busy": _lock.locked(),
            "device": _loaded_device if active else None, "target_device": _target_device if active else None}


def _clear_loaded(*, collect: bool = False, failed_device: str | None = None):
    global _pipeline, _loaded_path, _loaded_threads, _loaded_device, _target_device
    previous, _pipeline, _loaded_path, _loaded_threads = _pipeline, None, None, None
    device = _loaded_device or failed_device
    _loaded_device = _target_device = None
    if isinstance(previous, media_word_timing.MediaWordTiming):
        previous.close()
    had_model = previous is not None
    del previous
    accelerator = device in CAPTION_ACCELERATORS
    if (collect and had_model) or accelerator:
        gc.collect()
    if accelerator:
        # CUDA and ROCm expose the same allocator API. Only flush a runtime
        # that this caption actually used, without importing or initializing it.
        runtime = getattr(sys.modules.get('torch'), 'cuda' if device == 'rocm' else device, None)
        initialized = getattr(runtime, 'is_initialized', None)
        empty_cache = getattr(runtime, 'empty_cache', None)
        try:
            if callable(initialized) and initialized() and callable(empty_cache):
                empty_cache()
        except (OSError, RuntimeError):
            _logger.warning('The GPU driver could not release cached word timing memory for %s.', device)


def release_recognizer(store: Store | None = None) -> bool:
    """Release an idle alignment model and its cached accelerator memory."""
    if not _lock.acquire(blocking=False):
        return False
    try:
        if store is None or recognizer_status(store)["loaded"]:
            _clear_loaded(collect=True)
        return True
    finally:
        _lock.release()


def model_folder(store: Store) -> Path:
    return store.root / "checkpoints" / "alignment" / "whisper-tiny"


def installed(store: Store) -> bool:
    folder = model_folder(store)
    return all(_verifier.matches(folder / asset["filename"], asset["size_bytes"], asset["sha256"])
               for asset in _manifest["files"])


def download_alignment(store: Store) -> None:
    from huggingface_hub import hf_hub_download
    folder = model_folder(store)
    for asset in _manifest["files"]:
        path = folder / asset["filename"]
        if not _verifier.matches(path, asset["size_bytes"], asset["sha256"]):
            hf_hub_download(MODEL, asset["filename"], revision=_manifest["revision"], local_dir=folder,
                            token=False, force_download=path.exists())
    if not installed(store):
        raise RuntimeError("A word-timing file failed verification. Retry the download in Setup.")
    # Exercise only on explicit installation or repair. Browsing the catalogue
    # never loads a recognizer, and this check does not keep one resident.
    try:
        import numpy as np
        with _lock:
            recognizer = create_recognizer(str(folder))
            recognizer({"array": np.zeros(8000, dtype=np.float32), "sampling_rate": 16000},
                       return_timestamps="word", generate_kwargs={"task": "transcribe", "language": "en"})
    except Exception as error:
        raise CaptionRuntimeError("The caption files passed verification, but the speech runtime could not use them. Repair the speech engine in Setup, then retry word timing.") from error


class CaptionRuntimeError(RuntimeError):
    pass


def normalize_word(word: str) -> str:
    return re.sub(r"[^\w]", "", unicodedata.normalize("NFKC", word).casefold(), flags=re.UNICODE)


def match_words(text: str, chunks: list[dict], duration: float) -> list[dict]:
    """Use measured ASR spans only when every source word can be matched.

    Minor spelling differences are accepted at the same acoustic position (e.g.
    a proper name), but missing words or invalid spans disable precise reveal.
    No word boundary is invented or interpolated.
    """
    if not math.isfinite(duration) or duration <= 0:
        return []
    expected = text.split()
    observed = [chunk for chunk in chunks if normalize_word(chunk.get("text", ""))]
    wanted = [normalize_word(word) for word in expected]
    heard = [normalize_word(chunk["text"]) for chunk in observed]
    if not expected or len(expected) != len(observed):
        return []
    if SequenceMatcher(None, " ".join(wanted), " ".join(heard), autojunk=False).ratio() < 0.9:
        return []
    result = []
    previous = 0.0
    for word, intended, recognized, chunk in zip(expected, wanted, heard, observed):
        if intended != recognized and SequenceMatcher(None, intended, recognized, autojunk=False).ratio() < 0.6:
            return []
        timestamps = chunk.get("timestamp", ())
        if len(timestamps) != 2 or any(value is None or not isinstance(value, (int, float)) or not math.isfinite(value) for value in timestamps):
            return []
        start, end = map(float, timestamps)
        if start < previous - 0.02 or end <= start or start < 0 or start >= duration or end > duration + 0.1:
            return []
        result.append({"word": word, "start": round(start, 3), "end": round(min(duration, end), 3)})
        previous = end
    return result


def create_recognizer(folder: str, device: str = 'cpu'):
    import torch
    from transformers import AutomaticSpeechRecognitionPipeline, pipeline

    class ArraySpeechPipeline(AutomaticSpeechRecognitionPipeline):
        def preprocess(self, inputs, **kwargs):
            # Mymio supplies decoded mono 16 kHz arrays. The generic Transformers
            # decoder imports TorchCodec even for arrays; its optional FFmpeg
            # shared DLLs are not needed here (the installer supplies ffmpeg.exe).
            samples = inputs["array"]
            if inputs["sampling_rate"] != 16000 or samples.ndim != 1:
                raise ValueError("Word timing requires mono 16 kHz decoded audio.")
            processed = self.feature_extractor(samples, sampling_rate=16000,
                truncation=False, padding="longest" if len(samples) > 480000 else "max_length",
                return_tensors="pt", return_attention_mask=True)
            yield {"is_last": True, **processed.to(dtype=self.dtype)}

    return pipeline("automatic-speech-recognition", pipeline_class=ArraySpeechPipeline,
                    model=folder, device='cuda' if device == 'rocm' else device, dtype=torch.float32,
                    model_kwargs={"attn_implementation": "eager"})


def _tiny_words(folder: str, preferred: str, samples, generation: dict):
    global _pipeline, _loaded_path, _loaded_device, _target_device
    if _loaded_path != folder or (_target_device or 'cpu') != preferred:
        _clear_loaded()
    arguments = {'array': samples, 'sampling_rate': 16000}
    try:
        if _pipeline is None:
            _pipeline = create_recognizer(folder) if preferred == 'cpu' else create_recognizer(folder, preferred)
            _loaded_path, _loaded_device, _target_device = folder, preferred, preferred
        return _pipeline(arguments, return_timestamps='word', generate_kwargs=generation)
    except Exception:
        failed_device = _loaded_device or preferred
        if failed_device == 'cpu':
            _clear_loaded()
            raise
    # Release the GPU only after the failed traceback no longer retains its tensors.
    _clear_loaded(failed_device=failed_device)
    # Cache the CPU fallback for the requested accelerator while this model stays loaded.
    _pipeline = create_recognizer(folder)
    _loaded_path, _loaded_device, _target_device = folder, 'cpu', preferred
    try:
        return _pipeline(arguments, return_timestamps='word', generate_kwargs=generation)
    except Exception:
        _clear_loaded()
        raise


def align_words(store: Store, audio_path: Path, text: str, duration: float, language: str | None = None) -> dict:
    global _pipeline, _loaded_path, _loaded_threads, _loaded_device
    fallback = {"words": [], "word_timing": "approximate"}
    if not store.data.get("alignment_enabled", True):
        return fallback
    if store.data.get("alignment_backend") == "media-base":
        if not media_word_timing.available(store):
            return {**fallback, "word_timing_warning": "Media word timing needs its installed CPU tools and Whisper Base. Check Word timing in Settings."}
        with _lock:
            try:
                folder = str(media_word_timing.model_path(store))
                threads = threads_for(store)
                if _pipeline is None or _loaded_path != folder or _loaded_threads != threads:
                    _clear_loaded()
                    _pipeline = media_word_timing.MediaWordTiming(store, threads)
                    _loaded_path, _loaded_threads = folder, threads
                    _loaded_device = 'cpu'
                chunks = _pipeline.chunks(audio_path, language if language in _WHISPER_CODES else None, duration)
                words = match_words(text, chunks, duration)
                return {"words": words, "word_timing": "audio" if words else "approximate"}
            except Exception:
                _clear_loaded()
                return {**fallback, "word_timing_warning": "The media recognizer could not align this recording. Captions use approximate timing."}
            finally:
                if not store.data.get("alignment_enabled", True) or store.data.get("alignment_backend") != "media-base":
                    _clear_loaded()
    if store.data.get("caption_runtime_issue") or not installed(store):
        return fallback
    try:
        import soundfile
        import torch
        import torchaudio
        from .speech_cpu import _cpu_threads
        with _lock, _cpu_threads(torch, threads_for(store, default=TINY_CAPTION_THREADS)):
            folder = str(model_folder(store))
            samples, rate = soundfile.read(str(audio_path), dtype="float32", always_2d=False)
            if samples.ndim > 1:
                samples = samples.mean(axis=1)
            if rate != 16000:
                samples = torchaudio.functional.resample(torch.from_numpy(samples), rate, 16000).numpy()
            generation = {"task": "transcribe"}
            if isinstance(language, str) and language in _WHISPER_CODES:
                generation["language"] = language
            notice = {}
            try:
                target = caption_target(store)
                output = _tiny_words(folder, target, samples, generation)
                if _loaded_device == 'cpu' and target in CAPTION_ACCELERATORS:
                    notice['word_timing_warning'] = f'{CAPTION_ACCELERATORS[target]} could not finish word timing. This caption used CPU.'
            finally:
                if not store.data.get("alignment_enabled", True) or store.data.get("alignment_backend") == "media-base":
                    _clear_loaded()
        words = match_words(text, output.get("chunks", []), duration)
        return {"words": words, "word_timing": "audio" if words else "approximate", **notice}
    except Exception:
        # Speech remains available even if recognition cannot align a language,
        # a name, or a noisy/short generated clip. The UI labels the fallback.
        return {**fallback, "word_timing_warning": "Audio-based word timing was unavailable for this clip. Reveal timing is approximate."}


class AlignmentSettings(BaseModel):
    enabled: bool = True
    backend: Literal["whisper-tiny", "media-base"] | None = None


@router.get("")
async def status(request: Request):
    store = request.app.state.store
    tiny, media = await asyncio.gather(asyncio.to_thread(installed, store), asyncio.to_thread(media_word_timing.available, store))
    backend = store.data.get("alignment_backend", "whisper-tiny")
    selected_media = backend == "media-base"
    tiny_ready = tiny and not store.data.get("caption_runtime_issue")
    chosen = caption_preference(store)
    return {"model": "Systran/faster-whisper-base" if selected_media else MODEL, "backend": backend,
            "installed": media if selected_media else tiny_ready, "tiny_installed": tiny_ready, "media_installed": media,
            "enabled": store.data.get("alignment_enabled", True),
            "requested_device": chosen,
            "device": "cpu" if selected_media or chosen == 'cpu' else recognizer_status(store)['device'],
            "cpu_threads": (threads_for(store) if selected_media else threads_for(store, default=TINY_CAPTION_THREADS)),
            "runtime_available": media if selected_media else importlib.util.find_spec("transformers") is not None,
            "source_url": "https://huggingface.co/Systran/faster-whisper-base" if selected_media else f"https://huggingface.co/{MODEL}",
            "license": "MIT" if selected_media else "Apache-2.0"}


@router.put("")
async def settings(payload: AlignmentSettings, request: Request):
    store = request.app.state.store
    if payload.backend == "media-base" and not await asyncio.to_thread(media_word_timing.available, store):
        raise HTTPException(422, "Install the video import CPU tools and Whisper Base in My Voices to use media word timing.")
    with store.lock:
        previous = store.data.get("alignment_backend")
        was_enabled = store.data.get("alignment_enabled", True)
        try:
            if payload.backend:
                store.data["alignment_backend"] = payload.backend
            store.data["alignment_enabled"] = payload.enabled
            store.save()
        except BaseException:
            if previous is None:
                store.data.pop("alignment_backend", None)
            else:
                store.data["alignment_backend"] = previous
            store.data["alignment_enabled"] = was_enabled
            raise
    if not payload.enabled or (payload.backend and payload.backend != previous):
        await asyncio.to_thread(release_recognizer, store)
    return await status(request)


@router.post("/download", status_code=202)
async def download(request: Request):
    store = request.app.state.store
    for existing in store.data["jobs"]:
        if existing["kind"] == "alignment" and existing["status"] in ("queued", "running"):
            return existing
    job = store.add("jobs", {"id": new_id(), "kind": "alignment", "status": "queued", "progress": None, "eta_seconds": None, "message": "Preparing audio-based word timing.", "result": None})

    async def run():
        try:
            job.update(status="running", message="Downloading the local word-timing model.")
            store.save()
            await asyncio.to_thread(download_alignment, store)
            store.data.pop("caption_runtime_issue", None)
            job.update(status="complete", progress=100, message="Audio-based word timing is ready.", result={"model": MODEL})
        except asyncio.CancelledError:
            job.update(status="failed", message="The download was interrupted. Retry it from the Language hub.")
            raise
        except CaptionRuntimeError as error:
            store.data["caption_runtime_issue"] = True
            job.update(status="failed", message=str(error))
        except Exception:
            job.update(status="failed", message="Word-timing download failed. Check your connection and retry.")
        finally:
            store.save()
    task = asyncio.create_task(run())
    request.app.state.tasks.add(task)
    task.add_done_callback(request.app.state.tasks.discard)
    return job

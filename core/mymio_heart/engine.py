"""Local voice synthesis. Blocking model work is serialized off the event loop."""
import importlib.metadata
import importlib.util
import math
import numbers
import os
import sys
import threading
import time
import traceback
import wave
import weakref
import re
from contextlib import ExitStack, contextmanager, nullcontext
from contextvars import ContextVar
from functools import lru_cache, wraps
from pathlib import Path

from .storage import Store, new_id
from .omnivoice_runtime import _report_stage
from .schemas import FishMood
from .speech_mood import active_fish_mood, fish_mood_settings
from .speech_traits import combined_receipt, guard_plans, plan_passage, resolve_traits, use_available_take


class EngineUnavailable(RuntimeError):
    pass


class SpeechCancelled(RuntimeError):
    _mymio_cancelled = True


MAX_SPEECH_SEGMENTS = 24
MAX_SEGMENTED_SPEECH_SECONDS = 300
_private_references: ContextVar[dict | None] = ContextVar('mymio_private_voice_references', default=None)
_render_measurements = ContextVar('mymio_render_measurements', default=None)
_span_backends = ContextVar('mymio_render_span_backends', default=None)


@contextmanager
def _render_clock():
    phases = dict.fromkeys(('load_seconds', 'preparation_seconds', 'inference_seconds', 'alignment_seconds'), 0.0)
    token = _render_measurements.set(phases)
    spans = _span_backends.set([])
    try:
        yield phases
    finally:
        _span_backends.reset(spans)
        _render_measurements.reset(token)


def _render_backend_receipt(result):
    spans = _span_backends.get() or []
    if not spans:
        return result
    result['backend_spans'] = list(spans)
    if len({span['backend_used'] for span in spans}) > 1:
        result.update(backend_used='mixed', speech_backend='mixed')
    fish_spans = [span['fish_timing'] for span in spans if 'fish_timing' in span]
    if fish_spans:
        total_fields = ('worker_start_seconds', 'native_seconds', 'native_preparation_seconds', 'native_generation_seconds',
                        'request_seconds', 'cold_overhead_seconds', 'tempo_seconds', 'validation_seconds')
        result['fish_runtime'] = {
            'requests': len(fish_spans), 'cold_starts': sum(bool(span.get('cold_start')) for span in fish_spans),
            **{key: round(sum(span.get(key, 0) or 0 for span in fish_spans), 4)
               for key in total_fields if any(span.get(key) is not None for span in fish_spans)},
        }
    return result


def _measure_render(function):
    @wraps(function)
    def measured(*args, **kwargs):
        start = time.perf_counter()
        with _render_clock() as phases:
            result = function(*args, **kwargs)
            result["render_timings"] = {**phases, "total_seconds": time.perf_counter() - start}
            result = _render_backend_receipt(result)
            from .observability import observe
            timing = result["render_timings"]
            observe(args[0].store, category="speech", event="speech_render_timing",
                message=f"Speech took {timing['total_seconds']:.1f} seconds. The model used "
                        f"{timing['inference_seconds']:.1f} seconds, and word timing used {timing['alignment_seconds']:.1f} seconds.",
                details={**{field: round(seconds, 3) for field, seconds in timing.items()},
                         "backend": result.get("backend_used"), "audio_seconds": result.get("duration"),
                         **({'fish_runtime': result['fish_runtime']} if 'fish_runtime' in result else {})})
            return result
    return measured


def _measure_phase(field):
    def decorate(function):
        @wraps(function)
        def measured(*args, **kwargs):
            receipt = _render_measurements.get()
            if receipt is None:
                return function(*args, **kwargs)
            prior = sum(receipt.values())
            start = time.perf_counter()
            try:
                return function(*args, **kwargs)
            finally:
                nested = sum(receipt.values()) - prior
                receipt[field] += max(0.0, time.perf_counter() - start - nested)
        return measured
    return decorate


@contextmanager
def private_reference_scope(reference: dict):
    """Request-local import preview; the recording is never added to Store."""
    token = _private_references.set({reference['id']: dict(reference)})
    try:
        yield
    finally:
        _private_references.reset(token)


def speech_generation_capabilities() -> dict:
    """Native controls and the reference-conditioned bridge, without Torch."""
    available = engine_available()
    from .omnivoice_runtime import normalization_capabilities
    from .native_controls import NONVERBAL_NAMES
    try:
        version = importlib.metadata.version("omnivoice") if available else None
    except importlib.metadata.PackageNotFoundError:
        version = None
    return {
        "available": available, "engine": "OmniVoice", "version": version,
        "multiple_speech_type_generation": available,
        "mode": "reference-conditioned-segments", "requires_style_reference_samples": True,
        "native_emotion_controls": False,
        "text_normalization": normalization_capabilities(),
        "native_voice_attributes": True, "native_nonverbal_controls": True,
        "streaming_mode": "completed-span-pcm", "max_segments": MAX_SPEECH_SEGMENTS,
        "speech_flow": {"default": "fluent", "cleanup": "conservative-edges",
            "pause_mode": "one-total-gap", "fixed_duration_preserved": True,
            "raw_output_preserved": True, "additional_model_required": False},
        "generation_controls": ["num_step", "guidance_scale", "t_shift", "denoise",
            "position_temperature", "class_temperature", "layer_penalty_factor",
            "preprocess_prompt", "postprocess_output", "pad_duration", "fade_duration",
            "audio_chunk_duration", "audio_chunk_threshold", "duration", "speed",
            "normalize_text", "language_id", "instruct", "seed"],
        "nonverbal_tags": list(NONVERBAL_NAMES),
        "source_url": "https://github.com/k2-fsa/OmniVoice/blob/master/docs/generation-parameters.md",
        "message": "Delivery follows the selected recording. Native voice attributes and nonverbal tags are available; arbitrary emotion labels are not native controls. Audio packets are delivered after each generated span, not during a native diffusion pass.",
    }


def native_generation_options(generation: dict | None, *, segment_index: int = 0, multiple: bool = False) -> dict:
    """Validate the shared wire contract, pass only OmniVoice's native options."""
    if generation is None:
        return {}
    if not isinstance(generation, dict):
        raise ValueError("Speech generation controls must be an object.")
    from .schemas import GenerationOptions
    controls = GenerationOptions.model_validate(generation).model_dump(exclude_none=True)
    controls.pop('experimental_preset', None)  # Mymio routing metadata, not a native model option.
    if controls.get("seed", -1) >= 0:
        controls["seed"] = (controls["seed"] + segment_index) % (2 ** 32)
    else:
        controls.pop("seed", None)
    return controls


RECORDED_PERFORMANCE_GUIDANCE = 2.7


def generation_for_recordings(generation, recordings):
    """Preserve the recorded delivery on opted-in takes without editing shared voice settings."""
    if any(recording.get('preserve_performance') is True for recording in recordings):
        controls = {**(generation or {}), 'denoise': False, 'preprocess_prompt': False}
        # CPU10 is a calibrated 10-step / 2.5-guidance preset with its own backend route.
        if controls.get('experimental_preset') != 'cpu10':
            controls['guidance_scale'] = RECORDED_PERFORMANCE_GUIDANCE
        return controls
    return generation


def _planned_generation(generation, plans, references):
    # Route the job once, after trait selection and fallback have resolved its actual takes.
    return generation_for_recordings(generation, (references[passage.reference_id]
        for plan in plans for passage in plan.passages))


def engine_available() -> bool:
    try:
        return importlib.util.find_spec("omnivoice") is not None
    except (ImportError, ValueError):
        return False


def runtime_capabilities(requested_device: str | None = None, *, refresh: bool = False) -> dict:
    # App callers always pass the persisted workspace choice. The environment
    # remains useful to standalone setup checks. Automatic processing uses only
    # acceleration the installed runtime actually reports as available.
    selected = requested_device if requested_device is not None else os.getenv("MYMIO_DEVICE", "auto")
    if refresh:
        _runtime_capabilities.cache_clear()
    return _runtime_capabilities(selected.strip().lower() or "auto")


SPEECH_DEVICE_NAMES = {"cuda": "NVIDIA CUDA", "rocm": "AMD ROCm", "xpu": "Intel XPU", "mps": "Apple Metal"}


@lru_cache(maxsize=8)
def _runtime_capabilities(requested_device: str) -> dict:
    base = {"requested_device": requested_device, "engine_available": False, "training_available": False,
            **{f"{device}_available": False for device in SPEECH_DEVICE_NAMES}}
    if requested_device not in ("auto", "cpu", *SPEECH_DEVICE_NAMES):
        return {**base, "device": "needs repair", "message": "The selected speech device is invalid. Choose a device in Settings, or set MYMIO_DEVICE to cpu, cuda, rocm, xpu, mps, or auto for standalone setup checks."}
    try:
        import torch
        def detected(runtime):
            probe = getattr(runtime, "is_available", None)
            try:
                return bool(probe()) if callable(probe) else False
            except (RuntimeError, OSError):
                return False

        gpu = detected(getattr(torch, "cuda", None))
        hip = bool(getattr(getattr(torch, "version", None), "hip", None))
        available = {"cuda": gpu and not hip, "rocm": gpu and hip,
                     "xpu": detected(getattr(torch, "xpu", None)),
                     "mps": detected(getattr(getattr(torch, "backends", None), "mps", None))}
        base.update({f"{device}_available": ready for device, ready in available.items()})
        if not engine_available():
            return {**base, "device": "not installed", "message": "The speech engine is not installed. Open Mymio Setup / repair to install it; your processing choice is kept in Settings."}
        alternatives = {
            "cuda": "Check the NVIDIA driver and CUDA build in Mymio Setup.",
            "rocm": "Check ROCm compatibility for your GPU, operating system and Python. You can also try the optional Vulkan speech backend.",
            "xpu": "Check the Intel GPU driver and PyTorch XPU build. You can also try the optional Vulkan speech backend.",
            "mps": "Check the macOS and Apple Silicon runtime requirements.",
        }
        selected = (next((device for device, ready in available.items() if ready), "cpu")
                    if requested_device == "auto" else requested_device)
        message = None
        if selected != "cpu" and not available[selected]:
            message = f"{SPEECH_DEVICE_NAMES[selected]} is unavailable. Speech is using CPU. {alternatives[selected]}"
            selected = "cpu"
        training = selected == "cuda" and importlib.util.find_spec("peft") is not None
        result = {**base, "engine_available": True, "training_available": training, "device": selected}
        if message:
            result["message"] = message
        if not training:
            result["training_message"] = (
                "The LoRA training dependency is missing. Open Mymio Setup / repair to install it."
                if selected == "cuda" else
                "Voice fine-tuning currently uses NVIDIA CUDA in Mymio. Select NVIDIA CUDA when available, or create a voice from a recording without training.")
        return result
    except (ImportError, OSError, RuntimeError):
        return {**base, "device": "needs repair" if engine_available() else "not installed", "message": "The speech runtime could not load. Use Mymio Setup / repair to repair the installation; your processing choice is kept in Settings."}


def write_pcm(path: Path, samples: bytes, sample_rate: int) -> None:
    with wave.open(str(path), "wb") as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(sample_rate)
        output.writeframes(samples)


def assemble_timeline(store, cues, check_cancelled):
    """Append complete, bounded cues to an unpublished WAV, then publish its captions and audio."""
    identifier = new_id()
    files = {ext: store.file("audio", identifier, ext) for ext in ("wav", "srt", "vtt")}
    temporary = {ext: path.with_suffix("." + ext + ".part") for ext, path in files.items()}
    committed = False
    frames, rate, hits = 0, 0, 0
    timed = []
    try:
        with ExitStack() as stack:
            writer = None
            for block, result, hit, traits in cues:
                check_cancelled()
                with wave.open(str(store.file("audio", result["id"], "wav")), "rb") as source:
                    cue_rate, cue_frames = source.getframerate(), source.getnframes()
                    if (source.getnchannels() != 1 or source.getsampwidth() != 2 or
                            not 8000 <= cue_rate <= 192000 or not 0 < cue_frames <= cue_rate * MAX_SEGMENTED_SPEECH_SECONDS):
                        raise ValueError("The completed cue is not bounded mono PCM16 speech.")
                    if writer is None:
                        rate = cue_rate
                        writer = stack.enter_context(wave.open(str(temporary["wav"]), "wb"))
                        writer.setparams((1, 2, rate, 0, "NONE", "not compressed"))
                    elif cue_rate != rate:
                        raise ValueError("The sample rate changed between cues. Use one speech model for this timeline.")
                    if (frames + cue_frames) * 2 + 36 > 0xFFFFFFFF:
                        raise ValueError("This project exceeds the WAV file size limit. Export the timeline in sections.")
                    copied, audible = 0, False
                    while packet := source.readframes(32768):
                        check_cancelled()
                        writer.writeframesraw(packet)
                        copied += len(packet)
                        audible = audible or any(packet)
                    if copied != cue_frames * 2 or not audible:
                        raise ValueError("The completed cue is silent, empty or truncated.")
                start = frames / rate
                frames += cue_frames
                item = {**block, "start": start, "end": frames / rate, "words": result.get("words", []),
                        "cache_hit": hit, "cue_audio_url": result.get("audio_url", f"/api/audio/{result['id']}.wav")}
                if traits is not None:
                    item["speech_traits"] = traits
                if result.get("segments") is not None:
                    item["segments"] = [{**segment, "start": segment["start"] + start, "end": segment["end"] + start,
                                         **({"pause_end": segment["pause_end"] + start} if "pause_end" in segment else {})}
                                        for segment in result["segments"]]
                timed.append(item)
                hits += int(hit)
        if not frames:
            raise ValueError("Add a cue with speech before compiling the timeline.")
        _report_stage(store, "Saving voiceover timeline")
        for ext in ("srt", "vtt"):
            temporary[ext].write_text(subtitles(timed, ext == "vtt"), encoding="utf-8")
        check_cancelled()
        for ext in ("srt", "vtt", "wav"):
            temporary[ext].replace(files[ext])
        check_cancelled()
        committed = True
    finally:
        for path in temporary.values():
            path.unlink(missing_ok=True)
        if not committed:
            for path in files.values():
                path.unlink(missing_ok=True)
    words = [{**word, "start": word["start"] + block["start"], "end": word["end"] + block["start"]}
             for block in timed for word in block["words"]]
    return {"id": identifier, "audio_url": f"/api/audio/{identifier}.wav", "sample_rate": rate, "duration": frames / rate,
            "blocks": timed, "srt_url": f"/api/audio/{identifier}.srt", "vtt_url": f"/api/audio/{identifier}.vtt",
            "words": words, "word_timing": "audio" if words and all(block["words"] for block in timed) else "approximate"}, hits


def pcm_bytes(samples) -> bytes:
    from .pcm import encode_pcm
    return encode_pcm(samples)


def trim_internal_padding(pcm: bytes, sample_rate: int, pad_seconds: float, *, left: bool, right: bool) -> bytes:
    """Keep one passage's outer pads, without repeating them at phrase joins.

    OmniVoice pads each native waveform with exact digital silence. Only remove
    a complete, verified zero pad from an internal edge; never threshold/trim
    actual speech, natural pauses, fades, or the source recording. If native
    output no longer contains the promised pad, keep that edge unchanged.
    """
    size = 2 * int(pad_seconds * sample_rate)
    if size <= 0 or len(pcm) % 2 or len(pcm) <= size * (int(left) + int(right)):
        return pcm
    start = size if left and not any(pcm[:size]) else 0
    end = len(pcm) - size if right and not any(pcm[-size:]) else len(pcm)
    return pcm[start:end]


def streaming_chunks(text: str, limit: int = 100, *, fish=False) -> list[str]:
    """Bound native spans without turning punctuation into separate speech.

    Returned slices retain the original characters and whitespace. A very long
    unbroken word may cross spans at complete Unicode characters; no space is
    inserted. Native speech controls are indivisible. Inputs whose whitespace
    or punctuation cannot fit beside meaningful content fail before inference.
    """
    import unicodedata
    from .native_controls import inside_control, render_control_spans
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 4:
        raise ValueError("A streaming batch must allow at least one UTF-8 character.")
    if not text.strip():
        return []

    def meaningful(value):
        return any(not char.isspace() and not unicodedata.category(char).startswith("P") for char in value)

    masked = list(text)
    protected = render_control_spans(text, fish=fish)
    for start, end in protected:
        if len(text[start:end].encode("utf-8")) > limit:
            raise ValueError("An inline pronunciation tag exceeds the speech span limit. Shorten the tag.")
        masked[start:end] = "x" * (end - start)
    # URL query punctuation is content. Leave only trailing sentence marks
    # visible, so a following sentence still starts a new span.
    for match in re.finditer(r"(?:https?://|www\.)[^\s<>\"']+", text, re.IGNORECASE):
        end = match.start() + len(match.group().rstrip(".,!?;:)]}»”'\""))
        masked[match.start():end] = "x" * (end - match.start())
    # Common titles and abbreviations across Mymio's seven priority languages.
    abbreviations = (r"mr|mrs|ms|dr|prof|sr|sra|jr|rev|fr|st|no|etc|e\.g|i\.e|"
        r"mgr|inż|np|m\.in|itd|itp|tzn|tj|godz|ul|al|św|śp|nr|r|zob|"
        r"bzw|ca|ggf|usw|z\.b|d\.h|mme|mlle|m|av|p\.ex|"
        r"sig|sig\.ra|dott|dott\.ssa|ecc|ud|uds|p\.ej|bl\.a|dvs|m\.fl|osv")
    for match in re.finditer(r"(?<!\w)(?:" + abbreviations + r")\.", text, re.IGNORECASE):
        masked[match.start():match.end()] = "x" * len(match.group())
    for match in re.finditer(r"(?<!\w)[A-ZĄĆĘŁŃÓŚŹŻÄÖÜÅÉÈÀ]\.(?=\s+\w)", text):
        masked[match.start():match.end()] = "x" * len(match.group())

    sentences, offset = [], 0
    visible = "".join(masked)
    for match in re.finditer(r"[.!?。！？…]+[\"'”’\)\]\}»]*\s*|[\r\n]+\s*", visible):
        # Dots embedded in numbers, filenames or an unbroken word are not
        # sentence endings. A whole ellipsis or !? run stays on its sentence.
        if (match.group().startswith(".") and match.end() < len(text)
                and not match.group()[-1].isspace() and text[match.end()].isalnum()):
            continue
        piece = text[offset:match.end()]
        if meaningful(piece):
            sentences.append(piece)
            offset = match.end()
        elif sentences:
            sentences[-1] += piece
            offset = match.end()
    if offset < len(text):
        tail = text[offset:]
        if meaningful(tail):
            sentences.append(tail)
        elif sentences:
            sentences[-1] += tail
    if not sentences:
        raise ValueError("Add spoken words, an emoji or a supported nonverbal speech tag before streaming.")

    chunks = []
    for sentence in sentences:
        remaining = sentence
        while len(remaining.encode("utf-8")) > limit:
            at = 0
            size = 0
            for index, char in enumerate(remaining):
                size += len(char.encode("utf-8"))
                if size > limit:
                    break
                at = index + 1
            spaces = list(re.finditer(r"\s+", remaining[:at]))
            if spaces and spaces[-1].start() > at // 2:
                at = spaces[-1].end()
            # Native pronunciation overrides contain spaces; never split the
            # middle of [B EY1 S] or a nonverbal tag into unrelated speech.
            control = inside_control(remaining, at, fish=fish)
            if control is not None:
                opening, closing = control
                if opening == 0:
                    if len(remaining[:closing].encode("utf-8")) > limit:
                        raise ValueError("An inline pronunciation tag exceeds the speech span limit. Shorten the tag.")
                    at = closing
                else:
                    at = opening
            # Do not leave a punctuation-only suffix for another diffusion
            # pass. Retain a source character/word beside that suffix instead.
            if not meaningful(remaining[at:]):
                last_content = next(index for index in range(len(remaining) - 1, -1, -1)
                    if meaningful(remaining[index]))
                at = min(at, last_content)
                control = inside_control(remaining, at, fish=fish)
                if control is not None:
                    at = control[0]
            if at <= 0 or not meaningful(remaining[:at]) or not meaningful(remaining[at:]):
                raise ValueError("Whitespace or punctuation is too long for one speech span. Shorten it before streaming.")
            chunks.append(remaining[:at])
            remaining = remaining[at:]
        if remaining:
            chunks.append(remaining)
    return chunks


def fluent_streaming_chunks(text: str, limit: int = 300, first_limit: int = 180, *, fish=False) -> list[str]:
    """Keep short sentences in context without delaying Live for a whole script.

    The first natural sentence can still use the normal span budget. Packing
    additional sentences uses a smaller first-passage budget; later passages
    use the full budget. Every source character and native control survives.
    Paragraphs remain boundaries. Reactions stay with nearby speech whenever
    the hard byte budget permits, rather than becoming their own diffusion pass.
    """
    from .native_controls import FISH_POINT_TAGS, NONVERBAL_TAGS
    units = streaming_chunks(text, limit, fish=fish)
    chunks = []
    reaction_tags = (*NONVERBAL_TAGS, *(f'[{tag}]' for tag in FISH_POINT_TAGS)) if fish else NONVERBAL_TAGS

    def reaction_only(value):
        for tag in reaction_tags:
            value = value.replace(tag, '')
        return not any(char.isalnum() for char in value)

    for unit in units:
        budget = min(limit, first_limit) if len(chunks) == 1 else limit
        if (chunks and '\n' not in chunks[-1] and '\r' not in chunks[-1]
                and len((chunks[-1] + unit).encode('utf-8')) <= budget):
            chunks[-1] += unit
        elif (chunks and reaction_only(chunks[-1])
              and len((chunks[-1] + unit).encode('utf-8')) <= limit):
            chunks[-1] += unit
        else:
            chunks.append(unit)
    # An isolated reaction can also be carried by the preceding sentence. Do
    # not cross a paragraph or exceed the transport's native render budget.
    index = 1
    while index < len(chunks):
        if (reaction_only(chunks[index]) and '\n' not in chunks[index - 1]
                and '\r' not in chunks[index - 1]
                and len((chunks[index - 1] + chunks[index]).encode('utf-8')) <= limit):
            chunks[index - 1] += chunks.pop(index)
        else:
            index += 1
    return chunks


def speech_flow_enabled(controls: dict) -> bool:
    """Raw output and an explicit duration keep the model's exact waveform."""
    return controls.get('postprocess_output', True) and controls.get('duration') is None


def prepare_generated_span(pcm: bytes, rate: int, text: str, controls: dict, *, left: bool, right: bool, fish=False):
    from .speech_flow import prepare_span
    from .native_controls import FISH_DIRECTOR_TAG, FISH_POINT_TAGS, NONVERBAL_TAGS
    if not speech_flow_enabled(controls):
        return pcm, {'mode': 'bypassed', 'reason': 'fixed-duration' if controls.get('duration') is not None else 'raw-output'}
    # Native reactions are intentional sound. Never classify their unvoiced
    # portions as disposable breath; context, rather than DSP, connects them.
    reaction = (any(tag in text for tag in NONVERBAL_TAGS) or
                fish and any(match[1] in FISH_POINT_TAGS for match in FISH_DIRECTOR_TAG.finditer(text)))
    return prepare_span(pcm, rate, pad_seconds=controls.get('pad_duration', .1),
                        left_internal=left, right_internal=right,
                         protect_nonverbal=reaction)


def passage_pause_frames(previous: bytes, following: bytes, rate: int, target_ms: int, controls: dict) -> int:
    if not target_ms:
        return 0
    if not speech_flow_enabled(controls):
        return round(target_ms * rate / 1000)
    from .speech_flow import pause_needed
    return pause_needed(previous, following, rate, target_ms)


def speech_flow_receipt(store, spans: list[dict]) -> dict:
    """Small diagnostics shared by downloads, jobs and the live log viewer."""
    from .observability import observe
    value = {'mode': 'speech-aware' if any(item.get('mode') != 'bypassed' for item in spans) else 'bypassed',
             'span_count': len(spans), 'removed_ms': round(sum(item.get('removed_ms', 0) for item in spans), 3),
             'trimmed_spans': sum(bool(item.get('removed_ms')) for item in spans),
             'protected_spans': sum(bool(item.get('nonverbal_protected')) for item in spans),
             'spans': spans}
    observe(store, category='speech', event='speech_flow_prepared',
            message='Speech passages and joins are ready.', details={**value, 'spans': [
                {'left_removed_ms': item.get('left_removed_ms', 0), 'right_removed_ms': item.get('right_removed_ms', 0),
                 'reason_code': ','.join(item.get('reasons') or [item.get('reason', 'unchanged')])}
                for item in spans]})
    return value


def subtitle_timestamp(seconds: float, vtt: bool = False) -> str:
    milliseconds = round(seconds * 1000)
    hours, remainder = divmod(milliseconds, 3600000)
    minutes, remainder = divmod(remainder, 60000)
    whole_seconds, millis = divmod(remainder, 1000)
    return f"{hours:02}:{minutes:02}:{whole_seconds:02}{'.' if vtt else ','}{millis:03}"


def subtitles(blocks: list[dict], vtt: bool = False) -> str:
    result = ["WEBVTT\n"] if vtt else []
    for index, block in enumerate(blocks, start=1):
        result.append(f"{index}\n{subtitle_timestamp(block['start'], vtt)} --> {subtitle_timestamp(block['end'], vtt)}\n{block['text']}\n")
    return "\n".join(result)


def _profile_generation_language(store, profile_id, generation):
    if not profile_id or (generation or {}).get('language_id'):
        return generation
    from .alignment import profile_language, voice_language_context
    from .language_codes import primary_language
    profile = store.find('profiles', profile_id)
    code = profile_language(profile)
    preference = primary_language(store)
    if not code and preference and profile:
        from .voice_samples import profile_with_reference_languages
        samples = profile_with_reference_languages(store, profile)['samples'] if profile.get('reference_id') else profile.get('samples', [])
        # A multilingual profile can use individually labelled references.
        # Leave native per-reference conditioning intact when takes disagree.
        labels = {profile_language(sample) for sample in samples} - {None}
        if len(labels) <= 1:
            code = voice_language_context(store, profile)['language'] or preference
    return {**(generation or {}), 'language_id': code} if code else generation


@_measure_phase("alignment_seconds")
def speech_word_timing(store, path, text, duration, checkpoint, generation=None, *, enabled=True, references=()):
    if not enabled:
        # Some consumers deliberately use different spoken and displayed text.
        # They cannot use these timestamps; do not load or run ASR for them.
        return {"words": [], "word_timing": "approximate"}
    from .alignment import _WHISPER_CODES, align_words, checkpoint_language, installed
    from .language_codes import generation_language
    selected = {generation_language(generation, reference) for reference in references} or {generation_language(generation, {})}
    language = (selected.pop() or checkpoint_language(checkpoint)) if len(selected) == 1 else None
    if language and language not in _WHISPER_CODES:
        return {"words": [], "word_timing": "approximate"}
    if store.data.get("alignment_enabled", True):
        from .media_word_timing import available
        if (available(store) if store.data.get("alignment_backend") == "media-base" else installed(store)):
            _report_stage(store, "Preparing word timing")
    return align_words(store, path, text, duration, language) if language else align_words(store, path, text, duration)


@_measure_phase("preparation_seconds")
def bounded_plain_passage(model, reference, text, speed, generation, store, *, native_chunker=None, cancelled=None):
    """Repair only a native long-text plan that exceeds its own chunk budget.

    Normal and fixed-duration requests retain the original single native call.
    A fallback uses the model's duration estimator, rather than a guessed
    characters-per-second rate, and leaves sampling settings unchanged.
    """
    def check_cancelled():
        if cancelled is not None and cancelled.is_set():
            raise SpeechCancelled('Speech preparation was stopped before its audio was published.')

    check_cancelled()
    generation = generation_for_recordings(generation, (reference,))
    controls = native_generation_options({} if generation is None else generation)
    receipt = {"mode": "native", "reason": "fixed-duration" if controls.get("duration") is not None else "no-estimator"}
    if controls.get("duration") is not None:
        return {"spans": None, "generation": generation, "receipt": receipt}
    estimator = getattr(model, "_estimate_target_tokens", None)
    frame_rate = getattr(getattr(getattr(model, "audio_tokenizer", None), "config", None), "frame_rate", None)
    if not callable(estimator) or isinstance(frame_rate, bool) or not isinstance(frame_rate, numbers.Real) or not math.isfinite(frame_rate) or frame_rate <= 0:
        return {"spans": None, "generation": generation, "receipt": receipt}
    if not isinstance(text, str) or not text.strip() or "\x00" in text or len(text) > 5000:
        raise ValueError("Enter between one and 5,000 characters of meaningful speech text without null characters.")
    if isinstance(speed, bool) or not isinstance(speed, numbers.Real) or not math.isfinite(speed) or not 0.5 <= speed <= 2:
        raise ValueError("Speech speed must be between 0.5 and 2.")

    from .omnivoice_runtime import prepare_text, reference_prompt
    from .language_codes import generation_language
    language = generation_language(controls, reference)
    spoken = prepare_text(text, language, controls)
    import torch
    from .speech_cpu import _cpu_threads, requested_threads
    cpu = str(getattr(model, "device", "cpu")).split(":", 1)[0] == "cpu"
    threads = (requested_threads(store) or min(8, os.cpu_count() or 1)) if cpu else 0
    with _cpu_threads(torch, threads):
        check_cancelled()
        prompt = reference_prompt(model, reference, store, controls.get("preprocess_prompt", True))

    def estimate(value):
        check_cancelled()
        frames = estimator(value, prompt.ref_text, prompt.ref_audio_tokens.shape[-1], float(speed))
        if isinstance(frames, bool) or not isinstance(frames, numbers.Real) or not math.isfinite(frames) or frames <= 0:
            raise RuntimeError("The model returned an invalid speech duration estimate.")
        return frames

    frames = estimate(spoken)
    if frames > frame_rate * MAX_SEGMENTED_SPEECH_SECONDS:
        raise ValueError("This passage is estimated to exceed the five-minute speech limit. Split it into shorter passages.")
    receipt["estimated_seconds"] = frames / frame_rate
    if frames <= int(controls["audio_chunk_threshold"] * frame_rate):
        receipt["reason"] = "below-native-threshold"
        return {"spans": None, "generation": generation, "receipt": receipt}
    chunk_frames = controls["audio_chunk_duration"] * frame_rate
    native_char_budget = max(1, int(chunk_frames * len(spoken) / frames))
    if native_chunker is None:
        from omnivoice.utils.text import chunk_text_punctuation
        native_chunker = chunk_text_punctuation
    native_spans = native_chunker(spoken, chunk_len=native_char_budget, min_chunk_len=3)
    if not native_spans or any(not isinstance(span, str) or not span.strip() for span in native_spans):
        raise RuntimeError("The speech model could not prepare meaningful long-text chunks.")
    if (all(len(span) <= native_char_budget for span in native_spans) and
            all(estimate(span) <= chunk_frames for span in native_spans)):
        receipt["reason"] = "native-chunks-bounded"
        return {"spans": None, "generation": generation, "receipt": receipt}

    # Derive the initial byte budget from this exact native duration estimate.
    # Re-estimate each candidate: letters/tags need different speaking time,
    # and the native estimator boosts very short utterances nonlinearly.
    byte_limit = max(4, min(5000, int(chunk_frames * len(spoken.encode("utf-8")) / frames)))
    while True:
        # This offline repair already has an exact model-derived budget. Pack
        # short neighboring sentences too, then re-estimate the complete span.
        # Unlike Live, it does not need a smaller first-audio packing budget.
        spans = fluent_streaming_chunks(spoken, byte_limit, byte_limit)
        estimates = [estimate(span) for span in spans]
        largest = max(estimates)
        if largest <= chunk_frames:
            break
        if byte_limit == 4:
            raise ValueError("This speech control cannot fit the selected chunk duration. Increase the chunk duration in Advanced speech settings.")
        byte_limit = max(4, min(byte_limit - 1, int(byte_limit * chunk_frames / largest)))
    if sum(estimates) > frame_rate * MAX_SEGMENTED_SPEECH_SECONDS:
        raise ValueError("These bounded passages are estimated to exceed five minutes. Split the message into shorter passages.")
    receipt.update(mode="bounded-native-spans", reason="native-chunk-exceeded-budget", count=len(spans),
                   chunk_seconds=controls["audio_chunk_duration"], estimated_seconds=sum(estimates) / frame_rate)
    return {"spans": spans, "generation": controls, "receipt": receipt}


def generate_worker_passage(model, reference, text, speed, store, controls, *, cancelled=None, receipt=None):
    """A worker or newly selected fallback plans against its own loaded estimator."""
    from .omnivoice_runtime import generate_audio, GenerationCancelled
    from .pcm import check_speech_pcm
    import numpy as np
    plan = bounded_plain_passage(model, reference, text, speed, controls, store, cancelled=cancelled)
    if receipt is not None:
        receipt['passage_count'] = len(plan['spans']) if plan['spans'] else 1
    if plan['spans'] is None:
        return generate_audio(model, reference, text, speed, store, plan['generation'], cancelled=cancelled)
    spans = plan['spans']
    chunks = bytearray()
    rate = None
    for index, span in enumerate(spans):
        if cancelled is not None and cancelled.is_set():
            raise GenerationCancelled('Speech rendering was stopped before its audio was published.')
        options = native_generation_options(plan['generation'], segment_index=index, multiple=True)
        wav, part_rate = generate_audio(model, reference, span, speed, store, options, cancelled=cancelled)
        if rate is not None and part_rate != rate:
            raise RuntimeError("The model changed sample rate between speech passages.")
        rate = part_rate
        pcm = pcm_bytes(wav)
        check_speech_pcm(pcm, rate)
        pcm, _ = prepare_generated_span(pcm, rate, span, options, left=index > 0, right=index + 1 < len(spans))
        if len(chunks) + len(pcm) > rate * 2 * MAX_SEGMENTED_SPEECH_SECONDS:
            raise ValueError("The finished speech exceeds five minutes. Split the message into shorter passages.")
        chunks.extend(pcm)
    return np.frombuffer(chunks, dtype='<i2').astype(np.float32) / 32767., rate


def _speech_operation(function):
    @wraps(function)
    def owned(self, *args, **kwargs):
        from .observability import operation
        from .speech_scheduler import fish_passage_boundary
        label = "Compiling voiceover timeline" if function.__name__ == "compile_timeline" else "Generating speech"
        # Timeline exports and private Fish previews can release native
        # ownership between completed passages so Live can take its turn.
        cooperative = (function.__name__ == "compile_timeline" and kwargs.get("between_cues") is not None
                       or fish_passage_boundary.get() is not None)
        with operation(self.store, "speech", label), self._memory_operation(serialize=not cooperative):
            _report_stage(self.store, "Checking speech request")
            return function(self, *args, **kwargs)
    return owned


def _speech_stream_operation(function):
    @wraps(function)
    def owned(self, *args, **kwargs):
        from .observability import operation
        from .speech_scheduler import fish_passage_boundary
        with operation(self.store, "speech", "Streaming speech"), self._memory_operation(serialize=fish_passage_boundary.get() is None):
            _report_stage(self.store, "Checking speech request")
            started = time.perf_counter()
            first_pcm = None
            with _render_clock() as phases:
                for packet in function(self, *args, **kwargs):
                    if isinstance(packet, bytes) and first_pcm is None:
                        first_pcm = time.perf_counter() - started
                    elif isinstance(packet, dict) and packet.get('type') == 'audio_end':
                        packet['render_timings'] = {**phases, 'total_seconds': time.perf_counter()-started,
                                                   'first_pcm_seconds': first_pcm}
                        _render_backend_receipt(packet)
                    yield packet
    return owned


class _SpeechRenderLock:
    """Release the native lock while parked, including if the request stops there."""

    def __init__(self, lock):
        self.lock = lock
        self.owned = False

    def __enter__(self):
        self.lock.acquire()
        self.owned = True
        return self

    def __exit__(self, *_):
        if self.owned:
            self.lock.release()

    def wait_for_turn(self, boundary, report_wait):
        self.owned = False
        self.lock.release()
        if not boundary(report_wait):
            return False
        self.lock.acquire()
        self.owned = True
        return True


class SpeechEngine:
    def __init__(self, store: Store):
        self.store = store
        self.lock = threading.Lock()
        self.loaded_id: str | None = None
        self._loaded_source: tuple | None = None
        self._loaded_checkpoint = None
        self.model = None
        self.device = "not loaded"
        self._operation_lock = threading.RLock()
        self._memory_guard = threading.RLock()
        self._memory_local = threading.local()
        self._memory_active = 0
        self._memory_last_used: float | None = None
        self._memory_timer = None
        self._memory_ticket = 0
        self._memory_override: dict | None = None
        self._memory_closing = False
        self._memory_clock = time.monotonic
        self._memory_native_attempted = False
        self._memory_native_device = None
        self._memory_failed_cleanup = False
        self._backend_receipt = {}
        self._vulkan_fault = None
        self._openvino_fault = None
        self._pytorch_fault = None

    def _memory_policy(self) -> dict:
        with self._memory_guard:
            override = self._memory_override
        if override is not None:
            return dict(override)
        # Kept lazy: the settings router imports engine/runtime status too.
        from .model_memory import memory_settings
        return memory_settings(self.store)

    def _cancel_memory_timer_locked(self):
        self._memory_ticket += 1
        if self._memory_timer is not None:
            self._memory_timer.cancel()
            self._memory_timer = None

    def _schedule_memory_timer_locked(self, delay: float):
        self._cancel_memory_timer_locked()
        ticket, target = self._memory_ticket, weakref.ref(self)
        def expire():
            engine = target()
            if engine is not None:
                engine._idle_memory_expired(ticket)
        timer = threading.Timer(max(0.001, delay), expire)
        timer.daemon = True
        self._memory_timer = timer
        timer.start()

    def _alignment_memory_status(self) -> dict:
        from .alignment import recognizer_status
        return recognizer_status(self.store)

    @staticmethod
    def _reference_asr():
        return None, None  # Exact reference transcripts prevent implicit ASR downloads.

    def memory_status(self) -> dict:
        from .fish_assets import CHECKPOINT_ID
        from .speech_cpu import model_status, requested_mode, requested_threads
        from .openvino_backend import requested as requested_backend
        policy = self._memory_policy()
        alignment = self._alignment_memory_status()
        _, reference_asr = self._reference_asr()
        with self._memory_guard:
            worker = self.model.worker_status() if hasattr(self.model, 'worker_status') else None
            loaded, last = self.model is not None and (worker is None or worker['loaded']), self._memory_last_used
            fish = self.loaded_id == CHECKPOINT_ID
            cpu = ({'requested_mode': requested_mode(self.store), 'mode': 'inactive', 'hardware_supported': None,
                    'fallback': False, 'requested_threads': requested_threads(self.store), 'effective_threads': None,
                    'message': 'Fish Audio Drama 3 uses a separate native runtime. The speech CPU precision setting applies to OmniVoice.'}
                   if fish else model_status(self.model, self.store))
            return {"loaded": loaded, "busy": bool(self._memory_active or self.lock.locked() or alignment["busy"]),
                    "checkpoint_id": self.loaded_id if loaded else None, "device": self.device,
                    "mode": policy["speech_mode"], "idle_minutes": policy["idle_minutes"],
                    "idle_seconds": max(0.0, self._memory_clock() - last) if last is not None else None,
                    "alignment_loaded": alignment["loaded"], "reference_asr_loaded": reference_asr is not None,
                    "cpu_optimization": cpu,
                    "backend_requested": 'fish_drama3' if fish else requested_backend(self.store),
                    "backend_used": self._backend_receipt.get('backend_used'),
                    "native_worker": worker,
                    "closing": self._memory_closing}

    def _release_native_locked(self) -> bool:
        with self._memory_guard:
            previous, previous_device = self.model, self.device
            self.model, self.loaded_id, self.device = None, None, "not loaded"
            self._loaded_source = None
            self._loaded_checkpoint = None
        had_model = previous is not None
        if callable(getattr(previous, 'close', None)):
            previous.close()
        del previous
        if had_model:
            self._collect_native_memory(previous_device)
        return had_model

    @staticmethod
    def _collect_native_memory(device: str):
        import gc
        gc.collect()
        # A real speech/ASR model already imported Torch. A status or empty release
        # must not import a large runtime or initialize a new accelerator.
        torch = sys.modules.get("torch")
        kind = str(device).split(":", 1)[0]
        runtime = getattr(torch, "cuda" if kind == "rocm" else kind, None) if kind in SPEECH_DEVICE_NAMES else None
        empty_cache = getattr(runtime, "empty_cache", None)
        if callable(empty_cache):
            empty_cache()

    def _collect_failed_native_memory(self):
        import gc
        gc.collect()
        torch = sys.modules.get("torch")
        if torch is None:
            return
        cuda = getattr(torch, "cuda", None)
        initialized = getattr(cuda, "is_initialized", None)
        if callable(initialized) and initialized():
            cuda.empty_cache()
        elif self._memory_native_device == "mps" and getattr(torch, "mps", None) is not None:
            # This hint is set immediately before a real MPS constructor/call;
            # never initialize an unused accelerator merely to release memory.
            torch.mps.empty_cache()
        elif self._memory_native_device == "xpu":
            xpu = getattr(torch, "xpu", None)
            initialized = getattr(xpu, "is_initialized", None)
            if callable(initialized) and initialized():
                xpu.empty_cache()

    @staticmethod
    def _clear_native_error_frames(error):
        pending, visited = [error], set()
        while pending:
            current = pending.pop()
            if id(current) in visited:
                continue
            visited.add(id(current))
            if current.__traceback__ is not None:
                # Traceback metadata remains useful, but completed speech frames
                # must not retain a model's self/tensors through Cold cleanup.
                traceback.clear_frames(current.__traceback__)
            pending.extend(item for item in (current.__cause__, current.__context__) if item is not None)

    def _release_idle_locked(self) -> bool:
        from .alignment import release_recognizer
        if not release_recognizer(self.store):
            return False
        had_native = self._release_native_locked()
        module, recognizer = self._reference_asr()
        if recognizer is not None:
            device = str(getattr(recognizer, "device", getattr(module, "device", "cpu")))
            module.asr_pipe = None
            del recognizer
            self._collect_native_memory(device)
        with self._memory_guard:
            failed_cleanup = self._memory_failed_cleanup
            self._memory_failed_cleanup = False
        if failed_cleanup and not had_native:
            # A failing constructor can allocate tensors before self.model is
            # assigned. Clear already-initialized allocator caches only.
            self._collect_failed_native_memory()
        with self._memory_guard:
            self._memory_last_used = None
        return True

    def release_model_memory(self) -> bool:
        if not self._operation_lock.acquire(blocking=False):
            return False
        try:
            with self._memory_guard:
                if self._memory_active:
                    return False
            if self._alignment_memory_status()["busy"]:
                return False
            if not self.lock.acquire(blocking=False):
                return False
            try:
                with self._memory_guard:
                    self._cancel_memory_timer_locked()
                return self._release_idle_locked()
            finally:
                self.lock.release()
        finally:
            self._operation_lock.release()

    def _apply_idle_memory_policy(self) -> bool:
        from .model_memory import SPEECH_IDLE_LOW_MEMORY_BYTES, SPEECH_IDLE_MEMORY_CHECK_SECONDS
        from .vulkan_backend import available_host_bytes

        policy = self._memory_policy()
        with self._memory_guard:
            closing = self._memory_closing
            self._cancel_memory_timer_locked()
        if closing or policy["speech_mode"] == "cold":
            released = self.release_model_memory()
            if not released and not closing:
                with self._memory_guard:
                    self._schedule_memory_timer_locked(0.25)
            return released
        if policy["speech_mode"] == "hot":
            return True
        alignment = self._alignment_memory_status()
        reference_asr_loaded = self._reference_asr()[1] is not None
        with self._memory_guard:
            if self.model is None and not alignment["loaded"] and not reference_asr_loaded:
                return True
            if self._memory_last_used is None:
                self._memory_last_used = self._memory_clock()
            idle_seconds = self._memory_clock() - self._memory_last_used
            remaining = policy["idle_minutes"] * 60 - idle_seconds
        available = available_host_bytes() if remaining > 0 and idle_seconds >= SPEECH_IDLE_MEMORY_CHECK_SECONDS else None
        under_pressure = available is not None and available < SPEECH_IDLE_LOW_MEMORY_BYTES
        if remaining > 0 and not under_pressure:
            with self._memory_guard:
                self._schedule_memory_timer_locked(min(remaining, SPEECH_IDLE_MEMORY_CHECK_SECONDS))
            return True
        released = self.release_model_memory()
        if released and under_pressure:
            from .observability import observe
            observe(self.store, category="model", event="speech_idle_memory_released",
                    message="Mymio released the idle speech model because available system memory is low.",
                    details={"available_bytes": available, "idle_seconds": idle_seconds})
        if not released:
            with self._memory_guard:
                self._schedule_memory_timer_locked(0.25)
        return released

    def apply_memory_policy(self, settings: dict | None = None) -> bool:
        if settings is not None:
            mode, minutes = settings.get("speech_mode"), settings.get("idle_minutes")
            if mode not in ("auto", "hot", "cold") or type(minutes) is not int or not 1 <= minutes <= 60:
                raise ValueError("Choose Hot, Automatic or Cold speech memory and an idle time from 1 to 60 minutes.")
            override = dict(settings)
        else:
            override = None
        if not self._operation_lock.acquire(blocking=False):
            return False
        try:
            with self._memory_guard:
                if self._memory_active or self._memory_closing:
                    return False
                previous = self._memory_override or self.store.data.get('model_memory_settings') or {}
                self._memory_override = override
                self._cancel_memory_timer_locked()
            old_backend = previous.get('speech_backend', 'pytorch')
            new_backend = (settings or {}).get('speech_backend', 'pytorch')
            changed_native_resources = old_backend in ('vulkan', 'openvino') and settings is not None and (
                settings.get('speech_cpu_threads', 0) != previous.get('speech_cpu_threads', 0) or
                old_backend == 'vulkan' and settings.get('speech_vulkan_device') != previous.get('speech_vulkan_device'))
            if settings is not None and (new_backend != old_backend or changed_native_resources):
                with self.lock:
                    self._release_idle_locked()
                self._vulkan_fault = None
                self._openvino_fault = None
                self._pytorch_fault = None
            return self._apply_idle_memory_policy()
        finally:
            self._operation_lock.release()

    def _idle_memory_expired(self, ticket):
        with self._memory_guard:
            if ticket != self._memory_ticket or self._memory_closing:
                return
        if not self._operation_lock.acquire(blocking=False):
            # A normal operation invalidates this ticket on entry. A short
            # race with another idle control can retry without evicting work.
            with self._memory_guard:
                if ticket == self._memory_ticket and not self._memory_closing:
                    self._schedule_memory_timer_locked(0.1)
            return
        try:
            with self._memory_guard:
                if ticket != self._memory_ticket or self._memory_active or self._memory_closing:
                    return
            self._apply_idle_memory_policy()
        finally:
            self._operation_lock.release()

    @contextmanager
    def _memory_operation(self, *, serialize=True):
        with self._operation_lock if serialize else nullcontext():
            depth = getattr(self._memory_local, "depth", 0)
            with self._memory_guard:
                if self._memory_closing and not depth:
                    raise EngineUnavailable("The speech engine is shutting down.")
                if not depth:
                    if not self._memory_active:
                        self._memory_native_attempted = False
                        self._memory_native_device = None
                    self._memory_active += 1
                    self._cancel_memory_timer_locked()
                self._memory_local.depth = depth + 1
            try:
                yield
            except BaseException as error:
                if self._memory_closing or self._memory_policy()["speech_mode"] == "cold":
                    self._clear_native_error_frames(error)
                    with self._memory_guard:
                        self._memory_failed_cleanup |= self._memory_native_attempted
                raise
            finally:
                with self._memory_guard:
                    self._memory_local.depth -= 1
                    outer = self._memory_local.depth == 0
                    if outer:
                        self._memory_active -= 1
                        self._memory_last_used = self._memory_clock()
                    idle = outer and not self._memory_active
                if idle:
                    self._apply_idle_memory_policy()

    def _release_memory_blocking(self) -> None:
        # Device/training changes already own the app scheduler. Waiting for
        # the complete operation also protects alignment and timeline sections.
        with self._operation_lock:
            with self._memory_guard:
                if self._memory_active:
                    raise RuntimeError("Cannot release the speech model from inside its active operation.")
                self._cancel_memory_timer_locked()
            while True:
                with self.lock:
                    if self._release_idle_locked():
                        return
                time.sleep(0.01)

    def release(self) -> None:
        self._release_memory_blocking()
        self._pytorch_fault = None

    def close(self) -> None:
        with self._memory_guard:
            self._memory_closing = True
            self._cancel_memory_timer_locked()
        if not getattr(self._memory_local, "depth", 0):
            self._release_memory_blocking()

    def validate(self, checkpoint_id: str, reference_id: str, *, generation=None) -> tuple[dict, dict]:
        from .fish_assets import CHECKPOINT_ID, status as fish_status
        checkpoint = self.store.find("checkpoints", checkpoint_id)
        reference = (_private_references.get() or {}).get(reference_id) or self.store.find("references", reference_id)
        if reference is None:
            raise ValueError("Record or upload a reference voice first.")
        fish = checkpoint_id == CHECKPOINT_ID
        if fish:
            available = fish_status(self.store)
            if checkpoint is None or not available["available"]:
                raise EngineUnavailable(available["message"])
        else:
            if checkpoint is None:
                raise EngineUnavailable("Download OmniVoice in Models before generating speech.")
            from .omnivoice_runtime import validate_checkpoint_assets
            try:
                validate_checkpoint_assets(self.store, checkpoint)
            except (OSError, ValueError) as error:
                raise EngineUnavailable(str(error)) from error
        from .live_voice_readiness import recording_problem
        problem = recording_problem(reference)
        if problem == 'missing_recording':
            raise ValueError("This voice recording is missing. Upload or record it again.")
        if problem == 'needs_single_speaker':
            raise ValueError('This recording needs a replacement. Choose a spoken take with one speaker in My Voices.')
        if problem == 'missing_transcript':
            raise ValueError("Add an exact transcript to this voice recording before generating speech.")
        if fish:
            return checkpoint, reference
        from .openvino_backend import requested as requested_backend
        selected = requested_backend(self.store)
        cpu_route = selected in ('vulkan', 'openvino') or bool(generation and generation.get('experimental_preset') == 'cpu10')
        # A ready native worker does not need to import/allocate PyTorch just
        # to validate a request. Unsupported requests still validate/load their
        # real CPU fallback when dispatched below.
        if selected == 'vulkan':
            from .vulkan_backend import status as backend_status
        elif selected == 'openvino':
            from .openvino_backend import status as backend_status
        native_ready = selected in ('vulkan', 'openvino') and backend_status(self.store)['available']
        capabilities = {'engine_available': True} if native_ready else runtime_capabilities('cpu' if cpu_route else self.store.processing_device)
        if not capabilities["engine_available"]:
            raise EngineUnavailable(capabilities.get("message", "The speech engine is not installed. Run Mymio Setup to install it."))
        if not (reference.get('language_id') or reference.get('language')):
            from .alignment import checkpoint_language
            language = checkpoint_language(checkpoint, speech=True)
            if language:
                reference = {**reference, '_checkpoint_language': language}
        return checkpoint, reference

    def _load(self, checkpoint: dict, *, device_override=None):
        from .omnivoice_runtime import checkpoint_fingerprint, load_model
        capabilities = runtime_capabilities(device_override or self.store.processing_device)
        if not capabilities["engine_available"]:
            raise EngineUnavailable(capabilities.get("message", "Re-run Mymio Setup to install the speech engine."))
        from .speech_cpu import requested_mode
        precision = "int8" if capabilities["device"] == "cpu" and requested_mode(self.store) == "int8" else "fp32"
        source = (*checkpoint_fingerprint(checkpoint), ("cpu_precision", precision))
        if self.loaded_id != checkpoint["id"] or self._loaded_source != source or self.device.split(":", 1)[0] != capabilities["device"]:
            _report_stage(self.store, "Loading speech model", details={"model_id": checkpoint["id"], "device": capabilities["device"]})
            loaded_at = time.perf_counter()
            self._release_native_locked()
            self._memory_native_attempted = True
            self._memory_native_device = capabilities["device"]
            model = load_model(checkpoint, capabilities["device"], self.store)
            if (timings := _render_measurements.get()) is not None:
                timings["load_seconds"] += time.perf_counter() - loaded_at
            with self._memory_guard:
                self.model = model
                self.loaded_id = checkpoint["id"]
                self._loaded_source = source
                self._loaded_checkpoint = checkpoint
                native_device = str(model.device)
                self.device = native_device.replace("cuda", "rocm", 1) if capabilities["device"] == "rocm" else native_device
            from .observability import observe
            observe(self.store, category="model", event="speech_model_loaded", message="Speech model is ready.",
                    details={"model_id": checkpoint["id"], "device": capabilities["device"], "load_seconds": time.perf_counter() - loaded_at})
        return self.model

    def pytorch_fallback(self, device):
        fault = self._pytorch_fault
        return fault['reason'] if fault and fault['device'] == device and time.monotonic() < fault['until'] else None

    def _retry_torch_accelerator(self, device, error, *, checkpoint=None, cancelled=None):
        # Input, weight and PCM validation failures should retain their original
        # diagnosis. Retry errors from the accelerator rather than all failures.
        summary = str(error).casefold()
        signals = ('out of memory', 'driver', 'device', 'kernel', 'not implemented',
                   'cuda', 'rocm', 'hip error', 'xpu', 'mps', 'level zero')
        checkpoint = checkpoint or self._loaded_checkpoint
        if device not in SPEECH_DEVICE_NAMES or checkpoint is None or not any(signal in summary for signal in signals):
            raise error
        if cancelled is not None and cancelled.is_set():
            raise SpeechCancelled('Speech rendering was stopped before its audio was published.') from error
        label = SPEECH_DEVICE_NAMES[device]
        reason = (f'{label} ran out of GPU memory. Close applications using your GPU or select CPU in Settings.'
                  if 'out of memory' in summary else
                  f'{label} could not process this voice. Check your GPU driver and runtime or select CPU in Settings.')
        self._clear_native_error_frames(error)
        from .observability import observe
        try:
            self._release_native_locked()
            self._collect_failed_native_memory()
        except (RuntimeError, OSError):
            # A lost device may also reject empty_cache. Model ownership was
            # already dropped, so the separate CPU route can still recover.
            observe(self.store, category='model', event='speech_allocator_cleanup_failed', level='warning',
                    message='The GPU driver could not release its cached memory.', details={'device': device})
        from .vulkan_backend import available_host_bytes
        available = available_host_bytes()
        if available is not None and available < 6*1024**3:
            raise EngineUnavailable(f'{reason} The CPU also needs more free system memory. Close unused applications and retry.') from error
        self._pytorch_fault = {'device': device, 'reason': reason, 'until': time.monotonic()+60}
        observe(self.store, category='model', event='speech_backend_fallback', level='warning',
                message='GPU speech could not finish. Retrying through PyTorch CPU.',
                details={'requested_backend': 'pytorch_'+device, 'backend_used': 'pytorch_cpu', 'reason': reason})
        self._record_backend({'requested': 'pytorch', 'backend': 'pytorch_cpu'}, reason)
        return self._load(checkpoint, device_override='cpu')

    def _cue_cache_backend_identity(self, checkpoint, generation=None):
        from .fish_assets import CHECKPOINT_ID, status as fish_status
        if checkpoint.get('id') == CHECKPOINT_ID:
            info = fish_status(self.store)
            device = str(info.get('backend') or 'cpu').split(':', 1)[0]
            return {'requested': 'fish_drama3', 'backend': 'fish_drama3_' + device,
                    'version': 1, 'revision': checkpoint.get('revision')}
        from .openvino_backend import requested
        selected = requested(self.store)
        if selected == 'openvino':
            from .openvino_backend import cache_identity
        else:
            from .vulkan_backend import cache_identity
        if generation and generation.get('experimental_preset') == 'cpu10':
            return {'requested': requested(self.store), 'backend': 'pytorch_cpu', 'reason': 'experimental_cpu10', 'force_cpu': True, 'version': 1}
        identity = cache_identity(self.store, checkpoint, generation)
        if identity['backend'] == 'pytorch':
            capabilities = runtime_capabilities(self.store.processing_device)
            device = capabilities.get('device', 'cpu').split(':', 1)[0]
            if reason := self.pytorch_fallback(device):
                return {**identity, 'backend': 'pytorch_cpu', 'reason': reason, 'force_cpu': True}
            identity['backend'] = 'pytorch_' + device
            if device == 'cpu' and capabilities.get('message'):
                identity['reason'] = capabilities['message']
        fault = self._openvino_fault if selected == 'openvino' else self._vulkan_fault
        same_runtime = not fault or (
            fault.get('runtime_sha256') == identity.get('runtime_sha256') if selected == 'openvino'
            else fault.get('device_index') == identity.get('device_index') and fault.get('threads') == identity.get('threads'))
        if identity['backend'] in ('vulkan', 'openvino') and fault and same_runtime and fault['checkpoint_id'] == checkpoint['id'] and time.monotonic() < fault['until']:
            return {**identity, 'backend': 'pytorch_cpu', 'reason': 'native_worker_failed', 'failure': fault['reason']}
        return identity

    def _backend_result(self):
        return dict(self._backend_receipt)

    def _record_backend(self, identity, reason=None):
        self._backend_receipt = {'backend_requested': identity['requested'], 'backend_used': identity['backend'],
            'speech_backend': identity['backend'], 'backend_fallback_reason': reason or identity.get('reason')}
        if identity.get('variant_id'):
            self._backend_receipt['backend_variant'] = identity['variant_id']

    def _native_failure(self, checkpoint, error, *, backend='vulkan'):
        from .vulkan_backend import available_host_bytes
        # Reap the owned GPU worker before considering a second model. Host
        # pressure must not turn a failed native load into an unsafe CPU load.
        self._release_native_locked()
        available = available_host_bytes()
        if available is not None and available < 6*1024**3:
            from .observability import observe
            observe(self.store, category='model', event='speech_backend_resource_gate', level='warning',
                message='Optional speech could not finish and the CPU fallback needs more free system memory.',
                details={'requested_backend': backend, 'available_bytes': available, 'minimum_fallback_bytes': 6*1024**3})
            raise EngineUnavailable(f'{backend.title()} speech could not finish and there is not enough free system memory for the PyTorch CPU fallback. Close unused applications, then retry.') from error
        fault = {'checkpoint_id': checkpoint['id'], 'until': time.monotonic()+60, 'reason': str(error)[:250]}
        if backend == 'openvino':
            from .openvino_backend import cache_identity
            failed_identity = cache_identity(self.store, checkpoint)
            fault['runtime_sha256'] = failed_identity.get('runtime_sha256')
            fault['variant_id'] = failed_identity.get('variant_id')
            fault['runtime_threads'] = failed_identity.get('threads')
            self._openvino_fault = fault
        else:
            from .vulkan_backend import cache_identity
            failed_identity = cache_identity(self.store, checkpoint, None)
            fault.update(device_index=failed_identity.get('device_index'), threads=failed_identity.get('threads'))
            self._vulkan_fault = fault
        from .observability import observe
        observe(self.store, category='model', event='speech_backend_fallback', level='warning',
            message=f'Optional {backend.title()} speech could not finish. Retrying through PyTorch CPU.',
            details={'requested_backend': backend, 'backend_used': 'pytorch_cpu', 'reason': str(error)[:250]})
        self._record_backend({'requested': backend, 'backend': 'pytorch_cpu'}, str(error)[:250])
        return self._load(checkpoint, device_override='cpu')

    def _request_fish_model(self, checkpoint, *, cancelled=None):
        from .fish_assets import ready_assets
        from .fish_backend import FishCancelled, FishModel, FishUnavailable, fingerprint
        from .speech_cpu import requested_threads

        try:
            source = ('fish_drama3', fingerprint(ready_assets(self.store)), requested_threads(self.store))
        except (FishUnavailable, OSError, ValueError) as error:
            raise EngineUnavailable(str(error)) from error
        if (not isinstance(self.model, FishModel) or self.loaded_id != checkpoint['id'] or
                self._loaded_source != source or not self.model.worker_status()['running']):
            self._release_native_locked()
            model = None
            try:
                started = time.perf_counter()
                model = FishModel(self.store, checkpoint)
                model.start(cancelled)
                if (timings := _render_measurements.get()) is not None:
                    timings['load_seconds'] += time.perf_counter() - started
            except FishCancelled as error:
                if model is not None:
                    model.close()
                raise SpeechCancelled(str(error)) from error
            except (FishUnavailable, OSError) as error:
                if model is not None:
                    model.close()
                raise EngineUnavailable(str(error)) from error
            with self._memory_guard:
                self.model, self.loaded_id, self.device, self._loaded_source = model, checkpoint['id'], model.device, source
        self._record_backend({'requested': 'fish_drama3', 'backend': 'fish_drama3_' + self.device.split(':', 1)[0]})
        return self.model

    @_measure_phase("preparation_seconds")
    def _request_model(self, checkpoint, generation=None, *, cancelled=None):
        # Validate options before allocating either backend. Routing metadata is
        # consumed here and never reaches a model's native generate method.
        controls = native_generation_options(generation)
        from .fish_assets import CHECKPOINT_ID
        if checkpoint.get('id') == CHECKPOINT_ID:
            if controls.get('duration') is not None:
                raise ValueError('Fish Audio Drama 3 cannot target a fixed duration. Turn off fixed duration in this voice’s generation settings.')
            return self._request_fish_model(checkpoint, cancelled=cancelled)
        identity = self._cue_cache_backend_identity(checkpoint, generation)
        self._record_backend(identity)
        if identity['backend'] not in ('vulkan', 'openvino'):
            if identity['requested'] in ('vulkan', 'openvino') or identity.get('force_cpu'):
                if identity.get('reason'):
                    from .observability import observe
                    observe(self.store, category='model', event='speech_backend_cpu_route',
                        message='This speech request uses PyTorch CPU.', details=identity)
                if (identity['requested'] in ('vulkan', 'openvino') or identity.get('force_cpu')) and not (self.model is not None and str(self.device).split(':', 1)[0] == 'cpu'):
                    from .vulkan_backend import available_host_bytes
                    self._release_native_locked()
                    available = available_host_bytes()
                    if available is not None and available < 6*1024**3:
                        raise EngineUnavailable('This request needs the PyTorch CPU fallback, but there is not enough free system memory. Close unused applications and retry.')
                return self._load(checkpoint, device_override='cpu')
            device = identity['backend'].removeprefix('pytorch_')
            try:
                return self._load(checkpoint)
            except (ImportError, OSError, RuntimeError) as error:
                return self._retry_torch_accelerator(device, error, checkpoint=checkpoint, cancelled=cancelled)
        if identity['backend'] == 'openvino':
            from .openvino_backend import OpenVINOModel as WorkerModel, OpenVINOUnavailable as WorkerUnavailable, OpenVINOCancelled as WorkerCancelled
        else:
            from .vulkan_backend import VulkanModel as WorkerModel, VulkanUnavailable as WorkerUnavailable, VulkanCancelled as WorkerCancelled
        from .omnivoice_runtime import checkpoint_fingerprint
        source = (*checkpoint_fingerprint(checkpoint), ('backend', identity['backend'], identity['runtime_sha256']))
        if identity['backend'] == 'vulkan':
            source = (*source, ('device', identity.get('device_index'), identity.get('device_label'), identity.get('pci_bus_id')),
                      ('threads', identity.get('threads')))
        if not isinstance(self.model, WorkerModel) or self.loaded_id != checkpoint['id'] or self._loaded_source != source or not self.model.worker_status()['running']:
            self._release_native_locked()
            model = None
            try:
                started = time.perf_counter()
                model = WorkerModel(self.store, checkpoint)
                model.start(cancelled)
                if (timings := _render_measurements.get()) is not None:
                    timings["load_seconds"] += time.perf_counter() - started
            except WorkerCancelled as error:
                if model is not None:
                    model.close()
                raise SpeechCancelled(str(error)) from error
            except (WorkerUnavailable, OSError, RuntimeError) as error:
                if model is not None:
                    model.close()
                return self._native_failure(checkpoint, error, **({'backend': 'openvino'} if identity['backend'] == 'openvino' else {}))
            with self._memory_guard:
                self.model, self.loaded_id, self.device, self._loaded_source = model, checkpoint['id'], model.device, source
            if identity['backend'] == 'openvino':
                self._openvino_fault = None
            from .observability import observe
            observe(self.store, category='model', event='speech_model_loaded', message=f"Optional {identity['backend'].title()} speech model is ready.",
                    details={'model_id': checkpoint['id'], 'device': model.device, 'backend_used': identity['backend'], 'pid': model.process.pid})
        return self.model

    @_measure_phase("inference_seconds")
    def _infer_audio(self, model, reference: dict, text: str, speed: float, *, generation: dict | None = None,
                     multiple: bool = False, segment_index: int = 0, cancelled=None, delivery=None) -> tuple[bytes, int]:
        from .omnivoice_runtime import GenerationCancelled, generate_audio
        from .fish_backend import FishCancelled, FishModel, FishUnavailable
        self._memory_native_attempted = True
        self._memory_native_device = str(getattr(model, "device", self.device)).split(":", 1)[0]
        from .vulkan_backend import VulkanModel, VulkanUnavailable, VulkanCancelled
        from .openvino_backend import OpenVINOModel, OpenVINOUnavailable, OpenVINOCancelled
        worker_types = (VulkanModel, OpenVINOModel)
        passage = {}
        try:
            if self.model is not None and self.model is not model and (
                    isinstance(model, worker_types) or self._backend_receipt.get('backend_used') == 'pytorch_cpu'):
                # A prior span already fell back; retain the same CPU model.
                model = self.model
            controls = native_generation_options(generation, segment_index=segment_index, multiple=multiple)
            if isinstance(model, FishModel):
                fish_options = {key: controls[key] for key in ('seed', 'language_id') if key in controls}
                if controls.get('normalize_text'):
                    fish_options['normalize_text'] = True
                if delivery:
                    fish_options.update(delivery)
                try:
                    wav, rate = model.generate(reference, text, speed, fish_options, cancelled=cancelled)
                    if (fish_timing := getattr(model, 'last_result', None)):
                        passage['fish_timing'] = fish_timing.copy()
                    self.device = model.device
                except FishCancelled as error:
                    raise SpeechCancelled(str(error)) from error
                except (FishUnavailable, OSError) as error:
                    raise EngineUnavailable(str(error)) from error
            elif isinstance(model, worker_types):
                backend = 'openvino' if isinstance(model, OpenVINOModel) else 'vulkan'
                try:
                    wav, rate = model.generate(reference, text, speed, controls, cancelled=cancelled)
                    if isinstance(model, OpenVINOModel):
                        passage['passage_count'] = getattr(model, 'last_passage_count', 1)
                        if (timings := _render_measurements.get()) is not None:
                            timings['preparation_seconds'] += getattr(model, 'last_preparation_seconds', 0.)
                except (VulkanCancelled, OpenVINOCancelled) as error:
                    raise SpeechCancelled(str(error)) from error
                except (VulkanUnavailable, OpenVINOUnavailable, OSError, RuntimeError) as error:
                    if cancelled is not None and cancelled.is_set():
                        raise SpeechCancelled('Speech rendering was stopped before its audio was published.') from error
                    model = self._native_failure(model.checkpoint, error, **({'backend': 'openvino'} if backend == 'openvino' else {}))
                    wav, rate = generate_worker_passage(model, reference, text, speed, self.store, controls, cancelled=cancelled, receipt=passage)
            else:
                try:
                    wav, rate = generate_audio(model, reference, text, speed, self.store, controls, cancelled=cancelled)
                except (GenerationCancelled, SpeechCancelled):
                    raise
                except (ImportError, OSError, RuntimeError) as error:
                    device = str(self.device).split(':', 1)[0]
                    model = self._retry_torch_accelerator(device, error, cancelled=cancelled)
                    wav, rate = generate_audio(model, reference, text, speed, self.store, controls, cancelled=cancelled)
        except GenerationCancelled as error:
            raise SpeechCancelled(str(error)) from error
        if isinstance(rate, bool) or not isinstance(rate, numbers.Real) or not math.isfinite(rate) or int(rate) != rate or not 8000 <= rate <= 192000:
            raise RuntimeError("The model returned an invalid sample rate.")
        if not len(wav):
            raise RuntimeError("The model returned an empty audio buffer.")
        if len(wav) > int(rate) * MAX_SEGMENTED_SPEECH_SECONDS:
            raise RuntimeError("The generated speech exceeds the five-minute output limit. Shorten the message.")
        from .pcm import check_speech_pcm
        pcm = pcm_bytes(wav)
        check_speech_pcm(pcm, rate)
        spans = _span_backends.get()
        if spans is not None and self._backend_receipt.get('backend_used'):
            spans.append({'index': len(spans), **self._backend_result(), **passage})
        return pcm, rate

    def _trait_references(self, plans, identifiers, defaults, checkpoint_id, generation, language):
        references = dict(defaults)
        options = {'generation': generation} if generation and generation.get('experimental_preset') == 'cpu10' else {}
        unavailable = set()
        from .alignment import profile_language
        for plan, default in zip(plans, identifiers):
            identifier = plan.passages[0].reference_id
            if identifier != default and identifier not in unavailable:
                try:
                    if identifier not in references:
                        _, reference = self.validate(checkpoint_id, identifier, **options)
                        references[identifier] = reference
                    declared = profile_language(references[identifier])
                    if declared and language and declared != language:
                        unavailable.add(identifier)
                except ValueError:
                    # A removed or unreadable optional take leaves the
                    # approved message eligible for its ordinary recording.
                    unavailable.add(identifier)
        return [use_available_take(plan, default, unavailable) for plan, default in zip(plans, identifiers)], references

    def _plan_passage(self, model, reference, text, speed, generation, *, cancelled):
        from .fish_backend import FishModel
        if isinstance(model, FishModel):
            # Keep compatible sentences in the same native request so audio.cpp
            # can carry generated acoustic history between its own chunks.
            spans = fluent_streaming_chunks(text, limit=1100, first_limit=1100, fish=True)
            receipt = {'mode': 'bounded-fish-spans', 'reason': 'native-continuation', 'count': len(spans)}
            return {'spans': spans if len(spans) > 1 else None, 'generation': generation, 'receipt': receipt}
        try:
            return bounded_plain_passage(model, reference, text, speed, generation, self.store, cancelled=cancelled)
        except SpeechCancelled:
            raise
        except (ImportError, OSError, RuntimeError) as error:
            device = str(self.device).split(':', 1)[0]
            model = self._retry_torch_accelerator(device, error, cancelled=cancelled)
            return bounded_plain_passage(model, reference, text, speed, generation, self.store, cancelled=cancelled)

    def _resume_passage(self, model, checkpoint, generation, cancelled, render_lock):
        from .speech_scheduler import fish_passage_boundary

        boundary = fish_passage_boundary.get()
        if boundary is None:
            return model
        waiting_since = None

        def report_wait():
            nonlocal waiting_since
            waiting_since = time.perf_counter()
            _report_stage(self.store, 'Waiting for Live speech')

        resumed = render_lock.wait_for_turn(boundary, report_wait)
        if waiting_since is not None and (timings := _render_measurements.get()) is not None:
            timings['live_wait_seconds'] = timings.get('live_wait_seconds', 0.) + time.perf_counter() - waiting_since
        if not resumed or cancelled.is_set():
            raise SpeechCancelled('Speech rendering was stopped while waiting for the next passage.')
        if model is self.model:
            return model
        return self._request_model(checkpoint, generation, cancelled=cancelled)

    def _render_trait_passage(self, model, plan, references, speed, generation, controls, *, checkpoint, render_lock,
                              index, left, right, cancelled, delivery=None):
        from .fish_assets import CHECKPOINT_ID
        from .omnivoice_runtime import _passage_progress
        from .speech_flow import pause_needed
        chunks, flows = [], []
        sample_rate = None
        frames = 0
        for position, passage in enumerate(plan.passages):
            if cancelled.is_set():
                raise SpeechCancelled("Speech rendering was stopped before its audio was published.")
            reference = references[passage.reference_id]
            pace = max(0.5, min(2.0, speed * passage.speed_factor))
            active_model = self.model if self.model is not None else model
            bounded = self._plan_passage(active_model, reference, passage.text, pace, generation, cancelled=cancelled)
            parts = bounded['spans'] or [passage.text]
            for part_index, text in enumerate(parts):
                if cancelled.is_set():
                    raise SpeechCancelled("Speech rendering was stopped before its audio was published.")
                if flows:
                    model = self._resume_passage(model, checkpoint, generation, cancelled, render_lock)
                infer_options = {'delivery': delivery} if delivery else {}
                with _passage_progress(position + 1, len(plan.passages)):
                    pcm, rate = self._infer_audio(model, reference, text, pace, generation=bounded['generation'],
                        multiple=True, segment_index=index + len(flows), cancelled=cancelled, **infer_options)
                if sample_rate is not None and rate != sample_rate:
                    raise RuntimeError("The model changed sample rate between speech passages.")
                sample_rate = rate
                pcm, flow = prepare_generated_span(pcm, rate, text, controls, left=left or bool(chunks),
                    right=right or position < len(plan.passages) - 1 or part_index < len(parts) - 1,
                    fish=checkpoint.get('id') == CHECKPOINT_ID)
                flows.append(flow)
                pause = pause_needed(chunks[-1], pcm, rate, passage.delay_ms) if passage.delay_ms and not part_index and chunks else 0
                frames += pause + len(pcm) // 2
                if frames > rate * MAX_SEGMENTED_SPEECH_SECONDS:
                    raise RuntimeError("The generated speech exceeds the five-minute output limit. Shorten the message.")
                if pause:
                    chunks.append(b"\x00\x00" * pause)
                chunks.append(pcm)
        return b''.join(chunks), sample_rate, flows

    @_speech_operation
    @_measure_render
    def synthesize(self, text: str, reference_id: str, checkpoint_id: str, speed: float = 1, generation: dict | None = None,
                   *, cancelled: threading.Event | None = None, align_words: bool = True,
                   profile_id: str | None = None, speech_traits: dict | None = None,
                   mood: FishMood | None = None, mood_intensity: int | None = None) -> dict:
        from .fish_assets import CHECKPOINT_ID

        cancelled = cancelled or threading.Event()
        fish_mood = fish_mood_settings(self.store, mood, mood_intensity) if checkpoint_id == CHECKPOINT_ID else {}
        cue = active_fish_mood(fish_mood)
        delivery = {'delivery': cue} if cue else {}

        def check_cancelled():
            if cancelled.is_set():
                raise SpeechCancelled("Speech rendering was stopped before its audio was published.")

        check_cancelled()
        checkpoint, reference = (self.validate(checkpoint_id, reference_id, generation=generation)
            if generation and generation.get('experimental_preset') == 'cpu10' else self.validate(checkpoint_id, reference_id))
        audio_id = new_id()
        path = self.store.file("audio", audio_id, "wav")
        partial = path.with_suffix(".wav.part")
        completed = False
        generation = _profile_generation_language(self.store, profile_id, generation)
        controls = native_generation_options(generation)
        context = resolve_traits(self.store, profile_id, speech_traits, generation, [reference_id])
        trait_plan, = guard_plans([plan_passage(text, reference_id, context, fixed_duration=controls.get('duration') is not None)],
                                 [text], [reference_id])
        (trait_plan,), references = self._trait_references([trait_plan], [reference_id], {reference_id: reference},
            checkpoint_id, generation, context.language if context else None)
        rendered = trait_plan.passages[0]
        flow_spans = []
        try:
            with _SpeechRenderLock(self.lock) as render_lock:
                check_cancelled()
                routing = _planned_generation(generation, [trait_plan], references)
                model = self._request_model(checkpoint, routing, cancelled=cancelled)
                reference = references[rendered.reference_id]
                rendered_speed = max(0.5, min(2.0, speed * rendered.speed_factor))
                plan = (self._plan_passage(model, reference, rendered.text, rendered_speed, generation, cancelled=cancelled)
                        if len(trait_plan.passages) == 1 else {"spans": None})
                check_cancelled()
                if len(trait_plan.passages) > 1:
                    pcm, sample_rate, flow_spans = self._render_trait_passage(model, trait_plan, references, speed,
                        generation, controls, checkpoint=checkpoint, render_lock=render_lock, index=0, left=False, right=False,
                        cancelled=cancelled, **delivery)
                elif plan["spans"] is None:
                    pcm, sample_rate = self._infer_audio(model, reference, rendered.text, rendered_speed,
                                                         generation=plan["generation"], cancelled=cancelled, **delivery)
                    pcm, flow = prepare_generated_span(pcm, sample_rate, rendered.text, controls, left=False, right=False,
                                                       fish=checkpoint_id == CHECKPOINT_ID)
                    flow_spans.append(flow)
                else:
                    from .omnivoice_runtime import _passage_progress
                    pcm, sample_rate = bytearray(), None
                    spans = plan["spans"]
                    for index, span in enumerate(spans):
                        check_cancelled()
                        if index:
                            model = self._resume_passage(model, checkpoint, routing, cancelled, render_lock)
                        _report_stage(self.store, "Preparing speech passage", details={"completed_items": index, "total_items": len(spans)})
                        with _passage_progress(index + 1, len(spans)):
                            part, rate = self._infer_audio(model, reference, span, rendered_speed, generation=plan["generation"],
                                                          multiple=True, segment_index=index, cancelled=cancelled, **delivery)
                        check_cancelled()
                        part, flow = prepare_generated_span(part, rate, span, plan["generation"],
                                                             left=index > 0, right=index < len(spans) - 1,
                                                             fish=checkpoint_id == CHECKPOINT_ID)
                        flow_spans.append(flow)
                        if sample_rate is not None and sample_rate != rate:
                            raise RuntimeError("The model changed sample rate between speech passages.")
                        sample_rate = rate
                        if len(pcm) + len(part) > sample_rate * 2 * MAX_SEGMENTED_SPEECH_SECONDS:
                            raise RuntimeError("The generated speech exceeds the five-minute output limit. Shorten the message.")
                        pcm.extend(part)
                check_cancelled()
                _report_stage(self.store, "Saving speech audio")
                write_pcm(partial, pcm, int(sample_rate))
                duration = len(pcm) / (2 * sample_rate)
                backend = self._backend_result()
                del model, pcm
            check_cancelled()
            timing = speech_word_timing(self.store, partial, text, duration, checkpoint, generation,
                                        enabled=align_words and not trait_plan.rewritten, references=[reference])
            check_cancelled()
            _report_stage(self.store, "Publishing speech audio")
            partial.replace(path)
            check_cancelled()
            completed = True
            return {"id": audio_id, "audio_url": f"/api/audio/{audio_id}.wav", "sample_rate": int(sample_rate), "duration": duration, "checkpoint_id": checkpoint_id, **timing,
                    **backend, 'speech_flow': speech_flow_receipt(self.store, flow_spans),
                    **({'fish_mood': fish_mood} if fish_mood else {}),
                    **({'speech_traits': trait_plan.receipt} if context else {}),
                    **({"chunking": plan["receipt"]} if plan["spans"] is not None else {})}
        finally:
            partial.unlink(missing_ok=True)
            if not completed:
                path.unlink(missing_ok=True)

    @_speech_operation
    @_measure_render
    def synthesize_segments(self, segments: list[dict], checkpoint_id: str, speed: float = 1,
                            cancelled: threading.Event | None = None, generation: dict | None = None,
                            *, align_words: bool = True, profile_id: str | None = None,
                            speech_traits: dict | None = None, mood: FishMood | None = None,
                            mood_intensity: int | None = None) -> dict:
        """Render bounded speech types using their own recorded references.

        This preserves the reference-conditioned workflow: condition each span on
        its reference/transcript, render with no crossfade, join once. Text
        and PCM are never overlapped, stretched or rewritten to invent emotion.
        All native calls share one owned model lock and one atomic WAV result.
        """
        from typing import get_args
        from .fish_backend import CHECKPOINT_ID, FishModel
        from .schemas import Emotion, FishActingCue, SpeechType

        cancelled = cancelled or threading.Event()
        fish_mood = fish_mood_settings(self.store, mood, mood_intensity) if checkpoint_id == CHECKPOINT_ID else {}
        cue = active_fish_mood(fish_mood)

        def check_cancelled():
            if cancelled.is_set():
                raise SpeechCancelled("Speech rendering was stopped before its audio was published.")

        check_cancelled()
        if not isinstance(segments, list) or not 1 <= len(segments) <= MAX_SPEECH_SEGMENTS:
            raise ValueError(f"Use between one and {MAX_SPEECH_SEGMENTS} speech segments.")

        def checked_speed(value):
            if isinstance(value, bool) or not isinstance(value, numbers.Real) or not math.isfinite(value) or not 0.5 <= value <= 2:
                raise ValueError("Speech speed must be between 0.5 and 2.")
            return float(value)

        checked_speed(speed)
        generation = _profile_generation_language(self.store, profile_id, generation)
        controls = native_generation_options(generation, multiple=True)
        if len(segments) > 1 and controls.get("duration") is not None:
            raise ValueError("Fixed duration applies to one passage. Turn it off before using several speaking-style groups.")
        planned = []
        text_length = 0
        boundaries = []
        for segment in segments:
            if not isinstance(segment, dict):
                raise ValueError("Each speech segment needs text and a saved reference.")
            text, reference_id = segment.get("text"), segment.get("reference_id")
            if not isinstance(text, str) or not text.strip() or "\x00" in text:
                raise ValueError("Each speech segment needs nonempty text without null characters.")
            if not isinstance(reference_id, str):
                raise ValueError("Choose a saved reference for every speech segment.")
            emotion, speech_type = segment.get("emotion", "neutral"), segment.get("speech_type", "normal")
            if emotion not in get_args(Emotion) or speech_type not in get_args(SpeechType):
                raise ValueError("Choose a supported emotion and speech type for every segment.")
            if planned and planned[-1]["text"][-1].isalnum() and text[0].isalnum():
                raise ValueError("Split speech segments at word or punctuation boundaries, retaining the original spaces.")
            if planned:
                boundaries.append(text_length)
            text_length += len(text)
            if text_length > 5000:
                raise ValueError("Segmented speech can contain at most 5,000 characters.")
            segment_speed = segment.get("speed")
            intonation = segment.get("intonation", "statement")
            if intonation not in ("statement", "question", "exclamation"):
                raise ValueError("Choose a supported intonation for every speech segment.")
            acting_cue = segment.get('acting_cue')
            if acting_cue is not None and acting_cue not in get_args(FishActingCue):
                raise ValueError('Choose a supported acting cue for the speech segment.')
            pause = segment.get("pause_after_ms", 0)
            if isinstance(pause, bool) or not isinstance(pause, int) or not 0 <= pause <= 1200:
                raise ValueError("Speech group pauses must be whole milliseconds between 0 and 1,200.")
            planned.append({"text": text, "reference_id": reference_id,
                            "emotion": emotion, "speech_type": speech_type, "intonation": intonation,
                            "speed": checked_speed(speed if segment_speed is None else segment_speed),
                            "pause_after_ms": pause,
                            **({'acting_cue': acting_cue} if acting_cue is not None and checkpoint_id == CHECKPOINT_ID else {})})
        text = "".join(segment["text"] for segment in planned)
        from .native_controls import check_boundaries
        check_boundaries(text, boundaries, fish=checkpoint_id == CHECKPOINT_ID)
        identifiers = [segment['reference_id'] for segment in planned]
        references = {}
        options = {'generation': generation} if generation and generation.get('experimental_preset') == 'cpu10' else {}
        for reference_id in dict.fromkeys(identifiers):
            check_cancelled()
            checkpoint, reference = self.validate(checkpoint_id, reference_id, **options)
            if len(planned) > 1 and (not isinstance(reference.get("transcript"), str) or not reference["transcript"].strip()):
                raise ValueError("Every recording used for multiple speech types needs an exact transcript. Add the transcripts before rendering.")
            references[reference_id] = dict(reference)
        original_texts = [segment['text'] for segment in planned]
        context = resolve_traits(self.store, profile_id, speech_traits, generation, identifiers)
        trait_plans = guard_plans([plan_passage(value, identifier, context, fixed_duration=controls.get('duration') is not None)
                                  for value, identifier in zip(original_texts, identifiers)], original_texts, identifiers)
        trait_plans, references = self._trait_references(trait_plans, identifiers, references, checkpoint_id, generation,
            context.language if context else None)
        traits_result = combined_receipt(trait_plans)
        identifier = new_id()
        path = self.store.file("audio", identifier, "wav")
        partial = path.with_suffix(".wav.part")
        complete = False
        sample_rate, frames = None, 0
        timed = []
        flow_spans = []
        try:
            check_cancelled()
            with _SpeechRenderLock(self.lock) as render_lock:
                check_cancelled()
                routing = _planned_generation(generation, trait_plans, references)
                model = self._request_model(checkpoint, routing, cancelled=cancelled)
                output = None
                previous_pcm = b''
                try:
                    from .omnivoice_runtime import _passage_progress
                    for index, (segment, trait_plan) in enumerate(zip(planned, trait_plans)):
                        check_cancelled()
                        if index:
                            model = self._resume_passage(model, checkpoint, routing, cancelled, render_lock)
                        _report_stage(self.store, "Preparing speaking-style passage", details={"completed_items": index, "total_items": len(planned)})
                        backend_start = len(_span_backends.get() or [])
                        delivery = None
                        if isinstance(model, FishModel):
                            delivery = {**cue, 'emotion': segment['emotion'], 'speech_type': segment['speech_type']}
                            if segment['intonation'] != 'statement':
                                delivery['intonation'] = segment['intonation']
                            if 'acting_cue' in segment:
                                delivery['acting_cue'] = segment['acting_cue']
                        with _passage_progress(index + 1, len(planned)):
                            pcm, rate, flows = self._render_trait_passage(model, trait_plan, references, segment['speed'],
                                 generation, controls, checkpoint=checkpoint, render_lock=render_lock, index=len(flow_spans),
                                 left=index > 0, right=index < len(planned) - 1,
                                cancelled=cancelled, **({'delivery': delivery} if delivery else {}))
                        check_cancelled()
                        flow_spans.extend(flows)
                        if sample_rate is not None and sample_rate != rate:
                            raise RuntimeError("The model changed sample rate between speech types.")
                        sample_rate = rate
                        # Wait for this leading edge before deciding the prior
                        # gap. Existing silence counts toward the one requested
                        # pause, rather than being followed by a second pause.
                        pause_frames = passage_pause_frames(previous_pcm, pcm, sample_rate,
                            planned[index - 1]['pause_after_ms'], controls) if index else 0
                        if frames + len(pcm) // 2 + pause_frames > sample_rate * MAX_SEGMENTED_SPEECH_SECONDS:
                            raise RuntimeError("The generated speech exceeds the five-minute output limit. Shorten the message.")

                        if output is None:
                            output = wave.open(str(partial), "wb")
                            output.setnchannels(1)
                            output.setsampwidth(2)
                            output.setframerate(sample_rate)
                        _report_stage(self.store, "Assembling speech audio")
                        if pause_frames:
                            output.writeframes(b"\x00\x00" * pause_frames)
                            frames += pause_frames
                        if timed:
                            timed[-1]['pause_end'] = frames / sample_rate
                        start = frames / sample_rate
                        output.writeframes(pcm)
                        frames += len(pcm) // 2
                        spoken_end = frames / sample_rate
                        timed.append({**segment, "start": start, "end": spoken_end, "pause_end": frames / sample_rate})
                        backends = [span['backend_used'] for span in (_span_backends.get() or [])[backend_start:]]
                        if backends:
                            timed[-1]['backend_used'] = backends[0] if len(set(backends)) == 1 else 'mixed'
                        if trait_plan.passages[0].reference_id != segment['reference_id']:
                            timed[-1]['reference_id'] = trait_plan.passages[0].reference_id
                        previous_pcm = pcm
                    check_cancelled()
                    pause_frames = passage_pause_frames(previous_pcm, b'', sample_rate, planned[-1]['pause_after_ms'], controls)
                    if frames + pause_frames > sample_rate * MAX_SEGMENTED_SPEECH_SECONDS:
                        raise RuntimeError("The generated speech exceeds the five-minute output limit. Shorten the message.")
                    if pause_frames:
                        output.writeframes(b"\x00\x00" * pause_frames)
                        frames += pause_frames
                        timed[-1]['pause_end'] = frames / sample_rate
                finally:
                    if output is not None:
                        output.close()
                backend = self._backend_result()
                del model, pcm, previous_pcm
            check_cancelled()
            duration = frames / sample_rate
            # One alignment pass yields measured global timestamps and avoids
            # loading/running ASR separately for every short emotional span.
            timing = speech_word_timing(self.store, partial, text, duration, checkpoint, generation,
                                        enabled=align_words and not traits_result['rewritten'],
                                        references=[references[passage.reference_id] for plan in trait_plans for passage in plan.passages])
            check_cancelled()
            _report_stage(self.store, "Publishing speech audio")
            partial.replace(path)
            check_cancelled()
            complete = True
            return {"id": identifier, "audio_url": f"/api/audio/{identifier}.wav", "sample_rate": sample_rate,
                    "duration": duration, "checkpoint_id": checkpoint_id, "segments": timed,
                    "speech_generation": "reference-conditioned-segments", 'speech_flow': speech_flow_receipt(self.store, flow_spans),
                    **backend, **timing, **({'fish_mood': fish_mood} if fish_mood else {}),
                    **({'speech_traits': traits_result} if context else {})}
        finally:
            if not complete:
                path.unlink(missing_ok=True)
            partial.unlink(missing_ok=True)

    @_speech_stream_operation
    def stream_synthesize(self, text: str, reference_id: str, checkpoint_id: str, speed: float = 1, cancelled: threading.Event | None = None,
                          generation: dict | None = None, align_words: bool = True, profile_id: str | None = None,
                          speech_traits: dict | None = None, mood: FishMood | None = None,
                          mood_intensity: int | None = None):
        """Send the selected engine's completed spans through the PCM stream.

        Sentence spans bound first audio latency. Each completed waveform is
        sent in transport packets with normal backpressure.
        """
        from .fish_assets import CHECKPOINT_ID

        generation = _profile_generation_language(self.store, profile_id, generation)
        cancelled = cancelled or threading.Event()
        if cancelled.is_set():
            return
        controls = native_generation_options(generation)
        fish = checkpoint_id == CHECKPOINT_ID
        fish_mood = fish_mood_settings(self.store, mood, mood_intensity) if fish else {}
        cue = active_fish_mood(fish_mood)
        delivery = {'delivery': cue} if cue else {}
        spans = (fluent_streaming_chunks(text, fish=fish) if speech_flow_enabled(controls)
                 else streaming_chunks(text, limit=300, fish=fish))
        if len(spans) > 1 and controls.get("duration") is not None:
            raise ValueError("Fixed duration applies to one passage. Turn it off before streaming several text spans.")
        checkpoint, reference = (self.validate(checkpoint_id, reference_id, generation=generation)
            if generation and generation.get('experimental_preset') == 'cpu10' else self.validate(checkpoint_id, reference_id))
        context = resolve_traits(self.store, profile_id, speech_traits, generation, [reference_id])
        identifiers = [reference_id] * len(spans)
        trait_plans = guard_plans([plan_passage(span, reference_id, context, fixed_duration=controls.get('duration') is not None)
                                  for span in spans], spans, identifiers)
        trait_plans, references = self._trait_references(trait_plans, identifiers, {reference_id: reference},
            checkpoint_id, generation, context.language if context else None)
        traits_result = combined_receipt(trait_plans)
        identifier = new_id()
        path = self.store.file("audio", identifier, "wav")
        partial_path = path.with_suffix(".part")
        completed, frames = False, 0
        flow_spans = []
        try:
            with _SpeechRenderLock(self.lock) as render_lock:
                if cancelled.is_set():
                    return
                routing = _planned_generation(generation, trait_plans, references)
                model = self._request_model(checkpoint, routing, cancelled=cancelled)
                sample_rate = int(model.sampling_rate)
                if not 8000 <= sample_rate <= 192000:
                    raise RuntimeError("The model returned an invalid sample rate.")
                with wave.open(str(partial_path), "wb") as output:
                    output.setnchannels(1)
                    output.setsampwidth(2)
                    output.setframerate(sample_rate)
                    yield {"type": "audio_start", "id": identifier, "format": "pcm_s16le", "channels": 1,
                           "sample_rate": sample_rate, "audio_url": f"/api/audio/{identifier}.wav",
                           "checkpoint_id": checkpoint_id, "streaming_mode": "completed-span-pcm", **self._backend_result()}
                    # Unicode-safe spans retain all non-space input characters.
                    from .omnivoice_runtime import _passage_progress
                    for index, trait_plan in enumerate(trait_plans):
                        if cancelled.is_set():
                            return
                        _report_stage(self.store, "Preparing streamed passage", details={"completed_items": index, "total_items": len(spans)})
                        try:
                            if index:
                                model = self._resume_passage(model, checkpoint, routing, cancelled, render_lock)
                            with _passage_progress(index + 1, len(spans)):
                                pcm, rate, flows = self._render_trait_passage(model, trait_plan, references, speed,
                                    generation, controls, checkpoint=checkpoint, render_lock=render_lock, index=len(flow_spans),
                                    left=index > 0, right=index < len(spans) - 1,
                                    cancelled=cancelled, **delivery)
                        except SpeechCancelled:
                            if cancelled.is_set():
                                return
                            raise
                        flow_spans.extend(flows)
                        if rate != sample_rate:
                            raise RuntimeError("The model changed sample rate while streaming.")
                        if frames + len(pcm) // 2 > sample_rate * MAX_SEGMENTED_SPEECH_SECONDS:
                            raise RuntimeError("The generated speech exceeds the five-minute output limit. Shorten the message.")
                        _report_stage(self.store, "Sending speech audio")
                        for offset in range(0, len(pcm), 4096):
                            if cancelled.is_set():
                                return
                            packet = pcm[offset:offset + 4096]
                            output.writeframes(packet)
                            frames += len(packet) // 2
                            yield packet
                backend = self._backend_result()
                del model
            if not frames:
                raise RuntimeError("The model returned no streaming audio.")
            if cancelled.is_set():
                return
            duration = frames / sample_rate
            timing = speech_word_timing(self.store, partial_path, text, duration, checkpoint, generation,
                                        enabled=align_words and not traits_result['rewritten'],
                                        references=[references[passage.reference_id] for plan in trait_plans for passage in plan.passages])
            if cancelled.is_set():
                return
            _report_stage(self.store, "Publishing speech audio")
            partial_path.replace(path)
            if cancelled.is_set():
                return
            completed = True
            yield {"type": "audio_end", "id": identifier, "audio_url": f"/api/audio/{identifier}.wav",
                   "duration": duration, "sample_rate": sample_rate, "checkpoint_id": checkpoint_id,
                   'speech_flow': speech_flow_receipt(self.store, flow_spans), **backend, **timing,
                   **({'fish_mood': fish_mood} if fish_mood else {}),
                   **({'speech_traits': traits_result} if context else {})}
        finally:
            if not completed:
                path.unlink(missing_ok=True)
            partial_path.unlink(missing_ok=True)

    @_speech_operation
    def compile_timeline(self, blocks: list[dict], reference_id: str, checkpoint_id: str, speed: float,
                         generation: dict | None = None, *, reuse_cues: bool = True,
                         force_regenerate: bool = False, cancelled: threading.Event | None = None, between_cues=None,
                         profile_id: str | None = None, speech_traits: dict | None = None,
                         mood: FishMood | None = None, mood_intensity: int | None = None) -> dict:
        from .fish_assets import CHECKPOINT_ID
        from .studio_cue_cache import StudioCueCache, cue_fingerprint
        generation = _profile_generation_language(self.store, profile_id, generation)
        from .observability import observe
        controls = native_generation_options(generation)
        if len(blocks) > 1 and controls.get("duration") is not None:
            raise ValueError("Fixed duration applies to one passage. Turn it off before compiling several timeline blocks.")
        generation = dict(generation) if generation is not None else None
        self.validate(checkpoint_id, reference_id, **({'generation': generation} if generation and generation.get('experimental_preset') == 'cpu10' else {}))
        identifiers = [reference_id, *(segment['reference_id'] for block in blocks for segment in block.get('segments') or [])]
        context = resolve_traits(self.store, profile_id, speech_traits, generation, identifiers)
        voice_options = ({'profile_id': profile_id, 'speech_traits': {'version': 1, 'rules': list(context.rules) if context else []}}
                         if profile_id else {})
        fish_mood = fish_mood_settings(self.store, mood, mood_intensity) if checkpoint_id == CHECKPOINT_ID else {}
        voice_options.update(fish_mood)
        cue = active_fish_mood(fish_mood)
        cue_options = {'fish_mood': cue} if cue else {}
        cache = StudioCueCache(self.store)
        uncached_outputs = []
        def check_cancelled():
            if cancelled is not None and cancelled.is_set():
                raise SpeechCancelled("Timeline rendering was stopped before its audio was published.")

        def render_cues():
            for index, block in enumerate(blocks):
                if index and between_cues is not None:
                    between_cues()
                check_cancelled()
                segments = block.get('segments') or [{'text': block['text'], 'reference_id': reference_id}]
                plans = [plan_passage(segment['text'], segment['reference_id'], context,
                            fixed_duration=controls.get('duration') is not None) for segment in segments] if context else []
                if context:
                    cue_ids = [segment['reference_id'] for segment in segments]
                    cue_texts = [segment['text'] for segment in segments]
                    plans = guard_plans(plans, cue_texts, cue_ids)
                    cue_references = {identifier: self.store.find('references', identifier) or {} for identifier in cue_ids}
                    plans, _ = self._trait_references(plans, cue_ids, cue_references, checkpoint_id, generation, context.language)
                effective = [plan.passages for plan in plans] if any(plan.changed for plan in plans) else []
                _report_stage(self.store, "Checking timeline cue reuse", details={"completed_items": index, "total_items": len(blocks)})
                def fingerprint():
                    check_cancelled()
                    if not reuse_cues:
                        return None
                    if effective:
                        return cue_fingerprint(self, block, reference_id, checkpoint_id, speed, generation, trait_passages=effective,
                                               **cue_options)
                    return cue_fingerprint(self, block, reference_id, checkpoint_id, speed, generation, **cue_options)
                cache_key = fingerprint()
                def render():
                    _report_stage(self.store, "Rendering timeline block", details={"completed_items": index, "total_items": len(blocks)})
                    kwargs = {**({"generation": generation} if generation is not None else {}),
                              **({"cancelled": cancelled} if cancelled is not None else {}), **voice_options}
                    output = self.synthesize_segments(block["segments"], checkpoint_id, speed, **kwargs) if block.get("segments") is not None else self.synthesize(block["text"], reference_id, checkpoint_id, speed, **kwargs)
                    if cache_key is None or (cancelled is not None and cancelled.is_set()):
                        uncached_outputs.append(output)
                    check_cancelled()
                    return output
                result, hit = cache.render(cache_key, render, force=force_regenerate, final_key=fingerprint)
                check_cancelled()
                observe(self.store, category="speech", event="studio_cue_reused" if hit else "studio_cue_rendered",
                    message="Reused completed Studio cue audio." if hit else "Rendered a changed Studio cue.",
                    details={"cue_id": block["id"], "cue_index": index, "cache_hit": hit,
                             "total_cues": len(blocks), "backend_used": result.get("backend_used")})
                yield block, result, hit, result.get("speech_traits", combined_receipt(plans)) if context else None

        try:
            result, reused = assemble_timeline(self.store, render_cues(), check_cancelled)
        except BaseException:
            from .live_audio import discard_unpublished
            for cue in uncached_outputs:
                discard_unpublished(self.store, cue)
            raise
        result["cue_cache"] = {"enabled": bool(reuse_cues), "hits": reused, "misses": len(blocks) - reused,
                               "total": len(blocks), "forced": bool(force_regenerate)}
        if fish_mood:
            result['fish_mood'] = fish_mood
        return result

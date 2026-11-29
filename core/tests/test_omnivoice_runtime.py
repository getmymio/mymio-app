"""Native API contracts without loading a model, codec or external network."""
from dataclasses import dataclass
from pathlib import Path
import sys
import threading
from types import ModuleType, SimpleNamespace

import pytest

np = pytest.importorskip("numpy")
torch = pytest.importorskip("torch")

from mymio_heart import omnivoice_runtime as runtime
from mymio_heart.storage import Store
from omni_test_helpers import bundle


@dataclass
class Prompt:
    ref_audio_tokens: object
    ref_text: str
    ref_rms: float

    def save(self, filename):
        torch.save({"tokens": self.ref_audio_tokens.detach().cpu(), "text": self.ref_text, "rms": self.ref_rms}, filename)

    @classmethod
    def load(cls, filename, map_location="cpu"):
        value = torch.load(filename, map_location=map_location, weights_only=True)
        return cls(value["tokens"], value["text"], value["rms"])


class Model:
    def __init__(self):
        self.device, self.sampling_rate = torch.device("cpu"), 24000
        self.llm = torch.nn.Identity()
        self.llm.config = SimpleNamespace(use_cache=True)
        self.audio_tokenizer = SimpleNamespace(decoder=torch.nn.Identity())
        self.prompt_calls, self.calls = [], []
        self._mymio_checkpoint_fingerprint = ("test-checkpoint",)
        self.failure = None
        self.after_pass = None
        self.returned = None

    def eval(self):
        return self

    def create_voice_clone_prompt(self, ref_audio, *, ref_text, preprocess_prompt):
        self.prompt_calls.append((ref_audio, ref_text, preprocess_prompt))
        return Prompt(torch.ones((2, 5), dtype=torch.int64), ref_text, .2)

    def supported_language_ids(self):
        return {"en", "pl", "de", "fr", "it", "es", "sv"}

    def generate(self, **kwargs):
        self.calls.append(kwargs)
        for _ in range(3):
            self.llm(torch.ones(2))
            if self.after_pass:
                self.after_pass()
        output = torch.rand(4).numpy() - .5
        if self.failure:
            raise self.failure
        return [output if self.returned is None else self.returned]


@pytest.fixture
def native(tmp_path, monkeypatch):
    package = ModuleType("omnivoice")
    package.VoiceClonePrompt = Prompt
    monkeypatch.setitem(sys.modules, "omnivoice", package)
    source = tmp_path / "original.wav"
    source.write_bytes(b"untouched wave fixture; never decoded")
    return SimpleNamespace(model=Model(), store=Store(tmp_path / "store"), package=package,
        reference={"id": "saved", "path": str(source), "transcript": "Witaj ponownie. Cieszę się, że tu jesteś.", "language_id": "pl"})


def generate(native, **controls):
    return runtime.generate_audio(native.model, native.reference, "Cześć, tu Matt. [laughter]", .9, native.store, controls)


def test_complete_local_bundle_loads_native_cpu_fp32_without_asr(native, tmp_path):
    checkpoint = bundle(tmp_path / "model")
    calls = []
    native.package.OmniVoice = SimpleNamespace(from_pretrained=lambda *a, **kw: calls.append((a, kw)) or native.model)
    model = runtime.load_model(checkpoint, "cpu", native.store)
    assert model is native.model
    args, kwargs = calls[0]
    assert Path(args[0]).is_dir()
    assert kwargs == {"device_map": "cpu", "dtype": torch.float32, "attn_implementation": "sdpa", "load_asr": False, "local_files_only": True}
    assert model._mymio_cpu_sampler()["mode"] == "fp32"
    assert model.llm.config.use_cache is False


def test_int8_is_opt_in_cpu_only_and_reports_the_actual_loaded_precision(native, tmp_path, monkeypatch):
    checkpoint = bundle(tmp_path / "model")
    native.store.data['model_memory_settings'] = {'speech_cpu_mode':'int8'}
    calls = []
    monkeypatch.setattr('mymio_heart.speech_cpu.quantize_llm', lambda model, torch: calls.append(model) or 196)
    native.package.OmniVoice = SimpleNamespace(from_pretrained=lambda *a, **kw: native.model)
    model = runtime.load_model(checkpoint, 'cpu', native.store)
    assert calls == [model]
    assert model._mymio_cpu_sampler()['mode'] == 'int8'
    assert model._mymio_int8_layers == 196
    assert 'full-precision audio codec' in model._mymio_cpu_sampler()['message']
    calls.clear()
    runtime.load_model(checkpoint, 'cuda', native.store)
    assert not calls and model._mymio_cpu_precision == 'fp32'


def test_failed_int8_load_does_not_claim_full_precision_success(native, tmp_path, monkeypatch):
    native.store.data['model_memory_settings'] = {'speech_cpu_mode':'int8'}
    def fail(*args):
        raise ValueError('Choose Full precision')
    monkeypatch.setattr('mymio_heart.speech_cpu.quantize_llm', fail)
    native.package.OmniVoice = SimpleNamespace(from_pretrained=lambda *a, **kw: native.model)
    with pytest.raises(ValueError, match='Full precision'):
        runtime.load_model(bundle(tmp_path/'model'), 'cpu', native.store)


def test_missing_local_codec_cannot_trigger_remote_fallback(native, tmp_path):
    checkpoint = bundle(tmp_path / "model")
    (Path(checkpoint["path"]) / "audio_tokenizer/model.safetensors").unlink()
    native.package.OmniVoice = SimpleNamespace(from_pretrained=lambda *_a, **_kw: pytest.fail("No native load/remote fallback"))
    with pytest.raises(ValueError, match="weights"):
        runtime.load_model(checkpoint, "cpu", native.store)


def test_exact_polish_text_native_controls_and_cached_prompt_are_forwarded(native):
    original = Path(native.reference["path"]).read_bytes()
    audio, rate = generate(native, num_step=16, guidance_scale=2.5, language_id="pl", instruct="low pitch", normalize_text=False)
    assert rate == 24000 and audio.ndim == 1
    call = native.model.calls[0]
    assert call["text"] == "Cześć, tu Matt. [laughter]" and call["language"] == "pl"
    assert call["speed"] == .9 and call["num_step"] == 16 and call["guidance_scale"] == 2.5
    assert call["instruct"] == "low pitch" and call["voice_clone_prompt"].ref_text == native.reference["transcript"]
    assert not ({"ref_audio", "ref_text", "fix_duration", "nfe_step", "seed"} & call.keys())
    generate(native, language_id="pl")
    assert len(native.model.prompt_calls) == 1
    assert Path(native.reference["path"]).read_bytes() == original


def test_prompt_survives_cold_model_reload_without_encoding_again(native):
    generate(native)
    replacement = Model()
    native.model = replacement
    generate(native)
    assert not replacement.prompt_calls
    assert replacement.calls[0]["voice_clone_prompt"].ref_audio_tokens.device.type == "cpu"


@pytest.mark.parametrize("newline", ["\n", "\r\n", "\r"])
def test_multiline_words_stay_separate_in_target_and_reference(native, newline):
    native.reference['transcript'] = f"To jest{newline}mój głos."
    original = dict(native.reference)
    estimates = []
    native.model.audio_tokenizer.config = SimpleNamespace(frame_rate=25)
    native.model._estimate_target_tokens = lambda text, ref, *_: estimates.append((text, ref)) or 25
    text = f"Pierwsza linia{newline}Druga linia. [laughter]"
    runtime.generate_audio(native.model, native.reference, text, 1, native.store, {})
    call = native.model.calls[0]
    assert call['text'] == 'Pierwsza linia Druga linia. [laughter]'
    assert call['voice_clone_prompt'].ref_text == 'To jest mój głos.'
    assert estimates == [(call['text'], call['voice_clone_prompt'].ref_text)]
    assert native.reference == original and newline in text
    native.model = Model()
    runtime.generate_audio(native.model, native.reference, text, 1, native.store, {})
    assert not native.model.prompt_calls  # The corrected derived prompt persists.
    assert native.model.calls[0]['voice_clone_prompt'].ref_text == 'To jest mój głos.'


def test_multiline_old_prompt_cache_cannot_reintroduce_fused_words(native, monkeypatch):
    native.reference['transcript'] = 'To jest\nmój głos.'
    # Simulate the previous runtime's identity/derived transcript.
    with monkeypatch.context() as previous:
        previous.setattr(runtime, '_speech_linebreaks', lambda text: text)
        generate(native)
    assert len(list((native.store.root/'voice-prompts/omnivoice').glob('*.pt'))) == 1
    native.model = Model()
    generate(native)
    assert len(native.model.prompt_calls) == 1
    assert native.model.calls[0]['voice_clone_prompt'].ref_text == 'To jest mój głos.'
    assert native.reference['transcript'] == 'To jest\nmój głos.'


@pytest.mark.parametrize("change", ["audio", "transcript", "preprocessing", "checkpoint"])
def test_prompt_cache_tracks_exact_reference_and_model_identity(native, change):
    generate(native)
    controls = {}
    if change == "audio":
        Path(native.reference["path"]).write_bytes(b"a different recording")
    elif change == "transcript":
        native.reference["transcript"] = "A corrected exact transcript."
    elif change == "preprocessing":
        controls["preprocess_prompt"] = False
    else:
        native.model._mymio_checkpoint_fingerprint = ("replacement-checkpoint",)
    generate(native, **controls)
    assert len(native.model.prompt_calls) == 2


def test_reference_performance_prepares_and_reuses_separate_prompts_on_the_worker(native):
    from mymio_heart.engine import generate_worker_passage, RECORDED_PERFORMANCE_GUIDANCE
    native.model._estimate_target_tokens = lambda *_: 10
    native.model.audio_tokenizer.config = SimpleNamespace(frame_rate=25)

    for enabled in (False, True, True, False):
        native.reference['preserve_performance'] = enabled
        generate_worker_passage(native.model, native.reference, 'Hej!', 1, native.store, {})

    assert [preprocess for _, _, preprocess in native.model.prompt_calls] == [True, False]
    assert [call.get('guidance_scale', 2.0) for call in native.model.calls] == [2.0, RECORDED_PERFORMANCE_GUIDANCE, RECORDED_PERFORMANCE_GUIDANCE, 2.0]
    assert native.model.calls[0]['voice_clone_prompt'] is native.model.calls[3]['voice_clone_prompt']
    assert native.model.calls[1]['voice_clone_prompt'] is native.model.calls[2]['voice_clone_prompt']
    assert native.model.calls[0]['voice_clone_prompt'] is not native.model.calls[1]['voice_clone_prompt']


def test_corrupt_managed_prompt_is_rebuilt_from_unchanged_original(native):
    generate(native)
    cached = next((native.store.root / "voice-prompts/omnivoice").glob("*.pt"))
    cached.write_bytes(b"invalid local derived cache")
    native.model = Model()
    generate(native)
    assert len(native.model.prompt_calls) == 1


def test_missing_transcript_never_invokes_native_asr(native):
    native.reference["transcript"] = ""
    with pytest.raises(ValueError, match="exact transcript"):
        generate(native)
    assert not native.model.prompt_calls and not native.model.calls


def test_fixed_seed_is_repeatable_without_global_rng_or_environment_changes(native, monkeypatch):
    monkeypatch.setenv("PYTHONHASHSEED", "1234")
    state, threads = torch.random.get_rng_state().clone(), torch.get_num_threads()
    first, _ = generate(native, seed=7)
    assert torch.equal(state, torch.random.get_rng_state()) and torch.get_num_threads() == threads
    second, _ = generate(native, seed=7)
    assert np.array_equal(first, second)
    import os
    assert os.environ["PYTHONHASHSEED"] == "1234"


def test_native_exception_restores_rng_and_thread_settings(native):
    state, threads = torch.random.get_rng_state().clone(), torch.get_num_threads()
    native.model.failure = RuntimeError("native failed")
    with pytest.raises(RuntimeError, match="native failed"):
        generate(native, seed=11)
    assert torch.equal(state, torch.random.get_rng_state()) and torch.get_num_threads() == threads


@pytest.mark.parametrize("mode,device,enabled", [
    ("auto", "cpu", True), ("compatible", "cpu", False),
    ("int8", "cpu", False), ("auto", "mps", False),
])
def test_layout_acceleration_follows_current_request_without_reloading(native, monkeypatch, mode, device, enabled):
    from contextlib import contextmanager
    calls = []
    @contextmanager
    def scope(model, *, pack_cfg, stats):
        calls.append((model, pack_cfg))
        stats["observed"] = True
        yield
    monkeypatch.setattr("mymio_heart.speech_acceleration.accelerate_cpu", scope)
    native.store.data['model_memory_settings'] = {'speech_cpu_mode': mode}
    native.model.device = torch.device(device)
    generate(native, num_step=32)
    assert calls == [(native.model, enabled)]
    assert native.model.calls[0]['num_step'] == 32
    assert native.model._mymio_cpu_acceleration_stats == {'requested': enabled, 'observed': True}


def test_native_failure_exits_layout_scope_and_keeps_diagnostics(native, monkeypatch):
    from contextlib import contextmanager
    exited = []
    @contextmanager
    def scope(model, *, pack_cfg, stats):
        try:
            stats['packed_calls'] = 1
            yield
        finally:
            exited.append(True)
    monkeypatch.setattr("mymio_heart.speech_acceleration.accelerate_cpu", scope)
    native.model.failure = RuntimeError('native failed')
    with pytest.raises(RuntimeError, match='native failed'):
        generate(native)
    assert exited == [True]
    assert native.model._mymio_cpu_acceleration_stats == {'requested': True, 'packed_calls': 1}


def test_cancellation_interrupts_between_native_passes_and_removes_hooks(native):
    cancelled = threading.Event()
    native.model.after_pass = cancelled.set
    with pytest.raises(runtime.GenerationCancelled):
        runtime.generate_audio(native.model, native.reference, "Do not publish this.", 1, native.store, {}, cancelled=cancelled)
    assert not native.model.llm._forward_pre_hooks
    assert not native.model.audio_tokenizer.decoder._forward_pre_hooks


@pytest.mark.parametrize("audio", [np.array([]), np.array([float("nan")]), np.zeros(3), np.ones((2,3))])
def test_invalid_native_audio_is_not_published(native, audio):
    native.model.returned = audio
    with pytest.raises(RuntimeError, match="audio"):
        generate(native)


def test_unknown_language_and_oversized_duration_fail_before_prompt_work(native):
    with pytest.raises(ValueError, match="language"):
        generate(native, language_id="xx")
    with pytest.raises(ValueError, match="five minutes"):
        generate(native, duration=301)
    assert not native.model.prompt_calls


@pytest.mark.parametrize(("duration", "direction"), [(3.2, "stretch"), (1.4, "rush"), (2.4, None)])
def test_fixed_duration_compared_to_native_cadence_without_changing_render(native, monkeypatch, duration, direction):
    events, speeds = [], []
    native.model.audio_tokenizer.config = SimpleNamespace(frame_rate=25)
    def estimate(text, transcript, tokens, speed):
        speeds.append(speed)
        return 58  # 2.32 seconds at the reference's ordinary pace
    native.model._estimate_target_tokens = estimate
    monkeypatch.setattr("mymio_heart.observability.observe", lambda store, **event: events.append(event))
    generate(native, duration=duration, seed=137)
    assert speeds == [1.0]
    assert native.model.calls[0]["duration"] == duration
    assert native.model.calls[0]["speed"] == .9
    if direction is None:
        assert not events
    else:
        assert [event["event"] for event in events] == ["fixed_duration_pacing"]
        assert direction in events[0]["message"]
        assert events[0]["details"] == {"target_seconds": duration, "estimated_seconds": 2.32}


def test_fixed_duration_still_renders_when_advisory_estimate_is_unavailable(native):
    native.model.audio_tokenizer.config = SimpleNamespace(frame_rate=25)
    def unavailable(*args):
        raise ValueError("Estimate unavailable for this reference.")
    native.model._estimate_target_tokens = unavailable
    generate(native, duration=3.2)
    assert native.model.calls[0]["duration"] == 3.2


def test_windows_safe_english_integer_fallback_preserves_native_tags_and_decimals(native, monkeypatch):
    monkeypatch.setattr(runtime, "normalization_capabilities", lambda: {"english":"integers", "available": True})
    monkeypatch.setitem(sys.modules, "num2words", SimpleNamespace(num2words=lambda n, lang: f"number{n}"))
    runtime.generate_audio(native.model, native.reference, "I have 12 [B EY1 S] and 3.5 [laughter].", 1,
        native.store, {"language_id":"en", "normalize_text":True})
    call = native.model.calls[0]
    assert call["text"] == "I have number12 [B EY1 S] and 3.5 [laughter]."
    assert call["normalize_text"] is False


@pytest.mark.parametrize("language", ["en", "pl", "de", "fr", "it", "sv", "es"])
def test_integer_normalization_keeps_numeric_formats_and_native_controls(language, monkeypatch):
    monkeypatch.setattr(runtime, "normalization_capabilities", lambda: {"english":"integers", "available":True})
    from num2words import num2words
    options = {"normalize_text": True}
    source = "12. 7, 3.5 3,5 12,000 2026-11-10 10/11/2026 12:30 AB12 AB-12 .5 +12 -12 $12 007 [B EY1 S] [laughter]"
    expected = f"{num2words(12, lang=language)}. {num2words(7, lang=language)}, 3.5 3,5 12,000 2026-11-10 10/11/2026 12:30 AB12 AB-12 .5 +12 -12 $12 007 [B EY1 S] [laughter]"
    assert runtime._normalization(source, language, options) == expected
    assert options == {"normalize_text": False}


def test_polish_number_expansion_is_estimated_before_native_generation(native):
    estimates = []
    native.model.audio_tokenizer.config = SimpleNamespace(frame_rate=25)
    def estimate(text, *args):
        estimates.append(text)
        return 25*301 if "dwanaście" in text else 25
    native.model._estimate_target_tokens = estimate
    with pytest.raises(ValueError, match="five-minute"):
        runtime.generate_audio(native.model, native.reference, "Mam 12.", 1, native.store,
            {"language_id":"pl", "normalize_text":True})
    assert estimates == ["Mam dwanaście."]
    assert not native.model.calls


def test_native_normalization_runs_once_before_duration_check(native, monkeypatch):
    calls = []
    native_text = ModuleType("omnivoice.utils.text")
    native_text.normalize_text = lambda text, language: calls.append((text, language)) or "twelve [laughter]"
    monkeypatch.setitem(sys.modules, "omnivoice.utils.text", native_text)
    monkeypatch.setattr(runtime, "normalization_capabilities", lambda: {"english":"native", "available":True})
    runtime.generate_audio(native.model, native.reference, "12 [laughter]", 1, native.store,
        {"language_id":"en", "normalize_text":True})
    assert calls == [("12 [laughter]", "en")]
    assert native.model.calls[0]["text"] == "twelve [laughter]"
    assert native.model.calls[0]["normalize_text"] is False


def test_polish_normalization_reports_missing_integer_tool_even_with_native_english(native, monkeypatch):
    monkeypatch.setattr(runtime, "normalization_capabilities", lambda: {"english":"native", "available":True})
    monkeypatch.setitem(sys.modules, "num2words", None)
    with pytest.raises(ValueError, match="not installed for this language"):
        generate(native, language_id="pl", normalize_text=True)
    assert not native.model.calls


@pytest.mark.parametrize("language,expected", [("ENGLISH", "en"), ("CHINESE", "zh")])
def test_native_normalization_accepts_case_insensitive_language_names(language, expected, monkeypatch):
    native_text = ModuleType("omnivoice.utils.text")
    calls = []
    native_text.normalize_text = lambda text, code: calls.append(code) or "normalized"
    monkeypatch.setitem(sys.modules, "omnivoice.utils.text", native_text)
    monkeypatch.setattr(runtime, "normalization_capabilities", lambda: {"english":"native", "available":True})
    options = {"normalize_text":True}
    assert runtime._normalization("12", language, options) == "normalized"
    assert calls == [expected] and options["normalize_text"] is False

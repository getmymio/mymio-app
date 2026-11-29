import sys
from types import ModuleType, SimpleNamespace

import pytest

from mymio_heart import engine, omnivoice_runtime
from mymio_heart.storage import Store
from omni_test_helpers import bundle


@pytest.fixture(autouse=True)
def clear_capability_cache():
    engine._runtime_capabilities.cache_clear()
    yield
    engine._runtime_capabilities.cache_clear()


def fake_runtime(monkeypatch, *, cuda=False, rocm=False, xpu=False, mps=False, peft=True):
    runtime = SimpleNamespace(
        version=SimpleNamespace(hip='7.2' if rocm else None),
        cuda=SimpleNamespace(is_available=lambda: cuda or rocm, empty_cache=lambda: None),
        xpu=SimpleNamespace(is_available=lambda: xpu, empty_cache=lambda: None),
        backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: mps)))
    monkeypatch.setitem(sys.modules, "torch", runtime)
    original = engine.importlib.util.find_spec
    monkeypatch.setattr(engine.importlib.util, "find_spec", lambda name: (object() if peft else None) if name == "peft" else original(name))
    monkeypatch.setattr(engine, "engine_available", lambda: True)


def test_cpu_selection_is_honored_on_gpu_hardware(monkeypatch):
    fake_runtime(monkeypatch, cuda=True, mps=True)
    monkeypatch.setenv("MYMIO_DEVICE", "cpu")
    capabilities = engine.runtime_capabilities()
    assert capabilities["engine_available"] and capabilities["cuda_available"] and capabilities["mps_available"]
    assert capabilities["device"] == "cpu" and not capabilities["training_available"]
    assert "create a voice from a recording" in capabilities["training_message"]


def test_explicit_mps_never_enables_cuda_training(monkeypatch):
    fake_runtime(monkeypatch, cuda=True, mps=True)
    monkeypatch.setenv("MYMIO_DEVICE", "mps")
    capabilities = engine.runtime_capabilities()
    assert capabilities["engine_available"] and capabilities["cuda_available"] and capabilities["mps_available"]
    assert capabilities["device"] == "mps" and not capabilities["training_available"]


@pytest.mark.parametrize("selected", ["cuda", "rocm", "xpu", "mps"])
def test_unavailable_selected_device_falls_back_to_cpu(monkeypatch, selected):
    fake_runtime(monkeypatch)
    monkeypatch.setenv("MYMIO_DEVICE", selected)
    capabilities = engine.runtime_capabilities()
    assert capabilities["engine_available"] is True
    assert capabilities["training_available"] is False
    assert capabilities["device"] == "cpu"
    assert "using CPU" in capabilities["message"]


def test_automatic_default_and_explicit_cpu_follow_environment(monkeypatch):
    fake_runtime(monkeypatch, cuda=True, mps=True)
    monkeypatch.delenv("MYMIO_DEVICE", raising=False)
    assert engine.runtime_capabilities()["device"] == "cuda"
    assert engine.runtime_capabilities()["training_available"] is True
    monkeypatch.setenv("MYMIO_DEVICE", "cpu")
    assert engine.runtime_capabilities()["device"] == "cpu"


def test_invalid_device_fails_with_actionable_message(monkeypatch):
    monkeypatch.setenv("MYMIO_DEVICE", "arbitrary")
    capabilities = engine.runtime_capabilities()
    assert capabilities["engine_available"] is False
    assert capabilities["device"] == "needs repair"
    assert "MYMIO_DEVICE" in capabilities["message"]


def test_selected_device_is_passed_to_omnivoice_loader(tmp_path, monkeypatch):
    fake_runtime(monkeypatch, mps=True)
    monkeypatch.setenv("MYMIO_DEVICE", "cpu")
    captured = {}
    def constructor(checkpoint, device, store):
        captured.update(device=device, checkpoint=checkpoint)
        return SimpleNamespace(device=device)
    monkeypatch.setattr(omnivoice_runtime, 'load_model', constructor)
    store = Store(tmp_path / 'data')
    store.data['processing_settings'] = {'requested_device':'cpu','policy_version':2}
    speech = engine.SpeechEngine(store)
    checkpoint = bundle(tmp_path / 'model')
    speech._load(checkpoint)
    assert captured['device'] == 'cpu' and captured['checkpoint'] == checkpoint
    assert speech.device == 'cpu'


def test_cached_model_is_reloaded_when_acceleration_falls_back_to_cpu(tmp_path, monkeypatch):
    fake_runtime(monkeypatch, cuda=True)
    selected = []
    def constructor(checkpoint, device, store):
        selected.append(device)
        return SimpleNamespace(device=device)
    monkeypatch.setattr(omnivoice_runtime,'load_model',constructor)
    speech = engine.SpeechEngine(Store(tmp_path / 'data'))
    checkpoint = bundle(tmp_path / 'model')
    speech._load(checkpoint)
    fake_runtime(monkeypatch)
    engine._runtime_capabilities.cache_clear()
    speech._load(checkpoint)
    assert selected == ['cuda','cpu'] and speech.device == 'cpu'


def test_cuda_without_peft_still_supports_inference_but_not_training(monkeypatch):
    fake_runtime(monkeypatch,cuda=True,peft=False)
    capabilities = engine.runtime_capabilities('cuda')
    assert capabilities['engine_available'] is True and capabilities['device'] == 'cuda'
    assert capabilities['training_available'] is False


@pytest.mark.parametrize("device", ["rocm", "xpu"])
def test_amd_and_intel_gpu_capabilities_are_distinct_and_do_not_enable_training(monkeypatch, device):
    fake_runtime(monkeypatch, **{device: True})
    capabilities = engine.runtime_capabilities("auto")
    assert capabilities["device"] == device and capabilities[f"{device}_available"]
    assert not capabilities["cuda_available"] and not capabilities["training_available"]
    assert engine.runtime_capabilities("cuda")["device"] == "cpu"


@pytest.mark.parametrize("device,native", [("rocm", "cuda"), ("xpu", "xpu")])
def test_new_accelerator_loads_the_correct_backend_without_reloading_warm_weights(tmp_path, monkeypatch, device, native):
    fake_runtime(monkeypatch, **{device: True})
    calls = []
    monkeypatch.setattr(omnivoice_runtime, "load_model", lambda checkpoint, device, store:
                        calls.append(device) or SimpleNamespace(device=native + ":0"))
    speech = engine.SpeechEngine(Store(tmp_path / "data"))
    checkpoint = bundle(tmp_path / "model")
    assert speech._load(checkpoint) is speech._load(checkpoint)
    assert calls == [device]
    assert speech.device == device + ":0"


@pytest.mark.parametrize("phase", ["load", "prompt", "generate"])
def test_torch_accelerator_failure_uses_cpu_with_accurate_receipt(tmp_path, monkeypatch, phase):
    from mymio_heart import vulkan_backend
    fake_runtime(monkeypatch, xpu=True)
    monkeypatch.setattr(vulkan_backend, "available_host_bytes", lambda: 8 * 1024**3)
    store = Store(tmp_path / "data")
    speech = engine.SpeechEngine(store)
    checkpoint = bundle(tmp_path / "model")
    reference = {"id": "ref", "language_id": "en", "transcript": "Hello there."}
    loads, renders = [], []

    def load(_, device, _store):
        loads.append(device)
        if device == "xpu" and phase == "load":
            raise RuntimeError("XPU driver could not load this device.")
        return SimpleNamespace(device=device)

    def generate(model, *_args, **_kwargs):
        renders.append(model.device)
        if model.device == "xpu" and phase == "generate":
            raise RuntimeError("XPU out of memory")
        return [0.1] * 2400, 24000

    monkeypatch.setattr(omnivoice_runtime, "load_model", load)
    monkeypatch.setattr(omnivoice_runtime, "generate_audio", generate)
    if phase == "prompt":
        def plan(model, *_args, **_kwargs):
            if model.device == "xpu":
                raise RuntimeError("XPU codec kernel is unavailable.")
            return {"spans": None}
        monkeypatch.setattr(engine, "bounded_plain_passage", plan)
    model = speech._request_model(checkpoint)
    speech._plan_passage(model, reference, "Hello", 1, None, cancelled=None)
    speech._infer_audio(model, reference, "Hello", 1)
    assert loads == ["xpu", "cpu"]
    assert renders[-1] == "cpu"
    assert speech._backend_result()["backend_used"] == "pytorch_cpu"
    assert "Intel XPU" in speech._backend_result()["backend_fallback_reason"]
    assert speech.pytorch_fallback("xpu")
    assert speech._request_model(checkpoint) is speech.model
    assert loads == ["xpu", "cpu"]

"""CPU settings remain scoped, truthful and independent of model imports."""
import builtins
from types import SimpleNamespace
import pytest
from mymio_heart.speech_cpu import _cpu_threads, idle_status, model_status
from mymio_heart.storage import Store


@pytest.fixture
def threads(monkeypatch):
    state, calls = [16], []
    def set_threads(value):
        calls.append(value)
        state[0] = value
    monkeypatch.setattr('mymio_heart.speech_cpu.os.cpu_count', lambda: 16)
    return SimpleNamespace(get_num_threads=lambda: state[0], set_num_threads=set_threads), state, calls


def test_explicit_thread_count_is_scoped_and_restored(threads):
    torch, state, calls = threads
    with _cpu_threads(torch, 4) as actual:
        assert actual == state[0] == 4
    assert state == [16] and calls == [4, 16]


def test_failure_restores_thread_count(threads):
    torch, state, calls = threads
    with pytest.raises(ValueError):
        with _cpu_threads(torch, 8):
            raise ValueError('native failed')
    assert state == [16] and calls == [8, 16]


def test_thread_count_clamped_to_hardware(threads):
    torch, state, calls = threads
    with _cpu_threads(torch, 64):
        assert state == [16]
    assert not calls


def test_zero_or_unsupported_control_keeps_original(threads):
    torch, state, calls = threads
    with _cpu_threads(torch, 0):
        assert state == [16]
    with _cpu_threads(SimpleNamespace(), 8) as actual:
        assert actual is None
    assert not calls


def test_restore_failure_is_reported(threads):
    torch, state, calls = threads
    def fail_restore(value):
        if value == 16:
            raise RuntimeError('setter unavailable')
        state[0] = value
    torch.set_num_threads = fail_restore
    with pytest.raises(RuntimeError, match='could not be restored'):
        with _cpu_threads(torch, 4):
            pass


def test_idle_status_never_imports_torch_or_promises_unverified_bf16(tmp_path, monkeypatch):
    store = Store(tmp_path)
    original = builtins.__import__
    def guard(name, *args, **kwargs):
        if name == 'torch' or name.startswith('omnivoice'):
            pytest.fail('Status imported a model')
        return original(name, *args, **kwargs)
    monkeypatch.setattr(builtins, '__import__', guard)
    result = idle_status(store)
    assert result['mode'] == 'fp32' and result['effective_threads'] is None
    assert result['hardware_supported'] is None and result['fallback'] is False


def test_loaded_native_status_and_gpu_status_are_reported(tmp_path):
    store = Store(tmp_path)
    native = SimpleNamespace(device='cpu', _mymio_cpu_sampler=lambda: {'mode': 'fp32', 'effective_threads': 8})
    assert model_status(native, store)['effective_threads'] == 8
    native.device = 'cuda:0'
    assert model_status(native, store)['mode'] == 'inactive'


def test_int8_idle_status_is_pending_without_loading_a_model(tmp_path):
    store = Store(tmp_path)
    store.data['model_memory_settings'] = {'speech_cpu_mode':'int8'}
    status = idle_status(store)
    assert status['requested_mode'] == 'int8' and status['mode'] == 'pending'
    assert status['hardware_supported'] is None


def test_int8_quantizes_only_owned_llm_linear_layers_not_codec_or_weight_files():
    import torch
    from mymio_heart.speech_cpu import quantize_llm
    model = SimpleNamespace(llm=torch.nn.Sequential(torch.nn.Linear(8,8)).eval(),
        audio_tokenizer=SimpleNamespace(decoder=torch.nn.Linear(8,8).eval()))
    codec = model.audio_tokenizer.decoder
    before = codec.weight.detach().clone()
    assert quantize_llm(model,torch) == 1
    assert isinstance(model.llm[0],torch.ao.nn.quantized.dynamic.Linear)
    assert model.audio_tokenizer.decoder is codec and torch.equal(codec.weight,before)
    assert model.llm(torch.ones(2,8)).shape == (2,8)


def test_no_supported_int8_backend_returns_a_recovery_action(monkeypatch):
    from mymio_heart.speech_cpu import quantize_llm
    fake = SimpleNamespace(backends=SimpleNamespace(quantized=SimpleNamespace(engine='none')))
    with pytest.raises(ValueError,match='Choose Full precision'):
        quantize_llm(SimpleNamespace(),fake)

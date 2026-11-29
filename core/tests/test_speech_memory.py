"""Speech model residency owns whole requests, including nested/stream work."""
from concurrent.futures import ThreadPoolExecutor
import builtins
import sys
import threading
import time
import weakref
from types import ModuleType, SimpleNamespace

import pytest

from mymio_heart import alignment, omnivoice_runtime, vulkan_backend, engine as engine_module
from mymio_heart.engine import EngineUnavailable, SpeechEngine
from mymio_heart.storage import Store
from omni_test_helpers import bridge, bundle


class Timer:
    def __init__(self, delay, callback):
        self.delay, self.callback, self.cancelled, self.daemon = delay, callback, False, False
    def start(self):
        pass
    def cancel(self):
        self.cancelled = True
    def fire(self):
        # A cancelled callback can already be queued when native work starts.
        self.callback()


@pytest.fixture
def speech(tmp_path, monkeypatch):
    bridge(monkeypatch)
    checkpoint_bundle = bundle(tmp_path / "native-model")
    engine = SpeechEngine(Store(tmp_path))
    now, timers, loads, calls, releases = [0.0], [], [], [], []
    hook = [None]
    engine._memory_clock = lambda: now[0]
    def timer(delay, callback):
        value = Timer(delay, callback)
        timers.append(value)
        return value
    monkeypatch.setattr(engine_module.threading, 'Timer', timer)
    monkeypatch.setattr(vulkan_backend, 'available_host_bytes', lambda: 8 * 1024**3)
    monkeypatch.setattr(engine, '_collect_native_memory', lambda device: releases.append(device))
    monkeypatch.setattr(engine_module, 'runtime_capabilities', lambda *_: {'engine_available': True, 'device': 'cpu'})
    monkeypatch.setattr(alignment, '_pipeline', None)
    monkeypatch.setattr(alignment, '_loaded_path', None)
    monkeypatch.setattr(alignment, 'align_words', lambda *args: {'words': [], 'word_timing': 'approximate'})
    monkeypatch.setattr(engine, 'validate', lambda checkpoint, reference: (
        {**checkpoint_bundle, 'id': checkpoint},
        {'path': reference + '.wav', 'transcript': 'Original words.'}))
    class Model:
        def __init__(self, **kwargs):
            assert engine.model is None
            loads.append(kwargs)
            self.device, self.sampling_rate = kwargs['device'], 24000
        def generate(self, **kwargs):
            calls.append(kwargs)
            assert engine.memory_status()['busy'] is True
            if hook[0]:
                hook[0](kwargs)
            return [0.25] * 240, 24000, None
    monkeypatch.setattr(omnivoice_runtime, 'load_model', lambda checkpoint, device, store: Model(device=device))
    fixture = SimpleNamespace(engine=engine, now=now, timers=timers, loads=loads, calls=calls, releases=releases, hook=hook)
    yield fixture
    engine.close()


def mode(speech, name, idle=1):
    return speech.engine.apply_memory_policy({'speech_mode': name, 'idle_minutes': idle})


def render(speech, text='Hello', checkpoint='checkpoint'):
    return speech.engine.synthesize(text, 'reference', checkpoint)


def test_hot_reuses_one_model_but_never_preloads(speech):
    assert mode(speech, 'hot')
    assert speech.engine.memory_status()['loaded'] is False and not speech.loads
    render(speech)
    render(speech)
    assert len(speech.loads) == 1 and len(speech.calls) == 2
    assert speech.engine.memory_status()['checkpoint_id'] == 'checkpoint'
    assert not speech.timers and not speech.releases
    assert speech.engine.release_model_memory()
    assert not speech.engine.memory_status()['loaded']
    render(speech)
    assert len(speech.loads) == 2


def test_hot_precision_switch_reloads_once_without_changing_saved_voice_or_threads(speech):
    assert mode(speech,'hot')
    render(speech)
    first=speech.engine.model
    speech.engine.store.data['model_memory_settings']={'speech_cpu_mode':'int8','speech_cpu_threads':4}
    render(speech)
    assert speech.engine.model is not first and len(speech.loads)==2
    render(speech)
    assert len(speech.loads)==2
    speech.engine.store.data['model_memory_settings']['speech_cpu_mode']='compatible'
    render(speech)
    assert len(speech.loads)==3
    assert speech.engine.store.data['model_memory_settings']['speech_cpu_threads']==4


def test_cold_releases_after_each_single_request_without_changing_native_defaults(speech):
    assert mode(speech, 'cold')
    render(speech)
    assert speech.engine.model is None and speech.engine.loaded_id is None
    assert speech.engine.memory_status()['busy'] is False
    render(speech)
    assert len(speech.loads) == 2 and speech.releases == ['cpu', 'cpu']
    assert all(set(call) == {'ref_audio', 'ref_text', 'text', 'speed'} for call in speech.calls)


def test_cold_timeline_retains_model_between_internal_sections(speech):
    assert mode(speech, 'cold')
    result = speech.engine.compile_timeline([{'id': 'one', 'text': 'Hello'}, {'id': 'two', 'text': 'Welcome'}],
                                            'reference', 'checkpoint', 1)
    assert result['duration'] == 0.02
    assert len(speech.loads) == 1 and len(speech.calls) == 2
    assert speech.releases == ['cpu'] and speech.engine.model is None


def test_cold_multitype_retains_model_until_all_spans_and_alignment_finish(speech, monkeypatch):
    assert mode(speech, 'cold')
    def align(*args):
        assert speech.engine.model is not None and speech.engine.memory_status()['busy']
        return {'words': [], 'word_timing': 'approximate'}
    monkeypatch.setattr(alignment, 'align_words', align)
    result = speech.engine.synthesize_segments([
        {'text': 'Hello. ', 'reference_id': 'reference'}, {'text': 'Welcome.', 'reference_id': 'other'}], 'checkpoint')
    assert result['duration'] == 0.02 and len(speech.loads) == 1
    assert speech.releases == ['cpu'] and speech.engine.model is None


def test_auto_timer_checks_actual_idle_duration_and_then_evicts(speech):
    assert mode(speech, 'auto')
    render(speech)
    assert speech.timers[-1].delay == 30
    speech.now[0] = 59
    speech.timers[-1].fire()
    assert speech.engine.model is not None and speech.timers[-1].delay == 1
    speech.now[0] = 60
    speech.timers[-1].fire()
    assert speech.engine.model is None and speech.releases == ['cpu']


def test_auto_releases_idle_speech_early_under_memory_pressure(speech, monkeypatch):
    available = [8 * 1024**3]
    monkeypatch.setattr(vulkan_backend, 'available_host_bytes', lambda: available[0])
    assert mode(speech, 'auto', idle=5)
    render(speech)
    speech.now[0] = 30
    speech.timers[-1].fire()
    assert speech.engine.model is not None
    available[0] = 800 * 1024**2
    speech.now[0] = 60
    speech.timers[-1].fire()
    assert speech.engine.model is None and speech.releases == ['cpu']
    assert speech.engine.memory_status()['mode'] == 'auto'


def test_auto_pressure_does_not_evict_active_generation(speech, monkeypatch):
    monkeypatch.setattr(vulkan_backend, 'available_host_bytes', lambda: 800 * 1024**2)
    assert mode(speech, 'auto', idle=5)
    render(speech)
    previous_timer = speech.timers[-1]
    speech.now[0] = 30
    def during_generation(_):
        previous_timer.fire()
        assert speech.engine.model is not None and not speech.releases
    speech.hook[0] = during_generation
    render(speech)
    assert speech.engine.model is not None and len(speech.loads) == 1
    assert mode(speech, 'hot')
    speech.now[0] = 90
    speech.timers[-1].fire()
    assert speech.engine.model is not None and not speech.releases


def test_stale_idle_callback_cannot_unload_a_newly_used_model(speech):
    assert mode(speech, 'auto')
    render(speech)
    old = speech.timers[-1]
    speech.now[0] = 30
    render(speech)
    current = speech.timers[-1]
    speech.now[0] = 61
    old.fire()
    assert speech.engine.model is not None and not current.cancelled
    speech.now[0] = 90
    current.fire()
    assert speech.engine.model is None


def test_shorter_auto_policy_uses_existing_idle_time_and_hot_cancels_eviction(speech):
    assert mode(speech, 'auto', idle=5)
    render(speech)
    first = speech.timers[-1]
    assert mode(speech, 'hot')
    speech.now[0] = 301
    first.fire()
    assert speech.engine.model is not None
    assert mode(speech, 'auto', idle=1)
    assert speech.engine.model is None


def test_busy_update_and_manual_release_never_change_policy_or_active_model(speech):
    assert mode(speech, 'hot')
    entered, finish = threading.Event(), threading.Event()
    def block(_):
        entered.set()
        assert finish.wait(3)
    speech.hook[0] = block
    with ThreadPoolExecutor(max_workers=1) as executor:
        work = executor.submit(render, speech)
        assert entered.wait(3)
        before = speech.engine.model
        try:
            assert not mode(speech, 'cold')
            assert not speech.engine.release_model_memory()
            assert speech.engine.memory_status()['mode'] == 'hot'
            assert speech.engine.model is before
        finally:
            finish.set()
        work.result(3)
    assert speech.engine.model is before and not speech.releases


def test_cold_failure_releases_model_and_clears_busy_ownership(speech):
    assert mode(speech, 'cold')
    def fail(_):
        raise RuntimeError('Native fixture error')
    speech.hook[0] = fail
    with pytest.raises(RuntimeError, match='fixture'):
        render(speech)
    assert speech.engine.model is None and speech.engine.memory_status()['busy'] is False
    assert speech.releases == ['cpu']


def test_cold_error_tracebacks_do_not_retain_native_model_during_cache_collection(speech, monkeypatch):
    assert mode(speech, 'cold')
    references, observed = [], []
    def fail(_):
        references.append(weakref.ref(speech.engine.model))
        try:
            raise ValueError('Underlying native error')
        except ValueError as cause:
            raise RuntimeError('Native failed') from cause
    def collect(device):
        observed.append(references[0]() is None)
    speech.hook[0] = fail
    monkeypatch.setattr(speech.engine, '_collect_native_memory', collect)
    with pytest.raises(RuntimeError, match='Native failed') as caught:
        render(speech)
    # Retaining the exception/cause still retains useful messages and lines,
    # but no completed native frame may keep the large model alive.
    assert str(caught.value.__cause__) == 'Underlying native error'
    assert caught.value.__traceback__ is not None
    assert references[0]() is None and observed == [True]


def test_cold_failed_constructor_clears_initialized_allocator_after_partial_model_dies(speech, monkeypatch):
    assert mode(speech, 'cold')
    references, collected = [], []
    class BrokenModel:
        def __init__(self, **kwargs):
            references.append(weakref.ref(self))
            self.native_tensor_fixture = bytearray(10)
            raise RuntimeError('Constructor failed')
    monkeypatch.setattr(omnivoice_runtime, 'load_model', lambda checkpoint, device, store: BrokenModel(device=device))
    monkeypatch.setattr(engine_module, 'runtime_capabilities', lambda *_: {'engine_available': True, 'device': 'cuda'})
    monkeypatch.setitem(sys.modules, 'torch', SimpleNamespace(cuda=SimpleNamespace(
        is_initialized=lambda: True, empty_cache=lambda: collected.append(references[0]() is None))))
    with pytest.raises(RuntimeError, match='Constructor failed') as caught:
        render(speech)
    assert str(caught.value) == 'Constructor failed'
    assert references[0]() is None and collected == [True]
    assert speech.engine.model is None and speech.engine.loaded_id is None


def test_closing_a_cold_stream_releases_native_cache_and_partial_audio(speech):
    assert mode(speech, 'cold')
    stream = speech.engine.stream_synthesize('Hello.', 'reference', 'checkpoint')
    assert next(stream)['type'] == 'audio_start'
    assert isinstance(next(stream), bytes)
    assert speech.engine.model is not None and speech.engine.memory_status()['busy']
    stream.close()
    assert speech.engine.model is None and speech.releases == ['cpu']
    assert not list((speech.engine.store.root / 'audio').iterdir())


def test_manual_release_clears_native_and_alignment_without_loading_reference_asr(speech, monkeypatch):
    assert mode(speech, 'hot')
    render(speech)
    monkeypatch.setattr(alignment, '_pipeline', object())
    monkeypatch.setattr(alignment, '_loaded_path', str(alignment.model_folder(speech.engine.store)))
    state = speech.engine.memory_status()
    assert state['loaded'] and state['alignment_loaded'] and not state['reference_asr_loaded']
    assert speech.engine.release_model_memory()
    assert speech.engine.model is None and alignment._pipeline is None


def test_alignment_only_cache_is_evicted_in_cold_mode(speech, monkeypatch):
    monkeypatch.setattr(alignment, '_pipeline', object())
    monkeypatch.setattr(alignment, '_loaded_path', str(alignment.model_folder(speech.engine.store)))
    assert mode(speech, 'cold')
    assert alignment._pipeline is None and speech.engine.model is None and not speech.loads


def test_busy_alignment_does_not_drop_speech_or_cancel_existing_manual_release_timer(speech):
    assert mode(speech, 'auto')
    render(speech)
    timer = speech.timers[-1]
    alignment._lock.acquire()
    try:
        assert not speech.engine.release_model_memory()
        assert speech.engine.model is not None and not timer.cancelled
    finally:
        alignment._lock.release()


def test_close_waits_for_owned_work_then_rejects_new_requests(speech):
    assert mode(speech, 'hot')
    entered, finish = threading.Event(), threading.Event()
    def block(_):
        entered.set()
        assert finish.wait(3)
    speech.hook[0] = block
    with ThreadPoolExecutor(max_workers=2) as executor:
        work = executor.submit(render, speech)
        assert entered.wait(3)
        closing = executor.submit(speech.engine.close)
        deadline = time.monotonic() + 2
        while not speech.engine.memory_status()['closing'] and time.monotonic() < deadline:
            time.sleep(0.005)
        try:
            assert speech.engine.memory_status()['closing'] and not closing.done()
        finally:
            finish.set()
        work.result(3)
        closing.result(3)
    assert speech.engine.model is None
    with pytest.raises(EngineUnavailable, match='shutting down'):
        render(speech)


def test_status_and_empty_policy_changes_never_import_or_load_native_runtimes(speech, monkeypatch):
    original = builtins.__import__
    def guarded(name, *args, **kwargs):
        if name == 'torch' or name.startswith('omnivoice'):
            pytest.fail('Status or an empty policy change imported native runtime code')
        return original(name, *args, **kwargs)
    monkeypatch.setattr(builtins, '__import__', guarded)
    assert mode(speech, 'hot')
    assert speech.engine.memory_status()['loaded'] is False
    assert speech.engine.release_model_memory()
    assert mode(speech, 'auto')
    assert not speech.loads


def test_checkpoint_replacement_releases_previous_cache_before_constructing_new_model(speech):
    assert mode(speech, 'hot')
    render(speech, checkpoint='one')
    render(speech, checkpoint='two')
    assert len(speech.loads) == 2 and speech.releases == ['cpu']
    assert speech.engine.memory_status()['checkpoint_id'] == 'two'


@pytest.mark.parametrize('device', ['cuda:0', 'mps'])
def test_loaded_accelerator_cache_is_released_without_importing_torch(speech, monkeypatch, device):
    released = []
    fake_torch = SimpleNamespace(cuda=SimpleNamespace(empty_cache=lambda: released.append('cuda')),
                                 mps=SimpleNamespace(empty_cache=lambda: released.append('mps')))
    monkeypatch.setitem(sys.modules, 'torch', fake_torch)
    monkeypatch.setattr(speech.engine, '_collect_native_memory', SpeechEngine._collect_native_memory)
    speech.engine.model, speech.engine.loaded_id, speech.engine.device = object(), 'checkpoint', device
    assert speech.engine.release_model_memory()
    assert released == [device.split(':')[0]]

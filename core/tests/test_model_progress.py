"""Real native-call counters, honest phase boundaries and text-free diagnostics."""
import asyncio
from copy import deepcopy
import io
import json
import queue
import sys
from types import SimpleNamespace
import threading

import pytest

torch = pytest.importorskip('torch')
np = pytest.importorskip('numpy')

from mymio_heart import chat, chat_runtime, chat_worker, engine as engine_module, omnivoice_runtime as runtime
from mymio_heart.engine import SpeechCancelled, SpeechEngine
from mymio_heart.observability import Observer, current_operation_id, operation
from mymio_heart.storage import Store
from omni_test_helpers import bridge
from test_omnivoice_runtime import Model, native
from test_chat_runtime import available_chat_model, fake_library, worker_payload


def attach(store, monkeypatch):
    store.data['observability_settings'] = {'show_live_logs': False, 'record_history': False}
    observer = store._observability = Observer(store)
    snapshots, update = [], observer.update
    def capture(*args, **kwargs):
        result = update(*args, **kwargs)
        if result is not None:
            snapshots.append(deepcopy(result))
        return result
    monkeypatch.setattr(observer, 'update', capture)
    return observer, snapshots


class NativePassModel(torch.nn.Module, Model):
    def __init__(self):
        torch.nn.Module.__init__(self)
        Model.__init__(self)
        self.tasks = 2

    def forward(self, input_ids):
        return self.llm(input_ids.to(torch.float32))

    def generate(self, **kwargs):
        for task in range(self.tasks):
            ids = torch.full((2, 8, 5), task + 1, dtype=torch.int64)
            original = ids.clone()
            for _ in range(kwargs.get('num_step', 32)):
                self(input_ids=ids)
                assert torch.equal(ids, original)
                if self.after_pass:
                    self.after_pass()
                if self.failure:
                    raise self.failure
        audio = self.audio_tokenizer.decoder(torch.rand(16) - .5)
        return [audio.numpy()]


def test_native_pass_progress_resets_per_task_and_waits_for_decode_and_publication(native, monkeypatch):
    native.model = NativePassModel()
    baseline, _ = runtime.generate_audio(native.model, native.reference, 'Tekst prywatny.', 1, native.store,
        {'num_step': 4, 'seed': 41})
    observer, snapshots = attach(native.store, monkeypatch)
    with operation(native.store, 'speech', 'Test speech') as identifier:
        observer.update(identifier, stage='Waiting for speech engine', status='queued', progress=None)
        with runtime._passage_progress(2, 3):
            actual, _ = runtime.generate_audio(native.model, native.reference, 'Tekst prywatny.', 1, native.store,
                {'num_step': 4, 'seed': 41})
        current = observer.operations()[0]
        assert current['id'] == identifier and current['status'] == 'running'
        assert current['stage'] == 'Checking generated audio'
        assert current['progress'] is None and current['eta_seconds'] is None
    assert np.array_equal(actual, baseline)
    counted = [item for item in snapshots if item['stage'] == 'Generating speech']
    assert [(item['details']['task_index'], item['details']['completed_steps']) for item in counted] == [
        (task, step) for task in (1, 2) for step in range(5)]
    assert [item['progress'] for item in counted] == [0, 25, 50, 75, 100] * 2
    assert all(item['status'] == 'running' and item['details']['scope'] == 'stage' for item in counted)
    assert all(item['details']['chunk_index'] == item['details']['task_index'] for item in counted)
    assert all('chunk_total' not in item['details'] for item in counted)
    assert all((item['details']['passage_index'], item['details']['passage_total']) == (2, 3) for item in counted)
    assert all(item['remaining_percent'] == 100 - item['progress'] for item in counted)
    estimated = [item for item in counted if item['details']['completed_steps']]
    assert all(item['details']['eta_estimated'] and item['eta_seconds'] >= 0 for item in estimated)
    for phase in ('Decoding speech audio', 'Finishing decoded audio', 'Checking generated audio'):
        assert any(item['stage'] == phase and item['progress'] is None and item['eta_seconds'] is None for item in snapshots)
    assert observer.operations()[0]['status'] == 'complete'
    assert len(observer.operations()) == 1
    assert not native.model._forward_pre_hooks
    assert not native.model.llm._forward_pre_hooks and not native.model.llm._forward_hooks
    assert not native.model.audio_tokenizer.decoder._forward_pre_hooks
    assert not native.model.audio_tokenizer.decoder._forward_hooks
    summary, = [event for event in observer.events()['events'] if event['event'] == 'speech_chunks_generated']
    assert summary['details']['chunks'] == 2 and summary['details']['sampling_steps'] == 8
    assert summary['details']['sampling_seconds'] >= 0
    assert 'Tekst prywatny' not in json.dumps(observer.events(), ensure_ascii=False)


def test_pinned_native_chunk_plan_uses_actual_preprocessed_target_and_restores_method(monkeypatch):
    state = {}
    calls = []
    upstream = SimpleNamespace(batch_size=1, texts=['Speech'], target_lens=[30])
    config = SimpleNamespace(audio_chunk_duration=2)
    def chunk_text(**options):
        calls.append(options)
        return ['first', 'second', 'third']
    class Model:
        audio_tokenizer = SimpleNamespace(config=SimpleNamespace(frame_rate=25))
        def _generate_chunked(self, task, gen_config):
            assert state['chunk_total'] == 3
            assert task is upstream and gen_config is config
            return 'the native output'
    monkeypatch.setattr(Model._generate_chunked, '__module__', 'omnivoice.models.omnivoice')
    monkeypatch.setattr(runtime, '_pinned_chunk_planner', lambda: True)
    monkeypatch.setitem(sys.modules, 'omnivoice.utils.text', SimpleNamespace(chunk_text_punctuation=chunk_text))
    model = Model()
    original = model._generate_chunked
    with runtime._observe_chunk_plan(model, state):
        assert state['chunk_total'] == 1
        assert model._generate_chunked(upstream, config) == 'the native output'
    assert model._generate_chunked == original
    assert '_generate_chunked' not in vars(model)
    assert calls == [{'text': 'Speech', 'chunk_len': 10, 'min_chunk_len': 3}]


def test_unattached_observer_context_installs_no_native_progress_hooks(tmp_path):
    store = Store(tmp_path)
    model = SimpleNamespace(register_forward_pre_hook=lambda *a, **kw: pytest.fail('No-op observation must not install native hooks.'))
    with operation(store, 'speech', 'No attached observer'):
        assert current_operation_id() is not None
        with runtime._native_progress(model, store, 32):
            pass


@pytest.mark.parametrize('cancel', [False, True])
def test_native_hook_cleanup_on_failure_or_cancel_preserves_native_error(native, monkeypatch, cancel):
    native.model = NativePassModel()
    observer, snapshots = attach(native.store, monkeypatch)
    cancelled = threading.Event()
    if cancel:
        native.model.after_pass = cancelled.set
        error = runtime.GenerationCancelled
    else:
        native.model.failure = ValueError('PRIVATE native error remains visible to its caller')
        error = ValueError
    with pytest.raises(error):
        with operation(native.store, 'speech', 'Test speech'):
            runtime.generate_audio(native.model, native.reference, 'PRIVATE speech.', 1, native.store,
                {'num_step': 4}, cancelled=cancelled)
    assert observer.operations()[0]['status'] == ('cancelled' if cancel else 'failed')
    assert not native.model._forward_pre_hooks
    assert not native.model.llm._forward_pre_hooks and not native.model.llm._forward_hooks
    assert not native.model.audio_tokenizer.decoder._forward_pre_hooks
    assert not native.model.audio_tokenizer.decoder._forward_hooks
    assert 'PRIVATE' not in json.dumps(observer.events(), ensure_ascii=False)


@pytest.mark.parametrize('kind', ['plain', 'segments', 'stream', 'timeline'])
def test_direct_engine_variants_reuse_parent_and_finish_after_files_exist(tmp_path, monkeypatch, kind):
    store = Store(tmp_path)
    observer, _ = attach(store, monkeypatch)
    bridge(monkeypatch)
    engine = SpeechEngine(store)
    monkeypatch.setattr(engine, 'validate', lambda *a: ({'id': 'model'}, {'path': 'ref.wav', 'transcript': 'Exact transcript.'}))
    model = SimpleNamespace(sampling_rate=24000, generate=lambda **kw: ([.25] * 20, 24000))
    monkeypatch.setattr(engine, '_load', lambda *a: model)
    monkeypatch.setattr(engine_module, 'speech_word_timing', lambda *a, **kw: {'words': [], 'word_timing': 'approximate'})
    try:
        with operation(store, 'speech', 'Outer operation') as identifier:
            if kind == 'plain':
                result = engine.synthesize('First.', 'ref', 'model')
            elif kind == 'segments':
                result = engine.synthesize_segments([{'text': 'First. ', 'reference_id': 'ref'}, {'text': 'Second.', 'reference_id': 'ref'}], 'model')
            elif kind == 'stream':
                result = list(engine.stream_synthesize('First. Second.', 'ref', 'model'))[-1]
            else:
                result = engine.compile_timeline([{'id': 'one', 'text': 'First.'}, {'id': 'two', 'text': 'Second.'}], 'ref', 'model', 1)
            assert store.file('audio', result['id'], 'wav').is_file()
            assert not list((store.root / 'audio').glob('*.part'))
            assert len(observer.operations()) == 1
            assert observer.operations()[0]['id'] == identifier
            assert observer.operations()[0]['status'] == 'running'
        assert observer.operations()[0]['status'] == 'complete'
        if kind in ('plain', 'segments'):
            summary, = [event for event in observer.events()['events'] if event['event'] == 'speech_render_timing']
            assert summary['details']['total_seconds'] >= summary['details']['inference_seconds']
            assert summary['details']['audio_seconds'] == result['duration']
    finally:
        engine.close()


def test_direct_cancelled_engine_operation_is_cancelled_without_audio(tmp_path, monkeypatch):
    store = Store(tmp_path)
    observer, _ = attach(store, monkeypatch)
    engine = SpeechEngine(store)
    cancelled = threading.Event()
    cancelled.set()
    with pytest.raises(SpeechCancelled):
        engine.synthesize('Stop.', 'ref', 'model', cancelled=cancelled)
    assert observer.operations()[0]['status'] == 'cancelled'
    assert not list((store.root / 'audio').iterdir())
    engine.close()


@pytest.fixture
def protocol(tmp_path, monkeypatch):
    store = Store(tmp_path)
    observer, snapshots = attach(store, monkeypatch)
    weights = tmp_path / 'fixture.gguf'
    weights.write_bytes(b'GGUF fixture, never loaded')
    worker = chat_runtime.LocalChatRuntime(tmp_path)
    worker.memory_mode = 'hot'
    def start(signature, identifier, deadline):
        worker.process = SimpleNamespace(pid=123, poll=lambda: None)
        worker.responses = queue.Queue(maxsize=4)
        worker.signature, worker.model_id = signature, identifier
    def stop():
        worker.process = worker.responses = worker.signature = worker.model_id = None
    monkeypatch.setattr(worker, '_start', start)
    monkeypatch.setattr(worker, '_stop_worker', stop)
    payload = {'model_path': str(weights), 'device': 'cpu', 'chat_format': 'chatml', 'context_length': 4096,
               'messages': [{'role': 'user', 'content': 'PRIVATE prompt.'}], 'mode': 'reply', 'max_tokens': 32, 'temperature': .2}
    return store, observer, snapshots, worker, payload


def writer_for(monkeypatch, worker, phases, *, wrong_id=False, extra=None):
    def write(process, responses, packet):
        payload = json.loads(packet)
        assert payload['progress_events'] is True
        for phase in phases:
            responses.put({'type': 'progress', 'id': 'stale' if wrong_id else payload['id'], 'stage': phase, **(extra or {})})
        responses.put({'id': payload['id'], 'ok': True, 'text': 'PRIVATE answer.', 'device': 'cpu'})
    monkeypatch.setattr(worker, '_write_input', write)


def test_worker_phase_packets_are_indeterminate_and_do_not_replace_final_result(protocol, monkeypatch):
    store, observer, snapshots, worker, payload = protocol
    writer_for(monkeypatch, worker, ['loading', 'generating'])
    with operation(store, 'llm', 'Test AI'):
        result = worker.run({'id': 'fixture'}, payload, 2)
    assert result['text'] == 'PRIVATE answer.'
    phases = [row for row in snapshots if row['stage'] in ('Loading local AI model', 'Generating local AI response')]
    assert [row['stage'] for row in phases] == ['Loading local AI model', 'Generating local AI response']
    assert all(row['progress'] is None and row['eta_seconds'] is None for row in phases)
    assert 'PRIVATE' not in json.dumps(observer.events(), ensure_ascii=False)


@pytest.mark.parametrize(('phases', 'wrong_id', 'extra'), [
    (['loading', 'loading'], False, None), (['generating', 'loading'], False, None),
    (['unknown'], False, None), ([['loading']], False, None),
    (['loading'], True, None), (['loading'], False, {'progress': float('nan')}),
])
def test_bad_worker_progress_is_rejected_and_worker_ownership_is_released(protocol, monkeypatch, phases, wrong_id, extra):
    store, _, _, worker, payload = protocol
    writer_for(monkeypatch, worker, phases, wrong_id=wrong_id, extra=extra)
    with pytest.raises(chat_runtime.WorkerProtocolError):
        with operation(store, 'llm', 'Test AI'):
            worker.run({'id': 'fixture'}, payload, 2)
    assert worker.process is None and not worker.operation.locked()


def test_native_worker_callbacks_preserve_sampling_and_one_shot_output(monkeypatch):
    first, observed = chat_worker.Worker(), chat_worker.Worker()
    first.library, first_models, _, _ = fake_library()
    observed.library, observed_models, _, _ = fake_library()
    expected = first.run(worker_payload())
    phases = []
    actual = observed.run(worker_payload(), progress=phases.append)
    assert actual['text'] == expected['text']
    assert observed_models[0].calls == first_models[0].calls
    assert phases == ['loading', 'generating']
    phases.clear()
    observed.run(worker_payload(), progress=phases.append)
    assert phases == ['generating']
    monkeypatch.setattr(chat_worker, '_worker', observed)
    output = io.StringIO()
    monkeypatch.setattr(chat_worker.sys, 'stdout', output)
    final = chat_worker.response(worker_payload(id='request', progress_events=True))
    packets = [json.loads(line) for line in output.getvalue().splitlines()]
    assert packets == [{'type': 'progress', 'id': 'request', 'stage': 'generating'}]
    assert final['ok'] and final['id'] == 'request'
    output.seek(0); output.truncate(0)
    chat_worker.response(worker_payload())
    assert output.getvalue() == ''  # Default one-shot caller still has one final response only.
    first.close(); observed.close()


def test_chat_observation_inherits_thread_context_and_logs_only_usage_and_timings(tmp_path, monkeypatch):
    store = Store(tmp_path)
    observer, snapshots = attach(store, monkeypatch)
    available_chat_model(monkeypatch, chat.MODELS[0]['id'])
    calls = []
    def infer(*a, **kwargs):
        calls.append(current_operation_id())
        return {'text': 'PRIVATE generated answer', 'usage': {'prompt_tokens': 7, 'completion_tokens': 3, 'total_tokens': 10},
                'timings': {'load_seconds': .1, 'generation_seconds': .2, 'worker_start_seconds': .15},
                'worker_transition': 'model_switch', 'reused_model': False}
    monkeypatch.setattr(chat, '_run_local', infer)
    async def request():
        with operation(store, 'reply', 'Parent reply') as identifier:
            result = await chat._infer(store, [{'role': 'user', 'content': 'PRIVATE user prompt'}], 'reply', 64, .2, 3)
            assert calls == [identifier] and result['text'] == 'PRIVATE generated answer'
            assert observer.operations()[0]['status'] == 'running'
    asyncio.run(request())
    assert len(observer.operations()) == 1 and observer.operations()[0]['status'] == 'complete'
    completed = [event for event in observer.events()['events'] if event['event'] == 'llm_completed'][0]
    assert completed['details']['completion_tokens'] == 3
    assert completed['details']['model_id'] == chat.MODELS[0]['id']
    assert completed['details']['generation_seconds'] == .2
    assert completed['details']['worker_transition'] == 'model_switch'
    assert completed['details']['worker_start_seconds'] == .15
    assert completed['details']['queue_priority'] == 'live_reply'
    assert completed['details']['queue_wait_seconds'] >= 0
    assert 'PRIVATE' not in json.dumps(observer.events(), ensure_ascii=False)
    assert all(row['progress'] is None for row in snapshots)


def test_chat_failure_observation_keeps_a_fixed_reason_and_omits_native_error_text(tmp_path, monkeypatch):
    store = Store(tmp_path)
    observer, _ = attach(store, monkeypatch)
    available_chat_model(monkeypatch, chat.MODELS[0]['id'])

    def fail(*args, **kwargs):
        raise chat_runtime.WorkerTimeout('PRIVATE native details')

    monkeypatch.setattr(chat, '_run_local', fail)
    with pytest.raises(chat_runtime.WorkerTimeout):
        asyncio.run(chat._infer(store, [{'role': 'user', 'content': 'PRIVATE prompt'}], 'classify', 64, .1, 3))
    events = observer.events()
    failed = next(event for event in events['events'] if event['event'] == 'llm_failed')
    assert failed['details']['reason_code'] == 'worker_timeout'
    assert 'PRIVATE' not in json.dumps(events)


def test_chat_job_activity_is_recorded_after_store_lock_and_through_runtime_owner(tmp_path):
    store = Store(tmp_path)
    recorded = []
    def record(job):
        acquired = []
        def probe():
            success = store.lock.acquire(blocking=False)
            acquired.append(success)
            if success:
                store.lock.release()
        thread = threading.Thread(target=probe)
        thread.start(); thread.join(1)
        assert acquired == [True]
        recorded.append(deepcopy(job))
    store._activity = SimpleNamespace(record_job=record)
    view = SimpleNamespace(runtime_owner=store, lock=store.lock, data=store.data, add=store.add, save=store.save)
    job = chat._job(view, 'chat:model:fixture', 'Downloading local AI model.')
    chat._update_job(view, job, status='running', progress=25)
    chat._update_job(view, job, status='complete', progress=100)
    assert [row['status'] for row in recorded] == ['queued', 'running', 'complete']
    assert [row['progress'] for row in recorded] == [None, 25, 100]

"""Real owned process protocol tests; the fixture performs no neural work."""
import base64
import io
import json
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace
import wave

import numpy as np
import pytest

from mymio_heart import openvino_backend as native
from mymio_heart.engine import SpeechEngine, SpeechCancelled
from mymio_heart.storage import Store


def test_worker_progress_bridge_accepts_the_actual_runtime_store_stage_contract():
    from mymio_heart.openvino_inference_worker import _progress_bridge
    events = []
    report = _progress_bridge(lambda stage, **options: events.append((stage, options)))
    report(object(), 'Preparing speech text', details={'backend': 'openvino'})
    assert events == [('Preparing speech text', {'details': {'backend': 'openvino'}})]


def wav():
    target = io.BytesIO()
    with wave.open(target, 'wb') as stream:
        stream.setnchannels(1)
        stream.setsampwidth(2)
        stream.setframerate(24000)
        stream.writeframes(b'\1\0'*2400)
    return target.getvalue()


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(native, '_platform_supported', lambda: True)
    monkeypatch.setattr(native, 'available_host_bytes', lambda: 12*1024**3)
    from mymio_heart import vulkan_backend
    monkeypatch.setattr(vulkan_backend, 'available_host_bytes', lambda: 12*1024**3)
    return Store(tmp_path/'data')


@pytest.fixture
def variant(monkeypatch):
    value = {'variant_id': 'fixture-verified-ir', 'ir_path': 'fixture.xml', 'tools_python': sys.executable,
        'source_commit': native.COMMIT, 'ir_sha256': 'xml-pin', 'bin_sha256': 'bin-pin',
        'checkpoint_identity': ['weights-pin'], 'runtime_versions': {'openvino': 'pinned'}}
    monkeypatch.setattr(native, '_resolve', lambda *a: dict(value))
    return value


def test_default_selection_and_status_never_spawn_or_install(store, monkeypatch):
    monkeypatch.setattr(native, '_resolve', lambda *a: pytest.fail('Status must not hash/load a full variant.'))
    monkeypatch.setattr(native.subprocess, 'Popen', lambda *a, **k: pytest.fail('Status must not spawn.'))
    assert native.requested(store) == 'pytorch'
    info = native.status(store)
    assert not info['available'] and not info['worker']['running']
    assert info['default_changed'] is False and info['fallback'] == 'pytorch_cpu'


def test_cache_identity_is_stable_but_invalidates_changed_ir_and_threads(store, variant):
    first = native.cache_identity(store, {'id': 'base'})
    assert first['backend'] == 'openvino'
    assert native.cache_identity(store, {'id': 'base'}) == first
    variant['bin_sha256'] = 'new-bin-pin'
    assert native.cache_identity(store, {'id': 'base'}) != first
    variant['bin_sha256'] = 'bin-pin'
    store.data['model_memory_settings'] = {'speech_cpu_threads': 2}
    assert native.cache_identity(store, {'id': 'base'}) != first


def test_missing_variant_and_lora_select_cpu_with_a_visible_reason(store, variant, monkeypatch):
    assert 'LoRA' in native.cache_identity(store, {'adapter_path': 'adapter'})['reason']
    monkeypatch.setattr(native, '_resolve', lambda *a: None)
    info = native.cache_identity(store, {'id': 'base'})
    assert info['backend'] == 'pytorch_cpu' and 'Prepare' in info['reason']


def test_unsupported_platform_falls_back_before_resolving_or_starting(store, variant, monkeypatch):
    model = native.OpenVINOModel(store, {'id': 'base'})
    monkeypatch.setattr(native, '_platform_supported', lambda: False)
    monkeypatch.setattr(native, '_resolve', lambda *a: pytest.fail('Unsupported platform must not verify/load tools.'))
    identity = native.cache_identity(store, {'id': 'base'})
    assert identity['backend'] == 'pytorch_cpu' and 'Windows x64' in identity['reason']
    with pytest.raises(native.OpenVINOUnavailable, match='Windows x64'):
        model.start()
    assert not native.status(store)['supported_platform']


def test_prepared_status_exposes_actual_cpu_fallback_and_retry_interval(store, variant, monkeypatch):
    from mymio_heart import openvino_assets
    store.data['checkpoints'] = [{'id': 'base'}]
    monkeypatch.setattr(openvino_assets, 'readiness', lambda *a: {'available': True,
        'selected_variant_id': variant['variant_id'], 'variants': [{'variant_id': variant['variant_id'], 'model_id': 'base'}]})
    engine = SpeechEngine(store)
    engine._backend_receipt = {'backend_requested': 'openvino', 'backend_used': 'pytorch_cpu', 'backend_fallback_reason': 'Fixture failure.'}
    engine._openvino_fault = {'variant_id': variant['variant_id'], 'until': time.monotonic()+30}
    result = native.status(store, engine)
    assert result['available'] and result['state'] == 'cpu_fallback'
    assert result['last_backend'] == 'pytorch_cpu' and result['fallback_reason'] == 'Fixture failure.'
    assert 0 < result['retry_after_seconds'] <= 30 and 'temporarily' in result['message']
    monkeypatch.setattr(native, '_platform_supported', lambda: False)
    result = native.status(store, engine)
    assert not result['available'] and result['state'] == 'unsupported_platform'


def test_changing_variant_or_threads_does_not_inherit_previous_runtime_cooldown(store, variant, monkeypatch):
    store.data['model_memory_settings'] = {'speech_backend': 'openvino'}
    engine = SpeechEngine(store)
    monkeypatch.setattr(engine, '_load', lambda *a, **k: 'cpu-model')
    engine._native_failure({'id': 'base'}, native.OpenVINOUnavailable('Fixture failure.'), backend='openvino')
    assert engine._cue_cache_backend_identity({'id': 'base'})['backend'] == 'pytorch_cpu'
    store.data['model_memory_settings']['speech_cpu_threads'] = 2
    assert engine._cue_cache_backend_identity({'id': 'base'})['backend'] == 'openvino'
    store.data['model_memory_settings']['speech_cpu_threads'] = 0
    assert engine._cue_cache_backend_identity({'id': 'base'})['backend'] == 'pytorch_cpu'
    variant['variant_id'] = 'different-verified-ir'
    variant['bin_sha256'] = 'different-bin-pin'
    assert engine._cue_cache_backend_identity({'id': 'base'})['backend'] == 'openvino'


def session(store, number, *, log_bytes=20):
    folder = native._worker_root(store)/f'{number:032x}'
    folder.mkdir(parents=True)
    native._write(folder/'worker.json', {'protocol': native.PROTOCOL, 'session': folder.name, 'directory': str(folder.resolve())})
    (folder/'worker.log').write_bytes(b'x'*log_bytes)
    old = time.time()-1000+number
    import os
    os.utime(folder/'worker.json', (old, old))
    return folder


def test_completed_history_count_is_bounded_and_active_unknown_sessions_are_preserved(store, monkeypatch):
    monkeypatch.setattr(native, 'MAX_COMPLETED_SESSIONS', 2)
    monkeypatch.setattr(native, '_pid_alive', lambda pid: pid == 747)
    completed = [session(store, i) for i in range(5)]
    active = session(store, 6)
    native._write(active/'ready.json', {'pid': 747})
    unknown = session(store, 7)
    (unknown/'personal-notes.txt').write_bytes(b'Keep this unknown file.')
    invalid = session(store, 8)
    native._write(invalid/'worker.json', {'protocol': native.PROTOCOL, 'session': 'wrong-session', 'directory': str(invalid.resolve())})
    assert native._prune_worker_history(store) == 3
    assert all(not folder.exists() for folder in completed[:3])
    assert all(folder.exists() for folder in completed[3:])
    assert active.exists() and (unknown/'personal-notes.txt').read_bytes() == b'Keep this unknown file.'
    assert invalid.exists()


def test_completed_history_total_bytes_are_bounded_even_below_session_limit(store, monkeypatch):
    monkeypatch.setattr(native, 'MAX_HISTORY_BYTES', 3000)
    monkeypatch.setattr(native, '_pid_alive', lambda pid: False)
    first, latest = session(store, 1, log_bytes=2000), session(store, 2, log_bytes=2000)
    assert native._prune_worker_history(store) == 1
    assert not first.exists() and latest.exists()
    assert sum(path.stat().st_size for path in latest.iterdir()) <= native.MAX_HISTORY_BYTES


def test_history_preserves_a_registered_worker_which_is_still_loading(store, monkeypatch):
    monkeypatch.setattr(native, 'MAX_COMPLETED_SESSIONS', 0)
    monkeypatch.setattr(native, '_pid_alive', lambda pid: False)
    folder = session(store, 1)
    class Active:
        directory = folder
        def worker_status(self):
            return {'running': True}
    worker = Active()
    monkeypatch.setattr(native, '_workers', {worker})
    assert native._prune_worker_history(store) == 0 and folder.exists()


def test_cpu10_forces_pytorch_even_when_openvino_selected(store, monkeypatch):
    store.data['model_memory_settings'] = {'speech_backend': 'openvino'}
    engine = SpeechEngine(store)
    calls = []
    monkeypatch.setattr(engine, '_load', lambda checkpoint, **kwargs: calls.append(kwargs) or 'cpu-model')
    assert engine._request_model({'id': 'base'}, {'num_step': 10, 'guidance_scale': 2.5, 'experimental_preset': 'cpu10'}) == 'cpu-model'
    assert calls == [{'device_override': 'cpu'}]
    assert engine._backend_result()['backend_requested'] == 'openvino'
    assert engine._backend_result()['backend_used'] == 'pytorch_cpu'


def test_start_low_memory_and_pre_cancel_do_not_spawn(store, variant, monkeypatch):
    model = native.OpenVINOModel(store, {'id': 'base'})
    monkeypatch.setattr(native, 'available_host_bytes', lambda: 1024**3)
    monkeypatch.setattr(native.subprocess, 'Popen', lambda *a, **k: pytest.fail('Do not spawn under the admission gate.'))
    with pytest.raises(native.OpenVINOUnavailable, match='system memory'):
        model.start()
    stop = threading.Event()
    stop.set()
    with pytest.raises(native.OpenVINOCancelled):
        model.start(stop)


@pytest.mark.parametrize('content', ['not json', '[]', '{"unicode":"\ufffd"}'])
def test_bad_protocol_objects_are_rejected(tmp_path, content):
    path = tmp_path/'response.json'
    if content.startswith('{'):
        path.write_bytes(b'\xff')
    else:
        path.write_text(content, 'utf-8')
    with pytest.raises(native.OpenVINOUnavailable, match='protocol'):
        native._read(path)


def test_transient_windows_protocol_read_and_cleanup_locks_retry(tmp_path, monkeypatch):
    path = tmp_path/'response.json'
    path.write_text('{"complete":true}', 'utf-8')
    read = Path.read_text
    unlink = Path.unlink
    attempts = {'read': 0, 'unlink': 0}
    def locked_read(source, *args, **kwargs):
        if source == path and attempts['read'] < 2:
            attempts['read'] += 1
            raise PermissionError('Temporary Windows sharing lock.')
        return read(source, *args, **kwargs)
    def locked_unlink(source, *args, **kwargs):
        if source == path and attempts['unlink'] < 2:
            attempts['unlink'] += 1
            raise PermissionError('Temporary Windows sharing lock.')
        return unlink(source, *args, **kwargs)
    monkeypatch.setattr(Path, 'read_text', locked_read)
    monkeypatch.setattr(Path, 'unlink', locked_unlink)
    assert native._read(path) == {'complete': True}
    native._unlink(path)
    assert attempts == {'read': 2, 'unlink': 2} and not path.exists()


@pytest.fixture
def owned_protocol_engine(store, variant, tmp_path, monkeypatch):
    script = tmp_path/'fixture-openvino-worker.py'
    encoded = base64.b64encode(wav()).decode()
    script.write_text('''import argparse,base64,json,os,time
from pathlib import Path
p=argparse.ArgumentParser();p.add_argument('--config');a=p.parse_args()
c=json.loads(Path(a.config).read_text('utf-8'));d=Path(c['directory']);session=c['session']
def write(path,value):
 temp=path.with_suffix('.part');temp.write_text(json.dumps(value,ensure_ascii=True),'utf-8');temp.replace(path)
write(d/'ready.json',{'protocol':1,'session':session,'pid':os.getpid(),'loaded':True,'variant_id':c['variant']['variant_id']})
while True:
 for path in d.glob('*.request.json'):
  r=json.loads(path.read_text('utf-8'));i=r['request_id']
  with (d/'fixture-requests.jsonl').open('a',encoding='utf-8') as log: log.write(json.dumps(r,ensure_ascii=True)+'\\n')
  if r['controls'].get('num_step')==64: time.sleep(15)
  result={'protocol':1,'session':session,'request_id':i,'complete':r['text']!='Fail native.','prompt_cache_entries':1}
  if not result['complete']: result['message']='Fixture native failure.'
  if r['text']=='Wrong identity.': result['request_id']='different-request'
  (d/(i+'.wav')).write_bytes(base64.b64decode('''+repr(encoded)+'''))
  write(d/(i+'.result.json'),result);path.unlink(missing_ok=True)
 time.sleep(.02)
''', 'utf-8')
    from mymio_heart import owned_native_process, omnivoice_runtime
    real_spawn = owned_native_process.spawn_owned
    children = []
    def spawn(command, **kwargs):
        assert command[command.index('-m')+1] == 'mymio_heart.openvino_inference_worker'
        file = command[command.index('--config')+1]
        child, guard = real_spawn([sys.executable, '-X', 'utf8', str(script), '--config', file], **kwargs)
        children.append(child)
        return child, guard
    monkeypatch.setattr(owned_native_process, 'spawn_owned', spawn)
    monkeypatch.setattr(omnivoice_runtime, 'checkpoint_fingerprint', lambda *a: ('fixture-weights',))
    store.data['model_memory_settings'] = {'speech_backend': 'openvino', 'speech_mode': 'hot'}
    reference = store.root/'reference.wav'
    reference.write_bytes(wav())
    engine = SpeechEngine(store)
    row = {'id': 'ref', 'path': str(reference), 'transcript': 'Cze\u015b\u0107 wszystkim.', 'language_id': 'pl'}
    monkeypatch.setattr(engine, 'validate', lambda *a, **k: ({'id': 'base'}, row))
    yield engine, children
    engine.close()
    assert all(child.poll() is not None for child in children), 'An owned fixture worker leaked.'


def test_owned_worker_reuses_one_process_for_different_texts_controls_and_reference(owned_protocol_engine):
    engine, children = owned_protocol_engine
    first = engine.synthesize('Cze\u015b\u0107!', 'ref', 'base', generation={'num_step': 16, 'guidance_scale': 2, 'language_id': 'pl'}, align_words=False)
    pid = engine.model.process.pid
    second = engine.synthesize('Dzi\u0119kuj\u0119 za d\u0142ug\u0105 wiadomo\u015b\u0107.', 'ref', 'base', generation={'num_step': 12, 'guidance_scale': 0, 'duration': 3}, align_words=False)
    assert first['backend_used'] == second['backend_used'] == 'openvino'
    assert len(children) == 1 and engine.model.process.pid == pid
    assert engine.model.worker_status()['requests_completed'] == 2
    assert engine.model.worker_status()['prompt_cache_entries'] == 1
    requests = [json.loads(line) for line in (engine.model.directory/'fixture-requests.jsonl').read_text('utf-8').splitlines()]
    assert requests[0]['text'] == 'Cze\u015b\u0107!' and requests[1]['controls']['guidance_scale'] == 0
    assert requests[1]['controls']['duration'] == 3
    assert not list(engine.model.directory.glob('*.request.json'))
    assert not list(engine.model.directory.glob('*.result.json'))
    assert not list(engine.model.directory.glob('*.wav'))
    assert engine.apply_memory_policy({'speech_backend': 'openvino', 'speech_mode': 'cold', 'idle_minutes': 5})
    assert not engine.memory_status()['loaded'] and children[0].poll() is not None


def test_owned_cancellation_reaps_worker_and_does_not_publish_audio(owned_protocol_engine):
    engine, children = owned_protocol_engine
    engine.synthesize('Ready.', 'ref', 'base', generation={'num_step': 16}, align_words=False)
    before = set((engine.store.root/'audio').glob('*.wav'))
    event = threading.Event()
    timer = threading.Timer(.2, event.set)
    timer.start()
    try:
        with pytest.raises(SpeechCancelled):
            engine.synthesize('Cancel.', 'ref', 'base', generation={'num_step': 64}, cancelled=event, align_words=False)
    finally:
        timer.cancel()
    assert children[0].poll() is not None
    assert set((engine.store.root/'audio').glob('*.wav')) == before
    # The next normal request starts a fresh owned OpenVINO session rather
    # than attaching to a cancelled worker or silently forcing CPU.
    resumed = engine.synthesize('Continue.', 'ref', 'base', generation={'num_step': 16}, align_words=False)
    assert resumed['backend_used'] == 'openvino'
    assert len(children) == 2 and children[1].poll() is None


def test_live_two_passage_render_keeps_each_backends_identity(owned_protocol_engine, monkeypatch):
    engine, _ = owned_protocol_engine
    from mymio_heart import omnivoice_runtime
    def load(checkpoint, **kwargs):
        engine.model = SimpleNamespace(device='cpu')
        return engine.model
    monkeypatch.setattr(engine, '_load', load)
    monkeypatch.setattr(omnivoice_runtime, 'generate_audio', lambda *args, **kwargs:
                        (np.tile([.1, -.1], 2000), 24000))
    result = engine.synthesize_segments([
        {'reference_id':'ref','text':'Pierwszy. '},
        {'reference_id':'ref','text':'Fail native.'},
    ], 'base', generation={'num_step':16}, align_words=False)
    assert result['backend_used'] == 'mixed'
    assert [span['backend_used'] for span in result['backend_spans']] == ['openvino','pytorch_cpu']
    assert [segment['backend_used'] for segment in result['segments']] == ['openvino','pytorch_cpu']


@pytest.mark.parametrize('text', ['Fail native.', 'Wrong identity.'])
def test_native_failure_reaps_worker_before_cpu_fallback_and_reports_actual_backend(owned_protocol_engine, monkeypatch, text):
    engine, children = owned_protocol_engine
    from mymio_heart import omnivoice_runtime
    cpu = SimpleNamespace(device='cpu')
    def load(checkpoint, **kwargs):
        assert children[0].poll() is not None and kwargs == {'device_override': 'cpu'}
        engine.model, engine.device = cpu, 'cpu'
        return cpu
    monkeypatch.setattr(engine, '_load', load)
    monkeypatch.setattr(omnivoice_runtime, 'generate_audio', lambda *a, **k: (np.ones(2400, dtype=np.float32)*.1, 24000))
    result = engine.synthesize(text, 'ref', 'base', generation={'num_step': 16}, align_words=False)
    assert result['backend_requested'] == 'openvino' and result['backend_used'] == 'pytorch_cpu'
    assert result['backend_fallback_reason']
    assert engine._cue_cache_backend_identity({'id': 'base'})['backend'] == 'pytorch_cpu'

"""Native protocol/ownership tests; fixture audio never claims model quality."""
from copy import deepcopy
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import threading
from types import SimpleNamespace
import wave
import zipfile

import numpy as np
import pytest

from mymio_heart import vulkan_backend as native
from mymio_heart.engine import SpeechEngine, SpeechCancelled, EngineUnavailable
from mymio_heart.storage import Store


def wav(*, rate=24000, channels=1, silent=False):
    target = io.BytesIO()
    with wave.open(target, 'wb') as output:
        output.setnchannels(channels)
        output.setsampwidth(2)
        output.setframerate(rate)
        output.writeframes((b'\0\0' if silent else b'\1\0')*2400*channels)
    return target.getvalue()


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(native, 'available_host_bytes', lambda: 10*1024**3)
    return Store(tmp_path/'data')


def test_default_status_never_downloads_or_starts_worker(store, monkeypatch):
    monkeypatch.setattr(native, 'installed', lambda: False)
    monkeypatch.setattr(native.subprocess, 'Popen', lambda *a, **k: pytest.fail('Status must not start a worker.'))
    monkeypatch.setattr(native, 'urlopen', lambda *a, **k: pytest.fail('Status must not download.'))
    result = native.status(store)
    assert result['requested'] == 'pytorch' and result['fallback'] == 'pytorch_cpu'
    assert not result['worker']['running'] and not result['available']


def test_cpu_device_in_native_probe_is_not_a_vulkan_gpu(store, tmp_path, monkeypatch):
    monkeypatch.setattr(native, 'runtime_root', lambda: tmp_path)
    (tmp_path/'installation.json').write_text(json.dumps({'archive_sha256': native.ARCHIVE_SHA256,
        'devices': [{'backend': 'cpu', 'type': 'cpu', 'index': 0}]}), 'utf-8')
    assert native._devices() == []


def test_vulkan_selection_prefers_discrete_and_preserves_unavailable_manual_choice(store):
    devices = [{'type':'igpu','index':0}, {'type':'gpu','index':3}]
    assert native.device_selection(store, devices) == (None, devices[1])
    store.data['model_memory_settings'] = {'speech_vulkan_device':0}
    assert native.device_selection(store, devices) == (0, devices[0])
    assert native.device_selection(store, devices[1:]) == (0, None)


def test_vulkan_settings_persists_gpu_selection_and_explains_a_missing_device(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from mymio_heart.app import create_app

    rows = [
        {'backend':'vulkan','type':'igpu','index':0,'description':'Integrated test GPU'},
        {'backend':'vulkan','type':'gpu','index':1,'description':'Discrete test GPU'},
    ]
    monkeypatch.setattr(native, '_platform_supported', lambda: True)
    monkeypatch.setattr(native, 'installed', lambda: True)
    monkeypatch.setattr(native, '_devices', lambda: list(rows))
    monkeypatch.setattr(native, 'FILES', {})
    with TestClient(create_app(tmp_path/'data')) as client:
        url = '/api/settings/speech-backend'
        saved = client.put(url, json={'speech_backend':'vulkan','vulkan_device':1})
        assert saved.is_success
        assert saved.json()['effective_device'] == 1
        rows.pop()
        status = client.get(url).json()
        assert status['requested_device'] == 1 and status['effective_device'] is None
        assert status['state'] == 'device_unavailable' and 'PyTorch CPU' in status['message']
        denied = client.put(url, json={'speech_backend':'vulkan','vulkan_device':2})
        assert denied.status_code == 409
        changed = client.put(url, json={'speech_backend':'vulkan','vulkan_device':None})
        assert changed.is_success and changed.json()['effective_device'] == 0


def test_provision_reuses_verified_archive_and_checks_each_executable_file(store, tmp_path, monkeypatch):
    task_root = tmp_path/'Yap! Łódź'
    monkeypatch.setattr(native, 'workspace', lambda: task_root)
    retained = native.runtime_root().parent
    retained.mkdir(parents=True)
    archive = retained/native.ARCHIVE_NAME
    files = {'audiocpp_server.exe': b'verified-server', 'runtime.dll': b'verified-library'}
    with zipfile.ZipFile(archive, 'w') as package:
        for name, content in files.items():
            package.writestr(name, content)
    monkeypatch.setattr(native, 'FILES', {name: hashlib.sha256(content).hexdigest() for name, content in files.items()})
    monkeypatch.setattr(native, 'ARCHIVE_SHA256', native._sha(archive))
    monkeypatch.setattr(native, 'ARCHIVE_BYTES', archive.stat().st_size)
    monkeypatch.setattr(native, '_platform_supported', lambda: True)
    monkeypatch.setattr(native, 'urlopen', lambda *a, **k: pytest.fail('Retained archive must be reused.'))
    probe = SimpleNamespace(returncode=0, stdout=json.dumps({'devices': [{'backend': 'vulkan', 'type': 'igpu', 'index': 0}]}).encode())
    calls = []
    monkeypatch.setattr(native.subprocess, 'run', lambda *a, **k: calls.append(a[0]) or probe)
    try:
        result = native.provision(store)
        assert result['installed'] and result['hardware_available']
        assert len(calls) == 1 and '--list-devices' in calls[0]
        assert (native.runtime_root()/'runtime.dll').read_bytes() == files['runtime.dll']
        (native.runtime_root()/'runtime.dll').write_bytes(b'changed-library')
        note = native.runtime_root()/'personal-notes.txt'
        note.write_text('Keep this unknown file.', 'utf-8')
        original_server = (native.runtime_root()/'audiocpp_server.exe').stat().st_ino
        assert not native.installed()
        repaired = native.provision(store)
        assert repaired['installed'] and len(calls) == 2
        assert (native.runtime_root()/'runtime.dll').read_bytes() == files['runtime.dll']
        assert (native.runtime_root()/'audiocpp_server.exe').stat().st_ino == original_server
        assert note.read_text('utf-8') == 'Keep this unknown file.'
        assert not list(native.runtime_root().parent.glob(native.runtime_root().name+'-install-*'))
    finally:
        native._verified.cache_clear()


def test_runtime_repair_rolls_back_replacements_and_keeps_unknown_files(tmp_path, monkeypatch):
    root, staging = tmp_path/'runtime', tmp_path/'staging'
    root.mkdir()
    staging.mkdir()
    managed = {'first.dll': b'verified-first', 'second.dll': b'verified-second'}
    monkeypatch.setattr(native, 'FILES', {name: hashlib.sha256(content).hexdigest() for name, content in managed.items()})
    for name, content in managed.items():
        (root/name).write_bytes(b'old-'+name.encode())
        (staging/name).write_bytes(content)
    note = root/'unmanaged.txt'
    note.write_bytes(b'private-note')
    replace = native.os.replace
    def fail_second(source, target):
        if Path(source) == staging/'second.dll':
            raise PermissionError('Simulated interrupted repair.')
        return replace(source, target)
    monkeypatch.setattr(native.os, 'replace', fail_second)
    with pytest.raises(native.VulkanUnavailable, match='Previous managed files were restored'):
        native._commit_runtime_files(staging, root)
    assert all((root/name).read_bytes() == b'old-'+name.encode() for name in managed)
    assert note.read_bytes() == b'private-note'
    assert not (staging/'keep-repair-backup.json').exists()


def test_runtime_repair_retains_backup_when_rollback_itself_cannot_finish(tmp_path, monkeypatch):
    root, staging = tmp_path/'runtime', tmp_path/'staging'
    root.mkdir()
    staging.mkdir()
    managed = {'first.dll': b'verified-first', 'second.dll': b'verified-second'}
    monkeypatch.setattr(native, 'FILES', {name: hashlib.sha256(content).hexdigest() for name, content in managed.items()})
    for name, content in managed.items():
        (root/name).write_bytes(b'old-'+name.encode())
        (staging/name).write_bytes(content)
    replace = native.os.replace
    def fail_new_and_rollback(source, target):
        if Path(source) in (staging/'second.dll', staging/'previous-managed-files/first.dll'):
            raise PermissionError('Simulated locked managed file.')
        return replace(source, target)
    monkeypatch.setattr(native.os, 'replace', fail_new_and_rollback)
    with pytest.raises(native.VulkanUnavailable, match='backup is retained'):
        native._commit_runtime_files(staging, root)
    assert (staging/'keep-repair-backup.json').is_file()
    assert (staging/'previous-managed-files/first.dll').read_bytes() == b'old-first.dll'
    assert (root/'second.dll').read_bytes() == b'old-second.dll'


def test_runtime_repair_rejects_managed_directory_before_replacing_anything(tmp_path, monkeypatch):
    root, staging = tmp_path/'runtime', tmp_path/'staging'
    root.mkdir()
    staging.mkdir()
    monkeypatch.setattr(native, 'FILES', {'first.dll': 'unused', 'second.dll': 'unused'})
    (root/'first.dll').write_bytes(b'previous-file')
    (root/'second.dll').mkdir()
    with pytest.raises(native.VulkanUnavailable, match='No files were replaced'):
        native._commit_runtime_files(staging, root)
    assert (root/'first.dll').read_bytes() == b'previous-file'
    assert (root/'second.dll').is_dir()


def test_runtime_repair_refuses_an_active_owned_worker(store, tmp_path, monkeypatch):
    class Worker:
        def worker_status(self):
            return {'running': True}
    worker = Worker()
    monkeypatch.setattr(native, 'workspace', lambda: tmp_path)
    monkeypatch.setattr(native, '_platform_supported', lambda: True)
    monkeypatch.setattr(native, 'installed', lambda: False)
    monkeypatch.setattr(native, '_workers', {worker})
    monkeypatch.setattr(native, 'urlopen', lambda *a, **k: pytest.fail('Repair must refuse before downloading.'))
    monkeypatch.setattr(native.subprocess, 'run', lambda *a, **k: pytest.fail('Repair must refuse before executing.'))
    with pytest.raises(native.VulkanUnavailable, match='active owned Vulkan worker'):
        native.provision(store)


def test_changed_archive_is_rejected_before_execution(store, tmp_path, monkeypatch):
    monkeypatch.setattr(native, 'workspace', lambda: tmp_path)
    monkeypatch.setattr(native, '_platform_supported', lambda: True)
    parent = native.runtime_root().parent
    parent.mkdir(parents=True)
    (parent/native.ARCHIVE_NAME).write_bytes(b'not-the-pinned-package')
    monkeypatch.setattr(native, 'urlopen', lambda *a, **k: io.BytesIO(b'not-the-pinned-package'))
    monkeypatch.setattr(native.subprocess, 'run', lambda *a, **k: pytest.fail('Unverified native file must never execute.'))
    with pytest.raises(native.VulkanUnavailable, match='SHA-256'):
        native.provision(store)


def test_clean_install_retries_a_bad_download_without_manual_cache_cleanup(store, tmp_path, monkeypatch):
    monkeypatch.setattr(native, 'workspace', lambda: tmp_path/'New profile')
    monkeypatch.setattr(native, '_platform_supported', lambda: True)
    files = {'audiocpp_server.exe': b'verified-server'}
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, 'w') as package:
        for name, content in files.items():
            package.writestr(name, content)
    payload = stream.getvalue()
    monkeypatch.setattr(native, 'FILES', {name: hashlib.sha256(content).hexdigest() for name, content in files.items()})
    monkeypatch.setattr(native, 'ARCHIVE_SHA256', hashlib.sha256(payload).hexdigest())
    monkeypatch.setattr(native, 'ARCHIVE_BYTES', len(payload))
    responses = iter([b'x' * len(payload), payload])
    monkeypatch.setattr(native, 'urlopen', lambda *a, **k: io.BytesIO(next(responses)))
    monkeypatch.setattr(native.subprocess, 'run', lambda *a, **k: pytest.fail('Unverified native file must never execute.'))
    with pytest.raises(native.VulkanUnavailable, match='SHA-256'):
        native.provision(store)
    cache = native.runtime_root().parent/native.ARCHIVE_NAME
    assert not cache.exists()
    probe = SimpleNamespace(returncode=0, stdout=b'{"devices": []}')
    monkeypatch.setattr(native.subprocess, 'run', lambda *a, **k: probe)
    assert native.provision(store)['installed']
    assert cache.read_bytes() == payload


def test_explicit_probe_refreshes_devices_without_installing_or_downloading(store, tmp_path, monkeypatch):
    monkeypatch.setattr(native, '_platform_supported', lambda: True)
    monkeypatch.setattr(native, 'installed', lambda: True)
    monkeypatch.setattr(native, 'runtime_root', lambda: tmp_path)
    monkeypatch.setattr(native, 'urlopen', lambda *a, **k: pytest.fail('Probe must not download.'))
    monkeypatch.setattr(native, 'provision', lambda *a, **k: pytest.fail('Probe must not provision.'))
    monkeypatch.setattr(native.subprocess, 'run', lambda *a, **k: SimpleNamespace(returncode=0,
        stdout=b'{"devices":[{"backend":"vulkan","type":"igpu","index":0}]}'))
    monkeypatch.setattr(native, 'status', lambda *a: {'devices': native._devices()})
    result = native.probe(store)
    assert result['devices'][0]['backend'] == 'vulkan'


def test_explicit_probe_of_missing_runtime_does_not_install_it(store, monkeypatch):
    monkeypatch.setattr(native, '_platform_supported', lambda: True)
    monkeypatch.setattr(native, 'installed', lambda: False)
    monkeypatch.setattr(native.subprocess, 'run', lambda *a, **k: pytest.fail('Missing runtime must not execute.'))
    monkeypatch.setattr(native, 'urlopen', lambda *a, **k: pytest.fail('Probe must not download.'))
    with pytest.raises(native.VulkanUnavailable, match='Install'):
        native.probe(store)


def test_decode_accepts_complete_nonzero_mono_pcm16_and_preserves_sample_rate():
    audio, rate = native.decode_wave(wav())
    assert rate == 24000 and audio.shape == (2400,) and np.isfinite(audio).all() and np.any(audio)


@pytest.mark.parametrize('packet', [wav(rate=16000), wav(channels=2), wav(silent=True), wav()[:-10], b'not a wave'])
def test_invalid_or_silent_native_audio_is_never_published(packet):
    with pytest.raises(native.VulkanUnavailable):
        native.decode_wave(packet)


def test_lora_and_unverified_option_values_use_cpu_without_dropping_controls(tmp_path):
    (tmp_path/'model.safetensors').write_bytes(b'weights')
    checkpoint = {'path': str(tmp_path)}
    assert native.compatibility(checkpoint, {}) is None
    assert 'LoRA' in native.compatibility({**checkpoint, 'adapter_path': 'adapter'}, {})
    for controls in ({'pad_duration': .4}, {'fade_duration': .05}, {'normalize_text': True}):
        assert native.compatibility(checkpoint, controls)


def test_cpu10_is_a_request_local_cpu_route_even_when_vulkan_is_selected(store, monkeypatch):
    store.data['model_memory_settings'] = {'speech_backend': 'vulkan'}
    engine = SpeechEngine(store)
    calls = []
    monkeypatch.setattr(engine, '_load', lambda checkpoint, **kwargs: calls.append(kwargs) or 'cpu-model')
    result = engine._request_model({'id': 'base'}, {'num_step': 10, 'guidance_scale': 2.5, 'experimental_preset': 'cpu10'})
    assert result == 'cpu-model' and calls == [{'device_override': 'cpu'}]
    assert store.data['model_memory_settings']['speech_backend'] == 'vulkan'
    assert engine._backend_result()['backend_used'] == 'pytorch_cpu'


def test_unsupported_native_request_falls_back_to_cpu_with_reason(store, monkeypatch):
    engine = SpeechEngine(store)
    monkeypatch.setattr(engine, '_cue_cache_backend_identity', lambda *a: {'requested': 'vulkan', 'backend': 'pytorch_cpu', 'reason': 'unsupported option'})
    calls = []
    monkeypatch.setattr(engine, '_load', lambda checkpoint, **kwargs: calls.append(kwargs) or 'cpu')
    assert engine._request_model({'id': 'base'}, {}) == 'cpu'
    assert calls == [{'device_override': 'cpu'}]
    assert engine._backend_result()['backend_fallback_reason'] == 'unsupported option'


def test_owned_worker_is_closed_before_cpu_fallback_and_failure_identity_is_stable(store, monkeypatch):
    engine = SpeechEngine(store)
    closed = []
    engine.model = SimpleNamespace(close=lambda: closed.append(True))
    engine.device = 'vulkan:0'
    monkeypatch.setattr(engine, '_load', lambda checkpoint, **kwargs: (closed == [True]) and 'cpu')
    checkpoint = {'id': 'base'}
    assert engine._native_failure(checkpoint, native.VulkanUnavailable('worker stopped')) == 'cpu'
    monkeypatch.setattr(native, 'cache_identity', lambda *a: {'requested': 'vulkan', 'backend': 'vulkan', 'runtime_sha256': 'pin'})
    assert engine._cue_cache_backend_identity(checkpoint)['backend'] == 'pytorch_cpu'
    assert engine._cue_cache_backend_identity(checkpoint)['reason'] == 'native_worker_failed'


def test_memory_pressure_reaps_native_worker_and_refuses_second_model_allocation(store, monkeypatch):
    engine = SpeechEngine(store)
    closed = []
    engine.model = SimpleNamespace(close=lambda: closed.append(True))
    monkeypatch.setattr(native, 'available_host_bytes', lambda: 1024**3)
    monkeypatch.setattr(engine, '_load', lambda *a, **k: pytest.fail('Insufficient RAM must not allocate another model.'))
    with pytest.raises(EngineUnavailable, match='system memory'):
        engine._native_failure({'id': 'base'}, native.VulkanUnavailable('GPU failed'))
    assert closed == [True] and engine.model is None


def test_explicit_cpu10_respects_memory_gate_without_altering_default_pytorch(store, monkeypatch):
    engine = SpeechEngine(store)
    monkeypatch.setattr(native, 'available_host_bytes', lambda: 1024**3)
    monkeypatch.setattr(engine, '_load', lambda *a, **k: pytest.fail('CPU10 must not allocate under memory pressure.'))
    with pytest.raises(EngineUnavailable, match='system memory'):
        engine._request_model({'id': 'base'}, {'num_step': 10, 'guidance_scale': 2.5, 'experimental_preset': 'cpu10'})


def test_native_cancel_during_start_is_not_retried_on_cpu(store, monkeypatch):
    engine = SpeechEngine(store)
    monkeypatch.setattr(engine, '_cue_cache_backend_identity', lambda *a: {'requested': 'vulkan', 'backend': 'vulkan', 'runtime_sha256': 'pin'})
    from mymio_heart import omnivoice_runtime
    monkeypatch.setattr(omnivoice_runtime, 'checkpoint_fingerprint', lambda checkpoint: ('weights',))
    class CancelledModel:
        def __init__(self, *args): pass
        def start(self, cancelled): raise native.VulkanCancelled('cancelled loading')
        def close(self): pass
    monkeypatch.setattr(native, 'VulkanModel', CancelledModel)
    monkeypatch.setattr(engine, '_load', lambda *a, **k: pytest.fail('Cancelled work must not fall back.'))
    with pytest.raises(SpeechCancelled, match='cancelled loading'):
        engine._request_model({'id': 'base'}, {})


def test_native_protocol_sends_exact_unicode_and_verified_options_once(store, monkeypatch):
    reference = store.root/'reference.wav'
    reference.write_bytes(wav())
    model = native.VulkanModel(store, {'id': 'base'})
    model.process = SimpleNamespace(poll=lambda: None, pid=123)
    monkeypatch.setattr(model, 'start', lambda cancelled: None)
    packets = []
    class Connection:
        def __init__(self, *args, **kwargs): pass
        def request(self, method, route, packet, headers): packets.append((method, route, json.loads(packet), headers))
        def getresponse(self): return SimpleNamespace(status=200, read=lambda size: wav())
        def close(self): pass
    monkeypatch.setattr(native.http.client, 'HTTPConnection', Connection)
    output, rate = model.generate({'path': str(reference), 'transcript': 'Cze\u015b\u0107 wszystkim.'}, 'Dzi\u0119kuj\u0119!', 1., {'num_step': 16, 'language_id': 'pl', 'seed': 42})
    assert rate == 24000 and len(output) == 2400
    assert packets[0][2]['input'] == 'Dzi\u0119kuj\u0119!'
    assert packets[0][2]['reference_text'] == 'Cze\u015b\u0107 wszystkim.'
    assert packets[0][2]['voice_ref'] == str(reference.resolve()) and 'voice' not in packets[0][2]
    assert packets[0][2]['language'] == 'pl'
    assert packets[0][2]['options']['num_inference_steps'] == 16
    assert packets[0][2]['options']['seed'] == 42
    assert model.requests_completed == model.worker_status()['prompt_cache_entries'] == 1
    model.process = None


def test_cancellation_reaps_owned_native_request_and_discards_late_audio(store, monkeypatch):
    reference = store.root/'reference.wav'
    reference.write_bytes(wav())
    model = native.VulkanModel(store, {'id': 'base'})
    model.process = SimpleNamespace(poll=lambda: None, pid=123)
    monkeypatch.setattr(model, 'start', lambda cancelled: None)
    requested, release = threading.Event(), threading.Event()
    class Connection:
        def __init__(self, *args, **kwargs): pass
        def request(self, *args, **kwargs): requested.set()
        def getresponse(self):
            release.wait(2)
            return SimpleNamespace(status=200, read=lambda size: wav())
        def close(self): release.set()
    monkeypatch.setattr(native.http.client, 'HTTPConnection', Connection)
    stopped = []
    def stop():
        stopped.append(True)
        model.process = None
        release.set()
    monkeypatch.setattr(model, 'stop', stop)
    cancelled = threading.Event()
    timer = threading.Timer(.1, cancelled.set)
    timer.start()
    try:
        with pytest.raises(native.VulkanCancelled):
            model.generate({'path': str(reference), 'transcript': 'Clear words.'}, 'A test.', 1., {}, cancelled=cancelled)
    finally:
        timer.cancel()
    assert requested.is_set() and stopped and not model.worker_status()['running']
    assert model.requests_completed == 0


@pytest.fixture
def owned_protocol_engine(store, tmp_path, monkeypatch):
    """A real child HTTP server exercises ownership, not neural generation."""
    script = tmp_path/'fixture-native-http.py'
    script.write_text('''import argparse,base64,json,time
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
p=argparse.ArgumentParser();p.add_argument('--config');a=p.parse_args()
config=json.loads(Path(a.config).read_text('utf-8'));model=config['models'][0]['id']
class Handler(BaseHTTPRequestHandler):
 def log_message(self,*args): pass
 def do_GET(self):
  value={'data':[{'id':model}]} if self.path=='/v1/models' else {'status':'ok'}
  packet=json.dumps(value).encode();self.send_response(200);self.send_header('Content-Length',str(len(packet)));self.end_headers();self.wfile.write(packet)
 def do_POST(self):
  request=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
  with (Path(a.config).parent/'requests.jsonl').open('a',encoding='utf-8') as log: log.write(json.dumps(request,ensure_ascii=True)+'\\n')
  if request['options'].get('num_inference_steps')==64: time.sleep(15)
  if request['input']=='Fail native.': packet=b'fixture native failure';status=500
  else: packet=base64.b64decode(''' + repr(__import__('base64').b64encode(wav()).decode('ascii')) + ''');status=200
  self.send_response(status);self.send_header('Content-Length',str(len(packet)));self.end_headers();self.wfile.write(packet)
ThreadingHTTPServer(('127.0.0.1',config['port']),Handler).serve_forever()
''', 'utf-8')
    real_popen = subprocess.Popen
    children = []
    def spawn(command, **kwargs):
        assert command[0].endswith('audiocpp_server.exe')
        file = command[command.index('--config')+1]
        child = real_popen([sys.executable, '-X', 'utf8', str(script), '--config', file], **kwargs)
        children.append(child)
        return child
    monkeypatch.setattr(native.subprocess, 'Popen', spawn)
    monkeypatch.setattr(native, 'runtime_root', lambda: tmp_path)
    monkeypatch.setattr(native, 'installed', lambda: True)
    monkeypatch.setattr(native, '_devices', lambda: [{'backend': 'vulkan', 'type': 'igpu', 'index': 0},
                                                   {'backend': 'vulkan', 'type': 'gpu', 'index': 1}])
    monkeypatch.setattr(native, '_model_view', lambda *a: tmp_path)
    monkeypatch.setattr(native, 'cache_identity', lambda *a: {'requested': 'vulkan', 'backend': 'vulkan', 'runtime_sha256': 'fixture-pin'})
    from mymio_heart import omnivoice_runtime
    monkeypatch.setattr(omnivoice_runtime, 'checkpoint_fingerprint', lambda *a: ('fixture-weights',))
    store.data['model_memory_settings'] = {'speech_backend': 'vulkan', 'speech_mode': 'hot',
                                           'speech_vulkan_device': 1, 'speech_cpu_threads': 3}
    reference = store.root/'ref.wav'
    reference.write_bytes(wav())
    engine = SpeechEngine(store)
    checkpoint = {'id': 'base'}
    row = {'id': 'ref', 'path': str(reference), 'transcript': 'Cze\u015b\u0107 wszystkim.', 'language_id': 'pl'}
    monkeypatch.setattr(engine, 'validate', lambda *a, **k: (checkpoint, row))
    yield engine, children
    engine.close()
    assert all(child.poll() is not None for child in children), 'An owned fixture worker leaked.'


def test_owned_http_worker_is_persistent_and_existing_cold_policy_reaps_it(owned_protocol_engine):
    engine, children = owned_protocol_engine
    controls = {'num_step': 16, 'language_id': 'pl', 'seed': 42}
    first = engine.synthesize('Dzi\u0119kuj\u0119!', 'ref', 'base', generation=controls, align_words=False)
    pid = engine.model.process.pid
    second = engine.synthesize('Cze\u015b\u0107!', 'ref', 'base', generation=controls, align_words=False)
    assert first['backend_used'] == second['backend_used'] == 'vulkan'
    assert len(children) == 1 and engine.model.process.pid == pid
    config = json.loads((engine.model.directory/'server.json').read_text('utf-8'))
    assert config['device'] == 1 and config['threads'] == 3 and engine.device == 'vulkan:1'
    assert engine.model.worker_status()['requests_completed'] == 2
    assert engine.model.worker_status()['prompt_cache_entries'] == 1
    logs = [json.loads(line) for line in (engine.model.directory/'requests.jsonl').read_text('utf-8').splitlines()]
    assert [row['input'] for row in logs] == ['Dzi\u0119kuj\u0119!', 'Cze\u015b\u0107!']
    assert all('voice_ref' in row and 'voice' not in row for row in logs)
    assert engine.apply_memory_policy({'speech_backend': 'vulkan', 'speech_mode': 'cold', 'idle_minutes': 5})
    assert not engine.memory_status()['loaded'] and children[0].poll() is not None


def test_owned_http_worker_cancellation_discards_audio_and_reaps_process(owned_protocol_engine):
    engine, children = owned_protocol_engine
    # Start a normal request, then cancel a deliberately blocked fixture run.
    engine.synthesize('Ready.', 'ref', 'base', generation={'num_step': 16}, align_words=False)
    before = set(engine.store.root.joinpath('audio').glob('*.wav'))
    cancelled = threading.Event()
    timer = threading.Timer(.2, cancelled.set)
    timer.start()
    try:
        with pytest.raises(SpeechCancelled):
            engine.synthesize('Cancel this.', 'ref', 'base', generation={'num_step': 64}, cancelled=cancelled, align_words=False)
    finally:
        timer.cancel()
    assert set(engine.store.root.joinpath('audio').glob('*.wav')) == before
    assert children[0].poll() is not None and not engine.model.worker_status()['running']
    assert not engine.memory_status()['loaded']


def test_owned_http_failure_uses_pytorch_cpu_fallback_with_receipt(owned_protocol_engine, monkeypatch):
    engine, children = owned_protocol_engine
    from mymio_heart import omnivoice_runtime
    cpu = SimpleNamespace(device='cpu')
    calls = []
    def load(checkpoint, **kwargs):
        calls.append(kwargs)
        engine.model, engine.device = cpu, 'cpu'
        return cpu
    monkeypatch.setattr(engine, '_load', load)
    monkeypatch.setattr(omnivoice_runtime, 'generate_audio', lambda *a, **k: (np.ones(2400, dtype=np.float32)*.1, 24000))
    result = engine.synthesize('Fail native.', 'ref', 'base', generation={'num_step': 16}, align_words=False)
    assert result['backend_used'] == 'pytorch_cpu' and result['backend_requested'] == 'vulkan'
    assert result['backend_fallback_reason']
    assert calls == [{'device_override': 'cpu'}] and children[0].poll() is not None

"""No implicit downloads, verified assets, and joined native cancellation."""
import asyncio
import hashlib
import json
import shutil
import sys
import threading
from types import SimpleNamespace

import pytest

from mymio_heart import voice_import_runtime as runtime
from mymio_heart.storage import Store


def test_status_does_not_install_import_native_models_or_create_files(tmp_path):
    store = SimpleNamespace(root=tmp_path)
    value = runtime.status(store)
    assert not value['ready'] and not value['packages_ready'] and not value['installing']
    assert len(value['models']) >= 5
    assert not list(tmp_path.iterdir())


def fixture_model(tmp_path, monkeypatch):
    source = tmp_path / 'remote.onnx'
    source.write_bytes(b'verified model bytes')
    row = {'id': 'fixture', 'name': 'Fixture', 'assets': [{'name': 'model.onnx', 'url': source.as_uri(),
        'size_bytes': source.stat().st_size, 'sha256': hashlib.sha256(source.read_bytes()).hexdigest()}]}
    monkeypatch.setitem(runtime.MODELS, 'fixture', row)
    store = SimpleNamespace(root=tmp_path / 'data')
    return store, source, row, runtime.model_directory(store.root, 'fixture') / 'model.onnx'


def test_model_install_checks_free_space_before_download_but_skips_verified_assets(tmp_path, monkeypatch):
    store, source, _, destination = fixture_model(tmp_path, monkeypatch)
    monkeypatch.setattr(shutil, "disk_usage", lambda folder: SimpleNamespace(free=0))
    with pytest.raises(ValueError, match="free space"):
        runtime.download_models(store, ["fixture"])
    assert not destination.exists()
    destination.write_bytes(source.read_bytes())
    runtime.download_models(store, ["fixture"])
    assert destination.read_bytes() == source.read_bytes()


def test_status_checks_exact_asset_integrity_and_recovers_after_replacement(tmp_path, monkeypatch):
    store, source, _, destination = fixture_model(tmp_path, monkeypatch)
    destination.parent.mkdir(parents=True)
    destination.write_bytes(b'!' * source.stat().st_size)
    def ready():
        return next(row['ready'] for row in runtime.status(store)['models'] if row['id'] == 'fixture')
    assert not ready()
    replacement = destination.with_suffix('.new')
    replacement.write_bytes(source.read_bytes())
    replacement.replace(destination)
    assert ready()


def test_non_object_runtime_receipt_reports_tools_as_unavailable(tmp_path, monkeypatch):
    store = SimpleNamespace(root=tmp_path)
    folder = runtime.runtime_directory(store)
    folder.mkdir(parents=True)
    (folder / 'installed.json').write_text(json.dumps([]), 'utf-8')
    python = folder / 'python'
    python.write_bytes(b'existing executable')
    monkeypatch.setattr(runtime, 'runtime_python', lambda _: python)
    assert not runtime.status(store)['packages_ready']


def test_download_checks_actual_bytes_and_keeps_previous_file_on_failed_replacement(tmp_path, monkeypatch):
    store, source, row, destination = fixture_model(tmp_path, monkeypatch)
    runtime.download_models(store, ['fixture'])
    assert destination.read_bytes() == source.read_bytes()
    previous = destination.read_bytes()
    source.write_bytes(b'wrong-length-model')
    row['assets'][0]['sha256'] = '0' * 64
    with pytest.raises(ValueError, match='integrity'):
        runtime.download_models(store, ['fixture'])
    assert destination.read_bytes() == previous
    assert not destination.with_name('model.onnx.part').exists()


def test_cancelled_download_does_not_publish_partial_assets(tmp_path, monkeypatch):
    store, source, row, destination = fixture_model(tmp_path, monkeypatch)
    flag = threading.Event()
    flag.set()
    with pytest.raises(InterruptedError):
        runtime.download_models(store, ['fixture'], flag)
    assert not destination.exists()


def test_runtime_process_uses_owned_thread_and_joins_on_cancellation(tmp_path):
    control = {'cancel': threading.Event(), 'process': None}
    async def run():
        task = asyncio.create_task(runtime._process([sys.executable, '-c', 'import time;time.sleep(30)'], control, timeout=10))
        for _ in range(200):
            if control['process'] is not None:
                break
            await asyncio.sleep(.01)
        process = control['process']
        assert process is not None
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert control['process'] is None and process.poll() is not None
    asyncio.run(run())


def test_runtime_process_timeout_stops_owned_native_work():
    control = {'cancel': threading.Event(), 'process': None}
    with pytest.raises(TimeoutError):
        asyncio.run(runtime._process([sys.executable, '-c', 'import time;time.sleep(30)'], control, timeout=.1))
    assert control['process'] is None


def test_failed_installer_retains_redacted_diagnostic_with_actionable_code():
    from mymio_heart.voice_import_source import MediaToolError
    control = {'cancel': threading.Event(), 'process': None}
    with pytest.raises(MediaToolError) as failure:
        asyncio.run(runtime._process([sys.executable, '-c',
            'import sys;print("DLL load failed https://private.invalid/download?token=secret");sys.exit(2)'], control, timeout=10))
    assert failure.value.reason_code == 'runtime_install_failed'
    assert 'DLL load failed' in failure.value.diagnostic_tail
    assert 'secret' not in failure.value.diagnostic_tail and control['process'] is None


def test_prepare_install_owns_runtime_status_until_verification_and_cleans_control(tmp_path, monkeypatch):
    store = SimpleNamespace(root=tmp_path)
    app = SimpleNamespace(state=SimpleNamespace(store=store))
    calls = []
    async def ensure(_store, control, _progress):
        assert runtime.status(store)['installing']
        calls.append('environment')
    def download(_store, selected, _event, _progress):
        assert selected == ['whisper-base'] and runtime.status(store)['installing']
        calls.append('models')
    async def verify(_store, selected, control, *, import_limit):
        assert selected == ['whisper-base'] and runtime.status(store)['installing']
        assert import_limit == 1
        calls.append('verified')
    monkeypatch.setattr(runtime, 'ensure_runtime', ensure)
    monkeypatch.setattr(runtime, 'download_models', download)
    monkeypatch.setattr(runtime, 'verify_models', verify)
    asyncio.run(runtime.prepare_for_import(app, ['whisper-base'], threading.Event(), lambda *_: None,
                                           import_id='owned-import', import_limit=1))
    assert calls == ['environment', 'models', 'verified'] and not runtime.status(store)['installing']
    assert 'import:owned-import' not in runtime._controls


def test_model_validation_obeys_workspace_cpu_cap(tmp_path, monkeypatch):
    store = Store(tmp_path)
    folder = runtime.runtime_directory(store)
    folder.mkdir(parents=True)
    monkeypatch.setattr(runtime, 'runtime_python', lambda _: sys.executable)
    monkeypatch.setattr('mymio_heart.audio_hardware.cpu_count', lambda: 8)
    caps = []

    async def worker(command, *args, **kwargs):
        request = json.loads(command[command.index('--request') + 1].read_text('utf-8'))
        caps.append(request['options']['cpu_threads'])
        command[command.index('--result') + 1].write_text(json.dumps({'passed': True, 'checks': []}), 'utf-8')

    monkeypatch.setattr(runtime, '_process', worker)
    asyncio.run(runtime.verify_models(store, ['silero-vad'], {}))
    asyncio.run(runtime.verify_models(store, ['silero-vad'], {}, import_limit=1))
    store.data['model_memory_settings'] = {'audio_cpu_threads': 1}
    asyncio.run(runtime.verify_models(store, ['silero-vad'], {}, import_limit=8))
    assert caps == [2, 1, 1]
    assert [path.name for path in folder.iterdir()] == ['model-checks.json']

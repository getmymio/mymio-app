import hashlib
import io
import threading
import time
import zipfile

from fastapi.testclient import TestClient
import pytest

from mymio_heart import fish_assets as fish
from mymio_heart.app import create_app
from mymio_heart.storage import Store
from mymio_heart.voice_packages import _model_descriptor, _resolve_model


def manifest(content):
    return len(content), hashlib.sha256(content).hexdigest()


@pytest.fixture
def assets(tmp_path, monkeypatch):
    monkeypatch.setattr(fish, 'supported_platform', lambda: True)
    monkeypatch.setattr(fish, '_probe_vulkan', lambda _: [{'index': 2, 'description': 'Test GPU', 'type': 'gpu', 'memory': {}}])
    model = tmp_path / 'existing' / 'drama-3.gguf'
    model.parent.mkdir()
    model.write_bytes(b'GGUF fixture')
    size, sha = manifest(model.read_bytes())
    monkeypatch.setattr(fish, 'WEIGHT_BYTES', size)
    monkeypatch.setattr(fish, 'WEIGHT_HASH', sha)
    binary = b'Pinned runtime fixture'
    monkeypatch.setattr(fish, 'RUNTIME_FILES', {'audiocpp_server.exe': manifest(binary)})
    archive = tmp_path / 'verified.zip'
    with zipfile.ZipFile(archive, 'w') as package:
        package.writestr('audiocpp_server.exe', binary)
    size, sha = manifest(archive.read_bytes())
    monkeypatch.setattr(fish, 'ARCHIVE_BYTES', size)
    monkeypatch.setattr(fish, 'ARCHIVE_HASH', sha)
    return model, archive


def test_verified_external_model_is_adopted_without_copy_and_invalidated_if_changed(tmp_path, assets):
    model, archive = assets
    store = Store(tmp_path / 'library')
    assert fish.public_checkpoint(store) is None
    status = fish.install(store, str(model), runtime_archive=archive)
    assert status['backend'] == 'vulkan' and status['device_index'] == 2 and status['device_name'] == 'Test GPU'
    ready = fish.ready_assets(store)
    assert ready['weights'] == model and ready['device_index'] == 2
    store.data['model_memory_settings'] = {'speech_vulkan_device': 5}
    missing = fish.status(store)
    assert missing['requested_device'] == 5 and missing['backend'] == 'cpu' and missing['device_index'] is None
    assert 'unavailable' in missing['device_message']
    assert not (store.root / 'checkpoints' / fish.CHECKPOINT_ID / 'weights').exists()
    assert fish.public_checkpoint(store)['id'] == fish.CHECKPOINT_ID
    assert 'path' not in fish.public_checkpoint(store)
    store.data['processing_settings']['requested_device'] = 'cpu'
    assert fish.ready_assets(store)['backend'] == 'cpu'
    descriptor = _model_descriptor(store.data, fish.CHECKPOINT_ID)
    assert _resolve_model(store, descriptor) == (fish.CHECKPOINT_ID, None)
    model.write_bytes(b'Changed file')
    assert fish.public_checkpoint(store) is None
    identifier, warning = _resolve_model(store, descriptor)
    assert identifier == fish.CHECKPOINT_ID and warning
    with pytest.raises(ValueError, match='did not match'):
        fish.install(store, str(model), runtime_archive=archive)


def test_cancelled_transfer_leaves_partial_bytes_and_resume_uses_correct_range(tmp_path, monkeypatch):
    store = Store(tmp_path / 'library')
    payload = b'GGUF fixture content'
    size, sha = manifest(payload)
    monkeypatch.setattr(fish, 'WEIGHT_BYTES', size)
    monkeypatch.setattr(fish, 'WEIGHT_HASH', sha)
    path = store.root / 'checkpoints' / 'test.gguf'
    partial = path.with_suffix('.gguf.part')
    partial.write_bytes(payload[:4])
    cancelled = threading.Event()
    cancelled.set()
    with pytest.raises(InterruptedError):
        fish._download_model(path, lambda *_: None, cancelled)
    assert partial.read_bytes() == payload[:4]
    cancelled.clear()

    class Download(io.BytesIO):
        status = 206
        headers = {'Content-Range': f'bytes 4-{size - 1}/{size}'}

    def open_download(request, timeout):
        assert request.get_header('Range') == f'bytes=4-{size - 1}'
        return Download(payload[4:])

    monkeypatch.setattr(fish, 'urlopen', open_download)
    fish._download_model(path, lambda *_: None, cancelled)
    assert path.read_bytes() == payload
    assert not partial.exists()


def test_cancelling_weight_verification_keeps_download_for_resume(tmp_path, monkeypatch):
    source = tmp_path / 'model.gguf'
    partial = source.with_suffix('.gguf.part')
    payload = b'complete download awaiting verification'
    partial.write_bytes(payload)
    size, sha = manifest(payload)
    monkeypatch.setattr(fish, 'WEIGHT_BYTES', size)
    monkeypatch.setattr(fish, 'WEIGHT_HASH', sha)
    stopped = threading.Event()
    original_open = type(partial).open

    def interrupt_read(path, mode='r', *args, **kwargs):
        if path == partial and mode == 'rb':
            stopped.set()
        return original_open(path, mode, *args, **kwargs)

    monkeypatch.setattr(type(partial), 'open', interrupt_read)
    with pytest.raises(InterruptedError):
        fish._download_model(source, lambda *_: None, stopped)
    assert partial.read_bytes() == payload and not source.exists()


def test_live_api_reports_setup_job_and_adds_only_a_ready_checkpoint(tmp_path, assets, monkeypatch):
    model, archive = assets
    provision = fish.install

    def install_with_local_runtime(store, model_path, progress, *, cancelled):
        return provision(store, model_path or str(model), progress, runtime_archive=archive, cancelled=cancelled)

    monkeypatch.setattr(fish, 'install', install_with_local_runtime)
    monkeypatch.setattr('mymio_heart.app.runtime_capabilities', lambda *_: {
        'engine_available': False, 'device': 'cpu', 'training_available': False, 'message': 'OmniVoice missing.'})
    monkeypatch.setattr('mymio_heart.vulkan_backend.available_host_bytes', lambda: 4 * 1024**3)
    with TestClient(create_app(tmp_path / 'library')) as client:
        assert client.get('/api/health').json()['engine_available'] is False
        assert client.get('/api/fish-drama3/status').json()['available'] is False
        assert fish.CHECKPOINT_ID not in {row['id'] for row in client.get('/api/checkpoints').json()}
        reply = client.post(f'/api/checkpoints/{fish.CHECKPOINT_ID}/download')
        assert reply.status_code == 202
        assert reply.json()['kind'] == f'download:{fish.CHECKPOINT_ID}'
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            job = client.get(f"/api/jobs/{reply.json()['id']}")
            assert job.status_code == 200
            result = job.json()
            if result['status'] in ('complete', 'failed', 'cancelled'):
                break
            time.sleep(.01)
        assert result['status'] == 'complete', result
        assert result['result'] == {'checkpoint_id': fish.CHECKPOINT_ID}
        status = client.get('/api/fish-drama3/status').json()
        assert status['available'] is True and status['can_start'] is False
        assert '6 GB' in status['memory_message']
        health = client.get('/api/health').json()
        assert health['engine_available'] and health['fish_drama3_available']
        assert not health['omnivoice_available'] and not health['training_available']
        assert health['device'] == 'vulkan'
        check = next(row for row in client.get('/api/checkpoints').json() if row['id'] == fish.CHECKPOINT_ID)
        assert check['availability'] == 'ready' and not check['downloadable']
        assert model.samefile(fish.ready_assets(client.app.state.store)['weights'])


def test_fish_setup_stop_keeps_the_job_owned_until_it_can_be_resumed(tmp_path, monkeypatch):
    monkeypatch.setattr(fish, 'supported_platform', lambda: True)
    started = threading.Event()
    stopped = threading.Event()
    finish = threading.Event()
    attempts = []

    def install(store, model_path, progress, *, cancelled):
        attempts.append(model_path)
        if len(attempts) == 1:
            progress('transfer', 'Downloading.', 20)
            started.set()
            assert cancelled.wait(5)
            stopped.set()
            assert finish.wait(5)
            raise InterruptedError

    monkeypatch.setattr(fish, 'install', install)
    with TestClient(create_app(tmp_path)) as client:
        identifier = client.post('/api/fish-drama3/install', json={}).json()['id']
        assert started.wait(5)
        stop = client.post(f'/api/jobs/{identifier}/cancel').json()
        try:
            assert stop['stage'] == 'stopping' and stopped.wait(5)
            assert client.post('/api/fish-drama3/install', json={}).json()['id'] == identifier
        finally:
            finish.set()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if client.get(f'/api/jobs/{identifier}').json()['status'] == 'cancelled':
                break
            time.sleep(.01)
        else:
            pytest.fail('Fish setup did not report the completed stop.')
        retry = client.post('/api/fish-drama3/install', json={}).json()
        assert retry['id'] != identifier

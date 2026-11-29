import base64
import hashlib
import time
import zipfile

import pytest
from fastapi.testclient import TestClient

from mymio_heart import chat, chat_runtime, chat_vulkan_runtime as vulkan
from mymio_heart.app import create_app


@pytest.fixture
def package(tmp_path, monkeypatch):
    wheel = tmp_path/'fixture.whl'
    contents = b'version = "0.3.36"'
    digest = base64.urlsafe_b64encode(hashlib.sha256(contents).digest()).decode().rstrip('=')
    with zipfile.ZipFile(wheel, 'w') as archive:
        archive.writestr('llama_cpp/__init__.py', contents)
        archive.writestr('llama_cpp_python-0.3.36.dist-info/RECORD', f'llama_cpp/__init__.py,sha256={digest},{len(contents)}\n')
    data = wheel.read_bytes()
    monkeypatch.setattr(vulkan, 'SIZE', len(data))
    monkeypatch.setattr(vulkan, 'SHA256', hashlib.sha256(data).hexdigest())
    monkeypatch.setattr(vulkan, 'supported_platform', lambda: True)
    monkeypatch.setattr(chat, '_managed_environment', lambda: True)
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (True, '0.3.36'))

    def download(url, destination, size, digest, cancel, progress):
        assert url == vulkan.URL and size == len(data) and digest == vulkan.SHA256
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(data)
        progress(100)

    monkeypatch.setattr(chat, '_download', download)
    return data


def devices(active=False):
    return {'cpu_name': 'CPU fixture', 'offload': active, 'registry_available': True,
            'gpus': [{'id': 'vulkan', 'name': 'Vulkan0', 'description': 'Radeon fixture'}] if active else []}


def run_install(client):
    response = client.post('/api/settings/model-memory/ai-devices/install-vulkan')
    assert response.status_code == 202, response.text
    job_id = response.json()['id']
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        job = client.get(f'/api/jobs/{job_id}').json()
        if job['status'] not in ('queued', 'running'):
            return job
        time.sleep(.02)
    pytest.fail('Vulkan verification did not finish.')


def test_verified_isolated_package_enables_only_vulkan_without_saving_preference(tmp_path, monkeypatch, package):
    probed = []

    def probe(runtime=None, **_):
        probed.append(runtime)
        if runtime:
            assert (runtime/'llama_cpp'/'__init__.py').is_file()
        return devices(active=runtime is not None)

    monkeypatch.setattr(chat_runtime, 'probe_hardware', probe)
    with TestClient(create_app(tmp_path)) as client:
        wizard_status = '/api/settings/model-memory/ai-devices/vulkan'
        initial = client.get(wizard_status).json()
        assert initial['installable'] and initial['state'] == 'not_installed'
        assert probed == []
        options = client.get('/api/settings/model-memory/ai-devices').json()
        assert options['optional_vulkan']['installable'] and not options['optional_vulkan']['available']
        installed = run_install(client)
        assert installed['status'] == 'complete', installed
        prior_probe_count = len(probed)
        prepared = client.get(wizard_status).json()
        assert prepared['installed'] and not prepared['available'] and prepared['state'] == 'installed'
        assert prepared['job']['id'] == installed['id']
        assert len(probed) == prior_probe_count
        ready = client.get('/api/settings/model-memory/ai-devices').json()
        assert ready['requested_device'] == 'auto' and ready['effective_device'] == 'cpu'
        assert ready['optional_vulkan']['available'] and ready['optional_vulkan']['job']['id'] == installed['id']
        choices = {item['id']: item for item in ready['gpu_backends']}
        assert choices['vulkan']['devices'][0]['description'] == 'Radeon fixture'
        assert not choices['cuda']['available']
        installed_path = vulkan.runtime_path(tmp_path)
        assert installed_path and installed_path.is_relative_to(tmp_path)
        unexpected = installed_path/'llama_cpp'/'unexpected.dll'
        unexpected.write_bytes(b'Not included in the original wheel.')
        assert vulkan.runtime_path(tmp_path) is None
        unexpected.unlink()
        (installed_path/'llama_cpp'/'__init__.py').write_bytes(b'version = "9.99"')
        assert vulkan.runtime_path(tmp_path) is None


def test_setup_status_explains_missing_cpu_runtime_without_launching_gpu_probe(tmp_path, monkeypatch, package):
    monkeypatch.setattr(chat, '_runtime_installed', lambda: (False, None))
    monkeypatch.setattr(chat_runtime, 'probe_hardware', lambda *args, **kwargs: pytest.fail('Setup status ran a GPU probe'))
    with TestClient(create_app(tmp_path)) as client:
        result = client.get('/api/settings/model-memory/ai-devices/vulkan')
        assert result.status_code == 200
        status = result.json()
        assert status['supported'] and not status['installable'] and status['state'] == 'base_missing'
        assert 'Install the regular local AI runtime' in status['message']


def test_no_gpu_retains_pinned_download_without_publishing_package(tmp_path, monkeypatch, package):
    monkeypatch.setattr(chat_runtime, 'probe_hardware', lambda *args, **kw: devices())
    with TestClient(create_app(tmp_path)) as client:
        failed = run_install(client)
        assert failed['status'] == 'failed' and 'No compatible Vulkan device' in failed['message']
        options = client.get('/api/settings/model-memory/ai-devices').json()['optional_vulkan']
        assert options['job']['id'] == failed['id'] and not options['installed']
        assert (tmp_path/'chat'/'vulkan-runtime'/vulkan.FILENAME).read_bytes() == package

"""Explicit, isolated installation of the local voice-import tools and assets.

GET readiness never installs packages, imports native models or contacts a host.
Only a selected install job mutates the owned runtime/models directories.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

from fastapi import HTTPException

from .storage import new_id
from .voice_import_models import MODELS, BASELINE_MODELS, catalog, model_directory, model_ready

PACKAGES = (
    'yt-dlp[default]==2026.10.26', 'onnxruntime==1.31.1', 'sherpa-onnx==2.0.1',
    'faster-whisper==1.2.1', 'numpy==2.3.5', 'scipy==1.16.3',
    'soundfile==0.14.0', 'huggingface_hub==2.4.0',
)
PACKAGE_MODULES = ('yt_dlp', 'onnxruntime', 'sherpa_onnx', 'faster_whisper', 'numpy', 'scipy', 'soundfile')
DOWNLOADER_BUNDLED = '2026.10.26'
DOWNLOADER_VERSION = '2026.11.23'
DOWNLOADER_EJS = '0.8.0'
DOWNLOADER_WHEELS = (
    ('yt_dlp', DOWNLOADER_VERSION, '30/1e/f4bf64ca733135e609696c6df77a6c22c6d4909b6e293e4563ae51ea335c',
        'e9188e0c559905f7ee05acc1ba0b6fb3f310e7565bf6dea5f62b5300e0775e35'),
    ('yt_dlp_ejs', DOWNLOADER_EJS, 'e3/bd/520769863744b669440a924271a6159ddd82ad5ae26b4ac4d4b69e9f8d44',
        '79300e5fca7f937a1eeede11f0456862c1b41107ce1d726871e0207424f4bdb4'),
)
_controls = {}
_guard = threading.RLock()


def _now():
    return datetime.now(timezone.utc).isoformat()


def runtime_directory(store):
    return Path(store.root) / 'voice-import' / 'runtime'


def runtime_python(store):
    folder = runtime_directory(store)
    result = folder / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')
    if not result.is_file():
        raise ValueError('Install the selected local import tools in the Source step first.')
    return result


def _receipt(store):
    try:
        data = json.loads((runtime_directory(store) / 'installed.json').read_text('utf-8'))
        if not isinstance(data, dict):
            return None
        python = runtime_python(store)
        return data if data.get('packages') == list(PACKAGES) and data.get('python_size') == python.stat().st_size else None
    except (OSError, ValueError, TypeError):
        return None


def runtime_installed(store):
    return _receipt(store) is not None


def _downloader_root(store):
    return Path(store.root) / 'voice-import' / 'downloaders'


def _downloader_pack(store):
    folder = _downloader_root(store) / DOWNLOADER_VERSION
    return folder, folder / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')


def _verified_downloader(store):
    folder, python = _downloader_pack(store)
    try:
        receipt = json.loads((folder / 'installed.json').read_text('utf-8'))
        if receipt == {'version': DOWNLOADER_VERSION, 'ejs': DOWNLOADER_EJS, 'python_size': python.stat().st_size}:
            return python
    except (OSError, TypeError, ValueError):
        pass
    return None


def downloader_status(store):
    installed = _verified_downloader(store) is not None
    try:
        selected = json.loads((_downloader_root(store) / 'active.json').read_text('utf-8')) == DOWNLOADER_VERSION
    except (OSError, ValueError):
        selected = False
    return {'version': DOWNLOADER_VERSION if installed and selected else DOWNLOADER_BUNDLED,
            'available_version': DOWNLOADER_VERSION, 'update_installed': installed}


def downloader_python(store):
    if downloader_status(store)['version'] == DOWNLOADER_VERSION:
        return _downloader_pack(store)[1]
    return runtime_python(store)


def select_bundled_downloader(store):
    from .voice_import_source import atomic_json
    with _guard:
        if any(value['root'] == str(store.root.resolve()) and value.get('downloader') and not value['task'].done()
               for value in _controls.values()):
            raise HTTPException(409, 'Wait for the downloader update to finish, or stop it first.')
        root = _downloader_root(store)
        root.mkdir(parents=True, exist_ok=True)
        atomic_json(root / 'active.json', DOWNLOADER_BUNDLED)
    return downloader_status(store)


async def ensure_downloader(store, control, progress):
    from .voice_import_source import atomic_json
    folder, python = _downloader_pack(store)
    folder.mkdir(parents=True, exist_ok=True)
    if _verified_downloader(store) is None:
        if not python.is_file():
            executable = Path(sys.executable)
            if executable.name.casefold() == 'pythonw.exe':
                executable = executable.with_name('python.exe')
            await _process([executable, '-m', 'venv', folder], control, timeout=120)
        progress('Downloading the verified YouTube tools', None)
        wheels = [f'https://files.pythonhosted.org/packages/{path}/{name}-{version}-py3-none-any.whl#sha256={digest}'
                  for name, version, path, digest in DOWNLOADER_WHEELS]
        await _process([python, '-m', 'pip', 'install', '--disable-pip-version-check', '--only-binary=:all:',
                        '--require-hashes', '--no-deps', '--force-reinstall', *wheels], control, timeout=240)
        progress('Checking the downloader and JavaScript components', None)
        probe = ('import importlib.metadata as m; import yt_dlp; import yt_dlp_ejs; '
                 f'assert m.version("yt-dlp") == {DOWNLOADER_VERSION!r}; '
                 f'assert m.version("yt-dlp-ejs") == {DOWNLOADER_EJS!r}')
        await _process([python, '-X', 'utf8', '-c', probe], control, timeout=30)
        await _process([python, '-m', 'yt_dlp', '--ignore-config', '--version'], control, timeout=30)
        if control['cancel'].is_set():
            raise InterruptedError('The downloader update was stopped.')
        atomic_json(folder / 'installed.json', {'version': DOWNLOADER_VERSION, 'ejs': DOWNLOADER_EJS,
                    'python_size': python.stat().st_size})
    if control['cancel'].is_set():
        raise InterruptedError('The downloader update was stopped.')
    atomic_json(folder.parent / 'active.json', DOWNLOADER_VERSION)


def status(store, *, verify_hash=True):
    installed = runtime_installed(store)
    with _guard:
        installing = any(value['root'] == str(Path(store.root).resolve()) and not value.get('downloader') and not value['task'].done()
                         for value in _controls.values())
    models = [{**row, 'description': row.get('reason', ''), 'bytes': row['size_bytes']}
              for row in catalog(store.root, verify_hash=verify_hash)]
    baseline = all(row['ready'] for row in models if row['id'] in BASELINE_MODELS)
    return {'ready': installed and baseline, 'python_ready': installed, 'packages_ready': installed,
            'installing': installing, 'models': models, 'baseline_model_ids': list(BASELINE_MODELS),
            'issues': ([] if installed else ['Install the local CPU import tools.']) +
                      ([] if baseline else ['Choose and download the required speech, sound-event, speaker and transcription models.']),
            'network_required_for_analysis': False, 'cpu_only': True, 'downloader': downloader_status(store)}


def _env():
    value = dict(os.environ)
    value.update(PYTHONUTF8='1', PYTHONIOENCODING='utf-8', PIP_NO_INPUT='1',
                 CUDA_VISIBLE_DEVICES='', HF_HUB_DISABLE_TELEMETRY='1',
                 OMP_NUM_THREADS='2', MKL_NUM_THREADS='2', OPENBLAS_NUM_THREADS='2')
    # The app's module path is added only to the inference worker, never pip.
    value.pop('PYTHONPATH', None)
    return value


def _blocking_process(command, control, timeout, env):
    # Popen in an owned thread also works under Windows SelectorEventLoop;
    # asyncio subprocess transports are not available in that server policy.
    with tempfile.TemporaryFile() as output:
        process = subprocess.Popen(list(map(str, command)), stdin=subprocess.DEVNULL,
            stdout=output, stderr=subprocess.STDOUT, env=env or _env(),
            **({'creationflags': subprocess.CREATE_NO_WINDOW} if os.name == 'nt' else {'start_new_session': True}))
        control['process'] = process
        try:
            deadline = time.monotonic() + timeout
            while process.poll() is None:
                if control['cancel'].is_set():
                    raise InterruptedError('Installation cancelled.')
                if time.monotonic() > deadline:
                    raise TimeoutError('The local tool installation exceeded its time limit. Retry the selected installation.')
                if output.seek(0, 2) > 8 * 1024 * 1024:
                    raise RuntimeError('The installer produced too much diagnostic output. Retry the selected tool setup.')
                time.sleep(.1)
            if control['cancel'].is_set():
                raise InterruptedError('Installation cancelled.')
            output.seek(0, 2)
            output.seek(max(0, output.tell() - 32768))
            tail = output.read(32768)
            if process.returncode:
                from .voice_import_source import MediaToolError
                raise MediaToolError('runtime_install_failed',
                    'The local import tools could not be installed or loaded. Check free space and the Windows Visual C++ runtime, then retry.',
                    tail.decode('utf-8', errors='replace'), process.returncode)
            return tail
        finally:
            if process.poll() is None:
                if os.name == 'nt':
                    subprocess.run(['taskkill.exe', '/PID', str(process.pid), '/T', '/F'],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15,
                        creationflags=subprocess.CREATE_NO_WINDOW)
                else:
                    import signal
                    try:
                        os.killpg(process.pid, signal.SIGTERM)
                    except ProcessLookupError:
                        pass
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)
            control['process'] = None


async def _process(command, control, *, timeout=1200, env=None):
    worker = asyncio.create_task(asyncio.to_thread(_blocking_process, command, control, timeout, env))
    interrupted = False
    while True:
        try:
            result = await asyncio.shield(worker)
            break
        except asyncio.CancelledError:
            interrupted = True
            control['cancel'].set()
            if worker.done():
                try:
                    worker.result()
                except BaseException:
                    pass
                raise
        except Exception:
            if interrupted:
                raise asyncio.CancelledError
            raise
    if interrupted:
        raise asyncio.CancelledError
    return result


async def ensure_runtime(store, control, progress=lambda *args, **kwargs: None):
    folder = runtime_directory(store)
    folder.parent.mkdir(parents=True, exist_ok=True)
    if _receipt(store) is not None:
        return runtime_python(store)
    python = folder / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')
    if not python.is_file():
        progress('Creating a separate CPU import environment', None)
        executable = Path(sys.executable)
        if executable.name.casefold() == 'pythonw.exe':
            executable = executable.with_name('python.exe')
        await _process([executable, '-m', 'venv', folder], control, timeout=120)
    progress('Installing local CPU import tools', None)
    await _process([python, '-m', 'pip', 'install', '--disable-pip-version-check', '--only-binary=:all:',
                    '--report', folder / 'package-install.json', *PACKAGES], control)
    progress('Checking the CPU runtime', None)
    probe = 'import ' + ','.join(PACKAGE_MODULES) + ';import onnxruntime as o;assert "CPUExecutionProvider" in o.get_available_providers()'
    await _process([python, '-X', 'utf8', '-c', probe], control, timeout=90)
    receipt = {'packages': list(PACKAGES), 'python_size': python.stat().st_size, 'verified_at': _now(),
               'modules': list(PACKAGE_MODULES), 'provider': 'CPUExecutionProvider'}
    partial = folder / 'installed.json.tmp'
    partial.write_text(json.dumps(receipt, indent=2), 'utf-8')
    partial.replace(folder / 'installed.json')
    return python


def download_models(store, identifiers, cancelled=None, progress=lambda *args, **kwargs: None):
    """Exact-size and SHA-256-checked, atomic downloads; no unpinned code execution."""
    cancelled = cancelled or threading.Event()
    identifiers = tuple(dict.fromkeys(identifiers))
    if not identifiers or any(identifier not in MODELS for identifier in identifiers):
        raise ValueError('Select at least one listed local import model.')
    total = sum(asset['size_bytes'] for identifier in identifiers for asset in MODELS[identifier]['assets'])
    done = 0
    for identifier in identifiers:
        folder = model_directory(store.root, identifier)
        folder.mkdir(parents=True, exist_ok=True)
        for asset in MODELS[identifier]['assets']:
            if cancelled.is_set():
                raise InterruptedError('Installation cancelled.')
            path = folder / asset['name']
            if path.is_file() and path.stat().st_size == asset['size_bytes']:
                hasher = hashlib.sha256()
                with path.open('rb') as stream:
                    while packet := stream.read(1024 * 1024):
                        if cancelled.is_set():
                            raise InterruptedError('Installation cancelled.')
                        hasher.update(packet)
                if hasher.hexdigest() == asset['sha256']:
                    done += asset['size_bytes']
                    progress(f'{MODELS[identifier]["name"]}: verified', done / total * 100, done, total)
                    continue
            partial = path.with_name(path.name + '.part')
            # A Studio speech model may be several GB and live on a separate volume.
            # Check that volume only when an asset actually needs downloading.
            required = asset['size_bytes'] + 128 * 1024**2
            if shutil.disk_usage(folder.resolve()).free < required:
                raise ValueError(f'{MODELS[identifier]["name"]} needs {required / 1024**3:.2f} GiB of free space '
                                 'on the model drive. Free space and retry. Verified files were kept.')
            try:
                digest, written = hashlib.sha256(), 0
                request = urllib.request.Request(asset['url'], headers={'User-Agent': 'Mymio-local-voice-import/1'})
                with urllib.request.urlopen(request, timeout=30) as response, partial.open('wb') as output:
                    while packet := response.read(256 * 1024):
                        if cancelled.is_set():
                            raise InterruptedError('Installation cancelled.')
                        written += len(packet)
                        if written > asset['size_bytes']:
                            raise ValueError('A downloaded model exceeded its verified size. Retry later.')
                        digest.update(packet)
                        output.write(packet)
                        progress(f'Downloading {MODELS[identifier]["name"]}', (done + written) / total * 100, done + written, total)
                if written != asset['size_bytes'] or digest.hexdigest() != asset['sha256']:
                    raise ValueError('A model failed its integrity check. The previous model was kept; retry the download.')
                partial.replace(path)
            finally:
                partial.unlink(missing_ok=True)
            done += asset['size_bytes']


def _update(application, item, **changes):
    with application.state.store.lock:
        item.update(changes, updated_at=_now())
        application.state.store.save()
    identifier = item.get('operation_id')
    if identifier:
        from .observability import get_observer
        observer = get_observer(application.state.store)
        if item['status'] in ('complete', 'failed', 'cancelled'):
            observer.finish(identifier, item['status'], message=item['message'])
        else:
            observer.update(identifier, status='running', stage=item['message'], progress=item.get('progress'),
                            progress_basis='bytes' if item.get('progress') is not None else 'unknown')


async def start_install(application, model_ids, *, downloader=False):
    identifiers = list(dict.fromkeys(model_ids))
    if len(identifiers) > len(MODELS) or any(value not in MODELS for value in identifiers):
        raise HTTPException(422, 'Select the local import models you want to install.')
    store = application.state.store
    manager = getattr(application.state, 'voice_import', None)
    if not downloader and manager is not None and any(not task.done() for task in manager.tasks.values()):
        raise HTTPException(409, 'Finish or cancel the current import before changing its local analysis tools.')
    root = str(store.root.resolve())
    with _guard:
        previous = next((value for value in _controls.values() if value['root'] == root
                         and bool(value.get('downloader')) == downloader and not value['task'].done()), None)
        if previous is not None:
            return previous['job']
    item = {'id': new_id(), 'kind': 'voice-import:downloader' if downloader else 'voice-import:install',
            'status': 'queued', 'progress': None, 'message': 'Waiting to update the YouTube downloader.' if downloader else
            'Waiting to install the selected local CPU tools and models.', 'created_at': _now()}
    from .observability import get_observer
    item['operation_id'] = get_observer(store).start('download', 'YouTube downloader' if downloader else
        'Local voice-import tools', status='queued', stage='Waiting')
    store.add('jobs', item)
    control = {'root': root, 'cancel': threading.Event(), 'process': None, 'job': item, 'task': None, 'downloader': downloader}
    loop = asyncio.get_running_loop()
    async def run():
        from .observability import observe
        last = [0.0]
        def progress(stage, percentage, completed=None, total=None):
            now = time.monotonic()
            if now - last[0] < .2 and percentage is not None and percentage < 100:
                return
            last[0] = now
            def apply():
                if item['status'] in ('queued', 'running'):
                    _update(application, item, status='running', progress=percentage, message=stage)
            loop.call_soon_threadsafe(apply)
        try:
            if downloader:
                _update(application, item, status='running', message='Preparing the YouTube downloader update.')
                await ensure_downloader(store, control, progress)
                _update(application, item, status='complete', progress=100, message='YouTube downloader is ready.',
                        result=downloader_status(store))
                return
            _update(application, item, status='running', message='Preparing the selected CPU import tools.')
            await ensure_runtime(store, control, progress)
            if identifiers:
                await asyncio.to_thread(download_models, store, identifiers, control['cancel'], progress)
                progress('Testing the selected models on CPU', None)
                await verify_models(store, identifiers, control)
            if control['cancel'].is_set():
                raise asyncio.CancelledError
            _update(application, item, status='complete', progress=100, message='Selected import tools and models are ready.',
                    result={'model_ids': identifiers})
            observe(store, category='system', event='voice_import_tools_ready', message='Selected local voice-import tools are installed.',
                    details={'model_count': len(identifiers)})
        except (asyncio.CancelledError, InterruptedError):
            _update(application, item, status='cancelled', progress=None, message='Downloader update stopped.' if downloader
                else 'Import tool installation cancelled. Verified files were kept.')
        except Exception as error:
            message = str(error) if isinstance(error, (ValueError, RuntimeError, TimeoutError)) else 'Installation failed. Check the connection and free space, then retry.'
            _update(application, item, status='failed', progress=None, message=message[:500])
    control['task'] = asyncio.create_task(run())
    with _guard:
        _controls[item['id']] = control
    return item


async def prepare_for_import(application, model_ids, cancelled, progress, *, import_id, import_limit=None):
    """Install selected prerequisites under an explicitly authorised import job.

    The parent import owns cancellation/progress. Registering the same control
    prevents a separate settings install from replacing its environment mid-run.
    No extra global preferences or fake human-review receipts are written.
    """
    from .request_receipts import owned_thread
    identifiers = list(dict.fromkeys(model_ids))
    if any(identifier not in MODELS for identifier in identifiers):
        raise ValueError('Choose listed local import models.')
    root = str(application.state.store.root.resolve())
    key = 'import:' + str(import_id)
    with _guard:
        if any(value['root'] == root and not value.get('downloader') and not value['task'].done() for value in _controls.values()):
            raise HTTPException(409, 'Another tool installation is still running. Wait for it before preparing this import.')
        control = {'root': root, 'cancel': cancelled, 'process': None,
                   'task': asyncio.current_task(), 'job': {'id': key, 'kind': 'voice-import:prepare'}}
        _controls[key] = control
    try:
        await ensure_runtime(application.state.store, control, progress)
        if identifiers:
            await owned_thread(download_models, application.state.store, identifiers, cancelled, progress)
            await verify_models(application.state.store, identifiers, control, import_limit=import_limit)
        if cancelled.is_set():
            raise InterruptedError('The import was cancelled while preparing its tools.')
    finally:
        with _guard:
            _controls.pop(key, None)


async def cancel_install(application, job_id):
    with _guard:
        control = _controls.get(job_id)
    if control is None or control['root'] != str(application.state.store.root.resolve()):
        raise HTTPException(404, 'This import tool installation is no longer running.')
    if control['task'].done():
        return control['job']
    control['cancel'].set()
    _update(application, control['job'], status='cancelling', message='Stopping the owned import tool installation.')
    await asyncio.shield(control['task'])
    return control['job']


async def close_installs(application):
    with _guard:
        values = [value for value in _controls.values() if value['root'] == str(application.state.store.root.resolve())]
    for value in values:
        value['cancel'].set()
    if values:
        await asyncio.gather(*(value['task'] for value in values), return_exceptions=True)
    with _guard:
        for key, value in list(_controls.items()):
            if value in values:
                _controls.pop(key, None)


async def verify_models(store, identifiers, control, *, import_limit=None):
    """A selected installation is ready only after native CPU loading/inference."""
    from .audio_hardware import DEFAULT_THREADS, threads_for, worker_threads

    folder = runtime_directory(store)
    identifier = new_id()
    request, result = folder / (identifier + '.request.json'), folder / (identifier + '.result.json')
    limit = min(DEFAULT_THREADS, worker_threads(import_limit))
    request.write_text(json.dumps({'action': 'validate', 'store_root': str(store.root), 'model_ids': list(identifiers),
        'options': {'cpu_threads': threads_for(store, import_limit=limit)}}), 'utf-8')
    env = {**_env(), 'PYTHONPATH': str(Path(__file__).resolve().parents[1]),
           'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1'}
    try:
        await _process([runtime_python(store), '-X', 'utf8', '-m', 'mymio_heart.voice_import_worker',
                        '--request', request, '--result', result], control, timeout=180, env=env)
        checked = json.loads(result.read_text('utf-8'))
        if not checked.get('passed'):
            raise ValueError('The selected import models did not pass their local CPU check. Repair those models and retry.')
        receipt = {'model_ids': list(identifiers), 'verified_at': _now(), 'checks': checked.get('checks', [])}
        (folder / 'model-checks.json').write_text(json.dumps(receipt, indent=2), 'utf-8')
        return checked
    finally:
        request.unlink(missing_ok=True)
        result.unlink(missing_ok=True)

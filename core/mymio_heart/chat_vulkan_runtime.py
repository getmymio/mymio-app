"""On-demand, isolated Windows Vulkan build for the local GGUF worker."""
from __future__ import annotations

import base64
import csv
from functools import lru_cache
import io
import os
from pathlib import Path, PurePosixPath
import shutil
import struct
import tempfile
import zipfile

from fastapi import APIRouter, HTTPException, Request

from .asset_integrity import FileVerifier
from .chat_hardware import available_backend_ids
from .request_receipts import owned_thread

router = APIRouter(prefix='/api/settings/model-memory/ai-devices', tags=['Local AI hardware'])
KIND = 'chat:runtime-vulkan'
VERSION = '0.3.36'
RELEASE = 'https://github.com/abetlen/llama-cpp-python/releases/tag/v0.3.36-vulkan'
FILENAME = 'llama_cpp_python-0.3.36-py3-none-win_amd64.whl'
URL = f'https://github.com/abetlen/llama-cpp-python/releases/download/v{VERSION}-vulkan/{FILENAME}'
SIZE = 42_052_135
SHA256 = 'b3d58d70e9fa6216f3d1919bb6141a98eb22eb889e14a44d080dd250e969fab4'
_MAX_EXTRACTED = 350 * 1024**2
_PACKAGE_ROOTS = {'llama_cpp', 'llama_cpp_python.libs', 'llama_cpp.libs'}
_verifier = FileVerifier(capacity=512)


def supported_platform():
    return os.name == 'nt' and struct.calcsize('P') == 8 and os.environ.get('PROCESSOR_ARCHITECTURE', '').lower() in ('amd64', 'x86_64')


def _root(workspace):
    folder = Path(workspace).resolve()/'chat'/'vulkan-runtime'
    if folder.resolve() != folder:
        raise ValueError('The optional AI runtime must stay inside the workspace.')
    return folder


@lru_cache(maxsize=8)
def _members(archive, fingerprint):
    """Read extraction records from the hash-verified official wheel."""
    with zipfile.ZipFile(archive) as package:
        index = {entry.filename: entry for entry in package.infolist() if not entry.is_dir()}
        record = next(name for name in index if name.endswith('.dist-info/RECORD'))
        if index[record].file_size > 128 * 1024:
            raise ValueError('The Vulkan wheel record is oversized.')
        rows = []
        with package.open(record) as stream:
            for row in csv.reader(io.TextIOWrapper(stream, encoding='utf-8', newline='')):
                name, digest, size = row
                path = PurePosixPath(name)
                if not path.parts or path.parts[0] not in _PACKAGE_ROOTS:
                    continue
                if path.as_posix() != name or '..' in path.parts or any(':' in piece or '\\' in piece for piece in path.parts):
                    raise ValueError('The Vulkan wheel contains an invalid runtime path.')
                if name not in index or not digest.startswith('sha256=') or int(size) != index[name].file_size:
                    raise ValueError('The Vulkan wheel runtime record is invalid.')
                encoded = digest.removeprefix('sha256=')
                checksum = base64.urlsafe_b64decode(encoded + '=' * (-len(encoded) % 4)).hex()
                if len(checksum) != 64:
                    raise ValueError('The Vulkan wheel runtime digest is invalid.')
                rows.append((name, int(size), checksum))
        names = {row[0] for row in rows}
        if ('llama_cpp/__init__.py' not in names or len(names) != len(rows) or len(rows) > 256
                or sum(row[1] for row in rows) > _MAX_EXTRACTED):
            raise ValueError('The Vulkan wheel runtime files are invalid.')
        return tuple(rows)


def _verified_members(archive):
    if archive.resolve() != archive or not _verifier.matches(archive, SIZE, SHA256):
        raise ValueError('The official Vulkan wheel is missing or failed its integrity check.')
    stat = archive.stat()
    return _members(archive, (stat.st_size, stat.st_ino, stat.st_mtime_ns, stat.st_ctime_ns, SHA256))


def runtime_path(workspace):
    if not supported_platform():
        return None
    try:
        root = _root(workspace)
        target = root/'package'
        if not target.is_dir() or target.resolve() != target:
            return None
        rows = _verified_members(root/FILENAME)
        names = {row[0] for row in rows}
        for path in target.rglob('*'):
            if path.resolve() != path or (path.is_file() and path.relative_to(target).as_posix() not in names):
                return None
        for name, size, digest in rows:
            path = target/name
            if not _verifier.matches(path, size, digest):
                return None
        return target
    except (OSError, ValueError, zipfile.BadZipFile, StopIteration):
        return None


def overview(store, package, devices, *, checked=True):
    from .chat import _managed_environment, _runtime_installed

    platform_ready = supported_platform() and _managed_environment()
    base_ready = _runtime_installed()[0] if platform_ready else False
    available = bool(base_ready and devices and 'vulkan' in available_backend_ids(devices))
    with store.lock:
        job = next((dict(item) for item in reversed(store.data.get('jobs', [])) if item.get('kind') == KIND), None)
    if available:
        state, message = 'ready', 'Vulkan local AI is ready. Choose Vulkan as the AI processor to use it.'
    elif platform_ready and not base_ready:
        state, message = 'base_missing', 'Install the regular local AI runtime in Setup before preparing Vulkan.'
    elif package and not checked:
        state, message = 'installed', 'Vulkan AI runtime already installed. Check the device before choosing Vulkan.'
    elif package:
        state, message = 'unavailable', 'The Vulkan runtime is installed, but no compatible Vulkan device could be verified. Check your graphics driver or use CPU.'
    elif platform_ready:
        state, message = 'not_installed', 'Prepare the optional Vulkan runtime for local AI on supported AMD, Intel or NVIDIA graphics. Your current runtime and settings stay available.'
    else:
        state, message = 'unsupported', 'The managed Vulkan runtime is available in Mymio on Windows x64. Use an installed supported runtime or CPU on this platform.'
    return {'supported': platform_ready, 'installable': platform_ready and base_ready, 'installed': package is not None,
            'available': available, 'state': state, 'message': message, 'size_bytes': SIZE, 'source_url': RELEASE, 'job': job}


def setup_status(store):
    return overview(store, runtime_path(store.root), None, checked=False)


@router.get('/vulkan')
async def get_setup_status(request: Request):
    return await owned_thread(setup_status, request.app.state.store)


def _install(store, job, cancel):
    from .chat import ChatCancelled, _download, _lock, _update_job
    from .chat_runtime import probe_hardware, unload_runtime

    root = _root(store.root)
    archive, target = root/FILENAME, root/'package'
    partial = archive.with_name(archive.name+'.part')
    if any(path.resolve() != path for path in (archive, target, partial)):
        raise RuntimeError('The optional AI runtime files must stay inside the workspace.')
    _download(URL, archive, SIZE, SHA256, cancel,
              lambda percent: _update_job(store, job, progress=percent * .85, message='Downloading the verified Vulkan runtime for local AI.'))
    _update_job(store, job, progress=None, message='Checking the Vulkan package and local graphics device.')
    rows = _verified_members(archive)
    if shutil.disk_usage(root).free < sum(row[1] for row in rows) + 64 * 1024**2:
        raise RuntimeError('Free more space on the workspace drive, then retry Vulkan setup.')
    with tempfile.TemporaryDirectory(prefix='stage-', dir=root) as temporary:
        staging = Path(temporary).resolve()
        if staging.parent != root:
            raise RuntimeError('The optional runtime staging folder could not be verified.')
        candidate = staging/'package'
        backup = staging/'previous'
        with zipfile.ZipFile(archive) as package:
            for name, size, digest in rows:
                if cancel.is_set():
                    raise ChatCancelled()
                path = candidate/name
                path.parent.mkdir(parents=True, exist_ok=True)
                with package.open(name) as source, path.open('xb') as output:
                    shutil.copyfileobj(source, output, length=1024 * 1024)
                if not _verifier.matches(path, size, digest):
                    raise RuntimeError('The extracted Vulkan runtime failed its integrity check.')
        detected = probe_hardware(candidate, refresh=True)
        if not detected or 'vulkan' not in available_backend_ids(detected):
            raise RuntimeError('No compatible Vulkan device was detected. Update your graphics driver and try again, or choose CPU. The verified download can be reused.')
        if cancel.is_set():
            raise ChatCancelled()
        mutex = _lock(store)
        if not mutex.acquire(blocking=False):
            raise RuntimeError('Local AI is busy. Pause active AI work and retry to finish Vulkan preparation.')
        try:
            if not unload_runtime(store):
                raise RuntimeError('Local AI is still using its model. Wait for it to finish and retry.')
            if target.exists():
                target.rename(backup)
            try:
                candidate.rename(target)
            except OSError:
                if backup.exists():
                    backup.rename(target)
                raise
        finally:
            mutex.release()
    return {'runtime_version': VERSION, 'backend': 'vulkan'}


@router.post('/install-vulkan', status_code=202)
async def install_vulkan(request: Request):
    from .chat import _job, _managed_environment, _runtime_installed, _start_job, _voice_training_active

    store = request.app.state.store
    if not supported_platform() or not _managed_environment():
        raise HTTPException(409, 'Open the installed Mymio app on Windows x64 to prepare this Vulkan runtime.')
    if not _runtime_installed()[0]:
        raise HTTPException(409, 'Install the regular local AI runtime in Setup before preparing Vulkan.')
    if _voice_training_active(store):
        raise HTTPException(409, 'Wait for voice training to finish before preparing the Vulkan runtime.')
    current = next((item for item in store.data.get('jobs', []) if item.get('kind') == KIND and item['status'] in ('queued', 'running')), None)
    if current:
        return current
    job = _job(store, KIND, 'Preparing the optional Vulkan runtime for local AI.')
    return _start_job(request, job, lambda cancel: _install(store, job, cancel))

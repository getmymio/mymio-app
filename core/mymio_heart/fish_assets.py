"""Install the pinned local Drama 3 checkpoint and its isolated Windows runtime."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import tempfile
import threading
import time
from urllib.request import Request, urlopen
import uuid
import zipfile

from .asset_integrity import FileVerifier


CHECKPOINT_ID = 'fish-drama3'
NAME = 'Fish Audio Drama 3'
ENGINE = 'fish_drama3'
REPO = 'Jmica/Drama-3-GGUF'
REVISION = '060acc8e5d9e5d16baf647c775dfe1a1438f5f35'
WEIGHT_FILE = 'drama-3-backbone-8bit-experts-Q2_K.gguf'
WEIGHT_BYTES = 17_053_647_360
WEIGHT_HASH = '5cb86588eff6404f4482830cfd3d69713f27115c02530a29f772535262fb7826'
RUNTIME_VERSION = '0.9.8'
ARCHIVE = 'audio-v0.9.8-bin-windows-x64-vulkan-portable.zip'
ARCHIVE_BYTES = 57_820_788
ARCHIVE_HASH = '555af5f016e8bd7a00ec1f5d804f641fe48b52e757e9273b7eecebf3a43c35d4'
RUNTIME_FILES = {
    'audiocpp_server.exe': (46524928, '010e7bd33e8dbef149fe9241463eea4956426f5a84489bd847985efb9f1a9252'),
    'ggml-base.dll': (692736, 'b9a36fc653a0f580a550da0b6110f2f469b3033d76898dc8acdd5ef169d8089e'),
    'ggml.dll': (66560, '49e6f48fcbf64c921f13877bbd5e999e56eb444e26a172faef273a1eaad863ba'),
    'ggml-vulkan.dll': (57687552, '84086e5bef767149d6bf71d146c402ea1e9c82ca187ca73fcce703b34cc457ce'),
    'ggml-cpu-alderlake.dll': (845824, '4de4627d6a9d3b31ec5d479499802105e8d262686ac80a797b57c7dea555a966'),
    'ggml-cpu-cannonlake.dll': (889856, '31c8a2a424292f094c70c5139d78e23d3457fddf3bc38ac513fadd28c52fb384'),
    'ggml-cpu-cascadelake.dll': (886784, '1f86ede78fd9a416ffcb110b7b38d39a2586c3d9eeb1802d21c60b21e29f1870'),
    'ggml-cpu-haswell.dll': (846848, '3cac24a2a76dc43a363b553591617944cbfc09e8870fcbd638c5c813aab95be1'),
    'ggml-cpu-icelake.dll': (886784, '0a9ae36aa07f50dff0405db4a5b0058bb001357eea7e078f295490f70eda5877'),
    'ggml-cpu-sandybridge.dll': (818176, '76307acde9d6b1f8cc17fa075c197c8bdfc389f513bf70d038f0caba85579920'),
    'ggml-cpu-skylakex.dll': (889856, '31a3d9fc6125f0c80c13c582cb7f2f1ce9980c181f1131b0070b26012d203b1c'),
    'ggml-cpu-sse42.dll': (804864, 'ab401cf0ec3ce4bc4956aadbd563f09c2a110bc527ccb5034c1281dd981a5c04'),
    'ggml-cpu-x64.dll': (806400, '017d44d7714c23452090ba0bda67281087d4625697594ae7ff94104b0a501766'),
    'msvcp140.dll': (557728, '0f885b509a685d2bbfa652fed26b5fb31d88fbdab0a978c641d1c7b8aa460aa9'),
    'msvcp140_1.dll': (35952, 'bfad5aef4c63a669e3c140655cdfdf395b6c979b400a447bd5dcb65ed8826c3d'),
    'msvcp140_2.dll': (280200, '3ea06f0ee098b4823cb79599df3780e7f23cce52c19aac31d2a0d47efe33a5e9'),
    'msvcp140_atomic_wait.dll': (50304, '640b2aefced484d0368eea5bdd06addd0658a3a70a49256e560d6923b404a479'),
    'msvcp140_codecvt_ids.dll': (31872, 'f2069a52880ec885ee7f0511186100eb7fada0411a2b4948fafea7735b878a18'),
    'vcomp140.dll': (193152, '55aba23cdcd6484fbb06f4155b8ca75adfce7a881f10afd0c49457165e677164'),
    'vcruntime140.dll': (124544, 'd5e4d9a3e835fa679450145d6a7d94e36573a509317111904d9b3712c30d9066'),
    'vcruntime140_1.dll': (49792, '1f2d41c4aa5db0bc33ebf7b66d72943a817d7ce6cbe880502a9403823633093f'),
    'vcruntime140_threads.dll': (38528, '219915cf20822f34d5e7c1fdd4e21ae7f3396881096c51036225fb8f84b47afa'),
}
LICENSE_URL = 'https://huggingface.co/fishaudio/drama-3/blob/main/LICENSE'
CODES = {'en': 'English', 'pl': 'Polish', 'de': 'German', 'fr': 'French', 'it': 'Italian', 'sv': 'Swedish', 'es': 'Spanish'}
_verify = FileVerifier()
_install_lock = threading.Lock()
_probe_lock = threading.Lock()
_vulkan_snapshot = None


def supported_platform():
    return (os.name == 'nt' and struct.calcsize('P') == 8
            and os.environ.get('PROCESSOR_ARCHITECTURE', '').casefold() in ('amd64', 'x86_64'))


def _root(store):
    return store.root / 'checkpoints' / CHECKPOINT_ID


def _receipt(store):
    try:
        data = json.loads((_root(store) / 'installation.json').read_text('utf-8'))
        if isinstance(data, dict) and data.get('weight_sha256') == WEIGHT_HASH:
            return data
    except (OSError, ValueError):
        pass
    return {}


def _identity(path):
    try:
        info = path.stat()
        if path.is_file():
            return [info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_ino, info.st_dev]
    except (OSError, ValueError):
        pass
    return None


def checkpoint_entry(store=None):
    entry = {'id': CHECKPOINT_ID, 'name': NAME, 'model': 'Drama3', 'engine': ENGINE,
             'repo': REPO, 'revision': REVISION, 'filename': WEIGHT_FILE,
             'files': [{'filename': WEIGHT_FILE, 'size_bytes': WEIGHT_BYTES, 'sha256': WEIGHT_HASH}],
             'languages': list(CODES.values()), 'language_codes': list(CODES),
             'source_url': f'https://huggingface.co/{REPO}', 'license': 'Fish Audio Community License 1.0'}
    if store is not None and (path := _receipt(store).get('model_path')):
        entry['path'] = path
    return entry


def checkpoint_fingerprint(checkpoint):
    path = Path(checkpoint['path']) if checkpoint.get('path') else None
    return ENGINE, REVISION, WEIGHT_HASH, str(path) if path else None, tuple(_identity(path) or ()) if path else ()


def _runtime(store, receipt):
    name = receipt.get('runtime')
    if not isinstance(name, str) or not re.fullmatch(rf'runtime-{re.escape(RUNTIME_VERSION)}-[a-f0-9]{{32}}', name):
        return None
    directory = _root(store) / name
    if directory.is_symlink() or not directory.is_dir():
        return None
    # A runtime with extra adjacent executable code cannot be trusted either.
    try:
        if any(path.name not in RUNTIME_FILES for path in directory.iterdir()):
            return None
    except OSError:
        return None
    return directory if all(not (directory / file).is_symlink() and _verify.matches(directory / file, *integrity)
                            for file, integrity in RUNTIME_FILES.items()) else None


def _model(receipt):
    value = receipt.get('model_path')
    identity = receipt.get('model_identity')
    if not isinstance(value, str) or not isinstance(identity, list) or not identity or identity[0] != WEIGHT_BYTES:
        return None
    path = Path(value)
    return path if path.is_absolute() and not path.is_symlink() and _identity(path) == identity else None


def _device_plan(store, runtime, *, refresh=False):
    from .vulkan_backend import device_selection

    if store.processing_device == 'cpu':
        return {'backend': 'cpu', 'requested_device': None, 'device_index': None, 'device_name': 'CPU',
                'device_message': 'Fish Audio uses CPU because CPU is selected in processing settings.', 'devices': []}
    devices = _vulkan_devices(runtime, refresh=refresh)
    preference, choice = device_selection(store, devices)
    if choice is None:
        reason = ('The selected Vulkan device is unavailable. Fish Audio uses CPU.' if preference is not None else
                  'No compatible Vulkan GPU was detected. Fish Audio uses CPU.')
        return {'backend': 'cpu', 'requested_device': preference, 'device_index': None, 'device_name': 'CPU',
                'device_message': reason, 'devices': devices}
    return {'backend': 'vulkan', 'requested_device': preference, 'device_index': choice['index'],
            'device_name': choice['description'], 'device_message': None, 'devices': devices}


def status(store, *, refresh_devices=False):
    platform_ready = supported_platform()
    receipt = _receipt(store)
    model = _model(receipt) if platform_ready else None
    runtime = _runtime(store, receipt) if model else None
    ready = model is not None and runtime is not None
    device = (_device_plan(store, runtime, refresh=refresh_devices) if ready else
              {'backend': None, 'requested_device': None, 'device_index': None, 'device_name': None,
               'device_message': None, 'devices': []})
    message = ('Fish Audio Drama 3 is ready. Choose it in My Voices.' if ready else
               'Install Fish Audio Drama 3 or use a matching GGUF file on this computer.' if platform_ready else
               'This Fish Audio Drama 3 installer supports Windows on Intel and AMD processors.')
    return {'available': ready, 'installed': ready, 'supported_platform': platform_ready, 'can_install': platform_ready,
            'message': message, 'download_bytes': WEIGHT_BYTES, **device,
            'installed_local_weights': model is not None}


def ready_assets(store):
    receipt = _receipt(store)
    model = _model(receipt) if supported_platform() else None
    runtime = _runtime(store, receipt) if model else None
    if model is None or runtime is None:
        raise ValueError('Open Models to install or repair Fish Audio Drama 3, or choose OmniVoice in My Voices.')
    return {'binary': runtime / 'audiocpp_server.exe', 'weights': model,
            'root': _root(store), **_device_plan(store, runtime)}


def public_checkpoint(store):
    if not status(store)['available']:
        return None
    return {**checkpoint_entry(), 'status': 'ready', 'availability': 'ready', 'is_adapter': False,
            'downloadable': False, 'installed_revision': REVISION, 'requirements': {'complete': True}}


def _check_cancelled(cancelled):
    if cancelled is not None and cancelled.is_set():
        raise InterruptedError('Fish Audio setup was interrupted. You can resume the download.')


def _verify_weights(path, cancelled):
    def digest(source):
        result = hashlib.sha256()
        with source.open('rb') as stream:
            while block := stream.read(4 * 1024 * 1024):
                _check_cancelled(cancelled)
                result.update(block)
        _check_cancelled(cancelled)
        return result.hexdigest()

    # InterruptedError is an OSError. Verify again after checking the event
    # to distinguish cancellation from an invalid file and retain the partial.
    _check_cancelled(cancelled)
    valid = _verify.matches(path, WEIGHT_BYTES, WEIGHT_HASH, digest)
    _check_cancelled(cancelled)
    return valid


def _download_model(source, report, cancelled):
    partial = source.with_suffix('.gguf.part')
    if source.is_symlink() or partial.is_symlink() or not source.resolve().is_relative_to(source.parent.resolve()):
        raise ValueError('Choose a regular local model folder for Fish Audio Drama 3.')
    offset = partial.stat().st_size if partial.is_file() else 0
    if offset > WEIGHT_BYTES:
        raise ValueError('The saved partial download is larger than expected. Choose an existing verified GGUF instead.')
    if shutil.disk_usage(source.parent).free < WEIGHT_BYTES - offset:
        raise ValueError('There is not enough space for the 17.1 GB model. Use a matching GGUF file on another drive or free space and retry.')
    url = f'https://huggingface.co/{REPO}/resolve/{REVISION}/{WEIGHT_FILE}?download=true'
    with partial.open('ab') as target:
        previous = None
        while offset < WEIGHT_BYTES:
            _check_cancelled(cancelled)
            percent = int(80 * offset / WEIGHT_BYTES)
            if percent != previous:
                report('transfer', f'Downloading Fish Audio Drama 3 ({offset / 1e9:.2f} of {WEIGHT_BYTES / 1e9:.2f} GB).', percent)
                previous = percent
            end = min(offset + 32 * 1024**2, WEIGHT_BYTES) - 1
            request = Request(url, headers={'Range': f'bytes={offset}-{end}'})
            with urlopen(request, timeout=20) as download:
                if download.status != 206 or download.headers.get('Content-Range') != f'bytes {offset}-{end}/{WEIGHT_BYTES}':
                    raise ValueError('The model host returned an unexpected download range. Try again to resume.')
                while offset <= end:
                    _check_cancelled(cancelled)
                    block = download.read(min(1024 * 1024, end - offset + 1))
                    if not block:
                        raise OSError('The connection ended before this part finished downloading.')
                    target.write(block)
                    offset += len(block)
    report('verify_model', 'Checking the complete Fish Audio Drama 3 model. Large files may take a moment.', 85)
    _check_cancelled(cancelled)
    if not _verify_weights(partial, cancelled):
        partial.unlink(missing_ok=True)
        raise ValueError('The downloaded GGUF failed verification. Retry to fetch a fresh copy.')
    partial.replace(source)


def _adopt_model(store, receipt, model_path, report, cancelled):
    if model_path:
        source = Path(model_path).expanduser()
        if not source.is_absolute() or source.drive.startswith('\\\\') or source.suffix.casefold() != '.gguf':
            raise ValueError('Enter the full local path to the supported Drama 3 GGUF file.')
        source = source.resolve()
    elif match := _model(receipt):
        return match
    else:
        folder = _root(store) / 'weights'
        if folder.is_symlink() or not folder.resolve().is_relative_to(_root(store).resolve()):
            raise ValueError('The managed Fish Audio model folder is unavailable.')
        folder.mkdir(exist_ok=True)
        source = folder / WEIGHT_FILE
        if not _verify_weights(source, cancelled):
            _download_model(source, report, cancelled)
            return source
    _check_cancelled(cancelled)
    report('verify_model', 'Checking the complete Fish Audio Drama 3 model. Large files may take a moment.', 85)
    if not _verify_weights(source, cancelled):
        raise ValueError('This GGUF did not match the supported Fish Audio Drama 3 checkpoint. Choose the model listed in Models.')
    return source


def _install_runtime(store, receipt, archive_path, report, cancelled):
    if installed := _runtime(store, receipt):
        return installed
    root = _root(store)
    report('prepare_runtime', 'Preparing the verified local CPU and Vulkan runtime.', 91)
    with tempfile.TemporaryDirectory(prefix='runtime-install-', dir=root) as temporary:
        staging = Path(temporary)
        archive = Path(archive_path) if archive_path is not None else staging / ARCHIVE
        if archive_path is None:
            url = f'https://github.com/0xShug0/audio.cpp/releases/download/v{RUNTIME_VERSION}/{ARCHIVE}'
            with urlopen(url, timeout=30) as download, archive.open('wb') as target:
                pending = ARCHIVE_BYTES
                while block := download.read(min(1024 * 1024, pending + 1)):
                    _check_cancelled(cancelled)
                    pending -= len(block)
                    if pending < 0:
                        raise ValueError('The Fish Audio runtime exceeded its expected archive size.')
                    target.write(block)
        if not _verify.matches(archive, ARCHIVE_BYTES, ARCHIVE_HASH):
            raise ValueError('The Fish Audio runtime did not pass its integrity check. Try the installation again.')
        unpacked = staging / 'runtime'
        unpacked.mkdir()
        with zipfile.ZipFile(archive) as package:
            for name, integrity in RUNTIME_FILES.items():
                _check_cancelled(cancelled)
                entry = package.getinfo(name)
                if entry.file_size != integrity[0] or entry.is_dir():
                    raise ValueError('The Fish Audio runtime archive has an unexpected file.')
                target = unpacked / name
                with package.open(entry) as source, target.open('xb') as stream:
                    shutil.copyfileobj(source, stream, 1024 * 1024)
                if not _verify.matches(target, *integrity):
                    raise ValueError('The Fish Audio runtime contains a file that failed its integrity check.')
        runtime = root / f'runtime-{RUNTIME_VERSION}-{uuid.uuid4().hex}'
        unpacked.rename(runtime)
        return runtime


def _probe_vulkan(runtime):
    try:
        result = subprocess.run([str(runtime / 'audiocpp_server.exe'), '--backend', 'vulkan', '--list-devices', '--json'],
            cwd=runtime, stdin=subprocess.DEVNULL, capture_output=True, timeout=20, check=True,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        devices = json.loads(result.stdout)['devices'] if len(result.stdout) < 64 * 1024 else []
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
        return []
    parsed = []
    if not isinstance(devices, list):
        return parsed
    for row in devices[:32]:
        if not (isinstance(row, dict) and row.get('backend') == 'vulkan' and row.get('type') in ('gpu', 'igpu')
                and type(row.get('index')) is int and 0 <= row['index'] <= 255):
            continue
        memory = row.get('memory')
        memory = {key: memory[key] for key in ('free_bytes', 'total_bytes')
                  if isinstance(memory, dict) and type(memory.get(key)) is int and 0 <= memory[key] < 1024**5}
        description = row.get('description')
        description = ' '.join(description.split())[:100] if isinstance(description, str) else ''
        parsed.append({'index': row['index'], 'type': row['type'],
                       'description': description or f'Vulkan device {row["index"]}', 'memory': memory})
    return parsed


def _vulkan_devices(runtime, *, refresh=False):
    """Share a snapshot across readiness and worker selection without probing on every alert."""
    global _vulkan_snapshot
    with _probe_lock:
        previous = _vulkan_snapshot
        timestamp = time.monotonic()
        if not refresh and previous and runtime == previous[0] and timestamp - previous[1] < 60:
            return previous[2]
        devices = _probe_vulkan(runtime)
        _vulkan_snapshot = (runtime, time.monotonic(), devices)
        return devices


def install(store, model_path=None, progress=None, *, runtime_archive=None, cancelled=None):
    """The explicit setup action uses verified assets and commits an atomic receipt."""
    if not supported_platform():
        raise ValueError('Fish Audio Drama 3 currently installs on Windows x64.')
    report = progress or (lambda *_: None)
    with _install_lock:
        root = _root(store)
        if root.is_symlink() or not root.resolve().is_relative_to(store.root.resolve()):
            raise ValueError('The managed Fish Audio model folder is unavailable.')
        root.mkdir(parents=True, exist_ok=True)
        receipt = _receipt(store)
        report('check_local', 'Checking the local Fish Audio Drama 3 installation.', None)
        model = _adopt_model(store, receipt, model_path, report, cancelled)
        identity = _identity(model)
        _check_cancelled(cancelled)
        runtime = _install_runtime(store, receipt, runtime_archive, report, cancelled)
        report('check_device', 'Checking which local device can run Fish Audio Drama 3.', 97)
        devices = _vulkan_devices(runtime, refresh=True)
        document = {'model_path': str(model), 'model_identity': identity, 'weight_sha256': WEIGHT_HASH,
                    'runtime': runtime.name, 'vulkan_available': bool(devices)}
        _check_cancelled(cancelled)
        if _identity(model) != identity:
            raise ValueError('The model file changed during setup. Choose the file again after it finishes copying.')
        temporary = root / (uuid.uuid4().hex + '.json.tmp')
        try:
            temporary.write_text(json.dumps(document, ensure_ascii=False), 'utf-8')
            temporary.replace(root / 'installation.json')
        finally:
            temporary.unlink(missing_ok=True)
        return status(store)

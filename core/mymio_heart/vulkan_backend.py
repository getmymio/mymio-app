"""Optional, pinned audio.cpp Vulkan worker; PyTorch remains the default.

The native server is an owned child on a random loopback port, never a public
service. Only the existing app scheduler calls it. This adapter does not read
PyTorch prompt caches or claim model-native token streaming.
Source: https://github.com/0xShug0/audio.cpp/tree/v0.9.4
"""
from __future__ import annotations

from collections import OrderedDict
from functools import lru_cache
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import threading
import time
import unicodedata
import uuid
from urllib.request import urlopen
import wave
import weakref
import zipfile

VERSION = '0.9.4'
COMMIT = 'f7ac446fb75e594a6913c846bea6c85b637f6ac0'
ARCHIVE_SHA256 = '804f70cf47c7b8450ef37e76fc04ecee71728345061f6e749a412932dd7db7a7'
ARCHIVE_BYTES = 84083745
ARCHIVE_NAME = 'audio-v0.9.4-bin-windows-x64-vulkan.zip'
SOURCE_URL = 'https://github.com/0xShug0/audio.cpp/blob/v0.9.4/docs/models/omnivoice.md'
DOWNLOAD_URL = 'https://github.com/0xShug0/audio.cpp/releases/download/v0.9.4/' + ARCHIVE_NAME
FILES = {
    'audiocpp_server.exe': 'a683b8affeeb4d0bf02422968823ca4c67b05aff25fda4f7b6bbdabd92fbaf1c',
    'vcomp140.dll': '55aba23cdcd6484fbb06f4155b8ca75adfce7a881f10afd0c49457165e677164',
    'vcruntime140.dll': 'd5e4d9a3e835fa679450145d6a7d94e36573a509317111904d9b3712c30d9066',
    'msvcp140_1.dll': 'bfad5aef4c63a669e3c140655cdfdf395b6c979b400a447bd5dcb65ed8826c3d',
    'msvcp140_atomic_wait.dll': '640b2aefced484d0368eea5bdd06addd0658a3a70a49256e560d6923b404a479',
    'msvcp140_2.dll': '3ea06f0ee098b4823cb79599df3780e7f23cce52c19aac31d2a0d47efe33a5e9',
    'vcruntime140_1.dll': '1f2d41c4aa5db0bc33ebf7b66d72943a817d7ce6cbe880502a9403823633093f',
    'msvcp140.dll': '0f885b509a685d2bbfa652fed26b5fb31d88fbdab0a978c641d1c7b8aa460aa9',
    'msvcp140_codecvt_ids.dll': 'f2069a52880ec885ee7f0511186100eb7fada0411a2b4948fafea7735b878a18',
    'vcruntime140_threads.dll': '219915cf20822f34d5e7c1fdd4e21ae7f3396881096c51036225fb8f84b47afa',
}
_install_lock = threading.Lock()
_workers = weakref.WeakSet()
MAX_WAVE_BYTES = 24_000 * 2 * 300 + 65536


class VulkanUnavailable(RuntimeError):
    pass


class VulkanCancelled(RuntimeError):
    pass


def workspace():
    return Path(__file__).resolve().parents[2]


def runtime_root():
    return workspace() / '.runtime/native/audiocpp/v0.9.4-vulkan'


def requested(store):
    return 'vulkan' if (store.data.get('model_memory_settings') or {}).get('speech_backend') == 'vulkan' else 'pytorch'


def _sha(path):
    with Path(path).open('rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest()


def _identity(path):
    info = Path(path).stat()
    return str(Path(path).resolve()), info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_ino


@lru_cache(maxsize=8)
def _verified(identities):
    return all(_sha(identity[0]) == FILES[Path(identity[0]).name] for identity in identities)


def installed():
    managed_root = runtime_root()
    if managed_root.is_symlink():
        return False
    root = managed_root.resolve()
    try:
        paths = [root / name for name in FILES]
        return all(not path.is_symlink() and path.resolve().is_relative_to(root) and path.is_file() for path in paths) and _verified(tuple(_identity(path) for path in paths))
    except (OSError, ValueError, RuntimeError):
        return False


def _platform_supported():
    import struct
    # platform.machine() can invoke `cmd /c ver` on Windows Python builds.
    # A capability read must remain process-free.
    architecture = os.environ.get('PROCESSOR_ARCHITECTURE', '').lower()
    return os.name == 'nt' and struct.calcsize('P') == 8 and architecture in ('amd64', 'x86_64')


def _write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    try:
        partial.write_text(json.dumps(value, ensure_ascii=True, indent=2, allow_nan=False), 'utf-8')
        os.replace(partial, path)
    finally:
        partial.unlink(missing_ok=True)


def _devices():
    receipt = runtime_root() / 'installation.json'
    try:
        value = json.loads(receipt.read_text('utf-8'))
        rows = value.get('devices', []) if isinstance(value, dict) and value.get('archive_sha256') == ARCHIVE_SHA256 else []
        if not isinstance(rows, list):
            return []
        return [row for row in rows if isinstance(row, dict) and row.get('backend') == 'vulkan'
                and row.get('type') != 'cpu' and type(row.get('index')) is int and 0 <= row['index'] <= 255]
    except (OSError, ValueError):
        return []


def device_selection(store, devices):
    from .model_memory import memory_settings
    selection = memory_settings(store).get('speech_vulkan_device')
    if selection is not None:
        return selection, next((row for row in devices if row['index'] == selection), None)
    # Prefer a discrete card. Keep the backend order for similar devices.
    return None, min(devices, key=lambda row: (row.get('type') != 'gpu', row['index']), default=None)


def helper_threads(store):
    from .speech_cpu import requested_threads
    return min(requested_threads(store) or 8, os.cpu_count() or 1)


def available_host_bytes():
    """Resource guard without importing a neural runtime or adding a dependency."""
    if os.name == 'nt':
        import ctypes
        class Memory(ctypes.Structure):
            _fields_ = [('length', ctypes.c_ulong), ('load', ctypes.c_ulong),
                *[(name, ctypes.c_ulonglong) for name in ('total', 'available', 'total_page', 'available_page', 'total_virtual', 'available_virtual', 'extended')]]
        value = Memory()
        value.length = ctypes.sizeof(value)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(value)):
            return value.available
    try:
        for line in Path('/proc/meminfo').read_text('ascii').splitlines():
            if line.startswith('MemAvailable:'):
                return int(line.split()[1])*1024
    except (OSError, ValueError):
        pass
    return None


def status(store, engine=None):
    selected, ready = requested(store), installed() if _platform_supported() else False
    devices = _devices() if ready else []
    hardware = bool(devices)
    preference, device = device_selection(store, devices)
    state = 'ready' if ready and hardware else 'not_checked' if ready else 'not_installed' if _platform_supported() else 'unavailable'
    message = ('Optional Vulkan is installed. A compatible device was detected at installation; loading is checked again for every owned worker.' if ready and hardware else
        'Vulkan is installed, but no compatible device was detected. Speech falls back to PyTorch CPU.' if ready else
        'Install the verified optional Vulkan runtime to try this backend. PyTorch remains available.' if _platform_supported() else
        'The pinned optional runtime currently supports Windows x64. This platform uses PyTorch.')
    if ready and preference is not None and device is None:
        state = 'device_unavailable'
        message = 'The selected Vulkan GPU is unavailable. Check available devices and choose an available GPU or Automatic. Speech uses PyTorch CPU.'
    model = getattr(engine, 'model', None) if engine is not None else None
    worker = model.worker_status() if isinstance(model, VulkanModel) else {'running': False, 'loaded': False, 'pid': None, 'requests_completed': 0, 'prompt_cache_entries': 0}
    available_memory = available_host_bytes()
    if ready and device is not None and not worker['running'] and available_memory is not None and available_memory < 6*1024**3:
        message += ' This full-precision runtime needs about 6 GB of free system memory to start safely; close unused applications before trying it.'
    receipt = getattr(engine, '_backend_receipt', {})
    fallback = receipt.get('backend_fallback_reason') if receipt.get('backend_requested') == 'vulkan' else None
    if device is not None and engine is not None:
        fault = getattr(engine, '_vulkan_fault', None)
        if fault and fault.get('device_index') == device['index'] and fault.get('threads') == helper_threads(store) and time.monotonic() < fault['until']:
            state = 'cpu_fallback'
            message = 'The selected Vulkan GPU recently failed to run this model. Speech is temporarily using PyTorch CPU. Check the GPU driver, free memory and Logs.'
    return {'requested': selected, 'installed': ready, 'available': ready and device is not None,
        'supported_platform': _platform_supported(), 'hardware_available': hardware, 'state': state,
        'message': message, 'version': VERSION, 'source_commit': COMMIT, 'source_url': SOURCE_URL,
        'fallback': 'pytorch_cpu', 'devices': devices, 'worker': worker, 'requested_device': preference,
        'effective_device': device['index'] if device is not None and state != 'cpu_fallback' else None,
        'threads': helper_threads(store), 'fallback_reason': fallback,
        'available_memory_bytes': available_memory, 'recommended_start_memory_bytes': 6*1024**3,
        'installation_bytes': sum((runtime_root()/name).stat().st_size for name in FILES) if ready else 0}


def _probe_installed(store):
    root = runtime_root().resolve()
    command = [str(root/'audiocpp_server.exe'), '--backend', 'vulkan', '--list-devices', '--json']
    result = subprocess.run(command, cwd=root, stdin=subprocess.DEVNULL, capture_output=True, timeout=20,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0), check=False)
    try:
        value = json.loads(result.stdout.decode('utf-8'))
        devices = value if isinstance(value, list) else value.get('devices', []) if isinstance(value, dict) else []
        if result.returncode or not isinstance(devices, list):
            devices = []
    except (ValueError, TypeError):
        devices = []
    _write(root/'installation.json', {'version': VERSION, 'source_commit': COMMIT,
        'archive_sha256': ARCHIVE_SHA256, 'devices': devices, 'checked_at': time.time(),
        'model_downloads': 0, 'source_url': SOURCE_URL})
    return status(store)


def probe(store):
    """Explicit device refresh; never installs, repairs, copies or downloads."""
    with _install_lock:
        if not _platform_supported() or not installed():
            raise VulkanUnavailable('Install the verified optional runtime before checking Vulkan devices.')
        return _probe_installed(store)


def _commit_runtime_files(staging, root):
    """Repair only managed leaves, retaining unknowns and rolling back errors.

    Every replacement is an already-verified whole file. If the parent exits
    mid-repair, installed() still refuses any mixed/incomplete manifest and the
    next explicit Prepare can resume. Never recursively replace the runtime
    root or remove user files which happen to be present there.
    """
    if not root.exists():
        staging.rename(root)
        return
    if root.is_symlink() or not root.is_dir():
        raise VulkanUnavailable('The managed runtime location is not a regular directory.')
    for name in FILES:
        target = root/name
        if target.is_symlink() or target.exists() and not target.is_file():
            raise VulkanUnavailable('A managed runtime filename is not a regular file. No files were replaced.')
    backup = staging/'previous-managed-files'
    backup.mkdir()
    replacements = []
    try:
        for name, expected in FILES.items():
            target = root/name
            if target.is_file() and _sha(target) == expected:
                continue
            existed = target.is_file()
            if existed:
                os.link(target, backup/name)
            os.replace(staging/name, target)
            replacements.append((name, existed))
    except BaseException as error:
        rollback_failed = False
        for name, existed in reversed(replacements):
            try:
                if existed:
                    os.replace(backup/name, root/name)
                else:
                    (root/name).unlink(missing_ok=True)
            except OSError:
                rollback_failed = True
        if rollback_failed:
            # The caller must retain this owned backup, not delete a failed
            # rollback's only copy. Status remains fail-closed by pinned hashes.
            marker = staging/'keep-repair-backup.json'
            _write(marker, {'reason': 'A managed runtime rollback could not finish.', 'files': [name for name, _ in replacements]})
            raise VulkanUnavailable('Runtime repair could not finish. Close native speech and retry; the previous managed-file backup is retained.') from error
        raise VulkanUnavailable('Runtime repair could not finish. Previous managed files were restored; close native speech and retry.') from error


def provision(store):
    """Explicit GUI action only; never invoked by status or a speech request."""
    if not _platform_supported():
        raise VulkanUnavailable('The optional pinned Vulkan runtime is available for Windows x64 only.')
    with _install_lock:
        if runtime_root().is_symlink():
            raise VulkanUnavailable('The managed runtime location must not be a symbolic link.')
        root = runtime_root().resolve()
        if not root.is_relative_to((workspace()/'.runtime').resolve()):
            raise VulkanUnavailable('The optional runtime location escaped the managed workspace.')
        root.parent.mkdir(parents=True, exist_ok=True)
        if not installed():
            if any(worker.worker_status()['running'] for worker in list(_workers)):
                raise VulkanUnavailable('Close the active owned Vulkan worker before repairing its runtime.')
            # Reuse the already verified experiment archive; no model weights
            # are copied, converted, downloaded or written by this installer.
            retained = workspace()/'.runtime/verification/omnivoice-community-research-2026-11-13/native-backend/vulkan'/ARCHIVE_NAME
            archive = retained if retained.is_file() else root.parent/ARCHIVE_NAME
            if not archive.is_file():
                partial = archive.with_suffix('.download')
                try:
                    with urlopen(DOWNLOAD_URL, timeout=30) as source, partial.open('wb') as target:
                        size = 0
                        while block := source.read(1024*1024):
                            size += len(block)
                            if size > ARCHIVE_BYTES:
                                raise VulkanUnavailable('The optional runtime download exceeded its verified size.')
                            target.write(block)
                    partial.replace(archive)
                finally:
                    partial.unlink(missing_ok=True)
            if archive.stat().st_size != ARCHIVE_BYTES or _sha(archive) != ARCHIVE_SHA256:
                raise VulkanUnavailable('The optional runtime archive failed its pinned SHA-256 or size check. Nothing was executed.')
            staging = root.with_name(root.name + '-install-' + uuid.uuid4().hex)
            staging.mkdir()
            try:
                with zipfile.ZipFile(archive) as package:
                    for name, expected in FILES.items():
                        entry = package.getinfo(name)
                        if entry.is_dir() or entry.file_size > 128*1024*1024 or ((entry.external_attr >> 16) & 0o170000) == 0o120000:
                            raise VulkanUnavailable('The optional runtime contains an invalid entry.')
                        target = staging/name
                        retained_file = retained.parent/'extracted'/name
                        if retained_file.is_file() and _sha(retained_file) == expected:
                            os.link(retained_file, target)
                        else:
                            with package.open(entry) as source, target.open('wb') as output:
                                shutil.copyfileobj(source, output, 1024*1024)
                        if _sha(target) != expected:
                            raise VulkanUnavailable('A native runtime file failed its pinned SHA-256 check.')
                _commit_runtime_files(staging, root)
            finally:
                if staging.exists() and not (staging/'keep-repair-backup.json').exists() and staging.is_relative_to(root.parent) and staging.name.startswith(root.name+'-install-'):
                    shutil.rmtree(staging)
        return _probe_installed(store)


def compatibility(checkpoint, generation):
    """Known option parity only; never silently discard unsupported controls."""
    if checkpoint.get('adapter_path'):
        return 'This voice uses a LoRA adapter, which stays on the verified PyTorch CPU path.'
    if not (Path(checkpoint.get('path') or '')/'model.safetensors').is_file():
        return 'This checkpoint uses a weight layout not verified for the optional Vulkan backend.'
    controls = generation or {}
    for key, default in (('pad_duration', .1), ('fade_duration', .1)):
        if key in controls and controls[key] != default:
            return f'Custom {key.replace("_", " ")} is not verified for Vulkan; using PyTorch CPU.'
    if controls.get('normalize_text'):
        # Native normalization is deliberately not assumed equivalent to the
        # Python normalizer. The fallback keeps that requested behavior exact.
        return 'Text normalization uses the verified PyTorch CPU path.'
    return None


def cache_identity(store, checkpoint, generation):
    selected = requested(store)
    if selected != 'vulkan':
        return {'requested': 'pytorch', 'backend': 'pytorch', 'version': 1}
    reason = compatibility(checkpoint, generation)
    info = status(store)
    if reason or not info['available']:
        return {'requested': 'vulkan', 'backend': 'pytorch_cpu', 'reason': reason or info['message'], 'version': 1}
    device = next(row for row in info['devices'] if row['index'] == info['effective_device'])
    return {'requested': 'vulkan', 'backend': 'vulkan', 'version': VERSION, 'source_commit': COMMIT,
        'device_index': device['index'], 'device_label': device.get('description'), 'pci_bus_id': device.get('pci_bus_id'),
        'threads': info['threads'],
        'runtime_sha256': FILES['audiocpp_server.exe'], 'precision': 'generator-f32-codec-f32-codebooks-f32'}


def _model_view(store, checkpoint):
    from .omnivoice_runtime import checkpoint_fingerprint, model_files
    model_files(checkpoint)
    key = hashlib.sha256(json.dumps(checkpoint_fingerprint(checkpoint), ensure_ascii=True).encode()).hexdigest()
    root = (store.root/'native-speech/model-views'/key).resolve()
    root.mkdir(parents=True, exist_ok=True)
    original = Path(checkpoint['path']).resolve()
    for name in ('config.json', 'model.safetensors', 'tokenizer.json', 'tokenizer_config.json',
                 'audio_tokenizer/config.json', 'audio_tokenizer/preprocessor_config.json', 'audio_tokenizer/model.safetensors'):
        source, target = (original/name).resolve(), (root/name).resolve()
        if not source.is_relative_to(original) or not target.is_relative_to(root):
            raise VulkanUnavailable('The optional model package contains an invalid local path.')
        target.parent.mkdir(parents=True, exist_ok=True)
        if name.endswith('.safetensors'):
            if not target.exists():
                os.link(source, target)
            if not os.path.samefile(source, target):
                raise VulkanUnavailable('The optional model view does not reference the current verified weights.')
        elif not target.exists() or target.read_bytes() != source.read_bytes():
            temporary = target.with_suffix(target.suffix+'.tmp')
            temporary.write_bytes(source.read_bytes())
            temporary.replace(target)
    return root


def decode_wave(packet):
    if not isinstance(packet, bytes) or len(packet) > MAX_WAVE_BYTES:
        raise VulkanUnavailable('The optional worker returned an oversized or invalid WAV.')
    try:
        with wave.open(io.BytesIO(packet), 'rb') as source:
            if (source.getnchannels(), source.getsampwidth(), source.getframerate()) != (1, 2, 24000):
                raise VulkanUnavailable('The optional worker must return mono 24 kHz PCM16 speech.')
            frames = source.getnframes()
            pcm = source.readframes(frames)
            if frames <= 0 or frames > 24000*300 or len(pcm) != frames*2 or not any(pcm):
                raise VulkanUnavailable('The optional worker returned empty, silent or truncated speech.')
    except (wave.Error, EOFError) as error:
        raise VulkanUnavailable('The optional worker returned an undecodable WAV.') from error
    from .pcm import check_speech_pcm
    try:
        check_speech_pcm(pcm, 24000)
    except ValueError as error:
        raise VulkanUnavailable(str(error)) from error
    import numpy as np
    return np.frombuffer(pcm, dtype='<i2').astype(np.float32)/32768., 24000


class VulkanModel:
    device = 'vulkan:0'
    sampling_rate = 24000

    def __init__(self, store, checkpoint, *, timeout=300.):
        self.store, self.checkpoint, self.timeout = store, dict(checkpoint), timeout
        self.process = None
        self._stopping_process = None
        self.port = None
        self.directory = None
        self._log = None
        self._job = None
        self.requests_completed = 0
        self._prompts = OrderedDict()
        self._closed = False
        with _install_lock:
            _workers.add(self)
        self.model_id = 'mymio-' + uuid.uuid4().hex
        self._mymio_cpu_sampler = lambda: {'mode': 'inactive', 'requested_mode': 'auto', 'hardware_supported': None,
            'fallback': False, 'message': 'Vulkan speech uses its pinned full-precision native worker. CPU precision controls apply to the PyTorch fallback.'}

    def worker_status(self):
        process = self.process or self._stopping_process
        alive = process is not None and process.poll() is None
        return {'running': alive, 'loaded': alive, 'pid': process.pid if alive else None,
            'requests_completed': self.requests_completed, 'prompt_cache_entries': len(self._prompts),
            'prompt_cache_scope': 'native-session-audio-tokens; separate from PyTorch prompts', 'version': VERSION}

    def _json(self, route, timeout=.5):
        connection = http.client.HTTPConnection('127.0.0.1', self.port, timeout=timeout)
        try:
            connection.request('GET', route)
            response = connection.getresponse()
            packet = response.read(1024*1024+1)
            if response.status != 200 or len(packet) > 1024*1024:
                raise VulkanUnavailable('The optional worker failed its startup handshake.')
            return json.loads(packet.decode('utf-8'))
        finally:
            connection.close()

    def start(self, cancelled=None):
        if self.worker_status()['running']:
            return
        if self.process is not None:
            self.stop()
        if self._closed:
            raise VulkanUnavailable('The optional worker has been released.')
        if not installed():
            raise VulkanUnavailable('Install/check the optional Vulkan runtime before using it.')
        _, device = device_selection(self.store, _devices())
        if device is None:
            raise VulkanUnavailable('The selected Vulkan GPU is unavailable. Check available devices or choose Automatic.')
        available = available_host_bytes()
        if available is not None and available < 6*1024**3:
            raise VulkanUnavailable('Not enough free system memory to start optional Vulkan speech. Close unused applications and retry.')
        from .omnivoice_runtime import _report_stage
        _report_stage(self.store, 'Loading optional Vulkan speech model', details={'backend': 'vulkan'})
        model_root = _model_view(self.store, self.checkpoint)
        self.directory = self.store.root/'native-speech/workers'/uuid.uuid4().hex
        self.directory.mkdir(parents=True)
        # Bind no public interface. A random model id identifies this owned
        # process during handshake and prevents attaching to another service.
        with socket.socket() as reserve:
            reserve.bind(('127.0.0.1', 0))
            self.port = reserve.getsockname()[1]
        self.device = f"vulkan:{device['index']}"
        config = {'host': '127.0.0.1', 'port': self.port, 'backend': 'vulkan', 'device': device['index'], 'threads': helper_threads(self.store),
            'ui': False, 'ui_management': False, 'lazy_load': False, 'log_request_body': False,
            'max_request_body_bytes': 16*1024*1024, 'max_loaded_models': 1, 'min_free_memory_mb': 768,
            'busy_timeout_ms': 1000, 'idle_unload_ms': 0,
            'models': [{'id': self.model_id, 'family': 'omnivoice', 'task': 'tts', 'mode': 'offline',
                'path': str(model_root), 'lazy': False, 'session_options': {
                    'omnivoice.generator_weight_type': 'f32', 'omnivoice.audio_tokenizer_weight_type': 'f32',
                    'omnivoice.audio_tokenizer_codebook_weight_type': 'f32', 'omnivoice.perf_mode': 'off',
                    'omnivoice.mem_saver': False}}]}
        file = self.directory/'server.json'
        _write(file, config)
        self._log = (self.directory/'worker.log').open('wb')
        executable = runtime_root()/'audiocpp_server.exe'
        try:
            from .owned_native_process import spawn_owned
            with _install_lock:
                if not installed():
                    raise VulkanUnavailable('The optional runtime changed before worker startup. Repair it before retrying.')
                self.process, self._job = spawn_owned([str(executable), '--config', str(file), '--no-ui'], cwd=runtime_root(),
                    stdin=subprocess.DEVNULL, stdout=self._log, stderr=self._log,
                    env={**os.environ, 'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1'},
                    creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            deadline = time.monotonic()+90
            while time.monotonic() < deadline:
                available = available_host_bytes()
                if available is not None and available < int(1.5*1024**3):
                    raise VulkanUnavailable('Optional Vulkan speech stopped because free system memory fell below 1.5 GB.')
                if cancelled is not None and cancelled.is_set():
                    raise VulkanCancelled('Speech was stopped while the optional worker was loading.')
                if self.process.poll() is not None:
                    raise VulkanUnavailable('The optional Vulkan worker could not load this model or GPU.')
                try:
                    self._json('/health')
                    models = self._json('/v1/models')
                    if any(row.get('id') == self.model_id and row.get('device', device['index']) == device['index']
                           for row in models.get('data', [])):
                        from .observability import observe
                        observe(self.store, category='model', event='vulkan_worker_started',
                            message='The owned optional Vulkan worker is ready.',
                            details={'pid': self.process.pid, 'backend_version': VERSION, 'checkpoint_id': self.checkpoint.get('id'),
                                     'device': self.device, 'threads': config['threads']})
                        return
                except (OSError, ValueError, http.client.HTTPException, VulkanUnavailable):
                    pass
                time.sleep(.05)
            raise VulkanUnavailable('The optional Vulkan worker exceeded its startup time limit.')
        except BaseException:
            self.stop()
            raise

    def generate(self, reference, text, speed, controls, *, cancelled=None):
        if cancelled is not None and cancelled.is_set():
            raise VulkanCancelled('Speech was stopped before generation.')
        self.start(cancelled)
        from .omnivoice_runtime import prepare_text, _report_stage
        from .language_codes import generation_language
        language = generation_language(controls, reference)
        spoken = prepare_text(text, language, controls)
        ref_text = unicodedata.normalize('NFC', reference['transcript']).replace('\r\n', ' ').replace('\n', ' ').replace('\r', ' ')
        reference_path = Path(reference['path']).resolve()
        prompt_key = hashlib.sha256(json.dumps({'backend': COMMIT, 'audio': _sha(reference_path),
            'text': ref_text, 'preprocess': controls.get('preprocess_prompt', True)}, ensure_ascii=True, sort_keys=True).encode()).hexdigest()
        options = {'reference_text': ref_text, 'num_inference_steps': controls.get('num_step', 32),
            'guidance_scale': controls.get('guidance_scale', 2.), 'speed': speed,
            'shift': controls.get('t_shift', .1), 'denoise': controls.get('denoise', True),
            'preprocess_prompt': controls.get('preprocess_prompt', True), 'postprocess_output': controls.get('postprocess_output', True),
            'position_temperature': controls.get('position_temperature', 5.), 'class_temperature': controls.get('class_temperature', 0.),
            'layer_penalty_factor': controls.get('layer_penalty_factor', 5.),
            'audio_chunk_duration_sec': controls.get('audio_chunk_duration', 15.),
            'audio_chunk_threshold_sec': controls.get('audio_chunk_threshold', 30.)}
        if controls.get('duration') is not None:
            options['duration_sec'] = controls['duration']
        if controls.get('seed', -1) >= 0:
            options['seed'] = controls['seed']
        if language:
            options['language'] = language
        if controls.get('instruct'):
            options['instruct'] = controls['instruct']
        # `voice` is a library/preset id in the server API, not an audio path.
        # Explicit voice_ref is required to avoid an unintended auto voice.
        payload = {'model': self.model_id, 'input': spoken, 'voice_ref': str(reference_path),
            'reference_text': ref_text, 'response_format': 'wav', 'options': options}
        if language:
            payload['language'] = language
        request_id = uuid.uuid4().hex
        started = time.monotonic()
        reused = prompt_key in self._prompts
        _report_stage(self.store, 'Generating speech with Vulkan', details={'backend': 'vulkan', 'request_id': request_id,
            'reference_cache_reused': reused, 'progress_basis': 'indeterminate'})
        done, result = threading.Event(), {}
        connection = http.client.HTTPConnection('127.0.0.1', self.port, timeout=self.timeout)
        def request():
            try:
                connection.request('POST', '/v1/audio/speech', json.dumps(payload, ensure_ascii=True).encode(),
                    headers={'Content-Type': 'application/json', 'X-Mymio-Request-Id': request_id})
                response = connection.getresponse()
                packet = response.read(MAX_WAVE_BYTES+1)
                if response.status != 200:
                    raise VulkanUnavailable('The optional worker rejected this speech request; retrying through PyTorch CPU.')
                result['audio'] = decode_wave(packet)
            except BaseException as error:
                result['error'] = error
            finally:
                connection.close()
                done.set()
        reader = threading.Thread(target=request, name='mymio-vulkan-response-'+request_id, daemon=True)
        reader.start()
        deadline = time.monotonic()+self.timeout
        try:
            while not done.wait(.05):
                available = available_host_bytes()
                if available is not None and available < int(1.5*1024**3):
                    raise VulkanUnavailable('Optional Vulkan speech stopped because free system memory fell below 1.5 GB.')
                if cancelled is not None and cancelled.is_set():
                    raise VulkanCancelled('Speech rendering was stopped before its audio was published.')
                if time.monotonic() >= deadline:
                    raise VulkanUnavailable('The optional worker exceeded its generation time limit.')
                if self.process.poll() is not None:
                    raise VulkanUnavailable('The optional Vulkan worker stopped unexpectedly.')
            if cancelled is not None and cancelled.is_set():
                raise VulkanCancelled('Speech rendering was stopped before its audio was published.')
            if 'error' in result:
                error = result['error']
                if isinstance(error, VulkanUnavailable):
                    raise error
                raise VulkanUnavailable('The optional worker could not complete its audio response.') from error
            self.requests_completed += 1
            self._prompts[prompt_key] = True
            self._prompts.move_to_end(prompt_key)
            # The audited audio.cpp session retains one reference-audio token
            # entry. Do not advertise an eight-voice cache that it does not own.
            while len(self._prompts) > 1:
                self._prompts.popitem(last=False)
            from .observability import observe
            observe(self.store, category='model', event='vulkan_request_completed', message='The owned Vulkan speech request completed.',
                details={'backend_used': 'vulkan', 'request_id': request_id, 'reference_cache_reused': reused,
                    'generation_seconds': time.monotonic()-started, 'worker_pid': self.process.pid})
            _report_stage(self.store, 'Checking generated Vulkan audio', details={'backend': 'vulkan', 'request_id': request_id})
            return result['audio']
        except BaseException:
            # Native cancellation is process-owned. No late GPU result can be
            # published or consume the next request's audio connection.
            self.stop()
            connection.close()
            raise
        finally:
            reader.join(timeout=3)
            if reader.is_alive():
                self.stop()

    def stop(self):
        process, self.process = self.process, None
        self._stopping_process = process
        try:
            if process is not None and process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=3)
        finally:
            if self._job is not None:
                self._job.close()
                self._job = None
            if self._log is not None:
                self._log.close()
                self._log = None
            self._prompts.clear()
            self._stopping_process = None
        if process is not None:
            from .observability import observe
            observe(self.store, category='model', event='vulkan_worker_stopped', message='The owned Vulkan worker released its models.',
                details={'pid': process.pid, 'requests_completed': self.requests_completed})

    def close(self):
        self._closed = True
        self.stop()

    def __del__(self):
        try:
            self.stop()
        except Exception:
            pass

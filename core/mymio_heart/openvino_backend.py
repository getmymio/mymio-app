"""Opt-in persistent OpenVINO speech, isolated from the production packages.

Only prepared, verified local variants may run. Requests travel through bounded
owned files rather than a public service, and use the existing engine queue.
The pinned fork supplies the diffusion forward; the CPU codec stays FP32.
"""
from __future__ import annotations

from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import threading
import time
import uuid
import weakref

from .openvino_trial import COMMIT, DOC_URL
from .vulkan_backend import available_host_bytes, decode_wave

GIB = 1024**3
MIN_START_BYTES = 8*GIB
PROTOCOL = 1
MAX_RESPONSE = 1024*1024
MAX_LOG = 8*1024*1024
MAX_COMPLETED_SESSIONS = 12
MAX_HISTORY_BYTES = 64*1024*1024
_workers = weakref.WeakSet()
_history_lock = threading.Lock()


def _platform_supported():
    # This first production adapter relies on the proven Windows Job Object
    # parent-death guard. Other platforms retain their ordinary CPU backend.
    from .vulkan_backend import _platform_supported as windows_x64
    return windows_x64()


class OpenVINOUnavailable(RuntimeError):
    pass


class OpenVINOCancelled(RuntimeError):
    pass


def requested(store):
    value = (store.data.get('model_memory_settings') or {}).get('speech_backend', 'pytorch')
    return value if value in ('pytorch', 'vulkan', 'openvino') else 'pytorch'


def _resolve(store, checkpoint):
    from .openvino_assets import resolve_variant
    return resolve_variant(store, checkpoint)


def _threads(store):
    value = (store.data.get('model_memory_settings') or {}).get('speech_cpu_threads', 0)
    return min(value if type(value) is int and value > 0 else 8, os.cpu_count() or 1)


def compatibility(checkpoint, generation):
    if checkpoint.get('adapter_path'):
        return 'This LoRA voice uses PyTorch CPU; its adapter is not part of the prepared OpenVINO variant.'
    if generation and generation.get('experimental_preset') == 'cpu10':
        return 'The CPU10 experiment explicitly uses PyTorch CPU.'
    return None


def _fingerprint(variant, store):
    value = {key: variant.get(key) for key in ('variant_id', 'source_commit', 'source_sha256',
        'ir_sha256', 'bin_sha256', 'checkpoint_identity', 'recipe', 'runtime_versions')}
    package = Path(__file__).resolve().parent
    sources = {}
    for name in ('openvino_backend.py', 'openvino_inference_worker.py', 'openvino_trial_worker.py',
                 'omnivoice_runtime.py', 'engine.py', 'speech_flow.py', 'pcm.py', 'native_controls.py'):
        path = package/name
        info = path.stat()
        sources[name] = _source_hash(str(path), info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    value.update(protocol=PROTOCOL, threads=_threads(store), shape_policy='dynamic', codec='fp32', pipeline_sha256=sources)
    return hashlib.sha256(json.dumps(value, ensure_ascii=True, sort_keys=True, allow_nan=False).encode()).hexdigest()


@lru_cache(maxsize=32)
def _source_hash(path, size, modified, changed):
    with Path(path).open('rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest()


def status(store, engine=None):
    try:
        from .openvino_assets import readiness
        prepared = readiness(store)
    except (ImportError, OSError, ValueError, RuntimeError) as error:
        prepared = {'available': False, 'message': str(error)[:250]}
    checkpoint = next((row for row in store.data.get('checkpoints', []) if row.get('id') == 'omnivoice'), None)
    # Status stays process-free and does not hash gigabytes of model assets.
    # Full content verification happens on cache lookup/admission, before any
    # prepared worker can load or return a usable cue identity.
    selected = prepared.get('selected_variant_id')
    variant = next((row for row in prepared.get('variants', []) if row.get('variant_id') == selected), None)
    if not prepared.get('available') or variant and checkpoint and variant.get('model_id') != checkpoint['id']:
        variant = None
    model = getattr(engine, 'model', None) if engine is not None else None
    worker = model.worker_status() if isinstance(model, OpenVINOModel) else {'running': False,
        'loaded': False, 'pid': None, 'requests_completed': 0, 'prompt_cache_entries': 0}
    supported = _platform_supported()
    available = bool(variant) and supported
    memory = available_host_bytes()
    message = ('This optional OpenVINO backend currently supports Windows x64. This platform uses PyTorch CPU.' if not supported else
        'A verified OpenVINO CPU variant is prepared. Select it explicitly to use it; PyTorch remains the default.' if available else
        'Prepare a compatible OpenVINO variant first. Speech otherwise uses PyTorch CPU.')
    if available and not worker['running'] and memory is not None and memory < MIN_START_BYTES:
        message += ' About 8 GB of free system memory is needed to start safely.'
    receipt = getattr(engine, '_backend_receipt', {}) if engine is not None else {}
    if receipt.get('backend_requested') != 'openvino':
        receipt = {}
    fault = getattr(engine, '_openvino_fault', None) if engine is not None else None
    matching_fault = fault and variant and fault.get('variant_id') == variant.get('variant_id') and fault.get('runtime_threads', _threads(store)) == _threads(store)
    remaining = max(0., fault['until']-time.monotonic()) if matching_fault else 0.
    fallback = receipt.get('backend_fallback_reason') if receipt.get('backend_used') == 'pytorch_cpu' else None
    if available and remaining > 0:
        message = f'OpenVINO is prepared. Speech is temporarily using PyTorch CPU; the optimized worker will be tried again in {max(1, round(remaining))} seconds. Details are in Logs.'
    elif available and fallback:
        message += ' The last request used PyTorch CPU: '+fallback
    state = 'unsupported_platform' if not supported else 'cpu_fallback' if remaining > 0 else 'ready' if available else 'not_prepared'
    return {'requested': requested(store), 'installed': bool(variant), 'available': available, 'supported_platform': supported,
        'state': state, 'message': message, 'fallback': 'pytorch_cpu',
        'worker': worker, 'variant_id': variant.get('variant_id') if variant else None,
        'source_commit': COMMIT, 'source_url': DOC_URL, 'shape_policy': 'dynamic',
        'available_memory_bytes': memory, 'recommended_start_memory_bytes': MIN_START_BYTES,
        'preparation': prepared, 'default_changed': False, 'last_backend': receipt.get('backend_used'),
        'fallback_reason': fallback, 'retry_after_seconds': round(remaining, 1)}


def cache_identity(store, checkpoint, generation=None):
    reason = None if _platform_supported() else 'The optional OpenVINO worker currently supports Windows x64; this platform uses PyTorch CPU.'
    reason = reason or compatibility(checkpoint, generation)
    variant = None
    if reason is None:
        try:
            variant = _resolve(store, checkpoint)
        except (ImportError, OSError, ValueError, RuntimeError) as error:
            reason = 'The prepared OpenVINO variant could not be verified: '+str(error)[:180]
    if not variant:
        return {'requested': 'openvino', 'backend': 'pytorch_cpu', 'version': PROTOCOL,
            'reason': reason or 'No verified OpenVINO variant matches this checkpoint. Prepare one in Performance settings.'}
    return {'requested': 'openvino', 'backend': 'openvino', 'version': PROTOCOL,
        'runtime_sha256': _fingerprint(variant, store), 'variant_id': variant['variant_id'],
        'source_commit': COMMIT, 'shape_policy': 'dynamic', 'threads': _threads(store)}


def _write(path, value):
    temporary = path.with_name(path.name+'.'+uuid.uuid4().hex+'.part')
    try:
        temporary.write_text(json.dumps(value, ensure_ascii=True, allow_nan=False), 'utf-8')
        for attempt in range(6):
            try:
                os.replace(temporary, path)
                break
            except PermissionError:
                if attempt == 5:
                    raise
                time.sleep(.01*(attempt+1))
    finally:
        temporary.unlink(missing_ok=True)


def _read(path):
    for attempt in range(6):
        try:
            if path.stat().st_size > MAX_RESPONSE:
                raise OpenVINOUnavailable('The OpenVINO worker returned an oversized protocol message.')
            value = json.loads(path.read_text('utf-8'))
            break
        except PermissionError:
            if attempt == 5:
                raise
            time.sleep(.01*(attempt+1))
        except (ValueError, UnicodeError) as error:
            raise OpenVINOUnavailable('The OpenVINO worker returned an invalid protocol message.') from error
    if not isinstance(value, dict):
        raise OpenVINOUnavailable('The OpenVINO worker returned an invalid protocol object.')
    return value


def _unlink(path):
    for attempt in range(6):
        try:
            path.unlink(missing_ok=True)
            return
        except PermissionError:
            if attempt == 5:
                raise
            time.sleep(.01*(attempt+1))


def _pid_alive(pid):
    if type(pid) is not int or pid <= 0:
        return False
    if os.name != 'nt':
        return True  # Never infer that a foreign process is safe to clean up.
    import ctypes
    from ctypes import wintypes
    api = ctypes.WinDLL('kernel32', use_last_error=True)
    api.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    api.OpenProcess.restype = wintypes.HANDLE
    api.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    api.GetExitCodeProcess.restype = wintypes.BOOL
    api.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = api.OpenProcess(0x1000, False, pid)
    if not handle:
        # Access denied is not evidence that a potentially active process died.
        return ctypes.get_last_error() == 5
    try:
        code = wintypes.DWORD()
        return not api.GetExitCodeProcess(handle, ctypes.byref(code)) or code.value == 259
    finally:
        api.CloseHandle(handle)


def _worker_root(store):
    root = (store.root/'openvino-speech/workers').resolve()
    if not root.is_relative_to(store.root.resolve()):
        raise OpenVINOUnavailable('The managed OpenVINO worker location is outside this app data directory.')
    return root


def _prune_worker_history(store):
    """Remove only completed, manifest-owned leaves; preserve active/unknowns."""
    root = _worker_root(store)
    if not root.exists():
        return 0
    with _history_lock:
        active = {worker.directory.resolve() for worker in list(_workers)
            if worker.directory is not None and worker.worker_status()['running']}
        candidates = []
        for folder in root.iterdir():
            if folder.is_symlink() or not folder.is_dir() or folder.resolve().parent != root or not re.fullmatch('[a-f0-9]{32}', folder.name) or folder.resolve() in active:
                continue
            try:
                config = _read(folder/'worker.json')
                if config.get('protocol') != PROTOCOL or config.get('session') != folder.name or Path(config.get('directory', '')).resolve() != folder.resolve():
                    continue
                leaves = list(folder.iterdir())
                def known(path):
                    name = path.name
                    return not path.is_symlink() and path.is_file() and path.resolve().parent == folder.resolve() and bool(re.fullmatch(
                        r'(?:worker\.json|worker\.log|ready\.json|progress\.json|owner\.json|[a-f0-9]{32}\.(?:request\.json|result\.json|wav))'
                        r'(?:\.[a-f0-9]{32}\.part)?|[a-f0-9]{32}\.wav\.part', name))
                if not all(known(path) for path in leaves):
                    continue
                owner = _read(folder/'owner.json') if (folder/'owner.json').is_file() else {}
                ready = _read(folder/'ready.json') if (folder/'ready.json').is_file() else {}
                if any(_pid_alive(pid) for pid in (owner.get('pid'), ready.get('pid'))):
                    continue
                modified = (folder/'worker.json').stat().st_mtime
                # A second app process might still be starting and not yet
                # have published its ownership receipt. Allow startup grace.
                if not owner and not ready and time.time()-modified < 300:
                    continue
                candidates.append((modified, folder, leaves, sum(path.stat().st_size for path in leaves)))
            except (OSError, ValueError, RuntimeError, TypeError):
                continue
        candidates.sort(key=lambda row: row[0])
        count, total, removed = len(candidates), sum(row[3] for row in candidates), 0
        for _, folder, leaves, size in candidates:
            if count <= MAX_COMPLETED_SESSIONS and total <= MAX_HISTORY_BYTES:
                break
            try:
                if folder.resolve().parent != root or folder.is_symlink():
                    continue
                for path in leaves:
                    if path.is_symlink() or path.resolve().parent != folder.resolve():
                        raise OSError('A managed session changed during history cleanup.')
                    _unlink(path)
                folder.rmdir()
            except OSError:
                continue
            count, total, removed = count-1, total-size, removed+1
        return removed


class OpenVINOModel:
    device = 'openvino:cpu'
    sampling_rate = 24000

    def __init__(self, store, checkpoint, *, timeout=300.):
        self.store, self.checkpoint, self.timeout = store, dict(checkpoint), timeout
        try:
            self.variant = _resolve(store, checkpoint)
        except (OSError, ValueError, RuntimeError) as error:
            raise OpenVINOUnavailable('The prepared OpenVINO variant could not be verified.') from error
        if not self.variant:
            raise OpenVINOUnavailable('No verified OpenVINO variant matches this checkpoint.')
        self.session = uuid.uuid4().hex
        self.process, self._job, self._log = None, None, None
        self._worker_pid = None
        self.directory = None
        self.requests_completed = 0
        self._prompt_cache_entries = 0
        self._closed = False
        self._request_lock = threading.Lock()
        _workers.add(self)
        self._mymio_cpu_sampler = lambda: {'mode': 'inactive', 'requested_mode': (self.store.data.get('model_memory_settings') or {}).get('speech_cpu_mode', 'auto'),
            'hardware_supported': True, 'fallback': False, 'effective_threads': _threads(self.store),
            'message': 'Prepared OpenVINO INT8 diffusion forward; FP32 codec and dynamic input shapes. PyTorch CPU precision applies only to fallback.'}

    def worker_status(self):
        alive = self.process is not None and self.process.poll() is None
        return {'running': alive, 'loaded': alive, 'pid': self.process.pid if alive else None,
            'worker_pid': self._worker_pid if alive else None,
            'requests_completed': self.requests_completed, 'prompt_cache_entries': self._prompt_cache_entries,
            'prompt_cache_scope': 'isolated-openvino-reference-cache', 'variant_id': self.variant['variant_id'],
            'shape_policy': 'dynamic', 'source_commit': COMMIT}

    def _wait(self, path, cancelled, timeout, *, request_id=None):
        deadline = time.monotonic()+timeout
        last_progress = None
        while time.monotonic() < deadline:
            if cancelled is not None and cancelled.is_set():
                raise OpenVINOCancelled('OpenVINO speech was stopped before its audio was published.')
            if self.process is None or self.process.poll() is not None:
                raise OpenVINOUnavailable('The owned OpenVINO worker stopped. Its diagnostic log is retained.')
            available = available_host_bytes()
            if available is not None and available < int(1.5*GIB):
                raise OpenVINOUnavailable('OpenVINO speech stopped because free system memory fell below 1.5 GB.')
            if self._log is not None and Path(self._log.name).stat().st_size > MAX_LOG:
                raise OpenVINOUnavailable('OpenVINO speech exceeded its bounded diagnostic log size.')
            if path.is_file():
                value = _read(path)
                if value.get('session') != self.session or value.get('protocol') != PROTOCOL:
                    raise OpenVINOUnavailable('OpenVINO worker identity did not match its owned session.')
                return value
            progress = self.directory/'progress.json'
            if progress.is_file():
                value = _read(progress)
                encoded = json.dumps(value, sort_keys=True)
                if encoded != last_progress and value.get('session') == self.session and value.get('request_id') == request_id:
                    last_progress = encoded
                    from .omnivoice_runtime import _report_stage
                    _report_stage(self.store, str(value.get('stage') or 'Generating OpenVINO speech')[:180],
                        progress=value.get('progress'), progress_basis=value.get('progress_basis', 'unknown'),
                        eta_seconds=value.get('eta_seconds'), details={'backend': 'openvino',
                            **value.get('details', {})})
            time.sleep(.05)
        raise OpenVINOUnavailable('The bounded OpenVINO speech worker took too long. Its owned process was stopped.')

    def start(self, cancelled=None):
        if cancelled is not None and cancelled.is_set():
            raise OpenVINOCancelled('OpenVINO speech was stopped before loading.')
        if self.worker_status()['running']:
            return
        if self._closed:
            raise OpenVINOUnavailable('The OpenVINO worker has been released.')
        if not _platform_supported():
            raise OpenVINOUnavailable('The optional OpenVINO worker currently supports Windows x64. Use PyTorch CPU on this platform.')
        if self.process is not None:
            self.stop()
        available = available_host_bytes()
        if available is not None and available < MIN_START_BYTES:
            raise OpenVINOUnavailable('Not enough free system memory to start OpenVINO speech. Close unused applications and retry.')
        # Re-verify at admission, without installing/downloading or mutating the
        # selected model. A changed artifact cannot reuse a prepared cache key.
        try:
            current = _resolve(self.store, self.checkpoint)
        except (OSError, ValueError, RuntimeError) as error:
            raise OpenVINOUnavailable('The prepared OpenVINO variant changed before loading.') from error
        if not current or _fingerprint(current, self.store) != _fingerprint(self.variant, self.store):
            raise OpenVINOUnavailable('The prepared OpenVINO variant changed before loading. Prepare/check it again.')
        _prune_worker_history(self.store)
        self.directory = _worker_root(self.store)/self.session
        self.directory.mkdir(parents=True)
        cache = self.store.root/'openvino-speech/cache'/self.variant['variant_id']
        if not cache.resolve().is_relative_to(self.store.root.resolve()):
            raise OpenVINOUnavailable('The managed OpenVINO reference cache is outside this app data directory.')
        config = {'protocol': PROTOCOL, 'session': self.session, 'checkpoint': self.checkpoint,
            'variant': self.variant, 'directory': str(self.directory.resolve()), 'cache_root': str(cache.resolve()),
            'threads': _threads(self.store), 'memory_settings': {'speech_cpu_mode': 'compatible',
                'speech_cpu_threads': _threads(self.store)}, 'shape_policy': 'dynamic'}
        config_path = self.directory/'worker.json'
        _write(config_path, config)
        self._log = (self.directory/'worker.log').open('wb')
        env = {**os.environ, 'PYTHONUTF8': '1', 'PYTHONIOENCODING': 'utf-8', 'CUDA_VISIBLE_DEVICES': '',
            'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1', 'TOKENIZERS_PARALLELISM': 'false',
            'HF_HUB_DISABLE_TELEMETRY': '1', 'DO_NOT_TRACK': '1',
            'OMP_NUM_THREADS': str(config['threads']), 'MKL_NUM_THREADS': str(config['threads']),
            'OPENBLAS_NUM_THREADS': str(config['threads']), 'PYTHONPATH': str(Path(__file__).resolve().parents[1])}
        from .owned_native_process import spawn_owned
        from .omnivoice_runtime import _report_stage
        _report_stage(self.store, 'Loading prepared OpenVINO speech model', details={'backend': 'openvino'})
        try:
            self.process, self._job = spawn_owned([str(self.variant['tools_python']), '-X', 'utf8', '-m',
                'mymio_heart.openvino_inference_worker', '--config', str(config_path.resolve())],
                cwd=self.directory, env=env, stdin=subprocess.DEVNULL, stdout=self._log, stderr=self._log,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            _write(self.directory/'owner.json', {'protocol': PROTOCOL, 'session': self.session, 'pid': self.process.pid})
            ready = self._wait(self.directory/'ready.json', cancelled, 120.)
            # Windows venv python.exe may be a launcher which owns a second
            # interpreter PID. Its entire descendant tree is in our Job; the
            # private random session and variant identify this worker rather
            # than assuming the interpreter is the Popen ownership-root PID.
            worker_pid = ready.get('pid')
            if type(worker_pid) is not int or worker_pid <= 0 or ready.get('variant_id') != self.variant['variant_id'] or not ready.get('loaded'):
                raise OpenVINOUnavailable('The OpenVINO worker failed its owned model handshake.')
            self._worker_pid = worker_pid
            from .observability import observe
            observe(self.store, category='model', event='openvino_worker_started', message='Prepared OpenVINO speech is ready.',
                details={'pid': self.process.pid, 'variant_id': self.variant['variant_id'], 'shape_policy': 'dynamic'})
        except BaseException:
            self.stop()
            raise

    def generate(self, reference, text, speed, controls, *, cancelled=None):
        with self._request_lock:
            self.start(cancelled)
            identifier = uuid.uuid4().hex
            request = {'protocol': PROTOCOL, 'session': self.session, 'request_id': identifier,
                'reference': reference, 'text': text, 'speed': speed, 'controls': controls}
            from .observability import observe
            observe(self.store, category='speech', event='openvino_generation_started', message='Generating prepared OpenVINO speech.',
                details={'request_id': identifier, 'backend': 'openvino', 'pid': self.process.pid})
            began = time.perf_counter()
            try:
                _write(self.directory/(identifier+'.request.json'), request)
                result = self._wait(self.directory/(identifier+'.result.json'), cancelled, self.timeout, request_id=identifier)
                if result.get('request_id') != identifier:
                    raise OpenVINOUnavailable('The OpenVINO result did not match its owned request.')
                if not result.get('complete'):
                    raise OpenVINOUnavailable(str(result.get('message') or 'OpenVINO generation failed.')[:250])
                path = self.directory/(identifier+'.wav')
                if path.stat().st_size > 24000*2*300+65536:
                    raise OpenVINOUnavailable('OpenVINO speech returned an oversized WAV.')
                audio, rate = decode_wave(path.read_bytes())
                passages = result.get('passage_count', 1)
                self.last_passage_count = passages if type(passages) is int and 1 <= passages <= 5000 else 1
                preparation = result.get('preparation_seconds', 0.)
                self.last_preparation_seconds = preparation if type(preparation) in (int, float) and 0 <= preparation <= time.perf_counter() - began else 0.
                self.requests_completed += 1
                count = result.get('prompt_cache_entries')
                self._prompt_cache_entries = count if type(count) is int and 0 <= count <= 24 else 0
                observe(self.store, category='speech', event='openvino_generation_complete', message='Prepared OpenVINO speech completed.',
                    details={'request_id': identifier, 'backend': 'openvino', 'generation_seconds': time.perf_counter()-began,
                        'audio_seconds': len(audio)/rate, 'prompt_cache_entries': result.get('prompt_cache_entries')})
                return audio, rate
            except BaseException:
                self.stop()
                raise
            finally:
                # Published audio belongs to the engine's existing store. Do
                # not retain a second unbounded copy or donor text requests.
                for suffix in ('.request.json', '.result.json', '.wav'):
                    try:
                        _unlink(self.directory/(identifier+suffix))
                    except OSError:
                        observe(self.store, category='speech', event='openvino_scratch_cleanup_deferred', level='warning',
                            message='A temporary OpenVINO file is still locked; the completed speech remains available.',
                            details={'request_id': identifier, 'suffix': suffix})

    def stop(self):
        process, self.process = self.process, None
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
            self._prompt_cache_entries = 0
            self._worker_pid = None
        if process is not None:
            from .observability import observe
            observe(self.store, category='model', event='openvino_worker_stopped', message='The owned OpenVINO worker released its models.',
                details={'pid': process.pid, 'requests_completed': self.requests_completed})
            try:
                _prune_worker_history(self.store)
            except (OSError, ValueError, RuntimeError):
                pass

    def close(self):
        self._closed = True
        self.stop()

    def __del__(self):
        try:
            self.stop()
        except Exception:
            pass

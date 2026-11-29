"""One bounded, persistent native chat subprocess per Heart store."""
from __future__ import annotations

import atexit
from contextlib import asynccontextmanager, contextmanager
import json
import math
import os
from pathlib import Path
import queue
import signal
import subprocess
import sys
import threading
import time
import uuid
import weakref

from .chat_hardware import DEVICES, GPU_BACKENDS, available_backend_ids, gpu_layer_limit, requested_device, resolve_device, unavailable_reason

MAX_REQUEST_BYTES = 131072
MAX_RESPONSE_BYTES = 65536
IDLE_SECONDS = 300
FORMATS = {'qwen-nonthinking', 'chatml', 'llama-3', 'gguf-native', 'gemma4'}


class ContextBudgetError(RuntimeError):
    pass


class WorkerProtocolError(RuntimeError):
    pass


class WorkerRuntimeUnavailable(RuntimeError):
    pass


class WorkerTimeout(RuntimeError):
    pass


class InferenceCancelled(RuntimeError):
    pass


def _runtime_stage(stage, *, details=None):
    """Forward only metadata stages to the inherited operation context."""
    from .observability import current_observer, current_operation_id
    observer, identifier = current_observer(), current_operation_id()
    if observer is not None and identifier is not None:
        observer.update(identifier, stage=stage, progress=None, progress_basis='unknown',
                        eta_seconds=None, status='running', details={} if details is None else details)


def worker_command():
    return [sys.executable, '-u', '-m', 'mymio_heart.chat_worker', '--persistent']


def worker_environment(runtime=None):
    """Isolate worker startup from native libraries' process-wide RNG options.

    F5's random default seed can exceed uint32 and is copied into
    PYTHONHASHSEED by its seeding utility. Python rejects that value before our
    worker protocol or model can start. Sanitize only the owned child's copy.
    """
    environment = os.environ.copy()
    seed = environment.get('PYTHONHASHSEED')
    if seed is not None and seed != 'random':
        try:
            valid = seed.isascii() and seed.isdecimal() and 0 <= int(seed) <= 4294967295
        except ValueError:
            valid = False
        if not valid:
            environment.pop('PYTHONHASHSEED', None)
    environment['PYTHONUTF8'] = '1'
    environment['PYTHONIOENCODING'] = 'utf-8:backslashreplace'
    if runtime is not None:
        previous = environment.get('PYTHONPATH')
        environment['PYTHONPATH'] = str(runtime) + (os.pathsep + previous if previous else '')
        environment['MYMIO_GGUF_RUNTIME'] = str(runtime)
        environment['PYTHONSAFEPATH'] = '1'
        environment['PYTHONDONTWRITEBYTECODE'] = '1'
    else:
        environment.pop('MYMIO_GGUF_RUNTIME', None)
    return environment


def stop_process(process):
    if process.poll() is not None:
        return
    if os.name == 'nt':
        try:
            subprocess.run(['taskkill.exe', '/PID', str(process.pid), '/T', '/F'], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0), timeout=5, check=False)
        except (OSError, subprocess.TimeoutExpired):
            pass
    else:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    try:
        process.wait(timeout=2)
    except subprocess.TimeoutExpired:
        try:
            if os.name == 'nt':
                process.kill()
            else:
                os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait(timeout=3)


class LocalChatRuntime:
    def __init__(self, root: Path, *, command=None, idle_seconds=IDLE_SECONDS):
        self.root = Path(root).resolve()
        self.command = command
        self.idle_seconds = idle_seconds
        self.memory_mode = 'auto'
        self.residency_pins = 0
        self.cpu_threads = 0
        self.device = 'auto'
        self.gpu_layers = -1
        self.idle_generation = 0
        self.idle_deadline = None
        self.operation = threading.Lock()
        # Idle eviction is background housekeeping, not competing inference.
        # A new request may wait for that handoff within its own time budget.
        self._eviction_gate = threading.Lock()
        self.state = threading.RLock()
        self.process = None
        self.reader = self.writer = self.timer = self.log = None
        self.responses = None
        self.signature = None
        self.model_id = None
        self.model_loaded = False
        self.runtime_package = None
        self.last_activity = None
        self.last_activity_monotonic = None
        self.metrics = None
        self.last_worker_transition = None
        self.last_hardware = None
        self._vulkan_retry_at = 0.0
        self.closed = False

    @staticmethod
    def _put(responses, item):
        try:
            responses.put_nowait(item)
        except queue.Full:
            try:
                responses.get_nowait()
            except queue.Empty:
                pass
            try:
                responses.put_nowait(WorkerProtocolError('The local worker sent too many responses.'))
            except queue.Full:
                pass

    @classmethod
    def _read_output(cls, process, responses):
        try:
            while True:
                raw = process.stdout.readline(MAX_RESPONSE_BYTES + 1)
                if not raw:
                    raise WorkerProtocolError('The local chat worker stopped unexpectedly. Try a smaller model, fewer GPU layers, or CPU. Repair the local AI runtime if the problem persists.')
                if len(raw) > MAX_RESPONSE_BYTES or not raw.endswith(b'\n'):
                    raise WorkerProtocolError('The local worker returned an oversized or incomplete response.')
                value = json.loads(raw)
                if not isinstance(value, dict):
                    raise WorkerProtocolError('The local worker response was invalid.')
                cls._put(responses, value)
        except (ValueError, OSError, WorkerProtocolError) as error:
            cls._put(responses, error if isinstance(error, WorkerProtocolError) else WorkerProtocolError('The local worker response could not be verified.'))

    @classmethod
    def _write_input(cls, process, responses, packet):
        try:
            remaining = memoryview(packet)
            while remaining:
                written = process.stdin.write(remaining[:16384])
                if not written:
                    raise OSError('Worker input closed')
                remaining = remaining[written:]
            process.stdin.flush()
        except (OSError, ValueError):
            cls._put(responses, WorkerProtocolError('The local chat worker could not receive this request.'))

    @staticmethod
    def _receive(responses, deadline, cancelled=None):
        while True:
            if cancelled is not None and cancelled.is_set():
                raise InferenceCancelled('The local AI request was stopped. Your answers are unchanged.')
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError
            try:
                value = responses.get(timeout=min(.1, remaining) if cancelled is not None else remaining)
            except queue.Empty as error:
                if cancelled is not None:
                    continue
                raise TimeoutError from error
            if isinstance(value, BaseException):
                raise value
            return value

    def _cancel_idle(self):
        with self.state:
            self.idle_generation += 1
            self.idle_deadline = None
            if self.timer is not None:
                self.timer.cancel()
                self.timer = None

    def _start(self, signature, model_id, deadline, cancelled=None, *, runtime=None):
        self._stop_worker()
        with self.state:
            if self.closed:
                raise RuntimeError('Local chat is closing. Try again after Mymio restarts.')
            folder = self.root / 'chat'
            folder.mkdir(parents=True, exist_ok=True)
            self.log = (folder / 'inference.log').open('ab')
            try:
                process = subprocess.Popen(self.command or worker_command(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                    stderr=self.log, bufsize=0, env=worker_environment(runtime), creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0), start_new_session=os.name != 'nt')
            except BaseException:
                self.log.close()
                self.log = None
                raise
            responses = queue.Queue(maxsize=4)
            self.process, self.responses = process, responses
            self.signature, self.model_id = signature, model_id
            self.model_loaded = False
            self.runtime_package = runtime
            self.last_hardware = None
            self.reader = threading.Thread(target=self._read_output, args=(process, responses), daemon=True, name=f'MymioChatRead-{process.pid}')
            self.reader.start()
        ready = self._receive(responses, deadline, cancelled)
        if ready.get('type') != 'ready' or ready.get('protocol') != 1:
            raise WorkerProtocolError('The installed local chat worker protocol is incompatible. Repair Mymio and retry.')

    def _stop_worker(self):
        self._cancel_idle()
        with self.state:
            process, reader, writer, log = self.process, self.reader, self.writer, self.log
            runtime_package = self.runtime_package
        if process is not None:
            if runtime_package is not None and process.poll() is None and (writer is None or not writer.is_alive()):
                # EOF lets GGML unload its DLLs before the Windows launcher
                # exits. A stuck native call still uses the bounded force stop.
                try:
                    process.stdin.close()
                    process.wait(timeout=1)
                except (OSError, subprocess.TimeoutExpired):
                    pass
            stop_process(process)
            # Killing and reaping closes the child pipe endpoints. The bounded
            # reader and request writer can now finish without abandoned I/O.
            for thread in (reader, writer):
                if thread is not None and thread is not threading.current_thread():
                    thread.join(timeout=3)
                    if thread.is_alive():
                        raise RuntimeError('The local chat worker could not close its I/O safely. Restart Mymio before retrying.')
            for stream in (process.stdin, process.stdout):
                if stream is not None:
                    stream.close()
        with self.state:
            if self.process is process:
                self.process = self.reader = self.writer = self.responses = self.log = None
                self.signature = self.model_id = None
                self.model_loaded = False
                self.runtime_package = None
        if log is not None:
            log.close()

    def _idle_timer(self, delay, generation):
        timer = threading.Timer(delay, self._evict, args=(generation,))
        timer.daemon = True
        timer.name = 'MymioChatIdle'
        self.timer = timer
        timer.start()

    def _retry_idle_eviction(self, generation):
        # A cancelled callback may already be executing. Retry only its
        # still-current generation; a new request invalidates it before I/O.
        with self.state:
            if (generation == self.idle_generation and self.memory_mode == 'auto'
                    and not self.residency_pins and not self.closed and self.process is not None):
                self._idle_timer(0.05, generation)

    def _evict(self, generation=None):
        if not self._eviction_gate.acquire(blocking=False):
            self._retry_idle_eviction(generation)
            return
        try:
            if not self.operation.acquire(blocking=False):
                self._retry_idle_eviction(generation)
                return
            try:
                with self.state:
                    if (generation != self.idle_generation or self.memory_mode != 'auto'
                            or self.residency_pins or self.closed or self.process is None or self.idle_deadline is None):
                        return
                    remaining = self.idle_deadline - time.monotonic()
                    if remaining > 0:
                        self._idle_timer(remaining, generation)
                        return
                self._stop_worker()
            finally:
                self.operation.release()
        finally:
            self._eviction_gate.release()

    def _schedule_idle(self):
        self._cancel_idle()
        with self.state:
            if self.closed or self.residency_pins or self.process is None or self.memory_mode != 'auto':
                return
            self.idle_deadline = (self.last_activity_monotonic or time.monotonic()) + self.idle_seconds
            self._idle_timer(max(0.001, self.idle_deadline - time.monotonic()), self.idle_generation)

    def configure_memory(self, mode, idle_seconds, cpu_threads=None, device=None, gpu_layers=None):
        """Apply an idle-only policy change; never interrupt or preload a model."""
        if mode not in ('auto', 'hot', 'cold'):
            raise ValueError('Choose auto, hot or cold AI model memory.')
        if (isinstance(idle_seconds, bool) or not isinstance(idle_seconds, (int, float))
                or not math.isfinite(idle_seconds) or not 0 < idle_seconds <= 3600):
            raise ValueError('The AI idle timeout must be between zero and one hour.')
        if cpu_threads is not None:
            from .chat_worker import effective_cpu_threads
            effective_cpu_threads(cpu_threads)
        if device is not None and device not in DEVICES:
            raise ValueError('Choose a supported local AI backend.')
        if gpu_layers is not None:
            gpu_layer_limit(gpu_layers)
        if not self.operation.acquire(blocking=False):
            return False
        try:
            with self.state:
                if self.closed:
                    return False
                selected_threads = self.cpu_threads if cpu_threads is None else cpu_threads
                hardware = (self.device if device is None else device, self.gpu_layers if gpu_layers is None else gpu_layers)
                hardware_changed = hardware != (self.device, self.gpu_layers)
                if not hardware_changed and (mode, idle_seconds, selected_threads) == (self.memory_mode, self.idle_seconds, self.cpu_threads):
                    return True
                if self.residency_pins:
                    return False
                self.memory_mode, self.idle_seconds, self.cpu_threads = mode, idle_seconds, selected_threads
                self.device, self.gpu_layers = hardware
                if hardware_changed:
                    self.last_hardware = None
                    self._vulkan_retry_at = 0.0
            if mode == 'cold' or hardware_changed:
                self._stop_worker()
            else:
                self._schedule_idle()
            return True
        finally:
            self.operation.release()

    def run(self, entry, payload, timeout, *, cancelled=None):
        details = {'model_id': entry['id'], 'mode': payload.get('mode')}
        _runtime_stage('Waiting for local AI worker', details=details)
        if not isinstance(timeout, (int, float)) or not 0 < timeout <= 300:
            raise RuntimeError('The local chat timeout is invalid.')
        if cancelled is not None and cancelled.is_set():
            raise InferenceCancelled('The local AI request was stopped. Your answers are unchanged.')
        if payload.get('chat_format') not in FORMATS:
            raise RuntimeError('This model has no verified supported chat format.')
        path = Path(payload['model_path']).resolve()
        if not path.is_relative_to(self.root) or not path.is_file():
            raise RuntimeError('Download the selected local model before generating a reply.')
        stat = path.stat()
        started = time.monotonic()
        deadline = started + timeout
        if cancelled is None:
            acquired = self._eviction_gate.acquire(timeout=timeout)
        else:
            acquired = False
            while time.monotonic() < deadline and not acquired:
                if cancelled.is_set():
                    raise InferenceCancelled('The local AI request was stopped. Your answers are unchanged.')
                acquired = self._eviction_gate.acquire(timeout=min(.1, max(.001, deadline - time.monotonic())))
        if not acquired:
            raise RuntimeError('The local AI check timed out while releasing an idle model. Retry or choose a longer timeout.')
        try:
            if time.monotonic() >= deadline:
                raise RuntimeError('The local AI check timed out while releasing an idle model. Retry or choose a longer timeout.')
            if not self.operation.acquire(blocking=False):
                raise RuntimeError('The local chat model is busy. Keep this item for review and retry shortly.')
        finally:
            self._eviction_gate.release()
        self._cancel_idle()
        try:
            with self.state:
                if self.closed:
                    raise RuntimeError('Local chat is closing. Try again after Mymio restarts.')
                configured_threads = self.cpu_threads
                configured_device, configured_layers = self.device, self.gpu_layers
            from .chat_worker import cpu_thread_settings
            requested_threads = payload.get('cpu_threads', configured_threads)
            cpu_threads, batch_threads = cpu_thread_settings(requested_threads)
            device = payload.get('device', configured_device)
            layers = gpu_layer_limit(payload.get('gpu_layers', configured_layers))
            from .chat_vulkan_runtime import runtime_path
            runtime = runtime_path(self.root) if device == 'vulkan' and layers else None
            if runtime and time.monotonic() < self._vulkan_retry_at:
                runtime = None
                selected = 'cpu'
                fallback = True
            else:
                selected, fallback = device, False
            request = {**payload, 'cpu_threads': requested_threads, 'gpu_layers': 0 if fallback else layers, 'device': selected}
            identity = (str(path), stat.st_size, stat.st_mtime_ns)
            settings = (payload['chat_format'], payload.get('context_length'), cpu_threads, batch_threads)
            signature = (*identity, selected, request['gpu_layers'], runtime, *settings)
            try:
                result = self._worker_request(entry, request, signature, deadline, cancelled, details, runtime=runtime)
            except (WorkerRuntimeUnavailable, WorkerProtocolError, OSError):
                if runtime is None:
                    raise
                self._stop_worker()
                self._vulkan_retry_at = time.monotonic() + 60
                if cancelled is not None and cancelled.is_set():
                    raise InferenceCancelled('The local AI request was stopped. Your answers are unchanged.')
                _runtime_stage('Retrying local AI on CPU', details=details)
                cpu = {**request, 'device': 'cpu', 'gpu_layers': 0}
                signature = (*identity, 'cpu', 0, None, *settings)
                result = self._worker_request(entry, cpu, signature, deadline, cancelled, details)
                fallback = True
            if fallback:
                result.update(device='cpu', gpu_layers=0, device_message='The optional Vulkan runtime could not start. Local AI used CPU. Recheck graphics devices or prepare the Vulkan runtime again.')
            result.setdefault('timings', {})['request_seconds'] = time.monotonic() - started
            _runtime_stage('Finishing local AI response', details=details)
            with self.state:
                self.model_loaded = True
                self.last_activity = time.time()
                self.last_activity_monotonic = time.monotonic()
                self.metrics = result.get('timings')
                self.last_worker_transition = result['worker_transition']
                if result.get('device') in DEVICES[1:]:
                    self.last_hardware = {'requested_device': device, 'gpu_layers': layers, 'device': result['device'],
                                          'loaded_gpu_layers': result.get('gpu_layers'), 'message': result.get('device_message')}
            return result
        except ContextBudgetError:
            # A short-input retry may reuse the correctly loaded model.
            raise
        except TimeoutError as error:
            self._stop_worker()
            raise WorkerTimeout('The local AI check timed out. Keep this item for manual review or choose a smaller model.') from error
        except BaseException:
            self._stop_worker()
            raise
        finally:
            try:
                if self.memory_mode == 'cold' and not self.residency_pins:
                    _runtime_stage('Releasing local AI model', details=details)
                    self._stop_worker()
                else:
                    self._schedule_idle()
            finally:
                self.operation.release()

    def _worker_request(self, entry, payload, signature, deadline, cancelled, details, *, runtime=None):
        if time.monotonic() >= deadline:
            raise TimeoutError
        request_id = uuid.uuid4().hex
        packet = (json.dumps({**payload, 'id': request_id, 'op': 'infer',
                             'progress_events': True}, ensure_ascii=True) + '\n').encode()
        if len(packet) > MAX_REQUEST_BYTES:
            raise ContextBudgetError('Shorten your persona answers or message to fit this model.')
        with self.state:
            running = self.process is not None and self.process.poll() is None
            reused_process = running and self.signature == signature
            previous_model = self.model_id if running else None
        worker_start_seconds = 0.0
        transition = 'reused_worker'
        if not reused_process:
            transition = ('cold_start' if previous_model is None else
                          'model_switch' if previous_model != entry['id'] else 'worker_reload')
            stage = 'Switching local AI models' if transition == 'model_switch' else 'Starting local AI worker'
            _runtime_stage(stage, details={**details, 'worker_transition': transition})
            worker_started = time.monotonic()
            if runtime is not None:
                self._start(signature, entry['id'], deadline, cancelled, runtime=runtime)
            elif cancelled is None:
                self._start(signature, entry['id'], deadline)
            else:
                self._start(signature, entry['id'], deadline, cancelled)
            worker_start_seconds = time.monotonic() - worker_started
        _runtime_stage('Preparing local AI response', details=details)
        with self.state:
            if self.closed or self.process is None:
                raise RuntimeError('Local chat is closing. Try again after Mymio restarts.')
            process, responses = self.process, self.responses
            self.writer = threading.Thread(target=self._write_input, args=(process, responses, packet), daemon=True, name=f'MymioChatWrite-{process.pid}')
            self.writer.start()
            writer = self.writer
        seen_stages, last_stage = set(), -1
        while True:
            result = self._receive(responses, deadline, cancelled)
            if result.get('id') != request_id:
                raise WorkerProtocolError('The local worker response did not match the active request.')
            if result.get('type') != 'progress':
                break
            phase = result.get('stage')
            if not isinstance(phase, str):
                raise WorkerProtocolError('The local worker progress response could not be verified.')
            order = {'loading': 0, 'generating': 1}.get(phase, -1)
            if (set(result) != {'type', 'id', 'stage'} or phase in seen_stages
                    or order <= last_stage or order < 0 or len(seen_stages) >= 2):
                raise WorkerProtocolError('The local worker progress response could not be verified.')
            seen_stages.add(phase)
            last_stage = order
            _runtime_stage('Loading local AI model' if phase == 'loading' else 'Generating local AI response', details=details)
        writer.join(timeout=max(0.001, deadline - time.monotonic()))
        if writer.is_alive():
            raise TimeoutError
        if not result.get('ok') or not isinstance(result.get('text'), str):
            if result.get('code') == 'context_budget':
                with self.state:
                    self.model_loaded = True
                    self.last_activity = time.time()
                    self.last_activity_monotonic = time.monotonic()
                raise ContextBudgetError('Shorten your persona answers or message to fit this model.')
            if result.get('code') == 'chat_format':
                raise RuntimeError('This GGUF has no compatible embedded chat template. Select an explicit supported chat format, or update the local runtime.')
            if result.get('code') == 'runtime_unavailable':
                raise WorkerRuntimeUnavailable('The local AI runtime could not start. Use Setup / repair to restore a CPU-compatible runtime or check the GPU runtime and driver.')
            raise RuntimeError('Local chat inference could not finish. Check the selected model and runtime.')
        result['worker_pid'] = process.pid
        result['reused_model'] = bool(reused_process and result.get('reused_model'))
        result['worker_transition'] = transition
        result.setdefault('timings', {})['worker_start_seconds'] = worker_start_seconds
        return result

    def status(self):
        with self.state:
            alive = self.process is not None and self.process.poll() is None
            countdown = max(0.0, min(self.idle_seconds, self.idle_deadline - time.monotonic())) if alive and self.idle_deadline is not None and not self.operation.locked() else None
            from .chat_worker import cpu_thread_settings
            threads, batch_threads = cpu_thread_settings(self.cpu_threads)
            loaded_hardware = self.last_hardware if alive and self.model_loaded else None
            return {'worker_running': alive, 'worker_pid': self.process.pid if alive else None,
                    'model_id': self.model_id if alive else None, 'busy': self.operation.locked() or bool(self.residency_pins),
                    'operation_resident': bool(self.residency_pins),
                    'model_loaded': bool(alive and self.model_loaded),
                    'last_activity': self.last_activity, 'timings': self.metrics, 'worker_transition': self.last_worker_transition,
                    'memory_mode': self.memory_mode, 'idle_timeout_seconds': self.idle_seconds,
                    'release_in_seconds': countdown, 'cpu_threads': self.cpu_threads,
                    'effective_cpu_threads': threads, 'effective_cpu_threads_batch': batch_threads,
                    'loaded_cpu_threads': self.signature[-2] if alive and self.signature else None,
                    'loaded_cpu_threads_batch': self.signature[-1] if alive and self.signature else None,
                    'loaded_device': loaded_hardware['device'] if loaded_hardware else None,
                    'loaded_gpu_layers': loaded_hardware['loaded_gpu_layers'] if loaded_hardware else None,
                    'device_message': self.last_hardware['message'] if self.last_hardware else None,
                    'last_hardware': self.last_hardware}

    def close(self):
        with self.state:
            self.closed = True
        self._stop_worker()


_registry = weakref.WeakKeyDictionary()
_registry_lock = threading.Lock()


def runtime_for(store):
    # Request-local sandbox views share the real Heart's one owned worker.
    # Their data/settings stay isolated; residency and threads remain global.
    store = getattr(store, 'runtime_owner', store)
    with _registry_lock:
        if store not in _registry:
            runtime = LocalChatRuntime(store.root)
            _registry[store] = runtime
            # A short-lived research/test Store must not orphan a warm native
            # child merely because its weak registry key was garbage-collected.
            weakref.finalize(store, runtime.close)
        runtime = _registry[store]
    from .model_memory import memory_settings
    value = memory_settings(store)
    runtime.configure_memory(value['ai_mode'], value['idle_minutes'] * 60, value['ai_cpu_threads'],
                             value.get('ai_device'), value.get('ai_gpu_layers'))
    return runtime


def apply_runtime_memory(store, settings=None):
    """Configure an existing idle runtime without starting any subprocess."""
    from .model_memory import memory_settings
    value = memory_settings(store) if settings is None else settings
    with _registry_lock:
        runtime = _registry.get(store)
    return runtime.configure_memory(value['ai_mode'], value['idle_minutes'] * 60, value['ai_cpu_threads'],
                                    value.get('ai_device'), value.get('ai_gpu_layers')) if runtime is not None else True


@contextmanager
def keep_model_for_operation(store):
    """Share a model across one multi-batch task, honoring Cold at task end."""
    runtime = runtime_for(store)
    runtime._cancel_idle()
    with runtime.state:
        if runtime.closed:
            raise RuntimeError('Local AI is closing. Reopen Mymio before improving answers.')
        runtime.residency_pins += 1
    try:
        yield runtime
    finally:
        with runtime.state:
            runtime.residency_pins -= 1
            final = runtime.residency_pins == 0
        # Another native request may have acquired the shared worker between
        # batches. Its own finally will honor Cold after this pin is gone.
        if final and runtime.operation.acquire(blocking=False):
            try:
                if runtime.memory_mode == 'cold':
                    runtime._stop_worker()
                else:
                    runtime._schedule_idle()
            finally:
                runtime.operation.release()


@asynccontextmanager
async def keep_model_for_request(store):
    """Reuse sequential AI stages, then honor Cold off the ASGI event loop.

    Entering this scope loads no model. Owned inference still enforces its
    normal model selection, mutex, training gate, deadlines and cancellation.
    Nested scopes (a persona reply inside Sandbox) release on the final exit.
    """
    from .request_receipts import owned_thread
    scope = keep_model_for_operation(store)
    entered = False
    def enter():
        nonlocal entered
        runtime = scope.__enter__()
        entered = True
        return runtime
    try:
        # Applying a changed memory policy can evict an earlier worker, too.
        runtime = await owned_thread(enter)
        yield runtime
    finally:
        # Stopping a native worker can wait for process shutdown. A cancelled
        # HTTP request must join that cleanup without blocking unrelated reads.
        if entered:
            await owned_thread(scope.__exit__, None, None, None)


def run_local(store, entry, messages, mode, max_tokens, temperature, timeout, *, cancelled=None):
    from .model_memory import memory_settings
    settings = memory_settings(getattr(store, 'runtime_owner', store))
    path = (store.root / 'chat' / 'models' / entry['id'] / entry['filename']).resolve()
    payload = {'model_path': str(path), 'messages': messages, 'mode': mode, 'max_tokens': max_tokens,
               'temperature': temperature, 'device': requested_device(settings.get('ai_device', 'auto'), store.processing_device),
               'gpu_layers': settings.get('ai_gpu_layers', -1),
               'chat_format': entry.get('chat_format', 'qwen-nonthinking'), 'context_length': entry.get('context_length', 4096)}
    if cancelled is None:
        return runtime_for(store).run(entry, payload, timeout)
    return runtime_for(store).run(entry, payload, timeout, cancelled=cancelled)


def runtime_status(store):
    with _registry_lock:
        runtime = _registry.get(store)
    if runtime is not None:
        return runtime.status()
    from .model_memory import memory_settings
    from .chat_worker import cpu_thread_settings
    value = memory_settings(store)
    threads, batch_threads = cpu_thread_settings(value['ai_cpu_threads'])
    return {'worker_running': False, 'worker_pid': None, 'model_id': None, 'model_loaded': False,
            'busy': False, 'last_activity': None, 'timings': None, 'memory_mode': value['ai_mode'],
            'idle_timeout_seconds': value['idle_minutes'] * 60, 'release_in_seconds': None,
            'cpu_threads': value['ai_cpu_threads'], 'effective_cpu_threads': threads,
            'effective_cpu_threads_batch': batch_threads, 'loaded_cpu_threads': None, 'loaded_cpu_threads_batch': None,
            'loaded_device': None, 'loaded_gpu_layers': None, 'device_message': None, 'last_hardware': None}


_hardware_probe_lock = threading.Lock()
_hardware_probe_cache = {}
_HARDWARE_PROBE_TTL = 60


def probe_hardware(runtime=None, *, refresh=False):
    """Keep native driver discovery outside the web and inference processes."""
    with _hardware_probe_lock:
        cached = _hardware_probe_cache.get(runtime)
        if not refresh and cached and time.monotonic() < cached[0]:
            return cached[1]
        try:
            with subprocess.Popen([sys.executable, '-m', 'mymio_heart.chat_worker', '--probe-hardware'],
                                  stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                  env=worker_environment(runtime), creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
                                  start_new_session=os.name != 'nt') as process:
                try:
                    output, _ = process.communicate(timeout=8)
                except subprocess.TimeoutExpired:
                    stop_process(process)
                    raise
                if process.returncode or len(output) > MAX_RESPONSE_BYTES:
                    raise ValueError('Invalid hardware response')
            detected = json.loads(output)
            if not isinstance(detected, dict) or not isinstance(detected.get('gpus'), list):
                raise ValueError('Invalid hardware response')
        except (OSError, subprocess.SubprocessError, ValueError):
            detected = None
        if len(_hardware_probe_cache) >= 8:
            _hardware_probe_cache.pop(next(iter(_hardware_probe_cache)))
        _hardware_probe_cache[runtime] = (time.monotonic() + _HARDWARE_PROBE_TTL, detected)
    return detected


def hardware_status(store, *, refresh=False):
    """Return capabilities for the installed GGUF runtime without loading a model."""
    from .model_memory import memory_settings
    from .chat_vulkan_runtime import overview, runtime_path
    store = getattr(store, 'runtime_owner', store)
    settings = memory_settings(store)
    runtime = runtime_status(store)
    detected = probe_hardware(refresh=refresh)
    package = runtime_path(store.root)
    vulkan_devices = probe_hardware(package, refresh=refresh) if package else None
    optional = overview(store, package, vulkan_devices)
    preferred = settings.get('ai_device', 'auto')
    selected = requested_device(preferred, store.processing_device)
    layers = settings.get('ai_gpu_layers', -1)
    support = available_backend_ids(detected) if detected else set()
    runtime_problem = 'The local GGUF runtime could not be verified. Use Setup / repair for a CPU build or check the GPU runtime and driver.'
    effective, message = resolve_device(selected, layers, detected) if detected else (None, runtime_problem)
    if optional['available'] and selected == 'vulkan' and layers:
        effective, message = 'vulkan', None
    if detected and selected != preferred and message is None:
        message = 'Automatic local AI follows the system CPU-only preference. Choose a verified AI backend here to change it.'
    last = runtime.get('last_hardware')
    current_result = last and (last['requested_device'], last['gpu_layers']) == (selected, layers)
    loaded = bool(runtime['model_loaded'] and current_result)
    if current_result and detected:
        if loaded:
            effective = last['device']
            message = last['message'] or message
        elif message is None:
            message = last['message']
    backends = [
        {'id': key, 'label': label, 'available': key in support,
         'reason': (None if key in support else unavailable_reason(key, detected)) if detected else runtime_problem,
         'devices': [{'name': item['name'], 'description': item['description']} for item in detected['gpus'] if item['id'] == key] if detected else []}
        for key, (label, _) in GPU_BACKENDS.items()
    ]
    if optional['available']:
        vulkan = next(item for item in backends if item['id'] == 'vulkan')
        vulkan.update(available=True, reason=None, devices=[{'name': item['name'], 'description': item['description']}
                      for item in vulkan_devices['gpus'] if item['id'] == 'vulkan'])
    return {'runtime_available': detected is not None, 'cpu_name': detected['cpu_name'] if detected else None,
            'requested_device': preferred, 'effective_device': effective, 'message': message,
            'loaded_device': last['device'] if loaded else None, 'gpu_layers': layers,
            'loaded_gpu_layers': last['loaded_gpu_layers'] if loaded else None, 'gpu_backends': backends, 'optional_vulkan': optional,
            **{name: runtime[name] for name in ('cpu_threads', 'effective_cpu_threads', 'effective_cpu_threads_batch')}}


def close_runtime(store):
    with _registry_lock:
        runtime = _registry.get(store)
    if runtime is not None:
        runtime.close()


def unload_runtime(store):
    """Release an idle cached model between tasks, without closing the store."""
    with _registry_lock:
        runtime = _registry.get(store)
    if runtime is None:
        return True
    if not runtime.operation.acquire(blocking=False):
        return False
    try:
        with runtime.state:
            if runtime.residency_pins:
                return False
        runtime._stop_worker()
        return True
    finally:
        runtime.operation.release()


def close_all_runtimes():
    with _registry_lock:
        values = list(_registry.values())
    for runtime in values:
        try:
            runtime.close()
        except (OSError, RuntimeError, subprocess.TimeoutExpired):
            pass


atexit.register(close_all_runtimes)

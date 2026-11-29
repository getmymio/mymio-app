"""Bounded reference-clip leveling in one owned, model-free subprocess.

Only audio arrays and pure DSP options cross this boundary. The worker never
changes original recordings or model state. Intake creates balanced derived
reference clips once; generation and playback do not invoke this processor.
"""
from __future__ import annotations

import atexit
from collections import deque
import json
import math
import os
from pathlib import Path
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from .owned_native_process import spawn_owned

MAX_SECONDS = 300
MIN_SAMPLE_RATE = 8_000
MAX_SAMPLE_RATE = 192_000
MAX_PACKET_BYTES = 65_536
TIMEOUT_SECONDS = 30.0
IDLE_SECONDS = 120.0


class NormalizationCancelled(RuntimeError):
    _mymio_cancelled = True


class NormalizationUnavailable(RuntimeError):
    pass


def _cancelled(callback):
    if callback is not None:
        try:
            check = callback.is_set if hasattr(callback, 'is_set') else callback
            stopped = check()
        except BaseException as error:
            if getattr(error, '_mymio_cancelled', False):
                raise NormalizationCancelled('Speech volume balancing was cancelled.') from error
            raise
        if stopped:
            raise NormalizationCancelled('Speech volume balancing was cancelled.')


def _samples(samples, sample_rate):
    import numpy as np

    if isinstance(sample_rate, (bool, np.bool_)) or not isinstance(sample_rate, (int, np.integer)):
        raise ValueError('Speech volume balancing needs an integer sample rate.')
    if not MIN_SAMPLE_RATE <= int(sample_rate) <= MAX_SAMPLE_RATE:
        raise ValueError('Speech volume balancing supports sample rates from 8 to 192 kHz.')
    source = np.asarray(samples)
    if source.ndim != 1 or not source.size or source.dtype.kind not in 'fiu':
        raise ValueError('Speech volume balancing needs a nonempty mono numeric waveform.')
    if source.size > int(sample_rate) * MAX_SECONDS:
        raise ValueError('Speech volume balancing supports at most five minutes per passage.')
    with np.errstate(over='ignore', invalid='ignore'):
        result = np.array(source, dtype=np.float32, order='C', copy=True)
    if not np.isfinite(result).all():
        raise ValueError('Speech volume balancing cannot process non-finite samples.')
    return result


def _environment():
    environment = os.environ.copy()
    # These limits apply only to the DSP child; speech-model thread settings
    # in the host process stay untouched.
    for key in ('OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS',
                'NUMEXPR_NUM_THREADS', 'VECLIB_MAXIMUM_THREADS', 'BLIS_NUM_THREADS'):
        environment[key] = '1'
    environment['PYTHONUTF8'] = '1'
    environment['PYTHONIOENCODING'] = 'utf-8:backslashreplace'
    seed = environment.get('PYTHONHASHSEED')
    if seed is not None and seed != 'random':
        if not seed.isascii() or not seed.isdecimal() or not 0 <= int(seed) <= 4_294_967_295:
            environment.pop('PYTHONHASHSEED', None)
    core = str(Path(__file__).resolve().parents[1])
    environment['PYTHONPATH'] = core + (os.pathsep + environment['PYTHONPATH'] if environment.get('PYTHONPATH') else '')
    return environment


class SpeechNormalizationWorker:
    """One serial persistent child; private command injection supports tests."""

    def __init__(self, *, scratch_parent=None, command=None, timeout_seconds=TIMEOUT_SECONDS,
                 idle_seconds=IDLE_SECONDS):
        self.scratch_parent = scratch_parent
        self.command = command
        self.timeout_seconds = float(timeout_seconds)
        self.idle_seconds = float(idle_seconds)
        self._operation = threading.Lock()
        self._state = threading.RLock()
        self._process = self._job = self._temporary = self._responses = None
        self._reader = self._stderr_reader = self._timer = None
        self._stderr = deque(maxlen=16)
        self._generation = 0
        self._closed = False

    @property
    def pid(self):
        with self._state:
            return self._process.pid if self._process is not None and self._process.poll() is None else None

    @staticmethod
    def _put(responses, item):
        try:
            responses.put_nowait(item)
        except queue.Full:
            # Two unsolicited packets already mean a broken worker. The
            # caller detects the mismatch; this reader must never block.
            pass

    @classmethod
    def _read(cls, process, responses):
        try:
            while True:
                raw = process.stdout.readline(MAX_PACKET_BYTES + 1)
                if not raw:
                    raise NormalizationUnavailable('The local volume-balancing worker stopped unexpectedly.')
                if len(raw) > MAX_PACKET_BYTES or not raw.endswith(b'\n'):
                    raise NormalizationUnavailable('The volume-balancing worker sent an invalid response.')
                packet = json.loads(raw)
                if not isinstance(packet, dict):
                    raise ValueError('Expected an object')
                cls._put(responses, packet)
        except (OSError, ValueError, NormalizationUnavailable) as error:
            cls._put(responses, error if isinstance(error, NormalizationUnavailable) else
                     NormalizationUnavailable('The volume-balancing worker response could not be verified.'))

    @staticmethod
    def _read_stderr(process, target):
        try:
            while True:
                raw = process.stderr.read(1024)
                if not raw:
                    return
                target.append(raw.decode('utf-8', errors='replace'))
        except (OSError, ValueError):
            return

    def _start(self):
        with self._state:
            if self._closed:
                raise NormalizationUnavailable('Speech volume balancing is shutting down.')
            if self._timer is not None:
                self._timer.cancel()
                self._timer = None
            if self._process is not None and self._process.poll() is None:
                return self._process, self._responses, Path(self._temporary.name)
            self._stop_locked()
            temporary = tempfile.TemporaryDirectory(prefix='mymio-speech-levels-', dir=self.scratch_parent)
            root = Path(temporary.name).resolve()
            command = list(self.command) if self.command is not None else [
                sys.executable, '-u', '-m', 'mymio_heart.normalization_worker']
            command.extend(['--root', str(root)])
            try:
                process, job = spawn_owned(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE, env=_environment(), bufsize=0)
            except BaseException:
                temporary.cleanup()
                raise
            self._temporary, self._process, self._job = temporary, process, job
            self._responses = queue.Queue(maxsize=2)
            self._stderr.clear()
            self._reader = threading.Thread(target=self._read, args=(process, self._responses), daemon=True,
                                            name='speech-normalization-output')
            self._stderr_reader = threading.Thread(target=self._read_stderr, args=(process, self._stderr), daemon=True,
                                                   name='speech-normalization-stderr')
            self._reader.start()
            self._stderr_reader.start()
            return process, self._responses, root

    def _stop_locked(self):
        self._generation += 1
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None
        process, job = self._process, self._job
        self._process = self._job = self._responses = None
        if job is not None:
            job.close()  # Windows kills exactly this assigned child.
        if process is not None:
            if process.poll() is None:
                process.kill()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                # Retain the owned handles and root if reaping failed. A
                # subsequent close can retry; never pretend it was cleaned.
                self._process, self._job = process, job
                raise NormalizationUnavailable('The local volume-balancing worker could not stop.')
            for pipe in (process.stdin, process.stdout, process.stderr):
                if pipe is not None:
                    try:
                        pipe.close()
                    except OSError:
                        pass
        for thread in (self._reader, self._stderr_reader):
            if thread is not None and thread is not threading.current_thread():
                thread.join(timeout=1)
        self._reader = self._stderr_reader = None
        if self._temporary is not None:
            self._temporary.cleanup()
            self._temporary = None

    def _idle(self, generation):
        with self._state:
            if generation == self._generation and not self._operation.locked():
                self._stop_locked()

    def _schedule_idle(self):
        with self._state:
            if self._process is None or self._closed:
                return
            self._generation += 1
            generation = self._generation
            self._timer = threading.Timer(self.idle_seconds, self._idle, args=(generation,))
            self._timer.daemon = True
            self._timer.start()

    def close(self):
        with self._state:
            self._closed = True
            self._stop_locked()

    def normalize(self, samples, sample_rate, *, cancelled=None, reference_level_dbfs=None, audition_louder=False):
        import numpy as np

        _cancelled(cancelled)
        if reference_level_dbfs is not None:
            if isinstance(reference_level_dbfs, bool) or not isinstance(reference_level_dbfs, (int, float)) or not math.isfinite(reference_level_dbfs) or not -120 <= reference_level_dbfs <= 0:
                raise ValueError('The speech-level anchor must be a finite value between -120 and 0 dBFS.')
        # Waiting does not consume another worker or transfer a large array.
        while not self._operation.acquire(timeout=.05):
            _cancelled(cancelled)
            if self._closed:
                raise NormalizationUnavailable('Speech volume balancing is shutting down.')
        scratch = None
        root = None
        try:
            _cancelled(cancelled)
            # Take the private float32 copy only after the serial gate, so
            # concurrent ingestions cannot each retain another large copy.
            audio = _samples(samples, sample_rate)
            deadline = time.monotonic() + self.timeout_seconds
            try:
                process, responses, root = self._start()
                identifier = uuid.uuid4().hex
                scratch = root / identifier
                scratch.mkdir()
                np.save(scratch / 'input.npy', audio, allow_pickle=False)
                packet = {'version': 1, 'job_id': identifier, 'sample_rate': int(sample_rate), 'frames': int(audio.size)}
                if reference_level_dbfs is not None:
                    packet['reference_level_dbfs'] = float(reference_level_dbfs)
                if audition_louder:
                    packet['audition_louder'] = True
                process.stdin.write((json.dumps(packet, allow_nan=False) + '\n').encode('utf-8'))
                process.stdin.flush()
                while True:
                    _cancelled(cancelled)
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise NormalizationUnavailable('Speech volume balancing took too long and was stopped. Try a shorter passage.')
                    try:
                        response = responses.get(timeout=min(.05, remaining))
                        break
                    except queue.Empty:
                        if process.poll() is not None:
                            raise NormalizationUnavailable('The local volume-balancing worker stopped unexpectedly.')
                if isinstance(response, BaseException):
                    raise response
                if response.get('version') != 1 or response.get('job_id') != identifier:
                    raise NormalizationUnavailable('The volume-balancing response did not match this passage.')
                if response.get('ok') is not True:
                    raise NormalizationUnavailable('Speech volume balancing failed: ' + str(response.get('error', 'unknown local processing error'))[:500])
                receipt = response.get('receipt')
                if not isinstance(receipt, dict):
                    raise NormalizationUnavailable('The volume-balancing worker omitted its safety receipt.')
                # Reject NaN/Infinity anywhere in the receipt as well as audio.
                json.dumps(receipt, allow_nan=False)
                output_path = scratch / 'output.npy'
                if output_path.is_symlink() or not output_path.is_file() or output_path.stat().st_size > audio.nbytes + 1024:
                    raise NormalizationUnavailable('The volume-balancing worker returned an invalid waveform file.')
                output = np.load(output_path, allow_pickle=False, max_header_size=1024)
                if not isinstance(output, np.ndarray):
                    # An NPZ disguised as NPY owns a ZipFile handle. Close it
                    # before owned directory cleanup, particularly on Windows.
                    if hasattr(output, 'close'):
                        output.close()
                    raise NormalizationUnavailable('The volume-balancing worker returned an invalid waveform format.')
                if output.shape != audio.shape or output.dtype != np.float32 or not np.isfinite(output).all() or float(np.max(np.abs(output))) >= 1.0:
                    raise NormalizationUnavailable('Volume balancing returned unsafe or incomplete audio; no output was used.')
                _cancelled(cancelled)
                receipt = {**receipt, 'worker': {'pid': process.pid, 'execution': 'dedicated-local-dsp', 'cpu_threads': 1}}
                return output, receipt
            except NormalizationCancelled:
                with self._state:
                    self._stop_locked()
                raise
            except (OSError, ValueError, NormalizationUnavailable) as error:
                with self._state:
                    self._stop_locked()
                if isinstance(error, NormalizationUnavailable):
                    raise
                raise NormalizationUnavailable('Speech volume balancing could not complete safely.') from error
            except BaseException:
                with self._state:
                    self._stop_locked()
                raise
        finally:
            try:
                # Shutdown can remove the whole temporary root from another
                # thread. Serialize the existence check and removal with it.
                with self._state:
                    if scratch is not None and scratch.exists():
                        # This UUID child belongs to the unique TemporaryDirectory
                        # owned above; never remove caller or user recording paths.
                        if scratch.is_symlink() or scratch.resolve().parent != root:
                            raise NormalizationUnavailable('The owned volume-balancing scratch path changed; cleanup was stopped.')
                        shutil.rmtree(scratch)
            finally:
                self._operation.release()
                self._schedule_idle()


_default = None
_default_lock = threading.Lock()


def normalize_speech(samples, sample_rate, *, cancelled=None, reference_level_dbfs=None, audition_louder=False):
    global _default
    with _default_lock:
        if _default is None:
            _default = SpeechNormalizationWorker()
        worker = _default
    options = {'audition_louder': True} if audition_louder else {}
    return worker.normalize(samples, sample_rate, cancelled=cancelled, reference_level_dbfs=reference_level_dbfs, **options)


def close_normalization_worker():
    global _default
    with _default_lock:
        worker, _default = _default, None
    if worker is not None:
        worker.close()


atexit.register(close_normalization_worker)

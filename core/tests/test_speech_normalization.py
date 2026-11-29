"""Owned DSP worker integration: real process, cancellation and safe cleanup."""
from __future__ import annotations

import json
from pathlib import Path
import sys
import threading
import time

import numpy as np
import pytest

from mymio_heart.speech_normalization import (
    NormalizationCancelled, NormalizationUnavailable, SpeechNormalizationWorker,
    close_normalization_worker, normalize_speech,
)


def waveform():
    rate = 24_000
    t = np.arange(rate * 2, dtype=np.float32) / rate
    audio = (.08 * np.sin(2 * np.pi * 173 * t)).astype(np.float32)
    audio[rate:rate + rate // 2] *= .1
    audio[:rate // 10] = 0
    audio[-rate // 10:] = 0
    return audio, rate


@pytest.fixture
def workers(tmp_path):
    created = []

    def create(**kwargs):
        worker = SpeechNormalizationWorker(scratch_parent=tmp_path, **kwargs)
        created.append(worker)
        return worker

    yield create
    for worker in created:
        worker.close()
    assert not list(tmp_path.glob('mymio-speech-levels-*')), 'Owned DSP scratch was left behind.'


def script(tmp_path, body):
    path = tmp_path / 'fake_dsp.py'
    path.write_text(body, encoding='utf-8')
    return [sys.executable, '-u', str(path)]


def wait_for(predicate, timeout=3):
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() >= deadline:
            raise AssertionError('Timed out waiting for the owned test worker.')
        time.sleep(.01)


def test_real_worker_reuses_process_preserves_input_and_cleans_job_files(workers, tmp_path):
    worker = workers()
    audio, rate = waveform()
    before = audio.copy()
    result, receipt = worker.normalize(audio, rate)
    process = worker._process
    second, repeated = worker.normalize(audio, rate)
    assert receipt['worker']['pid'] == repeated['worker']['pid'] == process.pid
    assert receipt['worker']['execution'] == 'dedicated-local-dsp'
    assert receipt['worker']['cpu_threads'] == 1
    assert result.shape == audio.shape and result.dtype == np.float32
    assert np.isfinite(result).all() and np.abs(result).max() < 1
    assert np.array_equal(audio, before)
    assert np.array_equal(result, second)
    assert not np.shares_memory(audio, result)
    assert not list(Path(worker._temporary.name).iterdir())
    worker.close()
    assert process.poll() is not None
    assert not list(tmp_path.glob('mymio-speech-levels-*'))


def test_real_worker_supports_optional_level_anchor(workers):
    audio, rate = waveform()
    output, receipt = workers().normalize(audio, rate, reference_level_dbfs=-24.)
    assert output.shape == audio.shape
    assert receipt.get('anchor_dbfs') == -24.


@pytest.mark.parametrize('samples,rate', [
    (np.zeros((2, 10), dtype=np.float32), 24_000),
    (np.zeros(0, dtype=np.float32), 24_000),
    (np.array([np.nan], dtype=np.float32), 24_000),
    (np.array([np.inf], dtype=np.float32), 24_000),
    (np.ones(10, dtype=np.complex64), 24_000),
    (np.array(['bad']), 24_000),
    (np.ones(10, dtype=np.float32), 7_999),
    (np.ones(10, dtype=np.float32), 192_001),
    (np.ones(10, dtype=np.float32), True),
    (np.ones(10, dtype=np.float32), 24_000.5),
])
def test_invalid_inputs_never_spawn_worker(workers, samples, rate):
    worker = workers()
    with pytest.raises(ValueError):
        worker.normalize(samples, rate)
    assert worker.pid is None and worker._temporary is None


def test_oversized_input_is_bounded_before_spawn(workers):
    worker = workers()
    with pytest.raises(ValueError, match='five minutes'):
        worker.normalize(np.zeros(8_000 * 300 + 1, dtype=np.float32), 8_000)
    assert worker.pid is None


def test_precancelled_input_never_spawns_and_has_cancellation_marker(workers):
    worker = workers()
    audio, rate = waveform()
    with pytest.raises(NormalizationCancelled) as caught:
        worker.normalize(audio, rate, cancelled=lambda: True)
    assert caught.value._mymio_cancelled is True
    assert worker.pid is None


def test_threading_event_is_supported_for_ingestion_cancellation(workers):
    worker = workers()
    audio, rate = waveform()
    cancelled = threading.Event()
    worker.normalize(audio, rate, cancelled=cancelled)
    cancelled.set()
    with pytest.raises(NormalizationCancelled):
        worker.normalize(audio, rate, cancelled=cancelled)


def test_raised_cancellation_marker_kills_the_started_worker(workers):
    worker = workers()
    audio, rate = waveform()

    class IngestionCancelled(Exception):
        _mymio_cancelled = True

    def cancelled():
        if worker.pid is not None:
            raise IngestionCancelled()
        return False

    with pytest.raises(NormalizationCancelled):
        worker.normalize(audio, rate, cancelled=cancelled)
    assert worker.pid is None and worker._temporary is None


def test_inflight_cancel_kills_reaps_and_cleans_only_owned_worker(workers, tmp_path):
    worker = workers(command=script(tmp_path, 'import sys,time\nfor line in sys.stdin:\n time.sleep(30)\n'))
    audio, rate = waveform()
    cancelled = threading.Event()
    errors = []

    def run():
        try:
            worker.normalize(audio, rate, cancelled=cancelled.is_set)
        except Exception as error:
            errors.append(error)

    task = threading.Thread(target=run)
    task.start()
    wait_for(lambda: worker.pid is not None)
    process = worker._process
    sentinel = tmp_path / 'unrelated-user-recording.wav'
    sentinel.write_bytes(b'preserve this unrelated file')
    start = time.monotonic()
    cancelled.set()
    task.join(timeout=3)
    assert not task.is_alive()
    assert len(errors) == 1 and isinstance(errors[0], NormalizationCancelled)
    assert time.monotonic() - start < 3
    assert process.poll() is not None and worker.pid is None
    assert sentinel.read_bytes() == b'preserve this unrelated file'
    assert not list(tmp_path.glob('mymio-speech-levels-*'))


def test_timeout_is_clear_reaps_worker_and_can_restart(workers, tmp_path):
    worker = workers(command=script(tmp_path, 'import sys,time\nfor line in sys.stdin:\n time.sleep(30)\n'), timeout_seconds=.25)
    audio, rate = waveform()
    with pytest.raises(NormalizationUnavailable, match='too long'):
        worker.normalize(audio, rate)
    assert worker.pid is None and worker._temporary is None
    worker.command = None
    worker.timeout_seconds = 30
    result, receipt = worker.normalize(audio, rate)
    assert result.shape == audio.shape and receipt['worker']['pid']


def test_crash_drains_bounded_stderr_and_reaps_worker(workers, tmp_path):
    command = script(tmp_path, 'import sys\nsys.stdin.readline()\nsys.stderr.write("x"*500000)\nsys.stderr.flush()\nraise SystemExit(17)\n')
    worker = workers(command=command)
    audio, rate = waveform()
    with pytest.raises(NormalizationUnavailable, match='stopped unexpectedly'):
        worker.normalize(audio, rate)
    assert worker.pid is None and worker._temporary is None
    assert sum(len(part) for part in worker._stderr) <= 16 * 1024


@pytest.mark.parametrize('mode', ['short', 'nan', 'clipped', 'archive', 'mismatched_id', 'oversized_packet'])
def test_unsafe_or_unmatched_worker_output_fails_instead_of_returning_audio(workers, tmp_path, mode):
    body = '''import sys,json,pathlib,numpy as np
root=pathlib.Path(sys.argv[sys.argv.index('--root')+1])
for line in sys.stdin:
 p=json.loads(line); audio=np.load(root/p['job_id']/'input.npy',allow_pickle=False)
 MODE
 SAVE
 response={'version':1,'job_id':p['job_id'],'ok':True,'receipt':{}}
 REPLY
'''.replace('MODE', {'short':'audio=audio[:-1]', 'nan':'audio[0]=np.nan',
                    'clipped':'audio[0]=1.', 'archive':'pass', 'mismatched_id':'pass', 'oversized_packet':'pass'}[mode])
    save = "np.save(root/p['job_id']/'output.npy',audio,allow_pickle=False)"
    if mode == 'archive':
        save = "np.savez(root/p['job_id']/'output.npz',audio);(root/p['job_id']/'output.npz').rename(root/p['job_id']/'output.npy')"
    body = body.replace('SAVE', save)
    reply = "print(json.dumps(response),flush=True)"
    if mode == 'mismatched_id':
        reply = "response['job_id']='0'*32;print(json.dumps(response),flush=True)"
    elif mode == 'oversized_packet':
        reply = "print('x'*70000,flush=True)"
    command = script(tmp_path, body.replace('REPLY', reply))
    worker = workers(command=command)
    audio, rate = waveform()
    with pytest.raises(NormalizationUnavailable):
        worker.normalize(audio, rate)
    assert worker.pid is None and worker._temporary is None


def test_idle_eviction_reaps_and_next_call_starts_a_new_worker(workers, tmp_path):
    worker = workers(idle_seconds=.15)
    audio, rate = waveform()
    worker.normalize(audio, rate)
    previous = worker._process
    wait_for(lambda: worker.pid is None)
    assert previous.poll() is not None
    assert not list(tmp_path.glob('mymio-speech-levels-*'))
    worker.normalize(audio, rate)
    assert worker.pid is not None and worker.pid != previous.pid


def test_close_during_ingestion_reaps_child_and_unblocks_caller(workers, tmp_path):
    worker = workers(command=script(tmp_path, 'import sys,time\nfor line in sys.stdin:\n time.sleep(30)\n'))
    audio, rate = waveform()
    errors = []

    def run():
        try:
            worker.normalize(audio, rate)
        except Exception as error:
            errors.append(error)

    task = threading.Thread(target=run)
    task.start()
    wait_for(lambda: worker.pid is not None)
    previous = worker._process
    worker.close()
    task.join(timeout=3)
    assert not task.is_alive()
    assert previous.poll() is not None
    assert len(errors) == 1 and isinstance(errors[0], NormalizationUnavailable)
    assert not list(tmp_path.glob('mymio-speech-levels-*'))


def test_global_worker_shutdown_is_idempotent_and_next_ingestion_can_restart():
    audio, rate = waveform()
    try:
        _, first = normalize_speech(audio, rate)
        close_normalization_worker()
        close_normalization_worker()
        _, second = normalize_speech(audio, rate)
        assert first['worker']['pid'] != second['worker']['pid']
    finally:
        close_normalization_worker()

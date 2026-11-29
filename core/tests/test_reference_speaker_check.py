"""Intake speaker checks bind actual bytes and reuse offline worker evidence."""
import hashlib
import json
from pathlib import Path
import sys
import threading
from types import SimpleNamespace

import pytest

from mymio_heart import reference_speaker_check as checks
from mymio_heart.audio_hardware import threads_for
from mymio_heart.storage import Store
from mymio_heart.voice_import_source import ImportCancelled


@pytest.fixture
def fixture(tmp_path, monkeypatch):
    store = Store(tmp_path / 'data')
    source = tmp_path / 'source.wav'
    source.write_bytes(b'bounded original waveform fixture; worker is injected')
    identity = {'models': [{'sha256': 'pinned-model'}], 'python_sha256': 'pinned-runtime'}
    monkeypatch.setattr(checks, '_tools', lambda store: (Path(sys.executable), dict(identity)))
    calls = []
    def run(command, **kwargs):
        command = list(map(str, command))
        request = json.loads(Path(command[command.index('--request') + 1]).read_text('utf-8'))
        path = Path(request['source_path'])
        assert path != source and path.is_relative_to(store.root)
        assert request['action'] == 'verify_reference_speaker'
        assert request['options'] == {'cpu_threads': threads_for(store)}
        assert path.read_bytes() == source.read_bytes()
        assert kwargs['timeout'] == 60
        calls.append(request)
        output = Path(command[command.index('--result') + 1])
        output.write_text(json.dumps({'version': 1, 'status': 'single_speaker',
            'verified_file_sha256': hashlib.sha256(path.read_bytes()).hexdigest(),
            'duration': 3.0, 'qualification': 'Not identity verification.'}), 'utf-8')
    monkeypatch.setattr(checks, 'run_process', run)
    return SimpleNamespace(store=store, source=source, calls=calls, run=run, identity=identity)


def test_exact_file_receipt_is_cached_without_worker_or_source_mutation(fixture, monkeypatch):
    original = fixture.source.read_bytes()
    result = checks.check_reference_speakers(fixture.store, fixture.source, required=True)
    assert result['status'] == 'single_speaker'
    assert result['verified_file_sha256'] == hashlib.sha256(original).hexdigest()
    assert len(fixture.calls) == 1
    monkeypatch.setattr(checks, 'run_process', lambda *args, **kwargs: pytest.fail('Cache hit must not infer.'))
    assert checks.check_reference_speakers(fixture.store, fixture.source, required=True) == result
    assert fixture.source.read_bytes() == original
    folder = fixture.store.root / 'voice-import' / 'speaker-checks'
    assert len(list(folder.iterdir())) == 1 and not list(folder.glob('.pending-*'))


def test_new_speaker_check_uses_workspaces_explicit_cpu_budget(fixture):
    fixture.store.data['model_memory_settings'] = {'audio_cpu_threads': 1}
    checks.check_reference_speakers(fixture.store, fixture.source, required=True)
    assert fixture.calls[0]['options']['cpu_threads'] == 1


def test_cache_invalidates_after_source_or_pinned_runtime_change(fixture):
    checks.check_reference_speakers(fixture.store, fixture.source)
    fixture.source.write_bytes(b'new complete recording content')
    result = checks.check_reference_speakers(fixture.store, fixture.source)
    assert result['verified_file_sha256'] == hashlib.sha256(fixture.source.read_bytes()).hexdigest()
    fixture.identity['python_sha256'] = 'another verified runtime'
    checks.check_reference_speakers(fixture.store, fixture.source)
    assert len(fixture.calls) == 3


def test_missing_tools_are_explicitly_unavailable_and_required_check_gives_action(tmp_path, monkeypatch):
    store = Store(tmp_path / 'data')
    source = tmp_path / 'source.wav'
    source.write_bytes(b'original')
    monkeypatch.setattr(checks, 'run_process', lambda *args, **kwargs: pytest.fail('Missing tools must never run or install.'))
    result = checks.check_reference_speakers(store, source)
    assert result['status'] == 'unavailable' and result['verified_single_speaker'] is False
    assert 'install or repair' in result['reason']
    assert not (store.root / 'voice-import').exists()
    with pytest.raises(ValueError, match='YouTube / media'):
        checks.check_reference_speakers(store, source, required=True)


@pytest.mark.parametrize('status', ['multiple_speakers', 'uncertain'])
def test_non_single_results_are_preserved_and_reused_as_evidence(fixture, monkeypatch, status):
    def run(command, **kwargs):
        fixture.run(command, **kwargs)
        output = Path(list(map(str, command))[-1])
        receipt = json.loads(output.read_text('utf-8'))
        receipt['status'] = status
        output.write_text(json.dumps(receipt), 'utf-8')
    monkeypatch.setattr(checks, 'run_process', run)
    result = checks.check_reference_speakers(fixture.store, fixture.source, required=True)
    assert result['status'] == status
    assert checks.check_reference_speakers(fixture.store, fixture.source)['status'] == status
    assert len(fixture.calls) == 1


@pytest.mark.parametrize('changes', [
    {'status': 'trusted'}, {'verified_file_sha256': '0' * 64}, {'version': 2}, {'version': True}, {'duration': float('nan')},
])
def test_bad_worker_output_is_not_published_or_cached(fixture, monkeypatch, changes):
    def run(command, **kwargs):
        fixture.run(command, **kwargs)
        output = Path(list(map(str, command))[-1])
        receipt = json.loads(output.read_text('utf-8'))
        receipt.update(changes)
        output.write_text(json.dumps(receipt), 'utf-8')
    monkeypatch.setattr(checks, 'run_process', run)
    with pytest.raises(ValueError, match='could not finish safely'):
        checks.check_reference_speakers(fixture.store, fixture.source)
    assert not list((fixture.store.root / 'voice-import' / 'speaker-checks').iterdir())


def test_corrupt_cache_is_recomputed(fixture):
    checks.check_reference_speakers(fixture.store, fixture.source)
    folder = fixture.store.root / 'voice-import' / 'speaker-checks'
    cache = next(folder.glob('*.json'))
    saved = json.loads(cache.read_text('utf-8'))
    saved['receipt']['verified_file_sha256'] = 'f' * 64
    cache.write_text(json.dumps(saved), 'utf-8')
    result = checks.check_reference_speakers(fixture.store, fixture.source)
    assert result['verified_file_sha256'] == hashlib.sha256(fixture.source.read_bytes()).hexdigest()
    assert len(fixture.calls) == 2


def test_source_change_during_check_is_rejected(fixture, monkeypatch):
    def run(command, **kwargs):
        fixture.run(command, **kwargs)
        fixture.source.write_bytes(b'edited during verification')
    monkeypatch.setattr(checks, 'run_process', run)
    with pytest.raises(ValueError, match='changed during'):
        checks.check_reference_speakers(fixture.store, fixture.source)
    assert not list((fixture.store.root / 'voice-import' / 'speaker-checks').iterdir())


@pytest.mark.parametrize('cancel', ['event', 'callback'])
def test_pre_cancelled_check_never_reads_or_starts_tools(tmp_path, monkeypatch, cancel):
    flag = threading.Event()
    flag.set()
    monkeypatch.setattr(checks, '_tools', lambda *args: pytest.fail('Cancelled check cannot start.'))
    value = flag if cancel == 'event' else flag.is_set
    with pytest.raises(ImportCancelled):
        checks.check_reference_speakers(SimpleNamespace(root=tmp_path), tmp_path / 'missing.wav', cancelled=value)
    assert not list(tmp_path.iterdir())


def test_cancellation_and_timeout_remove_only_owned_snapshot(fixture, monkeypatch):
    original = fixture.source.read_bytes()
    def stop(command, **kwargs):
        assert kwargs['cancel'].is_set() is False
        raise ImportCancelled('Stopped and joined')
    monkeypatch.setattr(checks, 'run_process', stop)
    with pytest.raises(ImportCancelled):
        checks.check_reference_speakers(fixture.store, fixture.source)
    def timeout(*args, **kwargs):
        raise TimeoutError('Owned process stopped')
    monkeypatch.setattr(checks, 'run_process', timeout)
    with pytest.raises(ValueError, match='could not finish safely'):
        checks.check_reference_speakers(fixture.store, fixture.source)
    assert fixture.source.read_bytes() == original
    assert not list((fixture.store.root / 'voice-import' / 'speaker-checks').iterdir())

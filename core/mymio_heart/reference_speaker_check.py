"""Cached, isolated single-speaker checks when a clip enters the voice library.

This module never loads native models, installs packages or downloads weights.
Only the explicit existing CPU import runtime checks a private input snapshot.
Synthesis and playback consume the saved receipt without calling this bridge.
"""
from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
import shutil
import tempfile
import threading

from .observability import observe
from .asset_integrity import FileVerifier
from .voice_import_models import MODELS, asset_paths, model_ready
from .voice_import_runtime import PACKAGES, runtime_python
from .voice_import_source import ImportCancelled, atomic_json, run_process

VERSION = 1
MAX_RECEIPT_BYTES = 512 * 1024
TIMEOUT_SECONDS = 60
STATUSES = frozenset(('single_speaker', 'multiple_speakers', 'uncertain'))
_gate = threading.RLock()
_assets = FileVerifier()


class _Cancellation:
    def __init__(self, value):
        self.value = value

    def is_set(self):
        if self.value is None:
            return False
        callback = getattr(self.value, 'is_set', None)
        return bool(callback() if callable(callback) else self.value())


def _check(cancel):
    if cancel.is_set():
        raise ImportCancelled('The recording speaker check was cancelled.')


@contextmanager
def _admit(cancel):
    while not _gate.acquire(timeout=.05):
        _check(cancel)
    try:
        _check(cancel)
        yield
    finally:
        _gate.release()


def _sha(path):
    digest = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for packet in iter(lambda: stream.read(131072), b''):
            digest.update(packet)
    return digest.hexdigest()


def _tools(store):
    """Verify only already installed speaker assets, not the full model hub."""
    python = runtime_python(store)
    receipt_path = python.parent.parent / 'installed.json'
    receipt = json.loads(receipt_path.read_text('utf-8'))
    if receipt.get('packages') != list(PACKAGES) or receipt.get('python_size') != python.stat().st_size:
        raise ValueError('The installed speaker runtime needs repair.')
    if not model_ready(store.root, 'sherpa-diarization'):
        raise ValueError('The local speaker models are not available.')
    models = []
    groups = ['sherpa-diarization']
    if model_ready(store.root, 'silero-vad'):
        groups.append('silero-vad')
    for group in groups:
        paths = asset_paths(store.root, group)
        for asset in MODELS[group]['assets']:
            path = paths[asset['name']]
            if not _assets.matches(path, asset['size_bytes'], asset['sha256']):
                raise ValueError('The local speaker model integrity check failed.')
            models.append({'name': asset['name'], 'sha256': asset['sha256'], 'size_bytes': asset['size_bytes'],
                           'revision': asset.get('revision')})
    identity = {'python_sha256': _sha(python), 'runtime_receipt_sha256': _sha(receipt_path), 'models': models}
    return python, identity


def _unavailable(source_hash, required):
    reason = ('Single-speaker checking is unavailable. Open My Voices → Add a voice → YouTube / media and install or repair '
              'the local CPU import tools and speaker models, then check this recording again. No tools were installed automatically.')
    if required:
        raise ValueError(reason)
    return {'version': VERSION, 'status': 'unavailable', 'verified_file_sha256': source_hash,
            'reason': reason, 'reason_code': 'speaker_tools_unavailable', 'verified_single_speaker': False}


def _result(value, source_hash):
    if (not isinstance(value, dict) or type(value.get('version')) is not int or value.get('version') != VERSION or value.get('status') not in STATUSES
            or value.get('verified_file_sha256') != source_hash):
        raise ValueError('The speaker check did not verify this exact recording. Retry the recording check or repair the local import tools.')
    json.dumps(value, allow_nan=False)
    return value


def check_reference_speakers(store, path, *, cancelled=None, required=False, channel_policy=None):
    """Return evidence for these exact WAV bytes; never infer in the app process.

    Missing tools produce an explicit unavailable receipt when the check is
    optional. A required check fails with a guided setup action. Worker failures
    never become a successful or silently unavailable speaker classification.
    """
    cancel = _Cancellation(cancelled)
    _check(cancel)
    source = Path(path).resolve()
    source_hash = _sha(source)
    try:
        python, tools = _tools(store)
    except (OSError, ValueError, KeyError, TypeError):
        return _unavailable(source_hash, required)
    package = Path(__file__).resolve().parent
    try:
        code = {name: _sha(package / name) for name in (
            'reference_speaker_check.py', 'voice_import_speaker_purity.py', 'voice_import_analysis.py',
            'voice_import_worker.py', 'voice_import_models.py', 'voice_import_pcm.py')}
    except OSError as error:
        raise ValueError('The local speaker check code is incomplete. Repair Mymio Setup, then retry this recording.') from error
    signature = {'version': VERSION, 'source_sha256': source_hash, 'code': code, 'tools': tools}
    if channel_policy is not None:
        signature['channel_policy'] = channel_policy
    key = hashlib.sha256(json.dumps(signature, sort_keys=True, separators=(',', ':')).encode('utf-8')).hexdigest()
    folder = (Path(store.root) / 'voice-import' / 'speaker-checks').resolve()
    folder.mkdir(parents=True, exist_ok=True)
    manifest = folder / (key + '.json')
    with _admit(cancel):
        try:
            if manifest.stat().st_size > MAX_RECEIPT_BYTES:
                raise ValueError('Oversized cache receipt')
            saved = json.loads(manifest.read_text('utf-8'))
            if saved.get('signature') == signature:
                result = _result(saved.get('receipt'), source_hash)
                _check(cancel)
                if _sha(source) != source_hash:
                    raise ValueError('The recording changed during its speaker check.')
                return result
        except (OSError, ValueError, TypeError, KeyError):
            pass
        _check(cancel)
        observe(store, category='voice', event='reference_speaker_check_started',
                message='Checking the recording for speaker changes in the local CPU worker.')
        # tempfile owns exactly one descendant of this workspace directory.
        # The original is never exposed to a worker that could outlive editing.
        with tempfile.TemporaryDirectory(prefix='.pending-', dir=folder) as temporary:
            work = Path(temporary).resolve()
            if work.parent != folder:
                raise ValueError('The speaker-check workspace is invalid.')
            snapshot = work / 'source.wav'
            shutil.copyfile(source, snapshot)
            if _sha(snapshot) != source_hash or _sha(source) != source_hash:
                raise ValueError('The recording changed while preparing its speaker check. Save it again.')
            request = work / 'request.json'
            result_path = work / 'result.json'
            from .audio_hardware import threads_for
            atomic_json(request, {'action': 'verify_reference_speaker', 'source_path': str(snapshot),
                'store_root': str(Path(store.root).resolve()), 'options': {'cpu_threads': threads_for(store)},
                **({'channel_policy': channel_policy} if channel_policy is not None else {})})
            try:
                run_process([python, '-X', 'utf8', '-m', 'mymio_heart.voice_import_worker',
                    '--request', request, '--result', result_path], timeout=TIMEOUT_SECONDS, cancel=cancel,
                    cwd=package.parents[1])
                _check(cancel)
                if result_path.stat().st_size > MAX_RECEIPT_BYTES:
                    raise ValueError('The speaker worker returned too much evidence.')
                result = _result(json.loads(result_path.read_text('utf-8')), source_hash)
            except ImportCancelled:
                raise
            except (OSError, ValueError, KeyError, TypeError, TimeoutError) as error:
                raise ValueError('The speaker check could not finish safely. Retry this recording; if it repeats, repair the local CPU import tools. Your original recording is kept.') from error
            if _sha(source) != source_hash:
                raise ValueError('The recording changed during its speaker check. Save it again.')
            _check(cancel)
            atomic_json(manifest, {'signature': signature, 'receipt': result})
        observe(store, category='voice', event='reference_speaker_check_completed',
                message='The recording speaker check is saved and will be reused without playback analysis.',
                details={'status': result['status'], 'version': VERSION})
        return result

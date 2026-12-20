"""Bounded completed-cue reuse for Studio, independent of timeline placement.

Only successful PCM WAVs are admitted. Keys bind the actual reference bytes,
transcript, model/adapter assets, generation controls and effective backend.
The cache never authorizes model loading or substitutes for engine validation.
"""
from __future__ import annotations

from contextlib import contextmanager
from copy import deepcopy
from dataclasses import asdict
from functools import lru_cache
import hashlib
import importlib.metadata
import json
import math
import os
from pathlib import Path
import re
import shutil
import threading
import time
import uuid
import wave
from weakref import WeakValueDictionary

from fastapi import APIRouter, HTTPException, Request

from .observability import observe
from .request_receipts import owned_thread


VERSION = 1
MAX_ENTRIES = 256
MAX_BYTES = 512 * 1024 * 1024
MAX_AGE_SECONDS = 30 * 24 * 60 * 60
MIN_FREE_BYTES = 64 * 1024 * 1024
MAX_METADATA_BYTES = 2 * 1024 * 1024
_HEX = re.compile(r'^[a-f0-9]{64}$')
_ID = re.compile(r'^[A-Za-z0-9_-]{1,80}$')
_states_guard = threading.Lock()
_states = WeakValueDictionary()
router = APIRouter(prefix='/api/studio/cue-cache', tags=['Studio cue reuse'])


class CacheBusy(RuntimeError):
    pass


class _State:
    def __init__(self):
        # Engine requests already share a synthesis queue. The same root gate
        # also coalesces duplicate cues across separate engine/cache objects.
        self.gate = threading.RLock()


def _stat(path):
    path = Path(path).resolve()
    info = path.stat()
    return (str(path), info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


@lru_cache(maxsize=256)
def _digest(identity):
    path = Path(identity[0])
    result = hashlib.sha256()
    with path.open('rb') as source:
        for packet in iter(lambda: source.read(131072), b''):
            result.update(packet)
    if _stat(path) != identity:
        raise ValueError('An audio or runtime asset changed during its cache fingerprint.')
    return result.hexdigest()


@lru_cache(maxsize=1)
def _versions():
    values = {}
    for name in ('omnivoice', 'torch', 'torchaudio', 'transformers'):
        try:
            values[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            values[name] = None
    return values


def cue_fingerprint(engine, block, reference_id, checkpoint_id, speed, generation, *, trait_passages=(), fish_mood=None):
    """Return None for an uncacheable reference, never invent missing evidence."""
    from .omnivoice_runtime import checkpoint_fingerprint
    from .alignment import model_folder
    from .engine import generation_for_recordings
    try:
        options = {'generation': generation} if generation and generation.get('experimental_preset') == 'cpu10' else {}
        checkpoint, primary = engine.validate(checkpoint_id, reference_id, **options)
        references = []
        segment_ids = [segment['reference_id'] for segment in block.get('segments') or []]
        trait_ids = [passage.reference_id for group in trait_passages for passage in group]
        rendered_ids = set(trait_ids or segment_ids or [reference_id])
        identifiers = dict.fromkeys([reference_id, *segment_ids, *trait_ids])
        for identifier in identifiers:
            _checkpoint, reference = (checkpoint, primary) if identifier == reference_id else engine.validate(checkpoint_id, identifier, **options)
            identity = _stat(reference['path'])
            references.append({'id': identifier, 'audio_sha256': _digest(identity),
                **({'preserve_performance': True} if identifier in rendered_ids and reference.get('preserve_performance') is True else {}),
                'transcript': reference['transcript'], 'language_id': reference.get('language_id') or reference.get('language') or reference.get('_checkpoint_language')})
        backend_identity = getattr(engine, '_cue_cache_backend_identity', None)
        if callable(backend_identity):
            backend = backend_identity(checkpoint, generation_for_recordings(generation, references))
        else:
            from .engine import runtime_capabilities
            capabilities = runtime_capabilities(engine.store.processing_device)
            backend = {'requested': 'pytorch', 'effective': 'pytorch_'+str(capabilities.get('device', 'cpu'))}
        package = Path(__file__).resolve().parent
        source = {name: _digest(_stat(package / name)) if (package / name).is_file() else None for name in (
            'engine.py', 'omnivoice_runtime.py', 'speech_cpu.py', 'speech_flow.py', 'alignment.py', 'studio_cue_cache.py',
            'vulkan_backend.py', 'vulkan_worker.py', 'language_codes.py')}
        from .fish_assets import CHECKPOINT_ID
        if checkpoint_id == CHECKPOINT_ID:
            source.update({name: _digest(_stat(package / name)) for name in
                           ('fish_assets.py', 'fish_backend.py', 'native_controls.py', 'speech_mood.py')})
        if engine.store.data.get('alignment_backend') == 'media-base':
            from .voice_import_models import asset_paths
            timing_assets = asset_paths(engine.store.root, 'whisper-base')
            source['media_word_timing.py'] = _digest(_stat(package / 'media_word_timing.py'))
        else:
            alignment = model_folder(engine.store)
            timing_assets = {name: alignment / name for name in ('model.safetensors', 'config.json', 'preprocessor_config.json', 'tokenizer.json')}
        alignment_files = {name: _stat(path) if path.is_file() else None for name, path in timing_assets.items()}
        settings = engine.store.data.get('model_memory_settings') or {}
        value = {'version': VERSION, 'text': block['text'], 'segments': block.get('segments'),
            'reference_id': reference_id, 'references': references, 'checkpoint_id': checkpoint_id,
            'checkpoint_revision': checkpoint.get('revision'), 'checkpoint_files': checkpoint_fingerprint(checkpoint),
            'checkpoint_manifest': checkpoint.get('files'), 'speed': speed, 'generation': generation,
            'backend': backend, 'runtime_versions': _versions(), 'pipeline_sha256': source,
            'processing_device': engine.store.processing_device,
            'cpu_controls': {name: settings.get(name) for name in ('speech_cpu_mode', 'speech_cpu_threads')},
            'alignment': {'enabled': engine.store.data.get('alignment_enabled', True), 'files': alignment_files}}
        if trait_passages:
            value['trait_passages'] = [[asdict(passage) for passage in group] for group in trait_passages]
            source['speech_traits.py'] = _digest(_stat(package / 'speech_traits.py'))
        if fish_mood:
            value['fish_mood'] = fish_mood
        return hashlib.sha256(json.dumps(value, ensure_ascii=True, sort_keys=True,
            separators=(',', ':'), allow_nan=False).encode('utf-8')).hexdigest()
    except (OSError, ValueError, KeyError, TypeError):
        # Existing engine validation still produces the actionable failure.
        # Lightweight test/fake adapters with no physical reference bypass it.
        return None


def pcm_receipt(path):
    """Validate complete mono PCM16 bytes and retain a full-file digest."""
    path = Path(path)
    identity = _stat(path)
    with wave.open(str(path), 'rb') as source:
        rate, frames = source.getframerate(), source.getnframes()
        if source.getnchannels() != 1 or source.getsampwidth() != 2 or not 8000 <= rate <= 192000 or not 0 < frames <= rate * 300:
            raise ValueError('The completed cue is not bounded mono PCM16 speech.')
        decoded, nonzero = 0, False
        while packet := source.readframes(32768):
            decoded += len(packet)
            nonzero = nonzero or any(packet)
        if decoded != frames * 2 or not nonzero:
            raise ValueError('The completed cue is silent, empty or truncated.')
    digest = _digest(identity)
    return {'sha256': digest, 'sample_rate': rate, 'frames': frames, 'duration': frames / rate,
            'size_bytes': identity[3]}


class StudioCueCache:
    def __init__(self, store, *, max_entries=MAX_ENTRIES, max_bytes=MAX_BYTES,
                 max_age=MAX_AGE_SECONDS, clock=time.time):
        self.store, self.clock = store, clock
        self.root = (store.root / 'studio-cue-cache').resolve()
        if not self.root.is_relative_to(store.root.resolve()):
            raise ValueError('The cue-cache directory must stay inside this workspace.')
        self.max_entries, self.max_bytes, self.max_age = max(0, max_entries), max(0, max_bytes), max(0, max_age)
        with _states_guard:
            self.state = _states.get(str(self.root))
            if self.state is None:
                self.state = _State()
                _states[str(self.root)] = self.state

    def _path(self, key, extension):
        if not isinstance(key, str) or _HEX.fullmatch(key) is None:
            raise ValueError('A cue cache key is invalid.')
        path = self.root / (key + extension)
        if not path.resolve().is_relative_to(self.root):
            raise ValueError('A cue-cache file escaped the cache directory.')
        return path

    def _write(self, path, value):
        encoded = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')
        if len(encoded) > MAX_METADATA_BYTES:
            raise ValueError('This cue contains too much timing metadata to cache safely.')
        temporary = path.with_name(path.name + '.' + uuid.uuid4().hex + '.part')
        try:
            temporary.write_bytes(encoded)
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)

    def _remove(self, key):
        for extension in ('.json', '.wav'):
            self._path(key, extension).unlink(missing_ok=True)

    def _entries(self):
        entries = []
        if self.root.is_dir():
            for path in self.root.glob('*.json'):
                key = path.stem
                if _HEX.fullmatch(key) is None:
                    continue
                try:
                    if path.stat().st_size > MAX_METADATA_BYTES:
                        continue
                    value = json.loads(self._path(key, '.json').read_text('utf-8'))
                    used = float(value.get('used_at', 0))
                    if not math.isfinite(used):
                        continue
                    entries.append((used, key, self._path(key, '.wav').stat().st_size))
                except (OSError, ValueError, TypeError):
                    continue
        return entries

    def _prune(self):
        entries = sorted(self._entries())
        size, count = sum(row[2] for row in entries), len(entries)
        for used, key, amount in entries:
            if count <= self.max_entries and size <= self.max_bytes and self.clock() - used <= self.max_age:
                continue
            self._remove(key)
            size, count = size - amount, count - 1

    def _read(self, key):
        try:
            path = self._path(key, '.json')
            if not path.is_file() or path.stat().st_size > MAX_METADATA_BYTES:
                return None
            entry = json.loads(path.read_text('utf-8'))
            if entry.get('version') != VERSION or entry.get('key') != key or self.clock() - float(entry['used_at']) > self.max_age:
                raise ValueError('The cue cache entry expired or has an invalid manifest.')
            audio = pcm_receipt(self._path(key, '.wav'))
            if audio != entry.get('audio'):
                raise ValueError('The cached cue audio changed after it was completed.')
            result = entry['result']
            if not isinstance(result, dict) or _ID.fullmatch(str(result.get('id', ''))) is None:
                raise ValueError('The cached cue has an invalid output identifier.')
            if result.get('sample_rate') != audio['sample_rate'] or not math.isclose(float(result.get('duration', -1)), audio['duration'], abs_tol=1 / audio['sample_rate']):
                raise ValueError('Cached audio timing no longer matches its WAV.')
            output = self.store.file('audio', result['id'], 'wav')
            if output.is_file():
                if pcm_receipt(output) != audio:
                    raise ValueError('The published cue output changed after rendering.')
            else:
                try:
                    os.link(self._path(key, '.wav'), output)
                except FileExistsError:
                    if pcm_receipt(output) != audio:
                        raise ValueError('The cue output identifier was replaced.')
            entry['used_at'] = self.clock()
            self._write(path, entry)
            return deepcopy(result)
        except (OSError, ValueError, TypeError, KeyError, wave.Error, EOFError):
            try:
                self._remove(key)
            except OSError:
                pass
            return None

    def render(self, key, render, *, force=False, final_key=None):
        """Return (completed result, hit); failed/cancelled callbacks never commit."""
        if key is None or not self.max_entries or not self.max_bytes:
            return render(), False
        with self.state.gate:
            if not force:
                result = self._read(key)
                if result is not None:
                    return result, True
            result = render()
            if isinstance(result, dict) and result.get('backend_used') == 'mixed':
                return result, False
            # A native worker may have fallen back to CPU. Store that exact
            # output under its effective identity, never under Vulkan's key.
            selected = final_key() if final_key is not None else key
            if selected is None:
                return result, False
            identifier = result.get('id') if isinstance(result, dict) else None
            if not isinstance(identifier, str) or _ID.fullmatch(identifier) is None:
                raise ValueError('The generated cue has no safe output identifier.')
            source = self.store.file('audio', identifier, 'wav')
            audio = pcm_receipt(source)
            if result.get('sample_rate') != audio['sample_rate'] or not math.isclose(float(result.get('duration', -1)), audio['duration'], abs_tol=1 / audio['sample_rate']):
                raise ValueError('The generated cue timing does not match its completed WAV.')
            if audio['size_bytes'] > self.max_bytes:
                return result, False
            self.root.mkdir(parents=True, exist_ok=True)
            if shutil.disk_usage(self.root).free < MIN_FREE_BYTES + audio['size_bytes']:
                return result, False
            target = self._path(selected, '.wav')
            temporary = target.with_name(target.name + '.' + uuid.uuid4().hex + '.part')
            try:
                # Same-volume immutable WAV links avoid copying model/audio GB.
                try:
                    os.link(source, temporary)
                except OSError:
                    shutil.copyfile(source, temporary)
                if pcm_receipt(temporary) != audio:
                    raise ValueError('The generated cue changed while being cached.')
                os.replace(temporary, target)
                self._write(self._path(selected, '.json'), {'version': VERSION, 'key': selected,
                    'used_at': self.clock(), 'audio': audio, 'result': deepcopy(result)})
                self._prune()
            except OSError:
                # Reuse is an optimization. A read-only/full cache directory
                # must not prevent a valid generated voiceover from finishing.
                observe(self.store, level='warning', category='speech', event='studio_cue_cache_unavailable',
                    message='Studio generated this cue without storing reusable audio.')
            finally:
                temporary.unlink(missing_ok=True)
            return result, False

    def status(self):
        acquired = self.state.gate.acquire(blocking=False)
        try:
            entries = self._entries()
            return {'entries': len(entries), 'bytes': sum(row[2] for row in entries), 'busy': not acquired,
                'max_entries': self.max_entries, 'max_bytes': self.max_bytes, 'max_age_days': self.max_age / 86400,
                'scope': 'Completed Studio cues; final voiceover exports are kept separately.'}
        finally:
            if acquired:
                self.state.gate.release()

    def clear(self):
        if not self.state.gate.acquire(blocking=False):
            raise CacheBusy('Studio is rendering a cue. Finish or stop that render before clearing reused audio.')
        try:
            removed = 0
            if self.root.is_dir():
                for path in self.root.iterdir():
                    if path.suffix in ('.json', '.wav') and _HEX.fullmatch(path.stem):
                        self._path(path.stem, path.suffix).unlink(missing_ok=True)
                        removed += path.suffix == '.json'
            observe(self.store, category='speech', event='studio_cue_cache_cleared',
                message='Stored Studio cue reuse was cleared. Final exports are kept.', details={'removed_entries': removed})
            return {'removed_entries': removed, **self.status()}
        finally:
            self.state.gate.release()


@router.get('')
async def cache_status(request: Request):
    return await owned_thread(lambda: StudioCueCache(request.app.state.store).status())


@router.delete('')
async def clear_cache(request: Request):
    try:
        return await owned_thread(lambda: StudioCueCache(request.app.state.store).clear())
    except CacheBusy as error:
        raise HTTPException(409, str(error)) from error

"""Portable, inspectable voice archives. No model weights or native model loading.

The CLI exporter reads an immutable metadata snapshot rather than constructing
Store: opening a second Store would mark the running app's jobs interrupted.
Imports use the live application's Store and publish all voices atomically.
"""
from __future__ import annotations

import argparse
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import io
import json
import math
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import struct
import sys
import tempfile
import threading
import unicodedata
import wave
import zipfile

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from .schemas import Emotion, GenerationOptions, SpeechTraits, SpeechType, VoiceProfile
from .storage import DEFAULT_DATA, new_id, safe_id


FORMAT = 'mymio.voice-package'
VERSION = 4
MAX_ARCHIVE_BYTES = 256 * 1024 * 1024
MAX_TOTAL_BYTES = 768 * 1024 * 1024
MAX_WAV_BYTES = 48 * 1024 * 1024
MAX_JSON_BYTES = 256 * 1024
MAX_MANIFEST_BYTES = 2 * 1024 * 1024
MAX_VOICES = 200
MAX_REFERENCES = MAX_VOICES * 12
MAX_MEMBERS = 1 + MAX_VOICES + MAX_REFERENCES * 2 + 2
MAX_RECEIPTS = 100
IMPORT_FREE_SPACE_MARGIN = 64 * 1024 * 1024
_SHA = re.compile(r'^[a-f0-9]{64}$')
_ID = r'^[A-Za-z0-9_-]{1,80}$'
_MEMBER = re.compile(r'^(?:manifest\.json|voices/[A-Za-z0-9_-]{1,80}\.json|recordings/[a-f0-9]{64}\.wav)$')


class VoicePackageError(ValueError):
    def __init__(self, code: str, message: str):
        self.code = code
        super().__init__(message)


class VoicePackageCancelled(VoicePackageError):
    def __init__(self):
        super().__init__('cancelled', 'The voice transfer was cancelled. Your existing voices are unchanged.')


def _cancelled(value):
    if value is None:
        return False
    check = getattr(value, 'is_set', None)
    return bool(check() if callable(check) else value())


def _check(value):
    if _cancelled(value):
        raise VoicePackageCancelled()


def _progress(callback, value, message, **details):
    if callback:
        callback(round(value, 2), message, details)


def _now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def _json(value):
    try:
        return json.dumps(value, ensure_ascii=False, allow_nan=False, indent=2).encode('utf-8')
    except (ValueError, TypeError, UnicodeError) as error:
        raise VoicePackageError('invalid_voice', 'Some saved voice details cannot be written as JSON. Check the voice name and transcript in My Voices, then export again.') from error


def _sha(path, cancelled=None):
    digest = hashlib.sha256()
    with Path(path).open('rb') as source:
        for packet in iter(lambda: source.read(131072), b''):
            _check(cancelled)
            digest.update(packet)
    return digest.hexdigest()


def _identity(path):
    item = Path(path).stat()
    return (item.st_dev, item.st_ino, item.st_size, item.st_mtime_ns)


def _text(value, *, maximum, empty=False):
    if not isinstance(value, str) or len(value) > maximum or '\0' in value or not empty and not value.strip():
        raise ValueError('Invalid text')
    value.encode('utf-8')
    return value


class _Model(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    id: str = Field(pattern=_ID)
    name: str = Field(min_length=1, max_length=160)
    engine: str = Field(default='omnivoice', min_length=1, max_length=80)
    repo: str | None = Field(default=None, max_length=200, pattern=r'^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$')
    revision: str | None = Field(default=None, max_length=100, pattern=r'^[A-Za-z0-9._-]+$')
    is_adapter: bool = False
    manifest_sha256: str | None = Field(default=None, pattern=r'^[a-f0-9]{64}$')


class _Recording(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    id: str = Field(pattern=_ID)
    name: str = Field(min_length=1, max_length=256)
    transcript: str = Field(max_length=5000)
    language_id: str | None = Field(default=None, max_length=30)
    emotion: Emotion = 'neutral'
    speech_type: SpeechType = 'normal'
    file: str = Field(max_length=180)
    original_file: str | None = Field(default=None, max_length=180)
    louder_reference: bool | None = None
    preserve_performance: bool | None = None
    duration: float = Field(ge=.3, le=30)

    @field_validator('language_id')
    @classmethod
    def language(cls, value):
        from .training_checks import training_language
        return training_language(value)

    @field_validator('name', 'transcript')
    @classmethod
    def readable(cls, value):
        return _text(value, maximum=5000, empty=True)


class _Sample(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    recording_id: str = Field(pattern=_ID)
    emotion: Emotion = 'neutral'
    speech_type: SpeechType = 'normal'
    label: str = Field(default='', max_length=80)
    language_id: str | None = Field(default=None, max_length=30)


class _Voice(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    id: str = Field(pattern=_ID)
    name: str = Field(min_length=1, max_length=80)
    model: _Model
    primary_recording: str = Field(pattern=_ID)
    speed: float = Field(ge=.5, le=2)
    generation: GenerationOptions | None = None
    speech_traits: SpeechTraits | None = None
    recordings: list[_Recording] = Field(min_length=1, max_length=12)
    samples: list[_Sample] = Field(default_factory=list, max_length=12)


def _validate_voice(raw):
    try:
        voice = _Voice.model_validate(raw)
        records = {item.id: item for item in voice.recordings}
        if len(records) != len(voice.recordings):
            raise ValueError('Duplicate recording IDs')
        payload = VoiceProfile.model_validate({'name': voice.name, 'reference_id': voice.primary_recording,
            'checkpoint_id': voice.model.id, 'speed': voice.speed,
            'generation': voice.generation.model_dump(exclude_none=True) if voice.generation else None,
            'speech_traits': voice.speech_traits,
            'samples': [{'reference_id': item.recording_id, **item.model_dump(exclude={'recording_id'})} for item in voice.samples]})
        used = {payload.reference_id, *(item.reference_id for item in payload.samples)}
        if used != set(records):
            raise ValueError('Missing or unused recordings')
        if len(used) > 1 and any(not item.transcript.strip() for item in records.values()):
            raise VoicePackageError('missing_transcript', f'“{voice.name}” uses several recordings, but one has no transcript. Add the exact words in My Voices and export it again.')
        for sample in voice.samples:
            if sample.language_id and records[sample.recording_id].language_id and sample.language_id != records[sample.recording_id].language_id:
                raise ValueError('Conflicting sample language')
        return voice.model_dump(exclude_none=True)
    except VoicePackageError:
        raise
    except (ValidationError, ValueError, UnicodeError, TypeError) as error:
        raise VoicePackageError('invalid_voice', 'A voice JSON file has incomplete or unsupported details. Export a fresh voice package from Mymio.') from error


def _remap_traits(traits, recording_ids):
    if not traits or not traits['rules']:
        return None
    rules = []
    for rule in traits['rules']:
        reference = rule.get('reference_id')
        if reference is not None and reference not in recording_ids:
            raise VoicePackageError('invalid_voice', 'A speech characteristic uses a recording outside this voice. Edit the characteristic in My Voices and export it again.')
        rules.append({**rule, 'reference_id': recording_ids[reference]} if reference is not None else dict(rule))
    return {**traits, 'rules': rules}


def _wav_info(source, *, size):
    try:
        from .reference_wav import alternate_wav_info
        wav = alternate_wav_info(source)
        if wav is not None:
            return wav
        if hasattr(source, 'seek'):
            source.seek(0)
        with wave.open(source, 'rb') as audio:
            rate, frames, width, channels = audio.getframerate(), audio.getnframes(), audio.getsampwidth(), audio.getnchannels()
            if not 8000 <= rate <= 192000 or channels not in (1, 2) or width not in (1, 2, 3, 4) or audio.getcomptype() != 'NONE':
                raise ValueError('Unsupported PCM')
            duration = frames / rate
            expected = frames * width * channels
            if not .3 <= duration <= 30 or expected > size:
                raise ValueError('Unsupported length')
            count, sound = 0, False
            while packet := audio.readframes(32768):
                count += len(packet)
                sound = sound or (any(value != 128 for value in packet) if width == 1 else any(packet))
            if count != expected or not sound:
                raise ValueError('Truncated or silent')
            return {'duration': duration, 'sample_rate': rate, 'channels': channels}
    except (OSError, EOFError, wave.Error, ValueError, ZeroDivisionError) as error:
        raise VoicePackageError('invalid_wav', 'A recording is damaged, silent or not supported. Use a mono/stereo PCM WAV containing 0.3–30 seconds of speech, then export again.') from error


def _source_file(store, raw):
    path = Path(raw or '').resolve()
    if not path.is_relative_to(store.root.resolve()) or not path.is_file():
        raise VoicePackageError('missing_recording', 'A voice recording is missing from this Mymio library. Restore or replace it in My Voices before exporting.')
    if not 44 <= path.stat().st_size <= MAX_WAV_BYTES:
        raise VoicePackageError('recording_too_large', 'A recording is empty or too large for a voice package. Keep each WAV between 0.3 and 30 seconds.')
    return path


def _model_descriptor(data, identifier):
    entry = next((item for item in data.get('checkpoints', []) if item.get('id') == identifier), None)
    if identifier == 'fish-drama3':
        from .fish_assets import checkpoint_entry
        entry = checkpoint_entry()
    if entry is None:
        from .catalog import CATALOG
        entry = next((item for item in CATALOG if item.get('id') == identifier), {})
    manifest = []
    for item in [*(entry.get('files') or []), *(entry.get('adapter_files') or [])]:
        if isinstance(item, dict) and isinstance(item.get('filename'), str) and _SHA.fullmatch(str(item.get('sha256', ''))):
            manifest.append({'filename': item['filename'], 'sha256': item['sha256'], 'size_bytes': item.get('size_bytes')})
    manifest.sort(key=lambda item: (item['filename'], item['sha256']))
    value = {'id': identifier, 'name': entry.get('name') or identifier, 'engine': entry.get('engine') or 'omnivoice',
             'repo': entry.get('repo'), 'revision': entry.get('revision'),
             'is_adapter': bool(entry.get('is_adapter') or entry.get('adapter_path')),
             'manifest_sha256': hashlib.sha256(_json(manifest)).hexdigest() if manifest else None}
    try:
        return _Model.model_validate(value).model_dump(exclude_none=True)
    except ValidationError as error:
        raise VoicePackageError('invalid_model_details', 'This voice has invalid saved model details. Choose a supported model in My Voices and save the profile before exporting.') from error


def export_package(store, output_path, profile_ids=None, *, progress=None, cancelled=None, overwrite=False):
    """Write JSON/WAV ZIP atomically, using a snapshot of the live library."""
    _check(cancelled)
    output = Path(output_path).expanduser().resolve()
    if output.suffix.lower() != '.zip':
        raise VoicePackageError('invalid_destination', 'Choose a filename ending in .zip for this voice package.')
    if output.exists() and not overwrite:
        raise VoicePackageError('destination_exists', 'A file with that name already exists. Choose another name, or explicitly allow replacing that export.')
    with store.lock:
        data = deepcopy(store.data)
    profiles = data.get('profiles', [])
    if profile_ids is not None:
        if not isinstance(profile_ids, (list, tuple)) or not profile_ids:
            raise VoicePackageError('choose_voices', 'Choose at least one saved voice to export.')
        wanted = list(dict.fromkeys(profile_ids))
        by_id = {item.get('id'): item for item in profiles}
        if any(identifier not in by_id for identifier in wanted):
            raise VoicePackageError('voice_missing', 'One selected voice no longer exists. Refresh My Voices and choose it again.')
        profiles = [by_id[identifier] for identifier in wanted]
    if not 1 <= len(profiles) <= MAX_VOICES:
        raise VoicePackageError('choose_voices', f'Choose between one and {MAX_VOICES} saved voices for one package.')
    references = {item.get('id'): item for item in data.get('references', [])}
    reference_ids = dict.fromkeys(identifier for profile in profiles for identifier in
        [profile.get('reference_id'), *(sample.get('reference_id') for sample in profile.get('samples', []))])
    reference_keys = {identifier: f'recording-{index:04}' for index, identifier in enumerate(reference_ids, 1)}
    recordings, files, warnings = {}, {}, []
    total_bytes = 0
    for index, identifier in enumerate(reference_ids):
        _check(cancelled)
        reference = references.get(identifier)
        if reference is None:
            raise VoicePackageError('missing_recording', 'One voice refers to a recording that is no longer saved. Replace that sample in My Voices, then export again.')
        _progress(progress, 5 + 35 * index / len(reference_ids), f'Checking recording {index + 1} of {len(reference_ids)}.', completed_items=index, total_items=len(reference_ids))
        paths = {'file': _source_file(store, reference.get('path'))}
        if reference.get('original_path'):
            paths['original_file'] = _source_file(store, reference['original_path'])
        value = {'id': reference_keys[identifier], 'name': reference.get('name') or 'Voice recording',
                 'transcript': reference.get('transcript') or '', 'emotion': reference.get('emotion', 'neutral'),
                 'speech_type': reference.get('speech_type', 'normal'), 'language_id': reference.get('language_id')}
        if (reference.get('normalization') or {}).get('audition_gain_db'):
            value['louder_reference'] = True
        if reference.get('preserve_performance') is True:
            value['preserve_performance'] = True
        for field, path in paths.items():
            identity = _identity(path)
            digest = _sha(path, cancelled)
            info = _wav_info(str(path), size=identity[2])
            if _identity(path) != identity:
                raise VoicePackageError('recording_changed', 'A recording changed during export. Finish editing it, then export again.')
            name = f'recordings/{digest}.wav'
            if name not in files:
                total_bytes += identity[2]
                if total_bytes > MAX_TOTAL_BYTES:
                    raise VoicePackageError('package_too_large', 'These recordings are too large for one package. Export fewer voices at a time.')
                files[name] = {'path': path, 'sha256': digest, 'size_bytes': identity[2], 'identity': identity}
            value[field] = name
            if field == 'file':
                value['duration'] = info['duration']
        recordings[identifier] = value
    documents = []
    for index, profile in enumerate(profiles, 1):
        used = dict.fromkeys([profile['reference_id'], *(sample['reference_id'] for sample in profile.get('samples', []))])
        descriptor = (profile.get('package_model') if str(profile['checkpoint_id']).startswith('package-model-') else None)
        value = {'id': f'voice-{index:04}', 'name': profile['name'], 'model': descriptor or _model_descriptor(data, profile['checkpoint_id']),
                 'primary_recording': reference_keys[profile['reference_id']], 'speed': float(profile.get('speed', 1)),
                 'generation': profile.get('generation'), 'recordings': [recordings[key] for key in used],
                 'speech_traits': _remap_traits(profile.get('speech_traits'), {key: reference_keys[key] for key in used}),
                 'samples': [{'recording_id': reference_keys[sample['reference_id']], **{key: sample[key] for key in
                     ('emotion', 'speech_type', 'label', 'language_id') if key in sample}} for sample in profile.get('samples', [])]}
        documents.append(_validate_voice(value))
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.parent / ('.' + output.name + '.' + new_id() + '.part')
    version = 2 if any(voice.get('speech_traits') for voice in documents) else 1
    if any(record.get('louder_reference') for voice in documents for record in voice['recordings']):
        version = 3
    if any(record.get('preserve_performance') for voice in documents for record in voice['recordings']):
        version = VERSION
    manifest = {'format': FORMAT, 'version': version, 'created_at': _now(), 'voices': [],
                'recordings': [{key: row[key] for key in ('sha256', 'size_bytes')} | {'file': name} for name, row in files.items()]}
    try:
        with zipfile.ZipFile(temporary, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=1, allowZip64=False) as archive:
            for index, (name, row) in enumerate(files.items()):
                _check(cancelled)
                _progress(progress, 40 + 45 * index / len(files), f'Packing WAV recording {index + 1} of {len(files)}.', completed_items=index, total_items=len(files))
                digest = hashlib.sha256()
                with row['path'].open('rb') as source, archive.open(name, 'w') as destination:
                    for packet in iter(lambda: source.read(131072), b''):
                        _check(cancelled)
                        digest.update(packet)
                        destination.write(packet)
                if _identity(row['path']) != row['identity'] or digest.hexdigest() != row['sha256']:
                    raise VoicePackageError('recording_changed', 'A recording changed while it was being packed. Finish editing it, then export again.')
            for voice in documents:
                name = 'voices/' + voice['id'] + '.json'
                content = _json(voice)
                if len(content) > MAX_JSON_BYTES:
                    raise VoicePackageError('voice_details_too_large', 'One voice has too much text for a package. Shorten its recording transcripts and try again.')
                archive.writestr(name, content)
                manifest['voices'].append({'id': voice['id'], 'file': name, 'sha256': hashlib.sha256(content).hexdigest()})
            archive.writestr('manifest.json', _json(manifest))
        _check(cancelled)
        if temporary.stat().st_size > MAX_ARCHIVE_BYTES:
            raise VoicePackageError('package_too_large', 'This ZIP is too large. Export fewer voices at a time.')
        _progress(progress, 95, 'Finishing the voice package.')
        # Exclusive publication cannot replace an existing file even if another
        # export was created at the chosen location while this task was running.
        if overwrite:
            temporary.replace(output)
        elif os.name == 'nt':
            # Windows rename is atomic and refuses an existing destination.
            temporary.rename(output)
        else:
            # Linking within the destination directory gives POSIX the same
            # atomic no-replace behavior, without a visible partial final ZIP.
            os.link(temporary, output)
        receipt = {'filename': output.name, 'profile_count': len(documents), 'reference_count': len(recordings),
                   'audio_file_count': len(files), 'size_bytes': output.stat().st_size,
                   'sha256': _sha(output), 'warnings': warnings,
                   'message': f'Export ready: {len(documents)} voice(s) and {len(recordings)} recording(s).'}
        _progress(progress, 100, receipt['message'], profile_count=len(documents), reference_count=len(recordings))
        return receipt
    except VoicePackageError:
        raise
    except FileExistsError as error:
        raise VoicePackageError('destination_exists', 'A file with that name already exists. Choose another name for this export.') from error
    except OSError as error:
        raise VoicePackageError('export_write_failed', 'The voice package could not be written. Check free space and folder permissions, then try another save location.') from error
    finally:
        temporary.unlink(missing_ok=True)


def _zip_header(path):
    if not path.is_file() or not 22 <= path.stat().st_size <= MAX_ARCHIVE_BYTES:
        raise VoicePackageError('package_size', 'Choose a Mymio voice ZIP smaller than 256 MB.')
    with path.open('rb') as source:
        if source.read(4) != b'PK\x03\x04':
            raise VoicePackageError('invalid_zip', 'This file is not a voice ZIP. Choose the .zip created by Export voices.')
        source.seek(max(0, path.stat().st_size - 65557))
        tail = source.read()
    offset = tail.rfind(b'PK\x05\x06')
    if offset < 0 or len(tail) - offset < 22:
        raise VoicePackageError('invalid_zip', 'The ZIP is incomplete. Copy or export it again.')
    _, disk, central_disk, disk_count, count, size, start, comment = struct.unpack('<4s4H2LH', tail[offset:offset + 22])
    if disk or central_disk or disk_count != count or count > MAX_MEMBERS or size > MAX_MEMBERS * 1536 or comment != len(tail) - offset - 22:
        raise VoicePackageError('unsupported_zip', 'This ZIP has too many files or an unsupported layout. Use a fresh Mymio voice export.')


def _load_json(archive, member, maximum):
    try:
        info = archive.getinfo(member)
        if info.file_size > maximum:
            raise ValueError('JSON too large')
        data = archive.read(info)
        def unique(pairs):
            result = {}
            for key, value in pairs:
                if key in result:
                    raise ValueError('Duplicate JSON key')
                result[key] = value
            return result
        value = json.loads(data.decode('utf-8'), object_pairs_hook=unique,
                           parse_constant=lambda value: (_ for _ in ()).throw(ValueError('Nonfinite JSON')))
        if not isinstance(value, dict):
            raise ValueError('JSON object required')
        return value, data
    except (KeyError, ValueError, UnicodeError, RecursionError) as error:
        raise VoicePackageError('invalid_json', 'A voice JSON file is missing, damaged or too large. Export this package again from Mymio.') from error


def _read_package(path, stage=None, *, progress=None, cancelled=None):
    path = Path(path).resolve()
    _zip_header(path)
    try:
        with zipfile.ZipFile(path) as archive:
            infos = archive.infolist()
            if len(infos) > MAX_MEMBERS:
                raise VoicePackageError('package_size', 'This ZIP contains too many files. Export fewer voices at a time.')
            members, names, total = {}, set(), 0
            for info in infos:
                _check(cancelled)
                name = info.filename
                folded = name.casefold()
                kind = (info.external_attr >> 16) & 0o170000
                if (folded in names or info.flag_bits & 1 or kind not in (0, stat.S_IFREG, stat.S_IFDIR)
                        or info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
                    raise VoicePackageError('unsafe_zip', 'The ZIP contains duplicate, encrypted or unsupported files. Use a fresh Mymio export.')
                names.add(folded)
                if name in ('voices/', 'recordings/') and info.is_dir() and not info.file_size:
                    continue
                if not _MEMBER.fullmatch(name) or PurePosixPath(name).is_absolute() or '\\' in name:
                    raise VoicePackageError('unsafe_zip', 'The ZIP contains files outside the voice package layout. Nothing was imported; use a fresh Mymio export.')
                maximum = MAX_MANIFEST_BYTES if name == 'manifest.json' else MAX_JSON_BYTES if name.endswith('.json') else MAX_WAV_BYTES
                if not 0 < info.file_size <= maximum:
                    raise VoicePackageError('package_size', 'A package file is empty or too large. Export fewer or shorter recordings.')
                total += info.file_size
                if total > MAX_TOTAL_BYTES:
                    raise VoicePackageError('package_size', 'The unpacked recordings are too large. Export fewer voices at a time.')
                members[name] = info
            if stage is not None:
                # Reserve space for extracted originals/prepared WAVs, the new
                # library copies and a possible derived normalization cache.
                # Fail before extracting; shared cached recordings must never
                # be removed as part of this import's rollback.
                required = total * 3 + IMPORT_FREE_SPACE_MARGIN
                try:
                    available = shutil.disk_usage(Path(stage)).free
                except OSError as error:
                    raise VoicePackageError('storage_unavailable', 'Mymio could not check free space for this import. Check the library drive and folder permissions, then retry. Your existing voices are kept.') from error
                if available < required:
                    additional_mb = math.ceil((required - available) / (1024 * 1024))
                    raise VoicePackageError('insufficient_space', f'There is not enough free space to unpack and prepare these voices. Free at least {additional_mb} MB on the Mymio library drive, then retry. Your existing voices are kept.')
            manifest, _ = _load_json(archive, 'manifest.json', MAX_MANIFEST_BYTES)
            version = manifest.get('version')
            if manifest.get('format') != FORMAT or type(version) is not int or not 1 <= version <= VERSION:
                raise VoicePackageError('unsupported_version', 'This ZIP uses a different voice package version. Update Mymio or export it again with this version.')
            entries, assets = manifest.get('voices'), manifest.get('recordings')
            if (not isinstance(entries, list) or not 1 <= len(entries) <= MAX_VOICES or not isinstance(assets, list)
                    or not 1 <= len(assets) <= MAX_REFERENCES * 2):
                raise VoicePackageError('invalid_manifest', 'The package does not list valid voices and WAV recordings. Export it again.')
            expected, voices, records, paths = {'manifest.json'}, [], {}, {}
            voice_ids, asset_names = set(), set()
            for entry in entries:
                if (not isinstance(entry, dict) or not isinstance(entry.get('id'), str)
                        or not re.fullmatch(_ID, entry['id']) or entry['id'] in voice_ids
                        or entry.get('file') != 'voices/' + entry['id'] + '.json' or not _SHA.fullmatch(str(entry.get('sha256', '')))):
                    raise VoicePackageError('invalid_manifest', 'The voice list is damaged or contains duplicates. Export a fresh package.')
                voice_ids.add(entry['id'])
                expected.add(entry['file'])
                raw, content = _load_json(archive, entry['file'], MAX_JSON_BYTES)
                if hashlib.sha256(content).hexdigest() != entry['sha256']:
                    raise VoicePackageError('checksum_failed', 'A voice description changed or was damaged during transfer. Copy or export the ZIP again.')
                if version == 1 and isinstance(raw, dict) and 'speech_traits' in raw:
                    raise VoicePackageError('invalid_voice', 'This voice package version cannot contain speech characteristics. Export a fresh voice package from Mymio.')
                voice = _validate_voice(raw)
                if voice['id'] != entry['id']:
                    raise VoicePackageError('invalid_manifest', 'A voice description does not match the package list. Export it again.')
                voices.append(voice)
                for record in voice['recordings']:
                    if 'louder_reference' in record and (version < 3 or 'original_file' not in record):
                        raise VoicePackageError('invalid_voice', 'This recording level choice needs a version 3 package with the original WAV. Export the voice again.')
                    if 'preserve_performance' in record and version < 4:
                        raise VoicePackageError('invalid_voice', 'Keeping a recorded performance needs a version 4 voice package. Export the voice again.')
                    existing = records.setdefault(record['id'], record)
                    if existing != record:
                        raise VoicePackageError('invalid_manifest', 'Two voices disagree about a shared recording. Export them again together.')
            if len(records) > MAX_REFERENCES:
                raise VoicePackageError('package_size', 'This ZIP contains too many voice recordings. Export fewer voices at a time.')
            used_assets = {record[key] for record in records.values() for key in ('file', 'original_file') if key in record}
            for index, asset in enumerate(assets):
                _check(cancelled)
                if (not isinstance(asset, dict) or not _SHA.fullmatch(str(asset.get('sha256', '')))
                        or asset.get('file') != f"recordings/{asset['sha256']}.wav" or asset['file'] in asset_names
                        or type(asset.get('size_bytes')) is not int or not 44 <= asset['size_bytes'] <= MAX_WAV_BYTES):
                    raise VoicePackageError('invalid_manifest', 'The WAV recording list is damaged or contains duplicates. Export this package again.')
                name = asset['file']
                asset_names.add(name)
                expected.add(name)
                if name not in members or members[name].file_size != asset['size_bytes']:
                    raise VoicePackageError('missing_recording', 'A WAV recording is missing or incomplete in the ZIP. Copy or export it again.')
                _progress(progress, 5 + 25 * index / len(assets), f'Checking WAV file {index + 1} of {len(assets)}.', completed_items=index, total_items=len(assets))
                digest, count = hashlib.sha256(), 0
                destination = Path(stage) / (asset['sha256'] + '.wav') if stage else None
                with archive.open(name) as source, (destination.open('xb') if destination else io.BytesIO()) as target:
                    for packet in iter(lambda: source.read(131072), b''):
                        _check(cancelled)
                        count += len(packet)
                        if count > asset['size_bytes']:
                            raise VoicePackageError('package_size', 'A WAV expands beyond its declared size. Nothing was imported; use a fresh export.')
                        digest.update(packet)
                        target.write(packet)
                    if count != asset['size_bytes'] or digest.hexdigest() != asset['sha256']:
                        raise VoicePackageError('checksum_failed', 'A WAV recording was damaged or changed. Copy or export this ZIP again.')
                    if destination:
                        target.close()
                        info = _wav_info(str(destination), size=count)
                        paths[name] = destination
                    else:
                        target.seek(0)
                        info = _wav_info(target, size=count)
                    for record in records.values():
                        if record['file'] == name and abs(record['duration'] - info['duration']) > 1 / info['sample_rate']:
                            raise VoicePackageError('invalid_manifest', 'A recording length does not match its WAV file. Export this voice again.')
            if used_assets != asset_names or set(members) != expected:
                raise VoicePackageError('invalid_manifest', 'This ZIP has missing or unexpected files. Only the listed voice JSON and WAV files can be imported.')
            return {'voices': voices, 'recordings': records, 'paths': paths, 'version': version, 'created_at': manifest.get('created_at')}
    except VoicePackageError:
        raise
    except (zipfile.BadZipFile, zipfile.LargeZipFile, RuntimeError, EOFError, OSError, ValueError, OverflowError) as error:
        raise VoicePackageError('invalid_zip', 'The ZIP could not be read completely. Check that it finished copying, then try a fresh Mymio export.') from error


def inspect_package(path, *, progress=None, cancelled=None):
    bundle = _read_package(path, progress=progress, cancelled=cancelled)
    return {'format': FORMAT, 'version': bundle['version'], 'profile_count': len(bundle['voices']),
            'reference_count': len(bundle['recordings']), 'voices': [
                {'id': voice['id'], 'name': voice['name'], 'reference_count': len(voice['recordings']),
                 'checkpoint_id': voice['model']['id'], 'languages': sorted({record['language_id'] for record in voice['recordings'] if record.get('language_id')})}
                for voice in bundle['voices']], 'warnings': ['Model weights are not included. Imported recordings are checked and prepared locally.']}


def _resolve_model(store, descriptor):
    from .catalog import CATALOG, bundle_ready, adapter_ready
    from .fish_assets import CHECKPOINT_ID, checkpoint_entry, status as fish_status
    entries = {item['id']: item for item in [*CATALOG, *store.data.get('checkpoints', []), checkpoint_entry()]}
    candidates = [descriptor['id'], *(identifier for identifier in entries if identifier != descriptor['id'])]
    for identifier in candidates:
        entry = entries.get(identifier)
        if not entry:
            continue
        local = _model_descriptor({'checkpoints': [entry]}, identifier)
        same = all(descriptor.get(key) == local.get(key) for key in ('engine', 'repo', 'revision', 'is_adapter', 'manifest_sha256'))
        if not same:
            continue
        ready = fish_status(store)['available'] if identifier == CHECKPOINT_ID else bundle_ready(store, entry) and adapter_ready(store, entry)
        return identifier, None if ready else f'Download or restore {descriptor["name"]} in Models before using this voice. Model weights are not part of a voice ZIP.'
    identifier = 'package-model-' + hashlib.sha256(_json(descriptor)).hexdigest()[:24]
    return identifier, f'This voice needs {descriptor["name"]}, which is not available in this library. Restore its matching model or choose another model in My Voices. Recordings and settings were kept.'


def _unique_name(name, used):
    key = lambda value: unicodedata.normalize('NFKC', value).casefold()
    if key(name) not in used:
        used.add(key(name))
        return name
    index = 1
    while True:
        suffix = ' (imported)' if index == 1 else f' (imported {index})'
        candidate = name[:80 - len(suffix)].rstrip() + suffix
        if key(candidate) not in used:
            used.add(key(candidate))
            return candidate
        index += 1


def import_package(store, path, *, progress=None, cancelled=None, transaction_id=None):
    """Stage/check first, then atomically append new IDs without replacing data."""
    from .reference_preparation import prepare_reference_clip
    from .reference_speaker_check import check_reference_speakers
    from .voice_samples import validate_profile
    from fastapi import HTTPException

    _check(cancelled)
    path = Path(path).resolve()
    _zip_header(path)
    signature = _identity(path)
    archive_hash = _sha(path, cancelled)
    transaction_id = transaction_id or new_id()
    try:
        safe_id(transaction_id)
    except ValueError as error:
        raise VoicePackageError('invalid_request', 'Start this voice import again with a new request.') from error
    with store.lock:
        saved = store.data.get('_voice_package_import_receipts', {}).get(transaction_id)
        if saved:
            if saved.get('archive_sha256') != archive_hash:
                raise VoicePackageError('request_conflict', 'This import request was already used for a different ZIP. Start a new import.')
            result = deepcopy(saved['result'])
            if any(store.find('profiles', identifier) is None for identifier in result['profile_ids']):
                raise VoicePackageError('import_removed', 'A voice from this completed import was later removed. Start a new import to add it again.')
            return {**result, 'reused': True}
    staging_root = store.root / 'voice-packages' / 'staging'
    staging_root.mkdir(parents=True, exist_ok=True)
    created = []
    try:
        with tempfile.TemporaryDirectory(prefix='import-', dir=staging_root) as temporary:
            stage = Path(temporary).resolve()
            if stage.parent != staging_root.resolve():
                raise VoicePackageError('invalid_workspace', 'The voice import folder is unavailable. Repair Mymio Setup and try again.')
            bundle = _read_package(path, stage, progress=progress, cancelled=cancelled)
            references, mapped, warnings = [], {}, []
            records = list(bundle['recordings'].values())
            for index, record in enumerate(records):
                _check(cancelled)
                _progress(progress, 30 + 50 * index / len(records), f'Preparing recording {index + 1} of {len(records)}. Checking the speaker and recording volume.', completed_items=index, total_items=len(records))
                source = bundle['paths'][record.get('original_file') or record['file']]
                speaker = check_reference_speakers(store, source, cancelled=cancelled)
                from .reference_comparison import speech_absent
                if speech_absent(speaker):
                    raise VoicePackageError('no_speech', f'No speech was detected in “{record["name"]}”. Replace the recording and export the voice again.')
                if speaker.get('status') == 'multiple_speakers':
                    raise VoicePackageError('multiple_speakers', f'“{record["name"]}” contains different speakers. Nothing was imported. Split it into one-person recordings in My Voices, then export again.')
                if speaker.get('status') in ('uncertain', 'unavailable'):
                    warnings.append(f'Listen to “{record["name"]}” before using it: its single-speaker check is {speaker["status"].replace("_", " ")}.')
                options = {'audition_louder': True} if record.get('louder_reference') and record.get('original_file') else {}
                prepared = prepare_reference_clip(store, source, cancelled=cancelled, **options)
                if options and not prepared['normalization'].get('audition_gain_db'):
                    warnings.append(f'The current level check kept “{record["name"]}” at its usual recording level. You can audition the original again in My Voices.')
                identifier = new_id()
                destination = store.file('references', identifier, 'wav')
                with destination.open('xb') as target, source.open('rb') as original:
                    created.append(destination)
                    shutil.copyfileobj(original, target, length=131072)
                fields = deepcopy(prepared)
                fields['original_path'] = str(destination)
                if Path(fields['path']).resolve() == source.resolve():
                    fields['path'] = str(destination)
                metadata = {key: record[key] for key in ('name', 'transcript', 'language_id', 'emotion', 'speech_type', 'preserve_performance') if key in record}
                actual = _wav_info(str(destination), size=destination.stat().st_size)
                references.append({'id': identifier, **metadata, **fields, 'duration': actual['duration'],
                    'url': f'/api/references/{identifier}/audio', 'original_audio_url': f'/api/references/{identifier}/original',
                    'speaker_check': speaker, 'created_at': _now(), 'package_import': {'version': bundle['version'], 'transaction_id': transaction_id}})
                mapped[record['id']] = identifier
            _check(cancelled)
            if _identity(path) != signature or _sha(path, cancelled) != archive_hash:
                raise VoicePackageError('package_changed', 'The ZIP changed during import. Your existing voices are unchanged; choose the completed ZIP and try again.')
            _progress(progress, 85, 'Saving the imported voices together. Existing voices will be kept.')
            with store.lock:
                # A concurrent retry may have finished while this one prepared.
                prior = store.data.get('_voice_package_import_receipts', {}).get(transaction_id)
                if prior:
                    if prior.get('archive_sha256') != archive_hash:
                        raise VoicePackageError('request_conflict', 'This import request belongs to another ZIP. Start a new import.')
                    return {**deepcopy(prior['result']), 'reused': True}
                previous_refs, previous_profiles = store.data['references'], store.data['profiles']
                previous_receipts = store.data.get('_voice_package_import_receipts')
                used = {unicodedata.normalize('NFKC', item['name']).casefold() for item in previous_profiles}
                profiles = []
                for voice in bundle['voices']:
                    identifier = new_id()
                    name = _unique_name(voice['name'], used)
                    if name != voice['name']:
                        warnings.append(f'“{voice["name"]}” was added as “{name}”; the existing voice was kept.')
                    checkpoint, missing = _resolve_model(store, voice['model'])
                    if missing:
                        warnings.append(f'“{name}”: {missing}')
                    payload = VoiceProfile.model_validate({'name': name, 'reference_id': mapped[voice['primary_recording']],
                        'checkpoint_id': checkpoint, 'speed': voice['speed'], 'generation': voice.get('generation'),
                        'speech_traits': _remap_traits(voice.get('speech_traits'), mapped),
                        'samples': [{'reference_id': mapped[item['recording_id']], **{key: item[key] for key in ('emotion', 'speech_type', 'label', 'language_id') if key in item}} for item in voice['samples']]})
                    profiles.append({'id': identifier, **payload.model_dump(exclude={'request_id'}, exclude_none=True),
                        'package_model': deepcopy(voice['model']), 'package_import': {'version': bundle['version'], 'transaction_id': transaction_id}})
                result = {'profile_ids': [item['id'] for item in profiles], 'imported_profile_ids': [item['id'] for item in profiles],
                    'reference_ids': [item['id'] for item in references], 'profile_count': len(profiles), 'reference_count': len(references),
                    'voices': [{'id': item['id'], 'name': item['name'], 'checkpoint_id': item['checkpoint_id']} for item in profiles],
                    'warnings': list(dict.fromkeys(warnings)), 'reused': False,
                    'message': f'Import complete: {len(profiles)} voice(s) and {len(references)} recording(s) added. Your existing voices were kept.'}
                receipts = dict(previous_receipts or {})
                receipts[transaction_id] = {'archive_sha256': archive_hash, 'result': deepcopy(result)}
                receipts = dict(list(receipts.items())[-MAX_RECEIPTS:])
                try:
                    store.data['references'] = [*previous_refs, *references]
                    for profile in profiles:
                        checked = validate_profile(store, VoiceProfile.model_validate({key: profile[key] for key in
                            ('name', 'reference_id', 'checkpoint_id', 'speed', 'samples', 'generation', 'speech_traits') if key in profile}), allow_pending=True)
                        if checked.get('pending_speaker_references'):
                            profile['pending_speaker_references'] = checked['pending_speaker_references']
                            result['warnings'].append(f'Compare the extra takes in “{profile["name"]}” with its Everyday recording. They are held from style selection until you confirm the speaker.')
                    _check(cancelled)
                    store.data['profiles'] = [*previous_profiles, *profiles]
                    store.data['_voice_package_import_receipts'] = receipts
                    store.save()
                except BaseException:
                    store.data['references'], store.data['profiles'] = previous_refs, previous_profiles
                    if previous_receipts is None:
                        store.data.pop('_voice_package_import_receipts', None)
                    else:
                        store.data['_voice_package_import_receipts'] = previous_receipts
                    raise
                created.clear()
            _progress(progress, 100, result['message'], profile_count=len(profiles), reference_count=len(references))
            return result
    except VoicePackageError:
        raise
    except HTTPException as error:
        raise VoicePackageError('invalid_voice', str(error.detail)) from error
    except Exception as error:
        if _cancelled(cancelled):
            raise VoicePackageCancelled() from error
        if isinstance(error, ValueError):
            raise VoicePackageError('preparation_failed', str(error)) from error
        raise VoicePackageError('import_save_failed', 'The voices could not be saved. Your previous voices are kept. Check free space and folder permissions, then retry.') from error
    finally:
        for path in created:
            path.unlink(missing_ok=True)


class _ExportSnapshot:
    """Read-only Store subset; deliberately no migrations, save or job recovery."""
    def __init__(self, root):
        self.root = Path(root).expanduser().resolve()
        metadata = self.root / 'metadata.json'
        try:
            if metadata.stat().st_size > 32 * 1024 * 1024:
                raise ValueError('Metadata too large')
            self.data = json.loads(metadata.read_text('utf-8'))
            if not isinstance(self.data, dict) or not isinstance(self.data.get('profiles'), list) or not isinstance(self.data.get('references'), list):
                raise ValueError('Invalid library')
        except (OSError, ValueError, UnicodeError) as error:
            raise VoicePackageError('library_unavailable', 'The Mymio voice library could not be read. Check --data-dir or open Mymio Setup / repair.') from error
        self.lock = threading.RLock()


def main(argv=None):
    parser = argparse.ArgumentParser(description='Create and inspect portable Mymio voice ZIP packages. No model is loaded or downloaded.')
    commands = parser.add_subparsers(dest='command', required=True)
    export = commands.add_parser('export', help='Export saved voices as JSON and WAV in a ZIP.')
    export.add_argument('--data-dir', type=Path, default=DEFAULT_DATA)
    export.add_argument('--output', type=Path, required=True)
    export.add_argument('--profile', action='append', dest='profile_ids', help='Voice ID to include; repeat to select several. Omit for all voices.')
    export.add_argument('--overwrite', action='store_true', help='Explicitly replace an existing export ZIP.')
    inspect = commands.add_parser('inspect', help='Validate and list a voice ZIP without changing a library.')
    inspect.add_argument('package', type=Path)
    args = parser.parse_args(argv)
    def progress(value, message, details):
        print(json.dumps({'progress': value, 'message': message, **details}, ensure_ascii=True), file=sys.stderr, flush=True)
    try:
        if args.command == 'export':
            result = export_package(_ExportSnapshot(args.data_dir), args.output, args.profile_ids, progress=progress, overwrite=args.overwrite)
        else:
            result = inspect_package(args.package, progress=progress)
        print(json.dumps(result, ensure_ascii=True), flush=True)
        return 0
    except VoicePackageError as error:
        print(json.dumps({'error': error.code, 'message': str(error)}, ensure_ascii=True), file=sys.stderr, flush=True)
        return 2
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(json.dumps({'error': 'library_unavailable', 'message': 'The saved voice details could not be read or written. Check --data-dir, free space and folder permissions, then retry.'}), file=sys.stderr, flush=True)
        return 2
    except KeyboardInterrupt:
        print(json.dumps({'error': 'cancelled', 'message': 'Voice export cancelled; existing voices are unchanged.'}), file=sys.stderr, flush=True)
        return 130


if __name__ == '__main__':
    raise SystemExit(main())

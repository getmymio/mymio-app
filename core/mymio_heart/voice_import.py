"""Owned, recoverable media-import jobs and reviewed, source-mapped samples.

Audio inference executes in a separate CPU environment. GET routes only read
saved metadata. Nothing enters the recording library until explicit publication.
"""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from copy import deepcopy
from contextlib import contextmanager
import errno
import hashlib
import json
import logging
import math
from pathlib import Path
import shutil
import threading
import tempfile
import time
from typing import Annotated, Literal
import wave
import zipfile

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from starlette.background import BackgroundTask

from .language_codes import whisper_language_id
from .observability import get_observer, observe
from .request_receipts import owned_thread
from .schemas import Emotion, SpeechType
from .storage import new_id, safe_id
from .voice_import_models import VOCAL_REFERENCE_MAX_SECONDS, import_language
from .voice_import_source import (MAX_UPLOAD, ImportCancelled, acquire_master, atomic_json,
    check_range, contained, cut_wav, inspect_media, inspect_youtube, inspected_channels, now, pcm_quality, run_process,
    MediaToolError, refresh_local_track, reusable_master, select_source_audio, youtube_start, youtube_url)

MAX_IMPORTS, MAX_CANDIDATES = 40, 256
MAX_SOURCE_UPLOAD_BYTES = 1024 * 1024 * 1024
MAX_SOURCE_RECORDS = 80
ACTIVE = ('queued', 'running', 'cancelling')
LANGUAGES = [{'id': code, 'name': name} for code, name in
             [('en', 'English'), ('pl', 'Polish'), ('de', 'German'), ('fr', 'French'),
              ('it', 'Italian'), ('sv', 'Swedish'), ('es', 'Spanish')]]


class UploadRoute(APIRoute):
    def get_route_handler(self):
        original = super().get_route_handler()
        async def bounded(request):
            value = request.headers.get('content-length')
            if request.method == 'POST' and value:
                try:
                    if int(value) > MAX_UPLOAD + 65536:
                        raise HTTPException(413, 'Import one audio/video file up to 256 MB.')
                except ValueError as error:
                    raise HTTPException(400, 'The upload length is invalid.') from error
            return await original(request)
        return bounded


router = APIRouter(prefix='/api/voice-import', tags=['Create voices from media'], route_class=UploadRoute)


class Strict(BaseModel):
    model_config = ConfigDict(extra='forbid')


class InspectSource(Strict):
    url: str = Field(min_length=1, max_length=2048)


class Options(Strict):
    language: str = Field(default='auto', pattern=r'^(auto|[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?)$')
    asr_model: Literal['tiny', 'base', 'small'] = 'base'
    music_sensitivity: float = Field(default=.35, ge=0, le=1, allow_inf_nan=False)
    contamination_margin: float = Field(default=.15, ge=0, le=1, allow_inf_nan=False)
    reference_seconds: float = Field(default=8, ge=3, le=VOCAL_REFERENCE_MAX_SECONDS, allow_inf_nan=False)
    sentence_seconds: float = Field(default=10, ge=8, le=12, allow_inf_nan=False)
    speaker_backend: Literal['sherpa', 'pyannote'] = 'sherpa'
    allow_voice_effects: bool = True
    quality_mode: Literal['fast', 'balanced'] = 'fast'
    cpu_threads: int = Field(default=2, ge=1, le=8, strict=True)
    speaker_threshold: float = Field(default=.55, ge=.1, le=.95, allow_inf_nan=False)
    language_confidence: float = Field(default=.65, ge=0, le=1, allow_inf_nan=False)

    @field_validator('language')
    @classmethod
    def recognition_language(cls, value):
        return import_language(value)


class AudioSelection(Strict):
    audio_track: int | None = Field(default=None, ge=0, le=255, strict=True)
    audio_channel: Literal['left', 'right', 'center'] | None = None
    audio_format: str | None = Field(default=None, pattern=r'^[A-Za-z0-9_.-]{1,80}$')
    audio_track_key: str | None = Field(default=None, pattern=r'^[a-f0-9]{64}$')

    def signature(self):
        fields = self.model_dump(exclude={'request_id'})
        for key in ('audio_track', 'audio_channel', 'audio_format', 'audio_track_key'):
            if fields.get(key) is None:
                fields.pop(key, None)
        return hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest()


class StartImport(AudioSelection):
    source_id: str = Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')
    start: float = Field(ge=0, allow_inf_nan=False)
    end: float = Field(gt=0, allow_inf_nan=False)
    options: Options = Field(default_factory=Options)
    request_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')


class PrepareImport(AudioSelection):
    url: str | None = Field(default=None, min_length=1, max_length=2048)
    source_id: str | None = Field(default=None, pattern=r'^[A-Za-z0-9_-]{1,80}$')
    start: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    end: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    options: Options = Field(default_factory=Options)
    install_missing: bool = False
    create_automatically: bool = False
    request_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')

    @model_validator(mode='after')
    def one_source(self):
        if bool(self.url) == bool(self.source_id):
            raise ValueError('Provide one YouTube URL or one uploaded source ID.')
        if self.url:
            canonical, _ = youtube_url(self.url)
            if self.start is None:
                self.start = youtube_start(self.url) or None
            self.url = canonical
        if self.end is not None and (self.end <= (self.start or 0) or self.end-(self.start or 0) > 360):
            raise ValueError('Choose an audio range longer than zero and no longer than six minutes.')
        return self


class Persona(Strict):
    id: str = Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')
    name: str = Field(min_length=1, max_length=80)

    @field_validator('name')
    @classmethod
    def readable(cls, value):
        value = value.strip()
        if not value or any(ord(char) < 32 for char in value):
            raise ValueError('Use a readable persona name.')
        return value


class CandidateEdit(Strict):
    id: str = Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')
    start: float = Field(ge=0, allow_inf_nan=False)
    end: float = Field(gt=0, allow_inf_nan=False)
    persona_id: str | None = Field(default=None, pattern=r'^[A-Za-z0-9_-]{1,80}$')
    transcript: str = Field(default='', max_length=5000)
    language_id: str | None = Field(default=None, max_length=30, pattern=r'^(mixed|[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?)$')
    selected: bool = False
    reviewed: bool = False
    emotion: Emotion = 'neutral'
    speech_type: SpeechType = 'normal'
    voice_effects: bool = False
    variant: Literal['original', 'enhanced'] = 'original'
    louder_reference: bool | None = None

    @field_validator('transcript')
    @classmethod
    def unicode_text(cls, value):
        if any(ord(char) < 32 and char not in '\t\n\r' for char in value):
            raise ValueError('Use the exact spoken transcript without control characters.')
        try:
            value.encode('utf-8')
        except UnicodeError as error:
            raise ValueError('Keep complete Unicode characters in the transcript.') from error
        return value


class Review(Strict):
    revision: int = Field(ge=0, strict=True)
    candidates: list[CandidateEdit] = Field(max_length=MAX_CANDIDATES)
    personas: list[Persona] = Field(max_length=MAX_CANDIDATES)


class Publish(Strict):
    request_id: str = Field(pattern=r'^[a-f0-9]{32}$')
    revision: int = Field(ge=0, strict=True)
    selected_ids: list[str] = Field(min_length=1, max_length=MAX_CANDIDATES)
    profile_names: dict[str, str] = Field(default_factory=dict, max_length=32)
    default_languages: dict[str, str] = Field(default_factory=dict, max_length=32)
    checkpoint_id: str | None = Field(default=None, pattern=r'^[A-Za-z0-9_-]{1,80}$')
    accept_automated: bool = False


class PassageExcerpt(Strict):
    request_id: str = Field(pattern=r'^[a-f0-9]{32}$')
    revision: int = Field(ge=0, strict=True)
    start: float = Field(ge=0, allow_inf_nan=False)
    end: float = Field(gt=0, allow_inf_nan=False)
    language_id: str | None = Field(default=None, pattern=r'^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$')
    transcript: str = Field(default='', max_length=5000)
    retry_transcription: bool = False

    @field_validator('transcript')
    @classmethod
    def exact_words(cls, value):
        return CandidateEdit.unicode_text(value)

    @model_validator(mode='after')
    def transcript_choice(self):
        if self.retry_transcription == bool(self.transcript.strip()):
            raise ValueError('Enter the exact words, or leave the words blank to transcribe this excerpt locally.')
        if self.language_id is not None:
            language = whisper_language_id(self.language_id)
            if self.retry_transcription and language is None:
                raise ValueError('Choose a language supported by local Whisper or enter the exact words yourself.')
            self.language_id = language or self.language_id
        return self


class Preview(Strict):
    candidate_id: str = Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')
    text: str = Field(min_length=1, max_length=500)
    quality: Literal['quick', 'voice'] = 'quick'
    checkpoint_id: str | None = Field(default=None, pattern=r'^[A-Za-z0-9_-]{1,80}$')
    default_language: str | None = Field(default=None, max_length=30)
    seed: int | None = Field(default=None, ge=0, le=4294967295, strict=True)
    measure: bool = Field(default=False, strict=True)

    @model_validator(mode='after')
    def measurement_mode(self):
        if self.measure and self.quality != 'quick':
            raise ValueError('Use the matched quick comparison for local word and speaker measurements.')
        return self


class StyleTake(Strict):
    revision: int = Field(ge=0, strict=True)
    profile_id: str = Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')
    candidate_id: str = Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')
    emotion: Emotion
    speech_type: SpeechType
    transcript: str = Field(min_length=1, max_length=5000)
    language_id: str = Field(pattern=r'^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$')
    reviewed: bool = Field(strict=True)

    @field_validator('transcript')
    @classmethod
    def unicode_text(cls, value):
        return CandidateEdit.unicode_text(value)


class Enhance(Strict):
    candidate_id: str = Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')
    strength: float = Field(default=12, ge=6, le=30, allow_inf_nan=False)


class SourceCleanup(Strict):
    revision: int = Field(ge=0, strict=True)
    start: float = Field(ge=0, allow_inf_nan=False)
    end: float = Field(gt=0, allow_inf_nan=False)
    request_id: str = Field(pattern=r'^[a-f0-9]{32}$')

    @model_validator(mode='after')
    def bounded_range(self):
        if not 1.-1e-9 <= self.end - self.start <= 30.+1e-9:
            raise ValueError('Choose a source range between 1 and 30 seconds.')
        return self


class Install(Strict):
    model_ids: list[str] = Field(default_factory=list, max_length=10)


class SavedVoiceReview(Strict):
    revision: int = Field(ge=0, strict=True)
    profile_id: str = Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')
    review_token: str | None = Field(default=None, pattern=r'^[a-f0-9]{64}$')
    reviewed: bool = Field(strict=True)
    listened_reference: bool = Field(default=False, strict=True)
    checked_transcript: bool = Field(default=False, strict=True)
    checked_language: bool = Field(default=False, strict=True)
    clone_preview_id: str | None = Field(default=None, pattern=r'^[a-zA-Z0-9_-]{1,80}$')

    @model_validator(mode='after')
    def confirmed_preview(self):
        if self.clone_preview_id and not self.reviewed:
            raise ValueError('Confirm the reference before saving a clone audition.')
        return self


class SavedVoicePreview(Strict):
    profile_id: str = Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')
    review_token: str = Field(pattern=r'^[a-f0-9]{64}$')
    text: str = Field(min_length=1, max_length=300)

    @field_validator('text')
    @classmethod
    def spoken_text(cls, value):
        if not value.strip():
            raise ValueError('Enter a sentence to audition.')
        return value.strip()


def public(value):
    if isinstance(value, dict):
        return {key: public(item) for key, item in value.items()
                if not key.startswith('_') and key != 'path' and not key.endswith('_path')}
    if isinstance(value, list):
        return [public(item) for item in value]
    return value


def _intersects(first, second):
    return max(first[0], second.get('start', 0)) < min(first[1], second.get('end', 0)) - .001


class VoiceImportManager:
    def __init__(self, store, application=None):
        self.store, self.application = store, application
        self.root = store.root / 'voice-import'
        self.lock = threading.RLock()
        self.slots = asyncio.Semaphore(1)
        self.preparation_slots = asyncio.Semaphore(2)
        self.media_slots = asyncio.Semaphore(2)
        self.tool_slots = asyncio.Semaphore(1)
        self.tasks, self.cancellations = {}, {}
        self.publishing = set()
        self.exporting = {}
        self.previewing = {}
        self.clone_previews = {}
        self.source_auditions = {}
        self.source_audition_cache = OrderedDict()
        self.master_readers = {}
        self._log_states = {}
        self._progress_states = {}
        self._history_index = {}
        self.closed = False
        from .voice_import_assessment_cache import DetailAssessmentCache
        self.detail_assessments = DetailAssessmentCache(store, self, max_entries=24)
        # Metadata-only recovery: never import a native inference package here.
        for path in sorted((self.root / 'imports').glob('*/import.json')) if (self.root / 'imports').is_dir() else []:
            try:
                record = json.loads(path.read_text('utf-8'))
                if record.get('status') in ACTIVE:
                    record.update(status='failed', progress=None, eta_seconds=None,
                                  message='Mymio restarted before this import finished. Retry to reuse its saved source.',
                                  stage='Interrupted', updated_at=now())
                    record['failure'] = {'reason_code':'import_interrupted', 'stage':'Interrupted', 'message':record['message']}
                    atomic_json(path, record)
                    if record.get('job_id') and record.get('_signature'):
                        self._job(record)
                elif record.get('status') == 'complete' and not record.get('failure'):
                    # A crash can separate the final manifest and Jobs write.
                    job = next((j for j in self.store.data['jobs'] if j.get('id') == record.get('job_id')
                                and j.get('import_id') == record.get('id') and j.get('kind') == 'voice-import'), None)
                    if job and job.get('status') != 'complete':
                        self._job(record)
                self._index_history(path, record)
            except (ValueError, OSError):
                continue

    def folder(self, identifier):
        return self.root / 'imports' / safe_id(identifier)

    def record(self, identifier):
        path = self.folder(identifier) / 'import.json'
        with self.lock:
            try:
                return json.loads(path.read_text('utf-8'))
            except FileNotFoundError as error:
                raise HTTPException(404, 'This import no longer exists. Refresh the import list.') from error

    def source(self, identifier):
        path = self.root / 'sources' / safe_id(identifier) / 'source.json'
        try:
            return json.loads(path.read_text('utf-8'))
        except FileNotFoundError as error:
            raise HTTPException(404, 'This source is unavailable. Upload or inspect it again.') from error

    def _source_replay(self, *, sha256=None, video_id=None):
        for path in (self.root / 'sources').glob('*/source.json') if (self.root / 'sources').is_dir() else []:
            try:
                source = json.loads(path.read_text('utf-8'))
                if sha256 and source.get('sha256') == sha256:
                    original = contained(self.root / 'sources', source.get('_path', ''))
                    if original.is_file():
                        return source
                if video_id and source.get('video_id') == video_id:
                    return source
            except (ValueError, OSError):
                continue
        return None

    def sources(self):
        values = []
        used = {row.get('source_id') for row in self.summaries()}
        for path in (self.root / 'sources').glob('*/source.json') if (self.root / 'sources').is_dir() else []:
            try:
                row = json.loads(path.read_text('utf-8'))
                values.append({**public(row), 'in_use': row['id'] in used})
            except (ValueError, OSError, KeyError):
                continue
        return sorted(values, key=lambda row: row.get('created_at', ''), reverse=True)

    def remove_source(self, identifier):
        with self.lock:
            source = self.source(identifier)
            if self.source_auditions.get(identifier):
                raise HTTPException(409, 'This audio track is being prepared for listening. Try removing it after the audition is ready.')
            if any(row.get('source_id') == identifier for row in self.summaries()):
                raise HTTPException(409, 'An import still uses this source. Remove that inactive import workspace first.')
            folder = contained(self.root / 'sources', self.root / 'sources' / safe_id(identifier))
            shutil.rmtree(folder)
            self.clear_source_auditions(identifier)
            self.detail_assessments.invalidate(identifier)
        return {'removed': True, 'id': identifier, 'saved_voices_kept': True}

    def _source_quota(self, extra_bytes=0):
        files = list((self.root / 'sources').glob('*/source.bin')) if (self.root / 'sources').is_dir() else []
        size = sum(path.stat().st_size for path in files if path.is_file())
        source_count = len(list((self.root / 'sources').glob('*/source.json'))) if (self.root / 'sources').is_dir() else 0
        if size + extra_bytes > MAX_SOURCE_UPLOAD_BYTES or source_count >= MAX_SOURCE_RECORDS:
            raise HTTPException(409, 'The import source cache is full. Remove an unused source or inactive import before uploading another; saved voices are kept.')

    @staticmethod
    def working_set(source, duration):
        # Native PCM master plus bounded passage/sentence/reference derivatives,
        # possible cleanup staging, and headroom. Uploaded sources already occupy
        # disk; only YouTube needs a bounded acquisition allowance.
        rate = min(192000, max(8000, int(source.get('sample_rate') or 48000)))
        channels = min(2, max(1, int(source.get('channels') or 2)))
        decoded = math.ceil(duration * rate * channels * 2)
        return decoded * 6 + 128 * 1024 * 1024 + (MAX_UPLOAD if source['kind'] == 'youtube' else 0)

    def _index_history(self, path, record):
        info = path.stat()
        fields = ('id', 'source_id', 'stage', 'status', 'progress', 'message', 'revision', 'updated_at',
                  'created_at', 'start', 'end')
        summary = {k: record[k] for k in fields if k in record}
        if record.get('source_cleanup'):
            summary['source_cleanup'] = {k: record['source_cleanup'][k] for k in ('parent_import_id', 'model_id')}
        summary['source'] = {k: v for k, v in (record.get('source') or {}).items()
                             if k in ('id', 'kind', 'title', 'url', 'duration')}
        completion = (record.get('assessment') or {}).get('completion') or {}
        if completion:
            summary['assessment'] = {'completion': {k: completion[k] for k in ('label', 'status') if k in completion}}
        self._history_index[path] = ((info.st_mtime_ns, info.st_size, info.st_ino), summary)

    def summaries(self):
        with self.lock:
            paths = set((self.root/'imports').glob('*/import.json'))
            for path in self._history_index.keys() - paths:
                del self._history_index[path]
            for path in paths:
                try:
                    info = path.stat()
                    if self._history_index.get(path, (None,))[0] != (info.st_mtime_ns, info.st_size, info.st_ino):
                        self._index_history(path, json.loads(path.read_text('utf-8')))
                except (ValueError, OSError):
                    self._history_index.pop(path, None)
            rows = sorted((entry[1] for entry in self._history_index.values()),
                          key=lambda row: row.get('updated_at', ''), reverse=True)
            return deepcopy(rows[:MAX_IMPORTS])

    def listing(self):
        records = []
        for path in (self.root / 'imports').glob('*/import.json') if (self.root / 'imports').is_dir() else []:
            try:
                item = json.loads(path.read_text('utf-8'))
                records.append(item)
            except (ValueError, OSError):
                continue
        return sorted(records, key=lambda row: row.get('updated_at', ''), reverse=True)[:MAX_IMPORTS]

    def save(self, record):
        record['updated_at'] = now()
        if record.get('status') not in ACTIVE:
            record.pop('progress_total', None)
            record.pop('progress_completed', None)
        with self.lock:
            path = self.folder(record['id']) / 'import.json'
            atomic_json(path, record)
            self._index_history(path, record)

    def prune_analysis_cache(self, *, clear_unused=False):
        from .voice_import_cache import trim_analysis_cache
        with self.lock:
            return trim_analysis_cache(self.root, self.listing(), clear_unused=clear_unused)

    def log(self, identifier, event, stage, message, *, level='info', details=None):
        """Bounded durable stage history, independent of the global log setting."""
        row = {'id': new_id(), 'timestamp': now(), 'level': level, 'event': event,
               'stage': str(stage)[:100], 'message': str(message)[:600], 'details': details or {}}
        with self.lock:
            path = self.folder(identifier) / 'events.jsonl'
            try:
                path.parent.mkdir(parents=True, exist_ok=True)
                if path.is_file() and path.stat().st_size > 2*1024*1024:
                    lines = path.read_text('utf-8').splitlines()[-1500:]
                    path.write_text('\n'.join(lines)+'\n', encoding='utf-8')
                with path.open('a', encoding='utf-8') as stream:
                    stream.write(json.dumps(row, ensure_ascii=False)+'\n')
            except OSError:
                logging.getLogger(__name__).warning('Could not append media import event %s for %s.', event, identifier)
        return row

    def logs(self, identifier, limit=2000):
        folder = self.folder(identifier)
        if not (folder/'import.json').is_file():
            raise HTTPException(404, 'This import no longer exists. Refresh the import list.')
        path = folder / 'events.jsonl'
        if not path.is_file():
            return []
        # A support request on a long-running job only needs its recent events.
        chunks, lines = [], 0
        with path.open('rb') as stream:
            position = stream.seek(0, 2)
            while position and lines <= limit and len(chunks) < 128:
                count = min(position, 65536)
                position -= count
                stream.seek(position)
                chunk = stream.read(count)
                lines += chunk.count(b'\n')
                chunks.append(chunk)
        data = b''.join(reversed(chunks)).splitlines()
        rows = []
        for line in (data[1:] if position else data)[-limit:]:
            try:
                rows.append(json.loads(line))
            except (UnicodeError, ValueError):
                continue
        return rows

    def _job(self, record, *, create=False, job_status=None):
        state = job_status or ('running' if record['status'] == 'cancelling' else record['status'])
        fields = {'status': state, 'message': record['message'], 'progress': record.get('progress'),
                  'updated_at': now(), 'stage': record['stage'], 'eta_seconds': record.get('eta_seconds'),
                  'operation_id': record.get('operation_id')}
        if record.get('failure'):
            fields.update(reason_code=record['failure']['reason_code'], safe_detail=record['failure']['message'])
        else:
            fields.update(reason_code=None, safe_detail=None)
        with self.store.lock:
            previous = self.store.data['jobs']
            if create or not any(row.get('id') == record['job_id'] for row in previous):
                jobs = [*previous, {'id': record['job_id'], 'kind': 'voice-import', 'import_id': record['id'],
                                    'created_at': now(), **fields}]
            else:
                jobs = [{**row, **fields} if row['id'] == record['job_id'] else row for row in previous]
            try:
                self.store.data['jobs'] = jobs
                self.store.save()
            except Exception:
                self.store.data['jobs'] = previous
                raise

    def progress(self, identifier, stage, progress=None, *, message=None, eta=None, completed=None, total=None):
        with self.lock:
            instant = time.monotonic()
            counted = (type(completed) is int and type(total) is int and 0 <= completed <= total and total > 0)
            key = (str(stage)[:100], (message or str(stage))[:200], total if counted else None)
            sample = (completed if counted else None, progress)
            prior = self._progress_states.get(identifier)
            first_time, first_count = instant, completed
            if prior and prior['key'] == key:
                if sample == prior['sample']:
                    return
                if instant-prior['written'] < .75 and not (counted and completed == total or progress == 100):
                    return
                first_time, first_count = prior['start'], prior['first_count']
            if counted:
                progress = 100 * completed / total
                if completed == total:
                    eta = 0
                elif completed > first_count and instant-first_time >= 1:
                    eta = (total-completed)*(instant-first_time)/(completed-first_count)
            record = self.record(identifier)
            if record['status'] not in ACTIVE:
                return
            measurable = type(progress) in (int, float) and math.isfinite(progress)
            record.update(stage=key[0], progress=max(0, min(100, float(progress))) if measurable else None,
                          progress_completed=completed if counted else None, progress_total=total if counted else None,
                          message=key[1], eta_seconds=eta if type(eta) in (float, int) and math.isfinite(eta) and eta >= 0 else None)
            self.save(record)
            self._job(record)
            self._progress_states[identifier] = {'key': key, 'sample': sample, 'start': first_time,
                                                  'first_count': first_count, 'written': instant}
            observer = get_observer(self.store)
            observer.update(record['operation_id'], stage=record['stage'], progress=record['progress'],
                            progress_basis='items' if measurable else 'unknown', eta_seconds=record['eta_seconds'])
            signature = (record['stage'], int(record['progress']//10) if measurable else None, record['message'])
            if self._log_states.get(identifier) != signature:
                self._log_states[identifier] = signature
                self.log(identifier, 'stage_progress', record['stage'], record['message'],
                         details={'progress': record['progress'], 'eta_seconds': record['eta_seconds']})

    def python(self):
        from .voice_import_runtime import runtime_python
        return runtime_python(self.store)

    def youtube_python(self):
        from .voice_import_runtime import downloader_python
        return downloader_python(self.store)

    def inspect(self, url, cancel):
        source = inspect_youtube(self.youtube_python(), url, cancel=cancel)
        if cancel.is_set():
            raise ImportCancelled()
        return self._save_inspection(source)

    def _save_inspection(self, source):
        with self.lock:
            previous = self._source_replay(video_id=source['video_id'])
            if previous is None:
                self._source_quota()
            source.update(id=previous['id'] if previous else new_id(), created_at=previous['created_at'] if previous else now())
            atomic_json(self.root / 'sources' / source['id'] / 'source.json', source)
            return source

    def clear_source_auditions(self, identifier):
        for key in list(self.source_audition_cache):
            if key[0] == identifier:
                self.source_audition_cache.pop(key)

    def _reuse_source_master(self, record, key, event):
        destination = self.folder(record['id']) / 'master.wav'
        for summary in self.summaries():
            identifier = summary['id']
            if (identifier == record['id'] or summary.get('source_id') != record['source_id']
                    or summary.get('status') in ACTIVE or summary.get('start') != record['start']
                    or summary.get('end') != record['end']):
                continue
            with self.lock:
                try:
                    previous = self.record(identifier)
                except HTTPException as error:
                    if error.status_code == 404:
                        continue
                    raise
                if previous.get('_acquisition_key') != key or previous['status'] in ACTIVE:
                    continue
                self.master_readers[identifier] = self.master_readers.get(identifier, 0) + 1
            staging = destination.with_suffix('.reuse.wav')
            try:
                if not reusable_master(previous, self.folder(identifier), event):
                    continue
                checksum = hashlib.sha256()
                with Path(previous['master_path']).open('rb') as source, staging.open('wb') as output:
                    for chunk in iter(lambda: source.read(1024**2), b''):
                        if event.is_set():
                            raise ImportCancelled()
                        checksum.update(chunk)
                        output.write(chunk)
                if checksum.hexdigest() != previous['sha256']:
                    continue
                staging.replace(destination)
                metadata = {key: previous[key] for key in ('duration', 'sample_rate', 'channels', 'codec', 'sha256',
                            'audio_tracks', 'track_timing_version', 'source_offset') if key in previous}
                metadata.update(master_path=str(destination.resolve()), acquisition={**previous.get('acquisition', {}),
                                                                                     'reused_import_id': identifier})
                return metadata
            except OSError:
                continue
            finally:
                staging.unlink(missing_ok=True)
                with self.lock:
                    self.master_readers[identifier] -= 1
                    if not self.master_readers[identifier]:
                        self.master_readers.pop(identifier)
        return None

    def _selected_source(self, identifier, track, channel, format_id, event, snapshot=None):
        stored = self.source(identifier)
        if stored['kind'] == 'youtube':
            # A second browser tab may have refreshed the language track order.
            selected = {**stored, **(snapshot or {})}
        else:
            selected = refresh_local_track(stored, track, event)
            if selected is not stored:
                with self.lock:
                    self.source(identifier)
                    atomic_json(self.root/'sources'/identifier/'source.json', selected)
        return select_source_audio(selected, track, channel, format_id)

    def _admission_source(self, payload):
        source = self.source(payload.source_id)
        if source['kind'] == 'upload' and not inspected_channels(source) and payload.audio_format is None:
            # Older uploads can lack every track entry. Preserve the user's
            # selection until the worker refreshes the original file headers.
            return {**source, 'audio_track':payload.audio_track or 0, 'audio_channel':payload.audio_channel}
        return select_source_audio(source, payload.audio_track, payload.audio_channel, payload.audio_format,
                                   payload.audio_track_key)

    async def upload(self, upload):
        try:
            return await owned_thread(self._store_upload, upload.file, upload.filename)
        finally:
            await upload.close()

    def _store_upload(self, stream, filename):
        # The multipart parser has already spooled this input. Hash it there
        # before reserving disk or evicting anything for a byte-identical retry.
        stream.seek(0)
        digest, total = hashlib.sha256(), 0
        while packet := stream.read(1024 * 1024):
            total += len(packet)
            if total > MAX_UPLOAD:
                raise HTTPException(413, 'Import one source file up to 256 MB.')
            digest.update(packet)
        if not total:
            raise ValueError('The uploaded source is empty.')
        checksum = digest.hexdigest()
        with self.lock:
            previous = self._source_replay(sha256=checksum)
            if previous is None:
                self._source_quota(total)
            elif inspected_channels(previous):
                return previous
        if previous is not None:
            try:
                metadata = inspect_media(previous['_path'])
            except FileNotFoundError:
                metadata = None
            with self.lock:
                existing = self._source_replay(sha256=checksum)
                if metadata is not None and existing is not None:
                    existing.update(metadata)
                    atomic_json(self.root / 'sources' / existing['id'] / 'source.json', existing)
                    return existing
        if shutil.disk_usage(self.store.root).free < total + 64 * 1024 * 1024:
            raise HTTPException(507, 'There is not enough free space for this source. Your earlier recordings are kept.')
        identifier = new_id()
        folder = self.root / 'sources' / identifier
        folder.mkdir(parents=True)
        path = folder / 'source.bin'
        pending = folder / 'source.pending'
        try:
            stream.seek(0)
            with pending.open('xb') as output:
                shutil.copyfileobj(stream, output, length=1024 * 1024)
            metadata = inspect_media(pending)
            with self.lock:
                previous = self._source_replay(sha256=checksum)
                if previous is not None:
                    return previous
                self._source_quota(total)
                source = {'id': identifier, 'kind': 'upload', 'title': Path(filename or 'Local recording').name[:250],
                          '_path': str(path.resolve()), 'bytes': total, 'sha256': checksum, 'created_at': now(), **metadata}
                pending.replace(path)
                atomic_json(folder / 'source.json', source)
                return source
        except OSError as error:
            path.unlink(missing_ok=True)
            if error.errno == errno.ENOSPC or getattr(error, 'winerror', None) == 112:
                raise HTTPException(507, 'There is not enough free space to save this recording. Free some space and retry the upload.') from error
            raise
        except BaseException:
            path.unlink(missing_ok=True)
            raise
        finally:
            pending.unlink(missing_ok=True)
            try:
                folder.rmdir()
            except OSError:
                pass

    def start(self, payload):
        if self.closed:
            raise HTTPException(503, 'Mymio is stopping; retry this import after restarting.')
        signature = payload.signature()
        with self.lock:
            rows = self.listing()
            if payload.request_id:
                replay = next((row for row in rows if row.get('request_id') == payload.request_id), None)
                if replay:
                    if replay.get('_signature') != signature:
                        raise HTTPException(409, 'This request ID was already used for a different source or options.')
                    return replay
            source = self._admission_source(payload)
            check_range(source, payload.start, payload.end)
            working_set = self.working_set(source, payload.end-payload.start)
            if shutil.disk_usage(self.store.root).free < working_set:
                raise HTTPException(507, f'This range needs about {math.ceil(working_set/1024/1024)} MB of free working space for its audio and analysis files. Choose a shorter range or remove an unused import; earlier voices are kept.')
            self._ready(payload.options.model_dump())
            if len([row for row in rows if row['status'] in ACTIVE]) >= 4:
                raise HTTPException(429, 'Four imports are already waiting. Finish or cancel one before starting another.')
            if len(rows) >= MAX_IMPORTS:
                raise HTTPException(409, 'Keep up to 40 imports. Export and remove an unused import before starting another.')
            identifier = new_id()
            record = {'id': identifier, 'job_id': new_id(), 'source_id': source['id'], 'source': public(source),
                      'request_id': payload.request_id, '_signature': signature, 'start': payload.start, 'end': payload.end,
                      'source_offset': payload.start, 'options': payload.options.model_dump(), 'status': 'queued',
                      'estimated_working_bytes': working_set,
                      'stage': 'Waiting', 'progress': None, 'eta_seconds': None, 'message': 'Waiting for local analysis.',
                      'created_at': now(), 'revision': 0, 'personas': [], 'passages': [], 'gaps': [], 'candidates': [],
                      'events': [], 'overlaps': [], 'waveform': [],
                      'warnings': ['This longer clip may take considerably longer to analyse on your computer.'] if payload.end-payload.start > 90 else [],
                      '_directory': str(self.folder(identifier).resolve())}
            record['operation_id'] = get_observer(self.store).start('import', 'Create voices from media', status='queued', stage='Waiting')
            try:
                self.save(record)
                self._job(record, create=True)
            except Exception as error:
                get_observer(self.store).finish(record['operation_id'], 'failed', details={'reason_code': 'import_not_saved'})
                path = self.folder(identifier) / 'import.json'
                path.unlink(missing_ok=True)
                try:
                    self.folder(identifier).rmdir()
                except OSError:
                    pass
                raise HTTPException(503, 'The import job could not be saved. Your source and earlier voices are kept; retry when storage is available.') from error
            self._launch(record['id'])
            return record

    def prepare(self, payload):
        """Register a single durable, consent-aware source-to-reference workflow."""
        from .voice_import_runtime import status
        if self.closed:
            raise HTTPException(503, 'Mymio is stopping; retry after restarting.')
        signature = payload.signature()
        # A retry of an accepted HTTP request must return that same job even
        # while its explicitly authorised installation is currently active.
        with self.lock:
            replay = next((row for row in self.listing() if payload.request_id and row.get('request_id') == payload.request_id), None)
            if replay:
                if replay.get('_signature') != signature:
                    raise HTTPException(409, 'This request ID was already used with different preparation options.')
                return replay
        options = payload.options.model_dump()
        if options['speaker_backend'] != 'sherpa':
            raise HTTPException(409, 'Choose the available local speaker model; pyannote is not installed.')
        snapshot = status(self.store, verify_hash=False)
        if snapshot.get('installing'):
            raise HTTPException(409, 'Another import tool installation is running. Wait for it to finish.')
        if not payload.install_missing:
            self._ready(options)
        with self.lock:
            rows = self.listing()
            replay = next((row for row in rows if payload.request_id and row.get('request_id') == payload.request_id), None)
            if replay:
                if replay.get('_signature') != signature:
                    raise HTTPException(409, 'This request ID was already used with different preparation options.')
                return replay
            if len([row for row in rows if row['status'] in ACTIVE]) >= 4:
                raise HTTPException(429, 'Four imports are waiting. Finish or cancel one before starting another.')
            if len(rows) >= MAX_IMPORTS:
                raise HTTPException(409, 'Export and remove an unused import before starting another; saved voices are kept.')
            source = self._admission_source(payload) if payload.source_id else None
            start = payload.start if payload.start is not None else (source or {}).get('audio_start', 0.)
            end = payload.end if payload.end is not None else (min(start+90, source.get('audio_end') or source['duration']) if source else start+90)
            if source:
                check_range(source, start, end)
            working = self.working_set(source or {'kind': 'youtube'}, end-start)
            if shutil.disk_usage(self.store.root).free < working:
                raise HTTPException(507, f'This import needs about {math.ceil(working/1024/1024)} MB of free working space. Choose a shorter range or remove an unused import workspace.')
            identifier = new_id()
            source = source or {'id': 'pending-'+identifier, 'kind': 'youtube', 'title': 'Inspecting YouTube video', 'duration': 0, 'url': payload.url}
            record = {'id': identifier, 'job_id': new_id(), 'source_id': source['id'], 'source': public(source),
                'request_id': payload.request_id, '_signature': signature, '_prepare': payload.model_dump(),
                'start': start, 'end': end, 'source_offset': start, 'options': options, 'status': 'queued',
                'estimated_working_bytes': working, 'stage': 'Waiting', 'progress': None, 'eta_seconds': None,
                'message': 'Waiting to inspect the source and find voice samples.', 'created_at': now(), 'revision': 0,
                'personas': [], 'passages': [], 'gaps': [], 'candidates': [], 'events': [], 'overlaps': [], 'waveform': [],
                'warnings': [], '_directory': str(self.folder(identifier).resolve()),
                'logs_url': f'/api/voice-import/imports/{identifier}/logs',
                'diagnostics_url': f'/api/voice-import/imports/{identifier}/diagnostics'}
            record['operation_id'] = get_observer(self.store).start('import', 'Prepare voices from media', status='queued', stage='Waiting')
            try:
                self.save(record)
                self._job(record, create=True)
            except Exception as error:
                (self.folder(identifier) / 'import.json').unlink(missing_ok=True)
                try:
                    self.folder(identifier).rmdir()
                except OSError:
                    pass
                get_observer(self.store).finish(record['operation_id'], 'failed', details={'reason_code': 'import_not_saved'})
                raise HTTPException(503, 'The import job could not be saved. Your source and earlier voices are kept; retry when storage is available.') from error
            self._launch(identifier, action='prepare')
            self.log(identifier, 'preparation_queued', 'Waiting', record['message'],
                details={'install_missing_authorized': payload.install_missing,
                         'automatic_creation_authorized': payload.create_automatically})
            return record

    async def _prepare_tools(self, record, event, *, packages_only=False):
        from .voice_import_runtime import status, prepare_for_import
        from .voice_import_models import required_models
        if event.is_set():
            raise ImportCancelled()
        settings = record['_prepare']
        snapshot = await owned_thread(status, self.store, verify_hash=not packages_only)
        needed = set() if packages_only else set(required_models(record['options']))
        present = {row['id'] for row in snapshot.get('models', []) if row.get('ready')}
        if not snapshot.get('packages_ready') or needed-present:
            if not settings.get('install_missing'):
                self._ready(record['options'], snapshot=snapshot)
                return
            if self.application is None:
                raise ValueError('The local application must be running to install import tools.')
            def installing(stage, percentage=None, *_counts):
                self.progress(record['id'], stage, percentage, message='Preparing local tools to inspect this video.' if packages_only
                              else 'Preparing the selected local speech analysis models.')
            await prepare_for_import(self.application, sorted(needed), event, installing,
                                     import_id=record['id'], import_limit=record['options'].get('cpu_threads'))
        if not packages_only:
            self._ready(record['options'])

    async def _prepare_source(self, record, event):
        settings = record['_prepare']
        if settings.get('url'):
            async with self.tool_slots:
                await self._prepare_tools(record, event, packages_only=True)
            self.progress(record['id'], 'Inspecting YouTube video', message='Checking video duration and availability before downloading audio.')
            async with self.media_slots:
                source = await owned_thread(inspect_youtube, self.youtube_python(), settings['url'], cancel=event)
            if event.is_set():
                raise ImportCancelled()
            with self.lock:
                source = self._save_inspection(source)
                # Claim the source even when multiple tracks need a user
                # choice. Its metadata is required for the recovery UI.
                record.update(source_id=source['id'], source=public(source))
                self.save(record)
            source = select_source_audio(source, settings.get('audio_track'),
                                         settings.get('audio_channel'), settings.get('audio_format'), settings.get('audio_track_key'))
        else:
            source = await owned_thread(self._selected_source, settings['source_id'], settings.get('audio_track'),
                                        settings.get('audio_channel'), settings.get('audio_format'), event, record.get('source'))
        first = settings.get('start') if settings.get('start') is not None else source.get('audio_start', 0.)
        last = settings.get('end') if settings.get('end') is not None else min(first+90, source.get('audio_end') or source['duration'])
        check_range(source, first, last)
        working = self.working_set(source, last-first)
        if shutil.disk_usage(self.store.root).free < working:
            raise HTTPException(507, 'There is not enough free working space for the inspected source. Choose a shorter range or remove an unused import workspace.')
        warnings = ['This longer clip may take considerably longer to analyse on your computer.'] if last-first > 90 else []
        if (source['kind'] == 'upload' and (source.get('audio_start', 0) > .05
                or (source.get('audio_end') or source['duration']) < source['duration']-.05)):
            warnings.append(f"This audio track runs from {source.get('audio_start', 0):.2f}s to {source['audio_end']:.2f}s on the video's timeline.")
        record.update(source_id=source['id'], source=public(source), start=first, end=last, source_offset=first,
                      estimated_working_bytes=working,
                      warnings=warnings)
        self.save(record)
        self.log(record['id'], 'source_inspected', 'Source checked', 'The source is available and its bounded processing range is selected.',
                 details={'duration': source['duration'], 'start': first, 'end': last, 'kind': source['kind']})
        async with self.tool_slots:
            await self._prepare_tools(record, event)
        return record

    def _ready(self, options, *, enhancement=False, snapshot=None):
        from .voice_import_runtime import status
        from .voice_import_models import required_models
        if snapshot is None:
            # Synchronous admission only checks presence. Worker and catalog
            # integrity checks run off the event loop and revalidate contents.
            snapshot = status(self.store, verify_hash=False)
        if snapshot.get('installing'):
            raise HTTPException(409, 'Local import tools are being installed. Wait for that installation before starting analysis.')
        if not snapshot.get('packages_ready'):
            raise HTTPException(409, 'Install the local CPU import tools from this page before analysing audio.')
        if options.get('speaker_backend', 'sherpa') != 'sherpa':
            raise HTTPException(409, 'The optional pyannote adapter is not installed. Choose the available local speaker model.')
        wanted = set(required_models(options)) | ({'dpdfnet'} if enhancement else set())
        present = {row['id'] for row in snapshot.get('models', []) if row.get('ready')}
        if wanted - present:
            raise HTTPException(409, {'message': 'Download the selected local analysis models before starting this stage.',
                                      'missing_models': sorted(wanted-present)})

    def _launch(self, identifier, action='analyse', **extra):
        event = threading.Event()
        self.cancellations[identifier] = event
        task = asyncio.create_task(self._run(identifier, event, action, extra))
        self.tasks[identifier] = task
        task.add_done_callback(lambda completed: self.tasks.pop(identifier, None) if self.tasks.get(identifier) is completed else None)

    async def _wait_idle(self, event):
        while self.application is not None:
            gate = getattr(self.application.state, 'engine_access', None)
            training = any(row.get('kind') == 'training' and row.get('status') in ('queued', 'running') for row in self.store.data['jobs'])
            if not training and not (gate and gate.locked()):
                return
            if event.is_set():
                raise ImportCancelled()
            await asyncio.sleep(.2)

    async def _with_analysis_slot(self, record, event, *, action='analyse', **extra):
        from .vulkan_backend import available_host_bytes
        self.progress(record['id'], 'Waiting for local analysis',
                      message='Waiting for the local analysis worker and any active speech generation.')
        async with self.slots:
            while True:
                if event.is_set():
                    raise ImportCancelled()
                await self._wait_idle(event)
                # The small ASR model and a longer balanced run need room
                # for their inference buffers and the decoded speech.
                larger = (action in ('enhance', 'recover_cleanup') or record['options'].get('asr_model') == 'small'
                          or record['options'].get('quality_mode') == 'balanced' and record['duration'] > 90)
                minimum_mib = 1536 if larger else 1024
                deadline = time.monotonic() + 30
                while (available := available_host_bytes()) is not None and available < minimum_mib * 1024**2:
                    if event.is_set():
                        raise ImportCancelled()
                    if time.monotonic() >= deadline:
                        raise MediaToolError('import_memory_low', f'Local analysis needs about {minimum_mib} MiB of available memory to start. Close unused apps or choose a lighter transcription model. Then retry to reuse your saved audio.')
                    self.progress(record['id'], 'Waiting for memory', message='The audio is saved. Waiting for enough available memory to start local analysis.')
                    await asyncio.sleep(1)
                gate = getattr(self.application.state, 'engine_access', None) if self.application is not None else None
                if gate is None or not gate.locked():
                    return await owned_thread(self._analyse, record, event, action=action, **extra)

    def _analyse(self, record, event, *, action='analyse', **extra):
        from .audio_hardware import threads_for
        folder = self.folder(record['id'])
        request = {'action': action, 'store_root': str(self.store.root), 'source_path': record['master_path'],
                   'source_duration': (record.get('source') or {}).get('audio_end') or (record.get('source') or {}).get('duration'),
                   'work_dir': str(folder / 'work'), 'source_offset': record['source_offset'], 'options': record['options'], **extra}
        options = request['options']
        request['options'] = {**options, 'cpu_threads': threads_for(self.store, import_limit=options.get('cpu_threads', 2))}
        request_path, result_path = folder / 'worker-request.json', folder / 'worker-result.json'
        result_path.unlink(missing_ok=True)
        gate = getattr(self.application.state, 'engine_access', None) if self.application else None
        def progressed(value):
            self.progress(record['id'], value.get('stage') or 'Analysing audio', value.get('progress'),
                          message=value.get('message'), eta=value.get('eta_seconds'),
                          completed=value.get('completed'), total=value.get('total'))
        from .voice_import_source import cooperative_media_pause
        with cooperative_media_pause(folder, gate.locked if gate is not None else None) as (pause, pause_status):
            if pause:
                request['pause_file'] = pause
            atomic_json(request_path, request)
            run_process([str(self.python()), '-X', 'utf8', '-m', 'mymio_heart.voice_import_worker',
                         '--request', str(request_path), '--output', str(result_path)], timeout=900, cancel=event,
                        progress=progressed, cwd=Path(__file__).resolve().parents[2],
                        **({'pause_status': pause_status} if pause_status else {}))
        if not result_path.is_file() or result_path.stat().st_size > 8 * 1024 * 1024:
            raise ValueError('The local analyser did not produce a bounded result. Retry or choose a shorter range.')
        return json.loads(result_path.read_text('utf-8'))

    def _result(self, record, result):
        duration = record['duration']
        channel_info = result.get('channel_analysis') or {}
        selected_channel = channel_info.get('channel') if channel_info.get('method') == 'single-channel' else None
        rows = result.get('candidates', [])
        if not isinstance(rows, list) or len(rows) > MAX_CANDIDATES:
            raise ValueError('The analyser returned too many candidates.')
        raw_fragments = result.get('unreferenced_fragments', [])
        if not isinstance(raw_fragments, list) or len(raw_fragments) > 2048:
            raise MediaToolError('invalid_analysis_result', 'The analyser returned too many unreferenced speech fragments. Retry or choose a shorter range.')
        fragments = []
        def fragment(row, sample_id):
            first, last = row.get('start'), row.get('end')
            if not all(type(value) in (int, float) and math.isfinite(value) for value in (first, last)) or first < 0 or last > duration+.02 or last <= first:
                raise MediaToolError('invalid_analysis_fragment', f'The analyser returned invalid timing for speech fragment {sample_id}. Its raw result is kept in the local import workspace.')
            item = {key: value for key, value in row.items() if key != 'path' and not key.endswith('_path') and key not in ('audio_url', 'enhanced_url')}
            item.update(id=sample_id, start=first, end=last, duration=last-first,
                        source_start=record['source_offset']+first, source_end=record['source_offset']+last,
                        transcript=row.get('transcript', row.get('text', '')), persona_id=row.get('persona_id', row.get('speaker_id')),
                        reason=row.get('reason') or 'This speech fragment is too short for an individual reference; it remains in the source and parent recording.',
                        reason_code=row.get('reason_code') or 'below_minimum_reference_duration',
                        cloning_reference_eligible=False, selected=False, reviewed=False)
            fragments.append(item)
        for index, row in enumerate(raw_fragments):
            if not isinstance(row, dict):
                raise MediaToolError('invalid_analysis_fragment', 'The analyser returned an invalid speech-fragment record. Its raw result is kept in the local import workspace.')
            fragment(row, safe_id(row.get('id') or f'unreferenced-{index+1:04d}'))
        candidates, personas, identifiers = [], [], set()
        for index, row in enumerate(rows):
            if not isinstance(row, dict):
                raise MediaToolError('invalid_analysis_candidate', f'The analyser returned an invalid sample record at position {index+1}. Its raw result is kept in the local import workspace.')
            identifier = row.get('id') or f'clip-{index+1:04d}'
            safe_id(identifier)
            if identifier in identifiers:
                raise ValueError('The analyser returned a duplicate sample identifier.')
            identifiers.add(identifier)
            start, end = row.get('start'), row.get('end')
            valid_numbers = all(type(value) in (float, int) and math.isfinite(value) for value in (start, end))
            if not valid_numbers or start < 0 or end > duration + .02 or not 0 < end-start <= 30:
                length = f'{end-start:.6f}s' if valid_numbers else 'non-finite'
                raise MediaToolError('invalid_analysis_candidate',
                    f'The analyser returned invalid timing for sample {identifier} (duration {length}). Samples must stay inside the source and be no longer than 30 seconds. Its raw result is kept in the local import workspace.',
                    f'Sample {identifier} at candidate index {index}; start={start!r}; end={end!r}; source_duration={duration!r}.')
            if end-start < .3:
                fragment(row, identifier)
                continue
            status = row.get('classification', row.get('status', 'needs_review'))
            status = {'clean': 'suggested_clean', 'uncertain': 'needs_review', 'mixed-speaker': 'mixed', 'mixed_speakers': 'mixed'}.get(status, status)
            if status not in ('suggested_clean', 'needs_review', 'contaminated', 'mixed', 'enhanced'):
                status = 'needs_review'
            if any(_intersects((start, end), interval) for interval in result.get('overlaps', [])):
                status = 'mixed'
            persona_id = row.get('persona_id', row.get('speaker_id'))
            if persona_id:
                safe_id(persona_id)
            if status == 'mixed':
                persona_id = None
            if persona_id and not any(persona['id'] == persona_id for persona in personas):
                personas.append({'id': persona_id, 'name': f'Persona {len(personas)+1}'})
            path = self.folder(record['id']) / 'clips' / f'{identifier}.wav'
            actual_start, actual_end = cut_wav(record['master_path'], path, start, end, channel=selected_channel)
            purity = deepcopy(row.get('speaker_purity'))
            if isinstance(purity, dict):
                purity.pop('verified_file_sha256', None)
                purity['analysis_excerpt_sha256'] = hashlib.sha256(path.read_bytes()).hexdigest()
            candidates.append({**row, 'id': identifier, 'start': actual_start, 'end': actual_end,
                **({'speaker_purity': purity} if purity is not None else {}),
                'source_start': record['source_offset'] + actual_start, 'source_end': record['source_offset'] + actual_end,
                'duration': actual_end-actual_start, 'persona_id': persona_id, 'transcript': row.get('transcript', row.get('text', '')),
                'classification': status, '_original_classification': status,
                'selected': bool(row.get('recommended')) and status == 'suggested_clean',
                'reviewed': False, 'variant': 'original', 'voice_effects': bool(row.get('voice_effects')),
                'emotion': 'neutral', 'speech_type': 'normal', 'path': str(path.resolve()),
                'channel_analysis': dict(channel_info),
                'audio_url': f'/api/voice-import/imports/{record["id"]}/audio?kind=candidate&id={identifier}'})
        assets = {}
        for collection, kind, maximum in [('passages', 'passage', 360),
                ('sentences', 'sentence', 30), ('clean_regions', 'clean', 360)]:
            values = []
            raw = result.get(collection, [])
            if not isinstance(raw, list) or len(raw) > 512:
                raise ValueError('The analyser returned too many audio regions.')
            for index, region in enumerate(raw):
                item = dict(region)
                first, last = item.get('start'), item.get('end')
                if not all(type(number) in (int, float) and math.isfinite(number) for number in (first, last)) or first < 0 or last > duration+.02 or last <= first:
                    raise ValueError('The analyser returned an invalid source region.')
                item['id'] = safe_id(item.get('id') or f'{kind}-{index+1:04d}')
                item.update(persona_id=item.get('speaker_id'), source_start=record['source_offset']+first,
                            source_end=record['source_offset']+last, duration=last-first)
                if last-first >= .3:
                    if last-first > maximum+.000001:
                        raise ValueError('The analyser returned an excessively long audio region.')
                    if kind == 'clean' and first < .001 and abs(last-duration) < .001:
                        item['path'] = record['master_path']
                    else:
                        item.pop('path', None)
                        item['_from_master'] = True
                    item['audio_url'] = f'/api/voice-import/imports/{record["id"]}/audio?kind={kind}&id={item["id"]}'
                values.append(item)
            assets[collection] = values
        return {**record, **{key: result.get(key, []) for key in
                ('passages', 'gaps', 'events', 'overlaps', 'waveform', 'warnings', 'speech_intervals', 'sentences', 'clean_regions')},
                **assets, 'speaker_turns': result.get('speaker_turns', []), 'source_quality': result.get('quality', {}),
                **({'delivery_scenes': result['delivery_scenes']} if 'delivery_scenes' in result else {}),
                'channel_analysis': result.get('channel_analysis', {}), 'timings': result.get('timings', {}),
                **({'finalist_transcription': result['finalist_transcription']} if 'finalist_transcription' in result else {}),
                'processing': result.get('processing', {}),
                'whole_source_clean': bool(result.get('whole_source_clean')),
                'warnings': list(dict.fromkeys([*record.get('warnings', []), *result.get('warnings', []),
                    *([f'{len(fragments)} very short speech fragment(s) remain in the original and parent recordings; they are listed in the export and are not individual cloning references.'] if fragments else [])])),
                'capabilities': result.get('capabilities', {}), 'models': result.get('models', {}),
                'extraction_summary': {**result.get('extraction_summary', {}), 'unreferenced_fragment_count': len(fragments)},
                'unreferenced_fragments': fragments, '_analysis_complete': True,
                'personas': personas, 'candidates': candidates}

    async def _run(self, identifier, event, action, extra):
        previous = self.record(identifier)
        enhancement_path = None
        committed = False
        try:
            async with self.preparation_slots:
                if event.is_set():
                    raise ImportCancelled()
                record = self.record(identifier)
                record.update(status='running', stage='Preparing source', progress=None, message='Preparing the selected audio range.')
                self.save(record)
                self._job(record)
                reuse = False
                if action in ('analyse', 'prepare') and record.get('master_path'):
                    reuse = await owned_thread(reusable_master, record, self.folder(identifier), event)
                if action == 'prepare':
                    if reuse:
                        async with self.tool_slots:
                            await self._prepare_tools(record, event)
                    else:
                        record = await self._prepare_source(record, event)
                if action == 'recover_cleanup':
                    from .voice_import_cleanup import prepare_input, apply_result
                    original = await owned_thread(prepare_input, self, record, event)
                    self.save(record)
                    destination = self.folder(identifier) / 'master.wav'
                    enhancement_path = destination
                    result = await self._with_analysis_slot(record, event, action=action, source_path=str(original),
                        output_path=str(destination), attenuation_limit_db=12)
                    await owned_thread(apply_result, record, result, destination)
                    record = await owned_thread(self._result, record, result)
                elif action in ('analyse', 'prepare'):
                    if not reuse:
                        self.progress(identifier, 'Acquiring selected audio', message='Downloading or decoding only the selected range.')
                        choice = record.get('source') or {}
                        source = await owned_thread(self._selected_source, record['source_id'], choice.get('audio_track'),
                                                    choice.get('audio_channel'), None, event, choice)
                        record['source'] = public(source)
                        key = [source['kind'], source.get('sha256') or source.get('video_id'), source.get('audio_track', 0),
                               source.get('_format_id'), source.get('_track_identity'), source.get('audio_channel'),
                               record['start'], record['end']]
                        metadata = None
                        if key[1]:
                            metadata = await owned_thread(self._reuse_source_master, record, key, event)
                        if metadata is None:
                            if shutil.disk_usage(self.store.root).free < self.working_set(source, record['end']-record['start']):
                                raise HTTPException(507, 'There is not enough working space to acquire this range. Remove an unused import or choose a shorter range.')
                            async with self.media_slots:
                                if event.is_set():
                                    raise ImportCancelled()
                                python = self.youtube_python() if source['kind'] == 'youtube' else None
                                metadata = await owned_thread(acquire_master, python, source,
                                                              self.folder(identifier), record['start'], record['end'], cancel=event,
                                                              progress=lambda value: self.progress(identifier, value.get('stage', 'Acquiring audio'),
                                                                  message=value.get('message') or 'Acquiring and checking the original audio stream.'))
                        else:
                            self.progress(identifier, 'Reusing verified source audio',
                                          message='The saved audio for this exact selection matched its checksum.')
                        record.update(metadata)
                        if key[1]:
                            record['_acquisition_key'] = key
                        if (metadata.get('acquisition') or {}).get('audio_range'):
                            record['start'], record['end'] = metadata['acquisition']['audio_range']
                            record['warnings'] = [*record.get('warnings', []),
                                f"The chosen range includes time outside this audio track. The saved audio covers {record['start']:.2f}s to {record['end']:.2f}s on the source timeline."]
                        self.save(record)
                        reused = bool((metadata.get('acquisition') or {}).get('reused_import_id'))
                        self.log(identifier, 'source_acquired', 'Source acquired',
                                 'The matching source audio was verified and reused.' if reused else 'The source and decoded master are saved.',
                                 details={'duration': record.get('duration'), **record.get('acquisition', {})})
                    result = await self._with_analysis_slot(record, event)
                    record = await owned_thread(self._result, record, result)
                else:
                    candidate = next(row for row in record['candidates'] if row['id'] == extra['candidate_id'])
                    destination = self.folder(identifier) / 'clips' / f'{candidate["id"]}.enhanced.r{record["revision"]+1}.wav'
                    enhancement_path = destination
                    from .voice_import_pcm import channel_policy
                    result = await self._with_analysis_slot(record, event, action='enhance',
                        source_path=candidate['path'], output_path=str(destination), attenuation_limit_db=extra['strength'],
                        channel_policy=channel_policy(candidate.get('channel_analysis')),
                        language=candidate.get('language_id'), reviewed_text=candidate.get('transcript') if candidate.get('reviewed') else None)
                    if not destination.is_file():
                        raise ValueError('The cleanup model did not produce an audio file.')
                    from .voice_import_quality import reference_classification
                    original_classification = reference_classification({**candidate, 'variant': 'original'})
                    verified_timing = result.get('timestamp_mapping_verified') is not False
                    candidate.update(enhanced_path=str(destination.resolve()), enhanced_url=f'/api/voice-import/imports/{identifier}/audio?kind=enhanced&id={candidate["id"]}',
                                     enhancement={**public(result), 'original_classification': original_classification},
                                     variant='enhanced' if verified_timing else 'original', reviewed=False, louder_reference=False,
                                     _original_classification=original_classification,
                                     reasons=[*candidate.get('reasons', []), 'An enhanced derivative needs A/B listening and transcript review.' if verified_timing
                                              else 'The cleaned copy is available for comparison. Its source timing could not be verified.'])
                    candidate['classification'] = 'enhanced' if verified_timing and original_classification != 'mixed' else original_classification
                processing = result.get('processing') or {}
                if event.is_set():
                    raise ImportCancelled()
                record.update(status='complete', stage='Ready for review', progress=100, eta_seconds=0,
                              revision=record['revision']+1, message='Review the suggested samples before creating voices.' if record['candidates'] else
                              'No usable speech candidates were found. Choose another range or recording.')
                from .voice_import_assessment import assess_import
                self.progress(identifier, 'Checking extracted samples', message='Checking file decoding, transcript timing, language, persona and audio quality.')
                record['assessment'] = await owned_thread(assess_import, self.store, record)
                if action in ('analyse', 'prepare', 'recover_cleanup'):
                    selected = set(record['assessment']['selected_ready_ids'])
                    for candidate in record['candidates']:
                        candidate['selected'] = candidate['id'] in selected
                    record['message'] = record['assessment']['summary']
                    if action == 'recover_cleanup':
                        record['message'] = ('Compare the original and cleaned audio, then check the suggested samples.'
                            if record['candidates'] else 'Cleanup did not recover a usable sample. The original audio is kept. Try another range or recording.')
                if action == 'prepare' and record['_prepare'].get('create_automatically') and record['assessment']['selected_ready_ids'] and not record.get('publication'):
                    from .voice_import_publish import choose_prepared_automatic_takes, publication_history, publish_import
                    self.progress(identifier, 'Creating qualified voices', message='Saving only samples that passed the explicitly accepted automated checks.')
                    names = {person['id']: (record['source'].get('title', 'Imported voice')+' · '+person['name'])[:80] for person in record['personas']}
                    try:
                        async with self.slots:
                            await self._wait_idle(event)
                            selected_ids, held = await owned_thread(choose_prepared_automatic_takes, self.store, record, event)
                        if event.is_set():
                            raise ImportCancelled()
                        if held:
                            record['assessment'] = await owned_thread(assess_import, self.store, record)
                            self.log(identifier, 'prepared_references_need_review', record['stage'],
                                'Final audio checks held some references. Eligible alternative recordings were checked.',
                                details={'held_count': len(held), 'selected_count': len(selected_ids)})
                        if not selected_ids:
                            record['message'] = 'The prepared references need listening review. Open the samples to see what to check.'
                            result = None
                        else:
                            request_id = hashlib.sha256(('automatic:'+identifier+':'+str(record['revision'])+':'+','.join(selected_ids)).encode()).hexdigest()[:32]
                            result = await owned_thread(publish_import, self.store, record, selected_ids, names, {}, request_id,
                                                        automated_acceptance=True, cancelled=event)
                    except HTTPException as error:
                        if event.is_set():
                            raise
                        message = 'Automatic voice creation stopped. Your extracted samples are ready to review and save.'
                        record['message'] = message
                        record['warnings'] = [*record.get('warnings', []), message]
                        self.log(identifier, 'automatic_publication_deferred', record['stage'], message,
                                 level='warning', details={'status_code': error.status_code})
                    else:
                        if result:
                            record['publication'] = publication_history(self.store, record, {'request_id': request_id,
                                'profile_ids': [row['id'] for row in result['profiles']], 'candidate_ids': selected_ids,
                                'created_at': now(), 'verification_source': 'automated_checks'})
                            record.update(stage='Voices created', message=f'{len(result["profiles"])} voice profile(s) created using explicitly accepted automated checks.')
                self.log(identifier, 'analysis_completed', record['stage'], record['message'],
                         details={'candidate_count': len(record['candidates']), 'ready_count': len(record['assessment']['ready_ids']),
                                  **processing,
                                  'requires_review': bool(record['assessment']['review_ids'])})
                self.save(record)
                committed = True
                try:
                    self._job(record)
                except OSError:
                    self.log(identifier, 'job_history_update_deferred', record['stage'],
                             'The completed import is saved. Its Jobs entry will be reconciled on restart.', level='warning')
                observer = get_observer(self.store)
                observer.update(record['operation_id'], stage=record['stage'])
                observer.finish(record['operation_id'], 'complete',
                                details={'candidate_count': len(record['candidates']), 'ready_count': len(record['assessment']['ready_ids'])})
        except BaseException as error:
            cancelled = isinstance(error, (ImportCancelled, asyncio.CancelledError)) or event.is_set()
            record = self.record(identifier)
            failed_stage = record.get('stage', 'Preparing source')
            detail = error.detail if isinstance(error, HTTPException) else str(error)
            if isinstance(detail, dict):
                detail = detail.get('message', 'Local import prerequisites need attention.')
            reason = 'cancelled' if cancelled else error.reason_code if isinstance(error, MediaToolError) else 'source_timeout' if isinstance(error, TimeoutError) else 'import_failed'
            record.update(status='cancelled' if cancelled else 'failed', progress=None, eta_seconds=None,
                          stage='Cancelled' if cancelled else 'Needs attention',
                          message='The owned import process stopped. Your source and earlier recordings are kept.' if cancelled else
                          (str(detail)[:500] if isinstance(error, (ValueError, TimeoutError, HTTPException)) else 'Local analysis could not finish. Check installed import tools and retry.'))
            record['failure'] = {'reason_code': reason, 'stage': failed_stage, 'message': record['message']}
            if isinstance(error, MediaToolError) and error.diagnostic_tail:
                diagnostics = self.folder(identifier) / 'diagnostics'
                diagnostics.mkdir(parents=True, exist_ok=True)
                (diagnostics / 'last-failure.txt').write_text(error.diagnostic_tail, encoding='utf-8')
            self.log(identifier, 'import_cancelled' if cancelled else 'import_failed', failed_stage, record['message'],
                     level='warning' if cancelled else 'error', details={'reason_code': reason})
            # An enhancement failure cannot destroy the existing review draft.
            if action == 'enhance':
                for key in ('candidates', 'personas', 'revision'):
                    record[key] = previous[key]
                record.update(status='complete', stage='Ready for review', progress=100, eta_seconds=0,
                              warnings=[*record.get('warnings', []), record['message']],
                              message='Light cleanup did not finish. Your original samples and review are kept; you can retry cleanup.')
            from .voice_import_assessment import assess_import
            record['assessment'] = await owned_thread(assess_import, self.store, record)
            self.save(record)
            self._job(record, job_status='cancelled' if cancelled else 'failed')
            get_observer(self.store).finish(record['operation_id'], 'cancelled' if cancelled else 'failed',
                message=record['message'], details={'reason_code': reason, 'stage': failed_stage})
            if isinstance(error, asyncio.CancelledError):
                raise
        finally:
            self.cancellations.pop(identifier, None)
            self._progress_states.pop(identifier, None)
            self._log_states.pop(identifier, None)
            diagnostic_attempt = new_id()
            for name in ('worker-request.json', 'worker-result.json'):
                path = self.folder(identifier) / name
                if committed:
                    path.unlink(missing_ok=True)
                elif path.is_file():
                    # Keep exact failed inputs/results through retries. They
                    # stay local and never enter shared/browser log messages.
                    try:
                        diagnostics = self.folder(identifier) / 'diagnostics'
                        diagnostics.mkdir(parents=True, exist_ok=True)
                        path.replace(diagnostics / f'failed-{diagnostic_attempt}-{name}')
                    except OSError:
                        pass  # Preserve the original file if archiving fails.
            (self.folder(identifier) / 'master.pending.wav').unlink(missing_ok=True)
            if enhancement_path is not None and not committed:
                enhancement_path.unlink(missing_ok=True)
            for pattern in ('*.part', '*.part-Frag*', '*.ytdl', '*.temp', '*.pending.wav'):
                for path in self.folder(identifier).glob(pattern):
                    path.unlink(missing_ok=True)

            try:
                await owned_thread(self.prune_analysis_cache)
            except OSError:
                self.log(identifier, 'cache_cleanup_deferred', 'Import cache', 'Some analysis files were in use. Cleanup will retry after the next import.', level='warning')

    async def cancel(self, identifier):
        with self.lock:
            record = self.record(identifier)
            if record['status'] not in ACTIVE:
                return record
            event = self.cancellations.get(identifier)
            if event is None or self.tasks.get(identifier) is None or self.tasks[identifier].done():
                record.update(status='cancelled', stage='Stopped', progress=None, eta_seconds=None,
                              message='This import had no running worker. Your saved source is kept for retry.')
                self.save(record)
                self._job(record)
                get_observer(self.store).finish(record['operation_id'], 'cancelled')
                return record
            event.set()
            record.update(status='cancelling', message='Stopping the owned import process and closing its files.', eta_seconds=None)
            self.save(record)
        return record

    def retry(self, identifier):
        with self.lock:
            record = self.record(identifier)
            previous = deepcopy(record)
            if record['status'] in ACTIVE:
                raise HTTPException(409, 'This import is already running. Wait for it or cancel it.')
            if record['status'] == 'complete':
                raise HTTPException(409, 'This import is already complete. Its review is kept; choose another source/range to start a new analysis.')
            if (record.get('failure') or {}).get('reason_code') == 'source_track_selection_required':
                raise HTTPException(409, 'Choose the intended audio track before trying a new analysis.')
            if sum(row['status'] in ACTIVE for row in self.listing()) >= 4:
                raise HTTPException(429, 'Four imports are already waiting. Finish or cancel one before retrying.')
            cleanup = bool(record.get('source_cleanup'))
            if not record.get('_prepare', {}).get('install_missing'):
                self._ready(record['options'], **({'enhancement': True} if cleanup else {}))
            source = record.get('source') or {}
            if not source.get('kind'):
                source = self.source(record['source_id'])
            working = self.working_set({**source, 'kind': 'upload'} if cleanup else source, record['end']-record['start'])
            master = self.folder(identifier)/'master.wav'
            if not cleanup and record.get('sha256') and master.is_file():
                # SHA and provenance are checked off the event loop by the
                # worker. A verified decoder output needs no network staging.
                working -= master.stat().st_size + (MAX_UPLOAD if source['kind'] == 'youtube' else 0)
            if shutil.disk_usage(self.store.root).free < max(64*1024*1024, working):
                raise HTTPException(507, 'There is not enough free working space to retry this import. Remove an unused source or choose a shorter range; the original audio is kept.')
            record.update(status='queued', stage='Waiting', progress=None, eta_seconds=None, message='Retrying with the saved source and options.')
            record.pop('failure', None)
            record['operation_id'] = get_observer(self.store).start('import', 'Retry media analysis', status='queued', stage='Waiting')
            try:
                self.save(record)
                self._job(record)
            except Exception as error:
                self.save(previous)
                get_observer(self.store).finish(record['operation_id'], 'failed', details={'reason_code': 'retry_not_saved'})
                raise HTTPException(503, 'The retry could not be saved. Your previous import and samples are kept.') from error
            self.log(identifier, 'retry_queued', 'Waiting', 'Retrying the saved source and options without losing completed files.')
            action = 'recover_cleanup' if cleanup else 'prepare' if record.get('_prepare') else 'analyse'
            self._launch(identifier, action=action)
            return record

    def review(self, identifier, payload):
        with self.lock:
            record = self.record(identifier)
            if record['status'] != 'complete':
                raise HTTPException(409, 'Wait for this import to finish before saving its review.')
            if identifier in self.publishing:
                raise HTTPException(409, 'Voice creation is using this saved review. Wait for it to finish before editing.')
            if payload.revision != record['revision']:
                raise HTTPException(409, 'This import changed in another tab. Refresh before saving; your local edits are kept.')
            original = {row['id']: row for row in record['candidates']}
            if len({row.id for row in payload.candidates}) != len(payload.candidates) or set(original) != {row.id for row in payload.candidates}:
                raise HTTPException(422, 'Review must retain every analysed candidate ID exactly once.')
            persona_ids = {row.id for row in payload.personas}
            if len(persona_ids) != len(payload.personas):
                raise HTTPException(422, 'Persona IDs must be unique.')
            candidates, staged = [], []
            try:
                return self._review_rows(record, payload, original, persona_ids, candidates, staged)
            except BaseException:
                for path in staged:
                    path.unlink(missing_ok=True)
                raise

    def _review_rows(self, record, payload, original, persona_ids, candidates, staged):
            from .voice_import_quality import cleanup_timing_uncertain, reference_classification
            identifier = record['id']
            for edit in payload.candidates:
                row = deepcopy(original[edit.id])
                if edit.persona_id is not None and edit.persona_id not in persona_ids:
                    raise HTTPException(422, 'Assign each sample to a listed persona, or leave it unassigned.')
                limit = VOCAL_REFERENCE_MAX_SECONDS if row.get('vocal_reference') else 30
                if edit.end > record['duration']+.001 or not .3 <= edit.end-edit.start <= limit:
                    raise HTTPException(422, f'Each sample must stay inside the source and be 0.3–{limit} seconds long.')
                changed_bounds = abs(edit.start-row['start']) > .0001 or abs(edit.end-row['end']) > .0001
                semantic_change = changed_bounds or any(getattr(edit, field) != row.get(field, 'original' if field == 'variant' else None)
                    for field in ('transcript', 'language_id', 'persona_id', 'variant'))
                if semantic_change:
                    row['_automated_evidence_stale'] = True
                if changed_bounds:
                    allowed_start, allowed_end = row.get('parent_start', row['start']), row.get('parent_end', row['end'])
                    if edit.start < allowed_start-.001 or edit.end > allowed_end+.001:
                        raise HTTPException(422, 'Keep the adjusted sample inside its analysed parent passage.')
                    destination = self.folder(identifier) / 'clips' / f'{row["id"]}.r{record["revision"]+1}.wav'
                    channel_info = row.get('channel_analysis') or record.get('channel_analysis') or {}
                    selected_channel = channel_info.get('channel') if channel_info.get('method') == 'single-channel' else None
                    first, last = cut_wav(record['master_path'], destination, edit.start, edit.end, channel=selected_channel)
                    staged.append(destination)
                    row.update(start=first, end=last, duration=last-first, source_start=record['source_offset']+first, source_end=record['source_offset']+last)
                    if last-first <= 10.05:
                        row.pop('vocal_reference', None)
                    row['path'] = str(destination.resolve())
                    row.pop('enhanced_path', None)
                    row.pop('enhanced_url', None)
                    row.pop('enhancement', None)
                    row['variant'] = 'original'
                    row['classification'] = reference_classification(row)
                row.update({key: value for key, value in edit.model_dump().items() if key not in ('id', 'start', 'end', 'variant', 'louder_reference')})
                if changed_bounds or edit.variant != original[edit.id].get('variant','original'):
                    row['louder_reference'] = False
                elif edit.louder_reference is not None:
                    row['louder_reference'] = edit.louder_reference
                if changed_bounds or edit.variant != original[edit.id].get('variant', 'original') or row.get('louder_reference') != original[edit.id].get('louder_reference'):
                    row.pop('_prepared_reference_issue', None)
                if changed_bounds:
                    row['reviewed'] = False
                    if 'speaker_purity' in row:
                        row['_speaker_evidence_stale'] = True
                    row['recommended'] = False
                    row['language_confidence'] = None
                    row['language_probabilities'] = []
                    row['quality'] = pcm_quality(destination)
                    row['words'] = [word for word in row.get('words', [])
                                    if word.get('start', -1) >= first-.001 and word.get('end', last+1) <= last+.001]
                    retained_language = {span['language_id'] for span in row.get('language_spans', [])
                        if span.get('resolution') == 'speech-supported window' and span.get('confidence', 0) >= .8
                        and span.get('language_id') and span['start'] <= first+.001 and last <= span['end']+.001}
                    if len(retained_language) == 1 and (row.get('language_mixed') or row.get('language_possible_switch')):
                        # The trim is wholly inside one measured window. Its
                        # words and language still require a new manual check.
                        row.update(language_mixed=False, language_possible_switch=False, detected_language=None, requested_language_conflict=False,
                                   language_context_conflict=False)
                    row['language_spans'] = [{**span, 'start': max(first, span['start']), 'end': min(last, span['end'])}
                                             for span in row.get('language_spans', [])
                                             if span.get('start', last) < last and span.get('end', first) > first]
                    row['reasons'] = list(dict.fromkeys([*row.get('reasons', []),
                        'Boundaries changed. Listen again and check the exact transcript and language before marking this sample reviewed.']))
                    if row['classification'] not in ('mixed', 'contaminated'):
                        row['classification'] = 'needs_review'
                    row['_original_classification'] = row['classification']
                if not changed_bounds:
                    if edit.variant == 'enhanced' and not row.get('enhanced_path'):
                        raise HTTPException(422, 'Create the enhanced version before selecting it.')
                    row['variant'] = edit.variant
                    if cleanup_timing_uncertain(row) and semantic_change:
                        raise HTTPException(422, 'The cleaned copy could not keep the source timing. Use the original or try cleanup on a clearer, shorter excerpt.')
                    if edit.variant == 'enhanced' and reference_classification(row) != 'mixed':
                        row['classification'] = 'enhanced'
                    else:
                        row['classification'] = reference_classification(row)
                if any(_intersects((row['start'], row['end']), overlap) for overlap in record.get('overlaps', [])):
                    row.update(classification='mixed', persona_id=None, selected=False)
                if changed_bounds or edit.variant != original[edit.id].get('variant', 'original'):
                    # Checking is part of saving the new reference audio, never
                    # a deferred cost during generation. Transcript-only edits
                    # retain the same valid speaker evidence.
                    from .reference_speaker_check import check_reference_speakers
                    required = bool((record.get('capabilities') or {}).get('speaker_purity') or 'speaker_purity' in row)
                    active_path = row.get('enhanced_path') if row.get('variant') == 'enhanced' else row['path']
                    from .voice_import_pcm import channel_policy
                    policy = channel_policy(row.get('channel_analysis')) if row.get('variant') != 'enhanced' else None
                    purity = check_reference_speakers(self.store, active_path, required=required,
                        **({'channel_policy': policy} if policy else {}))
                    if purity.get('status') != 'unavailable':
                        row['speaker_purity'] = purity
                        row['_speaker_evidence_stale'] = False
                        if purity.get('status') != 'single_speaker':
                            row['recommended'] = False
                            row['selected'] = False
                            row['reviewed'] = False
                candidates.append(row)
            record.update(candidates=candidates, personas=[row.model_dump() for row in payload.personas], revision=record['revision']+1)
            from .voice_import_assessment import assess_import
            record['assessment'] = assess_import(self.store, record)
            self.save(record)
            return record

    def remove(self, identifier):
        with self.lock:
            record = self.record(identifier)
            if self.previewing.get(identifier, 0):
                raise HTTPException(409, 'A private voice preview is still queued or running. Wait for it to finish before removing this import workspace.')
            if self.master_readers.get(identifier):
                raise HTTPException(409, 'Another import is reusing this audio. Try removing this workspace when that stage finishes.')
            if record['status'] in ACTIVE or identifier in self.publishing or self.exporting.get(identifier, 0):
                raise HTTPException(409, 'Stop or finish this import before removing its source workspace.')
            # Verify the final absolute path before any recursive removal.
            folder = contained(self.root / 'imports', self.folder(identifier))
            from .voice_import_cache import trim_analysis_cache
            remaining = [row for row in self.listing() if row['id'] != identifier]
            if any(row['status'] in ACTIVE and (row.get('source_cleanup') or {}).get('parent_import_id') == identifier
                   for row in remaining):
                raise HTTPException(409, 'Wait for the cleanup job or cancel it before removing this import.')
            source_id = record.get('source_id')
            remove_source = source_id and not any(row.get('source_id') == source_id for row in remaining)
            if remove_source and self.source_auditions.get(source_id):
                raise HTTPException(409, 'This source is being prepared for listening. Try removing its workspace after the audition is ready.')
            from .voice_import_completion import preserve_saved_reviews
            with self.store.lock:
                preserve_saved_reviews(self.store, record)
            trim_analysis_cache(self.root, remaining, removed=record)
            shutil.rmtree(folder)
            source_removed = False
            if remove_source:
                source_folder = contained(self.root / 'sources', self.root / 'sources' / safe_id(source_id))
                if source_folder.is_dir():
                    shutil.rmtree(source_folder)
                    source_removed = True
        return {'removed': True, 'id': identifier, 'saved_voices_kept': True, 'source_removed': source_removed}

    def enhance(self, identifier, payload):
        with self.lock:
            record = self.record(identifier)
            if record['status'] != 'complete':
                raise HTTPException(409, 'Finish or stop this import before enhancing a sample.')
            if identifier in self.publishing:
                raise HTTPException(409, 'Voice creation is using this review. Wait before applying cleanup.')
            candidate = next((row for row in record['candidates'] if row['id'] == payload.candidate_id), None)
            if not candidate:
                raise HTTPException(404, 'This sample no longer exists.')
            if candidate['classification'] == 'mixed':
                raise HTTPException(409, 'Light cleanup cannot separate simultaneous speakers. Choose another sample.')
            self._ready(record['options'], enhancement=True)
            if shutil.disk_usage(self.store.root).free < 64*1024*1024 + Path(candidate['path']).stat().st_size * 4:
                raise HTTPException(507, 'Free some space before creating an enhanced copy. The original and saved voices are kept.')
            record.update(status='queued', stage='Waiting for light cleanup', progress=None, eta_seconds=None, message='The original sample is kept for A/B comparison.')
            record['operation_id'] = get_observer(self.store).start('import', 'Light sample cleanup', status='queued', stage=record['stage'])
            self.save(record)
            self._job(record)
            self._launch(identifier, action='enhance', candidate_id=payload.candidate_id, strength=payload.strength)
            return record

    async def close(self):
        self.closed = True
        self.detail_assessments.close()
        for event in self.cancellations.values():
            event.set()
        await asyncio.gather(*list(self.tasks.values()), return_exceptions=True)


def manager(request):
    value = getattr(request.app.state, 'voice_import', None)
    if value is None:
        value = request.app.state.voice_import = VoiceImportManager(request.app.state.store, request.app)
    return value


async def _connected_media_work(request, value, work, *, lightweight=False):
    from .speech_scheduler import while_connected
    async def run():
        async with (value.media_slots if lightweight else value.slots):
            cancel = threading.Event()
            task = asyncio.create_task(owned_thread(work, cancel))
            try:
                return await asyncio.shield(task)
            finally:
                cancel.set()
                await asyncio.gather(task, return_exceptions=True)
    return await while_connected(request, run(), 'The media operation was stopped.')


@router.get('/config')
async def config(request: Request):
    from .voice_import_runtime import status
    runtime = await asyncio.to_thread(status, request.app.state.store)
    return {'limits': {'recommended_seconds': 90, 'max_seconds': 360, 'max_upload_bytes': MAX_UPLOAD,
                       'reference_min_seconds': 3, 'reference_max_seconds': 10,
                       'vocal_reference_max_seconds': VOCAL_REFERENCE_MAX_SECONDS, 'max_source_seconds': 1800},
            'languages': LANGUAGES, 'runtime': runtime, 'defaults': Options().model_dump()}


@router.delete('/cache/unused')
async def clear_unused_analysis(request: Request):
    removed = await owned_thread(manager(request).prune_analysis_cache, clear_unused=True)
    return {'removed_entries': removed}


@router.post('/runtime/install', status_code=202)
async def install(payload: Install, request: Request):
    from .voice_import_runtime import start_install
    return await start_install(request.app, payload.model_ids)


@router.post('/runtime/install/{job_id}/cancel')
async def cancel_install(job_id: str, request: Request):
    from .voice_import_runtime import cancel_install
    return await cancel_install(request.app, job_id)


@router.post('/runtime/downloader', status_code=202)
async def update_downloader(request: Request):
    from .voice_import_runtime import start_install
    return await start_install(request.app, [], downloader=True)


@router.post('/runtime/downloader/restore')
async def restore_downloader(request: Request):
    from .voice_import_runtime import select_bundled_downloader
    return select_bundled_downloader(request.app.state.store)


@router.post('/sources/inspect')
async def inspect(payload: InspectSource, request: Request):
    value = manager(request)
    return public(await _connected_media_work(request, value, lambda cancel: value.inspect(payload.url, cancel),
                                              lightweight=True))


@router.post('/sources/upload', status_code=201)
async def upload(request: Request, file: Annotated[UploadFile, File()]):
    return public(await manager(request).upload(file))


@router.get('/sources')
async def sources(request: Request):
    return {'sources': await owned_thread(manager(request).sources)}


@router.get('/sources/{identifier}/audition')
async def audition_source(identifier: str, request: Request, start: float = 0., end: float | None = None, audio_track: int | None = None,
                          audio_channel: Literal['left', 'right', 'center'] | None = None, audio_format: str | None = None,
                          audio_track_key: str | None = None):
    value = manager(request)
    source = select_source_audio(value.source(identifier), audio_track, audio_channel, audio_format, audio_track_key)
    if end is not None:
        check_range(source, start, end)
    end = min(source['duration'], start + 8., end if end is not None else source['duration'])
    check_range(source, start, end)
    cache_key = (identifier, source.get('sha256'), source.get('_format_id'), tuple(source.get('_track_identity') or ()),
                 source['audio_track'], audio_channel, start, end)
    def render(cancel):
        with value.lock:
            value.source(identifier)
            if cached := value.source_audition_cache.get(cache_key):
                if time.monotonic() - cached[0] < 180:
                    value.source_audition_cache.move_to_end(cache_key)
                    return cached[1]
                del value.source_audition_cache[cache_key]
            value.source_auditions[identifier] = value.source_auditions.get(identifier, 0) + 1
        try:
            with tempfile.TemporaryDirectory(prefix='mymio-track-audition-') as folder:
                result = acquire_master(value.youtube_python() if source['kind'] == 'youtube' else None,
                                        source, folder, start, end, cancel=cancel)
                path = Path(result['master_path'])
                if result['duration'] > end-start+1/result['sample_rate']:
                    path = Path(folder) / 'audition.wav'
                    cut_wav(result['master_path'], path, 0, end-start)
                data = path.read_bytes()
                if cancel.is_set():
                    raise ImportCancelled()
                if len(data) <= 1024**2:
                    with value.lock:
                        value.source_audition_cache[cache_key] = (time.monotonic(), data)
                        value.source_audition_cache.move_to_end(cache_key)
                        while len(value.source_audition_cache) > 8:
                            value.source_audition_cache.popitem(last=False)
                return data
        finally:
            with value.lock:
                value.source_auditions[identifier] -= 1
                if not value.source_auditions[identifier]:
                    value.source_auditions.pop(identifier)
    return Response(await _connected_media_work(request, value, render, lightweight=True), media_type='audio/wav',
                    headers={'Cache-Control': 'no-store'})


@router.post('/sources/{identifier}/inspect-audio')
async def inspect_saved_audio(identifier: str, request: Request, refresh: bool = False):
    value = manager(request)
    source = value.source(identifier)
    if inspected_channels(source) and not (refresh and source.get('kind') == 'youtube'):
        return public(source)
    def inspect_again(cancel):
        if source['kind'] == 'youtube':
            metadata = inspect_youtube(value.youtube_python(), source['url'], cancel=cancel)
        else:
            metadata = inspect_media(source['_path'], cancel=cancel)
        with value.lock:
            if cancel.is_set():
                raise ImportCancelled()
            refreshed = {**value.source(identifier), **metadata}
            atomic_json(value.root / 'sources' / identifier / 'source.json', refreshed)
            value.clear_source_auditions(identifier)
            return public(refreshed)
    return await _connected_media_work(request, value, inspect_again, lightweight=True)


@router.delete('/sources/{identifier}')
async def remove_source(identifier: str, request: Request):
    return await owned_thread(manager(request).remove_source, identifier)


@router.get('/imports')
async def imports(request: Request, view: Literal['full', 'summary'] = 'full', limit: int = MAX_IMPORTS, offset: int = 0):
    if not 1 <= limit <= MAX_IMPORTS or offset < 0:
        raise HTTPException(422, 'Choose a valid import history page.')
    value = manager(request)
    def page():
        rows = value.summaries() if view == 'summary' else value.listing()
        items = rows[offset:offset+limit]
        if view == 'summary':
            return {'imports': items, 'total': len(rows)}
        return {'imports': public(items)}
    # Encode the legacy full view here too; serializing rich evidence is costly.
    from fastapi.responses import JSONResponse
    return await owned_thread(lambda: JSONResponse(page()))


@router.post('/imports', status_code=202)
async def start(payload: StartImport, request: Request):
    return public(manager(request).start(payload))


@router.post('/prepare', status_code=202)
async def prepare(payload: PrepareImport, request: Request):
    return public(manager(request).prepare(payload))


@router.post('/imports/{identifier}/passages/{passage_id}/excerpt', status_code=201)
async def recover_passage(identifier: str, passage_id: str, payload: PassageExcerpt, request: Request):
    from .voice_import_excerpt import recover_excerpt
    value = manager(request)
    result = await _connected_media_work(request, value, lambda cancel: recover_excerpt(value, identifier, passage_id, payload, cancel))
    return public(result)


@router.get('/imports/{identifier}')
async def detail(identifier: str, request: Request):
    value = manager(request)
    from fastapi.responses import JSONResponse
    def project():
        record = value.record(identifier)
        if record['status'] == 'complete':
            record['assessment'] = value.detail_assessments.get(record)
            if record.get('publication') or record['assessment'].get('saved_profile_ids'):
                from .voice_import_publish import publication_history
                record['publication'] = publication_history(value.store, record, assessment=record['assessment'])
        if record['status'] not in ACTIVE:
            record['export_estimate'] = _export_estimate(value.folder(identifier), record)
        return JSONResponse(public(record))
    return await owned_thread(project)


def _export_estimate(folder, record):
    """Count audio entries using the same retained originals and cuts as the ZIP."""
    def size(path):
        if path:
            try:
                return contained(folder, path).stat().st_size
            except (ValueError, OSError):
                pass
        return 0
    master = record.get('master_path')
    master_size = size(master)
    sizes = [master_size, size(record.get('original_path'))]
    bytes_per_second = max(0, master_size-44)/max(.3, record.get('duration') or .3)
    for collection in ('clean_regions', 'passages', 'sentences'):
        for asset in record.get(collection, []):
            if asset.get('_from_master') and master_size:
                sizes.append(round(bytes_per_second*(asset['end']-asset['start']))+44)
            elif asset.get('path') != master:
                sizes.append(size(asset.get('path')))
    for row in record.get('candidates', []):
        n = size(row.get('path'))
        sizes.append(n)
        if _export_selected(row):
            sizes.append(size(row.get('enhanced_path')) if row.get('variant') == 'enhanced' else n)
    return {'wav_files': sum(n > 0 for n in sizes), 'wav_bytes': sum(sizes)}


def _export_selected(row):
    return (row.get('selected') and row.get('reviewed') and row.get('transcript', '').strip()
            and row.get('classification') != 'mixed')


@router.get('/imports/{identifier}/logs')
async def logs(identifier: str, request: Request):
    return {'events': await owned_thread(manager(request).logs, identifier)}


@router.post('/imports/{identifier}/assess')
async def assess(identifier: str, request: Request):
    from .voice_import_assessment import assess_import
    value = manager(request)
    def refresh():
        with value.lock:
            record = value.record(identifier)
            if record['status'] in ACTIVE:
                raise HTTPException(409, 'Wait for the current import stage before checking its saved samples.')
            record['assessment'] = assess_import(value.store, record)
            value.save(record)
            return public(record)
    return await owned_thread(refresh)


@router.post('/imports/{identifier}/cancel', status_code=202)
async def cancel(identifier: str, request: Request):
    return public(await manager(request).cancel(identifier))


@router.delete('/imports/{identifier}')
async def remove(identifier: str, request: Request):
    return await owned_thread(manager(request).remove, identifier)


@router.post('/imports/{identifier}/retry', status_code=202)
async def retry(identifier: str, request: Request):
    return public(manager(request).retry(identifier))


@router.put('/imports/{identifier}/review')
async def review(identifier: str, payload: Review, request: Request):
    return public(await owned_thread(manager(request).review, identifier, payload))


@router.post('/imports/{identifier}/enhance', status_code=202)
async def enhance(identifier: str, payload: Enhance, request: Request):
    return public(manager(request).enhance(identifier, payload))


@router.post('/imports/{identifier}/recover-cleanup', status_code=202)
async def recover_cleanup(identifier: str, payload: SourceCleanup, request: Request):
    from .voice_import_cleanup import queue_cleanup
    return public(queue_cleanup(manager(request), identifier, payload))


@router.post('/imports/{identifier}/publish')
async def publish(identifier: str, payload: Publish, request: Request):
    from .voice_import_publish import publication_history, publish_import
    value = manager(request)
    with value.lock:
        record = value.record(identifier)
        with value.store.lock:
            replay = 'voice_import:' + payload.request_id in value.store.data.get('_request_receipts', {})
        if record['status'] != 'complete' or (record['revision'] != payload.revision and not replay):
            raise HTTPException(409, 'Save or refresh the current review before creating voices.')
        if identifier in value.publishing:
            raise HTTPException(409, 'Voice creation is already using this review. Wait for its confirmation before retrying.')
        value.publishing.add(identifier)
    try:
        result = await owned_thread(publish_import, request.app.state.store, {**record, 'revision': payload.revision}, payload.selected_ids,
                                    payload.profile_names, payload.default_languages, payload.request_id,
                                    automated_acceptance=payload.accept_automated, checkpoint_id=payload.checkpoint_id)
        record['publication'] = publication_history(value.store, record, {'request_id': payload.request_id,
            'profile_ids': [row['id'] for row in result['profiles']], 'candidate_ids': payload.selected_ids,
            'created_at': now(), 'verification_source': 'automated_checks' if payload.accept_automated else 'human_review'})
        value.save(record)
        value.detail_assessments.invalidate(identifier)
        return result
    finally:
        value.publishing.discard(identifier)


@router.post('/imports/{identifier}/style-takes')
async def attach_style(identifier: str, payload: StyleTake, request: Request):
    from .voice_import_publish import attach_style_take
    value = manager(request)
    with value.lock:
        record = value.record(identifier)
        if record['status'] != 'complete' or record['revision'] != payload.revision:
            raise HTTPException(409, 'Refresh the import and check the current excerpt before adding a take.')
        if identifier in value.publishing:
            raise HTTPException(409, 'Another save is in progress for this import. Wait for it to finish and retry.')
        value.publishing.add(identifier)
    try:
        result = await owned_thread(attach_style_take, value.store, record, payload)
        value.detail_assessments.invalidate(identifier)
        return result
    finally:
        value.publishing.discard(identifier)


@router.post('/imports/{identifier}/preview')
async def preview(identifier: str, payload: Preview, request: Request):
    from .voice_import_publish import preview_import
    from .speech_scheduler import while_connected
    value = manager(request)
    with value.lock:
        record = value.record(identifier)
        if record['status'] != 'complete':
            raise HTTPException(409, 'Finish analysis before testing a reference privately.')
        # The helper copies an immutable input before waiting for the engine.
        # Its workspace must remain owned until native work and cleanup finish.
        value.previewing[identifier] = value.previewing.get(identifier, 0) + 1
    try:
        options = {'quality': 'voice', 'default_language': payload.default_language} if payload.quality == 'voice' else {}
        if payload.checkpoint_id is not None:
            options['checkpoint_id'] = payload.checkpoint_id
        if payload.seed is not None:
            options['seed'] = payload.seed
        if payload.measure:
            options['measure'] = True
        return await while_connected(request, preview_import(request.app, record, payload.candidate_id, payload.text, **options),
                                     'The private voice test was stopped.')
    finally:
        with value.lock:
            value.previewing[identifier] = max(0, value.previewing.get(identifier, 1)-1)


@router.post('/imports/{identifier}/candidates/{candidate_id}/loudness-audition')
async def audition_import_level(identifier: str, candidate_id: str, request: Request):
    from .reference_preparation import loudness_preview
    value = manager(request)
    with value.lock:
        record = value.record(identifier)
        if record['status'] != 'complete':
            raise HTTPException(409, 'Finish analysis before comparing a sample’s recording level.')
        row = next((item for item in record['candidates'] if item['id'] == candidate_id), None)
        raw = row.get('enhanced_path' if row.get('variant') == 'enhanced' else 'path') if row else None
        if not raw:
            raise HTTPException(404, 'This reference sample is unavailable. Refresh the import and choose a sample.')
        path = contained(value.folder(identifier), raw)
        value.previewing[identifier] = value.previewing.get(identifier, 0) + 1
    try:
        if not path.is_file():
            raise HTTPException(404, 'The sample audio is missing. Analyse the source again.')
        from .voice_import_pcm import channel_policy
        policy = channel_policy(row.get('channel_analysis')) if row.get('variant') != 'enhanced' else None
        return await owned_thread(loudness_preview, value.store, path, channel_policy=policy)
    finally:
        with value.lock:
            value.previewing[identifier] = max(0, value.previewing.get(identifier, 1)-1)


@router.post('/imports/{identifier}/voice-review')
async def confirm_voice_review(identifier: str, payload: SavedVoiceReview, request: Request):
    from .voice_import_completion import confirm_saved_review
    return public(await owned_thread(confirm_saved_review, manager(request), identifier, payload))


@router.post('/imports/{identifier}/saved-voice-preview')
async def audition_saved_voice(identifier: str, payload: SavedVoicePreview, request: Request):
    from .live_audio import discard_unpublished, owned_render_id
    from .speech_scheduler import require_training_idle, while_connected
    from .voice_import_completion import register_saved_preview, saved_preview_request
    value = manager(request)
    require_training_idle(value.store)
    synthesis, binding = await owned_thread(saved_preview_request, value, identifier, payload)
    result = await while_connected(request, request.app.state.render_speech(synthesis), 'The private clone audition was stopped.')
    try:
        audio_id = owned_render_id(result)
        if not audio_id or not value.store.file('audio', audio_id, 'wav').is_file():
            raise HTTPException(502, 'The speech engine did not return an audio file. Try generating the audition again.')
        preview_id = await owned_thread(register_saved_preview, value, identifier, payload, binding, audio_id)
    except BaseException:
        discard_unpublished(value.store, result)
        raise
    return {**result, 'private': True, 'clone_preview_id': preview_id}


@contextmanager
def _region_file(folder, record, row, kind):
    path = row.get('enhanced_path' if kind == 'enhanced' else 'path')
    if path:
        resolved = contained(folder, path)
        if resolved.is_file():
            yield resolved
            return
    if kind in ('clean', 'passage', 'sentence') and row.get('_from_master') and record.get('master_path'):
        master = contained(folder, record['master_path'])
        if master.is_file():
            with tempfile.TemporaryDirectory(prefix='mymio-audition-') as tmp:
                clip = Path(tmp)/'region.wav'
                cut_wav(master, clip, row['start'], row['end'], max_seconds=30 if kind == 'sentence' else 360)
                yield clip
            return
    raise HTTPException(404, 'This recording is unavailable. Your saved voices are kept.')


class _AuditionResponse(FileResponse):
    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            self.release_audio()


@router.get('/imports/{identifier}/audio')
async def audio(identifier: str, request: Request, kind: Literal['master', 'original', 'candidate', 'enhanced', 'passage', 'sentence', 'clean'] = 'master', id: str | None = None):
    value = manager(request)
    with value.lock:
        record = value.record(identifier)
        collection = {'passage': 'passages', 'sentence': 'sentences', 'clean': 'clean_regions'}.get(kind, 'candidates')
        if kind in ('master', 'original'):
            row = {'path': record.get('master_path' if kind == 'master' else 'original_path')}
        else:
            row = next((r for r in record.get(collection, []) if r['id'] == id), {})
        context = _region_file(value.folder(identifier), record, row, kind)
        value.previewing[identifier] = value.previewing.get(identifier, 0)+1
    def release():
        try:
            context.__exit__(None, None, None)
        finally:
            with value.lock:
                value.previewing[identifier] -= 1
    try:
        resolved = await owned_thread(context.__enter__)
        response = _AuditionResponse(resolved, media_type='audio/wav', headers={'Cache-Control': 'no-store'})
        response.release_audio = release
        return response
    except BaseException:
        release()
        raise


@router.get('/imports/{identifier}/export')
async def export(identifier: str, request: Request):
    value = manager(request)
    with value.lock:
        record = deepcopy(value.record(identifier))
        if record['status'] in ACTIVE:
            raise HTTPException(409, 'Finish or stop this import before exporting its saved source and diagnostics.')
        selected = [row for row in record['candidates'] if _export_selected(row)]
        value.exporting[identifier] = value.exporting.get(identifier, 0) + 1
    # A private snapshot and unique owned artifact keep concurrent requests and
    # later review edits from sharing an archive or pending filename.
    export_folder = value.root / 'exports'
    export_folder.mkdir(parents=True, exist_ok=True)
    destination = export_folder / f'export-{new_id()}.zip'
    temporary = destination.with_suffix('.pending.zip')
    def build():
        lines = []
        try:
            with zipfile.ZipFile(temporary, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
                master = contained(value.folder(identifier), record['master_path']) if record.get('master_path') else None
                if master and master.is_file():
                    archive.write(master, 'source/master.wav')
                if record.get('original_path'):
                    original = contained(value.folder(identifier), record['original_path'])
                    if original.is_file():
                        archive.write(original, 'source/original.wav')
                source_assets = []
                for collection, kind in (('clean_regions','clean'), ('passages','passage'), ('sentences','sentence')):
                    for asset in record.get(collection, []):
                        if not (asset.get('path') or asset.get('_from_master')):
                            continue
                        with _region_file(value.folder(identifier), record, asset, kind) as path:
                            archive_name = 'source/master.wav' if path == master else f'{collection}/{asset.get("persona_id") or "Unassigned"}/{asset["id"]}.wav'
                            if path != master:
                                archive.write(path, archive_name)
                            source_assets.append({**public(asset), 'kind': collection, 'audio_path': archive_name})
                for row in selected:
                    path = contained(value.folder(identifier), row.get('enhanced_path') if row.get('variant') == 'enhanced' else row['path'])
                    name = f'{row.get("persona_id") or "Unassigned"}/{row.get("language_id") or "Unknown"}/{row["id"]}.wav'
                    archive.write(path, name)
                    cleanup = record.get('source_cleanup') or {}
                    lines.append(json.dumps({'id': row['id'], 'audio_path': name, 'text': row['transcript'],
                        **({'language_id': row['language_id']} if row.get('language_id') not in (None, 'mixed') else {'language_status': row.get('language_id') or 'unknown'}),
                        'source_start': row['source_start'], 'source_end': row['source_end'],
                        'variant': row.get('variant', 'original'), 'quality': row.get('quality', {}),
                        **({'cleanup_model': cleanup['model_id'], 'cleaned_source_sha256': record['sha256']} if cleanup else {}),
                        **({'recovered_from_candidate_id': row['recovered_from_candidate_id']}
                           if row.get('recovered_from_candidate_id') else {}),
                        'source': {'url': record['source'].get('url'), 'video_id': record['source'].get('video_id'),
                                   'sha256': cleanup.get('parent_master_sha256') or record.get('sha256')}}, ensure_ascii=False))
                archive.writestr('samples.jsonl', '\n'.join(lines) + '\n')
                candidates = []
                for candidate in record.get('candidates', []):
                    path = contained(value.folder(identifier), candidate['path']) if candidate.get('path') else None
                    if path is None or not path.is_file():
                        continue
                    name = f'review-candidates/{candidate.get("persona_id") or "Unassigned"}/{candidate.get("language_id") or "Unknown"}/{candidate["id"]}.wav'
                    archive.write(path, name)
                    candidates.append({**public(candidate), 'audio_path': name,
                                       'human_reviewed': bool(candidate.get('reviewed')),
                                       'automatically_qualified': candidate['id'] in record.get('assessment', {}).get('ready_ids', [])})
                archive.writestr('review-candidates.json', json.dumps(candidates, ensure_ascii=False, indent=2))
                archive.writestr('source-assets.json', json.dumps(source_assets, ensure_ascii=False, indent=2))
                archive.writestr('analysis.json', json.dumps(public(record), ensure_ascii=False, indent=2))
                archive.writestr('stage-log.json', json.dumps(value.logs(identifier), ensure_ascii=False, indent=2))
                # Redacted native tails are explicitly local downloadable
                # diagnostics, never broadcast to browser/global log streams.
                for diagnostic in (value.folder(identifier) / 'diagnostics').glob('*.txt'):
                    if diagnostic.is_file() and diagnostic.stat().st_size <= 32768:
                        archive.write(diagnostic, 'diagnostics/'+diagnostic.name)
            temporary.replace(destination)
        finally:
            temporary.unlink(missing_ok=True)
    try:
        await owned_thread(build)
    except BaseException:
        destination.unlink(missing_ok=True)
        raise
    finally:
        with value.lock:
            value.exporting[identifier] = max(0, value.exporting.get(identifier, 1)-1)
    return FileResponse(destination, media_type='application/zip', filename=f'mymio-voice-samples-{identifier[:8]}.zip',
                        background=BackgroundTask(destination.unlink, missing_ok=True))


@router.get('/imports/{identifier}/diagnostics')
async def diagnostics(identifier: str, request: Request):
    from .voice_import_diagnostics import diagnostic_archive
    contents = await owned_thread(diagnostic_archive, manager(request), identifier)
    return Response(contents, media_type='application/zip', headers={
        'Content-Disposition': f'attachment; filename="mymio-import-diagnostics-{safe_id(identifier)[:8]}.zip"',
        'Cache-Control': 'no-store'})

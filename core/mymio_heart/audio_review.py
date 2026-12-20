"""Local generated-speech review: measured evidence, annotations and draft tuning."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import json
import math
from pathlib import Path
import shutil
import threading
from typing import Annotated, Literal
import wave

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field, model_validator
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.formparsers import MultiPartException

from . import chat
from .observability import observe
from .request_receipts import RequestReceipt, fingerprint, owned_thread
from .schemas import GenerationOptions
from .storage import new_id, safe_id

MAX_FILE = 64 * 1024 * 1024
MAX_SESSION_BYTES = 2 * 1024 * 1024
MAX_SESSIONS = 30
MAX_STORED_BYTES = 512 * 1024 * 1024
MODEL_ID = 'ccore-qwen3.5-4b-3d-coder-q4'
ACTIVE = ('queued', 'running')


class ReviewAudioChanged(RuntimeError):
    pass


class ReviewRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def bounded(request):
            maximum = 2 * MAX_FILE + 1024 * 1024 if request.url.path.endswith('/sessions') and request.method == 'POST' else 256 * 1024
            detail = 'Use WAV files up to 64 MB each, or shorten the review text and notes.'
            declared = request.headers.get('content-length')
            if declared is not None:
                try:
                    length = int(declared)
                except ValueError as error:
                    raise HTTPException(400, 'The review upload size is invalid. Choose the files again.') from error
                if length < 0 or length > maximum:
                    raise HTTPException(413, detail)
            receive, received, exceeded = request.receive, 0, False

            async def limited():
                nonlocal received, exceeded
                message = await receive()
                if message['type'] == 'http.request':
                    received += len(message.get('body', b''))
                    if received > maximum:
                        exceeded = True
                        raise MultiPartException(detail)
                return message

            try:
                return await handler(Request(request.scope, receive=limited))
            except MultiPartException as error:
                if exceeded:
                    raise HTTPException(413, detail) from error
                raise
            except StarletteHTTPException as error:
                if exceeded:
                    raise HTTPException(413, detail) from error
                raise

        return bounded


router = APIRouter(prefix='/api/audio-review', tags=['Generated speech review'], route_class=ReviewRoute)


class Strict(BaseModel):
    model_config = ConfigDict(extra='forbid')


class ReviewContext(Strict):
    expected_text: str = Field(default='', max_length=5000)
    language: str | None = Field(default=None, pattern=r'^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$')
    profile_id: str | None = Field(default=None, pattern=r'^[A-Za-z0-9_-]{1,80}$')
    source_preview_id: str | None = Field(default=None, pattern=r'^[A-Za-z0-9_-]{1,80}$')
    checkpoint_id: str | None = Field(default=None, pattern=r'^[A-Za-z0-9_-]{1,80}$')
    generation: GenerationOptions | None = None
    speed: float | None = Field(default=None, ge=.5, le=2, allow_inf_nan=False)
    settings_known: bool = Field(default=False, strict=True)

    @model_validator(mode='after')
    def original_settings(self):
        from .fish_assets import CHECKPOINT_ID

        if self.settings_known and self.checkpoint_id == CHECKPOINT_ID and self.speed is None:
            raise ValueError('Enter the original speed before confirming the Fish Audio Drama 3 settings.')
        if self.settings_known and self.generation is None and self.checkpoint_id != CHECKPOINT_ID:
            raise ValueError('Enter the original generation settings before confirming that they are known.')
        if '\0' in self.expected_text:
            raise ValueError('Use ordinary spoken text without null characters.')
        return self


class Annotation(Strict):
    id: str = Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')
    issue_id: str = Field(pattern=r'^[a-z0-9_-]{1,80}$')
    start: float = Field(ge=0, le=300, allow_inf_nan=False)
    end: float = Field(ge=0, le=300, allow_inf_nan=False)
    severity: Literal['minor', 'moderate', 'severe'] = 'moderate'
    note: str = Field(default='', max_length=500)

    @model_validator(mode='after')
    def ordered(self):
        if self.end < self.start:
            raise ValueError('The end time must be at or after the start time.')
        if '\0' in self.note:
            raise ValueError('Use ordinary text in the issue note.')
        return self


class Annotations(Strict):
    issues: list[Annotation] = Field(max_length=100)
    revision: int | None = Field(default=None, ge=0)
    notes_revision: int | None = Field(default=None, ge=0)


class AnalyseRequest(Strict):
    detailed: bool = Field(default=False, strict=True)
    start: float | None = Field(default=None, ge=0, le=300, allow_inf_nan=False)
    end: float | None = Field(default=None, ge=0, le=300, allow_inf_nan=False)
    excerpt_text: str | None = Field(default=None, max_length=2000)


class RecommendRequest(Strict):
    use_model: bool = Field(default=True, strict=True)
    request_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')


def _now():
    return datetime.now(timezone.utc).isoformat()


def _sha(path):
    result = hashlib.sha256()
    with Path(path).open('rb') as source:
        for packet in iter(lambda: source.read(131072), b''):
            result.update(packet)
    return result.hexdigest()


def _asset(folder, name):
    path = folder / (name + '.wav')
    if path.is_symlink() or path.resolve().parent != folder.resolve() or not path.is_file():
        raise HTTPException(404, 'This review audio copy is unavailable or changed. Upload the original WAV again; your original file is kept.')
    return path


def inspect_wav(path, maximum):
    try:
        with wave.open(str(path), 'rb') as source:
            rate, frames = source.getframerate(), source.getnframes()
            width, channels = source.getsampwidth(), source.getnchannels()
            if (not 8000 <= rate <= 192000 or channels not in (1, 2) or width not in (1, 2, 3, 4)
                    or source.getcomptype() != 'NONE' or not .3 <= frames / rate <= maximum):
                raise ValueError('Unsupported WAV format or duration')
            expected = frames * width * channels
            if expected > Path(path).stat().st_size:
                raise ValueError('Truncated WAV')
            actual = 0
            while part := source.readframes(32768):
                actual += len(part)
            if actual != expected:
                raise ValueError('Truncated WAV')
        return {'duration': frames / rate, 'sample_rate': rate, 'channels': channels,
                'sha256': _sha(path), 'size_bytes': Path(path).stat().st_size}
    except (OSError, ValueError, EOFError, wave.Error) as error:
        raise HTTPException(422, f'Choose a complete mono/stereo PCM WAV, 0.3–{maximum} seconds long. Export the original recording as PCM WAV and try again.') from error


def model_status(store):
    entry = chat._entry(MODEL_ID, store)
    ready = chat._ready(store, entry)
    runtime = chat._runtime_installed()[0]
    return {'id': MODEL_ID, 'name': entry['name'], 'status': 'ready' if ready else 'available',
            'model_ready': ready, 'runtime_available': runtime, 'size_bytes': entry['size_bytes'],
            'source_url': entry['source_url'], 'message': 'This is a text settings adviser. It receives measurements and your notes, not the WAV audio.'}


class AudioReviewManager:
    def __init__(self, store, application):
        self.store, self.application = store, application
        self.root = store.root / 'audio-review'
        self.lock = threading.RLock()
        self.upload_lock = asyncio.Lock()
        self.signal_gate = asyncio.Semaphore(1)
        self.analysis_gate = asyncio.Semaphore(1)
        self.controls = {}
        self.deleting = set()
        self.closed = False

    def folder(self, identifier):
        safe_id(identifier)
        path = self.root / identifier
        if path.resolve().parent != self.root.resolve() or not self.root.resolve().is_relative_to(self.store.root.resolve()):
            raise HTTPException(400, 'This audio review location is invalid.')
        return path

    def _read(self, identifier):
        path = self.folder(identifier) / 'session.json'
        try:
            if path.stat().st_size > MAX_SESSION_BYTES:
                raise ValueError('Oversized review')
            result = json.loads(path.read_text('utf-8'))
            if not isinstance(result, dict) or result.get('id') != identifier:
                raise ValueError('Invalid review')
            return result
        except (OSError, ValueError, UnicodeError) as error:
            raise HTTPException(404, 'This audio review is no longer available. Upload the WAV again; the original file is kept.') from error

    def _write(self, session):
        folder = self.folder(session['id'])
        content = json.dumps(session, ensure_ascii=False, allow_nan=False, indent=2)
        if len(content.encode('utf-8')) > MAX_SESSION_BYTES:
            raise ValueError('This review has too much analysis data. Review a shorter excerpt.')
        temporary = folder / ('session.' + new_id() + '.part')
        try:
            temporary.write_text(content, 'utf-8')
            temporary.replace(folder / 'session.json')
        finally:
            temporary.unlink(missing_ok=True)

    def get(self, identifier):
        with self.lock:
            session = self._read(identifier)
            session.setdefault('notes_revision', 0)
            for name in ('active_job', 'analysis_job', 'recommendation_job'):
                value = session.get(name)
                if value:
                    job = self.store.find('jobs', value['id'])
                    session[name] = deepcopy(job) if job else None
            if (session.get('active_job') or {}).get('status') not in ACTIVE:
                session['active_job'] = None
            return session

    def list(self):
        if not self.root.is_dir():
            return []
        result = []
        for folder in list(self.root.iterdir())[:MAX_SESSIONS + 10]:
            if folder.is_dir() and not folder.is_symlink():
                try:
                    session = self._read(folder.name)
                    result.append({key: session[key] for key in ('id', 'created_at', 'generated', 'reference', 'revision') if key in session})
                except (HTTPException, ValueError):
                    continue
        return sorted(result, key=lambda item: item['created_at'], reverse=True)

    async def create(self, generated, reference, context):
        # Admission includes pending uploads, rather than checking quotas only
        # after several clients have already begun copying their files.
        async with self.upload_lock:
            return await self._create(generated, reference, context)

    async def _create(self, generated, reference, context):
        if self.closed:
            raise HTTPException(503, 'Mymio is closing. Reopen it before reviewing audio.')
        with self.lock:
            existing = self.list()
            total = sum(sum(row.get(name, {}).get('size_bytes', 0) for name in ('generated', 'reference')) for row in existing)
            incoming = (generated.size or MAX_FILE) + (reference.size or MAX_FILE if reference else 0)
            if len(existing) >= MAX_SESSIONS or total + incoming > MAX_STORED_BYTES:
                raise HTTPException(409, 'Audio review storage is full. Delete an earlier review copy, then upload this recording. Original files outside reviews are kept.')
            self.root.mkdir(parents=True, exist_ok=True)
            if shutil.disk_usage(self.root).free < incoming + 64 * 1024 * 1024:
                raise HTTPException(507, 'Free some disk space before copying this audio into a review.')
            identifier = new_id()
            folder = self.folder(identifier)
            folder.mkdir()
        try:
            assets = {}
            for kind, upload, limit in (('generated', generated, 300), ('reference', reference, 30)):
                if upload is None:
                    continue
                if not upload.filename or not upload.filename.casefold().endswith('.wav'):
                    raise HTTPException(422, 'Choose WAV files for the generated recording and reference.')
                path = folder / (kind + '.wav')
                size = 0
                with path.open('xb') as target:
                    while packet := await upload.read(1024 * 1024):
                        size += len(packet)
                        if size > MAX_FILE:
                            raise HTTPException(413, 'Each review WAV can be up to 64 MB. Export a shorter PCM WAV excerpt and try again.')
                        await owned_thread(target.write, packet)
                info = await owned_thread(inspect_wav, path, limit)
                assets[kind] = {**info, 'name': upload.filename.replace('\\', '/').split('/')[-1][:160],
                    'audio_url': f'/api/audio-review/sessions/{identifier}/{kind}.wav'}
            session = {'id': identifier, 'created_at': _now(), 'revision': 0, **assets,
                'context': context.model_dump(exclude_none=True), 'issues': [], 'analysis': None,
                'recommendation': None, 'active_job': None, 'analysis_job': None, 'recommendation_job': None}
            with self.lock:
                self._write(session)
        except BaseException:
            if folder.resolve().parent == self.root.resolve():
                await owned_thread(shutil.rmtree, folder, ignore_errors=True)
            raise
        # A task-history failure must not destroy an upload which is already
        # committed, or remove files underneath an admitted worker.
        try:
            await self.start(identifier, 'analyse', AnalyseRequest(detailed=True))
        except (OSError, HTTPException, ValueError):
            with self.lock:
                session = self._read(identifier)
                session['notice'] = 'Your review files are saved, but measurements could not start. Check free space, then retry the audio checks.'
                try:
                    self._write(session)
                except OSError:
                    pass
            result = self.get(identifier)
            result['notice'] = session['notice']
            return result
        return self.get(identifier)

    def annotations(self, identifier, payload):
        from .audio_review_analysis import issue_catalog
        identifiers = {item['id'] for group in issue_catalog()['groups'] for item in group['issues']}
        with self.lock:
            if identifier in self.deleting:
                raise HTTPException(409, 'Mymio is removing this review. Wait for removal to finish.')
            session = self._read(identifier)
            stored_notes_revision = session.get('notes_revision', 0)
            # A notes editor can stay open across both measurement stages. Only
            # a concurrent notes edit conflicts with that editor's note list.
            expected, actual = payload.revision, session['revision']
            if payload.notes_revision is not None:
                expected, actual = payload.notes_revision, stored_notes_revision
            if expected is not None and expected != actual:
                raise HTTPException(409, 'The review changed in another window. Reload it before saving these timestamps.')
            if len({item.id for item in payload.issues}) != len(payload.issues):
                raise HTTPException(422, 'Give each timestamp note its own identifier.')
            if any(item.issue_id not in identifiers or item.end > session['generated']['duration'] + .001 for item in payload.issues):
                raise HTTPException(422, 'Choose a listed issue and keep its timestamps inside this recording.')
            session['issues'] = [{**item.model_dump(), 'source': 'user'} for item in payload.issues]
            session['notes_revision'] = stored_notes_revision + 1
            session['revision'] += 1
            session['recommendation'] = None
            self._write(session)
        return self.get(identifier)

    def _job_update(self, identifier, terminal=False, **changes):
        with self.store.lock:
            job = self.store.find('jobs', identifier)
            previous = deepcopy(job)
            try:
                job.update(changes)
                self.store.save()
            except OSError:
                job.clear(); job.update(previous)
                if not terminal:
                    raise
                job.update(changes)
                job['message'] += ' Task history could not be saved; check free space and folder permissions.'
        activity = getattr(self.store, '_activity', None)
        if activity is not None:
            activity.record_job(job)
        return job

    async def start(self, identifier, kind, payload):
        if self.closed:
            raise HTTPException(503, 'Mymio is closing. Reopen it before starting an audio review.')
        if identifier in self.deleting:
            raise HTTPException(409, 'Mymio is removing this review. Wait for removal to finish.')
        snapshot = self.get(identifier)
        request_id = getattr(payload, 'request_id', None)
        requested = {'session_id': identifier, 'kind': kind, 'options': payload.model_dump(exclude={'request_id'})}
        # Retrying a submitted request acknowledges its original input even
        # when a separate analysis or notes edit advances the session revision.
        digest = fingerprint(requested)
        legacy = fingerprint({**requested, 'revision': snapshot['revision']})
        with RequestReceipt(self.store, 'audio-review:' + kind, request_id) as receipt:
            previous = receipt.replay(digest, compatible_fingerprints=(legacy,))
            if previous is not None:
                return previous
            active = snapshot.get('active_job')
            if active:
                control = self.controls.get(active['id'], {})
                if request_id is None and control.get('fingerprint') == digest:
                    return active
                raise HTTPException(409, 'This review is still working. Wait or stop it before starting another step.')
            if kind == 'analyse':
                start = payload.start or 0
                end = payload.end if payload.end is not None else min(snapshot['generated']['duration'], start + 90)
                if payload.detailed and (not start < end <= snapshot['generated']['duration'] + .001 or end - start > 90):
                    raise HTTPException(422, 'Choose a detailed-analysis range within this audio, no longer than 90 seconds.')
            elif payload.use_model:
                status = model_status(self.store)
                if not status['model_ready'] or not status['runtime_available']:
                    raise HTTPException(409, 'Download the selected Qwen coder and prepare the local AI engine, or choose recommendations from measurements only.')
                if chat._lock(self.store).locked() or chat._voice_training_active(self.store):
                    raise HTTPException(409, 'Local AI or voice training is busy. Wait before requesting settings advice.')
            job = receipt.append('jobs', {'id': new_id(), 'kind': 'audio-review:' + kind, 'status': 'queued',
                'progress': 0, 'message': 'Preparing audio measurements.' if kind == 'analyse' else 'Preparing generation-setting suggestions.',
                'eta_seconds': None, 'result': None, 'created_at': _now()}, digest,
                'This review task could not start. Your audio and notes are kept; check free space and retry.')
        try:
            with self.lock:
                session = self._read(identifier)
                session['active_job'] = job
                session['analysis_job' if kind == 'analyse' else 'recommendation_job'] = job
                session.pop('notice', None)
                self._write(session)
        except (OSError, HTTPException, ValueError) as error:
            self._job_update(job['id'], terminal=True, status='failed', progress=None,
                message='This review task could not start. Your audio and notes are kept; check free space and retry.')
            raise HTTPException(507, 'This review task could not be saved. Your files and notes are kept; check free space and retry.') from error
        cancel = threading.Event()
        task = asyncio.create_task(self._run(identifier, job['id'], kind, payload, snapshot, cancel))
        self.controls[job['id']] = {'event': cancel, 'task': task, 'session_id': identifier, 'fingerprint': digest}
        self.application.state.tasks.add(task)
        task.add_done_callback(self.application.state.tasks.discard)
        return deepcopy(job)

    @staticmethod
    @asynccontextmanager
    async def _slot(gate, cancel):
        while not cancel.is_set():
            try:
                await asyncio.wait_for(gate.acquire(), timeout=.2)
            except asyncio.TimeoutError:
                continue
            try:
                if cancel.is_set():
                    raise asyncio.CancelledError
                yield
                return
            finally:
                gate.release()
        raise asyncio.CancelledError

    def _publish_analysis(self, identifier, result, stage):
        with self.lock:
            session = self._read(identifier)
            if stage == 'signal' and session.get('analysis'):
                # A retry leaves the previous usable report available until
                # its replacement completes.
                return
            session['analysis'] = {**result, 'stage': stage}
            session['analysis'].pop('signal_merge_reserve', None)
            if stage == 'signal':
                session['analysis']['tools'] = [tool for tool in result['tools'] if tool['id'] != 'detailed']
            session['recommendation'] = None
            session['revision'] += 1
            self._write(session)

    async def _analyse(self, identifier, job_id, folder, snapshot, payload, progress, cancel):
        async with self._slot(self.signal_gate, cancel):
            self._job_update(job_id, status='running', progress=None, message='Measuring the waveform, levels and pauses.')
            await owned_thread(self._verify_audio, folder, snapshot)
            if cancel.is_set():
                raise asyncio.CancelledError
            if payload.detailed:
                quick_report = await owned_thread(measure_signal, self.store, folder, snapshot, progress, cancel)
                if cancel.is_set():
                    raise asyncio.CancelledError
                self._publish_analysis(identifier, quick_report, 'signal')
                self._job_update(job_id, signal_ready=True, progress=None,
                                 message='The waveform is ready. Waiting for detailed audio checks.')
            else:
                result = await owned_thread(run_audio_analysis, self.store, folder, snapshot, payload, progress, cancel)

        # Keep optional model inference serial. Another review can measure its
        # waveform and accept listening notes while this one uses the models.
        if payload.detailed:
            async with self._slot(self.analysis_gate, cancel):
                gate = getattr(self.application.state, 'engine_access', None) if self.application else None
                worker = asyncio.create_task(asyncio.to_thread(run_audio_analysis, self.store, folder, snapshot, payload,
                                                              progress, cancel, quick_report=quick_report,
                                                              speech_busy=gate.locked if gate is not None else None))
                interrupted = False
                while True:
                    try:
                        result = await asyncio.shield(worker)
                        break
                    except asyncio.CancelledError:
                        cancel.set(); interrupted = True
                        if worker.done():
                            result = worker.result(); break
                if interrupted:
                    raise asyncio.CancelledError
        if cancel.is_set():
            raise asyncio.CancelledError
        await owned_thread(self._verify_audio, folder, snapshot)
        if cancel.is_set():
            raise asyncio.CancelledError
        result.pop('signal_merge_reserve', None)
        self._publish_analysis(identifier, result, 'complete')
        return result

    async def _run(self, identifier, job_id, kind, payload, snapshot, cancel):
        folder = self.folder(identifier)
        previous_progress = None

        def progress(stage, values=None):
            nonlocal previous_progress
            if cancel.is_set():
                raise chat.ChatCancelled()
            if stage == 'review_complete':
                return
            value = (values or {}).get('progress')
            percent = value if type(value) in (int, float) and math.isfinite(value) and 0 <= value <= 100 else None
            labels = {'signal': 'Measuring levels, pauses and signal artifacts.',
                      'silero-vad': 'Checking speech and pauses.', 'yamnet': 'Checking background music and sound effects.',
                      'whisper-base': 'Comparing recognized words with the supplied text.',
                      'sherpa-diarization': 'Checking speaker consistency.',
                      'Waiting for live speech': 'Waiting for Live speech to finish.'}
            current = (labels.get(stage.removeprefix('review_'), 'Checking the recording.'), percent)
            if current != previous_progress:
                self._job_update(job_id, progress=percent, message=current[0])
                previous_progress = current

        try:
            if kind == 'analyse':
                result = await self._analyse(identifier, job_id, folder, snapshot, payload, progress, cancel)
            else:
                self._job_update(job_id, status='running', progress=None)
                await owned_thread(self._verify_audio, folder, snapshot)
                if cancel.is_set():
                    raise asyncio.CancelledError
                from .audio_review_planning import propose_settings, tuning_prompt
                result = None
                if payload.use_model:
                    context = snapshot['context']
                    language = context.get('language') or (context.get('generation') or {}).get('language_id')
                    selection = chat._inference_selection.set({'language': language or 'en',
                        'requested_model_id': MODEL_ID, 'selected_model_id': MODEL_ID, 'fallback_used': False, 'reason': None,
                        'explicit_user_request': True})
                    try:
                        self._job_update(job_id, message='Qwen is reading measurements and timestamp notes. It does not receive the WAV audio.')
                        advice = await chat._infer(self.store, tuning_prompt(context, snapshot['issues'], snapshot.get('analysis')),
                                                   'audio-tune', 1024, .1, 180, cancelled=cancel)
                    finally:
                        chat._inference_selection.reset(selection)
                    result = propose_settings(snapshot['context'], snapshot['issues'], snapshot.get('analysis'), model_output=advice)
                if result is None:
                    result = propose_settings(snapshot['context'], snapshot['issues'], snapshot.get('analysis'))
                if cancel.is_set():
                    raise asyncio.CancelledError
                await owned_thread(self._verify_audio, folder, snapshot)
                if cancel.is_set():
                    raise asyncio.CancelledError
                with self.lock:
                    session = self._read(identifier)
                    result['based_on_revision'] = snapshot['revision']
                    result['stale'] = session['revision'] != snapshot['revision']
                    if result['stale']:
                        result['warnings'].append('The notes or measurements changed during this suggestion. Request a fresh proposal before applying it.')
                    else:
                        session['recommendation'] = result
                        self._write(session)
            self._job_update(job_id, terminal=True, status='complete', progress=100, eta_seconds=None, result=result,
                message='Measurements are ready. Listen to the flagged ranges and add your own notes.' if kind == 'analyse'
                else 'Suggested settings are ready to review. They have not been applied or tested in a new generation.')
        except (asyncio.CancelledError, chat.ChatCancelled):
            cancel.set()
            self._job_update(job_id, terminal=True, status='cancelled', progress=None, eta_seconds=None,
                             message='Review stopped. Your original audio and timestamp notes are kept.', result=None)
        except Exception as error:
            self._job_update(job_id, terminal=True, status='cancelled' if cancel.is_set() else 'failed', progress=None, eta_seconds=None, result=None,
                **({'signal_ready': False} if isinstance(error, ReviewAudioChanged) else {}),
                message='Review stopped. Your audio and notes are kept.' if cancel.is_set() else str(error.detail) if isinstance(error, HTTPException) else str(error) if isinstance(error, (ValueError, RuntimeError))
                else 'This review could not finish. Your files and notes are kept. Check the local tools and retry.')
            observe(self.store, category='audio-review', event='audio_review_failed', level='warning',
                    message='Generated speech review could not finish.', details={'job_id': job_id, 'error_type': type(error).__name__})
        finally:
            self.controls.pop(job_id, None)

    def _verify_audio(self, folder, session):
        try:
            matches = all(_sha(_asset(folder, name)) == session[name]['sha256']
                          for name in ('generated', 'reference') if session.get(name))
        except (HTTPException, OSError):
            matches = False
        if matches:
            return
        # An optional model failure leaves the signal useful. A changed source
        # invalidates measurements and proposals tied to the former content.
        with self.lock:
            current = self._read(session['id'])
            if current.get('analysis') or current.get('recommendation'):
                current.update(analysis=None, recommendation=None, revision=current['revision'] + 1)
                self._write(current)
        raise ReviewAudioChanged('A review audio file changed or became unavailable. Upload the original WAV again before continuing.')

    async def cancel(self, job_id):
        safe_id(job_id)
        job = self.store.find('jobs', job_id)
        if not job or not job['kind'].startswith('audio-review:'):
            raise HTTPException(404, 'This audio review task was not found.')
        if job['status'] not in ACTIVE:
            return deepcopy(job)
        control = self.controls.get(job_id)
        if not control:
            raise HTTPException(409, 'This task is no longer running. Reload the review to check its status.')
        control['event'].set()
        self._job_update(job_id, message='Stopping the review and releasing local tools. Please wait.')
        await asyncio.shield(control['task'])
        return deepcopy(self.store.find('jobs', job_id))

    async def delete(self, identifier):
        if identifier in self.deleting:
            raise HTTPException(409, 'Mymio is removing this review. Wait for removal to finish.')
        self.get(identifier)
        folder = self.folder(identifier)
        self.deleting.add(identifier)
        try:
            for job_id, control in list(self.controls.items()):
                if control['session_id'] == identifier:
                    await self.cancel(job_id)
            await owned_thread(shutil.rmtree, folder)
        except OSError as error:
            raise HTTPException(409, 'This review copy is still open or could not be removed. Stop playback, check folder permissions and try again. Original files outside the review are kept.') from error
        finally:
            self.deleting.discard(identifier)
        return {'id': identifier, 'deleted': True}

    async def close(self):
        self.closed = True
        controls = list(self.controls.values())
        for control in controls:
            control['event'].set()
        if controls:
            await asyncio.gather(*(control['task'] for control in controls), return_exceptions=True)


def measure_signal(store, folder, session, progress, cancelled):
    from .audio_review_analysis import analyse_audio
    reference = folder / 'reference.wav' if session.get('reference') else None
    return analyse_audio(store.root, folder / 'generated.wav', reference, progress=progress, cancelled=cancelled)


def run_audio_analysis(store, folder, session, payload, progress, cancelled, *, quick_report=None, speech_busy=None):
    """Detailed ML uses the already-installed isolated media-import CPU worker."""
    from .audio_hardware import threads_for
    options = {'detailed': payload.detailed, 'cpu_threads': threads_for(store),
               'checkpoint_id': session['context'].get('checkpoint_id')}
    if payload.start is not None:
        options['analysis_start'] = payload.start
    if payload.end is not None:
        options['analysis_end'] = payload.end
    text = session['context'].get('expected_text') or None
    if payload.excerpt_text is not None:
        text = payload.excerpt_text
        options['text_scope'] = 'excerpt'
    reference = folder / 'reference.wav' if session.get('reference') else None
    if payload.detailed:
        from .voice_import_runtime import _receipt, runtime_python
        from .voice_import_source import atomic_json, cooperative_media_pause, run_process
        if _receipt(store) is not None:
            request, result = folder / ('analysis-' + new_id() + '.json'), folder / ('analysis-' + new_id() + '.result.json')
            try:
                with cooperative_media_pause(folder, speech_busy) as (pause, pause_status):
                    atomic_json(request, {'action': 'review_generated_audio', 'store_root': str(store.root),
                        'generated_path': str(folder / 'generated.wav'), 'reference_path': str(reference) if reference else None,
                        'expected_text': text, 'language': session['context'].get('language'), 'options': options,
                        'quick_report': quick_report, 'pause_file': pause})
                    package = Path(__file__).resolve().parent
                    run_process([runtime_python(store), '-X', 'utf8', '-m', 'mymio_heart.voice_import_worker', '--request', request, '--result', result],
                                timeout=240, cancel=cancelled, cwd=package.parents[1], pause_status=pause_status,
                                progress=lambda update: progress(update.get('stage', 'analysis'), update))
                if result.stat().st_size > MAX_SESSION_BYTES:
                    raise RuntimeError('The detailed analysis returned too much data. Analyse a shorter range.')
                return json.loads(result.read_text('utf-8'))
            finally:
                request.unlink(missing_ok=True); result.unlink(missing_ok=True)
        # Never import optional native audio models into Heart as a fallback.
        report = dict(quick_report) if quick_report is not None else measure_signal(store, folder, session, progress, cancelled)
        report['tools'] = [tool for tool in report['tools'] if tool['id'] != 'detailed']
        report['tools'].append({'id': 'media-runtime', 'label': 'Detailed media tools', 'status': 'unavailable',
                                'message': 'Prepare the existing local CPU media-import tools to add speech, sound-event and transcription checks. No model was downloaded.'})
        return report
    return measure_signal(store, folder, session, progress, cancelled)


@router.get('/config')
async def config(request: Request):
    from .audio_review_analysis import issue_catalog
    from .voice_import_runtime import status
    media_tools = await asyncio.to_thread(status, request.app.state.store)
    return {**issue_catalog(), 'capabilities': {'local_preview_copy': True, 'progressive_analysis': True, 'upload_max_bytes': MAX_FILE, 'max_seconds': 300,
        'reference_max_seconds': 30, 'detailed_max_seconds': 90, 'media_tools': media_tools,
        'automatic_emotion_verification': False, 'automatic_quality_guarantee': False}, 'model': model_status(request.app.state.store)}


@router.get('/sessions')
async def sessions(request: Request):
    return request.app.state.audio_review.list()


@router.post('/sessions', status_code=201)
async def create_session(request: Request, generated: Annotated[UploadFile | None, File()] = None, reference: Annotated[UploadFile | None, File()] = None,
                         context: Annotated[str, Form()] = '{}'):
    try:
        if len(context.encode('utf-8')) > 32000:
            raise HTTPException(413, 'Shorten the generation context before uploading the WAV.')
        manager = request.app.state.audio_review
        store = request.app.state.store
        try:
            original = json.loads(context)
            if isinstance(original, dict) and original.get('checkpoint_id') is None and isinstance(original.get('profile_id'), str):
                profile = store.find('profiles', original['profile_id'])
                if profile and profile.get('checkpoint_id'):
                    original['checkpoint_id'] = profile['checkpoint_id']
            parsed = ReviewContext.model_validate(original)
        except ValueError as error:
            raise HTTPException(422, 'Check the original settings, speed, language and spoken text in this review.') from error
        if generated is not None:
            return await manager.create(generated, reference, parsed)
        if not parsed.source_preview_id:
            raise HTTPException(422, 'Choose a generated WAV or a ready sandbox preview to start the review.')
        path = store.file('audio', parsed.source_preview_id, 'wav')
        if path.is_symlink() or path.resolve().parent != store.root / 'audio' or not path.is_file():
            raise HTTPException(404, 'This sandbox recording is no longer available. Generate another preview or upload the saved WAV.')
        try:
            size = path.stat().st_size
            if size > MAX_FILE:
                raise HTTPException(413, 'This sandbox recording exceeds 64 MB. Upload a shorter excerpt.')
            source = path.open('rb')
        except OSError as error:
            raise HTTPException(404, 'The sandbox recording could not be opened. Upload the saved WAV or generate another preview.') from error
        with source:
            return await manager.create(UploadFile(source, filename='sandbox-preview.wav', size=size), reference, parsed)
    finally:
        if generated:
            await generated.close()
        if reference:
            await reference.close()


@router.get('/sessions/{identifier}')
async def session(identifier: str, request: Request):
    return request.app.state.audio_review.get(identifier)


@router.put('/sessions/{identifier}/issues')
async def save_issues(identifier: str, payload: Annotations, request: Request):
    return request.app.state.audio_review.annotations(identifier, payload)


@router.post('/sessions/{identifier}/analyse', status_code=202)
async def analyse(identifier: str, payload: AnalyseRequest, request: Request):
    return await request.app.state.audio_review.start(identifier, 'analyse', payload)


@router.post('/sessions/{identifier}/recommend', status_code=202)
async def recommend(identifier: str, payload: RecommendRequest, request: Request):
    return await request.app.state.audio_review.start(identifier, 'recommend', payload)


@router.post('/jobs/{identifier}/cancel')
async def cancel(identifier: str, request: Request):
    return await request.app.state.audio_review.cancel(identifier)


@router.delete('/sessions/{identifier}')
async def delete(identifier: str, request: Request):
    return await request.app.state.audio_review.delete(identifier)


@router.get('/sessions/{identifier}/{kind}.wav')
async def audio(identifier: str, kind: Literal['generated', 'reference'], request: Request):
    manager = request.app.state.audio_review
    session = manager.get(identifier)
    if not session.get(kind):
        raise HTTPException(404, 'No reference WAV was added to this review.')
    return FileResponse(_asset(manager.folder(identifier), kind), media_type='audio/wav', headers={'Cache-Control': 'no-store'})

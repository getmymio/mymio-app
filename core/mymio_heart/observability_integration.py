"""Application boundaries for local diagnostics; never capture user content."""
from __future__ import annotations

import asyncio
from collections import deque
from functools import wraps
import logging
import math
import re
import threading
import time

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from typing import Literal

from .observability import current_observer, get_observer, observe, operation

router = APIRouter(prefix='/api/observability', tags=['Local diagnostics'])


class ProjectLogHandler(logging.Handler):
    """Scope project warnings to their workspace, without logging arguments."""
    def __init__(self, observer):
        super().__init__(logging.WARNING)
        self.observer = observer

    def emit(self, record):
        if current_observer() is not self.observer:
            return
        try:
            # Even exception text may contain a prompt, token or private path.
            details = {'module': record.name}
            if record.exc_info and record.exc_info[0]:
                details['error_type'] = record.exc_info[0].__name__
            known = {
                'This runtime could not apply the requested speech CPU threads; its original thread count is kept.':
                    'The requested CPU thread setting was unavailable; the original thread count is kept.',
                'Local speech delivery analysis failed; using punctuation cues.':
                    'Speaking-style analysis failed. Punctuation cues are being used.',
            }
            self.observer.emit(level='error' if record.levelno >= logging.ERROR else 'warning',
                category='runtime', event='project_warning',
                message=known.get(record.msg, 'A project runtime diagnostic was reported.') if isinstance(record.msg, str) else 'A project runtime diagnostic was reported.',
                details=details)
        except Exception:
            # Diagnostics must never break inference or persistence.
            pass


_LABELS = {'download': 'Speech model download', 'training': 'Voice fine-tuning',
    'catalog': 'Model catalog refresh', 'model_link': 'Model link inspection',
    'video_export': 'Video export', 'studio_video_export': 'Studio video edit',
    'studio_video_farm': 'Studio Clip Farm',
    'studio_video_twitch': 'Twitch VOD import',
    'studio_video_youtube': 'YouTube recording import',
    'studio_video_week': 'Prepare Shorts',
    'studio_video_watch': 'New Twitch recording',
    'studio_video_transcription': 'Studio video transcription', 'studio_video_scout': 'Studio highlight scan',
    'studio_video_prepare': 'Studio automatic edit draft', 'studio_video_finish': 'Studio picture and sound', 'chat_download': 'Chat model download',
    'chat_training': 'Chat personality training', 'chat': 'Local chat model setup',
    'voice-import': 'Create voices from media', 'voice-import:runtime': 'Local import tool installation',
    'voices': 'Voice package import / export', 'persona': 'Improving persona answers',
    'audio-review': 'Reviewing generated speech'}
_JOB_FIELDS = ('id', 'kind', 'status', 'progress', 'eta_seconds', 'stage', 'reason_code', 'safe_detail', 'operation_id')
_SPEECH_DOWNLOAD_STAGES = {'check_local': 'Checking for existing model files', 'check_source': 'Checking the pinned model source',
    'transfer': 'Downloading and verifying model files', 'register': 'Registering the verified model', 'ready': 'Speech model ready'}


def _import_job_details(item):
    if item.get('kind') != 'voice-import':
        return {}
    result = {}
    for key, limit in (('stage', 100), ('reason_code', 80), ('safe_detail', 500)):
        value = item.get(key)
        if not isinstance(value, str):
            continue
        # Copy only owned import diagnostics. Other job messages may contain
        # prompts, user names or provider credentials and remain excluded.
        value = re.sub(r'https?://\S+|[A-Za-z]:[\\/][^\n]*|\bhf_[A-Za-z0-9]+', '[private detail redacted]', value)
        result[key] = ''.join(character for character in value if ord(character) >= 32)[:limit]
    return result


class WorkspaceActivity:
    """Observe existing jobs/providers without modifying their storage locking.

    Explicit app job updates publish immediately. The one-second scan also
    covers jobs owned by other routers, and only publishes changed state.
    """
    def __init__(self, store, observer, integrations):
        self.store, self.observer, self.integrations = store, observer, integrations
        self._guard = threading.RLock()
        with store.lock:
            self.seen = {item['id']: self._signature(item) for item in store.data.get('jobs', [])[-200:]
                         if item.get('status') in ('complete', 'failed', 'cancelled')}
        self.providers = {}
        self.last_error = None
        self.task = None

    @staticmethod
    def _signature(item):
        kind = str(item.get('kind', 'job')).split(':', 1)[0]
        return (item.get('status'), item.get('progress'), item.get('eta_seconds'),
                item.get('stage') if kind in ('voice-import', 'download') else None,
                item.get('reason_code') if item.get('kind') == 'voice-import' else None,
                item.get('operation_id'))

    def record_job(self, item):
        with self._guard:
            self._record_job(item)

    def _record_job(self, item):
        identifier = item.get('id')
        # A scan snapshot can be overtaken by a worker's explicit update.
        # Re-read the current safe fields before comparing/publishing it.
        with self.store.lock:
            current = next((job for job in reversed(self.store.data.get('jobs', [])) if job.get('id') == identifier), None)
            if current is not None:
                item = {key: current.get(key) for key in _JOB_FIELDS}
        signature = self._signature(item)
        if not isinstance(identifier, str) or self.seen.get(identifier) == signature:
            return
        self.seen[identifier] = signature
        if len(self.seen) > 400:
            self.seen.pop(next(iter(self.seen)))
        native_operation = item.get('operation_id')
        if isinstance(native_operation, str) and self.observer.has_operation(native_operation):
            return
        job_kind = str(item.get('kind', 'job'))
        kind = job_kind.split(':', 1)[0]
        label = _LABELS.get(job_kind, _LABELS.get(kind, 'Background job'))
        operation_id = 'job:' + identifier
        status, progress, eta = signature[:3]
        if not self.observer.has_operation(operation_id):
            self.observer.start(kind, label, operation_id, status='queued' if status == 'queued' else 'running',
                                details={'job_id': identifier})
        stage = 'Waiting to start' if status == 'queued' else 'Training' if kind == 'training' else label
        details = _import_job_details(item)
        stage = details.get('stage') or stage
        stage_key = item.get('stage')
        if kind == 'download' and isinstance(stage_key, str):
            stage = _SPEECH_DOWNLOAD_STAGES.get(stage_key, stage)
        progress = progress if type(progress) in (int, float) and math.isfinite(progress) and 0 <= progress <= 100 else None
        eta = eta if type(eta) in (int, float) and math.isfinite(eta) and eta >= 0 else None
        basis = 'steps' if kind == 'training' and progress is not None else 'bytes' if kind == 'chat' and progress is not None else 'unknown'
        if kind == 'download':
            if stage_key == 'transfer' and progress is not None:
                basis = 'bytes'
            elif status in ('queued', 'running'):
                progress = None
        self.observer.update(operation_id, status=status, stage=stage, progress=progress, progress_basis=basis,
                             eta_seconds=eta)
        if status in ('complete', 'failed', 'cancelled'):
            self.observer.finish(operation_id, status, details=details, message=details.get('safe_detail'))
            if status == 'failed' and details:
                self.observer.emit(level='error', category='import', event='voice_import_job_failed',
                    message=details.get('safe_detail') or 'The media import stopped. Open its stage history for the failed step.',
                    details={'job_id': identifier, **details}, operation_id=operation_id)

    def capture(self):
        # Release the Store lock before touching the observer; settings save in
        # the opposite direction. No content, names or exception bodies copied.
        with self.store.lock:
            jobs = [{key: item.get(key) for key in _JOB_FIELDS} for item in self.store.data.get('jobs', [])[-200:]]
        for item in jobs:
            self.record_job(item)
        for provider, state in self.integrations.states.items():
            signature = tuple(getattr(state, key, None) for key in
                              ('status', 'accepted', 'blocked', 'duplicates', 'dropped', 'invalid'))
            if self.providers.get(provider) == signature:
                continue
            self.providers[provider] = signature
            self.observer.emit(category='stream', event='provider_state',
                level='warning' if signature[0] in ('error', 'reconnecting') else 'info',
                message='Stream provider connection or delivery counters changed.',
                details={'provider': provider, **dict(zip(
                    ('status', 'accepted', 'blocked', 'duplicates', 'dropped', 'invalid'), signature))})
        dispatch = (getattr(self.integrations, 'dispatch_status', None), getattr(self.integrations, 'dispatch_retries', 0))
        if self.providers.get('_dispatch') != dispatch:
            self.providers['_dispatch'] = dispatch
            if dispatch[0] is not None:
                self.observer.emit(category='stream', event='dispatch_state',
                    level='warning' if dispatch[0] != 'ready' else 'info', message='Stream delivery dispatcher state changed.',
                    details={'status': dispatch[0], 'retry_count': dispatch[1]})

    async def run(self):
        while True:
            try:
                self.capture()
                self.last_error = None
            except Exception as error:
                name = type(error).__name__
                if self.last_error != name:
                    self.last_error = name
                    self.observer.emit(level='warning', category='system', event='activity_scan_failed',
                        message='Some background activity could not be inspected.', details={'error_type': name})
            await asyncio.sleep(1)

    def start(self):
        self.task = asyncio.create_task(self.run())

    async def close(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        try:
            self.capture()
        except Exception as error:
            self.observer.emit(level='warning', category='system', event='final_activity_scan_failed',
                message='Some final background state could not be inspected.', details={'error_type': type(error).__name__})


def tracked(kind, label, *, queued=False):
    """Trace a store-first async pipeline while retaining its parent operation."""
    def decorate(function):
        @wraps(function)
        async def run(store, *args, **kwargs):
            with operation(store, kind, label) as identifier:
                get_observer(store).update(identifier, stage='Waiting for the speech engine' if queued else label,
                                           status='queued' if queued else 'running', progress=None, eta_seconds=None)
                return await function(store, *args, **kwargs)
        return run
    return decorate


class ClientDiagnostic(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    event: Literal['browser_error', 'unhandled_rejection']
    error_type: str = Field(default='Error', pattern=r'^[A-Za-z][A-Za-z0-9_.]{0,63}$')


@router.post('/client', status_code=204)
async def client_diagnostic(payload: ClientDiagnostic, request: Request):
    observer = get_observer(request.app.state.store)
    recent = getattr(observer, '_client_events', None)
    if recent is None:
        observer._client_events = recent = deque(maxlen=20)
    now = time.monotonic()
    if len(recent) < 20 or now - recent[0] >= 60:
        recent.append(now)
        observe(request.app.state.store, level='error', category='browser', event=payload.event,
            message='The browser reported an application error.', details={'error_type': payload.error_type})
    return Response(status_code=204)

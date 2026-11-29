"""Owned, recoverable ZIP transfers for the existing voice library."""
from __future__ import annotations

import asyncio
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
import shutil
import threading
import time
from typing import Annotated

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.formparsers import MultiPartException

from .observability import observe
from .request_receipts import RequestReceipt, fingerprint, upload_digest, owned_thread
from .storage import new_id, safe_id
from .voice_packages import export_package, import_package, VoicePackageError, VoicePackageCancelled

MAX_UPLOAD = 256 * 1024 * 1024
MAX_EXPORTS = 24
MAX_EXPORT_BYTES = 1024 * 1024 * 1024
EXPORT_TTL = 24 * 60 * 60
ACTIVE = ('queued', 'running')


class BoundedUploadRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def bounded(request):
            if request.method != 'POST' or not request.url.path.endswith('/import'):
                return await handler(request)
            maximum = MAX_UPLOAD + 1024 * 1024
            detail = 'Choose one Mymio voice ZIP up to 256 MB. Export fewer voices to make a smaller package.'
            declared = request.headers.get('content-length')
            if declared is not None:
                try:
                    length = int(declared)
                except ValueError as error:
                    raise HTTPException(400, 'The upload size is invalid. Choose the ZIP again.') from error
                if length < 0:
                    raise HTTPException(400, 'The upload size is invalid. Choose the ZIP again.')
                if length > maximum:
                    raise HTTPException(413, detail)
            receive, received, exceeded = request.receive, 0, False

            async def receive_bounded():
                nonlocal received, exceeded
                message = await receive()
                if message['type'] == 'http.request':
                    received += len(message.get('body', b''))
                    if received > maximum:
                        exceeded = True
                        raise MultiPartException(detail)
                return message

            try:
                return await handler(Request(request.scope, receive=receive_bounded))
            except StarletteHTTPException as error:
                if exceeded:
                    raise HTTPException(413, detail) from error
                raise

        return bounded


router = APIRouter(prefix='/api/voice-packages', tags=['Voice import and export'], route_class=BoundedUploadRoute)


class ExportRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    profile_ids: list[Annotated[str, Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')]] | None = Field(default=None, min_length=1, max_length=200)
    request_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')


def _now():
    return datetime.now(timezone.utc).isoformat()


def _human_error(error, direction):
    if isinstance(error, VoicePackageError):
        return str(error)
    if isinstance(error, PermissionError):
        return f'Mymio could not write the {direction} files. Check folder permissions and try again. Your existing voices are kept.'
    if isinstance(error, OSError) and getattr(error, 'errno', None) == 28:
        return 'There is not enough free space to finish. Free some space, then try again. Your existing voices are kept.'
    return f'The voice {direction} could not finish. Try again; if it repeats, check the local logs or run Mymio Setup / repair. Your existing voices are kept.'


class VoicePackageManager:
    def __init__(self, store, application):
        self.store, self.application = store, application
        self.root = store.root / 'voice-packages'
        self.guard = asyncio.Lock()
        self.controls = {}
        self.downloads = {}
        self.closed = False
        self._reconcile_imports()

    def _record(self, item):
        activity = getattr(self.application.state, 'activity', None)
        if activity is not None:
            activity.record_job(item)

    def _update(self, identifier, **changes):
        with self.store.lock:
            item = self.store.find('jobs', identifier)
            if item is None:
                raise ValueError('This voice transfer task is no longer available.')
            previous = deepcopy(item)
            try:
                item.update(changes)
                self.store.save()
            except BaseException:
                item.clear()
                item.update(previous)
                raise
        self._record(item)
        return item

    def _committed(self, identifier):
        with self.store.lock:
            receipt = (self.store.data.get('_voice_package_import_receipts') or {}).get(identifier)
            return deepcopy(receipt.get('result')) if isinstance(receipt, dict) and isinstance(receipt.get('result'), dict) else None

    def _terminal(self, identifier, **changes):
        try:
            return self._update(identifier, **changes)
        except OSError:
            # A full/read-only history file cannot leave a finished transfer
            # pretending to run forever in the open browser.
            with self.store.lock:
                item = self.store.find('jobs', identifier)
                item.update(changes)
                item['message'] += ' Mymio could not save the task history. Check free space and folder permissions.'
            self._record(item)
            return item

    def _reconcile_imports(self):
        # A crash after the atomic library commit must not present a failed
        # import or invite the user to import the same voices a second time.
        for item in list(self.store.data.get('jobs', [])):
            if item.get('kind') == 'voices:import' and item.get('status') != 'complete':
                result = self._committed(item['id'])
                if result is not None:
                    self._update(item['id'], status='complete', progress=100, eta_seconds=None,
                                 message='Your voices were imported successfully. They are available in My Voices.', result=result)

    def _paths(self, identifier):
        safe_id(identifier)
        return self.root / (identifier + '.zip'), self.root / (identifier + '.upload.zip')

    def _prune(self):
        self.root.mkdir(parents=True, exist_ok=True)
        active = set(self.controls) | set(self.downloads) | {item['id'] for item in self.store.data.get('jobs', []) if item.get('status') in ACTIVE}
        rows = []
        for path in self.root.iterdir():
            if not path.is_file() or path.is_symlink():
                continue
            if path.name.endswith('.upload.zip') or path.name.endswith('.part'):
                # Only a previous process's owned temporary files are eligible.
                identifier = path.name.split('.')[0]
                if (len(identifier) == 32 and all(char in '0123456789abcdef' for char in identifier)
                        and identifier not in active):
                    path.unlink(missing_ok=True)
                continue
            if path.suffix != '.zip' or len(path.stem) != 32 or not all(char in '0123456789abcdef' for char in path.stem):
                continue
            info = path.stat()
            rows.append((info.st_mtime, path, info.st_size))
        rows.sort(reverse=True)
        total = 0
        for index, (modified, path, size) in enumerate(rows):
            total += size
            if path.stem not in active and (time.time() - modified > EXPORT_TTL or index >= MAX_EXPORTS or total > MAX_EXPORT_BYTES):
                path.unlink(missing_ok=True)

    def _start_job(self, direction, request_id, content_fingerprint):
        with RequestReceipt(self.store, 'voices:' + direction, request_id) as receipt:
            previous = receipt.replay(content_fingerprint)
            if previous is not None:
                return previous, False
            if self.closed:
                raise HTTPException(503, 'Mymio is closing. Reopen it before starting a voice transfer.')
            if any(item.get('kind') == 'voices:' + direction and item.get('status') in ACTIVE for item in self.store.data['jobs']):
                raise HTTPException(409, f'A voice {direction} is already running. Wait for it to finish or stop it before starting another.')
            item = {'id': new_id(), 'kind': 'voices:' + direction, 'status': 'queued', 'progress': 0,
                    'message': 'Preparing your voice ' + direction + '.', 'eta_seconds': None,
                    'result': None, 'created_at': _now()}
            item = receipt.append('jobs', item, content_fingerprint,
                                  'The voice transfer could not be started. Check free space and try again.')
        self._record(item)
        return item, True

    def _launch(self, item, direction, profile_ids=None):
        cancelled = threading.Event()
        task = asyncio.create_task(self._run(item['id'], direction, profile_ids, cancelled))
        self.controls[item['id']] = {'cancelled': cancelled, 'task': task}
        self.application.state.tasks.add(task)
        task.add_done_callback(self.application.state.tasks.discard)

    async def export(self, payload):
        async with self.guard:
            item, fresh = self._start_job('export', payload.request_id,
                fingerprint({'profile_ids': sorted(set(payload.profile_ids)) if payload.profile_ids is not None else None}))
            if fresh:
                self._launch(item, 'export', payload.profile_ids)
            return deepcopy(item)

    async def import_file(self, upload, request_id):
        if not upload.filename or not upload.filename.casefold().endswith('.zip'):
            raise HTTPException(400, 'Choose a .zip package exported from Mymio. WAV files can be added using Record or upload.')
        digest = await upload_digest(upload, MAX_UPLOAD, 'This voice ZIP')
        if not upload.size:
            raise HTTPException(400, 'This ZIP is empty. Choose a complete Mymio voice package.')
        async with self.guard:
            item, fresh = self._start_job('import', request_id, fingerprint({'archive_sha256': digest}))
            if not fresh:
                return deepcopy(item)
            _, destination = self._paths(item['id'])
            try:
                self.root.mkdir(parents=True, exist_ok=True)
                if shutil.disk_usage(self.root).free < (upload.size or MAX_UPLOAD) + 64 * 1024 * 1024:
                    raise OSError(28, 'Not enough space')
                with destination.open('xb') as target:
                    count = 0
                    while packet := await upload.read(1024 * 1024):
                        count += len(packet)
                        if count > MAX_UPLOAD:
                            raise HTTPException(413, 'This voice ZIP is larger than 256 MB. Export fewer voices and try again.')
                        await owned_thread(target.write, packet)
                self._launch(item, 'import')
            except BaseException as error:
                destination.unlink(missing_ok=True)
                self._update(item['id'], status='failed', progress=None, eta_seconds=None,
                             message='The ZIP upload did not finish. Choose it again and retry; your voices are kept.' if isinstance(error, asyncio.CancelledError)
                             else _human_error(error, 'import'))
                raise
            return deepcopy(item)

    async def _run(self, identifier, direction, profile_ids, cancelled):
        worker = None
        output, source = self._paths(identifier)
        started, last_progress = time.monotonic(), [-1.0, '']

        def progress(percent, message, details=None):
            if cancelled.is_set():
                raise VoicePackageCancelled()
            now = time.monotonic()
            if now - last_progress[0] < .2 and message == last_progress[1] and percent < 100:
                return
            last_progress[:] = [now, message]
            self._update(identifier, progress=percent, message=message, eta_seconds=None)

        try:
            self.root.mkdir(parents=True, exist_ok=True)
            self._update(identifier, status='running', message='Collecting voice information and recordings.' if direction == 'export'
                         else 'Checking the ZIP and preparing your recordings.', progress=0)
            observe(self.store, category='voice', event='voice_package_started',
                    message='Voice ' + direction + ' started.', details={'job_id': identifier, 'mode': direction})
            if direction == 'export':
                worker = asyncio.create_task(asyncio.to_thread(export_package, self.store, output, profile_ids,
                    progress=progress, cancelled=cancelled))
            else:
                worker = asyncio.create_task(asyncio.to_thread(import_package, self.store, source,
                    progress=progress, cancelled=cancelled, transaction_id=identifier))
            while True:
                try:
                    result = await asyncio.shield(worker)
                    break
                except asyncio.CancelledError:
                    cancelled.set()
                    # Repeated cancellation still cannot release files/locks
                    # before the thread commits or rolls back.
                    if worker.done():
                        if worker.cancelled():
                            raise VoicePackageCancelled()
                        result = worker.result()
                        break
            if direction == 'export':
                if cancelled.is_set():
                    output.unlink(missing_ok=True)
                    raise VoicePackageCancelled()
                if output.stat().st_size > MAX_UPLOAD:
                    raise VoicePackageError('package_too_large', 'This ZIP is larger than 256 MB. Choose fewer voices, then export again.')
                result = {**result, 'filename': f'mymio-voices-{datetime.now(timezone.utc):%Y-%m-%d}.zip',
                          'download_url': f'/api/voice-packages/exports/{identifier}'}
            result = {**result, 'warnings': result.get('warnings', [])}
            self._terminal(identifier, status='complete', progress=100, eta_seconds=None, result=result,
                         message='Your voice ZIP is ready. Choose Save ZIP to keep it.' if direction == 'export'
                         else 'Your voices were imported successfully. They are available in My Voices.')
            if direction == 'export':
                try:
                    self._prune()
                except OSError:
                    observe(self.store, category='voice', event='voice_package_cleanup_pending', level='warning',
                            message='The ZIP is ready, but older temporary exports could not be removed.')
            observe(self.store, category='voice', event='voice_package_completed', message='Voice ' + direction + ' completed.',
                    details={'job_id': identifier, 'mode': direction, 'elapsed_seconds': round(time.monotonic() - started, 2)})
        except (VoicePackageCancelled, asyncio.CancelledError):
            committed = self._committed(identifier) if direction == 'import' else None
            self._terminal(identifier, status='complete' if committed is not None else 'cancelled',
                         progress=100 if committed is not None else None, eta_seconds=None, result=committed,
                         message='Your voices were already imported successfully. They are available in My Voices.' if committed is not None
                         else 'Voice ' + direction + ' stopped. Your existing voices are kept.')
        except Exception as error:
            committed = self._committed(identifier) if direction == 'import' else None
            self._terminal(identifier, status='complete' if committed is not None else 'failed', progress=100 if committed is not None else None,
                         eta_seconds=None, result=committed, message='Your voices were imported successfully. They are available in My Voices.'
                         if committed is not None else _human_error(error, direction))
            observe(self.store, level='warning' if committed is not None else 'error', category='voice', event='voice_package_failed',
                    message='Voice ' + direction + ' needs attention.', details={'job_id': identifier, 'error_type': type(error).__name__})
        finally:
            source.unlink(missing_ok=True)
            current = self.store.find('jobs', identifier)
            if direction == 'export' and (not current or current.get('status') != 'complete'):
                output.unlink(missing_ok=True)
            self.controls.pop(identifier, None)

    async def cancel(self, identifier):
        safe_id(identifier)
        item = self.store.find('jobs', identifier)
        if not item or item.get('kind') not in ('voices:import', 'voices:export'):
            raise HTTPException(404, 'This voice transfer task was not found.')
        control = self.controls.get(identifier)
        if item['status'] not in ACTIVE:
            return deepcopy(item)
        if control is None:
            raise HTTPException(409, 'The ZIP is still being received. Wait a moment, then try Stop transfer again or check its status.')
        control['cancelled'].set()
        self._update(identifier, message='Stopping the transfer and keeping your existing voices. Please wait.', eta_seconds=None)
        await asyncio.shield(control['task'])
        return deepcopy(self.store.find('jobs', identifier))

    async def close(self):
        self.closed = True
        controls = list(self.controls.values())
        for control in controls:
            control['cancelled'].set()
        if controls:
            await asyncio.gather(*(control['task'] for control in controls), return_exceptions=True)


@router.post('/export', status_code=202)
async def export_voices(payload: ExportRequest, request: Request):
    return await request.app.state.voice_packages.export(payload)


@router.post('/import', status_code=202)
async def import_voices(request: Request, file: Annotated[UploadFile, File()],
                        request_id: Annotated[str | None, Form(pattern=r'^[a-f0-9]{32}$')] = None):
    try:
        return await request.app.state.voice_packages.import_file(file, request_id)
    finally:
        await file.close()


@router.post('/jobs/{identifier}/cancel')
async def cancel_transfer(identifier: str, request: Request):
    return await request.app.state.voice_packages.cancel(identifier)


@router.get('/exports/{identifier}')
async def download_export(identifier: str, request: Request):
    safe_id(identifier)
    manager = request.app.state.voice_packages
    item = manager.store.find('jobs', identifier)
    if not item or item.get('kind') != 'voices:export':
        raise HTTPException(404, 'This voice export was not found. Create a new ZIP from My Voices.')
    if item.get('status') != 'complete':
        raise HTTPException(409, 'This ZIP is not ready yet. Wait for the export to finish, or retry if it failed.')
    path, _ = manager._paths(identifier)
    if not path.is_file() or path.is_symlink() or path.resolve().parent != manager.root.resolve():
        raise HTTPException(410, 'This temporary export is no longer available. Your voices are safe; create a new ZIP from My Voices.')
    if time.time() - path.stat().st_mtime > EXPORT_TTL:
        raise HTTPException(410, 'This temporary export has expired. Create a new ZIP from My Voices.')
    manager.downloads[identifier] = manager.downloads.get(identifier, 0) + 1

    class Download(FileResponse):
        async def __call__(self, scope, receive, send):
            try:
                await super().__call__(scope, receive, send)
            finally:
                count = manager.downloads.get(identifier, 1) - 1
                if count:
                    manager.downloads[identifier] = count
                else:
                    manager.downloads.pop(identifier, None)

    return Download(path, media_type='application/zip', filename=(item.get('result') or {}).get('filename', 'mymio-voices.zip'),
                    headers={'Cache-Control': 'no-store'})

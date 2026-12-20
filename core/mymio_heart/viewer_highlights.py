"""Capture the moment a viewer requests it. Export footage only after local review."""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from math import isfinite
from pathlib import Path
from threading import Event
from time import monotonic
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import Field, StringConstraints

from .observability import observe
from .production_readiness import workstation
from .production_replay import encode_selection
from .request_receipts import owned_thread
from .storage import new_id
from .stream_intelligence import Strict, commit
from .studio_obs import open_replay
from .studio_video import get_source
from .voice_import_source import ImportCancelled, ffmpeg_tool, run_process


BASE = '/api/production/viewer-highlights'
router = APIRouter(prefix=BASE, tags=['Viewer highlights'])
SETTING = 'viewer_highlight_requests'
MAX_REQUESTS = 24
CAPTURE_SPACING = 20
Identifier = Annotated[str, StringConstraints(pattern=r'^[a-f0-9]{32}$')]
Format = Literal['mp4', 'gif']


class Clip(Strict):
    format: Format
    start_ms: int = Field(ge=0, le=1_200_000)
    end_ms: int = Field(gt=0, le=1_200_000)


def encode_gif(source, target, start_ms, end_ms, cancel):
    temporary = target.with_name(f'.{target.stem}-{new_id()}.gif')
    duration = (end_ms-start_ms)/1000
    try:
        run_process([ffmpeg_tool('ffmpeg'), '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
                     '-protocol_whitelist', 'file,pipe', '-threads', '2', '-ss', str(start_ms / 1000),
                     '-i', str(source), '-t', str(duration), '-an', '-filter_complex_threads', '2',
                     '-filter_complex', f'trim=duration={duration},setpts=PTS-STARTPTS,fps=12,scale=w=min(600\\,iw):h=-2:flags=lanczos,split[a][b];'
                     '[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=3',
                     '-loop', '0', str(temporary)], timeout=75, cancel=cancel)
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)


class ViewerHighlights:
    def __init__(self, state):
        self.state = state
        self.store = state.store
        self.active = None
        self.job = None
        self.cancel = Event()
        self.last_capture = float('-inf')

    def entries(self):
        return self.store.data.get(SETTING, [])

    def start(self):
        with self.store.lock:
            interrupted = False
            rows = []
            for entry in self.entries():
                if entry['status'] == 'capturing':
                    entry = {**entry, 'status':'failed', 'message':'Mymio closed during capture. Check OBS Recent recordings for the original.'}
                    interrupted = True
                elif entry['status'] == 'rendering':
                    entry = {**entry, 'status':'review', 'message':'Mymio closed during export. Choose the range again to retry.'}
                    interrupted = True
                rows.append(entry)
            if interrupted:
                commit(self.store, **{SETTING:rows})

    def _public(self, row):
        result = {key:value for key,value in row.items() if key not in ('source', 'event_id')}
        if row.get('source'):
            result['preview'] = f'{BASE}/{row["id"]}/preview'
        if row.get('exports'):
            result['exports'] = {key:{**value,'url':f'{BASE}/{row["id"]}/download/{key}?v={value["revision"]}'}
                                 for key,value in row['exports'].items()}
        return result

    def snapshot(self):
        return {'connected':self.state.obs.status == 'connected', 'active':self.active,
                'requests':[self._public(row) for row in self.entries()]}

    def row(self, identifier):
        row = next((value for value in self.entries() if value['id'] == identifier), None)
        if row is None:
            raise HTTPException(404, 'This highlight request is no longer in the review list.')
        return row

    def update(self, identifier, **value):
        with self.store.lock:
            updated = {**self.row(identifier), **value}
            commit(self.store, **{SETTING:[updated if row['id'] == identifier else row for row in self.entries()]})
        return updated

    async def request(self, viewer='Streamer', text='', event_id=None, *, actor=None, key=None):
        event_id = event_id or key
        viewer = actor or viewer or 'Viewer'
        if event_id:
            past = next((row for row in self.entries() if row.get('event_id') == event_id), None)
            if past:
                return self._public(past)
        if self.active or monotonic() - self.last_capture < CAPTURE_SPACING:
            raise HTTPException(409, 'A highlight is already in progress or was just requested. Give it a moment.')
        if self.state.obs.status != 'connected':
            raise HTTPException(409, 'Connect OBS and start its Replay Buffer before requesting a highlight.')
        if len(self.entries()) >= MAX_REQUESTS:
            raise HTTPException(409, 'The highlight review list is full. Dismiss an older request first.')
        identifier = new_id()
        row = {'id':identifier, 'viewer':' '.join(str(viewer).split())[:80], 'title':' '.join(str(text).split())[:80],
               'event_id':event_id, 'created_at':datetime.now(timezone.utc).isoformat(), 'source':None,
               'duration':None, 'status':'capturing', 'message':'Saving the lead-up from OBS Replay Buffer.', 'exports':{}}
        with self.store.lock:
            commit(self.store, **{SETTING:[row,*self.entries()]})
        self.active = identifier
        self.last_capture = monotonic()
        self.job = asyncio.create_task(self.capture(identifier), name='viewer-highlight-capture')
        return self._public(row)

    async def capture(self, identifier):
        try:
            saved = await open_replay(self.state, save=True)
            self.update(identifier, source=saved['id'], duration=saved['duration'], status='review',
                        message='Review the saved footage and choose what to export.')
        except HTTPException as problem:
            self.failed(identifier, str(problem.detail))
        except (OSError, RuntimeError, ValueError, KeyError):
            self.failed(identifier, 'OBS could not save or import this replay. Check the Replay Buffer and available storage.')
        finally:
            self.active = None

    def failed(self, identifier, message, *, capture=True):
        observe(self.store, level='warning', category='stream', event='viewer_highlight_failed', message=message)
        try:
            self.update(identifier, status='failed' if capture else 'review', message=message)
        except OSError:
            observe(self.store, level='warning', category='stream', event='viewer_highlight_storage_failed',
                    message='The highlight status could not be saved. Check workspace storage.')

    def start_export(self, identifier, value):
        row = self.row(identifier)
        if self.active:
            raise HTTPException(409, 'Wait for the current highlight capture or export to finish.')
        if row['status'] not in ('review','ready') or not row['source']:
            raise HTTPException(409, 'This request has no replay to export.')
        duration = row['duration']
        maximum = 15_000 if value.format == 'gif' else 45_000
        if (not isfinite(duration) or value.end_ms > round(duration*1000)+2
                or not 500 <= value.end_ms-value.start_ms <= maximum):
            raise HTTPException(422, f'Select a range from 0.5 to {maximum//1000} seconds within the recorded clip.')
        source, _ = get_source(self.store, row['source'])
        target = self.file(row, value.format)
        target.parent.mkdir(parents=True, exist_ok=True)
        self.update(identifier, status='rendering', message=f'Exporting the approved {value.format.upper()} range.')
        self.active = identifier
        self.cancel.clear()
        self.job = asyncio.create_task(self.export(row, value, source/'source.media', target), name='viewer-highlight-export')
        return self.snapshot()

    async def export(self, row, value, source, target):
        try:
            encode = encode_selection if value.format == 'mp4' else encode_gif
            await owned_thread(encode, source, target, value.start_ms, value.end_ms, self.cancel)
            item = {'start_ms':value.start_ms, 'end_ms':value.end_ms, 'bytes':target.stat().st_size,'revision':new_id()}
            self.update(row['id'], status='ready', message='Your clip is ready to download.', exports={**row['exports'],value.format:item})
        except (OSError, RuntimeError, ValueError, ImportCancelled, TimeoutError):
            self.failed(row['id'], 'Mymio could not export this clip. Check FFmpeg or choose a shorter range.', capture=False)
        finally:
            self.active = None

    def file(self, row, format):
        root = (self.store.root / 'viewer-highlights').resolve()
        path = root / f'{row["id"]}.{format}'
        if path.resolve() != path or not path.is_relative_to(self.store.root):
            raise HTTPException(409, 'The highlight file location is unavailable.')
        return path

    def dismiss(self, identifier):
        if self.active == identifier:
            raise HTTPException(409, 'Wait for this capture or export to finish before dismissing it.')
        with self.store.lock:
            self.row(identifier)
            commit(self.store, **{SETTING:[row for row in self.entries() if row['id'] != identifier]})
        return self.snapshot()

    async def close(self):
        self.cancel.set()
        if self.job is not None and not self.job.done():
            self.job.cancel()
            await asyncio.gather(self.job, return_exceptions=True)


@router.get('')
def status(request: Request):
    return JSONResponse(workstation(request).viewer_highlights.snapshot(), headers={'Cache-Control':'no-store'})


@router.post('', status_code=202)
async def request_current(request: Request):
    return await workstation(request, True).viewer_highlights.request()


@router.post('/{identifier}/export', status_code=202)
async def export(identifier: Identifier, value: Clip, request: Request):
    return workstation(request, True).viewer_highlights.start_export(identifier,value)


@router.get('/{identifier}/preview')
def preview(identifier: Identifier, request: Request):
    desk = workstation(request).viewer_highlights
    row = desk.row(identifier)
    if not row.get('source'):
        raise HTTPException(409, 'OBS is still preparing this replay.')
    folder, meta = get_source(desk.store, row['source'])
    extension = Path(meta.get('name') or '').suffix.casefold()
    media = {'.webm':'video/webm','.mkv':'video/x-matroska','.mov':'video/quicktime'}.get(extension,'video/mp4')
    return FileResponse(folder/'source.media', media_type=media, headers={'Cache-Control':'no-store'})


@router.get('/{identifier}/download/{format}')
def download(identifier: Identifier, format: Format, request: Request):
    desk = workstation(request).viewer_highlights
    row = desk.row(identifier)
    target = desk.file(row,format)
    if format not in row['exports'] or not target.is_file():
        raise HTTPException(404, 'Approve and export this format before downloading.')
    return FileResponse(target, media_type='video/mp4' if format == 'mp4' else 'image/gif',
                        filename=f'highlight-{identifier[:8]}.{format}', headers={'Cache-Control':'no-store'})


@router.delete('/{identifier}')
def dismiss(identifier: Identifier, request: Request):
    return workstation(request, True).viewer_highlights.dismiss(identifier)

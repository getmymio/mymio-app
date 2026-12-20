"""Plan, prepare and assemble long Revoice projects from bounded excerpts."""
from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from threading import Event, RLock
from typing import Literal
from uuid import UUID, uuid4, uuid5
import wave

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import Field, model_validator

from . import revoice_media as media
from .request_receipts import owned_thread
from .revoice_batch_comparison import original_response, original_timeline
from .revoice_export import check_timeline, picture_profile, verify_bundle
from .revoice_source_cache import download_batch_source
from .revoice_extension import (
    ACTIVE, ARTIFACT_TYPES, MAX_SPEAKER_PROFILES, DiarizationSettings, Identifier, ProjectSource, Strict, _bounded_filename,
    _check_stop, captions, host, looks_translated,
)
from .voice_import_files import atomic_json
from .voice_import_runtime import downloader_python
from .voice_import_source import ImportCancelled, inspect_youtube, now, youtube_url


router = APIRouter(prefix='/api/revoice/batches', tags=['Revoice'])
log = logging.getLogger(__name__)
MAX_BATCH_SECONDS = 4 * 60 * 60
MAX_EXCERPTS = 240
SRT_TIMES = re.compile(r'(\d{2}:\d{2}:\d{2},\d{3}) --> (\d{2}:\d{2}:\d{2},\d{3})')


class BatchSource(Strict):
    upload_id: Identifier | None = None
    youtube_url: str | None = Field(default=None, max_length=2048)
    start: float = Field(default=0, ge=0, lt=86400)
    end: float | None = Field(default=None, gt=0, le=86400)
    excerpt_seconds: int = Field(default=90, ge=30, le=media.MAX_EXCERPT)
    source_language: str = 'auto'
    target_language: str = 'en'
    expected_speakers: int | None = Field(default=None, ge=1, le=16, strict=True)
    speaker_profile_ids: list[Identifier] = Field(default_factory=list, max_length=MAX_SPEAKER_PROFILES)
    cleanup: Literal['standard', 'studio'] = 'standard'
    restoration: Literal['balanced', 'fast', 'off'] = 'balanced'
    diarizer: Literal['standard', 'detailed'] = 'standard'
    diarization_settings: DiarizationSettings = Field(default_factory=DiarizationSettings)
    editor_workflow: bool = Field(default=False, strict=True)
    auto_lipsync: bool = Field(default=False, strict=True)

    @model_validator(mode='after')
    def validate_source(self):
        test_source = self.model_dump(exclude={'start', 'end', 'excerpt_seconds'})
        normalized = ProjectSource(start=0, end=1, **test_source)
        self.youtube_url = normalized.youtube_url
        self.source_language = normalized.source_language
        if self.end is not None:
            plan_ranges(self.start, self.end, self.excerpt_seconds)
        return self


def plan_ranges(start, end, excerpt_seconds):
    """Keep adjacent ranges exact and redistribute a sub-second tail."""
    first, last = round(start * 1000), round(end * 1000)
    if not 310 <= last - first <= MAX_BATCH_SECONDS * 1000:
        raise ValueError('Choose a source range from 0.31 seconds to four hours.')
    width = excerpt_seconds * 1000
    points = list(range(first, last, width))
    if len(points) > MAX_EXCERPTS:
        raise ValueError('Increase the excerpt length so this project has at most 240 excerpts.')
    if len(points) > 1 and last - points[-1] < 310:
        points[-1] = last - 310
    return [(start / 1000, end / 1000) for start, end in zip(points, [*points[1:], last])]


def parse_srt(text, offset, duration):
    def seconds(stamp):
        hour, minute, second = stamp.replace(',', '.').split(':')
        minute, second = int(minute), float(second)
        if minute >= 60 or second >= 60:
            raise ValueError('Invalid subtitle time code.')
        return 3600 * int(hour) + 60 * minute + second

    text = text.strip()
    if not text:
        return
    # Older Revoice editors allowed empty lines inside visible subtitle text.
    # Recognize the start of the next numbered cue before splitting its body.
    for block in re.split(r'\n[ \t]*\n(?=\d+\n(?:[^\n]*-->|\d{2}:))', text):
        lines = block.splitlines()
        match = SRT_TIMES.fullmatch(lines[1]) if len(lines) >= 3 and lines[0].isdecimal() else None
        if not match:
            raise ValueError('Invalid subtitle time code.')
        start, end = seconds(match[1]), seconds(match[2])
        if start > end or start > duration + .001:
            raise ValueError('Subtitle time code is outside the excerpt.')
        body = '\n'.join(line.strip() for line in lines[2:] if line.strip())
        if start < min(duration, end) and body:
            yield {'start': start + offset, 'end': min(duration, end) + offset, 'text': body}


def prepared(project):
    return not project.get('preparation_incomplete') and bool(
        project.get('prepared_at') or project.get('latest_render') or project['status'] in ('ready', 'complete')
        or project['cues'] and project.get('active_action') not in ('prepare', 'autodub'))


def fully_dubbed(project):
    return bool(project.get('latest_render') and not project.get('unresolved_cues') and not timeline_changed(project))


def timeline_changed(project):
    revision = project.get('timeline_revision')
    if revision is None and not project.get('source', {}).get('editor_workflow'):
        return False
    rendered = project.get('timeline_rendered') or {}
    return bool(not rendered or revision != rendered.get('revision') or project.get('latest_render') != rendered.get('render'))


def export_source_revision(child, prefer_lipsync):
    render = child.get('latest_render')
    sync = child.get('latest_sync') or {}
    source = [render, sync.get('id') if prefer_lipsync and sync.get('render') == render else None]
    if child.get('timeline_revision') is not None:
        source.append(child['timeline_revision'])
    return source


def combined_cues(start, inputs):
    cues = []
    for item, _, _, subtitles in inputs:
        duration = item['end'] - item['start']
        try:
            cues.extend(parse_srt(subtitles.read_text('utf-8-sig'), item['start'] - start, duration))
        except (OSError, ValueError) as error:
            raise ValueError(f'Excerpt {item["index"]} subtitles could not be read. Render that excerpt again.') from error
    return cues


def reading_subtitle_cues(review, dubbed_cues):
    """Add available translations of original speech to a separate subtitle file."""
    if not review:
        return None
    available = {(round(cue['start'] * 1000), round(cue['end'] * 1000)) for cue in dubbed_cues}
    additional = []
    for excerpt in review['excerpts']:
        for cue in excerpt['cues']:
            if not looks_translated(cue['source_text'], cue['target_text']):
                continue
            start = max(excerpt['start'], cue['start']) - review['start']
            end = min(excerpt['end'], cue['end']) - review['start']
            span = (round(start * 1000), round(end * 1000))
            if span[0] < span[1] and span not in available:
                additional.append({'start': start, 'end': end, 'text': cue['target_text']})
                available.add(span)
    if additional:
        return sorted([*dubbed_cues, *additional], key=lambda cue: (cue['start'], cue['end']))
    return None


class RevoiceBatches:
    def __init__(self, service):
        self.service = service
        self.root = service.root / 'batches'
        self.lock = RLock()
        self.prepare_slot = asyncio.Lock()
        self.tasks = {}
        self.manual_stops = set()
        self.closing = False
        self.before_excerpt = None

    def folder(self, identifier):
        path = self.root / identifier
        if not re.fullmatch(r'[a-f0-9]{32}', identifier) or not path.resolve().is_relative_to(self.root.resolve()):
            raise HTTPException(404, 'This Revoice batch is unavailable.')
        return path

    def write(self, row, **changes):
        with self.lock:
            if row['id'] in self.manual_stops:
                changes['resume_on_start'] = False
            row.update(changes, updated_at=now())
            atomic_json(self.folder(row['id']) / 'batch.json', row)

    def batch(self, identifier):
        path = _bounded_filename(self.folder(identifier) / 'batch.json', self.root)
        with self.lock:
            row = json.loads(path.read_text('utf-8'))
            if row['status'] in ACTIVE and identifier not in self.tasks:
                row.update(status='cancelled', error='Mymio stopped while working. Resume to reuse the completed excerpts.')
            return row

    def listing(self):
        paths = self.root.glob('*/batch.json')
        rows = (self.batch(path.parent.name) for path in sorted(paths, key=lambda p: p.stat().st_mtime_ns, reverse=True)[:30])
        return [{key: row[key] for key in ('id', 'name', 'start', 'end', 'status')} for row in rows]

    def project_or_none(self, identifier):
        try:
            return self.service.project(identifier)
        except HTTPException as error:
            if error.status_code == 404:
                return None
            raise

    def rendered_assets(self, child, prefer_lipsync):
        serial = child.get('latest_render')
        if not serial:
            return None, None, None
        audio = self.service.asset(child, 'mix-' + serial) or self.service.asset(child, 'dub-' + serial)
        subtitles = self.service.asset(child, 'subtitles-' + serial)
        sync = child.get('latest_sync') or {}
        video = None
        if prefer_lipsync and sync.get('render') == serial:
            try:
                video = self.service.asset(child, sync['id'])
            except HTTPException as error:
                if error.status_code != 404:
                    raise
        return audio, video or self.service.asset(child, 'video-' + serial), subtitles

    def checked_dub(self, child):
        return fully_dubbed(child) and self.checked_preview(child)

    def checked_preview(self, child):
        if not child.get('latest_render'):
            return False
        try:
            audio, video, subtitles = self.rendered_assets(child, False)
            return bool(audio and subtitles and (video or not self.service.asset(child, 'picture')))
        except HTTPException as error:
            if error.status_code == 404:
                return False
            raise

    def public(self, row):
        excerpts = []
        original_comparison = bool(row['excerpts'] and any(item['id'] == 'audio' for item in row['artifacts']))
        export_sources = row.get('export_sources')
        export_current = None if export_sources is None else True
        for item in row['excerpts']:
            child = self.project_or_none(item['id'])
            if original_comparison and (not child or not self.service.checkpoint(child, 'original')):
                original_comparison = False
            result = {**item, 'status': 'planned', 'progress': 0}
            if child:
                result.update({key: child.get(key) for key in ('status', 'stage', 'progress', 'error', 'translation')})
                result.update(cue_count=len(child['cues']), speaker_count=len(child['speakers']),
                              prepared=prepared(child),
                              preparation_incomplete=bool(child.get('preparation_incomplete')),
                              rendered=bool(child.get('latest_render')),
                              fully_dubbed=self.checked_dub(child), exportable=self.checked_preview(child) and not timeline_changed(child),
                              timeline_needs_render=timeline_changed(child),
                              dubbed_cues=len(child['dubbed_cues']) if 'dubbed_cues' in child else None,
                              unresolved_cues=child.get('unresolved_cues', 0),
                              draft_review_required=bool(child.get('draft_review_required')),
                              lip_synced=bool(child.get('latest_sync') and
                                              child['latest_sync'].get('render') == child.get('latest_render')))
            if export_current and (not child or export_sources.get(item['id']) !=
                                   export_source_revision(child, row.get('export_prefers_lipsync', True))):
                export_current = False
            excerpts.append(result)
        return {**{key: value for key, value in row.items() if key not in ('draft_voice_pool', 'export_sources')},
                'excerpts': excerpts, 'export_current': export_current, 'original_comparison': original_comparison,
                'prepared': sum(bool(item.get('prepared')) for item in excerpts),
                'rendered': sum(bool(item.get('rendered')) for item in excerpts),
                'complete_dubs': sum(bool(item.get('fully_dubbed')) for item in excerpts),
                'review_cues': sum(item.get('unresolved_cues', 0) for item in excerpts),
                'exportable': all(item.get('exportable') for item in excerpts),
                'artifacts': [{key: value for key, value in item.items() if key != 'path'} for item in row['artifacts']]}

    async def create(self, payload):
        if payload.upload_id:
            metadata = await owned_thread(self.service.upload, payload.upload_id)
        elif payload.end is None:
            try:
                metadata = await owned_thread(inspect_youtube, downloader_python(self.service.store), payload.youtube_url)
            except (ValueError, RuntimeError) as error:
                raise HTTPException(422, str(error)) from error
        else:
            metadata = {'duration': payload.end, 'title': 'YouTube video'}
        end = metadata['duration'] if payload.end is None else payload.end
        if end > metadata['duration'] + .05:
            raise HTTPException(422, 'The selected range goes past the end of the source.')
        try:
            ranges = plan_ranges(payload.start, min(end, metadata['duration']), payload.excerpt_seconds)
        except ValueError as error:
            raise HTTPException(422, str(error)) from error
        identifier = uuid4().hex
        source = payload.model_dump(exclude={'start', 'end', 'excerpt_seconds'})
        name = metadata.get('name') or metadata.get('title') or 'Revoice project'
        row = {'id': identifier, 'name': name, 'source': source, 'start': ranges[0][0], 'end': ranges[-1][1],
               'status': 'planned', 'stage': 'Ready to prepare excerpts', 'progress': 0, 'created_at': now(),
               'artifacts': [], 'error': None,
               'excerpts': [{'id': uuid5(UUID(hex=identifier), str(index)).hex, 'index': index, 'start': start, 'end': end}
                            for index, (start, end) in enumerate(ranges, 1)]}
        if payload.youtube_url and payload.end is None and len(ranges) > 1 and ranges[0][0] <= .1 * end:
            row['source_cache_status'] = 'pending'
        await owned_thread(self.write, row)
        return self.public(row)

    async def cache_source(self, row, stop):
        if row.get('source_cache_status') not in ('pending', 'downloading', 'ready'):
            return
        try:
            cached = await owned_thread(self.service.upload, row['id'])
        except (HTTPException, OSError, ValueError):
            cached = None
        video_id = youtube_url(row['source']['youtube_url'])[1]
        if (cached and cached.get('youtube_video_id') == video_id and cached.get('has_video')
                and isinstance(cached.get('duration'), (float, int)) and cached['duration'] + .1 >= row['end']):
            if row['source_cache_status'] != 'ready':
                self.write(row, source_cache_status='ready')
            return
        self.write(row, status='running', stage='Downloading the original video once for all excerpts',
                   source_cache_status='downloading')
        try:
            await owned_thread(download_batch_source, self.service.store, row, self.service.root / 'uploads' / row['id'], stop)
        except ImportCancelled:
            raise
        except (ValueError, OSError, RuntimeError) as error:
            _check_stop(stop)
            log.info('Revoice batch %s will acquire timed excerpts (%s).', row['id'], type(error).__name__)
            self.write(row, source_cache_status='excerpt-fallback', stage='Acquiring individual excerpts')
        else:
            self.write(row, source_cache_status='ready')

    def child(self, row, item):
        if project := self.project_or_none(item['id']):
            if (row.get('source_cache_status') == 'ready' and not project.get('source_cache_id')
                    and project['id'] not in self.service.tasks):
                self.service.write(project, source_cache_id=row['id'])
            return project
        source = ProjectSource(**row['source'], start=item['start'], end=item['end'])
        project = {'id': item['id'], 'name': f'{row["name"]} · excerpt {item["index"]}',
                   'duration': round(item['end'] - item['start'], 6), 'source': source.model_dump(),
                   'status': 'planned', 'stage': '', 'progress': 0, 'created_at': now(),
                   'cues': [], 'speakers': [], 'artifacts': []}
        if row.get('source_cache_status') == 'ready':
            project['source_cache_id'] = row['id']
        self.service.write(project)
        return project

    def queue(self, row, action, *args):
        identifier = row['id']
        if identifier in self.tasks:
            raise HTTPException(409, 'This Revoice batch already has work in progress.')
        if self.closing:
            raise HTTPException(409, 'Mymio is closing. Reopen it to continue this project.')
        stop = Event()
        settings = {'retry_existing': args[0]} if action == 'autodub' else {}
        self.write(row, status='queued', stage='Waiting for local processing', progress=0, error=None,
                   active_excerpt=None, active_action=action, resume_on_start=action == 'autodub', **settings)
        task = asyncio.create_task(self.run(row, action, stop, *args))
        self.tasks[identifier] = task, stop
        task.add_done_callback(lambda current: self.release(identifier, current))
        return self.public(row)

    def release(self, identifier, task):
        with self.lock:
            if (self.tasks.get(identifier) or (None,))[0] is task:
                self.tasks.pop(identifier, None)
                self.manual_stops.discard(identifier)

    def cancel(self, identifier):
        with self.lock:
            row = self.batch(identifier)
            if running := self.tasks.get(identifier):
                self.manual_stops.add(identifier)
                self.write(row, resume_on_start=False)
                running[1].set()
        return self.public(row)

    async def run(self, row, action, stop, *args):
        from .observability import operation

        try:
            with operation(self.service.store, 'media', 'Revoice long project ' + action, row['id']):
                await getattr(self, action)(row, stop, *args)
        except (asyncio.CancelledError, ImportCancelled):
            resume = self.closing and action == 'autodub' and self.batch(row['id']).get('resume_on_start', False)
            self.write(row, status='cancelled', active_excerpt=None, resume_on_start=resume,
                       error=('Completed excerpts are saved. Automatic processing resumes when Mymio opens.'
                              if resume else 'Stopped. Completed excerpts are saved.'))
        except Exception as error:
            log.exception('Revoice batch %s failed during %s', row['id'], row['stage'])
            message = str(getattr(error, 'detail', error)) if isinstance(error, (ValueError, HTTPException)) else ''
            self.write(row, status='failed', active_excerpt=None, resume_on_start=False,
                       error=message[:600] or 'This stage could not finish. Check the local tools and try again.')

    async def close(self):
        self.closing = True
        tasks = list(self.tasks.values())
        for _, stop in tasks:
            stop.set()
        if tasks:
            await asyncio.gather(*(task for task, _ in tasks), return_exceptions=True)

    async def recover(self):
        paths = await owned_thread(lambda: sorted(self.root.glob('*/batch.json')))
        for path in paths:
            try:
                row = await owned_thread(self.batch, path.parent.name)
            except (OSError, ValueError, KeyError, HTTPException):
                log.warning('Revoice skipped a damaged long project during startup.')
                continue
            if (row['status'] == 'cancelled' and row.get('resume_on_start') and
                    row.get('active_action') == 'autodub' and row['id'] not in self.tasks):
                self.queue(row, 'autodub', bool(row.get('retry_existing')))

    def carry_voice_references(self, row, project):
        pool = row.get('draft_voice_pool', {})
        sources = {item['speaker_id']: item for item in project.get('speaker_references', [])
                   if item['speaker_id'] not in project.get('draft_voice_pool', {})}
        available = {}
        for key, profile in pool.items():
            reference = profile.get('_revoice_reference', {})
            try:
                path = _bounded_filename(Path(reference['path']), self.service.root)
            except (KeyError, HTTPException):
                continue
            available[key] = profile
            sources.setdefault(key, {'speaker_id': key, 'path': str(path)})
        self.service.write(project, batch_id=row['id'], draft_voice_pool=available, speaker_references=list(sources.values()))

    def collect_voice_references(self, row, project):
        pool = dict(row.get('draft_voice_pool', {}))
        for reference, profile in project.get('draft_voice_receipts', {}).items():
            if len(pool) >= 16:
                break
            pool.setdefault(reference, profile)
        if pool != row.get('draft_voice_pool', {}):
            self.write(row, draft_voice_pool=pool)

    async def process_excerpts(self, row, stop, action, finished, progress_end):
        while self.prepare_slot.locked():
            _check_stop(stop)
            await asyncio.sleep(.25)
        async with self.prepare_slot:
            checked_source_cache = False
            incomplete = []
            total = len(row['excerpts'])
            label = 'Preparing' if action == 'prepare' else 'Drafting'
            for item in row['excerpts']:
                _check_stop(stop)
                project = self.child(row, item)
                identifier, index = project['id'], item['index']
                if finished(project):
                    if action == 'autodub':
                        self.collect_voice_references(row, project)
                    continue
                self.write(row, status='running', stage=f'{label} excerpt {index} of {total}',
                           progress=round(progress_end * (index - 1) / total), active_excerpt=identifier)
                while True:
                    while len(self.service.tasks) >= 8 or identifier in self.service.tasks:
                        _check_stop(stop)
                        await asyncio.sleep(.25)
                    project = self.child(row, item)
                    if (finished(project) or checked_source_cache or
                            row.get('source_cache_status') not in ('pending', 'downloading', 'ready')):
                        break
                    missing_picture = (any(asset['id'] == 'picture' for asset in project['artifacts']) and
                                       self.service.checkpoint(project, 'picture') is None)
                    if self.service.checkpoint(project, 'original') is not None and not missing_picture:
                        break
                    await self.cache_source(row, stop)
                    checked_source_cache = True
                    _check_stop(stop)
                    self.write(row, stage=f'{label} excerpt {index} of {total}')
                if finished(project):
                    if action == 'autodub':
                        self.collect_voice_references(row, project)
                    continue
                if self.before_excerpt is not None:
                    await self.before_excerpt(project, stop)
                    _check_stop(stop)
                    project = self.service.project(identifier)
                if action == 'autodub':
                    self.carry_voice_references(row, project)
                self.service.queue(project, action)
                task, child_stop = self.service.tasks[identifier]
                while not task.done():
                    if stop.is_set():
                        child_stop.set()
                    await asyncio.wait((task,), timeout=.25)
                _check_stop(stop)
                result = self.service.project(identifier)
                if action == 'autodub':
                    self.collect_voice_references(row, result)
                if not finished(result):
                    incomplete.append(index)
        return incomplete

    async def prepare(self, row, stop):
        failed = await self.process_excerpts(row, stop, 'prepare', prepared, 100)
        total = len(row['excerpts'])
        self.write(row, status='partial' if failed else 'review', active_excerpt=None, progress=100,
                   stage='Some excerpts need a retry' if failed else 'Review and render the prepared excerpts',
                   error=f'{len(failed)} of {total} excerpts did not finish. Resume to retry them.' if failed else None)

    async def autodub(self, row, stop, retry_existing=True):
        def finished(project):
            sync = project.get('automatic_lipsync_status') or {}
            if (sync.get('render') == project.get('latest_render') and
                    sync.get('state') in ('pending', 'running')):
                return False
            return self.checked_dub(project) if retry_existing else self.checked_preview(project)

        await self.process_excerpts(row, stop, 'autodub', finished, 90)
        _check_stop(stop)
        missing = [item['index'] for item in row['excerpts']
                   if not self.checked_preview(self.service.project(item['id']))]
        if missing:
            section = 'excerpt needs' if len(missing) == 1 else 'excerpts need'
            self.write(row, status='partial', active_excerpt=None, progress=100, stage='Some excerpts could not be prepared',
                       resume_on_start=False, error=f'{len(missing)} {section} source media before the full draft can be assembled.')
            return
        revisions = {}
        inputs = await owned_thread(self.export_inputs, row, True, revisions=revisions)
        await self.export(row, stop, inputs, revisions, True, draft=True)

    def export_inputs(self, row, prefer_lipsync, *, require_complete=False, revisions=None):
        prepared = []
        for item in row['excerpts']:
            child = self.project_or_none(item['id'])
            if not child or not child.get('latest_render'):
                raise HTTPException(409, f'Render excerpt {item["index"]} before exporting the whole project.')
            if any(abs(child['source'][key] - item[key]) > 1e-6 for key in ('start', 'end')):
                raise HTTPException(409, f'Excerpt {item["index"]} covers a different range. Render it again before exporting.')
            if timeline_changed(child):
                raise HTTPException(409, f'Render the latest audio timeline in excerpt {item["index"]} before exporting.')
            if require_complete and not fully_dubbed(child):
                raise HTTPException(409, f'Review unresolved dialogue in excerpt {item["index"]} before exporting.')
            try:
                audio, video, subtitles = self.rendered_assets(child, prefer_lipsync)
            except HTTPException as error:
                if error.status_code != 404:
                    raise
                raise HTTPException(409, f'Excerpt {item["index"]} is missing a rendered file. Render it again.') from error
            if not audio or not subtitles:
                raise HTTPException(409, f'Excerpt {item["index"]} is missing its rendered audio or subtitles. Render it again.')
            if require_complete and video is None and self.service.asset(child, 'picture') is not None:
                raise HTTPException(409, f'Render the missing video for excerpt {item["index"]} before exporting.')
            prepared.append((item, audio, video, subtitles))
            if revisions is not None:
                revisions[item['id']] = export_source_revision(child, prefer_lipsync)
        if any(video for _, _, video, _ in prepared) and not all(video for _, _, video, _ in prepared):
            raise HTTPException(409, 'Some excerpts are missing video. Render those excerpts again.')
        return prepared

    def review_report(self, row):
        excerpts = []
        for item in row['excerpts']:
            child = self.service.project(item['id'])
            cues = {cue['id']: cue for cue in child['cues'] if 'id' in cue}
            warnings = []
            for warning in child.get('draft_warnings', []):
                cue = cues.get(warning['cue_id'], {})
                warnings.append({**warning, 'start': round(item['start'] + cue.get('start', 0), 3),
                                 'end': round(item['start'] + cue.get('end', 0), 3),
                                 'source_text': cue.get('source_text', ''), 'target_text': cue.get('target_text', '')})
            excerpts.append({'index': item['index'], 'start': item['start'], 'end': item['end'],
                             'retained_for_review': child.get('unresolved_cues', 0), 'cues': warnings,
                             'processing_notes': child.get('processing_notes', []),
                             'automatic_lipsync': child.get('automatic_lipsync_status')})
        return {'name': row['name'], 'start': row['start'], 'end': row['end'],
                'target_language': row['source']['target_language'], 'excerpts': excerpts,
                'retained_for_review': sum(item['retained_for_review'] for item in excerpts)}

    async def export(self, row, stop, inputs, revisions=None, prefer_lipsync=True, *, draft=False):
        initial = 90 if draft else 0
        self.write(row, status='running', stage='Joining rendered excerpts', active_excerpt=None, progress=initial + 1)
        folder = self.folder(row['id'])
        previous = {str(Path(item['path']).parent) for item in row['artifacts']}
        with TemporaryDirectory(prefix='export-', dir=folder) as directory:
            work = Path(directory) / 'files'
            work.mkdir()
            outputs = await owned_thread(self.join, row, stop, inputs, work, initial=initial)
            review = None
            if draft:
                review = await owned_thread(self.review_report, row)
                await owned_thread(atomic_json, work / 'review.json', review)
                outputs.append(('review', 'review.json', 'Dialogue and processing review'))
            cues = await owned_thread(combined_cues, row['start'], inputs)
            reading = reading_subtitle_cues(review, cues)
            if reading is not None:
                (work / 'reading.srt').write_text(captions(reading, 'text'), 'utf-8', newline='\n')
                outputs.append(('reading-subtitles', 'reading.srt', 'Reading subtitles including undubbed speech'))
            self.write(row, stage='Verifying the combined export', progress=99)
            verification = await owned_thread(verify_bundle, row, stop, inputs, work, cues, review, reading)
            await owned_thread(atomic_json, work / 'verification.json', verification)
            outputs.append(('verification', 'verification.json', 'Export verification'))
            revision = 'render-' + uuid4().hex
            artifacts = [{'id': key, 'path': f'{revision}/{filename}', 'label': label,
                          'url': f'/api/revoice/batches/{row["id"]}/artifacts/{key}'}
                         for key, filename, label in outputs]
            if draft:
                for item in artifacts:
                    item['label'] = {'video': 'Full draft video', 'audio': 'Full draft audio',
                                     'subtitles': 'Draft translated subtitles'}.get(item['id'], item['label'])
            review_export = bool(review and (review['retained_for_review'] or
                                             any(item['processing_notes'] for item in review['excerpts'])))
            # Timeline edits and artifact updates use the same project lock.
            # Publish from a copy so a failed manifest write leaves the previous
            # downloads intact when the queue records its failure.
            with self.service.lock:
                if revisions is not None:
                    current = {item['id']: export_source_revision(self.service.project(item['id']), prefer_lipsync)
                               for item in row['excerpts']}
                    if current != revisions:
                        raise ValueError('An excerpt changed while exporting. Export the latest dubs to include it.')
                _check_stop(stop)
                published = dict(row)
                destination = folder / revision
                work.rename(destination)
                try:
                    self.write(published, status='complete', stage='Full draft ready for review' if draft else 'Full project ready',
                               progress=100, artifacts=artifacts, draft_export=draft, review_export=review_export,
                               resume_on_start=False, verified_export=True, export_revision=revision,
                               export_sources=revisions, export_prefers_lipsync=prefer_lipsync)
                except BaseException:
                    destination.rename(work)
                    raise
                row.update(published)
            # Retain the published revision until its replacement is ready.
            for name in previous:
                if re.fullmatch(r'render-[a-f0-9]{32}', name) and (old := folder / name).is_dir() and not old.is_symlink():
                    for path in old.iterdir():
                        if path.is_file() and path.name in ('project.wav', 'project.mp4', 'project.srt', 'reading.srt',
                                                           'review.json', 'verification.json'):
                            try:
                                path.unlink()
                            except OSError:
                                log.debug('An older Revoice export is still in use.', exc_info=True)
                    try:
                        if not any(old.iterdir()):
                            old.rmdir()
                    except OSError:
                        log.debug('An older Revoice export folder is still in use.', exc_info=True)

    def join(self, row, stop, inputs, work, *, initial=0):
        check_timeline(row, inputs)
        audio_output = work / 'project.wav'
        video_segments = []
        has_video = inputs[0][2] is not None
        if has_video:
            picture = media.inspect_source(inputs[0][2])
            width, height, frame_rate = picture_profile(picture)
        with wave.open(str(audio_output), 'wb') as target:
            target.setparams((2, 2, media.SAMPLE_RATE, 0, 'NONE', ''))
            for item, audio, video, _ in inputs:
                _check_stop(stop)
                offset, end = item['start'] - row['start'], item['end'] - row['start']
                duration = end - offset
                count = round(end * media.SAMPLE_RATE) - round(offset * media.SAMPLE_RATE)
                with wave.open(str(audio), 'rb') as original:
                    if (original.getnchannels(), original.getsampwidth(), original.getframerate()) != (2, 2, media.SAMPLE_RATE):
                        raise ValueError(f'Excerpt {item["index"]} needs to be rendered again in the current audio format.')
                    while count:
                        _check_stop(stop)
                        block = min(count, 24_000)
                        target.writeframesraw(original.readframes(block).ljust(4 * block, b'\x00'))
                        count -= block
                if video:
                    picture = media.inspect_source(video)
                    if abs(picture['duration'] - duration) > .12:
                        raise ValueError(f'Excerpt {item["index"]} video does not match its range. Render that excerpt again.')
                    segment = work / f'video-{item["index"]:04d}.mp4'
                    frames = round(end * frame_rate) - round(offset * frame_rate)
                    filters = (f'scale={width}:{height}:force_original_aspect_ratio=decrease,'
                               f'pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={frame_rate}:start_time=0,'
                               f'tpad=stop_mode=clone:stop_duration={duration:.6f}')
                    media.ffmpeg([*media.input_file(video), '-map', '0:v:0', '-an', '-vf', filters, '-frames:v', str(frames),
                                  '-c:v', 'libx264', '-threads', '4', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', segment],
                                 stop, timeout=max(120, int(duration * 4)))
                    video_segments.append((segment, frames / frame_rate))
                self.write(row, stage=f'Joined excerpt {item["index"]} of {len(inputs)}',
                           progress=round(initial + (100 - initial) * (.01 + .89 * item['index'] / len(inputs))))
        (work / 'project.srt').write_text(captions(combined_cues(row['start'], inputs), 'text'), 'utf-8', newline='\n')
        outputs = [('audio', 'project.wav', 'Full dubbed audio'), ('subtitles', 'project.srt', 'Full translated subtitles')]
        if video_segments:
            timeline = work / 'video.ffconcat'
            timeline.write_text('ffconcat version 1.0\n' + ''.join(
                f'file {segment.name}\nduration {float(duration):.9f}\n' for segment, duration in video_segments), 'ascii')
            self.write(row, stage='Saving the full video', progress=round(initial + .93 * (100 - initial)))
            media.ffmpeg(['-f', 'concat', '-safe', '1', *media.input_file(timeline), *media.input_file(audio_output),
                          '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
                          '-movflags', '+faststart', work / 'project.mp4'], stop,
                         timeout=max(300, int((row['end'] - row['start']) * 2)))
            for segment, _ in video_segments:
                segment.unlink()
            timeline.unlink()
            outputs.insert(0, ('video', 'project.mp4', 'Full dubbed video'))
        return outputs


def batch_host(request, *, changing=False):
    host(request, changing=changing)
    return request.app.state.revoice_batches


@router.get('')
async def batches(request: Request):
    service = batch_host(request)
    return await owned_thread(service.listing)


@router.get('/{identifier}')
async def batch(identifier: str, request: Request):
    service = batch_host(request)
    return await owned_thread(lambda: service.public(service.batch(identifier)))


@router.post('', status_code=201)
async def create_batch(payload: BatchSource, request: Request):
    return await batch_host(request, changing=True).create(payload)


@router.post('/{identifier}/prepare', status_code=202)
async def prepare_batch(identifier: str, request: Request):
    service = batch_host(request, changing=True)
    return service.queue(service.batch(identifier), 'prepare')


@router.post('/{identifier}/autodub', status_code=202)
async def autodub_batch(identifier: str, request: Request, retry_existing: bool | None = None):
    service = batch_host(request, changing=True)
    row = service.batch(identifier)
    if row['source'].get('editor_workflow'):
        raise HTTPException(409, 'Review and render each excerpt in its audio editor.')
    if retry_existing is None:
        retry_existing = (row['status'] == 'complete' or
                          row.get('active_action') == 'autodub' and bool(row.get('retry_existing')))
    return service.queue(row, 'autodub', retry_existing)


@router.post('/{identifier}/cancel', status_code=202)
async def cancel_batch(identifier: str, request: Request):
    return batch_host(request, changing=True).cancel(identifier)


@router.post('/{identifier}/export', status_code=202)
async def export_batch(identifier: str, request: Request, prefer_lipsync: bool = True):
    service = batch_host(request, changing=True)
    if identifier in service.tasks:
        raise HTTPException(409, 'This Revoice batch already has work in progress.')
    row = service.batch(identifier)
    revisions = {}
    inputs = await owned_thread(service.export_inputs, row, prefer_lipsync, require_complete=True, revisions=revisions)
    latest = service.batch(identifier)
    return service.queue(latest, 'export', inputs, revisions, prefer_lipsync)


@router.get('/{identifier}/artifacts/{key}')
async def batch_artifact(identifier: str, key: str, request: Request, revision: str | None = None):
    service = batch_host(request)
    row = service.batch(identifier)
    if revision is not None and revision != row.get('export_revision'):
        raise HTTPException(409, 'An updated export is available. Open the latest download from the full project.')
    item = next((item for item in row['artifacts'] if item['id'] == key), None)
    if item is None:
        raise HTTPException(404, 'This Revoice export is unavailable.')
    folder = service.folder(identifier)
    path = _bounded_filename(folder / item['path'], folder)
    return FileResponse(path, media_type=ARTIFACT_TYPES[path.suffix], filename=path.name)


@router.get('/{identifier}/comparison/original')
@router.head('/{identifier}/comparison/original', include_in_schema=False)
async def batch_original_comparison(identifier: str, request: Request):
    service = batch_host(request)
    row = await owned_thread(service.batch, identifier)
    if not any(item['id'] == 'audio' for item in row['artifacts']):
        raise HTTPException(409, 'Export the full translated project before comparing its audio.')
    sources = await owned_thread(original_timeline, service, row)
    return original_response(request, sources)

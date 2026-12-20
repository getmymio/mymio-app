"""Non-destructive, revisioned Revoice timeline and focused analysis endpoints."""

from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse
from pydantic import Field, model_validator

from . import revoice_media as media, revoice_scene_separator
from .audio_hardware import threads_for
from .request_receipts import fingerprint, owned_thread
from .revoice_extension import ACTIVE, Identifier, Strict, _bounded_filename, _check_stop, host
from .voice_import_files import atomic_json
from .voice_import_models import model_ready
from .voice_import_runtime import runtime_installed, runtime_python
from .voice_import_source import ImportCancelled, run_process


router = APIRouter(prefix='/api/revoice/projects/{identifier}/timeline', tags=['Revoice timeline'])
log = logging.getLogger(__name__)
MAX_TRACKS = 32
MAX_REGIONS = 900
MAX_LINES = 720
MAX_MASKS = 160
MIN_REGION = 1 / media.SAMPLE_RATE


class Track(Strict):
    id: Identifier
    name: str = Field(min_length=1, max_length=80)
    kind: Literal['dialogue', 'unassigned', 'background'] = 'dialogue'
    profile_id: Identifier | None = None
    muted: bool = False
    hidden: bool = False
    gain_db: float = Field(default=0, ge=-36, le=12)


class Line(Strict):
    id: Identifier
    track_id: Identifier
    source_text: str = Field(default='', max_length=1000)
    target_text: str = Field(default='', max_length=1000)
    keep_original: bool = False


class Timing(Strict):
    start: float = Field(ge=0, le=media.MAX_EXCERPT)
    end: float = Field(gt=0, le=media.MAX_EXCERPT)

    @model_validator(mode='after')
    def time_order(self):
        if self.end - self.start < MIN_REGION:
            raise ValueError('Choose a time range with an end after its start.')
        return self


class Region(Timing):
    id: Identifier
    track_id: Identifier
    artifact_id: Identifier | None = None
    source_start: float = Field(default=0, ge=0, le=media.MAX_EXCERPT)
    muted: bool = False
    lines: list[Line] = Field(default_factory=list, max_length=12)


class TimelineMask(Timing):
    id: Identifier
    track_id: Identifier
    action: Literal['mute', 'remove', 'move', 'gain', 'fade-in', 'fade-out', 'lowpass', 'highpass']
    target_track_id: Identifier | None = None
    gain_db: float = Field(default=0, ge=-36, le=12)
    frequency: float = Field(default=1000, ge=20, le=20_000)

    @model_validator(mode='after')
    def destination(self):
        if self.action == 'move':
            if not self.target_track_id or self.target_track_id == self.track_id:
                raise ValueError('Choose a different track for the moved audio.')
        elif self.target_track_id:
            raise ValueError('Only a move mask can have a destination track.')
        return self


class Timeline(Strict):
    revision: int = Field(ge=0, strict=True)
    reviewed: bool = False
    tracks: list[Track] = Field(max_length=MAX_TRACKS)
    regions: list[Region] = Field(max_length=MAX_REGIONS)
    masks: list[TimelineMask] = Field(default_factory=list, max_length=MAX_MASKS)

    @model_validator(mode='after')
    def valid_references(self):
        lines = [line for region in self.regions for line in region.lines]
        if len(lines) > MAX_LINES:
            raise ValueError('This timeline has too many speech lines. Work in a shorter excerpt.')
        for group in (self.tracks, self.regions, self.masks, lines):
            if len({item.id for item in group}) != len(group):
                raise ValueError('Track, region, line and mask IDs must be unique within each group.')
        tracks = {track.id for track in self.tracks}
        assigned = {item.track_id for item in [*self.regions, *self.masks, *lines]}
        assigned.update(mask.target_track_id for mask in self.masks if mask.target_track_id)
        if assigned - tracks:
            raise ValueError('A region, line or mask points to a missing track.')
        return self


class SplitSelection(Timing):
    revision: int = Field(ge=0, strict=True)
    region_id: Identifier | None = None
    expected_speakers: int | None = Field(default=None, ge=1, le=12, strict=True)


class CompareTrack(Strict):
    revision: int = Field(ge=0, strict=True)


def _timeline_path(service, row):
    return service.folder(row['id']) / 'timeline.json'


def source_artifacts(row):
    source_ids = {'original', 'levelled', 'isolated', 'cleaned', 'background'}
    return {item['id']: item for item in row['artifacts'] if item.get('kind') == 'audio' and
            (item['id'] in source_ids or item.get('stage') in ('Speaker tracks', 'Timeline separation', 'Timeline audio tools'))}


def _seed_timeline(row):
    duration = row['duration']
    artifacts = source_artifacts(row)
    dialogue = next((key for key in ('levelled', 'cleaned', 'isolated', 'original') if key in artifacts), None)
    tracks, regions = {}, []
    speakers = {speaker['id']: speaker for speaker in row['speakers']}
    unassigned = 'unassigned'

    def speaker_track(identifier):
        if identifier not in tracks:
            speaker = speakers.get(identifier, {})
            shared = identifier == unassigned
            tracks[identifier] = Track(id=identifier, kind='unassigned' if shared else 'dialogue',
                                       name=speaker.get('label') or ('Unassigned or overlapping speech' if shared else 'Speaker'),
                                       profile_id=None if shared else speaker.get('profile_id'))
        return tracks[identifier]

    cursor = 0.
    gaps = []
    for cue in sorted(row['cues'], key=lambda item: item['start']):
        start, end = max(cursor, float(cue['start'])), min(duration, float(cue['end']))
        if end - start < MIN_REGION:
            continue
        if start - cursor >= MIN_REGION:
            gaps.append((cursor, start))
        track = speaker_track(cue['speaker'])
        scoped = artifacts.get(track.id + '-track', {})
        source = scoped['id'] if any(left <= start + .00002 and right >= end - .00002
                                    for left, right in scoped.get('regions', [])) else dialogue
        regions.append(Region(id=cue['id'], track_id=track.id, artifact_id=source, source_start=start,
                              start=start, end=end, lines=[Line(id=cue['id'], track_id=track.id,
                                  source_text=cue.get('source_text', ''), target_text=cue.get('target_text', ''),
                                  keep_original=cue.get('keep_original', False))]))
        cursor = end
    if duration - cursor >= MIN_REGION:
        gaps.append((cursor, duration))

    if dialogue and not row.get('prepared_at') and not regions:
        track = speaker_track(unassigned)
        regions.append(Region(id='editor-source', track_id=track.id, artifact_id=dialogue,
                              start=0, end=duration))
    elif gaps and dialogue:
        room = Track(id='editor-room', name='Room tone', kind='background', hidden=True)
        tracks[room.id] = room
        overlaps = _merged_overlaps(row.get('overlaps', []))
        for start, end in gaps:
            for left, right, shared in _partition_gap(start, end, overlaps):
                if right - left < MIN_REGION:
                    continue
                lane = speaker_track(unassigned) if shared else room
                regions.append(Region(id=f'editor-gap-{len(regions) + 1}', track_id=lane.id, artifact_id=dialogue,
                                      source_start=left, start=left, end=right))
    if 'background' in artifacts:
        track = Track(id='editor-backing', name='Original background', kind='background', gain_db=-9.9)
        tracks[track.id] = track
        regions.append(Region(id='editor-background', track_id=track.id, artifact_id='background', start=0, end=duration))
    return Timeline(revision=0, tracks=list(tracks.values()), regions=regions)


def _merged_overlaps(overlaps):
    merged = []
    for left, right in sorted((item['start'], item['end']) for item in overlaps):
        if merged and left <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], right))
        else:
            merged.append((left, right))
    return merged


def _partition_gap(start, end, overlaps):
    """Keep detected overlap visible even when recognition missed every word."""
    cursor = start
    for left, right in overlaps:
        if left >= end:
            break
        left, right = max(cursor, left), min(end, right)
        if right <= left:
            continue
        if left > cursor:
            yield cursor, left, False
        yield left, right, True
        cursor = right
    if cursor < end:
        yield cursor, end, False


def load_timeline(service, row):
    with service.lock:
        path = _timeline_path(service, row)
        if path.exists():
            current = _bounded_filename(path, service.root)
            return Timeline.model_validate_json(current.read_text('utf-8'))
        return _seed_timeline(row)


def _region_destination(region, tracks, masks):
    destination = tracks[region.track_id]
    for mask in masks:
        if (mask.track_id == region.track_id and mask.action == 'move' and
                mask.start <= region.start and mask.end >= region.end):
            destination = tracks[mask.target_track_id]
    return destination


def line_track(region, line, tracks, masks=()):
    selected = tracks[line.track_id]
    lane = _region_destination(region, tracks, masks)
    return lane if selected.kind == 'unassigned' and lane.kind == 'dialogue' else selected


def _covered_by_silence(region, masks, track_id=None):
    track_id = track_id or region.track_id
    cursor = region.start
    for mask in sorted(masks, key=lambda item: item.start):
        if mask.track_id == track_id and mask.action in ('mute', 'remove') and mask.start <= cursor:
            cursor = max(cursor, mask.end)
            if cursor >= region.end:
                return True
    return False


def original_comparison_routes(document):
    """Use each recording's timeline position and its assigned dialogue routes."""
    tracks = {track.id: track for track in document.tracks}
    for region in document.regions:
        home = tracks[region.track_id]
        if not region.artifact_id or region.muted or home.muted or _covered_by_silence(region, document.masks):
            continue
        assigned = {line_track(region, line, tracks, document.masks).id for line in region.lines}
        owners = {home.id, *assigned}
        candidates = {key for key in owners if not tracks[key].muted and
                      not _covered_by_silence(region, document.masks, key)}
        destinations = candidates | {mask.target_track_id for mask in document.masks if mask.action == 'move' and
                                     mask.track_id in candidates and mask.start < region.end and mask.end > region.start and
                                     not tracks[mask.target_track_id].muted}
        yield region, candidates, destinations, len(assigned) > 1


def translated_comparison_tracks(row, document):
    stage = row.get('timeline_rendered') or {}
    serial = row.get('latest_render')
    if not serial or stage.get('revision') != document.revision or stage.get('render') != serial:
        return {}
    return {item['track_id']: item for item in row['artifacts'] if item.get('stage') == 'Timeline stems' and
            item['id'].startswith(f'timeline-stem-{serial}-') and item.get('track_id')}


def unresolved_regions(document):
    tracks = {track.id: track for track in document.tracks}
    unresolved = []
    for region in document.regions:
        track = tracks[region.track_id]
        destination = _region_destination(region, tracks, document.masks)
        if (region.muted or track.muted or destination.muted or track.kind == 'background' or
                _covered_by_silence(region, document.masks)):
            continue
        if (track.kind == 'unassigned' and not region.lines or
                any(line_track(region, line, tracks, document.masks).kind != 'dialogue' or
                    (not region.artifact_id if line.keep_original else not (line.source_text.strip() or line.target_text.strip()))
                    for line in region.lines) or
                len({line.keep_original for line in region.lines}) > 1):
            unresolved.append(region.id)
    return unresolved


def timeline_cues(document):
    tracks = {track.id: track for track in document.tracks}
    speakers = [{'id': track.id, 'label': track.name, 'profile_id': track.profile_id}
                for track in document.tracks if track.kind == 'dialogue']
    cues = []
    for region in sorted(document.regions, key=lambda item: (item.start, item.end, item.id)):
        if region.muted or tracks[region.track_id].muted or _covered_by_silence(region, document.masks):
            continue
        for line in region.lines:
            track = line_track(region, line, tracks, document.masks)
            if (track.kind == 'dialogue' and not track.muted and
                    not _covered_by_silence(region, document.masks, track.id)):
                cues.append({'id': line.id, 'start': region.start, 'end': region.end, 'speaker': track.id,
                             'track_id': track.id, 'region_id': region.id,
                             'source_text': line.source_text, 'target_text': line.target_text,
                             'keep_original': line.keep_original})
    return speakers, cues


def _check_document(service, row, document):
    artifacts = source_artifacts(row)
    duration = row['duration']
    source_limits = {}
    for region in document.regions:
        if region.end > duration + .00002:
            raise HTTPException(422, 'Keep each region inside the video excerpt.')
        key = region.artifact_id
        if key is None:
            continue
        if key not in artifacts:
            raise HTTPException(422, 'Select a saved source or speaker track from this excerpt.')
        if key not in source_limits:
            source_limits[key] = media.wav_duration(service.asset(row, key))
        if region.source_start + region.end - region.start > source_limits[key] + .12:
            raise HTTPException(422, 'The selected source audio does not cover this region.')
    if any(mask.end > duration + .00002 for mask in document.masks):
        raise HTTPException(422, 'Keep every mask inside the video excerpt.')
    if document.reviewed and unresolved_regions(document):
        raise HTTPException(422, 'Assign every unassigned region to speakers with script lines, or mute or remove it.')


def save_timeline(service, row, document, *, preserve_workflow=False):
    with service.lock:
        current = load_timeline(service, row)
        if document.revision != current.revision:
            raise HTTPException(409, 'This timeline changed. Reload its saved edits and try again.')
        if document == current:
            return current
        _check_document(service, row, document)
        updated = document.model_copy(update={'revision': current.revision + 1})
        changes = {'timeline_revision': updated.revision}
        if not preserve_workflow:
            workflow = row.get('timeline_workflow') or {}
            checkpoint = row.get('timeline_script_checkpoint') or {}
            changes.update(timeline_workflow=None, timeline_script_checkpoint=None)
            # A voice or mix adjustment still needs a fresh render. The same
            # reviewed lines do not need a second approval or translation.
            if current.reviewed and updated.reviewed and timeline_cues(current)[1] == timeline_cues(updated)[1]:
                stage = workflow.get('stage')
                if workflow.get('revision') == current.revision and stage in ('draft', 'approved', 'rendered'):
                    if stage == 'rendered':
                        stage = 'approved'
                    changes['timeline_workflow'] = {**workflow, 'revision': updated.revision, 'stage': stage}
                if checkpoint.get('revision') == current.revision:
                    changes['timeline_script_checkpoint'] = {**checkpoint, 'revision': updated.revision}
        service.write(row, **changes)
        atomic_json(_timeline_path(service, row), updated.model_dump(mode='json'))
        return updated


def replace_script_targets(service, row, document, translations):
    updated = []
    for region in document.regions:
        lines = [Line.model_validate({**line.model_dump(), 'target_text': translations.get(line.id, line.target_text)})
                 for line in region.lines]
        updated.append(region.model_copy(update={'lines': lines}))
    return save_timeline(service, row, document.model_copy(update={'regions': updated}), preserve_workflow=True)


def render_timeline_media(service, row, document, parts, revision, stop):
    from .revoice_timeline_media import render_timeline_media as render

    return render(service, row, document, parts, revision, stop)


def _selection_path(service, row):
    return service.folder(row['id']) / 'timeline-separation.json'


def separation_status(service, row):
    with service.lock:
        path = _selection_path(service, row)
        if not path.exists():
            return None
        result = json.loads(_bounded_filename(path, service.root).read_text('utf-8'))
        if result['status'] in ACTIVE:
            task = service.tasks.get(row['id'])
            if not task or task[0].get_name() != f'revoice-separation-{result["id"]}':
                result.update(status='cancelled', message='Separation stopped. You can queue the area again.')
        return result


async def _public(service, row, document):
    from .revoice_timeline_speech import readiness

    fish = await owned_thread(readiness, service)
    originals = {key for _, _, destinations, _ in original_comparison_routes(document) for key in destinations}
    return {**document.model_dump(mode='json'), 'duration': row['duration'], 'unresolved': unresolved_regions(document),
            'separation': separation_status(service, row), 'workflow': row.get('timeline_workflow'),
            'comparison': {'original_tracks': sorted(originals), 'translated_tracks': sorted(translated_comparison_tracks(row, document))},
            'fish_ready': fish['available'] and fish['can_start'] is not False, 'fish_status': fish}


@router.get('')
async def get_timeline(identifier: str, request: Request):
    service = host(request)
    row = service.project(identifier)
    return await _public(service, row, load_timeline(service, row))


@router.put('')
async def put_timeline(identifier: str, document: Timeline, request: Request):
    service = host(request, changing=True)
    row = service.project(identifier)
    if row['status'] in ACTIVE:
        raise HTTPException(409, 'Wait for this processing step to finish before editing the timeline.')
    return await _public(service, row, save_timeline(service, row, document))


def comparison_document(service, identifier, track_id, revision):
    row = service.project(identifier)
    document = load_timeline(service, row)
    if document.revision != revision:
        raise HTTPException(409, 'The timeline changed. Reopen this track to compare the latest version.')
    if not any(track.id == track_id for track in document.tracks):
        raise HTTPException(404, 'This track is no longer in the timeline.')
    return row, document


def comparison_path(service, identifier, track_id, cache_key):
    folder = service.folder(identifier)
    track_key = fingerprint(track_id)[:16]
    target = folder / 'track-comparison' / f'{track_key}-{cache_key}.flac'
    _bounded_filename(target, folder, allow_missing=True)
    return target


def comparison_sources(service, row, document, track_id):
    routes = []
    inputs = {}
    overlaps = _merged_overlaps(row.get('overlaps', []))
    unassigned = {track.id for track in document.tracks if track.kind == 'unassigned'}
    for region, candidates, destinations, shared in original_comparison_routes(document):
        if track_id not in destinations:
            continue
        key = region.artifact_id
        if not shared and region.track_id in unassigned and key in ('original', 'levelled', 'isolated', 'cleaned', 'unassigned-track'):
            source_end = region.source_start + region.end - region.start
            shared = any(max(left, region.source_start) < min(right, source_end) for left, right in overlaps)
        if key not in inputs:
            source = service.asset(row, key)
            if source is None:
                raise ValueError('The original stem file is missing.')
            stat = source.stat()
            inputs[key] = (source, stat.st_size, stat.st_mtime_ns)
        routes.append((region, candidates, shared, inputs[key][0]))
    key = fingerprint([1, track_id, row['duration'], document.model_dump(mode='json'),
                       {name: [str(path), size, timestamp] for name, (path, size, timestamp) in inputs.items()}])[:24]
    return routes, key


def prepare_comparison(document, track_id, routes, duration, target):
    from .revoice_timeline_media import write_track_comparison

    flags = target.with_suffix('.shared')
    _bounded_filename(flags, target.parent, allow_missing=True)
    if target.is_file():
        return True, flags.is_file()
    # Both files are private and bounded to this project. Only a completed
    # preview is published, and a previous revision can still be streaming.
    target.parent.mkdir(exist_ok=True)
    with TemporaryDirectory(prefix='track-preview-', dir=target.parent) as directory:
        work = Path(directory)
        temporary = work / target.name
        made, shared = write_track_comparison(document, track_id, routes, duration, temporary, Event())
        if not made:
            return False, False
        if shared:
            flags.touch()
        else:
            flags.unlink(missing_ok=True)
        temporary.replace(target)
    older = sorted((file for file in target.parent.glob(f'{target.name.split("-", 1)[0]}-*.flac') if file != target),
                   key=lambda file: file.stat().st_mtime_ns, reverse=True)
    for file in older[1:]:
        try:
            _bounded_filename(file, target.parent).unlink(missing_ok=True)
            _bounded_filename(file.with_suffix('.shared'), target.parent, allow_missing=True)
            file.with_suffix('.shared').unlink(missing_ok=True)
        except (OSError, HTTPException):
            log.debug('A previous Revoice track comparison is still available.', exc_info=True)
    return True, shared


@router.post('/compare/{track_id}')
async def compare_track(identifier: str, track_id: Identifier, payload: CompareTrack, request: Request):
    service = host(request, changing=True)
    row, document = comparison_document(service, identifier, track_id, payload.revision)
    made, shared = False, False
    try:
        routes, key = await owned_thread(comparison_sources, service, row, document, track_id)
        if routes:
            target = comparison_path(service, identifier, track_id, key)
            if target.is_file():
                made, shared = await owned_thread(prepare_comparison, document, track_id, routes, row['duration'], target)
            else:
                if service.slot.locked():
                    raise HTTPException(409, 'The local audio worker is busy. Try the original track comparison when it finishes.')
                async with service.slot:
                    comparison_document(service, identifier, track_id, payload.revision)
                    made, shared = await owned_thread(prepare_comparison, document, track_id, routes, row['duration'], target)
    except (OSError, RuntimeError, ValueError) as error:
        raise HTTPException(422, 'The original track could not be prepared. Check the saved audio and available disk space.') from error
    row, document = comparison_document(service, identifier, track_id, payload.revision)
    translated = translated_comparison_tracks(row, document).get(track_id)
    original_url = (f'/api/revoice/projects/{identifier}/timeline/compare/{track_id}/original?revision={payload.revision}&key={key}'
                    if made else None)
    translated_url = translated['url'] if translated and service.asset(row, translated['id'], allow_missing=True) else None
    return {'revision': payload.revision, 'original_url': original_url, 'translated_url': translated_url,
            'original_is_shared': shared}


@router.get('/compare/{track_id}/original')
async def original_comparison(identifier: str, track_id: Identifier, request: Request,
                              revision: Annotated[int, Query(ge=0)], key: Annotated[str, Query(pattern=r'^[0-9a-f]{24}$')]):
    service = host(request)
    comparison_document(service, identifier, track_id, revision)
    target = _bounded_filename(comparison_path(service, identifier, track_id, key), service.folder(identifier))
    return FileResponse(target, media_type='audio/flac')


@router.get('/waveform/{artifact_id}')
async def get_waveform(identifier: str, artifact_id: Identifier, request: Request):
    from .revoice_timeline_media import waveform

    service = host(request)
    row = service.project(identifier)
    if artifact_id not in source_artifacts(row):
        raise HTTPException(404, 'This source is not available in the timeline.')
    path = service.asset(row, artifact_id)
    try:
        stat = path.stat()
        return await owned_thread(waveform, path, stat.st_mtime_ns, stat.st_size)
    except (OSError, ValueError, RuntimeError) as error:
        raise HTTPException(422, 'The waveform could not be read from this audio.') from error


@router.post('/preview')
async def preview_timeline(identifier: str, request: Request, revision: Annotated[int | None, Query(ge=0)] = None):
    from .revoice_timeline_media import write_mix

    service = host(request, changing=True)
    if service.slot.locked():
        raise HTTPException(409, 'Wait for the current audio job before mixing the preview.')
    async with service.slot:
        row = service.project(identifier)
        document = load_timeline(service, row)
        if revision is not None and document.revision != revision:
            raise HTTPException(409, 'The timeline changed. Reload its latest version before previewing the mix.')
        key = 'editor-preview'
        old = next((item for item in row['artifacts'] if item['id'] == key and
                    item.get('timeline_revision') == document.revision), None)
        if old and service.asset(row, key, allow_missing=True):
            return {'id': key, 'url': old['url'], 'revision': document.revision}
        folder = service.folder(identifier)
        stop = Event()
        try:
            with TemporaryDirectory(prefix='editor-preview-', dir=folder) as directory:
                work = Path(directory)
                temporary = work / 'preview.wav'
                await owned_thread(write_mix, service, row, document, None, None, temporary, work, stop, save_tracks=False)
                with service.lock:
                    current = service.project(identifier)
                    if load_timeline(service, current).revision != document.revision:
                        raise HTTPException(409, 'The timeline changed while mixing. Reload it and preview again.')
                    target = folder / 'editor-preview.wav'
                    temporary.replace(target)
                    service.artifact(current, target, key, 'Edited original audio preview', 'audio', 'Timeline preview',
                                     timeline_revision=document.revision)
        except (OSError, RuntimeError, ValueError) as error:
            raise HTTPException(422, 'The edited audio could not be mixed. Check the source tracks and available storage.') from error
        return {'id': key, 'url': f'/api/revoice/projects/{identifier}/artifacts/{key}', 'revision': document.revision}


def _asr_settings(service):
    root = service.store.root
    whisper = next((key for key in ('small', 'base', 'tiny') if model_ready(root, f'whisper-{key}', verify_hash=True)), None)
    if not runtime_installed(service.store) or not whisper:
        raise ValueError('Install the local media and Whisper tools before queueing a new separation.')
    vad = model_ready(root, 'silero-vad', verify_hash=True)
    return whisper, vad, vad and model_ready(root, 'sherpa-diarization', verify_hash=True)


async def _focused_dialogue(service, row, asset_id, clip, work, stop, report):
    """Keep prepared dialogue dry and isolate a fresh mix only when needed."""
    engines, available = await service.optional_audio_engines(stop)
    detailed = engines if 'singer-split' in available and hasattr(engines, 'analyze_singers') else None
    artifact = next((item for item in row['artifacts'] if item['id'] == asset_id), {})
    if (asset_id == 'isolated' or artifact.get('stage') == 'Speaker tracks' or
            artifact.get('audio_role') in ('dialogue', 'speaker') or
            asset_id in ('cleaned', 'levelled', 'restored') and service.checkpoint(row, 'isolated')):
        return clip, detailed, True

    try:
        if 'bs-roformer' in available:
            isolated, _ = await owned_thread(engines.separate, clip, work, report, stop)
        elif (await owned_thread(revoice_scene_separator.status, service.store.root))['scene']['ready']:
            stems = await owned_thread(revoice_scene_separator.separate, service.store.root, 'scene', clip,
                                       work / 'scene', report, stop, cpu_threads=threads_for(service.store))
            isolated = dict(stems)['dialogue']
        else:
            return clip, detailed, False
        voice = work / 'isolated-clip.wav'
        await owned_thread(media.ffmpeg, [*media.input_file(isolated), '-ar', str(media.SAMPLE_RATE),
                                          '-ac', '2', '-c:a', 'pcm_s16le', voice], stop)
        if abs(media.wav_duration(voice) - media.wav_duration(clip)) > .12:
            raise ValueError('The dialogue no longer matches the selected time range.')
        return voice, detailed, True
    except (KeyError, OSError, RuntimeError, ValueError):
        _check_stop(stop)
        log.warning('Focused Revoice isolation was unavailable. Processing the saved audio.', exc_info=True)
        return clip, detailed, False


async def _separate_range(service, row, selection, region, result, stop):
    folder = service.folder(row['id'])
    status_file = _selection_path(service, row)

    def update(**fields):
        with service.lock:
            result.update(fields)
            atomic_json(status_file, result)

    def report(_phase, pct, detail=None):
        _check_stop(stop)
        if pct is None and not detail:
            return
        update(progress=None if pct is None else max(0, min(99, int(pct))), message=detail or result['message'])

    try:
        async with service.slot:
            _check_stop(stop)
            update(status='running', progress=0, message='Preparing the selected audio range.')
            if region is not None:
                asset_id = region.artifact_id
                source = service.asset(row, asset_id)
                begin = region.source_start + selection.start - region.start
            else:
                asset_id = 'original' if service.checkpoint(row, 'original') else 'levelled'
                source = service.asset(row, asset_id)
                begin = selection.start
            whisper, vad, diarize = await owned_thread(_asr_settings, service)
            with TemporaryDirectory(prefix='focused-separation-', dir=folder) as directory:
                work = Path(directory)
                clip = work / 'selected.wav'
                await owned_thread(media.slice_audio, source, clip, begin, begin + selection.end - selection.start, stop)
                audio, engines, isolated = await _focused_dialogue(
                    service, row, asset_id, clip, work, stop,
                    lambda phase, pct, detail=None: report(phase, 5 + .35 * pct if pct is not None else None, detail))
                turns = None
                if engines is not None:
                    try:
                        turns = await owned_thread(engines.analyze_singers, audio, work / 'turns.json',
                                                   {'clustering': 'hierarchical' if selection.expected_speakers else 'adaptive',
                                                    'step': .1, 'smooth': True, 'min_turn': .15,
                                                    'singers': selection.expected_speakers or 0,
                                                    'isolated': isolated},
                                                   lambda phase, pct, detail=None: report(
                                                       phase, 40 + .25 * pct if pct is not None else None, detail), stop)
                    except (ValueError, OSError, RuntimeError):
                        _check_stop(stop)
                        log.warning('Focused detailed speaker analysis failed. Using the standard scan.', exc_info=True)
                prepared, transcript = work / 'request.json', work / 'analysis.json'
                atomic_json(prepared, {'root': str(service.store.root), 'audio': str(audio),
                                       'language': row['source']['source_language'], 'asr_model': whisper,
                                       'threads': threads_for(service.store, import_limit=4),
                                       'speaker_audio': str(audio), 'vad': vad, 'diarize': diarize,
                                       'expected_speakers': selection.expected_speakers,
                                       'speaker_references': [], 'minimum_turn': .15, 'detailed_turns': turns})
                update(message='Checking speaker turns and writing the suggested script.', progress=65)
                await owned_thread(run_process, [str(runtime_python(service.store)), '-X', 'utf8', '-m',
                                                  'mymio_heart.revoice_worker', str(prepared), str(transcript)],
                                   cancel=stop, cwd=Path(__file__).resolve().parents[1], timeout=900,
                                   progress=lambda event: report('analysis', 65 + .30 * event['percent'], event['stage']))
                if not transcript.is_file() or transcript.stat().st_size > 8 * 1024**2:
                    raise ValueError('The focused scan did not return a bounded transcript.')
                packet = json.loads(transcript.read_text('utf-8'))
                stems = await owned_thread(media.speaker_stems, audio, work, packet['turns'], packet['overlaps'], stop)
                proposals = _publish_proposals(service, row['id'], selection, result['id'], packet, stems, folder, stop)
            update(status='complete', progress=100, proposals=proposals,
                   message='Review the proposed lines. Overlapping voices without a separate track still need assignment.')
    except (asyncio.CancelledError, ImportCancelled):
        update(status='cancelled', progress=None, message='Focused separation stopped. Existing edits are saved.')
    except Exception as error:
        log.exception('Focused Revoice separation failed for %s', row['id'])
        update(status='failed', progress=None, message=str(error)[:240] if isinstance(error, ValueError) else
               'The selected audio could not be separated. Check the local tools and retry.')


def _publish_proposals(service, identifier, selection, job_id, packet, stems, folder, stop):
    by_speaker = {stem['speaker_id']: stem for stem in stems if stem['speaker_id'] != 'unassigned'}
    published = {}
    suggestions = []
    version = None
    for cue in packet['cues']:
        _check_stop(stop)
        track_id = cue['speaker']
        start, end = max(0., cue['start']), min(selection.end - selection.start, cue['end'])
        if end - start < MIN_REGION:
            continue
        artifact_id = None
        if (stem := by_speaker.get(track_id)) and any(left <= start + .00002 and right >= end - .00002
                                                     for left, right in stem['regions']):
            if track_id not in published:
                if version is None:
                    version = folder / ('focused-' + job_id)
                    version.mkdir()
                target = version / f'{track_id}.flac'
                stem['path'].replace(target)
                key = f'focused-{job_id}-{track_id}'
                with service.lock:
                    current = service.project(identifier)
                    service.artifact(current, target, key, 'Focused separation · ' + track_id, 'audio', 'Timeline separation')
                published[track_id] = key
            artifact_id = published[track_id]
        suggestions.append({'id': cue['id'], 'track_id': track_id, 'start': selection.start + start,
                            'end': selection.start + end, 'text': cue['source_text'],
                            'artifact_id': artifact_id, 'source_start': start if artifact_id else None})
    return suggestions


@router.post('/separation', status_code=202)
async def request_separation(identifier: str, selection: SplitSelection, request: Request):
    service = host(request, changing=True)
    row = service.project(identifier)
    if identifier in service.tasks:
        raise HTTPException(409, 'This excerpt already has work in progress.')
    if len(service.tasks) >= 8:
        raise HTTPException(429, 'Revoice already has eight queued jobs. Try again when one finishes.')
    document = load_timeline(service, row)
    if selection.revision != document.revision:
        raise HTTPException(409, 'The timeline changed. Use the saved selection and try again.')
    if selection.end > row['duration'] + .00002 or selection.end - selection.start < .3:
        raise HTTPException(422, 'Select at least 0.3 seconds inside the video excerpt.')
    region = next((item for item in document.regions if item.id == selection.region_id), None)
    if selection.region_id and (not region or not region.artifact_id or
                                selection.start < region.start or selection.end > region.end):
        raise HTTPException(422, 'Keep the selection inside an existing region with source audio.')
    if not region and not service.asset(row, 'original') and not service.asset(row, 'levelled'):
        raise HTTPException(422, 'Prepare the excerpt before queueing audio separation.')
    result = {'id': uuid4().hex[:12], 'status': 'queued', 'message': 'Waiting for the local audio worker.',
              'progress': None, 'revision': document.revision, 'proposals': []}
    atomic_json(_selection_path(service, row), result)
    stop = Event()
    task = asyncio.create_task(_separate_range(service, row, selection, region, result, stop),
                               name=f'revoice-separation-{result["id"]}')
    service.tasks[identifier] = task, stop
    task.add_done_callback(lambda current: service.tasks.pop(identifier, None)
                           if (service.tasks.get(identifier) or (None,))[0] is current else None)
    return result


@router.delete('/separation')
async def cancel_separation(identifier: str, request: Request):
    service = host(request, changing=True)
    row = service.project(identifier)
    result = separation_status(service, row)
    if result and result['status'] in ACTIVE and identifier in service.tasks:
        service.tasks[identifier][1].set()
    return result

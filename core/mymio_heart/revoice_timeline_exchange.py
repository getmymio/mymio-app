"""Exchange timestamped Revoice audio with an external stem or repair editor."""

from __future__ import annotations

from hashlib import sha256
import json
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
from threading import Event
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import Field, TypeAdapter, ValidationError, field_validator
import soundfile as sf
from starlette.datastructures import UploadFile

from . import revoice_media as media
from .request_receipts import fingerprint, owned_thread
from .revoice_extension import ACTIVE, Identifier, Strict, _bounded_filename, _check_stop, host
from .revoice_timeline import Timing, comparison_sources, load_timeline
from .revoice_timeline_media import BLOCK, RATE, stereo_source, write_track_comparison
from .voice_import_files import atomic_json


router = APIRouter(prefix='/api/revoice/projects/{identifier}/timeline/exchange', tags=['Revoice timeline'])
ExchangeId = Annotated[str, Field(pattern=r'^[0-9a-f]{32}$')]
MAX_STEMS = 8
MAX_FILE = 120_000_000
MAX_TOTAL = 300_000_000
FORMATS = {'.wav': {'WAV', 'WAVEX', 'RF64'}, '.flac': {'FLAC'}, '.mp3': {'MP3', 'MPEG'}}
STAGE = 'Timeline audio tools'


class ExchangeSelection(Timing):
    revision: int = Field(ge=0, strict=True)
    region_id: Identifier | None = None
    track_id: Identifier | None = None


class ReturnedStem(Strict):
    role: Literal['restored_dialogue', 'speaker', 'music', 'effects', 'other', 'room', 'backing']
    label: str = Field(min_length=1, max_length=80)

    @field_validator('label', mode='before')
    @classmethod
    def trim_label(cls, value):
        return value.strip() if isinstance(value, str) else value


StemList = TypeAdapter(Annotated[list[ReturnedStem], Field(min_length=1, max_length=MAX_STEMS)])


def _selection(service, identifier, selection):
    row = service.project(identifier)
    if row['status'] in ACTIVE or identifier in service.tasks:
        raise HTTPException(409, 'Wait for this excerpt to finish processing before exchanging audio.')
    document = load_timeline(service, row)
    if document.revision != selection.revision:
        raise HTTPException(409, 'The timeline changed. Open a new audio exchange for the latest revision.')
    if selection.end > row['duration'] + 1 / RATE or _frames(selection) < 1:
        raise HTTPException(422, 'Keep the exchange range inside this excerpt.')
    return row, document


def _frames(selection):
    return round(selection.end * RATE) - round(selection.start * RATE)


def _copy_range(source, start_frame, frames, target, stop):
    if shutil.disk_usage(target.parent).free < frames * 4:
        raise ValueError('Free disk space before preparing this exchange.')
    with TemporaryDirectory(prefix='source-', dir=target.parent) as temporary:
        source = stereo_source(source, {}, Path(temporary), stop)
        with sf.SoundFile(source) as original, sf.SoundFile(target, 'w', RATE, 2, subtype='PCM_16') as output:
            if start_frame >= len(original) or start_frame + frames - len(original) > round(.12 * RATE):
                raise ValueError('The saved audio does not cover the selected range.')
            original.seek(start_frame)
            while frames:
                _check_stop(stop)
                amount = min(frames, BLOCK)
                output.write(original.read(amount, dtype='float32', always_2d=True, fill_value=0.))
                frames -= amount


def export_selected(service, row, document, selection, target, stop):
    """Export source audio on the excerpt's clock, with timeline effects left for remixing."""
    track = next((item for item in document.tracks if item.id == selection.track_id), None)
    if selection.track_id and not track:
        raise ValueError('That stem is no longer in the timeline.')
    first, last = round(selection.start * RATE), round(selection.end * RATE)
    if selection.region_id:
        region = next((item for item in document.regions if item.id == selection.region_id), None)
        if not region or not region.artifact_id or (track and track.id != region.track_id):
            raise ValueError('Choose a clip backed by original audio on this stem.')
        if first < round(region.start * RATE) or last > round(region.end * RATE):
            raise ValueError('Choose a range contained within the selected clip.')
        source = service.asset(row, region.artifact_id)
        offset = round(region.source_start * RATE) + first - round(region.start * RATE)
        home = next(item for item in document.tracks if item.id == region.track_id)
        if source is None:
            raise ValueError('Original audio for this clip is unavailable.')
        _copy_range(source, offset, last - first, target, stop)
        return home.name, home.kind == 'unassigned' or len({line.track_id for line in region.lines}) > 1
    if not track:
        source = service.checkpoint(row, 'original')
        if source is None:
            raise ValueError('The original mix has not been prepared for this excerpt.')
        _copy_range(source, first, last - first, target, stop)
        return 'Original excerpt mix', False

    # Stem exchanges preserve the timing and the source offsets of edited clips.
    # Keeping their masks and stem gain dry prevents applying those effects twice.
    regions = []
    for region in document.regions:
        start, end = max(first, round(region.start * RATE)), min(last, round(region.end * RATE))
        if region.artifact_id and start < end:
            regions.append(region.model_copy(update={
                'start': (start - first) / RATE, 'end': (end - first) / RATE,
                'source_start': (round(region.source_start * RATE) + start - round(region.start * RATE)) / RATE,
            }))
    tracks = [item.model_copy(update={'gain_db': 0, 'muted': False}) for item in document.tracks]
    cropped = document.model_copy(update={'regions': regions, 'tracks': tracks, 'masks': []})
    routes, _ = comparison_sources(service, row, cropped, track.id)
    made, shared = write_track_comparison(cropped, track.id, routes, (last - first) / RATE, target, stop)
    if not made:
        raise ValueError('This stem has no recorded audio in the selected range.')
    return track.name, shared or track.kind == 'unassigned'


def _exchange_dir(service, identifier, exchange_id):
    folder = service.folder(identifier)
    target = folder / 'audio-exchange' / exchange_id
    if target.is_symlink() or not target.resolve().is_relative_to(folder.resolve()):
        raise HTTPException(404, 'This audio exchange is unavailable.')
    return target


def _receipt(service, identifier, exchange_id):
    folder = _exchange_dir(service, identifier, exchange_id)
    path = _bounded_filename(folder / 'exchange.json', service.folder(identifier))
    return folder, json.loads(path.read_text('utf-8'))


def _ready_response(identifier, exchange_id, record):
    url = f'/api/revoice/projects/{identifier}/timeline/exchange/{exchange_id}/source'
    return {**record, 'id': exchange_id, 'download_url': url}


def _prepare(service, row, document, selection, target, stop):
    record = target / 'exchange.json'
    if record.is_file() and (target / 'source.wav').is_file():
        return json.loads(_bounded_filename(record, service.folder(row['id'])).read_text('utf-8'))
    target.parent.mkdir(exist_ok=True)
    with TemporaryDirectory(prefix='exchange-', dir=target.parent) as directory:
        work = Path(directory) / 'ready'
        work.mkdir()
        label, shared = export_selected(service, row, document, selection, work / 'source.wav', stop)
        result = {**selection.model_dump(), 'label': label, 'shared_original': shared}
        atomic_json(work / 'exchange.json', result)
        with service.lock:
            _selection(service, row['id'], selection)
            work.rename(target)
    return result


@router.post('/prepare')
async def prepare_exchange(identifier: str, selection: ExchangeSelection, request: Request):
    service = host(request, changing=True)
    if service.slot.locked():
        raise HTTPException(409, 'Wait for the local audio tools to finish before preparing an exchange.')
    async with service.slot:
        row, document = _selection(service, identifier, selection)
        exchange_id = fingerprint([selection.model_dump(), row.get('prepared_at')])[:32]
        target = _exchange_dir(service, identifier, exchange_id)
        try:
            record = await owned_thread(_prepare, service, row, document, selection, target, Event())
        except (OSError, RuntimeError, ValueError) as error:
            raise HTTPException(422, _readable(error, 'Revoice could not prepare this audio exchange.')) from error
    return _ready_response(identifier, exchange_id, record)


@router.get('/{exchange_id}/source')
async def download_source(identifier: str, exchange_id: ExchangeId, request: Request):
    service = host(request)
    folder, _ = _receipt(service, identifier, exchange_id)
    path = _bounded_filename(folder / 'source.wav', service.folder(identifier))
    return FileResponse(path, media_type='audio/wav', filename=f'Revoice-{exchange_id[:8]}.wav')


def _readable(error, fallback):
    return str(error) if type(error) is ValueError else fallback


async def _save_upload(file, destination):
    digest = sha256()
    written = 0
    with destination.open('wb') as output:
        while block := await file.read(1024 * 1024):
            written += len(block)
            if written > MAX_FILE:
                raise HTTPException(413, 'Each returned stem must be 120 MB or smaller.')
            digest.update(block)
            output.write(block)
    return digest.hexdigest()


def _normalize_return(source, target, frames, label, stop):
    tolerance = .08 if source.suffix == '.mp3' else .02
    try:
        info = sf.info(source)
    except (OSError, RuntimeError, ValueError) as error:
        raise ValueError(f'“{label}” could not be opened as WAV, FLAC or MP3.') from error
    if info.format not in FORMATS[source.suffix] or info.channels not in (1, 2) or not info.frames or info.samplerate < 8000:
        raise ValueError(f'“{label}” must be a mono or stereo WAV, FLAC or MP3 file.')
    expected = frames / RATE
    if abs(info.duration - expected) > tolerance:
        raise ValueError(f'“{label}” is {info.duration:.2f} seconds. Export the original {expected:.2f}-second range '
                         'from the same start, with any leading silence intact.')
    if source.suffix == '.wav' and (info.channels, info.samplerate, info.subtype, info.frames) == (2, RATE, 'PCM_16', frames):
        shutil.copyfile(source, target)
    else:
        filters = f'aresample={RATE},aformat=channel_layouts=stereo,apad=whole_len={frames},atrim=end_sample={frames}'
        media.ffmpeg([*media.input_file(source), '-map', '0:a:0', '-vn', '-af', filters, '-c:a', 'pcm_s16le', target], stop)
    if sf.info(target).frames != frames:
        raise ValueError(f'“{label}” could not be aligned to the original exchange range.')


def _publish_returns(service, identifier, exchange_id, folder, selection, entries, key, work):
    batch = folder / key
    if batch.is_symlink() or not batch.resolve().is_relative_to(folder.resolve()):
        raise HTTPException(404, 'This audio exchange is unavailable.')
    normalized = work / 'stems'
    if not batch.exists():
        frames = _frames(selection)
        if shutil.disk_usage(folder).free < frames * len(entries) * 4:
            raise ValueError('Free disk space before importing these stems.')
        normalized.mkdir()
        stop = Event()
        for index, (source, stem) in enumerate(entries, 1):
            _normalize_return(source, normalized / f'{index}.wav', frames, stem.label, stop)

    with service.lock:
        row, _ = _selection(service, identifier, selection)
        if not batch.exists():
            normalized.rename(batch)
        artifacts, proposals = [], []
        root = service.folder(identifier)
        for index, (_, stem) in enumerate(entries, 1):
            path = _bounded_filename(batch / f'{index}.wav', root)
            artifact_id = f'exchange-{exchange_id[:12]}-{key}-{index}'
            url = f'/api/revoice/projects/{identifier}/artifacts/{artifact_id}'
            entry = {'id': artifact_id, 'label': stem.label, 'role': stem.role, 'url': url,
                     'start': selection.start, 'end': selection.end, 'source_start': 0}
            proposals.append({**entry, 'artifact_id': artifact_id})
            artifacts.append({**entry, 'path': path.relative_to(root).as_posix(), 'stage': STAGE, 'kind': 'audio',
                              'exchange_id': exchange_id, 'timeline_revision': selection.revision})
        combined = {item['id']: item for item in row['artifacts']}
        if any(combined.get(item['id']) != item for item in artifacts):
            combined.update((item['id'], item) for item in artifacts)
            service.write(row, artifacts=list(combined.values()))
    return {**selection.model_dump(), 'id': exchange_id, 'proposals': proposals}


@router.post('/{exchange_id}/returns', status_code=201)
async def import_returns(identifier: str, exchange_id: ExchangeId, request: Request):
    service = host(request, changing=True)
    folder, receipt = _receipt(service, identifier, exchange_id)
    selection = ExchangeSelection.model_validate({key: receipt[key] for key in ExchangeSelection.model_fields})
    _selection(service, identifier, selection)
    async with request.form(max_files=MAX_STEMS, max_fields=1, max_part_size=32_768) as form:
        uploads = form.getlist('files')
        raw = form.get('stems')
        try:
            stems = StemList.validate_json(raw if isinstance(raw, str) else '')
        except ValidationError as error:
            raise HTTPException(422, 'Choose a role and label for each returned stem.') from error
        if len(uploads) != len(stems) or any(not isinstance(file, UploadFile) for file in uploads):
            raise HTTPException(422, 'Select one audio file for each returned stem.')
        if any(not file.size for file in uploads):
            raise HTTPException(422, 'Each returned stem must contain audio.')
        if any(file.size > MAX_FILE for file in uploads) or sum(file.size for file in uploads) > MAX_TOTAL:
            raise HTTPException(413, 'Returned stems must fit within 120 MB per file and 300 MB in total.')
        suffixes = [Path(file.filename or '').suffix.lower() for file in uploads]
        if any(suffix not in FORMATS for suffix in suffixes):
            raise HTTPException(422, 'Choose WAV, FLAC or MP3 files exported from the external editor.')
        if service.slot.locked():
            raise HTTPException(409, 'Wait for the local audio tools to finish before importing stems.')
        async with service.slot:
            _selection(service, identifier, selection)
            try:
                with TemporaryDirectory(prefix='return-', dir=folder) as directory:
                    work = Path(directory)
                    entries, signature = [], []
                    for index, (file, suffix, stem) in enumerate(zip(uploads, suffixes, stems, strict=True)):
                        path = work / f'upload-{index}{suffix}'
                        signature.append([await _save_upload(file, path), suffix, stem.model_dump()])
                        entries.append((path, stem))
                    key = fingerprint(signature)[:20]
                    return await owned_thread(_publish_returns, service, identifier, exchange_id, folder, selection, entries, key, work)
            except (OSError, RuntimeError, ValueError) as error:
                raise HTTPException(422, _readable(error, 'Revoice could not save the returned audio.')) from error

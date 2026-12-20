"""Prepare aligned local audio variants for the Revoice editor to audition."""

from __future__ import annotations

import asyncio
from collections import Counter
from hashlib import sha256
import json
import logging
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
from threading import Event
from time import monotonic
from typing import Literal
from uuid import uuid4
from weakref import WeakKeyDictionary

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field

from . import revoice_media as media, revoice_music_separator, revoice_scene_separator
from .audio_hardware import threads_for
from .observability import current_observer, current_operation_id, operation
from .request_receipts import owned_thread
from .revoice_extension import ACTIVE, Identifier, Strict, _bounded_filename, _check_stop, host
from .revoice_timeline import Timing, load_timeline, source_artifacts
from .revoice_timeline_exchange import export_selected
from .voice_import_files import atomic_json
from .voice_import_source import ImportCancelled, ffmpeg_tool


router = APIRouter(prefix='/api/revoice/projects/{identifier}/timeline/audio-tools', tags=['Revoice audio tools'])
log = logging.getLogger(__name__)
RATE = media.SAMPLE_RATE
STAGE = 'Timeline audio tools'
SPLITTER = 'bs-roformer'
DENOISER = 'mossformer-se'
DEREVERBER = 'mel-band-dereverb'
DETAIL = ('mossformer-sr', 'apollo')
PEAK_CEILING = 'alimiter=limit=.98:attack=2:release=50:level=0:latency=1'
# Cutoff (Hz), spectral reduction (dB), estimated floor (dBFS).
PROFILES = {'dialogue': (80, 6, -48), 'indoor': (85, 7, -46), 'outdoor': (95, 9, -43),
            'wind': (145, 7, -44), 'traffic': (115, 10, -42)}
SEPARATORS = {'scene': revoice_scene_separator, 'speakers': revoice_scene_separator,
              'music': revoice_music_separator, 'drums': revoice_music_separator}
TOOL_ROLES = {'scene': ('dialogue', 'music', 'effects'), 'speakers': ('speaker', 'speaker'),
              'music': ('vocals', 'drums', 'bass', 'other'), 'drums': ('kick', 'snare', 'cymbals', 'toms')}
TOOL_NOTES = {'scene': 'Separated dialogue, music and effects on the original timeline.',
              'speakers': 'Two overlapping voices were estimated. Check which person is on each stem before assigning speakers.',
              'music': 'Separated singing, drums, bass and the remaining instruments.',
              'drums': 'Separated kick, snare, cymbals and toms. Hi-hats are included with cymbals.'}
STEM_LABELS = {'original': 'Audio selection before processing', 'restored': 'Restored dialogue',
               'dialogue': 'Isolated dialogue', 'backing': 'Combined backing', 'music': 'Music', 'effects': 'Effects',
               'speaker': 'Speaker', 'vocals': 'Singing vocals', 'drums': 'Drums', 'bass': 'Bass',
               'other': 'Other instruments', 'kick': 'Kick', 'snare': 'Snare', 'cymbals': 'Cymbals and hi-hats',
               'toms': 'Toms'}
# Change this when a native model or its audio preprocessing changes.
NATIVE_CACHE_VERSION = 1
_catalog_cache = WeakKeyDictionary()


class AudioSelection(Timing):
    revision: int = Field(ge=0, strict=True)
    region_id: Identifier | None = None
    track_id: Identifier | None = None
    mode: Literal['restore', 'split', 'scene', 'speakers', 'music', 'drums']
    profile: Literal['dialogue', 'indoor', 'outdoor', 'wind', 'traffic'] = 'dialogue'
    strength: int = Field(default=80, ge=0, le=100, strict=True)
    low_cut: bool = Field(default=True, strict=True)
    denoise: bool = Field(default=True, strict=True)
    dereverb: bool = Field(default=False, strict=True)
    level: bool = Field(default=False, strict=True)
    detail: bool = Field(default=False, strict=True)


class AudioModel(Strict):
    mode: Literal['split', 'scene', 'speakers', 'music', 'drums']


def model_status(root):
    return {**revoice_scene_separator.status(root), **revoice_music_separator.status(root)}


def receipt_path(service, row):
    return service.folder(row['id']) / 'timeline-audio-tools.json'


def task_name(job_id):
    return f'revoice-audio-tools-{job_id}'


def read_job(service, row):
    with service.lock:
        path = receipt_path(service, row)
        if not path.exists():
            return None
        job = json.loads(_bounded_filename(path, service.root).read_text('utf-8'))
        task = service.tasks.get(row['id'])
        if job['status'] in ACTIVE and (task is None or task[0].get_name() != task_name(job['id'])):
            job.update(status='cancelled', stage='Stopped', progress=None,
                       message='The audio job stopped. Run it again when ready.')
        return job


def _catalog(engines):
    return {item['id'] for item in engines.catalog() if item['ready']}


def _installed_assets(extension):
    models = extension.home / 'models'
    ready = set()
    if any((models / SPLITTER).glob('*.gguf')):
        ready.add(SPLITTER)
    if any((models / 'mossformer-cleanup').glob('*.gguf')):
        ready.add(DEREVERBER)
    if (models / 'MossFormer2_SE_48K' / 'last_best_checkpoint.pt').is_file():
        ready.add(DENOISER)
    detail = models / 'MossFormer2_SR_48K'
    if all((detail / name).is_file() for name in ('last_best_checkpoint_m.pt', 'last_best_checkpoint_g.pt')):
        ready.add(DETAIL[0])
    if (models / 'apollo' / 'pytorch_model.bin').is_file():
        ready.add(DETAIL[1])
    return ready


async def readiness(service, row, models):
    system = service.app.state
    extension = getattr(system, 'akustia', None)
    ready = set()
    media_ready = bool(ffmpeg_tool('ffmpeg', required=False))
    if extension and not extension.restart_required:
        current = getattr(extension.runtime, 'engines', None)
        if current is not None:
            cached = _catalog_cache.get(service)
            if cached and cached[0] is current and monotonic() - cached[1] < 15:
                ready = cached[2]
            else:
                try:
                    ready = await owned_thread(_catalog, current)
                    _catalog_cache[service] = current, monotonic(), ready
                except (AttributeError, OSError, RuntimeError, ValueError):
                    log.debug('Revoice could not read optional audio tool availability.', exc_info=True)
        elif system.extensions.site('akustia'):
            # Check installed files without starting Akustia or its recovery queue.
            ready = await owned_thread(_installed_assets, extension)
    cached_stems = bool(service.checkpoint(row, 'isolated') and service.checkpoint(row, 'background'))
    split_any = SPLITTER in ready or models['scene']['ready']
    return {'restore': media_ready, 'split': media_ready and (cached_stems or split_any),
            'split_any': media_ready and split_any, 'split_prepared': media_ready and cached_stems,
            'denoise': media_ready, 'dereverb': media_ready and DEREVERBER in ready,
            'detail': media_ready and any(engine in ready for engine in DETAIL)}


def validate_source(service, row, selection):
    document = load_timeline(service, row)
    if document.revision != selection.revision:
        raise HTTPException(409, 'The timeline changed. Review the saved selection and try again.')
    if selection.end > row['duration'] + .00002 or selection.end - selection.start < .3:
        raise HTTPException(422, 'Select at least 0.3 seconds inside this excerpt.')
    artifacts = source_artifacts(row)
    if selection.track_id is not None:
        if selection.region_id is not None:
            raise HTTPException(422, 'Choose a single clip or one complete track.')
        if not any(track.id == selection.track_id for track in document.tracks) or not any(
            region.track_id == selection.track_id and region.artifact_id in artifacts
            and region.start < selection.end and region.end > selection.start for region in document.regions
        ):
            raise HTTPException(422, 'This track has no saved audio in the selected range.')
        return None, document, 0.
    if selection.region_id is not None:
        region = next((clip for clip in document.regions if clip.id == selection.region_id), None)
        if (region is None or region.artifact_id not in artifacts or
                selection.start < region.start - .00002 or selection.end > region.end + .00002):
            raise HTTPException(422, 'Keep the selection inside an existing clip with saved audio.')
        asset, start = region.artifact_id, region.source_start + selection.start - region.start
    else:
        asset = 'original' if service.checkpoint(row, 'original') else 'levelled'
        start = selection.start
    source = service.checkpoint(row, asset)
    if source is None:
        raise HTTPException(422, 'Prepare the excerpt before processing a range.')
    return asset, source, max(0., start)


def split_sources(service, row, asset):
    if asset != 'original':
        return None
    dialogue = service.checkpoint(row, 'isolated')
    backing = service.checkpoint(row, 'background')
    return (dialogue, backing) if dialogue and backing else None


async def load_engines(service, required=False):
    extension = getattr(service.app.state, 'akustia', None)
    if extension is None:
        if required:
            raise ValueError('Set up the optional audio tools in Akustia before using this operation.')
        return None, set()
    if not required and extension.runtime is None:
        if (not service.app.state.extensions.site('akustia') or
                DENOISER not in await owned_thread(_installed_assets, extension)):
            return None, set()
    try:
        runtime = await extension.new_job_runtime()
        available = await owned_thread(_catalog, runtime.engines)
    except (AttributeError, HTTPException, OSError, RuntimeError, ValueError):
        if required:
            raise
        log.debug('Revoice is using its built-in audio filter.', exc_info=True)
        return None, set()
    _catalog_cache[service] = runtime.engines, monotonic(), available
    return runtime.engines, available


def _prepare_frames(source, target, frames, stop, *, start=None, gain=1.):
    if start is None:
        if abs(media.wav_duration(source) - frames / RATE) > .10:
            raise ValueError('A processed stem changed the timing. Revoice kept the saved audio.')
    elif media.wav_duration(source) + .012 < start + frames / RATE:
        raise ValueError('The file does not cover the whole requested time range.')
    seek = ['-ss', f'{start:.8f}'] if start is not None else []
    filters = f'aresample={RATE},apad=whole_len={frames},atrim=end_sample={frames},asetpts=N/SR/TB'
    if gain != 1.:
        filters += f',volume={gain:.10f}'
    media.ffmpeg([*seek, *media.input_file(source), '-ac', '2', '-af', filters,
                  '-c:a', 'pcm_s16le', target], stop)
    if abs(media.wav_duration(target) - frames / RATE) > 0.5 / RATE:
        raise ValueError('The selected audio could not be aligned to the timeline.')
    return target


def _stem_gain(paths, stop):
    import numpy as np
    import soundfile as sf

    peak = 0.
    for path in paths:
        with sf.SoundFile(path) as source:
            for block in source.blocks(blocksize=32_768, dtype='float32'):
                _check_stop(stop)
                if not np.isfinite(block).all():
                    raise ValueError('The separator returned invalid audio samples.')
                peak = max(peak, float(np.max(np.abs(block))))
    return .98 / peak if peak > 1. else 1.


def _selection_digest(path, stop):
    import soundfile as sf

    digest = sha256()
    with sf.SoundFile(path) as source:
        digest.update(f'{source.samplerate}:{source.channels}:{source.frames}:'.encode())
        for block in source.blocks(blocksize=65_536, dtype='int16', always_2d=True):
            _check_stop(stop)
            digest.update(block.astype('<i2', copy=False).tobytes())
    return digest.hexdigest()


def _recipe(mode, digest, drums_only=False):
    return f'revoice-separation-{NATIVE_CACHE_VERSION}:{mode}:{int(drums_only)}:{digest}'


def _saved_native(service, row, mode, signature, frames, stop):
    import soundfile as sf

    groups = {}
    roles = Counter(('original', *TOOL_ROLES[mode]))
    for item in reversed(row['artifacts']):
        if item.get('stage') == STAGE and item.get('signature') == signature:
            groups.setdefault(Path(item['path']).parent, []).insert(0, item)
    for records in groups.values():
        if Counter(record.get('audio_role') for record in records) != roles:
            continue
        try:
            stems = []
            for record in records:
                _check_stop(stop)
                path = service.checkpoint(row, record['id'])
                if path is None:
                    break
                audio = sf.info(path)
                if (audio.frames, audio.samplerate, audio.channels) != (frames, RATE, 2):
                    break
                stems.append((record, path))
            if len(stems) == len(records):
                return stems
        except (HTTPException, OSError, RuntimeError, ValueError):
            log.debug('Revoice will rebuild an incomplete audio preview.', exc_info=True)
    return None


def _wet_mix(source, processed, target, strength, stop):
    import numpy as np
    import soundfile as sf

    with sf.SoundFile(source) as dry, sf.SoundFile(processed) as wet:
        if (wet.frames, wet.channels, wet.samplerate) != (dry.frames, dry.channels, dry.samplerate):
            raise ValueError('The restored audio changed the timeline duration.')
        with sf.SoundFile(target, 'w', RATE, 2, subtype='PCM_16') as writer:
            for block in dry.blocks(blocksize=32_768, dtype='float32', always_2d=True):
                _check_stop(stop)
                mixed = block * (1 - strength) + wet.read(len(block), dtype='float32', always_2d=True) * strength
                if not np.isfinite(mixed).all():
                    raise ValueError('The restoration returned invalid audio samples.')
                writer.write(mixed)
    return target


def _spectral_filter(source, target, frames, profile, stop):
    _, reduction, floor = PROFILES[profile]
    # The filter uses a three-hop analysis window at 80 hops per second.
    # Recover the delayed tail, then remove the two leading hops to preserve A/B sync.
    hop = RATE // 80
    delay = 2 * hop
    filters = (f'apad=pad_len={delay + hop},afftdn=nr={reduction}:nf={floor}:tn=1,'
               f'atrim=start_sample={delay}:end_sample={delay + frames},asetpts=N/SR/TB,{PEAK_CEILING}')
    media.ffmpeg([*media.input_file(source), '-af', filters, '-c:a', 'pcm_s16le', target], stop)


async def restore(service, selection, original, frames, work, stop, update, model_report):
    if not selection.strength:
        return original, ['Restore strength is zero. Preview uses the original audio.']
    if not any((selection.low_cut, selection.denoise, selection.dereverb, selection.detail, selection.level)):
        raise ValueError('Choose at least one restoration control.')
    model_denoise = selection.denoise and selection.profile in ('dialogue', 'indoor')
    required = selection.dereverb or selection.detail
    engines, available = await load_engines(service, required) if required or model_denoise else (None, set())
    if selection.dereverb and DEREVERBER not in available:
        raise ValueError('Install Stereo de-reverb in Akustia to use room echo reduction.')
    restorer = next((engine for engine in DETAIL if engine in available), None)
    if selection.detail and restorer is None:
        raise ValueError('Install a speech restoration model in Akustia to restore detail.')
    notes = []
    source = original
    stages = []
    if selection.low_cut:
        update(stage='Filtering low frequencies', progress=8, message='Reducing low-frequency noise.')
        cutoff = PROFILES[selection.profile][0]
        await owned_thread(media.ffmpeg, [*media.input_file(source), '-af', f'highpass=f={cutoff},{PEAK_CEILING}',
                                          '-c:a', 'pcm_s16le', work / 'low-cut.wav'], stop)
        source = work / 'low-cut.wav'
        notes.append(f'Low cut at {cutoff} Hz.')
    if selection.dereverb:
        stages.append(('Reducing room echo', engines.dereverb_vocal, 'Room echo reduction'))
    if selection.denoise:
        if model_denoise and DENOISER in available:
            stages.append(('Reducing background noise', engines.enhance_vocal, 'Denoising model'))
        else:
            def spectral_filter(input_path, output_path, _report, cancel):
                _spectral_filter(input_path, output_path, frames, selection.profile, cancel)

            stages.append(('Reducing background noise', spectral_filter, 'CPU spectral noise reduction'))
    if selection.detail:
        from .revoice_restoration import restore_vocal

        def restore_detail(input_path, output_path, report, cancel):
            restore_vocal(engines, restorer, input_path, output_path, report, cancel)

        stages.append(('Restoring voice detail', restore_detail, 'Speech detail restoration'))
    if selection.level:
        def level(input_path, output_path, _report, cancel):
            media.level(input_path, output_path, cancel)

        stages.append(('Levelling the voice', level, 'Loudness levelling'))
    count = max(1, len(stages))
    for index, (label, apply, note) in enumerate(stages):
        base, share = 15 + 70 * index / count, 70 / count
        update(stage=label, progress=int(base), message=f'{label}.')
        target = work / f'restore-{index}.wav'
        await owned_thread(apply, source, target, model_report(label, base, share), stop)
        _check_stop(stop)
        source = target
        notes.append(note + '.')
    update(stage='Aligning the result', progress=88, message='Keeping the restored audio on the original timeline.')
    normalized = await owned_thread(_prepare_frames, source, work / 'clean.wav', frames, stop)
    if selection.strength < 100:
        normalized = await owned_thread(_wet_mix, original, normalized, work / 'blend.wav', selection.strength / 100, stop)
        notes.append(f'{selection.strength}% processed signal blended with the original.')
    return normalized, notes


async def separate(service, row, asset, start, original, frames, work, stop, update, report, digest):
    update(stage='Splitting the soundtrack', progress=15, message='Preparing dialogue and combined backing tracks.')
    gain = 1.
    if cached := split_sources(service, row, asset):
        dialogue, backing = cached
        offset = start
        note = 'Reused the original dialogue separation.'
    else:
        offset = None
        saved = await owned_thread(_saved_native, service, row, 'scene', _recipe('scene', digest), frames, stop)
        if saved or (await owned_thread(revoice_scene_separator.status, service.store.root))['scene']['ready']:
            if saved:
                stems = {item['audio_role']: path for item, path in saved if item['audio_role'] != 'original'}
                note = 'Reused the scene stems for this audio. Combined backing contains music and effects.'
            else:
                stems = dict(await native_stems(service, 'scene', original, work, stop, update, report))
                note = 'Combined backing includes the separated music and sound effects.'
            dialogue = stems['dialogue']
            backing = await owned_thread(media.combine_scene_backing, stems, work / 'scene-backing.wav', stop)
            gain = await owned_thread(_stem_gain, (dialogue, backing), stop)
        else:
            engines, ready = await load_engines(service, True)
            if SPLITTER not in ready:
                raise ValueError('Download the separation model in Audio tools before splitting this soundtrack.')
            dialogue, backing = await owned_thread(engines.separate, original, work,
                                                  report('Splitting the soundtrack', 15, 69), stop)
            note = 'Combined backing can include music, ambience and sound effects.'
    update(stage='Aligning both stems', progress=87, message='Keeping both stems aligned to the original selection.')
    outputs = []
    for role, path in (('dialogue', dialogue), ('backing', backing)):
        _check_stop(stop)
        target = await owned_thread(_prepare_frames, path, work / f'{role}.wav', frames, stop, start=offset, gain=gain)
        outputs.append((role, target))
    return outputs, [note]


async def native_stems(service, mode, original, work, stop, update, report, *, drum_stem=False):
    directory = work / 'separation'
    directory.mkdir()
    update(stage='Separating audio', progress=12, message='Running the local separation model.')
    options = {'cpu_threads': threads_for(service.store)}
    if mode == 'drums' and drum_stem:
        options['drums_only'] = True
    stems = await owned_thread(SEPARATORS[mode].separate, service.store.root, mode, original, directory,
                               report('Separating audio', 12, 73), stop, **options)
    if Counter(role for role, _ in stems) != Counter(TOOL_ROLES[mode]):
        raise ValueError('The separator returned an incomplete set of stems. The original audio is still available.')
    return stems


async def prepare_native(service, mode, original, frames, work, stop, update, report, *, drum_stem=False):
    stems = await native_stems(service, mode, original, work, stop, update, report, drum_stem=drum_stem)
    update(stage='Aligning stems', progress=87, message='Preparing previews with the original selection timing.')
    gain = await owned_thread(_stem_gain, [path for _, path in stems], stop)
    outputs = []
    for index, (role, path) in enumerate(stems, 1):
        target = await owned_thread(_prepare_frames, path, work / f'stem-{index}.wav', frames, stop, gain=gain)
        outputs.append((role, target))
    notes = [TOOL_NOTES[mode]]
    if gain < 1.:
        notes.append('Applied the same peak safety gain to every stem to preserve their balance.')
    return outputs, notes


def _finish_preview(selection, records, notes, update, *, reused=False):
    original = next(item['url'] for item in records if item['audio_role'] == 'original')
    proposals = [{'id': item['id'], 'artifact_id': item['id'], 'label': item['label'],
                  'role': item['audio_role'], 'url': item['url'], 'start': selection.start,
                  'end': selection.end, 'source_start': 0}
                 for item in records if item['audio_role'] != 'original']
    update(status='complete', stage='Ready to review', progress=100, original_url=original,
           proposals=proposals, notes=notes, reused=reused,
           message='Listen to the result before applying it to the timeline.')


def _preview_revision(service, identifier, selection, stop):
    _check_stop(stop)
    current = service.project(identifier)
    if load_timeline(service, current).revision != selection.revision:
        raise ValueError('The timeline changed while processing. Use the new selection to prepare another preview.')
    return current


def publish(service, identifier, selection, job_id, original, outputs, work, stop, notes, update, signature=None):
    prefix = f'revoice-audio-{job_id}'
    folder = service.folder(identifier)
    target = folder / prefix
    staged = work / 'published'
    staged.mkdir()
    records = []
    counts = Counter(role for role, _ in outputs)
    index = Counter()
    for role, path in [('original', original), *outputs]:
        _check_stop(stop)
        index[role] += 1
        suffix = f'{role}-{index[role]}' if counts[role] > 1 else role
        label = f'{STEM_LABELS[role]} {index[role]}' if counts[role] > 1 else STEM_LABELS[role]
        name = f'{suffix}.wav'
        # A zero-strength comparison can use the same source for both sides.
        shutil.copyfile(path, staged / name)
        key = f'{prefix}-{suffix}'
        url = f'/api/revoice/projects/{identifier}/artifacts/{key}'
        records.append({'id': key, 'label': label, 'kind': 'audio', 'stage': STAGE, 'url': url,
                        'path': f'{prefix}/{name}', 'audio_role': role, 'timeline_revision': selection.revision,
                        'signature': signature})
    with service.lock:
        current = _preview_revision(service, identifier, selection, stop)
        staged.rename(target)
        try:
            service.write(current, artifacts=[*current['artifacts'], *records])
        except BaseException:
            target.rename(staged)
            raise
        _finish_preview(selection, records, notes, update)


def _isolated_drums(row, selection, asset, resolved_source):
    if selection.mode != 'drums':
        return False
    drum_assets = {item['id'] for item in row['artifacts'] if item.get('audio_role') == 'drums'}
    if selection.track_id:
        sources = {region.artifact_id for region in resolved_source.regions if region.track_id == selection.track_id
                   and region.start < selection.end and region.end > selection.start and region.artifact_id}
        return bool(sources) and sources <= drum_assets
    return asset in drum_assets


async def run(service, row, selection, source, job, stop):
    folder = service.folder(row['id'])
    status = receipt_path(service, row)

    def update(**changes):
        with service.lock:
            job.update(changes)
            atomic_json(status, job)
        if (observer := current_observer()) is not None and (identifier := current_operation_id()) is not None:
            observer.update(identifier, stage=job['stage'], progress=job['progress'], message=job['message'],
                            details={'mode': selection.mode, 'reused': job.get('reused', False)})

    def model_report(name, offset, scale):
        def report(phase, percent, detail=None):
            _check_stop(stop)
            progress = job['progress'] if percent is None else max(
                job['progress'] or 0, int(offset + scale * max(0, min(100, percent)) / 100))
            message = str(detail or phase or name)[:480].rstrip('.') + '.'
            if (progress, message, name) != (job['progress'], job['message'], job['stage']):
                update(stage=name, progress=progress, message=message)
        return report

    try:
        async with service.slot:
            _check_stop(stop)
            if job['kind'] == 'install':
                mode = 'scene' if selection.mode == 'split' else selection.mode
                update(status='running', progress=0, stage='Preparing the model', message='Setting up local audio separation.')
                with operation(service.store, 'media', 'Revoice audio model setup', 'revoice-audio-' + job['id']):
                    await owned_thread(SEPARATORS[mode].install, service.store.root, mode,
                                       model_report('Preparing the model', 0, 99), stop)
                    if not (await owned_thread(model_status, service.store.root))[mode]['ready']:
                        raise ValueError('The model setup finished without all required files. Try the download again.')
                update(status='complete', stage='Model ready', progress=100, message='Ready to process this selection.')
                return

            with operation(service.store, 'media', 'Revoice audio tools', 'revoice-audio-' + job['id']):
                update(status='running', progress=3, stage='Reading the selection', message='Copying the selected audio for preview.')
                asset, path, start = source
                frames = round(selection.end * RATE) - round(selection.start * RATE)
                with TemporaryDirectory(prefix='audio-selection-', dir=folder) as directory:
                    if shutil.disk_usage(folder).free < 8 * 1024**2 + frames * 4:
                        raise ValueError('Free up disk space to prepare this audio selection.')
                    work = Path(directory)
                    original = work / 'selection.wav'
                    if selection.track_id:
                        await owned_thread(export_selected, service, row, path, selection, original, stop)
                    else:
                        await owned_thread(_prepare_frames, path, original, frames, stop, start=start)
                    digest = await owned_thread(_selection_digest, original, stop) if selection.mode != 'restore' else None
                    signature = None
                    drum_stem = _isolated_drums(row, selection, asset, path)
                    if selection.mode in SEPARATORS:
                        signature = _recipe(selection.mode, digest, drum_stem)
                        saved = await owned_thread(_saved_native, service, row, selection.mode, signature, frames, stop)
                        if saved:
                            with service.lock:
                                _preview_revision(service, row['id'], selection, stop)
                                _finish_preview(selection, [item for item, _ in saved],
                                                ['Reused separation results for the same source audio.', TOOL_NOTES[selection.mode]],
                                                update, reused=True)
                            return
                    if shutil.disk_usage(folder).free < 50 * 1024**2 + frames * 96:
                        raise ValueError('Free up disk space or select a shorter range before processing this audio.')
                    if selection.mode == 'restore':
                        result, notes = await restore(service, selection, original, frames, work, stop, update, model_report)
                        outputs = [('restored', result)]
                    elif selection.mode == 'split':
                        outputs, notes = await separate(service, row, asset, start, original, frames, work, stop,
                                                        update, model_report, digest)
                    else:
                        model_input = original
                        if selection.mode == 'drums' and not drum_stem:
                            music = await owned_thread(_saved_native, service, row, 'music', _recipe('music', digest), frames, stop)
                            if music:
                                model_input = next(path for item, path in music if item['audio_role'] == 'drums')
                        outputs, notes = await prepare_native(service, selection.mode, model_input, frames, work, stop,
                                                              update, model_report, drum_stem=drum_stem or model_input != original)
                        if model_input != original:
                            notes.insert(0, 'Reused the isolated drums from this selection’s music stems.')
                    await owned_thread(publish, service, row['id'], selection, job['id'], original, outputs, work,
                                       stop, notes, update, signature)
    except (asyncio.CancelledError, ImportCancelled, InterruptedError):
        if job['status'] != 'complete':
            update(status='cancelled', stage='Stopped', progress=None, message='Audio processing stopped. Timeline edits are saved.')
    except (HTTPException, ValueError) as error:
        message = error.detail if isinstance(error, HTTPException) else str(error)
        update(status='failed', stage='Could not finish', progress=None, message=str(message)[:480])
    except Exception:
        log.exception('Local Revoice audio processing failed for %s', row['id'])
        update(status='failed', stage='Could not finish', progress=None,
               message='The local audio tool could not finish. Check the audio and available models, then try again.')


@router.get('')
async def get_audio_tools(identifier: str, request: Request):
    service = host(request)
    row = service.project(identifier)
    models = await owned_thread(model_status, service.store.root)
    capabilities = await readiness(service, row, models)
    models['split'] = {**models['scene'], 'ready': capabilities['split_any'],
                       'prepared_excerpt': capabilities['split_prepared'],
                       'message': 'Ready to split any selection.' if capabilities['split_any'] else models['scene']['message']}
    return {'capabilities': capabilities, 'models': models, 'job': read_job(service, row)}


def enqueue(service, row, selection, kind, source=None):
    identifier = row['id']
    if identifier in service.tasks:
        raise HTTPException(409, 'This excerpt already has work in progress.')
    if len(service.tasks) >= 8:
        raise HTTPException(429, 'Revoice already has eight queued jobs. Try again when one finishes.')
    job = {'id': uuid4().hex[:12], **selection.model_dump(), 'kind': kind, 'status': 'queued', 'stage': 'Queued',
           'progress': None, 'message': 'Waiting for the local audio worker.', 'proposals': [], 'original_url': None}
    atomic_json(receipt_path(service, row), job)
    stop = Event()
    task = asyncio.create_task(run(service, row, selection, source, job, stop), name=task_name(job['id']))
    service.tasks[identifier] = task, stop
    task.add_done_callback(lambda current: service.tasks.pop(identifier, None)
                           if (service.tasks.get(identifier) or (None,))[0] is current else None)
    return job


@router.post('', status_code=202)
async def queue_audio_tool(identifier: str, selection: AudioSelection, request: Request):
    service = host(request, changing=True)
    row = service.project(identifier)
    if not ffmpeg_tool('ffmpeg', required=False):
        raise HTTPException(409, 'Install the media tools from Mymio Setup before processing audio.')
    source = validate_source(service, row, selection)
    if selection.mode != 'restore':
        models = await owned_thread(model_status, service.store.root)
        row = service.project(identifier)
        source = validate_source(service, row, selection)
        if selection.mode == 'split':
            capabilities = await readiness(service, row, models)
            ready = capabilities['split_any'] or bool(split_sources(service, row, source[0]))
        else:
            ready = models[selection.mode]['ready']
        if not ready:
            raise HTTPException(409, 'Download the model in Audio tools before processing this selection.')
    return enqueue(service, row, selection, 'process', source)


@router.post('/install', status_code=202)
async def queue_audio_model(identifier: str, selection: AudioModel, request: Request):
    service = host(request, changing=True)
    return enqueue(service, service.project(identifier), selection, 'install')


@router.delete('')
async def cancel_audio_tool(identifier: str, request: Request):
    service = host(request, changing=True)
    row = service.project(identifier)
    job = read_job(service, row)
    running = service.tasks.get(identifier)
    if not job or job['status'] not in ACTIVE or not running or running[0].get_name() != task_name(job['id']):
        return {'stopping': False}
    task, stop = running
    stop.set()
    if job['status'] == 'queued':
        task.cancel()
        atomic_json(receipt_path(service, row), {**job, 'status': 'cancelled', 'stage': 'Stopped',
                                                'message': 'Audio processing stopped. Timeline edits are saved.'})
    return {'stopping': True}

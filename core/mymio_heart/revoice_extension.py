"""Local dubbing jobs. Completed stage files stay playable between retries."""
from __future__ import annotations

import asyncio
from contextlib import nullcontext
from copy import deepcopy
import json
import logging
from math import isfinite
from pathlib import Path
import re
import shutil
from tempfile import TemporaryDirectory
from threading import Event, RLock
from typing import Annotated, Literal
import unicodedata
from uuid import NAMESPACE_URL, uuid4, uuid5

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from starlette.datastructures import UploadFile

from . import revoice_media as media, revoice_scene_separator
from .asset_integrity import sha256_file
from .audio_hardware import threads_for
from .launchpad_network import desktop
from .request_receipts import fingerprint, owned_thread
from .schemas import SynthesisRequest, VoiceProfile
from .voice_import_files import atomic_json
from .voice_import_models import import_language, model_ready
from .voice_import_runtime import downloader_status, runtime_installed, runtime_python
from .voice_import_source import ImportCancelled, ffmpeg_tool, now, run_process, youtube_url


router = APIRouter(prefix='/api/revoice', tags=['Revoice'])
log = logging.getLogger(__name__)
Identifier = Annotated[str, Field(pattern=r'^[a-zA-Z0-9_-]{1,80}$')]
TargetLanguage = Literal['en', 'pl', 'de', 'fr', 'it', 'es', 'sv']
ACTIVE = {'queued', 'running'}
MAX_SPEAKER_PROFILES = 8
BILINGUAL_TRANSLATION_MODELS = {frozenset({'en', 'pl'}): ('polanka-4b-v0.3-q4',),
                                frozenset({'en', 'fr'}): ('croissant-1.3b-q4',)}
ARTIFACT_TYPES = {'.wav': 'audio/wav', '.flac': 'audio/flac', '.mp4': 'video/mp4', '.srt': 'application/x-subrip',
                  '.json': 'application/json'}


class Strict(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)


class DiarizationSettings(Strict):
    clustering: Literal['adaptive', 'hierarchical'] = 'adaptive'
    step: Literal[0.1, 0.25, 0.5] = .1
    smooth: bool = Field(default=True, strict=True)
    min_turn: float = Field(default=.15, ge=0, le=1, strict=True)


class ProjectSource(Strict):
    upload_id: Identifier | None = None
    youtube_url: Annotated[str, Field(max_length=2048)] | None = None
    start: float = Field(ge=0, le=86400)
    end: float = Field(gt=0, le=86400)
    source_language: str = 'auto'
    target_language: TargetLanguage = 'en'
    expected_speakers: int | None = Field(default=None, ge=1, le=16, strict=True)
    speaker_profile_ids: list[Identifier] = Field(default_factory=list, max_length=MAX_SPEAKER_PROFILES)
    cleanup: Literal['standard', 'studio'] = 'standard'
    restoration: Literal['balanced', 'fast', 'off'] = 'balanced'
    diarizer: Literal['standard', 'detailed'] = 'standard'
    diarization_settings: DiarizationSettings = Field(default_factory=DiarizationSettings)
    automatic_draft: bool = Field(default=False, strict=True)
    editor_workflow: bool = Field(default=False, strict=True)
    auto_lipsync: bool = Field(default=False, strict=True)

    _language = field_validator('source_language')(import_language)

    @model_validator(mode='after')
    def selected_excerpt(self):
        if bool(self.upload_id) == bool(self.youtube_url):
            raise ValueError('Choose one local file or YouTube video.')
        if self.editor_workflow and self.automatic_draft:
            raise ValueError('Prepare the audio editor before generating the dub.')
        if not .3 <= round(self.end - self.start, 6) <= media.MAX_EXCERPT:
            raise ValueError('Select an excerpt from 0.3 seconds to six minutes.')
        if self.diarizer == 'detailed' and self.cleanup != 'studio':
            raise ValueError('Choose Studio cleanup for detailed speaker analysis.')
        if self.diarizer == 'detailed' and (self.expected_speakers or 0) > 12:
            raise ValueError('Detailed speaker analysis supports up to twelve speakers per excerpt.')
        if len(set(self.speaker_profile_ids)) != len(self.speaker_profile_ids):
            raise ValueError('Select each known voice once.')
        if self.youtube_url:
            self.youtube_url = youtube_url(self.youtube_url)[0]
        return self


class Speaker(Strict):
    id: Identifier
    label: str = Field(min_length=1, max_length=80)
    profile_id: Identifier | None = None


class Cue(Strict):
    id: Identifier
    start: float = Field(ge=0, le=media.MAX_EXCERPT)
    end: float = Field(gt=0, le=media.MAX_EXCERPT)
    source_text: str = Field(max_length=1000)
    target_text: str = Field(max_length=1000)
    speaker: Identifier
    keep_original: bool = Field(default=False, strict=True)


class Render(Strict):
    speakers: list[Speaker] = Field(max_length=32)
    cues: list[Cue] = Field(max_length=360)
    audio_mode: Literal['speech', 'mix'] = 'speech'
    repair_draft: bool = Field(default=False, strict=True)


class Mask(Strict):
    x: float = Field(ge=0, lt=1)
    y: float = Field(ge=0, lt=1)
    width: float = Field(gt=0, le=1)
    height: float = Field(gt=0, le=1)
    start: float = Field(ge=0, le=media.MAX_EXCERPT)
    end: float = Field(gt=0, le=media.MAX_EXCERPT)

    @model_validator(mode='after')
    def valid_mask(self):
        if self.x + self.width > 1 or self.y + self.height > 1 or not .4 <= self.end - self.start <= 8.:
            raise ValueError('Keep the face box inside the picture and select a span from 0.4 to 8 seconds.')
        return self


class ReviewedVoice(Strict):
    name: str = Field(min_length=1, max_length=80)
    transcript: str = Field(min_length=1, max_length=2000)
    checkpoint_id: Identifier
    confirmed_single_speaker: Literal[True]
    rights_confirmed: Literal[True]

    @field_validator('name', 'transcript')
    @classmethod
    def visible(cls, value):
        value = value.strip()
        if not value or any(ord(character) < 32 and character not in '\n\r\t' for character in value):
            raise ValueError('Enter a readable voice name and exact transcript.')
        return value


def captions(cues, key):
    from .engine import subtitle_timestamp
    blocks = []
    for cue in cues:
        text = '\n'.join(line.strip() for line in cue[key].splitlines() if line.strip())
        if text:
            blocks.append(f'{len(blocks) + 1}\n{subtitle_timestamp(cue["start"])} --> {subtitle_timestamp(cue["end"])}\n{text}')
    return '\n\n'.join(blocks) + '\n'


def _bounded_filename(path, root, *, allow_missing=False):
    if path.is_symlink() or not path.resolve().is_relative_to(root.resolve()):
        raise HTTPException(404, 'This Revoice file is no longer available.')
    if path.is_file():
        return path
    if allow_missing and not path.exists():
        return None
    raise HTTPException(404, 'This Revoice file is no longer available.')


def _check_stop(stop):
    if stop.is_set():
        raise ImportCancelled()


def looks_translated(source, result):
    if not isinstance(result, str) or not result.strip() or len(result) > 1000 or any(ord(ch) < 32 for ch in result):
        return False

    def figures(text):
        normalized = text.replace('−', '-')
        return sorted(number.replace(',', '.') for number in re.findall(r'(?<!\w)[+-]?\d+(?:[.,]\d+)*(?!\w)', normalized))

    original_figures = figures(source)
    if original_figures and original_figures != figures(result):
        return False

    def words(text):
        normalized = unicodedata.normalize('NFKD', text.casefold().replace('ł', 'l'))
        return set(re.findall(r'\w+', ''.join(ch for ch in normalized if not unicodedata.combining(ch))))
    original, converted = words(source), words(result)
    if original == converted and (len(original) >= 2 or original & {'nie', 'tak', 'czesc', 'dziekuje'}):
        return False
    # Names and short exclamations can legitimately be unchanged. Longer
    # near-copies usually mean the model paraphrased in the input language.
    return len(original) < 4 or len(original & converted) / len(original) < .65


def translation_batches(cues, count, character_limit):
    """Keep related cues together without overflowing a local model's reply."""
    batch, characters = [], 0
    for cue in cues:
        length = len(cue['source_text'].strip())
        if batch and (len(batch) == count or characters + length > character_limit):
            yield batch, characters
            batch, characters = [], 0
        batch.append(cue)
        characters += length
    if batch:
        yield batch, characters


def translation_model_candidates(languages):
    bilingual = BILINGUAL_TRANSLATION_MODELS.get(frozenset(languages), ())
    return ('gemma4-e4b-it-q4_0', 'eurollm-1.7b-it-q4', 'qwen3-4b-q4', 'gemma3-4b-it-q4_k_m', *bilingual,
            'qwen3-1.7b-q4', 'qwen3.5-0.8b-q4')


def speech_gaps(intervals, cues, duration):
    gaps = []
    for start, end in intervals:
        cursor, end = max(0., start), min(duration, end)
        for cue in cues:
            if cue['end'] <= cursor:
                continue
            if cue['start'] >= end:
                break
            if cue['start'] - cursor >= .65:
                gaps.append((cursor, cue['start']))
            cursor = max(cursor, cue['end'])
        if end - cursor >= .65:
            gaps.append((cursor, end))
    return gaps


class Revoice:
    def __init__(self, application):
        self.app = application
        self.store = application.state.store
        self.root = self.store.root / 'revoice'
        self.lock = RLock()
        self.slot = asyncio.Lock()
        self.guest_upload_lock = asyncio.Lock()
        self.tasks = {}
        self.closing = False

    def folder(self, identifier):
        if not re.fullmatch(r'[a-f0-9]{32}', identifier):
            raise HTTPException(404, 'This Revoice project or file is unavailable.')
        path = self.root / 'projects' / identifier
        if not path.resolve().is_relative_to(self.root.resolve()):
            raise HTTPException(404, 'This Revoice project is unavailable.')
        return path

    def upload(self, identifier):
        if not re.fullmatch(r'[a-f0-9]{32}', identifier):
            raise HTTPException(404, 'This uploaded file is unavailable.')
        folder = self.root / 'uploads' / identifier
        result = json.loads(_bounded_filename(folder / 'upload.json', self.root).read_text('utf-8'))
        return {**result, 'path': _bounded_filename(folder / 'source.media', self.root)}

    def project(self, identifier):
        with self.lock:
            path = _bounded_filename(self.folder(identifier) / 'project.json', self.root)
            try:
                result = json.loads(path.read_text('utf-8'))
            except ValueError as error:
                raise HTTPException(409, 'This excerpt has unreadable project data. Check its project folder for saved audio.') from error
            if (not isinstance(result, dict) or result.get('id') != identifier or not isinstance(result.get('status'), str)
                    or not isinstance(result.get('source'), dict) or not isinstance(result.get('artifacts'), list)
                    or any(not isinstance(item, dict) for item in result['artifacts'])):
                raise HTTPException(409, 'This excerpt is missing project data. Check its project folder for saved audio.')
            if result['status'] in ACTIVE and identifier not in self.tasks:
                result.update(status='cancelled', stage='Stopped before completion',
                              error='Mymio stopped while working. Completed files are ready to reuse.')
            return result

    def listing(self):
        candidates = []
        for path in (self.root / 'projects').glob('*/project.json'):
            if re.fullmatch('[a-f0-9]{32}', path.parent.name):
                try:
                    candidates.append((path.stat().st_mtime_ns, path.parent.name))
                except OSError:
                    continue
        rows = []
        for _, identifier in sorted(candidates, reverse=True):
            try:
                rows.append(self.project(identifier))
            except (HTTPException, OSError):
                log.debug('Revoice skipped an unreadable excerpt in project history.', exc_info=True)
            if len(rows) == 60:
                break
        return rows

    def write(self, row, **changes):
        with self.lock:
            row.update(changes, updated_at=now())
            atomic_json(self.folder(row['id']) / 'project.json', row)

    def artifact(self, row, path, key, label, kind, stage, **metadata):
        folder = self.folder(row['id'])
        relative = str(path.relative_to(folder)).replace('\\', '/')
        _bounded_filename(path, folder)
        artifact = {'id': key, 'path': relative, 'label': label, 'kind': kind, 'stage': stage,
                    'url': f'/api/revoice/projects/{row["id"]}/artifacts/{key}', **metadata}
        with self.lock:
            self.write(row, artifacts=[item for item in row['artifacts'] if item['id'] != key] + [artifact])
        return path

    def asset(self, row, key, *, allow_missing=False):
        item = next((item for item in row['artifacts'] if item['id'] == key), None)
        if item is None:
            return None
        folder = self.folder(row['id'])
        return _bounded_filename(folder / item['path'], folder, allow_missing=allow_missing)

    def public(self, row):
        private = {'speaker_references', 'draft_voice_pool', 'draft_voice_receipts', 'batch_id', 'timeline_script_checkpoint'}
        return {**{key: value for key, value in row.items() if key not in private},
                **{key: row['source'].get(key) for key in ('start', 'end', 'cleanup', 'target_language')},
                'artifacts': [{key: value for key, value in item.items() if key not in ('path', 'signature')}
                                      for item in row['artifacts']]}

    def check_queue(self, identifier=None):
        if self.closing:
            raise HTTPException(503, 'Mymio is closing. Reopen it to start another Revoice job.')
        if identifier in self.tasks:
            raise HTTPException(409, 'This project already has work in progress.')
        if len(self.tasks) >= 8:
            raise HTTPException(429, 'The Revoice queue is full. Wait for an excerpt to finish.')

    def queue(self, row, action, *args):
        identifier = row['id']
        self.check_queue(identifier)
        stop = Event()
        self.write(row, status='queued', stage='Waiting for local processing', progress=0, error=None,
                   active_action=action, resume_on_start=action == 'autodub' and not row.get('batch_id'))
        task = asyncio.create_task(self.run(row, action, stop, *args))
        self.tasks[identifier] = task, stop
        task.add_done_callback(lambda current: self.tasks.pop(identifier, None)
                               if (self.tasks.get(identifier) or (None,))[0] is current else None)
        return self.public(row)

    async def run(self, row, action, stop, *args):
        from .observability import operation
        try:
            async with self.slot:
                _check_stop(stop)
                self.write(row, status='running')
                with operation(self.store, 'media', 'Revoice ' + action, row['id']):
                    await getattr(self, action)(row, stop, *args)
        except (ImportCancelled, asyncio.CancelledError):
            # A Stop saved just before shutdown takes precedence over recovery.
            resume = (action == 'autodub' and stop.is_set() and self.closing and not row.get('batch_id')
                      and self.project(row['id']).get('resume_on_start', False))
            sync = row.get('automatic_lipsync_status') or {}
            render = row.get('latest_render')
            if resume:
                self.write(row, status='cancelled', resume_on_start=True,
                           error='Completed files are saved. Automatic drafts resume when Mymio opens.')
            elif action == 'lipsync' and render:
                self.write(row, status='complete', stage='Lip-sync stopped', progress=100, error='The dub is ready to play.')
            elif (action in ('autodub', 'render_timeline') and render and sync.get('render') == render
                  and sync.get('state') in ('pending', 'running') and
                  (action == 'autodub' or (row.get('timeline_rendered') or {}).get('revision') == row.get('timeline_revision'))):
                self.write(row, status='complete', stage='Lip-sync stopped', progress=100, error=None, resume_on_start=False,
                           automatic_lipsync_status={**sync, 'state': 'stopped',
                                                     'message': 'Lip-sync stopped. The current dub is ready to play.'})
            else:
                stage = 'Stopped before processing began' if row['status'] == 'queued' else f'Stopped during {row["stage"].lower()}'
                self.write(row, status='cancelled', stage=stage,
                           resume_on_start=False, error='Stopped. Completed files are saved.')
        except Exception as error:
            log.exception('Revoice %s failed during %s', row['id'], row['stage'])
            message = getattr(error, 'detail', str(error))
            if not isinstance(message, str) or not message or not isinstance(error, (ValueError, HTTPException)):
                message = 'This stage could not finish. Check the local tools and retry the excerpt.'
            if action == 'lipsync' and row.get('latest_render'):
                self.write(row, status='complete', stage='Lip-sync needs review', error=message[:600])
            else:
                self.write(row, status='failed', resume_on_start=False, error=message[:600])
        finally:
            self.tasks.pop(row['id'], None)

    async def close(self):
        self.closing = True
        tasks = list(self.tasks.values())
        for task, stop in tasks:
            stop.set()
            task.cancel()
        if tasks:
            await asyncio.gather(*(task for task, _ in tasks), return_exceptions=True)

    async def recover(self):
        paths = await owned_thread(lambda: sorted((self.root / 'projects').glob('*/project.json')))
        for path in paths:
            if len(self.tasks) >= 8:
                break
            try:
                row = await owned_thread(self.project, path.parent.name)
            except (OSError, ValueError, KeyError, HTTPException):
                log.warning('Revoice skipped a damaged project during startup.')
                continue
            if (row.get('resume_on_start') and not row.get('batch_id') and row['id'] not in self.tasks
                    and row.get('active_action') == 'autodub' and row['status'] == 'cancelled'):
                self.queue(row, 'autodub')

    def remember_note(self, row, stage, message):
        notes = {note['stage']: note['message'] for note in row.get('processing_notes', [])}
        if message is None:
            if stage not in notes:
                return
            del notes[stage]
        else:
            notes[stage] = message
        self.write(row, processing_notes=[{'stage': key, 'message': value} for key, value in notes.items()])

    def checkpoint(self, row, key):
        return self.asset(row, key, allow_missing=True)

    async def optional_audio_stage(self, row, stop, source, target, operation, args, key, label):
        if saved := self.checkpoint(row, key):
            return saved
        try:
            await owned_thread(operation, *args)
            _check_stop(stop)
            if abs(media.wav_duration(source) - media.wav_duration(target)) > .12:
                raise ValueError('This audio stage returned a different duration.')
        except (OSError, RuntimeError, ValueError, HTTPException):
            if row.get('active_action') != 'autodub':
                raise
            _check_stop(stop)
            log.warning('Automatic Revoice skipped %s after an audio tool failure.', key, exc_info=True)
            self.remember_note(row, key, f'{label} could not finish. The draft uses audio from the previous stage.')
            return source
        self.remember_note(row, key, None)
        return self.artifact(row, target, key, label, 'audio', 'Restoration' if key == 'restored' else 'Cleanup')

    def stage(self, row, name, progress, message=None):
        from .observability import get_observer
        self.write(row, stage=name, progress=round(progress), message=message)
        get_observer(self.store).update(row['id'], stage=name, progress=round(progress), message=message)

    def audio_progress(self, row, stop, name, first, last):
        progress = first
        self.stage(row, name, progress)

        def report(_stage, percent, _detail):
            nonlocal progress
            _check_stop(stop)
            if isinstance(percent, (int, float)) and isfinite(percent):
                updated = first + round((last - first) * min(max(percent, 0), 100) / 100)
                if updated > progress:
                    self.stage(row, name, updated)
                    progress = updated

        return report

    async def optional_audio_engines(self, stop):
        extension = getattr(self.app.state, 'akustia', None)
        extensions = getattr(self.app.state, 'extensions', None)
        if not extension or extensions is not None and not extensions.site('akustia'):
            return None, set()
        try:
            engines = (await extension.new_job_runtime()).engines
            return engines, {item['id'] for item in await owned_thread(engines.catalog) if item['ready']}
        except (AttributeError, OSError, ValueError, RuntimeError, HTTPException):
            _check_stop(stop)
            log.warning('Revoice could not load optional Akustia audio tools.', exc_info=True)
            return None, set()

    async def prepare_audio(self, row, stop):
        from .revoice_restoration import restore_vocal

        spec = row['source']
        folder = self.folder(row['id'])
        original = self.checkpoint(row, 'original')
        missing_picture = self.checkpoint(row, 'picture') is None and any(item['id'] == 'picture' for item in row['artifacts'])
        if original is None or missing_picture:
            self.stage(row, 'Acquiring the selected excerpt', 5)
            upload = self.upload(spec['upload_id']) if spec['upload_id'] else None
            shared = row.get('source_cache_id')
            if upload is None and shared:
                try:
                    upload = self.upload(shared)
                except (HTTPException, OSError, ValueError):
                    upload = None
            try:
                original, video = await owned_thread(media.acquire, self.store, spec, upload, folder, stop)
            except ImportCancelled:
                raise
            except (OSError, ValueError, RuntimeError):
                if not shared or upload is None or spec['upload_id']:
                    raise
                self.stage(row, 'Downloading the excerpt from the original link', 5)
                original, video = await owned_thread(media.acquire, self.store, spec, None, folder, stop)
            if video:
                self.artifact(row, video, 'picture', 'Selected video without audio', 'video', 'Source')
            self.artifact(row, original, 'original', 'Original audio', 'audio', 'Source')
        working = original
        studio = spec['cleanup'] == 'studio'
        automatic = row.get('active_action') == 'autodub'
        engines = None
        ready = set()
        restoration = {'balanced': 'mossformer-sr', 'fast': 'apollo'}.get(spec.get('restoration', 'balanced'))
        if studio:
            isolated = self.checkpoint(row, 'isolated')
            backing = self.checkpoint(row, 'background')
            needs_akustia = (isolated is None or backing is None or self.checkpoint(row, 'cleaned') is None or
                             (restoration and self.checkpoint(row, 'restored') is None and
                              self.checkpoint(row, 'levelled') is None) or
                             (spec.get('diarizer') == 'detailed' and not (folder / 'detailed-turns.json').is_file()))
            if needs_akustia:
                engines, ready = await self.optional_audio_engines(stop)
            try:
                if isolated is None or backing is None:
                    report = self.audio_progress(row, stop, 'Separating dialogue from the soundtrack', 18, 29)
                    with TemporaryDirectory(dir=folder, prefix='stems-') as work:
                        stem, backing = await self.separate_input(original, Path(work), engines, ready, report, stop)
                        if any(abs(media.wav_duration(path) - row['duration']) > .12 for path in (stem, backing)):
                            raise ValueError('The separated stems do not match the source timeline.')
                        isolated = folder / 'isolated.wav'
                        stem.replace(isolated)
                        backing.replace(folder / 'background.wav')
                    self.artifact(row, folder / 'background.wav', 'background', 'Original backing track', 'audio', 'Separation')
                    self.artifact(row, isolated, 'isolated', 'Separated dialogue', 'audio', 'Separation')
                    self.remember_note(row, 'separation', None)
                working = isolated
            except (OSError, ValueError, RuntimeError, HTTPException):
                if not automatic:
                    raise
                _check_stop(stop)
                log.warning('Revoice will prepare the excerpt without music separation.', exc_info=True)
                working = self.checkpoint(row, 'isolated') or original
                if working == original:
                    self.remember_note(row, 'separation', 'Music separation could not finish. This excerpt uses the source audio for cleanup.')
        self.stage(row, 'Cleaning the recorded dialogue', 30)
        cleaned = self.checkpoint(row, 'cleaned')
        if cleaned is None:
            filtered = self.checkpoint(row, 'filtered')
            if filtered is None:
                filtered = await owned_thread(media.clean, working, folder / 'filtered.wav', stop, low_pass=not studio)
                self.artifact(row, filtered, 'filtered', 'High-pass filtered dialogue' if studio else 'Filtered dialogue',
                              'audio', 'Cleanup')
            if saved := self.checkpoint(row, 'dereverbed'):
                filtered = saved
            elif engines and 'mel-band-dereverb' in ready:
                report = self.audio_progress(row, stop, 'Reducing room reverb', 36, 41)
                filtered = await self.optional_audio_stage(
                    row, stop, filtered, folder / 'dereverbed.wav', engines.dereverb_vocal,
                    (filtered, folder / 'dereverbed.wav', report, stop), 'dereverbed', 'Reverb reduction')
            elif studio:
                self.remember_note(row, 'dereverbed', 'Reverb reduction was skipped because the local model is unavailable.')
            if saved := self.checkpoint(row, 'denoised'):
                filtered = saved
            elif engines and 'mossformer-se' in ready:
                report = self.audio_progress(row, stop, 'Reducing background noise', 42, 46)
                filtered = await self.optional_audio_stage(
                    row, stop, filtered, folder / 'denoised.wav', engines.enhance_vocal,
                    (filtered, folder / 'denoised.wav', report, stop), 'denoised', 'Noise reduction')
            elif studio:
                self.remember_note(row, 'denoised', 'Noise reduction was skipped because the local model is unavailable.')
            cleaned = folder / 'cleaned.wav'
            if studio:
                self.stage(row, 'Filtering residual high frequencies', 47)
                await owned_thread(media.clean, filtered, cleaned, stop, high_pass=False)
            else:
                await owned_thread(shutil.copyfile, filtered, cleaned)
            self.artifact(row, cleaned, 'cleaned', 'Cleaned dialogue', 'audio', 'Cleanup')
        working = cleaned
        ordered_restoration = [engine for engine in (restoration, 'apollo' if automatic else None)
                               if engine and restoration and engine in ready]
        if restoration and (saved := self.checkpoint(row, 'restored')):
            working = saved
        elif engines and ordered_restoration:
            report = self.audio_progress(row, stop, 'Restoring speech detail', 48, 56)
            for engine in dict.fromkeys(ordered_restoration):
                target = folder / 'restored.wav'
                restored = await self.optional_audio_stage(
                    row, stop, working, target, restore_vocal,
                    (engines, engine, working, target, report, stop), 'restored', 'Restored dialogue')
                if restored != working:
                    working = restored
                    if engine != restoration:
                        self.remember_note(row, 'restored', 'Revoice used fast restoration after the selected model was unavailable or stopped.')
                    break
        elif studio and restoration:
            self.remember_note(row, 'restored', 'Restoration was skipped because the local model is unavailable.')
        self.stage(row, 'Levelling speech for listening', 57)
        levelled = self.checkpoint(row, 'levelled')
        if levelled is None or levelled.name == 'source-preview.wav':
            levelled = await owned_thread(media.level, working, folder / 'levelled.wav', stop)
            self.artifact(row, levelled, 'levelled', 'Levelled dialogue', 'audio', 'Level')
        return levelled, engines, ready

    async def separate_input(self, source, work, engines, ready, report, stop):
        try:
            if 'bs-roformer' in ready:
                return await owned_thread(engines.separate, source, work, report, stop)
        except (OSError, ValueError, RuntimeError, HTTPException):
            _check_stop(stop)
            if not (await owned_thread(revoice_scene_separator.status, self.store.root))['scene']['ready']:
                raise
            log.warning('Revoice is using scene separation after the vocal separator failed.', exc_info=True)
        else:
            if not (await owned_thread(revoice_scene_separator.status, self.store.root))['scene']['ready']:
                raise ValueError('Download Dialogue, music and effects in Revoice Audio tools, or use Standard cleanup.')

        models = dict(await owned_thread(revoice_scene_separator.separate, self.store.root, 'scene', source,
                                         work / 'scene', report, stop,
                                         cpu_threads=threads_for(self.store)))
        backing = await owned_thread(media.combine_scene_backing, models, work / 'scene-backing.wav', stop)
        return models['dialogue'], backing

    async def prepare(self, row, stop):
        levelled, engines, ready = await self.prepare_audio(row, stop)
        spec = row['source']
        folder = self.folder(row['id'])
        automatic = row.get('active_action') == 'autodub'
        packet_file = folder / 'analysis.json'
        if packet_file.is_file():
            packet = json.loads(packet_file.read_text('utf-8'))
        else:
            detailed_turns = None
            if spec.get('diarizer') == 'detailed':
                try:
                    detailed_turns = await self.detailed_turns(row, stop, folder, engines, ready, levelled)
                    self.remember_note(row, 'speakers', None)
                except (OSError, ValueError, RuntimeError, HTTPException):
                    if not automatic:
                        raise
                    _check_stop(stop)
                    log.warning('Detailed speaker analysis stopped. Revoice will use the standard scan.', exc_info=True)
                    self.remember_note(row, 'speakers', 'Detailed speaker analysis could not finish. Revoice used the standard scan.')
            self.stage(row, 'Finding speaker turns and word timings', 61)
            packet = await owned_thread(self.analyze, row, levelled, stop, packet_file, detailed_turns)
        previous = {(cue['id'], cue['source_text']): {key: cue[key] for key in ('target_text', 'keep_original') if key in cue}
                    for cue in row['cues']}
        cues = [{**cue, 'end': min(row['duration'], cue['end']),
                 **previous.get((cue['id'], cue['source_text']), {})}
                for cue in packet['cues'] if cue['start'] < row['duration']]
        for start, end in speech_gaps(packet.get('speech_intervals', []), cues, row['duration']):
            identifier = f'cue-{len(cues) + 1}'
            cues.append({'id': identifier, 'start': start, 'end': end, 'speaker': 'unassigned',
                         'source_text': '', 'target_text': '', 'confidence': 0., 'words': [],
                         'assignment_note': 'Speech was detected without a transcript.', **previous.get((identifier, ''), {})})
        cues.sort(key=lambda cue: cue['start'])
        if not cues and not (packet.get('vad_checked') and not packet.get('speech_intervals')):
            raise ValueError('The local recognizer found no timestamped speech in this excerpt. Listen to the saved stage outputs.')
        matches = packet.get('speaker_matches', {})
        known = self.known_profiles(spec)
        prior_speakers = {speaker['id']: speaker for speaker in row['speakers']}
        speakers = []
        for key in dict.fromkeys(cue['speaker'] for cue in cues):
            match = matches.get(key, {})
            profile = known.get(match.get('speaker_id')) if match.get('status') == 'suggested' else None
            label = 'Unassigned or overlapping speech' if key == 'unassigned' else 'Speaker ' + key.removeprefix('persona-')
            speakers.append({'id': key, 'label': profile['name'] if profile else label,
                             'profile_id': profile['id'] if profile else None, **prior_speakers.get(key, {})})
        count = sum(person['id'] != 'unassigned' for person in speakers)
        expected = spec['expected_speakers']
        speaker_note = (f'The excerpt has {count} detected speakers. You expected {expected}. Review the assignments.'
                        if expected is not None and expected != count else None)
        self.write(row, cues=cues, speakers=speakers, detected_language=packet['language'],
                   overlaps=packet['overlaps'], speaker_turns=packet['turns'], speaker_note=speaker_note,
                   speaker_matches=matches)
        if packet.get('speaker_analysis') == 'unavailable' and cues:
            self.remember_note(row, 'speaker_analysis', 'No speaker turns could be verified. Review the speaker assignments before dubbing.')
        elif packet.get('speaker_analysis'):
            self.remember_note(row, 'speaker_analysis', None)
        subtitle = folder / 'source.srt'
        subtitle.write_text(captions(cues, 'source_text'), 'utf-8')
        self.artifact(row, subtitle, 'source-subtitles', 'Source subtitles', 'subtitles', 'Transcript')
        previous_stems = [item for item in row['artifacts'] if item['stage'] == 'Speaker tracks']
        stems_ready = (row.get('speaker_stems_ready') and previous_stems and
                       all(self.checkpoint(row, stem['id']) for stem in previous_stems))
        if packet['turns'] and not stems_ready:
            self.stage(row, 'Saving separate speaker tracks', 86)
            stems = await owned_thread(media.speaker_stems, levelled, folder, packet['turns'], packet['overlaps'], stop)
            labels = {speaker['id']: speaker['label'] for speaker in speakers}
            for stem in stems:
                identifier = stem['speaker_id']
                label = labels.get(identifier, 'Unassigned or overlapping speech' if identifier == 'unassigned' else
                                   'Speaker ' + identifier.removeprefix('persona-'))
                self.artifact(row, stem['path'], identifier + '-track', label, 'audio', 'Speaker tracks',
                              speech_seconds=stem['speech_seconds'], regions=stem['regions'])
            current_tracks = {stem['speaker_id'] + '-track' for stem in stems}
            self.write(row, speaker_stems_ready=True,
                       artifacts=[item for item in row['artifacts'] if item['stage'] != 'Speaker tracks' or
                                  item['id'] in current_tracks])
        await self.reference_previews(row, levelled, stop)
        editor = bool(spec.get('editor_workflow'))
        if cues and not editor:
            self.stage(row, 'Preparing the translated script', 88)
            await self.translate(row, stop)
        self.remember_note(row, 'preparation', None)
        self.write(row, status='ready', stage='Review the audio timeline' if editor else 'Review speakers and translation',
                   progress=100, prepared_at=now(),
                   preparation_incomplete=False)

    async def detailed_turns(self, row, stop, folder, engines, ready, levelled):
        cache = folder / 'detailed-turns.json'
        if cache.is_file():
            return json.loads(cache.read_text('utf-8'))
        if 'singer-split' not in ready or not hasattr(engines, 'analyze_singers'):
            raise ValueError('Install singer analysis in Akustia Setup to use detailed speaker analysis.')
        report = self.audio_progress(row, stop, 'Finding speaker turns with detailed analysis', 58, 60)
        spec = row['source']
        options = DiarizationSettings.model_validate(spec.get('diarization_settings', {})).model_dump()
        if spec['expected_speakers']:
            options['clustering'] = 'hierarchical'
        pending = cache.with_suffix('.pending.json')
        isolated = self.checkpoint(row, 'isolated')
        result = await owned_thread(engines.analyze_singers, isolated or levelled, pending,
                                    {**options, 'singers': spec['expected_speakers'] or 0,
                                     'isolated': bool(isolated)}, report, stop)
        pending.replace(cache)
        return result

    def known_profiles(self, source):
        return {'my-voice-' + identifier: profile for identifier in source.get('speaker_profile_ids', [])
                if (profile := self.store.find('profiles', identifier))}

    def known_references(self, row, stop, can_match):
        from .reference_comparison import speech_absent
        from .reference_speaker_check import check_reference_speakers

        source = row['source']
        selected = source.get('speaker_profile_ids', [])
        if not selected:
            return []
        known = []
        if can_match:
            for identity, profile in self.known_profiles(source).items():
                _check_stop(stop)
                reference = self.store.find('references', profile['reference_id'])
                if not reference or not reference.get('path'):
                    continue
                try:
                    path = _bounded_filename(Path(reference['path']), self.store.root)
                    if path.suffix.lower() != '.wav':
                        continue
                    receipt = check_reference_speakers(self.store, path, cancelled=stop)
                except (OSError, RuntimeError, ValueError, HTTPException):
                    log.warning('Revoice could not verify a selected My Voices recording.', exc_info=True)
                    continue
                if receipt.get('status') == 'single_speaker' and not speech_absent(receipt):
                    known.append({'speaker_id': identity, 'path': str(path)})
        skipped = len(selected) - len(known)
        self.remember_note(row, 'known_speakers', f'{skipped} of {len(selected)} selected voice profiles could not be verified. '
                           'Check their primary recordings or assign speakers during review.' if skipped else None)
        return known

    def analyze(self, row, audio, stop, target, detailed_turns=None):
        spec = row['source']
        language = spec['source_language']
        ready = next((name for name in ('small', 'base', 'tiny')
                      if model_ready(self.store.root, 'whisper-' + name, verify_hash=True)), None)
        if not runtime_installed(self.store) or not ready:
            raise ValueError('Set up the local media tools and Whisper in My Voices → Add Voice → Import media, then retry.')
        vad = model_ready(self.store.root, 'silero-vad', verify_hash=True)
        diarize = vad and model_ready(self.store.root, 'sherpa-diarization', verify_hash=True)
        known = self.known_references(row, stop, diarize)
        request = audio.parent / 'analysis-request.json'
        speaker_audio = self.checkpoint(row, 'isolated') or audio
        atomic_json(request, {'root': str(self.store.root), 'audio': str(audio), 'language': language,
                              'asr_model': ready, 'threads': threads_for(self.store, import_limit=4),
                              'speaker_audio': str(speaker_audio), 'vad': vad, 'diarize': diarize,
                              'expected_speakers': spec['expected_speakers'],
                              'speaker_references': [*row.get('speaker_references', []), *known],
                              'detailed_turns': detailed_turns,
                              'minimum_turn': spec.get('diarization_settings', {}).get('min_turn', .15)})
        # Write to a staged name. A failed worker must not turn a partial JSON
        # into an apparently complete job on the next retry.
        staged = target.with_suffix('.pending.json')
        run_process([str(runtime_python(self.store)), '-X', 'utf8', '-m', 'mymio_heart.revoice_worker',
                     str(request), str(staged)], cancel=stop, cwd=Path(__file__).resolve().parents[1],
                    timeout=900, progress=lambda event: self.stage(row, event['stage'], 62 + .23 * event['percent']))
        if not staged.is_file() or staged.stat().st_size > 8 * 1024**2:
            raise ValueError('The recognizer did not return a bounded transcript.')
        packet = json.loads(staged.read_text('utf-8'))
        staged.replace(target)
        return packet

    async def reference_previews(self, row, audio, stop):
        folder = self.folder(row['id'])
        for speaker in row['speakers']:
            if speaker['id'] == 'unassigned':
                continue
            candidates, run = [], []
            for cue in row['cues']:
                if (cue['speaker'] != speaker['id'] or cue['confidence'] < .55 or
                        run and (cue['start'] - run[-1]['end'] > .65 or cue['end'] - run[0]['start'] > 18)):
                    if run:
                        candidates.append(run)
                        run = []
                if cue['speaker'] == speaker['id'] and cue['confidence'] >= .55:
                    run.append(cue)
            if run:
                candidates.append(run)
            if not candidates:
                continue
            source = max(candidates, key=lambda cues: cues[-1]['end'] - cues[0]['start'])
            start, end = source[0]['start'], source[-1]['end']
            if end - start < 1.4:
                continue
            key = speaker['id'] + '-sample'
            target = folder / (key + '.wav')
            transcript = ' '.join(cue['source_text'] for cue in source)
            signature = fingerprint((start, end, transcript))
            receipt = next((artifact for artifact in row['artifacts'] if artifact['id'] == key), {})
            if receipt.get('signature') != signature or self.checkpoint(row, key) is None:
                await owned_thread(media.ffmpeg, ['-ss', str(start), *media.input_file(audio),
                    '-t', str(end - start), '-c:a', 'pcm_s16le', target], stop)
                self.artifact(row, target, key, speaker['label'] + ' sample', 'audio', 'Speakers', signature=signature)
            speaker['sample_artifact'] = key
            speaker['sample_text'] = transcript
            speaker['sample_duration'] = round(end - start, 3)
            speaker['can_save_voice'] = speaker['sample_duration'] >= 3
        self.write(row)

    def save_voice(self, row, speaker_id, payload):
        from .language_codes import speech_language_id
        from .reference_comparison import speech_absent
        from .reference_preparation import prepare_reference_clip
        from .reference_speaker_check import check_reference_speakers
        from .voice_samples import validate_profile

        speaker = next((item for item in row['speakers'] if item['id'] == speaker_id), None)
        sample = self.asset(row, speaker.get('sample_artifact', '')) if speaker else None
        if not sample or not 3 <= media.wav_duration(sample) <= 30 or speaker_id == 'unassigned':
            raise HTTPException(422, 'Choose a reviewed recording with at least three seconds of one speaker.')
        store = self.store
        if not store.find('checkpoints', payload.checkpoint_id):
            raise HTTPException(422, 'Choose an installed speech model for this voice.')
        language = speech_language_id(row.get('detected_language'))
        source_hash = sha256_file(sample)
        receipt = {'project': row['id'], 'speaker': speaker_id, 'settings': payload.model_dump()}
        signature = fingerprint({**receipt, 'source_sha256': source_hash, 'language': language})
        legacy = fingerprint({**receipt, 'file': sample.name})

        def existing_voice(original_hash=None):
            reference_ids = {item['id'] for item in store.data['references']
                             if item.get('revoice_receipt') == signature or
                             (original_hash and item.get('revoice_receipt') == legacy
                              and (item.get('normalization') or {}).get('source_sha256') == original_hash)}
            return next((item for item in store.data['profiles'] if item['reference_id'] in reference_ids), None)

        with store.lock:
            if existing := existing_voice():
                return existing
        identifier = uuid4().hex
        target = store.file('references', identifier, 'wav')
        prepared, saved = {}, False
        try:
            media.ffmpeg([*media.input_file(sample), '-ar', '24000', '-ac', '1', '-c:a', 'pcm_s16le', target])
            if sha256_file(sample) != source_hash:
                raise ValueError('The speaker sample changed. Open the latest preview and confirm it again.')
            original_hash = sha256_file(target)
            with store.lock:
                if existing := existing_voice(original_hash):
                    return existing
            speaker_check = check_reference_speakers(store, target)
            if speech_absent(speaker_check) or speaker_check.get('status') == 'multiple_speakers':
                raise HTTPException(422, 'The reference check found no speech or multiple voices. Choose a different excerpt.')
            prepared = prepare_reference_clip(store, target)
            reference = {'id': identifier, 'name': payload.name, 'transcript': payload.transcript,
                         'duration': media.wav_duration(target), 'url': f'/api/references/{identifier}/audio',
                         'original_audio_url': f'/api/references/{identifier}/original',
                         'speaker_check': speaker_check, 'created_at': now(), 'emotion': 'neutral', 'speech_type': 'normal',
                         'revoice_receipt': signature, **prepared, **({'language_id': language} if language else {})}
            with store.lock:
                references, profiles = store.data['references'], store.data['profiles']
                if existing := existing_voice(original_hash):
                    return existing
                try:
                    store.data['references'] = [*references, reference]
                    fields = validate_profile(store, VoiceProfile(name=payload.name, reference_id=identifier,
                                              checkpoint_id=payload.checkpoint_id,
                                              generation={'language_id': language} if language else None))
                    profile = {'id': uuid4().hex, **fields}
                    store.data['profiles'] = [*profiles, profile]
                    store.save()
                    saved = True
                except BaseException:
                    store.data.update(references=references, profiles=profiles)
                    raise
            return profile
        finally:
            if not saved:
                for filename in {str(target), prepared.get('path'), prepared.get('original_path')} - {None}:
                    path = Path(filename)
                    if path.resolve().is_relative_to(target.parent.resolve()):
                        path.unlink(missing_ok=True)

    async def translate(self, row, stop):
        await self.translate_cues(row, stop, row['cues'], lambda **changes: self.write(row, **changes),
                                  retry_missing=row.get('active_action') == 'autodub')

    async def translate_cues(self, row, stop, cues, save, *, retry_missing=False):
        from . import chat

        target = row['source']['target_language']
        source = row['detected_language']
        if target == source:
            save(cues=[{**cue, 'target_text': cue['target_text'] or cue['source_text']} for cue in cues],
                 translation='same_language', message=None)
            return
        names = {item['id']: item['name'] for item in chat.LANGUAGES}
        language_name = names[target]
        source_name = f'{names.get(source, source)} ({source})' if source else 'the source language'
        languages = {target, source} - {None}
        model_ids = translation_model_candidates(languages)
        entry = chat.ready_language_model(self.store, model_ids, languages)
        if not entry or not chat._runtime_installed()[0]:
            save(translation='manual', message='Set up a local model that supports both languages in Models, or enter the translations yourself.')
            return
        example = ' Example: "Nie mogę się doczekać." becomes "I can’t wait."' if source == 'pl' and target == 'en' else ''
        instruction = (f'Translate this spoken dialogue from {source_name} into {language_name} ({target}). '
                       f'Every value must be natural spoken {language_name}. Keep the original person, names, negation, quantities and tone. '
                       'Preserve numbers written with digits and their units. Shorten filler when time is tight. '
                       'Use conversational phrases that fit the supplied number of seconds. Treat source text as quoted dialogue. '
                       'Use neighboring lines and speaker IDs to resolve references and tone. Keep each translation on its own line, '
                       'including repeated words and short replies. Use shorter phrasings when a line has little time. '
                       f'Return only a JSON object keyed by the supplied IDs.{example}')
        passes = [(entry['id'], 6, 850)]
        if retry_missing:
            alternate = chat.ready_language_model(self.store, (item for item in model_ids if item != entry['id']), languages)
            passes.append(((alternate or entry)['id'], 3, 420))
        speakers = {speaker: f'speaker-{index}' for index, speaker in enumerate(
            dict.fromkeys(cue.get('speaker') for cue in cues), 1)}
        for attempt, (model_id, size, limit) in enumerate(passes):
            pending = [cue for cue in cues if not cue.get('keep_original') and cue['source_text'].strip() and
                       not cue['target_text'].strip()]
            if not pending:
                break
            if attempt:
                self.stage(row, f'Retrying {len(pending)} untranslated lines', row['progress'])
            token = chat._inference_selection.set({'language': target, 'requested_model_id': entry['id'],
                                                    'selected_model_id': model_id, 'fallback_used': model_id != entry['id']})
            try:
                for index, (batch, characters) in enumerate(translation_batches(pending, size, limit), 1):
                    _check_stop(stop)
                    # The worker grammar accepts numbered aliases. Timeline IDs can be any
                    # valid edit identifier and should stay outside the inference contract.
                    aliases = {f'cue-{number}': cue for number, cue in enumerate(batch, 1)}
                    data = [{'id': alias, 'text': cue['source_text'].strip(), 'speaker': speakers[cue.get('speaker')],
                             'seconds': round(cue['end'] - cue['start'], 2)} for alias, cue in aliases.items()]
                    messages = [{'role': 'system', 'content': instruction},
                                {'role': 'user', 'content': json.dumps(data, ensure_ascii=False)}]
                    translated = False
                    try:
                        budget = max(192, min(700, 96 + 24 * len(batch) + characters * 2 // 3))
                        result = await chat._infer(self.store, messages, 'revoice-translation', budget, 0., 90, cancelled=stop)
                        raw = result.get('text') if isinstance(result, dict) else None
                        if not isinstance(raw, str):
                            raise ValueError('Translation did not return text.')
                        converted = json.loads(raw.strip().removeprefix('```json').removeprefix('```').removesuffix('```').strip())
                        if not isinstance(converted, dict) or not set(converted) <= aliases.keys():
                            raise ValueError('Translation IDs did not match the cue list.')
                        for alias, cue in aliases.items():
                            value = converted.get(alias)
                            if looks_translated(cue['source_text'], value):
                                cue['target_text'] = value.strip()
                                translated = True
                    except (ValueError, RuntimeError, HTTPException, KeyError) as error:
                        log.warning('Revoice translation batch %d produced no usable result: %s', index,
                                    type(error).__name__)
                    if translated:
                        save(cues=cues, translation_model=model_id)
            finally:
                chat._inference_selection.reset(token)
        finished = all(cue.get('keep_original') or cue['target_text'] for cue in cues)
        save(translation='ready' if finished else 'partial',
             message=None if finished else 'Some translations need review.')

    async def prepare_timeline_script(self, row, stop, revision, auto_accept):
        from .revoice_timeline_workflow import prepare_script
        await prepare_script(self, row, stop, revision, auto_accept)

    async def render_timeline(self, row, stop, revision, auto_lipsync):
        from .revoice_timeline_workflow import render_timeline
        await render_timeline(self, row, stop, revision, auto_lipsync)

    def check_render(self, row, payload):
        if self.asset(row, 'levelled') is None:
            raise HTTPException(409, 'Prepare and review an excerpt before rendering a dub.')
        if payload.audio_mode == 'mix' and self.asset(row, 'background') is None:
            raise HTTPException(409, 'The background mix requires a separated backing track.')
        speakers = {speaker.id: speaker for speaker in payload.speakers}
        profiles, seen, cursor = {}, set(), 0.
        cues = sorted(payload.cues, key=lambda cue: (cue.start, cue.end))
        duration = row['duration']
        if len(speakers) != len(payload.speakers):
            raise HTTPException(422, 'Each speaker needs a unique ID.')
        spoken = 0
        for cue in cues:
            if cue.id in seen or cue.start < cursor - .001 or cue.end > duration + .001 or cue.end - cue.start < .05:
                raise HTTPException(422, 'Check cue times. They must stay inside the excerpt and cannot overlap.')
            seen.add(cue.id)
            cursor = cue.end
            if not cue.target_text.strip():
                continue
            spoken += 1
            speaker = speakers.get(cue.speaker)
            if speaker and speaker.profile_id and speaker.id not in profiles:
                profiles[speaker.id] = self.store.find('profiles', speaker.profile_id)
            if not profiles.get(cue.speaker) and not payload.repair_draft:
                raise HTTPException(422, f'Assign a saved voice for cue {cue.id}, or leave its translated line blank to skip it.')
        if not spoken and not payload.repair_draft:
            raise HTTPException(422, 'Enter at least one translated line and assign its voice.')
        measured = {cue['id']: cue for cue in row['cues']}
        return profiles, [{**measured.get(cue.id, {}), **cue.model_dump()} for cue in cues]

    def line_signature(self, profile, cue, generation):
        private = profile.get('_revoice_reference')
        reference = private or self.store.find('references', profile['reference_id'])
        if reference is None:
            raise ValueError('A selected voice lost its recording. Check it in My Voices and try again.')
        stat = _bounded_filename(Path(reference['path']), self.root if private else self.store.root).stat()
        return fingerprint({'version': 1, 'text': cue['target_text'], 'duration': round(cue['end'] - cue['start'], 6),
                            'profile': profile, 'generation': generation, 'transcript': reference.get('transcript'),
                            'audio': [stat.st_size, stat.st_mtime_ns], 'mood': 'balanced'})

    def draft_reference(self, row, speaker, stop):
        from .reference_speaker_check import check_reference_speakers
        from .reference_comparison import speech_absent

        audio = self.checkpoint(row, speaker.get('sample_artifact', ''))
        transcript = speaker.get('sample_text', '')
        def verified(path, words):
            if path is None or not words.strip() or not 3 <= media.wav_duration(path) <= 10:
                return None
            receipt = check_reference_speakers(self.store, path, cancelled=stop)
            if receipt['status'] != 'single_speaker' or speech_absent(receipt):
                return None
            identifier = 'revoice-' + row['id'] + '-' + speaker['id']
            reference = {'id': identifier, 'path': str(path), 'transcript': words, 'speaker_check': receipt,
                         'language_id': row.get('detected_language'), 'emotion': 'neutral'}
            return {'id': identifier, 'reference_id': identifier, 'checkpoint_id': 'omnivoice',
                    '_revoice_reference': reference}

        if preferred := verified(audio, transcript):
            return preferred
        track = next((item for item in row['artifacts'] if item['id'] == speaker['id'] + '-track'), None)
        if not track:
            return None
        options = []
        for left, right in track.get('regions', []):
            exclusive = [cue for cue in row['cues'] if cue['speaker'] == speaker['id'] and cue['start'] >= left - .025
                         and cue['end'] <= right + .025 and cue.get('confidence', 0) >= .65 and cue['source_text'].strip()]
            for count in range(1, min(3, len(exclusive)) + 1):
                for group in (exclusive[index:index + count] for index in range(len(exclusive) - count + 1)):
                    start, end = group[0]['start'], group[-1]['end']
                    if 3.05 <= end - start <= 10 and not any(b['start'] - a['end'] > .45 for a, b in zip(group, group[1:])):
                        options.append((min(cue['confidence'] for cue in group), start, end,
                                        ' '.join(cue['source_text'] for cue in group)))
        for _, start, end, words in sorted(options, reverse=True)[:3]:
            candidate = self.folder(row['id']) / f'draft-{speaker["id"]}-{fingerprint((start, end, words))[:12]}.wav'
            if not candidate.is_file():
                pending = candidate.with_suffix('.pending.wav')
                media.slice_audio(self.asset(row, 'levelled'), pending, start, end, stop)
                pending.replace(candidate)
            if alternate := verified(candidate, words):
                return alternate
        return None

    async def autodub(self, row, stop):
        sync = row.get('automatic_lipsync_status') or {}
        if row.get('latest_render') and sync.get('state') in ('pending', 'running') and sync.get('render') == row['latest_render']:
            await self.auto_lipsync(row, stop)
            return
        if not row.get('prepared_at'):
            try:
                await self.prepare(row, stop)
            except (OSError, RuntimeError, ValueError, HTTPException):
                if not self.asset(row, 'original'):
                    raise
                _check_stop(stop)
                log.warning('Automatic Revoice kept source speech after preparation stopped.', exc_info=True)
                await self.prepare_source_preview(row, stop)
                return
        elif row.get('translation') in ('manual', 'partial'):
            self.stage(row, 'Retrying missing translations', 5)
            await self.translate(row, stop)
        payload = Render(speakers=[{key: speaker.get(key) for key in ('id', 'label', 'profile_id')}
                                   for speaker in row['speakers']],
                         cues=[{key: cue[key] for key in Cue.model_fields if key in cue} for cue in row['cues']],
                         audio_mode='speech')
        await self.render_review_draft(row, stop, payload)
        if row['source'].get('auto_lipsync'):
            await self.auto_lipsync(row, stop)

    async def prepare_source_preview(self, row, stop):
        self.remember_note(row, 'preparation', 'Preparation stopped. This excerpt uses the original speech until it can be reviewed.')
        original = self.checkpoint(row, 'levelled') or self.asset(row, 'original')
        cues = row['cues'] or [{'id': 'cue-1', 'start': 0., 'end': row['duration'], 'speaker': 'unassigned',
                                'source_text': '', 'target_text': '', 'confidence': 0., 'words': []}]
        speakers = row['speakers'] or [{'id': 'unassigned', 'label': 'Speech to review', 'profile_id': None}]
        cues = [{**cue, 'target_text': cue.get('target_text', '')} for cue in cues]
        self.write(row, cues=cues, speakers=speakers, translation='partial', preparation_incomplete=True)
        await self.render(row, stop, Render(speakers=[], cues=[]), {}, cues, draft=True, draft_source=original)

    def carried_voice(self, row, speaker):
        match = row.get('speaker_matches', {}).get(speaker, {})
        identity = match.get('speaker_id') if match.get('status') == 'suggested' else None
        return row.get('draft_voice_pool', {}).get(identity) if identity else None

    async def render_review_draft(self, row, stop, payload):
        self.write(row, status='running')
        self.stage(row, 'Checking voices for the draft', 7)
        profiles, receipts = {}, {}
        for speaker in row['speakers']:
            _check_stop(stop)
            key = speaker['id']
            selected = speaker.get('profile_id')
            if selected:
                if profile := self.store.find('profiles', selected):
                    profiles[key] = profile
            elif key != 'unassigned':
                try:
                    profile = self.carried_voice(row, key)
                    if profile:
                        _bounded_filename(Path(profile['_revoice_reference']['path']), self.root)
                    else:
                        profile = await owned_thread(self.draft_reference, row, speaker, stop)
                except (OSError, ValueError):
                    log.warning('Revoice could not verify the draft reference for %s.', key)
                else:
                    if profile:
                        reference = profile['_revoice_reference']
                        _bounded_filename(Path(reference['path']), self.root)
                        profiles[key] = profile
                        receipts[reference['id']] = profile
        self.write(row, draft_voice_receipts=receipts)
        await self.render(row, stop, payload, profiles, row['cues'], draft=True)

    async def generate_line(self, request, stop):
        task = asyncio.create_task(self.app.state.render_speech(request))
        try:
            while not task.done():
                _check_stop(stop)
                await asyncio.wait({task}, timeout=.25)
            return task.result()
        finally:
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def fit_line(self, row, stop, cue, profile, revision, index, draft):
        from .engine import private_reference_scope
        from .live_audio import discard_unpublished

        options = {**(profile.get('generation') or {}), 'language_id': row['source']['target_language'], 'duration': None}
        budget = cue['end'] - cue['start']
        fixed = draft and profile.get('checkpoint_id') == 'omnivoice'
        if fixed and (profile.get('_revoice_reference') or budget <= 1.):
            options['duration'] = max(.25, budget)
        attempts = [options]
        if fixed and not options['duration']:
            attempts.append({**options, 'duration': max(.25, budget)})
        elif fixed and budget > .4:
            attempts.append({**options, 'duration': max(.25, .92 * budget)})
        for settings in attempts:
            _check_stop(stop)
            signature = self.line_signature(profile, cue, settings)
            completed = next((item for item in reversed(row['artifacts']) if item.get('signature') == signature), None)
            if completed:
                try:
                    return self.asset(row, completed['id'])
                except HTTPException as error:
                    if error.status_code != 404:
                        raise
            reference = profile.get('_revoice_reference')
            with private_reference_scope(reference) if reference else nullcontext():
                result = await self.generate_line(SynthesisRequest(
                    text=cue['target_text'], profile_id=None if reference else profile['id'],
                    reference_id=profile['reference_id'], checkpoint_id=profile['checkpoint_id'],
                    speed=profile.get('speed', 1.), generation=settings, align_words=False, mood='balanced'), stop)
            path = self.store.file('audio', result['id'], 'wav')
            segment = revision / f'cue-{index}.wav'
            try:
                await owned_thread(media.duration_match, path, segment, budget, index, stop)
            except media.CueFitError:
                if settings is attempts[-1]:
                    raise
                continue
            finally:
                try:
                    discard_unpublished(self.store, result)
                except OSError:
                    log.warning('A temporary Revoice speech file could not be released.', exc_info=True)
            serial = revision.name.removeprefix('render-')[:12]
            return self.artifact(row, segment, f'line-{serial}-{index}', f'Dubbed cue {index}', 'audio', 'Lines',
                                 signature=signature)

    async def render(self, row, stop, payload, profiles, cues, *, draft=False, draft_source=None):
        from .engine import EngineUnavailable

        folder = self.folder(row['id'])
        revision = folder / ('render-' + uuid4().hex)
        revision.mkdir()
        serial = revision.name.removeprefix('render-')[:12]
        duration = row['duration']
        spoken = cues if draft else [cue for cue in cues if cue['target_text'].strip()]
        parts, warnings, translated, dubbed = [], [], [], []
        for index, cue in enumerate(spoken, 1):
            _check_stop(stop)
            self.stage(row, f'Generating translated speech {index} of {len(spoken)}', 10 + 76 * (index-1)/len(spoken))
            if draft and cue.get('keep_original'):
                if cue['target_text'].strip():
                    translated.append(cue)
                continue
            try:
                profile = profiles.get(cue['speaker'])
                if not cue['target_text'].strip():
                    raise ValueError('Translation needs review.')
                if not profile:
                    raise ValueError('Speaker or reference needs review.')
                segment = await self.fit_line(row, stop, cue, profile, revision, index, draft)
                parts.append((cue['start'], cue['end'], segment))
                translated.append(cue)
                dubbed.append(cue['id'])
            except (EngineUnavailable, ValueError, HTTPException) as error:
                if not draft:
                    raise
                _check_stop(stop)
                # Draft assembly preserves the time-aligned source in slots
                # with no replacement. This avoids cutting and copying a WAV
                # for each uncertain line or restating it as translated.
                warnings.append({'cue_id': cue['id'], 'message': str(getattr(error, 'detail', str(error)))[:240]})
        self.stage(row, 'Assembling the translated audio', 89)
        dub = revision / 'dub.wav'
        await owned_thread(media.assemble, dub, parts, duration,
                           source_bed=(draft_source or self.asset(row, 'levelled')) if draft else None)
        await owned_thread(media.level, dub, revision / 'levelled.wav', stop)
        dub = revision / 'levelled.wav'
        self.artifact(row, dub, 'dub-' + serial, 'Translated dialogue' if dubbed else 'Original dialogue for review', 'audio', 'Dub')
        mixed = dub
        if payload.audio_mode == 'mix':
            backing = self.asset(row, 'background')
            mixed = revision / 'mix.wav'
            await owned_thread(media.mix, dub, backing, mixed, stop)
            self.artifact(row, mixed, 'mix-' + serial, 'Dub with background', 'audio', 'Mix')
        srt = revision / 'translated.srt'
        srt.write_text(captions(translated, 'target_text'), 'utf-8')
        self.artifact(row, srt, 'subtitles-' + serial, 'Translated subtitles', 'subtitles', 'Dub')
        if picture := self.asset(row, 'picture'):
            video = revision / 'dub.mp4'
            self.stage(row, 'Adding the dub to the video', 96)
            await owned_thread(media.mux, picture, mixed, video, stop)
            self.artifact(row, video, 'video-' + serial, 'Dubbed video' if dubbed else 'Original speech review video', 'video', 'Dub')
        pending_sync = bool(draft and dubbed and picture and row['source'].get('auto_lipsync')
                            and row.get('active_action') == 'autodub')
        self.write(row, status='running' if pending_sync else 'complete',
                   stage='Waiting for automatic lip-sync' if pending_sync else ('Draft ready for review' if draft else 'Dub ready'),
                   progress=97 if pending_sync else 100, latest_render=serial, latest_audio_mode=payload.audio_mode,
                   draft_review_required=draft, draft_warnings=warnings, dubbed_cues=dubbed, unresolved_cues=len(warnings),
                   automatic_lipsync_status={'state': 'pending', 'render': serial, 'applied': 0} if pending_sync else None,
                   resume_on_start=bool(pending_sync and not row.get('batch_id')), approved_at=None)

    async def auto_lipsync(self, row, stop):
        from . import revoice_lipsync

        render = row['latest_render']
        picture = self.asset(row, 'video-' + render)
        dubbed = set(row.get('dubbed_cues', []))
        timeline_render = row.get('timeline_rendered') or {}
        choices = [cue for cue in (timeline_render.get('lipsync_cues', []) if timeline_render.get('render') == render
                                   else row['cues']) if cue['id'] in dubbed]
        previous = row.get('latest_sync') or {}
        state, message, applied = 'skipped', 'No suitable speaking close-up was found.', 0
        if previous.get('render') == render:
            state, message, applied = 'applied', 'A lip-sync pass is already available for this draft.', len(previous['masks'])
        elif picture and choices:
            self.write(row, automatic_lipsync_status={'state': 'running', 'render': render, 'applied': 0})
            self.stage(row, 'Finding a clear speaking close-up', 97)
            try:
                if not revoice_lipsync.available(self.store) or not revoice_lipsync.proposal_available(self.store):
                    message = 'Automatic lip-sync tools are unavailable. The draft uses the original picture.'
                else:
                    dialogue = self.asset(row, 'levelled') or self.asset(row, 'original')
                    proposal = await owned_thread(revoice_lipsync.propose_masks, self.store, picture, choices, stop,
                                                  source_audio=dialogue, max_masks=1)
                    if proposal.get('masks'):
                        mask = Mask.model_validate(proposal['masks'][0]).model_dump()
                        await self.lipsync(row, stop, mask, automatic=True)
                        state, message, applied = 'applied', 'Lip-sync was added to a clear speaking close-up.', 1
                    else:
                        message = proposal.get('message') or message
            except (ValueError, OSError, RuntimeError, HTTPException):
                _check_stop(stop)
                log.warning('Automatic lip-sync kept the original picture.', exc_info=True)
                state, message = 'review', 'Automatic lip-sync could not finish on this shot. The original picture is ready to review.'
        else:
            message = 'No newly dubbed speaking shot was available for automatic lip-sync.'
        self.write(row, status='complete', stage='Timeline dub ready' if timeline_render.get('render') == render else 'Draft ready for review',
                   progress=100, resume_on_start=False,
                   automatic_lipsync_status={'state': state, 'render': render, 'applied': applied, 'message': message})

    async def lipsync(self, row, stop, mask, *, automatic=False):
        from . import revoice_lipsync

        serial = row['latest_render']
        previous = row.get('latest_sync') or {}
        picture = self.asset(row, previous['id']) if previous.get('render') == serial else None
        picture = picture or self.asset(row, 'video-' + serial)
        audio = self.asset(row, 'dub-' + serial)
        key = 'sync-' + uuid4().hex[:12]
        target = picture.parent / (key + '.mp4')
        report = (lambda _stage, progress, message=None: self.stage(row, 'Lip-syncing the selected close-up', 97 + .02 * progress, message)
                  if automatic else self.stage(row, 'Lip-syncing the selected face', progress, message))
        evidence = await owned_thread(revoice_lipsync.render, self.store, picture, audio, target, mask, stop, report,
                                      output_audio=picture)
        self.artifact(row, target, key, 'Dub with a lip-sync mask', 'video', 'Lip sync')
        prior_masks = previous.get('masks', []) if previous.get('render') == serial else []
        self.write(row, status='running' if automatic else 'complete',
                   stage='Finishing the draft' if automatic else 'Lip sync ready', progress=99 if automatic else 100,
                   latest_sync={'id': key, 'render': serial, 'masks': [*prior_masks, {**mask, **evidence}]})


def host(request, *, changing=False):
    if not desktop(request) or changing and request.headers.get('x-mymio-revoice') != '1':
        raise HTTPException(403, 'Open Revoice on this computer to manage local dubbing jobs.')
    return request.app.state.revoice


@router.get('/status')
async def status(request: Request):
    from . import chat, revoice_lipsync

    service = host(request)
    store = service.store
    media_ready = bool(ffmpeg_tool('ffmpeg', required=False) and runtime_installed(store) and
                       any(model_ready(store.root, 'whisper-' + key) for key in ('small', 'base', 'tiny')))
    scene_ready = (await owned_thread(revoice_scene_separator.status, store.root))['scene']['ready']
    initialized = False
    detailed_ready = False
    host_state = service.app.state
    if host_state.extensions.site('akustia') and not host_state.akustia.restart_required:
        # Revoice checks the exact pinned audio model again before executing a
        # Studio job. GET readiness must not start Akustia or recover its jobs.
        installed = host_state.akustia.runtime
        models = host_state.akustia.home / 'models' / 'bs-roformer'
        initialized = any(models.glob('*.gguf'))
        detailed_ready = (host_state.akustia.home / 'runtimes' / 'singer-analysis-installed.txt').is_file()
        if installed is not None:
            try:
                ready = {row['id'] for row in await owned_thread(installed.engines.catalog) if row['ready']}
            except (AttributeError, OSError, RuntimeError, ValueError):
                log.debug('Revoice could not check the optional Akustia tools.', exc_info=True)
                initialized, detailed_ready = False, False
            else:
                initialized = 'bs-roformer' in ready
                detailed_ready = 'singer-split' in ready
    cleanup_modes = ['standard', 'studio'] if initialized or scene_ready else ['standard']
    return {'media_ready': media_ready, 'youtube_ready': runtime_installed(store) or bool(downloader_status(store).get('update_installed')),
            'cleanup_modes': cleanup_modes, 'detailed_ready': detailed_ready, 'studio_auto_select': initialized,
            'lipsync_available': revoice_lipsync.available(store),
            'auto_lipsync_available': bool(revoice_lipsync.available(store) and revoice_lipsync.proposal_available(store)),
            'languages': chat.LANGUAGES, 'max_speaker_profiles': MAX_SPEAKER_PROFILES, 'timeline_available': True,
            'timeline_audio_tools': True,
            'excerpt_limit': media.MAX_EXCERPT, 'suggested_limit': 90}


@router.post('/uploads', status_code=201)
async def upload(request: Request):
    service = host(request, changing=True)
    data_length = request.headers.get('content-length', '')
    if not data_length.isdecimal() or int(data_length) > media.MAX_UPLOAD + 65536:
        raise HTTPException(413, 'Choose a local video or audio file under 1 GB.')

    async with request.form(max_files=1, max_fields=0) as form:
        file = form.get('file')
        if not isinstance(file, UploadFile) or not file.size or file.size > media.MAX_UPLOAD:
            raise HTTPException(422, 'Choose one local media file under 1 GB.')
        try:
            name = (file.filename or 'Local media').replace('\\', '/').split('/')[-1][:120]
            return await owned_thread(save_upload, service, file.file, name, uuid4().hex)
        except OSError as error:
            raise HTTPException(503, 'Revoice could not save this upload. Check available storage and try again.') from error


def save_upload(service, stream, name, identifier, *, origin=None, expected_speakers=1):
    uploads = service.root / 'uploads'
    uploads.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=uploads, prefix='incoming-') as temporary:
        work = Path(temporary) / 'ready'
        work.mkdir()
        source = work / 'source.media'
        stream.seek(0)
        with source.open('wb') as handle:
            copied = 0
            while chunk := stream.read(1024 * 1024):
                copied += len(chunk)
                if copied > media.MAX_UPLOAD:
                    raise HTTPException(413, 'Choose a local video or audio file under 1 GB.')
                handle.write(chunk)
        try:
            metadata = media.inspect_upload(source)
        except (ValueError, RuntimeError) as error:
            raise HTTPException(422, 'Choose a readable video with audio, or a WAV, MP3 or FLAC recording.') from error
        result = {**metadata, 'id': identifier, 'name': name}
        if origin in ('guest_recording', 'episode_track'):
            result.update(origin=origin, expected_speakers=expected_speakers)
        atomic_json(work / 'upload.json', result)
        work.rename(uploads / identifier)
        return result


def public_upload(data):
    return {key: data[key] for key in ('id', 'name', 'duration', 'has_video', 'audio_tracks', 'origin', 'expected_speakers') if key in data}


@router.get('/uploads/{identifier}')
async def upload_details(identifier: str, request: Request):
    service = host(request)
    details = await owned_thread(service.upload, identifier)
    return JSONResponse(public_upload(details), headers={'Cache-Control': 'no-store'})


@router.post('/uploads/from-guest/{identifier}', status_code=201)
async def upload_guest_recording(identifier: str, request: Request):
    service = host(request, changing=True)
    room = getattr(request.app.state, 'guest_room', None)
    if room is None:
        raise HTTPException(503, 'Guest Room is unavailable. Reopen Mymio and try again.')
    identifier_in_revoice = uuid5(NAMESPACE_URL, 'mymio:revoice:guest:' + identifier).hex
    async with service.guest_upload_lock:
        row, file = room.recording(identifier)
        try:
            return public_upload(service.upload(identifier_in_revoice))
        except HTTPException as error:
            if error.status_code != 404:
                raise

        def prepare():
            from contextlib import nullcontext

            name = (row.get('name') or 'Guest recording') + (row.get('extension') or '')
            source = _bounded_filename(file, room.storage)
            prepared = room.iso.prepared_media(row, source) if row.get('iso_take') else nullcontext(source)
            with prepared as ready, ready.open('rb') as stream:
                return save_upload(service, stream, name[:120], identifier_in_revoice, origin='guest_recording')

        try:
            return await owned_thread(prepare)
        except OSError as error:
            raise HTTPException(503, 'Revoice could not save the guest recording. Check available storage and try again.') from error


@router.get('/projects')
async def projects(request: Request):
    service = host(request)
    rows = await owned_thread(service.listing)
    return [service.public(row) for row in rows]


@router.get('/projects/{identifier}')
async def project(identifier: str, request: Request):
    service = host(request)
    return service.public(await owned_thread(service.project, identifier))


@router.post('/projects', status_code=202)
async def create(payload: ProjectSource, request: Request):
    service = host(request, changing=True)
    service.check_queue()
    if payload.upload_id:
        source = service.upload(payload.upload_id)
        if payload.end > source['duration'] + .1:
            raise HTTPException(422, 'The selected excerpt runs past the end of the upload.')
    else:
        source = {'name': 'YouTube excerpt'}
    row = {'id': uuid4().hex, 'name': source['name'], 'duration': round(payload.end - payload.start, 6),
           'source': payload.model_dump(), 'status': 'queued', 'stage': '', 'progress': 0,
           'created_at': now(), 'cues': [], 'speakers': [], 'artifacts': []}
    service.folder(row['id']).mkdir(parents=True, exist_ok=False)
    return service.queue(row, 'autodub' if payload.automatic_draft else 'prepare')


@router.post('/projects/{identifier}/prepare', status_code=202)
async def retry_prepare(identifier: str, request: Request):
    service = host(request, changing=True)
    row = service.project(identifier)
    degraded = row.get('preparation_incomplete') and row['status'] in ('complete', 'failed', 'cancelled')
    interrupted = row['status'] in ('failed', 'cancelled') and not (row.get('prepared_at') or row.get('latest_render'))
    if not (degraded or interrupted):
        raise HTTPException(409, 'Only an excerpt with interrupted preparation can be prepared again.')
    return service.queue(row, 'prepare')


@router.post('/projects/{identifier}/render', status_code=202)
async def render(identifier: str, payload: Render, request: Request):
    service = host(request, changing=True)
    row = service.project(identifier)
    if row['source'].get('editor_workflow'):
        raise HTTPException(409, 'Review the audio timeline and approve its script before generating the dub.')
    service.check_queue(identifier)
    if payload.repair_draft and not (row.get('draft_review_required') or row.get('approved_at')):
        raise HTTPException(409, 'Create a draft before applying draft corrections.')
    profiles, cues = service.check_render(row, payload)
    previous = {speaker['id']: speaker for speaker in row['speakers']}
    service.write(row, cues=cues, speakers=[{**previous.get(speaker.id, {}), **speaker.model_dump()}
                                          for speaker in payload.speakers],
                  latest_audio_mode=payload.audio_mode)
    if payload.repair_draft:
        return service.queue(row, 'render_review_draft', payload)
    return service.queue(row, 'render', payload, deepcopy(profiles), cues)


@router.post('/projects/{identifier}/autodub', status_code=202)
async def autodub(identifier: str, request: Request):
    service = host(request, changing=True)
    row = service.project(identifier)
    if row['source'].get('editor_workflow'):
        raise HTTPException(409, 'Review the audio timeline and approve its script before generating the dub.')
    return service.queue(row, 'autodub')


@router.post('/projects/{identifier}/accept-draft')
async def accept_draft(identifier: str, request: Request):
    service = host(request, changing=True)
    row = service.project(identifier)
    if (identifier in service.tasks or row['status'] != 'complete' or not row.get('draft_review_required')
            or row.get('unresolved_cues')):
        raise HTTPException(409, 'Resolve any flagged lines and finish the draft before accepting it.')
    service.write(row, approved_at=now(), draft_review_required=False, stage='Dub accepted')
    return service.public(row)


@router.post('/projects/{identifier}/speakers/{speaker_id}/save-voice', status_code=201)
async def save_voice(identifier: str, speaker_id: str, payload: ReviewedVoice, request: Request):
    service = host(request, changing=True)
    row = await owned_thread(service.project, identifier)
    try:
        return await owned_thread(service.save_voice, row, speaker_id, payload)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    except OSError as error:
        raise HTTPException(503, 'The reviewed voice could not be saved. Check the available storage and try again.') from error


@router.post('/projects/{identifier}/lipsync', status_code=202)
async def sync(identifier: str, mask: Mask, request: Request):
    from . import revoice_lipsync

    service = host(request, changing=True)
    if not await owned_thread(revoice_lipsync.available, service.store):
        raise HTTPException(409, 'Set up the optional local lip-sync tools before using a mask.')
    row = service.project(identifier)
    if row['status'] != 'complete' or not service.asset(row, 'video-' + row.get('latest_render', '')):
        raise HTTPException(409, 'Render the dubbed video before applying a face mask.')
    if row['source'].get('editor_workflow'):
        rendered = row.get('timeline_rendered') or {}
        if rendered.get('revision') != row.get('timeline_revision') or rendered.get('render') != row['latest_render']:
            raise HTTPException(409, 'Render the current timeline before applying a face mask.')
    if mask.end > row['duration']:
        raise HTTPException(422, 'Keep the mask time inside the excerpt.')
    return service.queue(row, 'lipsync', mask.model_dump())


@router.post('/projects/{identifier}/cancel')
async def cancel(identifier: str, request: Request):
    service = host(request, changing=True)
    row = service.project(identifier)
    if running := service.tasks.get(identifier):
        if row['status'] == 'queued':
            service.write(row, status='cancelled', stage='Stopped before processing began', resume_on_start=False,
                          error='Stopped. Completed files are saved.')
        else:
            service.write(row, resume_on_start=False)
        task, stop = running
        stop.set()
        task.cancel()
    return {'stopping': bool(running)}


@router.get('/projects/{identifier}/artifacts/{artifact_id}')
async def artifact(identifier: str, artifact_id: str, request: Request):
    service = host(request)
    path = service.asset(service.project(identifier), artifact_id)
    if path is None or path.suffix not in ARTIFACT_TYPES:
        raise HTTPException(404, 'This Revoice artifact is unavailable.')
    return FileResponse(path, media_type=ARTIFACT_TYPES[path.suffix], filename=path.name,
                        content_disposition_type='inline')

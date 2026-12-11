"""Local host bridge for the official Akustia extension."""

import asyncio
import importlib.util
import json
import logging
from math import isfinite
from pathlib import Path
import sys
import tempfile
from typing import Annotated, Literal, get_args
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from starlette.datastructures import UploadFile

from .akustia_song_prompt import SongLanguage, SongPromptRefinement, refine_song_prompt, refinement_status
from .launchpad_network import desktop
from .reference_comparison import speech_absent
from .request_receipts import owned_thread
from .storage import safe_id
from .voice_import_source import ffmpeg_tool, youtube_url
from .voice_samples import EMOTIONS, SPEECH_TYPES, profile_samples


router = APIRouter(prefix='/api/akustia', tags=['Akustia'])
logger = logging.getLogger(__name__)
UPLOAD_LIMIT = 200 * 1024 * 1024
VIDEO_IMAGE_LIMIT = 2 * 1024 * 1024
VIDEO_IMAGE_COUNT = 12
VIDEO_LYRICS_LIMIT = 512 * 1024
MAX_UPLOAD_DURATION = 600
MIN_GENERATION_DURATION = 10
MAX_GENERATION_DURATION = 180
Identifier = Annotated[str, Field(pattern=r'^[a-zA-Z0-9_-]{1,80}$')]
Engine = Literal['ace-step', 'bs-roformer', 'frcrn', 'mossformer-cleanup', 'mel-band-dereverb', 'mossformer-se',
                 'apollo', 'mossformer-sr', 'storm', 'seed-vc', 'seed-vc-accent', 'singer-split', 'vocal-pitch']
VocalLanguage = Literal['auto', SongLanguage]
LegacyVideoPalette = Literal['ice', 'sunset', 'mint', 'white']
VideoPalette = Literal[LegacyVideoPalette, 'spectrum', 'aurora', 'ember']


class VocalProcessing(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    auto_gain: Annotated[bool, Field(strict=True)] = False
    auto_gain_mode: Literal['automatic', 'manual'] = 'manual'
    auto_gain_lufs: Annotated[float, Field(ge=-36, le=-12)] = -18
    gain_rider: Annotated[bool, Field(strict=True)] = False
    gain_rider_mode: Literal['automatic', 'manual'] | None = None
    rider_target_dbfs: Annotated[float, Field(ge=-45, le=-9)] | None = None
    rider_range_db: Annotated[float, Field(ge=3, le=6)] = 4
    dynamics: Annotated[bool, Field(strict=True)] = True

    @model_validator(mode='after')
    def validate_manual_rider(self):
        if self.gain_rider and self.gain_rider_mode == 'manual' and self.rider_target_dbfs is None:
            raise ValueError('Enter a target phrase level for the manual vocal rider.')
        return self


class VocalStages(BaseModel):
    model_config = ConfigDict(extra='forbid')
    high_pass: Annotated[bool, Field(strict=True)] = True
    dereverb: Annotated[bool, Field(strict=True)] = True
    denoise: Annotated[bool, Field(strict=True)] = True
    low_pass: Annotated[bool, Field(strict=True)] = True
    restore: Annotated[bool, Field(strict=True)] = True


class SingerSplit(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    singers: Annotated[int, Field(strict=True, ge=0, le=12)] = 0
    isolated: Annotated[bool, Field(strict=True)] = False
    clustering: Literal['adaptive', 'hierarchical'] = 'adaptive'
    step: Literal[0.1, 0.25, 0.5] = 0.1
    smooth: Annotated[bool, Field(strict=True)] = True
    min_turn: Annotated[float, Field(ge=0, le=1)] = 0.15


class YouTubeSource(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    url: Annotated[str, Field(min_length=1, max_length=2048)]
    start: Annotated[float, Field(ge=0)] | None = None
    end: Annotated[float, Field(gt=0)] | None = None


class PitchAdjustment(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    mode: Literal['manual', 'match', 'octave'] = 'manual'
    semitones: Annotated[float, Field(ge=-12, le=12)] = 0


class PitchRender(BaseModel):
    model_config = ConfigDict(extra='forbid')
    job_id: Identifier
    stem: Annotated[str, Field(max_length=60)]
    pitch: PitchAdjustment
    profile_id: Identifier | None = None
    reference_id: Identifier | None = None
    reference_upload_id: Identifier | None = None
    rights_confirmed: bool = False
    version_name: Annotated[str, Field(max_length=80)] = ''


class SingerAssignment(BaseModel):
    model_config = ConfigDict(extra='forbid')
    singer: Annotated[str, Field(pattern=r'^(singer-(0[1-9]|1[0-2])|singers-shared)\.wav$')]
    profile_id: Identifier
    reference_id: Identifier
    pitch: PitchAdjustment | None = None
    pitch_job_id: Identifier | None = None


class MixSettings(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    vocal_gain_db: Annotated[float, Field(ge=-30, le=12)] = 0
    backing_gain_db: Annotated[float, Field(ge=-30, le=12)] = 0
    vocal_eq_compression: Literal['subtle', 'light', 'aggressive'] = 'subtle'
    vocal_reverb: Literal['subtle', 'light', 'spacy'] = 'subtle'
    mix_pitch: Annotated[float, Field(ge=-12, le=12)] = 0

    def mix_options(self) -> dict:
        return self.model_dump(include=set(MixSettings.model_fields), exclude_unset=True)


class SingerReplacement(MixSettings):
    split_id: Identifier
    base_version_id: Identifier | None = None
    vocal_processing: VocalProcessing | None = None
    assignments: Annotated[list[SingerAssignment], Field(min_length=1, max_length=13)]
    rights_confirmed: bool = False
    version_name: Annotated[str, Field(max_length=80)] = ''


class SplitRerun(BaseModel):
    model_config = ConfigDict(extra='forbid')
    stage: Literal['restoration', 'analysis']
    singer_split: SingerSplit
    vocal_restoration: Literal['apollo', 'mossformer-sr', 'storm'] | None = None
    version_name: Annotated[str, Field(max_length=80)] = ''


class VersionName(BaseModel):
    model_config = ConfigDict(extra='forbid')
    name: Annotated[str, Field(max_length=80)]


class RecoverJob(BaseModel):
    model_config = ConfigDict(extra='forbid')
    mode: Literal['resume', 'retry', 'stage']


class RemixRequest(MixSettings):
    stem: Annotated[str, Field(max_length=60)] | None = None
    version_name: Annotated[str, Field(max_length=80)] = ''


class PreSwapPitchRequest(MixSettings):
    pre_swap_pitch: Annotated[float, Field(ge=-12, le=12)]
    version_name: Annotated[str, Field(max_length=80)] = ''


class QuickVideoMotion(BaseModel):
    model_config = ConfigDict(extra='forbid')
    motion: Literal['none', 'ken-burns', 'pan', 'float', 'bounce', 'audio-reactive'] = 'none'
    motion_speed: Literal['slow', 'normal', 'fast'] = 'normal'
    bounce_size: Annotated[int, Field(ge=10, le=40)] = 20
    background: Annotated[str, Field(pattern=r'^#[0-9a-fA-F]{6}$')] = '#161616'
    aspect: Literal['landscape', 'portrait', 'square'] = 'landscape'
    version_name: Annotated[str, Field(max_length=80)] = ''


class QuickVideoReactive(BaseModel):
    model_config = ConfigDict(extra='forbid')
    audio_motion_strength: Annotated[int, Field(ge=10, le=100)] = 45
    visualizer: Literal['none', 'waveform', 'bars', 'circle'] = 'none'
    visualizer_palette: VideoPalette = 'ice'
    visualizer_position: Literal['lower', 'middle', 'upper'] = 'lower'
    background_only: bool = False


class LyricTimingRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    job_id: Identifier
    name: Annotated[str, Field(max_length=80)] = 'mix.wav'
    lyrics: Annotated[str, Field(max_length=12000)] = ''
    language: VocalLanguage = 'auto'


class JobRequest(MixSettings):
    kind: Literal['music', 'vocals', 'replace', 'split']
    prompt: Annotated[str, Field(max_length=1200)] = ''
    lyrics: Annotated[str, Field(max_length=6000)] = ''
    duration: Annotated[int, Field(ge=MIN_GENERATION_DURATION, le=MAX_GENERATION_DURATION)] = 30
    instrumental: bool = False
    language: VocalLanguage = 'auto'
    voice: Literal['designed', 'profile'] = 'designed'
    pre_swap_pitch: Annotated[float, Field(ge=-12, le=12)] | None = None
    profile_id: Identifier | None = None
    reference_id: Identifier | None = None
    source_id: Identifier | None = None
    youtube: YouTubeSource | None = None
    replacement_id: Identifier | None = None
    rights_confirmed: bool = False
    accent_conversion: Annotated[bool, Field(strict=True)] = False
    vocal_restoration: Literal['apollo', 'mossformer-sr', 'storm'] | None = None
    vocal_stages: VocalStages | None = None
    singer_split: SingerSplit | None = None
    vocal_processing: VocalProcessing | None = None
    seed: Annotated[int, Field(ge=0, le=2147483647)] | None = None
    device: Annotated[str, Field(max_length=32)] | None = None


class SetupRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    device: Annotated[str, Field(max_length=32)] = 'auto'


class AkustiaExtension:
    def __init__(self, application):
        self.app = application
        self.site = None
        self.runtime = None
        self.ffmpeg = None
        self.module = None
        self.lock = asyncio.Lock()

    @property
    def home(self):
        return self.app.state.store.root / 'akustia'

    @property
    def restart_required(self):
        manager = self.app.state.extensions
        current = manager.site('akustia')
        published = manager.published('akustia')
        return bool((published and published[1] != current) or (self.site is not None and self.site != current))

    async def new_job_runtime(self):
        runtime = await self.ensure_runtime()
        if self.restart_required:
            raise HTTPException(409, 'Restart Mymio to use the installed Akustia update before starting a job.')
        return runtime

    def _load(self, site):
        package = site.parent.resolve()
        source = (package / 'backend/akustia_runtime.py').resolve(strict=True)
        if not source.is_relative_to(package):
            raise ValueError('The Akustia entry point is outside its installed package.')
        module_name = f'_mymio_akustia_{uuid4().hex}'
        spec = importlib.util.spec_from_file_location(module_name, source, submodule_search_locations=[str(source.parent)])
        module = importlib.util.module_from_spec(spec)
        sys.modules[module_name] = module
        try:
            spec.loader.exec_module(module)
            ffmpeg = ffmpeg_tool('ffmpeg', required=False)
            return module_name, module.Runtime(self.home, ffmpeg), ffmpeg
        except BaseException:
            self._unload(module_name)
            raise

    @staticmethod
    def _unload(name):
        for module in tuple(sys.modules):
            if module == name or module.startswith(name + '.'):
                sys.modules.pop(module, None)

    async def ensure_runtime(self):
        if self.runtime is None or (not self.ffmpeg and hasattr(self.runtime, 'set_ffmpeg')):
            async with self.lock:
                if self.runtime is None:
                    site = self.app.state.extensions.site('akustia')
                    if site is None:
                        raise HTTPException(404, 'Install Akustia from Mymio Live → Settings → Extensions.')
                    try:
                        self.module, self.runtime, self.ffmpeg = await asyncio.to_thread(self._load, site)
                    except Exception:
                        logger.exception('Akustia could not start.')
                        raise HTTPException(503, 'Akustia could not open. Check its installation in Extensions.') from None
                    self.site = site
                    if hasattr(self.runtime, 'recover_interrupted'):
                        await self.runtime.recover_interrupted(
                            lambda data: _runtime_youtube_loader(self.runtime, self.app.state.store, YouTubeSource(**data))
                        )
                elif not self.ffmpeg:
                    ffmpeg = await asyncio.to_thread(ffmpeg_tool, 'ffmpeg', required=False)
                    if ffmpeg:
                        self.runtime.set_ffmpeg(ffmpeg)
                        self.ffmpeg = ffmpeg
        return self.runtime

    async def close(self):
        if self.runtime is not None:
            try:
                await self.runtime.close()
            finally:
                self._unload(self.module)


def _voice_references(store):
    # Resolve recording identities through the current profile, never a path
    # supplied by the browser. Keep only usable takes from the private library.
    with store.lock:
        references = {ref['id']: ref for ref in store.data.get('references', [])}
        root = store.root.resolve()
        library = (root / 'references', root / 'reference-preparation')
        for profile in store.data.get('profiles', []):
            pending = set(profile.get('pending_speaker_references') or [])
            takes = {}
            for sample in profile_samples(profile):
                identifier = sample['reference_id']
                ref = references.get(identifier)
                if not ref or identifier in pending:
                    continue
                speaker = ref.get('speaker_check') or {}
                if speaker.get('status') == 'multiple_speakers' or speech_absent(speaker):
                    continue
                path = _recording_path(ref, library, identifier)
                if path is None:
                    continue
                duration = ref.get('duration')
                if isinstance(duration, (int, float)) and duration < 1:
                    continue
                takes[identifier] = ({
                    'id': identifier, 'label': sample.get('label') or ref.get('name') or 'Recording',
                    'duration': duration, 'language': sample.get('language_id') or ref.get('language_id'),
                }, path, sample, ref)
            if takes:
                yield profile['id'], profile.get('name', 'Voice'), takes


def _recording_path(reference, library, identifier):
    for candidate in (reference.get('path'), reference.get('original_path'), library[0] / f'{identifier}.wav'):
        if not candidate:
            continue
        try:
            path = Path(candidate).resolve(strict=True)
        except (OSError, RuntimeError, TypeError, ValueError):
            continue
        if path.suffix.lower() == '.wav' and path.is_file() and any(path.is_relative_to(folder) for folder in library):
            return path
    return None


def _profiles(store):
    return [{'id': identifier, 'name': name, 'samples': [entry[0] for entry in takes.values()]}
            for identifier, name, takes in _voice_references(store)]


def _select_reference(store, profile_id, reference_id):
    if profile_id and reference_id:
        for identifier, _, takes in _voice_references(store):
            if identifier == profile_id and reference_id in takes:
                sample, path, _, _ = takes[reference_id]
                return path, sample['language']
    raise HTTPException(422, 'Choose an available recording from the selected My Voices profile.')


def _recording_origin(reference):
    provenance = reference.get('provenance') or {}
    if not isinstance(provenance, dict) or provenance.get('kind') != 'voice-import':
        return {'kind': 'package'} if reference.get('package_import') else None
    try:
        url, _ = youtube_url(provenance.get('source_url'))
    except ValueError:
        url = None
    origin = {'kind': 'youtube', 'url': url} if url else {'kind': 'media'}
    for key in ('start', 'end'):
        value = provenance.get('source_' + key)
        if type(value) in (int, float) and isfinite(value) and value >= 0:
            origin[key] = value
    return origin


def _assignment_reference(store, profile_id, reference_id):
    for identifier, profile_name, takes in _voice_references(store):
        if identifier == profile_id and reference_id in takes:
            sample, path, delivery, reference = takes[reference_id]
            voice = {
                'profile_id': identifier, 'profile_name': profile_name, 'recording_id': reference_id,
                'recording_label': sample['label'], 'language': sample['language'], 'duration': sample['duration'],
            }
            for key, supported in (('emotion', EMOTIONS), ('speech_type', SPEECH_TYPES)):
                value = delivery.get(key) or reference.get(key)
                if isinstance(value, str) and value in supported:
                    voice[key] = value
            if origin := _recording_origin(reference):
                voice['origin'] = origin
            return path, sample['language'], voice
    raise HTTPException(422, 'Choose an available recording from the selected My Voices profile.')


def _authorized(request, *, changing=False):
    origins = request.headers.getlist('origin')
    if (not desktop(request) or (changing and request.headers.get('x-mymio-launchpad') != '1') or
            origins and (len(origins) != 1 or origins[0] not in request.app.state.allowed_origins)):
        raise HTTPException(403, 'Open Akustia in Mymio Live on this computer.')
    return request.app.state.akustia


def _problem(error):
    if isinstance(error, FileNotFoundError):
        return HTTPException(404, 'That Akustia recording or result is no longer available.')
    if isinstance(error, ValueError):
        return HTTPException(422, str(error))
    if isinstance(error, RuntimeError):
        return HTTPException(409, str(error))
    logger.warning('Akustia storage operation failed.', exc_info=True)
    return HTTPException(503, 'Akustia could not read or save the audio. Check available disk space and try again.')


def _video_palettes(runtime):
    if not getattr(runtime, 'quick_video_reactive', False):
        return []
    installed = getattr(runtime, 'quick_video_palettes', get_args(LegacyVideoPalette))
    return [palette for palette in get_args(VideoPalette) if palette in installed]


@router.get('/catalog')
async def catalog(request: Request):
    extension = _authorized(request)
    runtime = await extension.ensure_runtime()
    values = await asyncio.to_thread(runtime.catalog)
    profiles = await asyncio.to_thread(_profiles, request.app.state.store)
    return JSONResponse({
        'ffmpeg_available': bool(extension.ffmpeg),
        'restart_required': extension.restart_required,
        'min_duration': MIN_GENERATION_DURATION, 'max_duration': MAX_GENERATION_DURATION,
        'max_upload_duration': MAX_UPLOAD_DURATION, 'upload_limit': UPLOAD_LIMIT,
        'vocal_languages': [language for language in get_args(VocalLanguage) if language != 'auto'],
        **values, 'profiles': profiles, 'quick_video_palette_options': _video_palettes(runtime),
        'song_prompt_refinement': refinement_status(request.app.state.store),
    }, headers={'Cache-Control': 'no-store'})


@router.post('/song-prompt/refine')
async def song_prompt_refine(payload: SongPromptRefinement, request: Request):
    _authorized(request, changing=True)
    return await refine_song_prompt(request, payload)


@router.post('/uploads', status_code=201)
async def upload(request: Request):
    extension = _authorized(request, changing=True)
    runtime = await extension.ensure_runtime()
    size = request.headers.get('content-length')
    if size and size.isdigit() and int(size) > UPLOAD_LIMIT + 1024 * 1024:
        raise HTTPException(413, 'Choose an audio file smaller than 200 MB.')
    async with request.form(max_files=1, max_fields=1) as form:
        audio = form.get('audio')
        if not isinstance(audio, UploadFile):
            raise HTTPException(422, 'Choose an audio file to upload.')
        name = (audio.filename or 'Recording.wav').replace('\x5c', '/').rsplit('/', 1)[-1][:160]
        try:
            with tempfile.TemporaryDirectory(prefix='input-', dir=extension.home) as temporary:
                staged = Path(temporary) / 'audio'
                total = 0
                with staged.open('wb') as target:
                    while chunk := await audio.read(256 * 1024):
                        total += len(chunk)
                        if total > UPLOAD_LIMIT:
                            raise HTTPException(413, 'Choose an audio file smaller than 200 MB.')
                        await asyncio.to_thread(target.write, chunk)
                return await owned_thread(runtime.import_upload, staged, name)
        except (OSError, ValueError, RuntimeError) as error:
            raise _problem(error) from None


@router.get('/jobs')
async def jobs(request: Request, before: Identifier | None = None):
    runtime = await _authorized(request).ensure_runtime()
    try:
        if hasattr(runtime, 'job_page'):
            payload = await asyncio.to_thread(runtime.job_page, safe_id(before) if before else None)
        elif before:
            raise ValueError('Update Akustia to load older renders.')
        else:
            payload = {'jobs': await asyncio.to_thread(runtime.jobs)}
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None
    return JSONResponse(payload, headers={'Cache-Control': 'no-store'})


@router.get('/video-sources')
async def video_sources(request: Request, q: Annotated[str, Query(max_length=160)] = '',
                        before: Identifier | None = None):
    runtime = await _authorized(request).ensure_runtime()
    if not hasattr(runtime, 'video_sources'):
        raise HTTPException(404, 'Update Akustia to browse finished mixes.')
    try:
        payload = await asyncio.to_thread(runtime.video_sources, q, safe_id(before) if before else None)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None
    return JSONResponse(payload, headers={'Cache-Control': 'no-store'})


def _lyric_recognizer(store, language):
    from .voice_import_models import model_directory, model_ready
    from .voice_import_runtime import runtime_installed, runtime_python
    from .voice_import_source import ImportCancelled, MediaToolError, run_process

    model = None
    if runtime_installed(store):
        model = next((item for item in ('whisper-small', 'whisper-base', 'whisper-tiny')
                      if model_ready(store.root, item, verify_hash=True)), None)
    if model is None:
        raise ValueError('Set up local speech recognition in My Voices before timing lyrics.')
    python = runtime_python(store)
    model_path = model_directory(store.root, model)
    worker = Path(__file__).with_name('studio_video_asr.py')

    def transcribe(source, work, duration, report, stop):
        output = work / 'transcribed-lyrics.json'
        try:
            run_process([python, '-I', '-u', worker, model_path, source, output,
                         '' if language == 'auto' else language, '2', '0', str(duration), 'singing'],
                        cancel=stop, timeout=max(240, duration * 8),
                        progress=lambda info: report('Timing lyrics', round(10 + .8 * info['percent']),
                                                     'Finding word timings in the isolated vocal.'))
            return json.loads(output.read_text(encoding='utf-8'))
        except ImportCancelled as error:
            raise InterruptedError() from error
        except (MediaToolError, OSError, ValueError) as error:
            raise ValueError('Local speech recognition could not read this vocal track.') from error

    return transcribe, model


@router.post('/lyric-timing', status_code=202)
async def queue_lyric_timing(payload: LyricTimingRequest, request: Request):
    extension = _authorized(request, changing=True)
    runtime = await extension.new_job_runtime()
    if not getattr(runtime, 'lyric_video_available', False):
        raise HTTPException(409, 'Update Akustia to time lyrics for videos.')
    try:
        transcribe, model = await asyncio.to_thread(_lyric_recognizer, request.app.state.store, payload.language)
        return await runtime.submit_lyric_timing(safe_id(payload.job_id), payload.name, payload.lyrics,
                                                 payload.language, transcribe, model)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.get('/lyric-timing/{job_id}')
async def lyric_timing_status(job_id: Identifier, request: Request):
    runtime = await _authorized(request).ensure_runtime()
    if not getattr(runtime, 'lyric_video_available', False):
        raise HTTPException(404, 'Update Akustia to view the lyric timing draft.')
    try:
        result = await asyncio.to_thread(runtime.lyric_timing_status, safe_id(job_id))
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None
    return JSONResponse(result, headers={'Cache-Control': 'no-store'})


@router.post('/videos', status_code=202)
async def create_video(request: Request):
    extension = _authorized(request, changing=True)
    runtime = await extension.new_job_runtime()
    if not hasattr(runtime, 'submit_video'):
        raise HTTPException(409, 'Update Akustia to use Quick Video.')
    size = request.headers.get('content-length', '')
    if not size.isdecimal() or int(size) > VIDEO_IMAGE_LIMIT * (VIDEO_IMAGE_COUNT + 1) + VIDEO_LYRICS_LIMIT + 65536:
        raise HTTPException(413, 'Choose up to 12 images under 2 MB each after preparation.')
    async with request.form(max_files=VIDEO_IMAGE_COUNT + 1, max_fields=18, max_part_size=VIDEO_LYRICS_LIMIT) as form:
        reactive = {key: form[key] for key in QuickVideoReactive.model_fields if key in form}
        if (reactive or form.get('motion') == 'audio-reactive') and not getattr(runtime, 'quick_video_reactive', False):
            raise HTTPException(409, 'Update Akustia to use audio-reactive video effects.')
        try:
            options = QuickVideoReactive.model_validate(reactive).model_dump(exclude_unset=True)
        except ValidationError:
            raise HTTPException(422, 'Choose a supported visualizer, color palette and position. Motion strength must be between 10% and 100%.') from None
        if 'visualizer_palette' in options and options['visualizer_palette'] not in _video_palettes(runtime):
            raise HTTPException(409, 'Update Akustia to use this color palette.')
        files = form.getlist('images')
        minimum_images = 0 if options.get('background_only') else 1
        if (not minimum_images <= len(files) <= VIDEO_IMAGE_COUNT
                or any(not isinstance(file, UploadFile) for file in files)):
            raise HTTPException(422, 'Add at least one image.')
        if options.get('background_only') and options.get('visualizer', 'none') == 'none':
            raise HTTPException(422, 'Choose a visualizer for the solid background.')
        images = []
        image_names = []
        for file in files:
            data = await file.read(VIDEO_IMAGE_LIMIT + 1)
            if len(data) > VIDEO_IMAGE_LIMIT:
                raise HTTPException(413, 'A prepared image exceeds 2 MB. Try a smaller image.')
            images.append(data)
            image_names.append(Path((file.filename or 'Image').replace('\\', '/')).name[:180])
        fields = [form.get(key) for key in ('upload_id', 'job_id', 'name')]
        if any(value is not None and (not isinstance(value, str) or len(value) > 80)
               for value in fields):
            raise HTTPException(422, 'Choose an Akustia audio result or upload a track.')
        motion = {key: form[key] for key in QuickVideoMotion.model_fields if key in form}
        if motion and not getattr(runtime, 'quick_video_motion', False):
            raise HTTPException(409, 'Update Akustia to use the new video animation settings.')
        try:
            options.update(QuickVideoMotion.model_validate(motion).model_dump(exclude_unset=True))
        except ValidationError:
            raise HTTPException(422, 'Choose an available animation, speed and frame shape. Use an image size from 10% to 40% and a valid background color.') from None
        lyrics = form.get('lyrics')
        marker = form.get('lyric_marker')
        if lyrics is not None or marker is not None:
            if not getattr(runtime, 'lyric_video_available', False):
                raise HTTPException(409, 'Update Akustia to render lyric videos.')
            if not isinstance(lyrics, str) or len(lyrics.encode('utf-8')) > VIDEO_LYRICS_LIMIT:
                raise HTTPException(422, 'Review the timed lyrics before creating the MP4.')
            try:
                options['lyrics'] = json.loads(lyrics)
            except ValueError:
                raise HTTPException(422, 'Review the timed lyrics before creating the MP4.') from None
            if not isinstance(options['lyrics'], dict):
                raise HTTPException(422, 'Review the timed lyrics before creating the MP4.')
            if marker is not None:
                if not isinstance(marker, UploadFile):
                    raise HTTPException(422, 'Choose a PNG or JPEG for the karaoke marker.')
                options['lyric_marker'] = await marker.read(VIDEO_IMAGE_LIMIT + 1)
                if len(options['lyric_marker']) > VIDEO_IMAGE_LIMIT:
                    raise HTTPException(413, 'Choose a karaoke marker under 2 MB.')
        try:
            metadata = {'image_names': image_names} if getattr(runtime, 'records_assignments', False) else {}
            return await runtime.submit_video(images, form.get('mode', 'cards'),
                                              form.get('position', 'bottom-left'), form.get('transition', 'cut'),
                                              *fields, **metadata, **options)
        except (OSError, ValueError, RuntimeError) as error:
            raise _problem(error) from None


def _runtime_youtube_loader(runtime, store, selection):
    if getattr(runtime, 'records_source_metadata', False):
        return _youtube_loader(store, selection, keep_metadata=True)
    return _youtube_loader(store, selection)


def _youtube_loader(store, selection, *, keep_metadata=False):
    from .voice_import_runtime import downloader_python
    from .voice_import_source import (
        ImportCancelled, MediaToolError, MAX_RANGE_SECONDS, acquire_master, check_range, inspect_youtube,
    )

    try:
        youtube_url(selection.url)
    except ValueError as error:
        raise ValueError('Paste a valid YouTube video link.') from error
    if selection.start is not None and selection.end is not None:
        if not 0.3 <= selection.end - selection.start <= MAX_RANGE_SECONDS:
            raise ValueError('Choose a YouTube range between 0.3 seconds and 6 minutes.')
    python = downloader_python(store)
    if not Path(python).is_file():
        raise ValueError('Install the YouTube import tools in My Voices, then try again.')

    def load(folder, report, stop):
        def progress(event):
            report('Downloading YouTube audio', None, 'Downloading YouTube audio.')

        try:
            report('Downloading YouTube audio', None, 'Checking the YouTube video.')
            for attempt in range(2):
                try:
                    source = inspect_youtube(python, selection.url, cancel=stop)
                    break
                except MediaToolError as error:
                    if attempt or error.reason_code not in (
                            'network_transient', 'youtube_media_denied', 'youtube_challenge_failed', 'media_tool_failed'):
                        raise
                    report('Downloading YouTube audio', None, 'Retrying the YouTube connection.')
                    if stop.wait(2):
                        raise ImportCancelled() from error
            start = selection.start if selection.start is not None else source['suggested_start']
            start = start or 0
            end = selection.end if selection.end is not None else min(start + MAX_RANGE_SECONDS, source['duration'])
            try:
                check_range(source, start, end)
            except ValueError as error:
                raise ValueError('Choose a YouTube excerpt within the video, up to 6 minutes long.') from error
            master = acquire_master(python, source, folder, start, end, cancel=stop, progress=progress)
            path = Path(master['master_path'])
            if keep_metadata:
                return path, {'title': source['title'], 'start': start, 'end': end,
                              'duration': master.get('duration'), 'video_duration': source['duration']}
            return path
        except ImportCancelled as error:
            raise InterruptedError() from error
        except TimeoutError as error:
            raise ValueError('YouTube took too long. Try a shorter range or upload a local file.') from error
        except MediaToolError as error:
            logger.warning('Akustia YouTube import failed (%s).', error.reason_code)
            raise ValueError(str(error)) from error
        except (OSError, RuntimeError) as error:
            raise ValueError('YouTube audio could not be downloaded. Try another range or upload a local file.') from error

    return load


@router.post('/pitch-shifts', status_code=202)
async def shift_pitch(payload: PitchRender, request: Request):
    extension = _authorized(request, changing=True)
    if not payload.rights_confirmed:
        raise HTTPException(422, 'Confirm that you have permission to use the selected recording or voice.')
    if bool(payload.profile_id) != bool(payload.reference_id) or (
            payload.reference_upload_id and payload.profile_id):
        raise HTTPException(422, 'Choose one pitch reference recording.')
    runtime = await extension.new_job_runtime()
    if not hasattr(runtime, 'submit_pitch'):
        raise HTTPException(422, 'Update Akustia to use vocal pitch adjustment.')
    try:
        reference = None
        details = {}
        if payload.profile_id:
            reference, _, voice = await asyncio.to_thread(
                _assignment_reference, request.app.state.store, payload.profile_id, payload.reference_id)
            if getattr(runtime, 'records_assignments', False):
                details['voice_details'] = voice
        naming = {'version_name': payload.version_name} if payload.version_name else {}
        return await runtime.submit_pitch(payload.job_id, payload.stem, payload.pitch.model_dump(),
                                          reference, payload.reference_upload_id, **naming, **details)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/singer-replacements', status_code=202)
async def replace_singers(payload: SingerReplacement, request: Request):
    extension = _authorized(request, changing=True)
    if not payload.rights_confirmed:
        raise HTTPException(422, 'Confirm that you have permission to use the selected recording or voice.')
    names = [assignment.singer for assignment in payload.assignments]
    if len(set(names)) != len(names):
        raise HTTPException(422, 'Choose only one replacement voice per singer.')
    runtime = await extension.new_job_runtime()
    if not hasattr(runtime, 'submit_singer_replacement'):
        raise HTTPException(422, 'Update Akustia to replace individual singers.')
    mix_options = payload.mix_options()
    if mix_options and not getattr(runtime, 'mix_remix_available', False):
        raise HTTPException(422, 'Update Akustia to use these mix settings.')
    try:
        takes = {}
        details = {}
        for assignment in payload.assignments:
            take, _, voice = await asyncio.to_thread(
                _assignment_reference, request.app.state.store, assignment.profile_id, assignment.reference_id)
            takes[assignment.singer] = take
            details[assignment.singer] = voice
        pitches = {item.singer: item.pitch.model_dump() for item in payload.assignments if item.pitch}
        pitch_sources = {item.singer: item.pitch_job_id for item in payload.assignments if item.pitch_job_id}
        if getattr(runtime, 'records_assignments', False):
            base = {'base_version_id': payload.base_version_id} if payload.base_version_id else {}
            if payload.vocal_processing:
                if not getattr(runtime, 'vocal_gain_modes', False):
                    raise HTTPException(422, 'Update Akustia to adjust vocal levels before replacing individual singers.')
                base['processing_settings'] = payload.vocal_processing.model_dump(exclude_none=True)
            if mix_options:
                base['mix_settings'] = mix_options
            return await runtime.submit_singer_replacement(payload.split_id, takes, pitches, pitch_sources,
                                                           version_name=payload.version_name, voice_details=details, **base)
        if payload.base_version_id:
            raise HTTPException(422, 'Update Akustia to reuse rendered tracks from a version.')
        if payload.version_name:
            return await runtime.submit_singer_replacement(payload.split_id, takes, pitches, pitch_sources,
                                                           version_name=payload.version_name)
        if pitch_sources:
            return await runtime.submit_singer_replacement(payload.split_id, takes, pitches, pitch_sources)
        if pitches:
            return await runtime.submit_singer_replacement(payload.split_id, takes, pitches)
        return await runtime.submit_singer_replacement(payload.split_id, takes)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/jobs/{job_id}/rerun-split', status_code=202)
async def rerun_split(job_id: Identifier, payload: SplitRerun, request: Request):
    runtime = await _authorized(request, changing=True).new_job_runtime()
    if not hasattr(runtime, 'rerun_split'):
        raise HTTPException(422, 'Update Akustia to rerun singer analysis.')
    try:
        naming = {'version_name': payload.version_name} if payload.version_name else {}
        return await runtime.rerun_split(safe_id(job_id), payload.stage, payload.singer_split.model_dump(),
                                         payload.vocal_restoration, **naming)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.get('/jobs/{job_id}/versions')
async def versions(job_id: Identifier, request: Request):
    runtime = await _authorized(request).ensure_runtime()
    if not hasattr(runtime, 'versions'):
        raise HTTPException(404, 'Update Akustia to view version history.')
    try:
        jobs = await asyncio.to_thread(runtime.versions, safe_id(job_id))
        return {'jobs': jobs}
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.patch('/jobs/{job_id}/version-name')
async def rename_version(job_id: Identifier, payload: VersionName, request: Request):
    runtime = await _authorized(request, changing=True).ensure_runtime()
    if not hasattr(runtime, 'rename_version'):
        raise HTTPException(404, 'Update Akustia to rename versions.')
    try:
        return await asyncio.to_thread(runtime.rename_version, safe_id(job_id), payload.name)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/jobs', status_code=202)
async def submit(payload: JobRequest, request: Request):
    runtime = await _authorized(request, changing=True).new_job_runtime()
    accent = payload.accent_conversion
    if payload.pre_swap_pitch:
        if not getattr(runtime, 'pre_swap_pitch_available', False):
            raise HTTPException(422, 'Update Akustia to adjust pitch before voice replacement.')
        if accent or payload.kind not in ('replace', 'vocals') or payload.voice != 'profile' or payload.replacement_id:
            raise HTTPException(422, 'Choose a saved voice for standard vocal replacement to adjust pitch before conversion.')
    if accent and (payload.kind != 'replace' or payload.voice != 'profile'
                   or payload.language != 'pl' or payload.replacement_id):
        raise HTTPException(422, 'Choose Replace vocals, a Polish My Voices recording, and Polish accent conversion.')
    reference = None
    reference_language = None
    metadata = {}
    if payload.voice == 'profile' and payload.kind in ('vocals', 'replace') and not payload.replacement_id:
        reference, reference_language, voice = await asyncio.to_thread(
            _assignment_reference, request.app.state.store, payload.profile_id, payload.reference_id,
        )
        if getattr(runtime, 'records_assignments', False):
            metadata['voice_details'] = voice
    try:
        spec = payload.model_dump(exclude_none=True)
        if not getattr(runtime, 'pre_swap_pitch_available', False):
            spec.pop('pre_swap_pitch', None)
        for key in ('vocal_eq_compression', 'vocal_reverb', 'mix_pitch'):
            if key not in payload.model_fields_set:
                spec.pop(key, None)
            elif not getattr(runtime, 'mix_remix_available', False):
                raise ValueError('Update Akustia to use these mix settings.')
        if not getattr(runtime, 'vocal_gain_modes', False) and (processing := spec.get('vocal_processing')):
            if 'automatic' in (processing.get('auto_gain_mode'), processing.get('gain_rider_mode')):
                raise HTTPException(422, 'Update Akustia to set vocal levels from the original recording.')
            processing.pop('auto_gain_mode', None)
            processing.pop('gain_rider_mode', None)
        if payload.youtube:
            if payload.source_id or payload.kind not in ('replace', 'split'):
                raise ValueError('Choose one source for the vocal workflow.')
            if not payload.rights_confirmed:
                raise ValueError('Confirm that you have permission to use the selected recording or voice.')
            if not hasattr(runtime, 'submit_singer_replacement'):
                raise ValueError('Update Akustia to use YouTube audio.')
            from .voice_import_source import youtube_start
            canonical, _ = youtube_url(payload.youtube.url)
            selection = payload.youtube.model_copy(update={
                'url': canonical,
                'start': payload.youtube.start if payload.youtube.start is not None else youtube_start(payload.youtube.url),
            })
            loader = _runtime_youtube_loader(runtime, request.app.state.store, selection)
            spec.pop('youtube', None)
            if getattr(runtime, 'records_assignments', False):
                metadata['youtube_details'] = selection.model_dump(exclude_none=True)
            return await runtime.submit(spec, reference, reference_language=reference_language,
                                        source_loader=loader, **metadata)
        if accent:
            return await runtime.submit(spec, reference, reference_language=reference_language, **metadata)
        spec.pop('accent_conversion', None)
        if (payload.language == 'auto' or payload.kind == 'replace' or payload.source_id
                or (payload.kind == 'music' and payload.instrumental)):
            spec.pop('language', None)
        return await runtime.submit(spec, reference, **metadata)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/engines/{engine}/setup', status_code=202)
async def setup(engine: Engine, payload: SetupRequest, request: Request):
    runtime = await _authorized(request, changing=True).new_job_runtime()
    try:
        return await runtime.setup(engine, payload.device)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/jobs/{job_id}/cancel')
async def cancel(job_id: Identifier, request: Request):
    runtime = await _authorized(request, changing=True).ensure_runtime()
    try:
        return await runtime.cancel(job_id)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/jobs/{job_id}/recover', status_code=202)
async def recover(job_id: Identifier, payload: RecoverJob, request: Request):
    runtime = await _authorized(request, changing=True).new_job_runtime()
    if not hasattr(runtime, 'recover_job'):
        raise HTTPException(422, 'Update Akustia to recover interrupted renders.')
    try:
        if getattr(runtime, 'records_assignments', False):
            options = {'restart_stage': True} if payload.mode == 'stage' else {}
            return await runtime.recover_job(safe_id(job_id), payload.mode == 'resume',
                                             lambda data: _runtime_youtube_loader(
                                                 runtime, request.app.state.store, YouTubeSource(**data)),
                                             **options)
        if payload.mode == 'stage':
            raise HTTPException(422, 'Update Akustia to restart a failed stage.')
        return await runtime.recover_job(safe_id(job_id), payload.mode == 'resume')
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/jobs/{job_id}/remix', status_code=202)
async def remix(job_id: Identifier, payload: RemixRequest, request: Request):
    runtime = await _authorized(request, changing=True).new_job_runtime()
    if not getattr(runtime, 'mix_remix_available', False):
        raise HTTPException(422, 'Update Akustia to remix an existing render.')
    try:
        return await runtime.submit_remix(safe_id(job_id), payload.mix_options(), payload.stem, payload.version_name)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/jobs/{job_id}/pre-swap-pitch', status_code=202)
async def pre_swap_pitch(job_id: Identifier, payload: PreSwapPitchRequest, request: Request):
    runtime = await _authorized(request, changing=True).new_job_runtime()
    if not getattr(runtime, 'pre_swap_pitch_available', False):
        raise HTTPException(422, 'Update Akustia to adjust pitch before voice replacement.')
    try:
        return await runtime.submit_pre_swap_pitch(
            safe_id(job_id), payload.pre_swap_pitch, payload.mix_options(), payload.version_name)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.get('/jobs/{job_id}/waveform/{name}')
async def waveform(job_id: Identifier, name: str, request: Request):
    runtime = await _authorized(request).ensure_runtime()
    if not hasattr(runtime, 'waveform'):
        raise HTTPException(404, 'Waveform previews require the current Akustia package.')
    try:
        data = await asyncio.to_thread(runtime.waveform, safe_id(job_id), name)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None
    return JSONResponse(data, headers={'Cache-Control': 'private, max-age=3600'})


@router.get('/jobs/{job_id}/assets/{name}')
async def asset(job_id: Identifier, name: str, request: Request, download: bool = False):
    runtime = await _authorized(request).ensure_runtime()
    try:
        path = await asyncio.to_thread(runtime.asset, safe_id(job_id), name)
        if not path.is_file():
            raise FileNotFoundError
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None
    return FileResponse(
        path, filename=path.name if download else None,
        headers={'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'},
    )

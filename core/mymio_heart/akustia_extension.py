"""Local host bridge for the official Akustia extension."""

import asyncio
import importlib.util
import logging
from pathlib import Path
import sys
import tempfile
from typing import Annotated, Literal, get_args
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.datastructures import UploadFile

from .launchpad_network import desktop
from .reference_comparison import speech_absent
from .request_receipts import owned_thread
from .storage import safe_id
from .voice_import_source import ffmpeg_tool
from .voice_samples import profile_samples


router = APIRouter(prefix='/api/akustia', tags=['Akustia'])
logger = logging.getLogger(__name__)
UPLOAD_LIMIT = 200 * 1024 * 1024
VIDEO_IMAGE_LIMIT = 2 * 1024 * 1024
VIDEO_IMAGE_COUNT = 12
MAX_UPLOAD_DURATION = 600
MIN_GENERATION_DURATION = 10
MAX_GENERATION_DURATION = 180
Identifier = Annotated[str, Field(pattern=r'^[a-zA-Z0-9_-]{1,80}$')]
Engine = Literal['ace-step', 'bs-roformer', 'frcrn', 'apollo', 'storm', 'seed-vc', 'seed-vc-accent']
VocalLanguage = Literal['auto', 'en', 'pl', 'de', 'fr', 'it', 'sv', 'es']


class VocalProcessing(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    auto_gain: Annotated[bool, Field(strict=True)] = False
    auto_gain_lufs: Annotated[float, Field(ge=-36, le=-12)] = -18
    gain_rider: Annotated[bool, Field(strict=True)] = False
    rider_target_dbfs: Annotated[float, Field(ge=-45, le=-9)] | None = None
    rider_range_db: Annotated[float, Field(ge=3, le=6)] = 4
    dynamics: Annotated[bool, Field(strict=True)] = True


class JobRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    kind: Literal['music', 'vocals', 'replace']
    prompt: Annotated[str, Field(max_length=1200)] = ''
    lyrics: Annotated[str, Field(max_length=6000)] = ''
    duration: Annotated[int, Field(ge=MIN_GENERATION_DURATION, le=MAX_GENERATION_DURATION)] = 30
    instrumental: bool = False
    language: VocalLanguage = 'auto'
    voice: Literal['designed', 'profile'] = 'designed'
    profile_id: Identifier | None = None
    reference_id: Identifier | None = None
    source_id: Identifier | None = None
    replacement_id: Identifier | None = None
    rights_confirmed: bool = False
    accent_conversion: Annotated[bool, Field(strict=True)] = False
    vocal_restoration: Literal['apollo', 'storm'] = 'apollo'
    vocal_processing: VocalProcessing | None = None
    vocal_gain_db: Annotated[float, Field(ge=-30, le=12)] = 0
    backing_gain_db: Annotated[float, Field(ge=-30, le=12)] = 0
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
        return self.site is not None and self.site != self.app.state.extensions.site('akustia')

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
                }, path)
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
                sample, path = takes[reference_id]
                return path, sample['language']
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


@router.get('/catalog')
async def catalog(request: Request):
    extension = _authorized(request)
    runtime = await extension.ensure_runtime()
    values = await asyncio.to_thread(runtime.catalog)
    profiles = await asyncio.to_thread(_profiles, request.app.state.store)
    return JSONResponse({
        'ffmpeg_available': bool(extension.ffmpeg),
        'min_duration': MIN_GENERATION_DURATION, 'max_duration': MAX_GENERATION_DURATION,
        'max_upload_duration': MAX_UPLOAD_DURATION, 'upload_limit': UPLOAD_LIMIT,
        'vocal_languages': [language for language in get_args(VocalLanguage) if language != 'auto'],
        **values, 'profiles': profiles,
    }, headers={'Cache-Control': 'no-store'})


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
async def jobs(request: Request):
    runtime = await _authorized(request).ensure_runtime()
    return JSONResponse({'jobs': await asyncio.to_thread(runtime.jobs)}, headers={'Cache-Control': 'no-store'})


@router.post('/videos', status_code=202)
async def create_video(request: Request):
    extension = _authorized(request, changing=True)
    runtime = await extension.ensure_runtime()
    if not hasattr(runtime, 'submit_video'):
        raise HTTPException(409, 'Update Akustia to use Quick Video.')
    size = request.headers.get('content-length', '')
    if not size.isdecimal() or int(size) > VIDEO_IMAGE_LIMIT * VIDEO_IMAGE_COUNT + 65536:
        raise HTTPException(413, 'Choose up to 12 images under 2 MB each after preparation.')
    async with request.form(max_files=VIDEO_IMAGE_COUNT, max_fields=6) as form:
        files = form.getlist('images')
        if not files or any(not isinstance(file, UploadFile) for file in files):
            raise HTTPException(422, 'Add at least one image.')
        images = []
        for file in files:
            data = await file.read(VIDEO_IMAGE_LIMIT + 1)
            if len(data) > VIDEO_IMAGE_LIMIT:
                raise HTTPException(413, 'A prepared image exceeds 2 MB. Try a smaller image.')
            images.append(data)
        fields = [form.get(key) for key in ('upload_id', 'job_id', 'name')]
        if any(value is not None and (not isinstance(value, str) or len(value) > 80)
               for value in fields):
            raise HTTPException(422, 'Choose an Akustia audio result or upload a track.')
        try:
            return await runtime.submit_video(images, form.get('mode', 'cards'),
                                              form.get('position', 'bottom-left'), form.get('transition', 'cut'),
                                              *fields)
        except (OSError, ValueError, RuntimeError) as error:
            raise _problem(error) from None


@router.post('/jobs', status_code=202)
async def submit(payload: JobRequest, request: Request):
    runtime = await _authorized(request, changing=True).ensure_runtime()
    accent = payload.accent_conversion
    if accent and (payload.kind != 'replace' or payload.voice != 'profile'
                   or payload.language != 'pl' or payload.replacement_id):
        raise HTTPException(422, 'Choose Replace vocals, a Polish My Voices recording, and Polish accent conversion.')
    reference = None
    reference_language = None
    if payload.voice == 'profile' and payload.kind != 'music' and not payload.replacement_id:
        reference, reference_language = await asyncio.to_thread(
            _select_reference, request.app.state.store, payload.profile_id, payload.reference_id,
        )
    try:
        spec = payload.model_dump(exclude_none=True)
        if accent:
            return await runtime.submit(spec, reference, reference_language=reference_language)
        spec.pop('accent_conversion', None)
        if (payload.language == 'auto' or payload.kind == 'replace' or payload.source_id
                or (payload.kind == 'music' and payload.instrumental)):
            spec.pop('language', None)
        return await runtime.submit(spec, reference)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/engines/{engine}/setup', status_code=202)
async def setup(engine: Engine, payload: SetupRequest, request: Request):
    runtime = await _authorized(request, changing=True).ensure_runtime()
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

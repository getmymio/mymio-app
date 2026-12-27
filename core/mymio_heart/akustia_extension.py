"""Local host bridge for the official Akustia extension."""

import asyncio
import importlib.util
import json
import logging
from math import isfinite
from pathlib import Path
import shutil
import sys
import tempfile
from threading import Event
from typing import Annotated, Literal, get_args
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from starlette.background import BackgroundTask
from starlette.datastructures import UploadFile

from .akustia_song_prompt import (
    FORMAT_MODES, MusicalControls, SongLanguage, SongPromptRefinement, refine_song_prompt, refinement_status, rewrite_input,
)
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
Engine = Literal['ace-step', 'ace-step-base', 'ace-step-xl-base', 'ace-step-xl-sft', 'bs-roformer', 'frcrn', 'mossformer-cleanup', 'mel-band-dereverb', 'mossformer-se',
                 'apollo', 'mossformer-sr', 'storm', 'seed-vc', 'seed-vc-accent', 'singer-split', 'vocal-pitch',
                 'sonicmaster']
VocalLanguage = Literal['auto', SongLanguage]
LegacyVideoPalette = Literal['ice', 'sunset', 'mint', 'white']
VideoPalette = Literal[LegacyVideoPalette, 'spectrum', 'aurora', 'ember']


class AudioArtifactRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    job_id: Identifier
    name: Annotated[str, Field(pattern=r'^[a-z0-9][a-z0-9.-]{0,70}\.(?:wav|flac)$')]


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
    echo: Annotated[bool, Field(strict=True)] | None = None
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
    max_seconds: Annotated[float, Field(ge=.3, le=360)] | None = None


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
    reference_result: AudioArtifactRequest | None = None
    rights_confirmed: bool = False
    version_name: Annotated[str, Field(max_length=80)] = ''


class SingerAssignment(BaseModel):
    model_config = ConfigDict(extra='forbid')
    singer: Annotated[str, Field(pattern=r'^(singer-(0[1-9]|1[0-2])|singers-shared)\.wav$')]
    profile_id: Identifier | None = None
    reference_id: Identifier | None = None
    pitch: PitchAdjustment | None = None
    pitch_job_id: Identifier | None = None

    @model_validator(mode='after')
    def validate_voice_or_pitch(self):
        if bool(self.profile_id) != bool(self.reference_id):
            raise ValueError('Choose both a voice profile and a recording.')
        if self.profile_id is None and not (
            self.pitch_job_id or self.pitch and self.pitch.mode == 'manual' and self.pitch.semitones
        ):
            raise ValueError('Choose a voice, a saved pitch adjustment, or a nonzero pitch shift.')
        return self


class VocalMask(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    source: Annotated[str, Field(pattern=r'^(singer-(0[1-9]|1[0-2])|singers-shared)\.wav$')]
    action: Literal['keep', 'mute', 'move']
    start: Annotated[float, Field(strict=True, ge=0)]
    end: Annotated[float, Field(strict=True, gt=0)]
    target: Annotated[str, Field(max_length=84)] | None = None

    @model_validator(mode='after')
    def validate_range(self):
        if self.end <= self.start:
            raise ValueError('Choose an end time after the start.')
        if (self.action == 'move') != bool(self.target):
            raise ValueError('Choose a destination only for a move.')
        return self


class VocalMasks(BaseModel):
    model_config = ConfigDict(extra='forbid')
    masks: Annotated[list[VocalMask], Field(min_length=1, max_length=100)]
    version_name: Annotated[str, Field(max_length=80)] = ''


class MixSettings(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    vocal_gain_db: Annotated[float, Field(ge=-30, le=12)] = 0
    backing_gain_db: Annotated[float, Field(ge=-30, le=12)] = 0
    vocal_eq_compression: Literal['subtle', 'light', 'aggressive'] = 'subtle'
    vocal_reverb: Literal['subtle', 'light', 'spacy'] = 'subtle'
    mix_pitch: Annotated[float, Field(ge=-12, le=12)] = 0
    mastering: Literal['off', 'balanced', 'clarity', 'warmth'] = 'off'

    def mix_options(self) -> dict:
        return self.model_dump(include=set(MixSettings.model_fields), exclude_unset=True)


def _supported_mastering(runtime, settings):
    if 'mastering' not in settings or getattr(runtime, 'mastering_available', False):
        return settings
    if settings['mastering'] != 'off':
        raise HTTPException(422, 'Update Akustia to use AI mix polish.')
    return {key: value for key, value in settings.items() if key != 'mastering'}


class SingerReplacement(MixSettings):
    split_id: Identifier
    base_version_id: Identifier | None = None
    vocal_processing: VocalProcessing | None = None
    conversion_steps: Annotated[int, Field(strict=True, ge=1, le=100)] | None = None
    conversion_guidance: Annotated[float, Field(ge=0, le=1)] | None = None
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


class StorageCleanup(BaseModel):
    model_config = ConfigDict(extra='forbid')
    confirm: Literal[True]


class RetryStorageCleanup(StorageCleanup):
    category: Literal['sources', 'checkpoints'] = 'sources'


class RecoverJob(BaseModel):
    model_config = ConfigDict(extra='forbid')
    mode: Literal['resume', 'retry', 'stage']


class RemixRequest(MixSettings):
    stem: Annotated[str, Field(max_length=60)] | None = None
    version_name: Annotated[str, Field(max_length=80)] = ''


class MusicTransformSource(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    upload_id: Identifier | None = None
    job_id: Identifier | None = None
    name: Annotated[str, Field(pattern=r'^[a-zA-Z0-9_-]{1,70}\.(wav|flac)$')] | None = None
    weight: Annotated[float, Field(strict=True, ge=0, le=100)] | None = None
    bpm: Annotated[int, Field(strict=True, ge=30, le=300)] | None = None
    offset: Annotated[float, Field(strict=True, ge=-180, le=180)] | None = None
    keyscale: Annotated[str, Field(max_length=24)] | None = None
    role: Literal['style_reference', 'structure_source', 'inpaint_base', 'vocal_stem'] | None = None
    start_time: Annotated[float, Field(strict=True, ge=0, le=600)] | None = None
    end_time: Annotated[float, Field(strict=True, gt=0, le=600)] | None = None

    @model_validator(mode='after')
    def one_owned_asset(self):
        if bool(self.upload_id) == bool(self.job_id) or bool(self.name) != bool(self.job_id):
            raise ValueError('Choose an uploaded track or an audio result for each source.')
        if self.role and self.weight is not None and self.weight > 1:
            raise ValueError('Reference weight must be between zero and one.')
        return self


class InferenceControls(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    seed: Annotated[int, Field(strict=True, ge=0, le=2147483647)] | None = None
    steps: Annotated[int, Field(strict=True, ge=1, le=100)] | None = None
    guidance_scale: Annotated[float, Field(strict=True, ge=1, le=10)] | None = None
    music_profile: Literal['compact', 'base', 'xl-base', 'xl-sft'] | None = None
    solver: Literal['euler', 'heun', 'dpm3m'] | None = None
    shift: Annotated[float, Field(strict=True, ge=1, le=5)] | None = None
    infer_method: Literal['ode', 'sde'] | None = None
    use_adg: Annotated[bool, Field(strict=True)] | None = None
    dcw_enabled: Annotated[bool, Field(strict=True)] | None = None
    cfg_interval_start: Annotated[float, Field(strict=True, ge=0, le=1)] | None = None
    cfg_interval_end: Annotated[float, Field(strict=True, ge=0, le=1)] | None = None
    retake_variance: Annotated[float, Field(strict=True, ge=0, le=1)] | None = None
    strengths: Annotated[dict[str, Annotated[float, Field(strict=True, ge=0, le=1)]], Field(max_length=4)] | None = None


class MusicConditioning(BaseModel):
    model_config = ConfigDict(extra='forbid')
    references: Annotated[list[MusicTransformSource], Field(max_length=6)] | None = None
    musical: MusicalControls | None = None
    inference: InferenceControls | None = None
    rewrite_mode: Literal['off', 'normalize_only', 'creative_expand', 'ace_format', 'ace_expand'] | None = None
    approved_preview: Identifier | None = None


class ConditioningPreview(BaseModel):
    model_config = ConfigDict(extra='forbid')
    workflow: Literal['music', 'vocals', 'mashup', 'cover', 'repaint', 'vocal2bgm']
    prompt: Annotated[str, Field(max_length=1200)] = ''
    lyrics: Annotated[str, Field(max_length=6000)] = ''
    conditioning: MusicConditioning
    instrumental: bool | None = None
    fallback_duration: Annotated[float, Field(ge=MIN_GENERATION_DURATION, le=240)] | None = None
    device: Literal['auto', 'cpu', 'cuda', 'vulkan'] | None = None
    settings: Annotated[dict, Field(max_length=48)] | None = None


LyricGranularity = Literal['line_level', 'word_level']


class MusicTransformRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    kind: Literal['mashup', 'cover', 'repaint', 'vocal2bgm']
    sources: Annotated[list[MusicTransformSource], Field(min_length=1, max_length=6)]
    settings: Annotated[dict, Field(max_length=48)]
    version_name: Annotated[str, Field(max_length=80)] = ''
    rights_confirmed: bool | None = None
    conditioning: MusicConditioning | None = None
    lrc_granularity: LyricGranularity | None = None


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


class QuickVideoReactive(BaseModel):
    model_config = ConfigDict(extra='forbid')
    audio_motion_strength: Annotated[int, Field(ge=10, le=100)] = 45
    visualizer: Literal['none', 'waveform', 'bars', 'circle'] = 'none'
    visualizer_palette: VideoPalette = 'ice'
    visualizer_position: Literal['lower', 'middle', 'upper'] = 'lower'
    background_only: bool = False


class QuickVideoCropArea(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, allow_inf_nan=False)
    x: Annotated[float, Field(ge=0, le=1)]
    y: Annotated[float, Field(ge=0, le=1)]
    width: Annotated[float, Field(ge=.05, le=1)]
    height: Annotated[float, Field(ge=.05, le=1)]

    @model_validator(mode='after')
    def stays_inside_frame(self):
        if self.x + self.width > 1 + 1e-9 or self.y + self.height > 1 + 1e-9:
            raise ValueError('Keep the crop selection inside the video frame.')
        return self


class QuickVideoCropRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    crop: QuickVideoCropArea
    version_name: Annotated[str, Field(max_length=80)] = ''


class QuickVideoTrimRange(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, allow_inf_nan=False)
    start: Annotated[float, Field(ge=0, le=601)]
    end: Annotated[float, Field(gt=0, le=601)]

    @model_validator(mode='after')
    def ends_after_start(self):
        if self.end <= self.start:
            raise ValueError('Choose an end time after the start time.')
        return self


class QuickVideoTrimRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    trim: QuickVideoTrimRange
    version_name: Annotated[str, Field(max_length=80)] = ''


class QuickVideoEditRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    crop: QuickVideoCropArea | None = None
    trim: QuickVideoTrimRange | None = None
    version_name: Annotated[str, Field(max_length=80)] = ''

    @model_validator(mode='after')
    def specifies_an_edit(self):
        if self.crop is None and self.trim is None:
            raise ValueError('Change the frame or time range before saving an edited copy.')
        return self


class LyricRegion(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    start_time: Annotated[float, Field(ge=0, le=600)]
    end_time: Annotated[float, Field(gt=0, le=600)]


class LyricTimingRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    job_id: Identifier | None = None
    upload_id: Identifier | None = None
    name: Annotated[str, Field(max_length=80)] = 'mix.wav'
    lyrics: Annotated[str, Field(max_length=12000)] = ''
    language: VocalLanguage = 'auto'
    granularity: LyricGranularity | None = None
    previous_job: Identifier | None = None
    region: LyricRegion | None = None
    isolate: bool | None = None

    @model_validator(mode='after')
    def source_selected(self):
        if bool(self.job_id) == bool(self.upload_id):
            raise ValueError('Choose one audio result or uploaded soundtrack.')
        if self.region and not self.previous_job:
            raise ValueError('Choose a previous timing draft to update a time range.')
        return self


class ImportLrc(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    text: Annotated[str, Field(min_length=1, max_length=240000)]
    duration: Annotated[float, Field(gt=0, le=600)] | None = None


class ExportLrc(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    lines: Annotated[list[dict], Field(min_length=1, max_length=240)]
    duration: Annotated[float, Field(gt=0, le=600)]
    granularity: LyricGranularity = 'line_level'
    accept_estimates: bool = False
    unplaced_lines: Annotated[int, Field(ge=0, le=240)] = 0


class SavedLyricTiming(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    job_id: Identifier | None = None
    upload_id: Identifier | None = None
    name: Annotated[str, Field(max_length=80)] = 'mix.wav'
    lines: Annotated[list[dict], Field(max_length=240)]
    unplaced: Annotated[list[dict], Field(max_length=240)] = Field(default_factory=list)
    style: Annotated[dict, Field(max_length=6)] = Field(default_factory=dict)
    language: VocalLanguage = 'auto'
    granularity: LyricGranularity = 'line_level'
    accept_estimates: bool = False


class JobRequest(MixSettings):
    kind: Literal['music', 'vocals', 'replace', 'split']
    prompt: Annotated[str, Field(max_length=1200)] = ''
    lyrics: Annotated[str, Field(max_length=6000)] = ''
    duration: Annotated[int, Field(ge=MIN_GENERATION_DURATION, le=240)] = 30
    instrumental: bool = False
    language: VocalLanguage = 'auto'
    voice: Literal['designed', 'profile'] = 'designed'
    pre_swap_pitch: Annotated[float, Field(ge=-12, le=12)] | None = None
    profile_id: Identifier | None = None
    reference_id: Identifier | None = None
    source_id: Identifier | None = None
    source_result: AudioArtifactRequest | None = None
    youtube: YouTubeSource | None = None
    replacement_id: Identifier | None = None
    replacement_result: AudioArtifactRequest | None = None
    rights_confirmed: bool = False
    accent_conversion: Annotated[bool, Field(strict=True)] = False
    accent_excerpt: QuickVideoTrimRange | None = None
    conversion_steps: Annotated[int, Field(strict=True, ge=1, le=100)] | None = None
    conversion_guidance: Annotated[float, Field(strict=True, ge=0, le=1)] | None = None
    vocal_restoration: Literal['apollo', 'mossformer-sr', 'storm'] | None = None
    vocal_stages: VocalStages | None = None
    singer_split: SingerSplit | None = None
    prepare_only: Annotated[bool, Field(strict=True)] | None = None
    vocal_processing: VocalProcessing | None = None
    seed: Annotated[int, Field(ge=0, le=2147483647)] | None = None
    device: Annotated[str, Field(max_length=32)] | None = None
    conditioning: MusicConditioning | None = None
    lrc_granularity: LyricGranularity | None = None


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
        self.youtube_upload_lock = asyncio.Lock()
        self.caption_lock = asyncio.Lock()

    @property
    def home(self):
        return self.app.state.store.root / 'akustia'

    @property
    def restart_required(self):
        manager = self.app.state.extensions
        current = manager.site('akustia')
        if current is None:
            return False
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
            runtime = module.Runtime(self.home, ffmpeg)
            if hasattr(runtime, 'available_host_memory'):
                from .vulkan_backend import available_host_bytes

                runtime.available_host_memory = available_host_bytes
            if hasattr(runtime, 'foreground_busy'):
                def live_generating():
                    queue = getattr(self.app.state, 'live_queue', None)
                    ahead = getattr(queue, 'ahead_task', None)
                    return bool(getattr(queue, 'rendering_id', None) or (ahead is not None and not ahead.done()))

                runtime.foreground_busy = live_generating
            if getattr(runtime, 'lrc_available', False):
                runtime.lyric_recognizer = lambda language: _lyric_recognizer(self.app.state.store, language)
            if hasattr(runtime, 'youtube_loader'):
                runtime.youtube_loader = lambda data: _youtube_loader(self.app.state.store, YouTubeSource(**data), keep_metadata=True)
            return module_name, runtime, ffmpeg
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
                    except Exception as error:
                        if getattr(error, 'reason', None) == 'workspace_busy':
                            raise HTTPException(409, str(error), headers={'X-Akustia-Error': 'workspace_busy'}) from None
                        logger.exception('Akustia could not start.')
                        try:
                            restored = await asyncio.to_thread(self.app.state.extensions.restore_akustia, site)
                            if restored is None:
                                raise FileNotFoundError
                            self.module, self.runtime, self.ffmpeg = await asyncio.to_thread(self._load, restored)
                            site = restored
                        except Exception:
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
    code = getattr(error, 'code', getattr(error, 'reason', None))
    headers = {'X-Akustia-Error': code} if isinstance(code, str) and code.isascii() and code.isidentifier() else None
    if isinstance(error, FileNotFoundError):
        return HTTPException(404, 'That Akustia recording or result is no longer available.')
    if isinstance(error, ValueError):
        return HTTPException(422, str(error), headers=headers)
    if isinstance(error, RuntimeError):
        return HTTPException(409, str(error), headers=headers)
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
    store = request.app.state.store
    values, profiles, song_prompt = await asyncio.gather(
        asyncio.to_thread(runtime.catalog), asyncio.to_thread(_profiles, store),
        asyncio.to_thread(refinement_status, runtime),
    )
    return JSONResponse({
        'ffmpeg_available': bool(extension.ffmpeg),
        'restart_required': extension.restart_required,
        'min_duration': MIN_GENERATION_DURATION, 'max_duration': MAX_GENERATION_DURATION,
        'max_upload_duration': MAX_UPLOAD_DURATION, 'upload_limit': UPLOAD_LIMIT,
        'stream_audio_upload': True,
        'storage_maintenance': hasattr(runtime, 'workspace_storage'),
        'retry_storage_breakdown': hasattr(runtime, 'retry_storage'),
        'render_history_search': bool(getattr(runtime, 'render_history_search', False)),
        'vocal_languages': [language for language in get_args(VocalLanguage) if language != 'auto'],
        **values, 'profiles': profiles, 'quick_video_palette_options': _video_palettes(runtime),
        'remix_available': bool(getattr(runtime, 'remix_available', False)),
        'conditioning_available': bool(getattr(runtime, 'conditioning_available', False)),
        'lrc_available': bool(getattr(runtime, 'lrc_available', False)),
        'youtube_upload_available': bool(getattr(runtime, 'youtube_upload_available', False)),
        'quick_video_timeline': bool(getattr(runtime, 'quick_video_timeline_available', False)),
        'quick_video_crop': bool(extension.ffmpeg and getattr(runtime, 'quick_video_crop', False)),
        'quick_video_trim': bool(extension.ffmpeg and getattr(runtime, 'quick_video_trim', False)),
        'quick_video_edit': bool(extension.ffmpeg and getattr(runtime, 'quick_video_edit', False)),
        'vocal_masks': bool(extension.ffmpeg and getattr(runtime, 'vocal_masks', False)),
        'voice_audition_available': True,
        'accent_excerpt_available': bool(extension.ffmpeg and getattr(runtime, 'accent_excerpt_available', False)),
        'accent_youtube_excerpt': bool(extension.ffmpeg),
        'accent_youtube_preflight': bool(extension.ffmpeg),
        'song_prompt_refinement': song_prompt,
    }, headers={'Cache-Control': 'no-store'})


@router.post('/song-prompt/refine')
async def song_prompt_refine(payload: SongPromptRefinement, request: Request):
    _authorized(request, changing=True)
    return await refine_song_prompt(request, payload)


@router.post('/conditioning/preview')
async def conditioning_preview(payload: ConditioningPreview, request: Request):
    runtime = await _authorized(request, changing=True).ensure_runtime()
    if not getattr(runtime, 'conditioning_available', False):
        raise HTTPException(409, 'Update Akustia to preview music settings.')
    options = payload.conditioning.model_dump(exclude_none=True)
    options.pop('approved_preview', None)
    supports_receipts = getattr(runtime, 'conditioning_preview_receipts', False)
    preview_defaults = {}
    if payload.instrumental is not None:
        preview_defaults['instrumental'] = payload.instrumental
    if payload.fallback_duration is not None:
        preview_defaults['duration_seconds'] = payload.fallback_duration
    if supports_receipts and payload.device is not None:
        preview_defaults['device'] = payload.device
    kwargs = {'defaults': preview_defaults} if preview_defaults else {}
    if supports_receipts and payload.settings is not None:
        kwargs['settings'] = payload.settings
    try:
        # Validate the tracks and locks before loading the music formatter.
        rewrite = None
        if options.get('rewrite_mode') in FORMAT_MODES:
            context = await asyncio.to_thread(runtime.preview_conditioning, payload.workflow, payload.prompt,
                                              payload.lyrics, options, **kwargs)
            rewrite = await rewrite_input(request, payload.workflow, payload.prompt, payload.lyrics, options,
                                          runtime, prepared=context, settings=payload.settings, interactive=True,
                                          instrumental=payload.instrumental or (payload.settings or {}).get('instrumental') is True)
        if supports_receipts:
            kwargs['remember'] = True
        if rewrite:
            kwargs['rewrite_result'] = rewrite
        prepared = await asyncio.to_thread(runtime.preview_conditioning, payload.workflow, payload.prompt, payload.lyrics,
                                           options, **kwargs)
        return {**prepared, 'rewritten': {key: prepared[key] for key in ('caption', 'lyrics', 'tags')},
                'musical': prepared['metadata'], 'rewrite_status': prepared['rewrite_state']}
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/uploads', status_code=201)
async def upload(request: Request, filename: Annotated[str | None, Query(max_length=160)] = None):
    extension = _authorized(request, changing=True)
    runtime = await extension.new_job_runtime()
    raw = request.headers.get('content-type', '').split(';', 1)[0].strip() == 'application/octet-stream'
    size = request.headers.get('content-length', '')
    maximum = UPLOAD_LIMIT if raw else UPLOAD_LIMIT + 1024 * 1024
    if size.isdigit() and int(size) > maximum:
        raise HTTPException(413, 'Choose an audio file smaller than 200 MB.')
    packet_size = 0

    async def bounded_receive():
        nonlocal packet_size
        message = await request.receive()
        packet_size += len(message.get('body', b''))
        if packet_size > maximum:
            raise HTTPException(413, 'Choose an audio file smaller than 200 MB.')
        return message

    bounded = Request(request.scope, bounded_receive)
    try:
        size_on_disk = min(maximum, int(size)) if size.isdigit() else maximum
        free = await asyncio.to_thread(shutil.disk_usage, extension.home)
        if free.free < size_on_disk * (1 if raw else 2) + 192 * 1024**2:
            raise HTTPException(409, 'Free space on the Akustia workspace drive before importing this audio.',
                                headers={'X-Akustia-Error': 'disk_space'})
        with tempfile.TemporaryDirectory(prefix='input-', dir=extension.home) as temporary:
            staged = Path(temporary) / 'audio'
            name = filename or 'Recording.wav'
            with staged.open('wb') as target:
                if raw:
                    async for chunk in bounded.stream():
                        if chunk:
                            await owned_thread(target.write, chunk)
                else:
                    async with bounded.form(max_files=1, max_fields=1) as form:
                        audio = form.get('audio')
                        if not isinstance(audio, UploadFile):
                            raise HTTPException(422, 'Choose an audio file to upload.')
                        name = audio.filename or name
                        total = 0
                        while chunk := await audio.read(256 * 1024):
                            total += len(chunk)
                            if total > UPLOAD_LIMIT:
                                raise HTTPException(413, 'Choose an audio file smaller than 200 MB.')
                            await owned_thread(target.write, chunk)
            if not staged.stat().st_size:
                raise HTTPException(422, 'Choose an audio file to upload.')
            return await owned_thread(runtime.import_upload, staged, name.replace('\x5c', '/').rsplit('/', 1)[-1][:160])
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/uploads/youtube', status_code=201)
async def upload_youtube(payload: YouTubeSource, request: Request, queued: bool = False):
    extension = _authorized(request, changing=True)
    runtime = await extension.new_job_runtime()
    if not getattr(runtime, 'youtube_upload_available', False):
        raise HTTPException(409, 'Update Akustia to import YouTube audio here.')
    try:
        selection = _canonical_youtube_selection(payload)
    except ValueError as error:
        raise _problem(error) from None

    if queued and hasattr(runtime, 'submit_youtube_upload'):
        try:
            selection_data = selection.model_dump(exclude_none=True)
            loader = _youtube_loader(request.app.state.store, selection, keep_metadata=True)
            return JSONResponse(runtime.submit_youtube_upload(selection_data, loader), status_code=202)
        except (OSError, ValueError, RuntimeError) as error:
            raise _problem(error) from None

    stop = Event()

    def load(folder, cancel):
        loader = _youtube_loader(request.app.state.store, selection, keep_metadata=True)
        return loader(folder, lambda *_: None, cancel)

    async def watch_disconnect():
        while not stop.is_set():
            if await request.is_disconnected():
                stop.set()
                return
            await asyncio.sleep(.25)

    watcher = asyncio.create_task(watch_disconnect())
    try:
        async with extension.youtube_upload_lock:
            if stop.is_set():
                raise InterruptedError
            result = await owned_thread(runtime.import_youtube_upload, selection.model_dump(exclude_none=True), load, stop)
    except InterruptedError:
        raise HTTPException(409, 'YouTube import cancelled.') from None
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None
    finally:
        stop.set()
        watcher.cancel()
        await asyncio.gather(watcher, return_exceptions=True)
    return {**result, 'url': f'/api/akustia/uploads/{result["id"]}/audio'}


@router.get('/uploads/youtube/status/{job_id}')
async def youtube_upload_status(job_id: Identifier, request: Request):
    runtime = await _authorized(request).ensure_runtime()
    if not hasattr(runtime, 'youtube_upload_status'):
        raise HTTPException(404, 'Update Akustia to see the YouTube import status.')
    try:
        return await asyncio.to_thread(runtime.youtube_upload_status, safe_id(job_id))
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/uploads/youtube/accent-excerpt')
async def inspect_accent_excerpt(payload: YouTubeSource, request: Request):
    extension = _authorized(request, changing=True)
    runtime = await extension.new_job_runtime()
    if not extension.ffmpeg:
        raise HTTPException(409, 'FFmpeg is unavailable. Install the Mymio audio tools and reopen Akustia.')
    from .voice_import_runtime import downloader_python
    from .voice_import_source import ImportCancelled, MediaToolError, inspect_youtube

    stop = Event()

    async def watch_disconnect():
        while not stop.is_set():
            if await request.is_disconnected():
                stop.set()
                return
            await asyncio.sleep(.25)

    watcher = asyncio.create_task(watch_disconnect())
    try:
        selection = _accent_youtube_selection(payload, runtime)
        python = downloader_python(request.app.state.store)
        if not Path(python).is_file():
            raise ValueError('Install the YouTube import tools in My Voices, then try again.')
        async with extension.youtube_upload_lock:
            if stop.is_set():
                raise ImportCancelled()
            source = await owned_thread(inspect_youtube, python, selection.url, cancel=stop)
        start, end = _youtube_excerpt_bounds(source, selection)
        return JSONResponse({'start': start, 'end': end, 'title': source['title'],
                             'video_duration': source['duration'], 'duration': end - start},
                            headers={'Cache-Control': 'no-store'})
    except ImportCancelled:
        raise HTTPException(409, 'YouTube check cancelled.') from None
    except TimeoutError:
        raise HTTPException(408, 'YouTube took too long. Try a shorter range or upload a local file.') from None
    except MediaToolError as error:
        failure = ValueError(str(error))
        failure.code = error.reason_code
        raise _problem(failure) from None
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None
    finally:
        stop.set()
        watcher.cancel()
        await asyncio.gather(watcher, return_exceptions=True)


@router.get('/uploads/{identifier}/audio')
async def preview_upload(identifier: Identifier, request: Request):
    runtime = await _authorized(request).ensure_runtime()
    if not getattr(runtime, 'youtube_upload_available', False):
        raise HTTPException(404, 'This audio preview requires the current Akustia package.')
    try:
        path = await asyncio.to_thread(runtime.uploaded_audio, safe_id(identifier))
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None
    return FileResponse(path, media_type='audio/wav',
                        headers={'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'})


@router.get('/storage')
async def workspace_storage(request: Request):
    runtime = await _authorized(request).ensure_runtime()
    if not hasattr(runtime, 'workspace_storage'):
        raise HTTPException(404, 'Update Akustia to review its local storage.')
    try:
        return await asyncio.to_thread(runtime.workspace_storage)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/storage/cleanup')
async def cleanup_workspace(payload: StorageCleanup, request: Request):
    runtime = await _authorized(request, changing=True).ensure_runtime()
    if not hasattr(runtime, 'workspace_storage'):
        raise HTTPException(404, 'Update Akustia to clean unused audio imports.')
    try:
        return await owned_thread(runtime.workspace_storage, cleanup=payload.confirm)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.get('/jobs/{job_id}/retry-storage')
async def retry_storage(job_id: Identifier, request: Request):
    runtime = await _authorized(request).ensure_runtime()
    if not hasattr(runtime, 'retry_storage'):
        raise HTTPException(404, 'Update Akustia to review private retry files.')
    try:
        return await asyncio.to_thread(runtime.retry_storage, safe_id(job_id))
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/jobs/{job_id}/forget-inputs')
async def forget_retry_inputs(job_id: Identifier, payload: RetryStorageCleanup, request: Request):
    runtime = await _authorized(request, changing=True).ensure_runtime()
    if not hasattr(runtime, 'forget_retry_inputs'):
        raise HTTPException(404, 'Update Akustia to remove private retry copies.')
    try:
        if hasattr(runtime, 'retry_storage'):
            return runtime.forget_retry_inputs(safe_id(job_id), category=payload.category)
        if payload.category == 'checkpoints':
            raise HTTPException(404, 'Update Akustia to clear saved checkpoints.')
        return runtime.forget_retry_inputs(safe_id(job_id))
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.get('/jobs')
async def jobs(request: Request, before: Identifier | None = None, q: Annotated[str, Query(max_length=160)] = ''):
    runtime = await _authorized(request).ensure_runtime()
    try:
        if q.strip():
            if not getattr(runtime, 'render_history_search', False):
                raise HTTPException(409, 'Update Akustia to search the full render history.')
            payload = await asyncio.to_thread(runtime.job_page, safe_id(before) if before else None, query=q.strip())
        elif hasattr(runtime, 'job_page'):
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
                        before: Identifier | None = None, purpose: Literal['video', 'audio', 'mix', 'vocal'] = 'video'):
    runtime = await _authorized(request).ensure_runtime()
    if not hasattr(runtime, 'video_sources'):
        raise HTTPException(404, 'Update Akustia to browse finished mixes.')
    try:
        options = {'purpose': purpose} if getattr(runtime, 'linked_audio_results', False) else {}
        payload = await asyncio.to_thread(runtime.video_sources, q, safe_id(before) if before else None, **options)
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
    options = payload.model_dump(include={'granularity', 'previous_job', 'region', 'upload_id', 'isolate'}, exclude_none=True)
    if options and not getattr(runtime, 'lrc_available', False):
        raise HTTPException(409, 'Update Akustia for LRC and partial lyric timing.')
    try:
        transcribe, model = await asyncio.to_thread(_lyric_recognizer, request.app.state.store, payload.language)
        return await runtime.submit_lyric_timing(payload.job_id, payload.name, payload.lyrics,
                                                 payload.language, transcribe, model, **options)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/lyric-timing/import')
async def import_lyric_timing(payload: ImportLrc, request: Request):
    runtime = await _authorized(request, changing=True).ensure_runtime()
    if not getattr(runtime, 'lrc_available', False):
        raise HTTPException(409, 'Update Akustia to import LRC files.')
    try:
        return await asyncio.to_thread(runtime.import_lrc, payload.text, payload.duration)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/lyric-timing/export')
async def export_lyric_timing(payload: ExportLrc, request: Request):
    runtime = await _authorized(request, changing=True).ensure_runtime()
    if not getattr(runtime, 'lrc_available', False):
        raise HTTPException(409, 'Update Akustia to export LRC files.')
    try:
        options = payload.model_dump(include={'accept_estimates', 'unplaced_lines'}, exclude_defaults=True)
        if options and not getattr(runtime, 'lyric_review_available', False):
            if payload.unplaced_lines:
                raise ValueError('Set a time for each unplaced lyric or remove it from the timeline.')
            options = {}
        return await asyncio.to_thread(runtime.export_lrc, payload.lines, payload.duration, payload.granularity,
                                       **options)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.get('/lyric-timing/saved')
async def saved_lyric_timing(request: Request, job_id: Identifier | None = None, upload_id: Identifier | None = None,
                             name: Annotated[str, Query(max_length=80)] = 'mix.wav'):
    runtime = await _authorized(request).ensure_runtime()
    if not hasattr(runtime, 'saved_lyric_timing'):
        raise HTTPException(409, 'Update Akustia to reuse saved lyric drafts.')
    try:
        draft = await asyncio.to_thread(runtime.saved_lyric_timing, job_id, name, upload_id)
        return JSONResponse(draft, headers={'Cache-Control': 'no-store'})
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/lyric-timing/saved', status_code=201)
async def save_lyric_timing(payload: SavedLyricTiming, request: Request):
    runtime = await _authorized(request, changing=True).new_job_runtime()
    if not hasattr(runtime, 'save_lyric_timing'):
        raise HTTPException(409, 'Update Akustia to save edited lyric drafts.')
    try:
        if payload.unplaced and not getattr(runtime, 'lyric_review_available', False):
            raise ValueError('Update Akustia to save untimed lyric lines.')
        options = {'unplaced': payload.unplaced} if payload.unplaced else {}
        return await asyncio.to_thread(runtime.save_lyric_timing, payload.job_id, payload.name, payload.upload_id,
                                       payload.lines, payload.style, payload.granularity, payload.language,
                                       payload.accept_estimates, **options)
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


@router.get('/videos/timeline')
async def video_timeline(request: Request, duration: Annotated[float, Query(gt=0, le=600)],
                         image_count: Annotated[int, Query(ge=0, le=12)],
                         mode: Literal['cards', 'artwork'] = 'cards',
                         transition: Annotated[str, Query(max_length=24)] = 'cut'):
    runtime = await _authorized(request).ensure_runtime()
    if not getattr(runtime, 'quick_video_timeline_available', False):
        raise HTTPException(404, 'Update Akustia to preview the full video timeline.')
    try:
        return runtime.video_timeline(duration, image_count, mode, transition)
    except ValueError as error:
        raise _problem(error) from None


@router.post('/videos', status_code=202)
async def create_video(request: Request):
    extension = _authorized(request, changing=True)
    runtime = await extension.new_job_runtime()
    if not hasattr(runtime, 'submit_video'):
        raise HTTPException(409, 'Update Akustia to use Quick Video.')
    size = request.headers.get('content-length', '')
    if not size.isdecimal() or int(size) > VIDEO_IMAGE_LIMIT * (VIDEO_IMAGE_COUNT + 1) + VIDEO_LYRICS_LIMIT + 65536:
        raise HTTPException(413, 'Choose up to 12 images under 2 MB each after preparation.')
    async with request.form(max_files=VIDEO_IMAGE_COUNT + 1, max_fields=20, max_part_size=VIDEO_LYRICS_LIMIT) as form:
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
        crop = form.get('crop')
        if crop is not None:
            if not getattr(runtime, 'quick_video_crop', False):
                raise HTTPException(409, 'Update Akustia to crop a video.')
            if not isinstance(crop, str) or len(crop) > 512:
                raise HTTPException(422, 'Choose a valid crop inside the video frame.')
            try:
                options['crop'] = QuickVideoCropArea.model_validate_json(crop).model_dump()
            except ValidationError:
                raise HTTPException(422, 'Keep the crop inside the video frame and at least 5% wide and tall.') from None
        trim = form.get('trim')
        if trim is not None:
            if not getattr(runtime, 'quick_video_trim', False):
                raise HTTPException(409, 'Update Akustia to trim a video.')
            if len(form.getlist('trim')) != 1 or not isinstance(trim, str) or len(trim) > 128:
                raise HTTPException(422, 'Choose valid start and end times for your video.')
            try:
                options['trim'] = QuickVideoTrimRange.model_validate_json(trim).model_dump()
            except ValidationError:
                raise HTTPException(422, 'Choose an end time after the start time.') from None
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
            version_name = form.get('version_name')
            if version_name is not None:
                if not isinstance(version_name, str) or len(version_name) > 80:
                    raise HTTPException(422, 'Use a version name of up to 80 characters.')
                if version_name.strip() and (getattr(runtime, 'quick_video_motion', False)
                                             or getattr(runtime, 'quick_video_trim', False)):
                    metadata['version_name'] = version_name.strip()
            return await runtime.submit_video(images, form.get('mode', 'cards'),
                                              form.get('position', 'bottom-left'), form.get('transition', 'cut'),
                                              *fields, **metadata, **options)
        except (OSError, ValueError, RuntimeError) as error:
            raise _problem(error) from None


@router.post('/jobs/{job_id}/crop-video', status_code=202)
async def crop_video(job_id: Identifier, payload: QuickVideoCropRequest, request: Request):
    runtime = await _authorized(request, changing=True).new_job_runtime()
    if not getattr(runtime, 'quick_video_crop', False):
        raise HTTPException(409, 'Update Akustia to crop a finished video.')
    try:
        return await runtime.submit_video_crop(safe_id(job_id), payload.crop.model_dump(),
                                               version_name=payload.version_name)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/jobs/{job_id}/trim-video', status_code=202)
async def trim_video(job_id: Identifier, payload: QuickVideoTrimRequest, request: Request):
    runtime = await _authorized(request, changing=True).new_job_runtime()
    if not getattr(runtime, 'quick_video_trim', False):
        raise HTTPException(409, 'Update Akustia to trim a finished video.')
    try:
        return await runtime.submit_video_trim(safe_id(job_id), payload.trim.model_dump(),
                                               version_name=payload.version_name)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/jobs/{job_id}/edit-video', status_code=202)
async def edit_video(job_id: Identifier, payload: QuickVideoEditRequest, request: Request):
    runtime = await _authorized(request, changing=True).new_job_runtime()
    if not getattr(runtime, 'quick_video_edit', False):
        raise HTTPException(409, 'Update Akustia to edit a finished video.')
    try:
        return await runtime.submit_video_edit(safe_id(job_id), **payload.model_dump())
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.get('/profiles/{profile_id}/samples/{reference_id}')
async def audition_reference(profile_id: Identifier, reference_id: Identifier, request: Request):
    _authorized(request)
    path, _ = await asyncio.to_thread(_select_reference, request.app.state.store, profile_id, reference_id)
    return FileResponse(path, media_type='audio/wav')


def _runtime_youtube_loader(runtime, store, selection):
    if hasattr(runtime, 'submit_youtube_upload'):
        selection = _canonical_youtube_selection(selection)
        loader = _youtube_loader(store, selection, keep_metadata=True)

        def load(_work, report, stop):
            imported = runtime.import_youtube_upload(selection.model_dump(exclude_none=True),
                lambda folder, cancel: loader(folder, report, cancel), stop)
            return runtime.uploaded_audio(imported['id']), imported['origin']

        return load
    if getattr(runtime, 'records_source_metadata', False):
        return _youtube_loader(store, selection, keep_metadata=True)
    return _youtube_loader(store, selection)


def _canonical_youtube_selection(selection):
    from .voice_import_source import youtube_start

    canonical, _ = youtube_url(selection.url)
    start = selection.start if selection.start is not None else youtube_start(selection.url)
    return selection.model_copy(update={'url': canonical, 'start': start})


def _accent_youtube_selection(payload, runtime):
    selection = _canonical_youtube_selection(payload)
    limit = getattr(runtime, 'accent_source_limit', 30)
    return selection.model_copy(update={'max_seconds': min(selection.max_seconds or limit, limit)})


def _youtube_excerpt_bounds(source, selection):
    from .voice_import_source import MAX_RANGE_SECONDS, check_range

    start = (selection.start if selection.start is not None else source['suggested_start']) or 0
    limit = selection.max_seconds or MAX_RANGE_SECONDS
    end = selection.end if selection.end is not None else min(start + limit, source['duration'])
    range_error = (f'Choose a YouTube excerpt between 0.3 and {limit:g} seconds.'
                   if selection.max_seconds else 'Choose a YouTube range between 0.3 seconds and 6 minutes.')
    if end - start > limit + 1e-8:
        raise ValueError(range_error)
    try:
        if selection.max_seconds is not None and selection.end is not None and end > source['duration'] + 1e-8:
            raise ValueError('The specified end exceeds the source duration.')
        check_range(source, start, end)
    except ValueError as error:
        if selection.max_seconds:
            raise ValueError(f'Choose an excerpt within the {source["duration"]:g}-second YouTube video.') from error
        raise ValueError('Choose a YouTube excerpt within the video, up to 6 minutes long.') from error
    return start, end


def _youtube_loader(store, selection, *, keep_metadata=False):
    from .voice_import_runtime import downloader_python
    from .voice_import_source import (
        ImportCancelled, MediaToolError, MAX_RANGE_SECONDS, acquire_master, inspect_youtube,
    )

    try:
        youtube_url(selection.url)
    except ValueError as error:
        raise ValueError('Paste a valid YouTube video link.') from error
    limit = selection.max_seconds or MAX_RANGE_SECONDS
    if selection.start is not None and selection.end is not None:
        if not 0.3 - 1e-8 <= selection.end - selection.start <= limit + 1e-8:
            if selection.max_seconds:
                raise ValueError(f'Choose a YouTube excerpt between 0.3 and {limit:g} seconds.')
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
            start, end = _youtube_excerpt_bounds(source, selection)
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
            failure = ValueError(str(error))
            failure.code = error.reason_code
            raise failure from error
        except (OSError, RuntimeError) as error:
            raise ValueError('YouTube audio could not be downloaded. Try another range or upload a local file.') from error

    return load


@router.post('/pitch-shifts', status_code=202)
async def shift_pitch(payload: PitchRender, request: Request):
    extension = _authorized(request, changing=True)
    if not payload.rights_confirmed:
        raise HTTPException(422, 'Confirm that you have permission to use the selected recording or voice.')
    if bool(payload.profile_id) != bool(payload.reference_id) or sum(map(bool, (
            payload.reference_upload_id, payload.profile_id, payload.reference_result))) > 1:
        raise HTTPException(422, 'Choose one pitch reference recording.')
    runtime = await extension.new_job_runtime()
    if not hasattr(runtime, 'submit_pitch'):
        raise HTTPException(422, 'Update Akustia to use vocal pitch adjustment.')
    try:
        reference = None
        details = {}
        if payload.reference_result:
            if not getattr(runtime, 'linked_audio_results', False):
                raise HTTPException(422, 'Update Akustia to match against a finished vocal.')
            details['reference_result'] = payload.reference_result.model_dump()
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
    conversion = payload.model_dump(include={'conversion_steps', 'conversion_guidance'}, exclude_none=True)
    if conversion and not getattr(runtime, 'singer_conversion_settings', False):
        raise HTTPException(422, 'Update Akustia to adjust individual singer conversion settings.')
    mix_options = _supported_mastering(runtime, payload.mix_options())
    if mix_options and not getattr(runtime, 'mix_remix_available', False):
        raise HTTPException(422, 'Update Akustia to use these mix settings.')
    try:
        takes = {}
        details = {}
        for assignment in payload.assignments:
            if assignment.profile_id is None:
                if not getattr(runtime, 'vocal_masks', False):
                    raise HTTPException(422, 'Update Akustia to change pitch without replacing a voice.')
                takes[assignment.singer] = None
                continue
            take, _, voice = await asyncio.to_thread(
                _assignment_reference, request.app.state.store, assignment.profile_id, assignment.reference_id)
            takes[assignment.singer] = take
            details[assignment.singer] = voice
        pitches = {item.singer: item.pitch.model_dump() for item in payload.assignments if item.pitch}
        pitch_sources = {item.singer: item.pitch_job_id for item in payload.assignments if item.pitch_job_id}
        if getattr(runtime, 'records_assignments', False):
            base = {'base_version_id': payload.base_version_id} if payload.base_version_id else {}
            if conversion:
                base['conversion'] = conversion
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


@router.post('/jobs/{job_id}/vocal-masks', status_code=202)
async def apply_vocal_masks(job_id: Identifier, payload: VocalMasks, request: Request):
    runtime = await _authorized(request, changing=True).new_job_runtime()
    if not getattr(runtime, 'vocal_masks', False):
        raise HTTPException(422, 'Update Akustia to edit vocal masks.')
    try:
        return await runtime.submit_vocal_masks(safe_id(job_id), [
            mask.model_dump(exclude_none=True) for mask in payload.masks
        ], version_name=payload.version_name)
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


@router.post('/jobs/remix', status_code=202)
async def queue_music_transform(payload: MusicTransformRequest, request: Request):
    runtime = await _authorized(request, changing=True).new_job_runtime()
    if not getattr(runtime, 'remix_available', False):
        raise HTTPException(409, 'Update Akustia to open the Remix tools.')
    try:
        sources = [item.model_dump(exclude_none=True) for item in payload.sources]
        options = {}
        if payload.conditioning:
            if not getattr(runtime, 'conditioning_available', False):
                raise ValueError('Update Akustia to use these conditioning controls.')
            options['conditioning'] = payload.conditioning.model_dump(exclude_none=True)
            if options['conditioning'].get('references'):
                raise ValueError('Choose Remix references in the source list.')
            controls = options['conditioning']
            context = None
            if getattr(runtime, 'conditioning_preview_receipts', False):
                if not controls.get('approved_preview') and controls.get('rewrite_mode') in FORMAT_MODES:
                    context = await asyncio.to_thread(
                        runtime.preview_conditioning, payload.kind, payload.settings.get('prompt', ''),
                        payload.settings.get('lyrics', ''), {**controls, 'references': sources},
                        settings=payload.settings, check_setup=True,
                    )
            elif controls.get('approved_preview'):
                raise ValueError('Update Akustia before using an approved preview.')
            options['rewrite_result'] = await rewrite_input(
                request, payload.kind, payload.settings.get('prompt', ''), payload.settings.get('lyrics', ''),
                options['conditioning'], runtime, prepared=context, settings=payload.settings,
                instrumental=payload.settings.get('instrumental') is True,
            )
        if payload.lrc_granularity:
            if not getattr(runtime, 'lrc_available', False):
                raise ValueError('Update Akustia to export synchronized lyrics.')
            options['lrc_granularity'] = payload.lrc_granularity
        return await runtime.submit_transform(payload.kind, sources,
                                              _supported_mastering(runtime, payload.settings),
                                              version_name=payload.version_name, **options)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/jobs', status_code=202)
async def submit(payload: JobRequest, request: Request):
    runtime = await _authorized(request, changing=True).new_job_runtime()
    has_source = bool(payload.source_id or payload.source_result)
    has_replacement = bool(payload.replacement_id or payload.replacement_result)
    if (payload.source_result or payload.replacement_result) and not getattr(runtime, 'linked_audio_results', False):
        raise HTTPException(409, 'Update Akustia to use audio from a previous render.')
    if sum(bool(item) for item in (payload.source_id, payload.source_result, payload.youtube)) > 1:
        raise HTTPException(422, 'Choose one original audio source.')
    if payload.replacement_id and payload.replacement_result:
        raise HTTPException(422, 'Choose one replacement vocal.')
    if payload.source_result and payload.kind == 'music':
        raise HTTPException(422, 'Add a finished track as a style reference when creating music.')
    if payload.replacement_result and (payload.kind != 'replace' or payload.voice == 'profile'):
        raise HTTPException(422, 'Choose an isolated replacement vocal or a voice from My Voices.')
    accent = payload.accent_conversion
    if payload.accent_excerpt and (not accent or not has_source):
        raise HTTPException(422, 'Choose Polish accent and a local track to use an excerpt.')
    if payload.accent_excerpt and not getattr(runtime, 'accent_excerpt_available', False):
        raise HTTPException(409, 'Update Akustia to choose a Polish accent excerpt.')
    if payload.pre_swap_pitch:
        if not getattr(runtime, 'pre_swap_pitch_available', False):
            raise HTTPException(422, 'Update Akustia to adjust pitch before voice replacement.')
        if accent or payload.kind not in ('replace', 'vocals') or payload.voice != 'profile' or has_replacement:
            raise HTTPException(422, 'Choose a saved voice for standard vocal replacement to adjust pitch before conversion.')
    if accent and (payload.kind != 'replace' or payload.voice != 'profile'
                   or payload.language != 'pl' or has_replacement):
        raise HTTPException(422, 'Choose Replace vocals, a Polish My Voices recording, and Polish accent conversion.')
    reference = None
    reference_language = None
    metadata = {}
    if payload.voice == 'profile' and payload.kind in ('vocals', 'replace') and not has_replacement:
        reference, reference_language, voice = await asyncio.to_thread(
            _assignment_reference, request.app.state.store, payload.profile_id, payload.reference_id,
        )
        if getattr(runtime, 'records_assignments', False):
            metadata['voice_details'] = voice
    try:
        spec = payload.model_dump(exclude_none=True)
        if payload.prepare_only and (payload.kind != 'split' or not getattr(runtime, 'vocal_masks', False)):
            raise HTTPException(422, 'Choose Prepare track with an updated Akustia installation.')
        if 'mastering' not in payload.model_fields_set:
            spec.pop('mastering', None)
        spec = _supported_mastering(runtime, spec)
        if payload.conditioning:
            if not getattr(runtime, 'conditioning_available', False) or payload.kind not in ('music', 'vocals'):
                raise ValueError('The conditioning controls are available when creating music or vocals.')
            if has_source and payload.conditioning.references:
                raise ValueError('Choose the isolated vocal guide or the music references.')
            controls = spec['conditioning']
            context = None
            if getattr(runtime, 'conditioning_preview_receipts', False):
                if not controls.get('approved_preview') and controls.get('rewrite_mode') in FORMAT_MODES:
                    context = await asyncio.to_thread(
                        runtime.preview_conditioning, payload.kind, payload.prompt, payload.lyrics, controls,
                        defaults={'duration_seconds': payload.duration, 'instrumental': payload.instrumental,
                                  'language': payload.language, 'device': payload.device},
                    )
            elif controls.get('approved_preview'):
                raise ValueError('Update Akustia before using an approved preview.')
            metadata['rewrite_result'] = await rewrite_input(
                request, payload.kind, payload.prompt, payload.lyrics, controls, runtime, prepared=context,
                instrumental=payload.instrumental,
            )
        if payload.lrc_granularity and (not getattr(runtime, 'lrc_available', False)
                                       or payload.kind not in ('music', 'vocals') or payload.instrumental):
            raise ValueError('Choose a sung track to export synchronized lyrics.')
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
            if has_source or payload.kind not in ('replace', 'split'):
                raise ValueError('Choose one source for the vocal workflow.')
            if not payload.rights_confirmed:
                raise ValueError('Confirm that you have permission to use the selected recording or voice.')
            if not hasattr(runtime, 'submit_singer_replacement'):
                raise ValueError('Update Akustia to use YouTube audio.')
            selection = _accent_youtube_selection(payload.youtube, runtime) if accent else _canonical_youtube_selection(payload.youtube)
            loader = _runtime_youtube_loader(runtime, request.app.state.store, selection)
            spec.pop('youtube', None)
            if getattr(runtime, 'records_assignments', False):
                metadata['youtube_details'] = selection.model_dump(exclude_none=True)
            return await runtime.submit(spec, reference, reference_language=reference_language,
                                        source_loader=loader, **metadata)
        if accent:
            return await runtime.submit(spec, reference, reference_language=reference_language, **metadata)
        spec.pop('accent_conversion', None)
        if (payload.language == 'auto' or payload.kind == 'replace' or has_source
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
        return await runtime.submit_remix(safe_id(job_id), _supported_mastering(runtime, payload.mix_options()),
                                          payload.stem, payload.version_name)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


class MixPolishRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    preset: Literal['balanced', 'clarity', 'warmth']
    stem: Literal['mix.wav', 'backing.wav', 'unmastered-mix.wav', 'unmastered-backing.wav'] | None = None


@router.post('/jobs/{job_id}/polish', status_code=202)
async def polish(job_id: Identifier, payload: MixPolishRequest, request: Request):
    runtime = await _authorized(request, changing=True).new_job_runtime()
    if not hasattr(runtime, 'submit_mastering'):
        raise HTTPException(409, 'Update Akustia to retry mix polish on its own.')
    try:
        options = {'stem': payload.stem} if payload.stem else {}
        return await runtime.submit_mastering(safe_id(job_id), payload.preset, **options)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.post('/jobs/{job_id}/pre-swap-pitch', status_code=202)
async def pre_swap_pitch(job_id: Identifier, payload: PreSwapPitchRequest, request: Request):
    runtime = await _authorized(request, changing=True).new_job_runtime()
    if not getattr(runtime, 'pre_swap_pitch_available', False):
        raise HTTPException(422, 'Update Akustia to adjust pitch before voice replacement.')
    try:
        return await runtime.submit_pre_swap_pitch(
            safe_id(job_id), payload.pre_swap_pitch, _supported_mastering(runtime, payload.mix_options()),
            payload.version_name)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None


@router.get('/jobs/{job_id}/waveform/{name}')
async def waveform(job_id: Identifier, name: str, request: Request, preview: Literal['dry'] | None = None):
    runtime = await _authorized(request).ensure_runtime()
    if not hasattr(runtime, 'waveform'):
        raise HTTPException(404, 'Waveform previews require the current Akustia package.')
    try:
        options = {'dry': True} if preview == 'dry' and getattr(runtime, 'dry_waveform_available', False) else {}
        data = await asyncio.to_thread(runtime.waveform, safe_id(job_id), name, **options)
    except (OSError, ValueError, RuntimeError) as error:
        raise _problem(error) from None
    cache = 'private, no-store' if preview else 'private, max-age=3600'
    return JSONResponse(data, headers={'Cache-Control': cache})


@router.get('/jobs/{job_id}/assets/{name}')
async def asset(job_id: Identifier, name: str, request: Request, download: bool = False,
                preview: Literal['dry'] | None = None, pcm: Literal['16'] | None = None):
    runtime = await _authorized(request).ensure_runtime()
    scratch = None
    try:
        kwargs = {'dry': True} if preview == 'dry' and hasattr(runtime, 'submit_mastering') else {}
        path = await asyncio.to_thread(runtime.asset, safe_id(job_id), name, **kwargs)
        if not path.is_file():
            raise FileNotFoundError
        if pcm == '16':
            if not hasattr(runtime, 'export_pcm16'):
                raise ValueError('Update Akustia to export a compatible 16-bit WAV.')
            scratch = tempfile.TemporaryDirectory(prefix='pcm16-download-', dir=runtime.work)
            converted = Path(scratch.name) / (path.stem + '-16-bit.wav')
            await owned_thread(runtime.export_pcm16, path, converted, Event())
            path = converted
    except (OSError, ValueError, RuntimeError) as error:
        if scratch is not None:
            scratch.cleanup()
        raise _problem(error) from None
    except BaseException:
        if scratch is not None:
            scratch.cleanup()
        raise
    return FileResponse(
        path, filename=path.name if download or pcm else None,
        media_type='text/plain; charset=utf-8' if path.suffix == '.lrc' else None,
        headers={'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'},
        background=BackgroundTask(scratch.cleanup) if scratch is not None else None,
    )

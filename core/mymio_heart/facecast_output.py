"""Publish the selected Facecast avatar to local OBS Browser Sources."""

import asyncio
import base64
import binascii
import re
import struct
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, field_validator
from starlette.requests import ClientDisconnect

from .avatar_interactions import FacecastInteractionPreferences
from .facecast_v2_effect_assets import StyleId
from .launchpad_network import desktop
from .request_receipts import owned_thread
from .storage import new_id
from .voice_import_files import atomic_json

router = APIRouter(prefix='/api/facecast', tags=['Facecast output'])
MAX_REQUEST_BYTES = 16 * 1024 ** 2
MAX_PNG_BYTES = 5 * 1024 ** 2
PNG_DATA = 'data:image/png;base64,'
PNG_HEADER = b'\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR'
PNG_END = b'\x00\x00\x00\x00IEND\xaeB`\x82'
NO_STORE = {'Cache-Control': 'no-store'}
TOO_LARGE = 'The avatar is too large to publish. Try smaller PNG layers.'
FACECAST_V2_BUNDLED_RIGS = frozenset({
    'MANGA_INK', 'MANHWA_WEBTOON', 'CARTOON_EMOTE', 'SEMI_REALISTIC', 'STYLIZED_3D', 'CHIBI_PIXEL',
    'HANA', 'REN', 'AMINA', 'TARIQ', 'REINA', 'JULIAN',
    'KOHARU', 'DAICHI', 'MIKA', 'KENZO',
    'ASHA', 'KWAME', 'LUCIA', 'EMIL',
    'YEJIN', 'RAFAEL', 'NADIA', 'MATEO',
    'MINNA', 'IDRIS', 'AMARA', 'NICO',
    'IMANI', 'EWAN', 'LEILA', 'TOMAS',
    'AYANA', 'SOREN', 'PALOMA', 'DEVON',
    'SALMA', 'JALEN', 'MEI', 'LUKA',
    'AIKO', 'KOFI', 'LINA', 'BRUNO',
    'MOCHI', 'KOMUGI', 'YUZU', 'MAME', 'BORI', 'DALKOM', 'NORI', 'YUNA',
    'KANOKO', 'AOBA', 'HANEUL', 'MINJAE', 'BASIL', 'ODI',
})
COMPACT_BUNDLED_AVATAR = re.compile(r'bundled-([A-Z][A-Z0-9_]*)(?:--eye-(-?[0-9]{1,2})-(-?[0-9]{1,2}))?')

AvatarKey = Annotated[str, Field(pattern=r'^[A-Za-z][A-Za-z0-9_-]{0,79}$')]
Color = Annotated[str, Field(pattern=r'^#[0-9a-fA-F]{6}$')]
Pivot = Annotated[int, Field(ge=0, le=100)]
StudioArtChoice = Annotated[str, Field(max_length=48, pattern=r'^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$')]
LayerName = Literal['base', 'head', 'eyesOpen', 'eyesClosed', 'mouthOpen', 'mouthClosed', 'mouthSmile', 'mouthRound', 'mouthTongue']
V2LayerName = Literal[LayerName, 'handLeft', 'handRight', 'pet', 'brows']
StudioColor = Literal['primary', 'secondary', 'accent', 'hair', 'eyes', 'detail']
StudioPart = Literal[
    'body', 'head', 'face', 'brow', 'browY', 'eye', 'eyeY', 'nose', 'noseY', 'lip', 'mouthY',
    'cheek', 'cheekShape', 'hair', 'beard', 'ear', 'earY', 'feature', 'feature2', 'neckWidth',
    'neckLength', 'clothes', 'classArmor', 'weapon', 'weaponSide', 'muzzle', 'coat', 'markings',
    'tail', 'wings', 'paws', 'pet', 'petSide',
]
STUDIO_PART_SLIDERS = frozenset({'browY', 'eyeY', 'noseY', 'mouthY', 'earY', 'neckWidth', 'neckLength'})
STUDIO_BODY_BUILDS = frozenset({'male', 'female', 'androgynous', 'broad', 'petite', 'spectral'})


class AvatarDesign(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    name: str = Field(min_length=1, max_length=40)
    base: AvatarKey
    colors: dict[AvatarKey, Color] = Field(max_length=12)
    features: dict[AvatarKey, AvatarKey] = Field(max_length=12)
    parts: dict[AvatarKey, AvatarKey | Annotated[int, Field(ge=-100, le=100)]] | None = Field(default=None, max_length=64)


class SnowSettings(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    density: Literal['flurries', 'snowfall', 'blizzard']
    wind: Literal['calm', 'breeze', 'gusts']


class OutputSnapshot(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    v: int = Field(ge=1, le=1)
    avatar: AvatarKey | AvatarDesign
    background: Literal['transparent', 'green', 'solid']
    color: Color
    size: int = Field(ge=45, le=135)
    mirror: bool
    headX: Pivot | None = None
    headY: Pivot | None = None
    layers: dict[LayerName, str] | None = Field(default=None, max_length=9)
    interaction: FacecastInteractionPreferences | None = None
    snow: SnowSettings | None = None


class OutputRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    output: OutputSnapshot


class BundledEyeFit(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    spread: int = Field(ge=-10, le=10)
    height: int = Field(ge=-3, le=3)


class BundledCharacterLook(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    eyeSize: int = Field(ge=85, le=115)
    mouthSize: int = Field(ge=80, le=120)
    handSize: int | None = Field(default=None, ge=65, le=135)
    glasses: Literal['none', 'round', 'square', 'shades']
    cheeks: Literal['none', 'blush', 'freckles']


class StudioArt(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    finish: StudioArtChoice | None = None
    detail: StudioArtChoice | None = None
    lighting: Literal['default', 'side-light', 'back-light', 'flat-light'] | None = None
    pattern: StudioArtChoice | None = None
    outline: Pivot | None = None
    intensity: Pivot | None = None


class StudioDesign(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    style: StyleId
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=40)]
    parts: dict[StudioPart, AvatarKey | Annotated[int, Field(ge=-100, le=100)]]
    colors: dict[StudioColor, Color]
    art: StudioArt | None = None

    @field_validator('parts')
    @classmethod
    def _validate_parts(cls, parts):
        if parts.get('body') not in STUDIO_BODY_BUILDS:
            raise ValueError('Choose a supported studio avatar body.')
        if any((key in STUDIO_PART_SLIDERS) != isinstance(value, int) for key, value in parts.items()):
            raise ValueError('Use numeric values only for appearance sliders.')
        return parts


class FacecastV2AvatarColour(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    filter: Literal['original', 'warm', 'cool', 'monochrome', 'soft-pastel', 'vivid', 'sepia', 'noir']
    brightness: int = Field(ge=-100, le=100)
    hue: int = Field(ge=-180, le=180)
    contrast: int = Field(ge=-100, le=100)
    gamma: int = Field(ge=25, le=250)
    shadows: int = Field(ge=-100, le=100)
    saturation: int = Field(ge=-100, le=100)


CompanionAnimal = Literal['possum', 'rat', 'cat', 'dog', 'shelf-elf', 'reindeer', 'snowman', 'coal-sprite']
CompanionSpecies = Literal[CompanionAnimal, 'rabbit', 'fox', 'otter', 'panda', 'bear']
CompanionSide = Literal['left', 'right']
CompanionOffset = Annotated[float, Field(ge=-1, le=1)]


class CompanionPlacement(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    species: CompanionSpecies
    side: CompanionSide
    x: CompanionOffset
    y: CompanionOffset


class FacecastV2Companion(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    animal: Literal['avatar', 'none', CompanionAnimal]
    position: Literal['avatar', CompanionSide]
    hands: bool
    placement: CompanionPlacement | None = None


class V2OutputSnapshot(OutputSnapshot):
    layers: dict[V2LayerName, str] | None = Field(default=None, max_length=13)
    rigDesign: AvatarDesign | None = None
    eyeFit: BundledEyeFit | None = None
    characterLook: BundledCharacterLook | None = None
    studioDesign: StudioDesign | None = None
    avatarColour: FacecastV2AvatarColour | None = None
    companion: FacecastV2Companion | None = None
    fps: int | None = None

    @field_validator('fps')
    @classmethod
    def _validate_fps(cls, fps):
        if fps is not None and fps not in (30, 60):
            raise ValueError('Choose 30 or 60 FPS.')
        return fps


class V2OutputRequest(OutputRequest):
    output: V2OutputSnapshot


def _authorize(request, *, changing=False):
    if not desktop(request) or (changing and request.headers.get('x-mymio-launchpad') != '1'):
        raise HTTPException(403, 'Open Facecast through Mymio Live on this computer to publish the avatar.')


async def _request_bytes(request):
    if request.headers.get('content-type', '').split(';', 1)[0].strip().lower() != 'application/json':
        raise HTTPException(415, 'Publish an avatar from the Facecast Output tab.')
    declared_size = request.headers.get('content-length')
    if declared_size is not None:
        if not (declared_size.isascii() and declared_size.isdecimal() and len(declared_size) <= 10):
            raise HTTPException(400, 'The avatar upload size is invalid.')
        if int(declared_size) > MAX_REQUEST_BYTES:
            raise HTTPException(413, TOO_LARGE)
    raw = bytearray()
    try:
        async with asyncio.timeout(15):
            async for chunk in request.stream():
                if len(raw) + len(chunk) > MAX_REQUEST_BYTES:
                    raise HTTPException(413, TOO_LARGE)
                raw.extend(chunk)
    except ClientDisconnect:
        raise HTTPException(400, 'Facecast closed before the avatar finished publishing.') from None
    except TimeoutError:
        raise HTTPException(408, 'Facecast took too long to publish. Try again.') from None
    return raw


def _png_size(value):
    if not value.startswith(PNG_DATA):
        raise HTTPException(422, 'Only PNG images can be published as Facecast layers.')
    if len(value) - len(PNG_DATA) > (MAX_PNG_BYTES + 2) // 3 * 4:
        raise HTTPException(413, TOO_LARGE)
    try:
        raw = base64.b64decode(value[len(PNG_DATA):], validate=True)
    except (ValueError, binascii.Error):
        raise HTTPException(422, 'A Facecast PNG layer is invalid. Load it again and republish.') from None
    if len(raw) > MAX_PNG_BYTES:
        raise HTTPException(413, TOO_LARGE)
    if len(raw) < 57 or not raw.startswith(PNG_HEADER) or not raw.endswith(PNG_END):
        raise HTTPException(422, 'A Facecast PNG layer is invalid. Load it again and republish.')
    width, height = struct.unpack_from('>II', raw, 16)
    if not (1 <= width <= 1280 and 1 <= height <= 900):
        raise HTTPException(422, 'Published PNG layers must be at most 1280 × 900 pixels.')
    return width, height


def _validate_output(raw, v2=False):
    try:
        schema = V2OutputRequest if v2 else OutputRequest
        output = schema.model_validate_json(raw).output
    except ValidationError:
        raise HTTPException(422, 'Choose a valid avatar and output settings in Facecast, then publish again.') from None
    if v2 and output.characterLook is not None and output.avatar in ('studio', 'custom'):
        raise HTTPException(422, 'Select a bundled Facecast V2 character to publish its character look.')
    if output.avatar == 'studio':
        if not v2 or output.studioDesign is None:
            raise HTTPException(422, 'Choose a Facecast V2 studio avatar and publish again.')
        if any(value is not None for value in (output.layers, output.eyeFit, output.rigDesign, output.headX, output.headY)):
            raise HTTPException(422, 'Studio avatars use appearance settings instead of PNG rig settings.')
    elif v2 and output.studioDesign is not None:
        raise HTTPException(422, 'Select the studio avatar before publishing its appearance.')
    elif v2 and output.avatar != 'custom':
        avatar = output.avatar
        bundled = COMPACT_BUNDLED_AVATAR.fullmatch(avatar) if isinstance(avatar, str) else None
        if bundled is None:
            raise HTTPException(422, 'Choose an avatar in Facecast V2 or open Facecast V1 to publish that design.')
        if bundled[1] not in FACECAST_V2_BUNDLED_RIGS:
            raise HTTPException(422, 'Choose an available Facecast V2 avatar, then publish again.')
        if bundled[2] is not None and (output.eyeFit is not None or not -10 <= int(bundled[2]) <= 10 or not -3 <= int(bundled[3]) <= 3):
            raise HTTPException(422, 'Choose a valid eye position in Facecast V2 and publish again.')
    if not v2 and isinstance(output.avatar, str) and output.avatar.startswith('bundled-'):
        raise HTTPException(422, 'Open Facecast V2 to publish this avatar.')
    if output.avatar == 'custom':
        if v2 and output.eyeFit is not None:
            raise HTTPException(422, 'Choose a bundled Facecast avatar to publish its eye position.')
        if not output.layers or 'base' not in output.layers:
            raise HTTPException(422, 'Add a Base PNG before publishing this avatar.')
        base_size = _png_size(output.layers['base'])
        if any(_png_size(image) != base_size for key, image in output.layers.items() if key != 'base'):
            raise HTTPException(422, 'Facecast PNG layers must match the Base PNG dimensions.')
    elif output.layers is not None or (v2 and output.rigDesign is not None):
        raise HTTPException(422, 'PNG layers can only be published with a PNG avatar.')
    return output.model_dump(mode='json', exclude_none=True)


def _path(request):
    name = 'output-v2.json' if _is_v2(request) else 'output.json'
    return request.app.state.store.root / 'facecast' / name


def _is_v2(request):
    return request.url.path.endswith('/v2/output')


def _read(path):
    try:
        with path.open('rb') as stream:
            saved = stream.read(MAX_REQUEST_BYTES + 4096)
    except FileNotFoundError:
        return None
    if not saved or len(saved) >= MAX_REQUEST_BYTES + 4096:
        raise OSError('Saved Facecast output size is invalid.')
    return saved


@router.get('/output')
@router.get('/v2/output')
async def read_output(request: Request):
    _authorize(request)
    try:
        saved = await owned_thread(_read, _path(request))
    except OSError as error:
        raise HTTPException(503, 'Mymio could not read the published avatar. Open Facecast and publish it again.') from error
    if saved is None:
        return JSONResponse({'output': None}, headers=NO_STORE)
    return Response(saved, media_type='application/json', headers=NO_STORE)


@router.put('/output')
@router.put('/v2/output')
async def publish_output(request: Request):
    _authorize(request, changing=True)
    v2 = _is_v2(request)
    output = await owned_thread(_validate_output, await _request_bytes(request), v2)
    published = {'output': output, 'revision': new_id()}
    try:
        await owned_thread(atomic_json, _path(request), published, indent=None)
    except OSError as error:
        raise HTTPException(503, 'Mymio could not publish the avatar. Check local workspace storage and try again.') from error
    event = {'type': 'facecast_output_changed'}
    if v2:
        event['facecast_version'] = 2
    await request.app.state.events.publish(event)
    return JSONResponse(published, headers=NO_STORE)

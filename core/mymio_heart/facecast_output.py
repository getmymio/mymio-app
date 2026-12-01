"""Publish the selected Facecast avatar to local OBS Browser Sources."""

import asyncio
import base64
import binascii
import struct
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from starlette.requests import ClientDisconnect

from .avatar_interactions import FacecastInteractionPreferences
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

AvatarKey = Annotated[str, Field(pattern=r'^[A-Za-z][A-Za-z0-9_-]{0,79}$')]
Color = Annotated[str, Field(pattern=r'^#[0-9a-fA-F]{6}$')]
Pivot = Annotated[int, Field(ge=0, le=100)]
LayerName = Literal['base', 'head', 'eyesOpen', 'eyesClosed', 'mouthOpen', 'mouthClosed', 'mouthSmile', 'mouthRound', 'mouthTongue']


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


def _validate_output(raw):
    try:
        output = OutputRequest.model_validate_json(raw).output
    except ValidationError:
        raise HTTPException(422, 'Choose a valid avatar and output settings in Facecast, then publish again.') from None
    if output.avatar == 'custom':
        if not output.layers or 'base' not in output.layers:
            raise HTTPException(422, 'Add a Base PNG before publishing this avatar.')
        base_size = _png_size(output.layers['base'])
        if any(_png_size(image) != base_size for key, image in output.layers.items() if key != 'base'):
            raise HTTPException(422, 'Facecast PNG layers must match the Base PNG dimensions.')
    elif output.layers is not None:
        raise HTTPException(422, 'PNG layers can only be published with a PNG avatar.')
    return output.model_dump(mode='json', exclude_none=True)


def _path(request):
    return request.app.state.store.root / 'facecast' / 'output.json'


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
async def publish_output(request: Request):
    _authorize(request, changing=True)
    output = await owned_thread(_validate_output, await _request_bytes(request))
    published = {'output': output, 'revision': new_id()}
    try:
        await owned_thread(atomic_json, _path(request), published, indent=None)
    except OSError as error:
        raise HTTPException(503, 'Mymio could not publish the avatar. Check local workspace storage and try again.') from error
    await request.app.state.events.publish({'type': 'facecast_output_changed'})
    return JSONResponse(published, headers=NO_STORE)

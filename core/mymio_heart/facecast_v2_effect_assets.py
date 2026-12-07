"""Store explicitly generated Facecast V2 sprites for Live and OBS on this computer."""

import asyncio
import os
import re
import stat
import struct
import tempfile
import time
import zlib
from pathlib import Path
from typing import Literal, get_args

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, ValidationError

from .donation_webhook_service import read_body
from .launchpad_network import desktop
from .request_receipts import owned_thread


router = APIRouter(prefix='/api/facecast/v2', tags=['Facecast V2 effects'])
StyleId = Literal['ANIME_LIVE2D', 'MANGA_INK', 'MANHWA_WEBTOON', 'CARTOON_EMOTE',
                  'SEMI_REALISTIC', 'MASCOT_BADGE', 'STYLIZED_3D', 'CHIBI_PIXEL', 'KAWAII_JAPANESE', 'KAWAII_KOREAN']
STYLES = frozenset(get_args(StyleId))
DEFAULT_STYLE = 'ANIME_LIVE2D'
STYLE_KEY = 'facecast_v2_effect_style'
ASSET_NAME = re.compile(r'[a-z][a-z0-9_-]{0,49}')
RESERVED_NAMES = re.compile(r'con|prn|aux|nul|com[1-9]|lpt[1-9]')
MAX_ASSETS = 96
MAX_STYLE_BYTES = 128 * 1024 ** 2
MAX_PNG_BYTES = 5 * 1024 ** 2
MAX_UPLOADS = 2
PNG_SIGNATURE = b'\x89PNG\r\n\x1a\n'
NO_STORE = {'Cache-Control': 'no-store'}
PNG_READ_HEADERS = {**NO_STORE, 'X-Content-Type-Options': 'nosniff'}
PNG_FORMATS = {0: (1, (1, 2, 4, 8, 16)), 2: (3, (8, 16)), 3: (1, (1, 2, 4, 8)),
               4: (2, (8, 16)), 6: (4, (8, 16))}
ADAM7 = ((0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4),
         (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2))


class StyleSetting(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    style: StyleId


def _authorize(request: Request, *, changing=False):
    if not desktop(request) or (changing and request.headers.get('x-mymio-launchpad') != '1'):
        raise HTTPException(403, 'Open Facecast V2 in Mymio Live on this computer.')
    origins = request.headers.getlist('origin')
    if origins and (len(origins) != 1 or origins[0] not in request.app.state.allowed_origins):
        raise HTTPException(403, 'Open Facecast V2 in Mymio Live on this computer.')


def _is_link(info):
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, 'st_file_attributes', 0) &
                                              stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _folder(root: Path, style: StyleId, *, create=False) -> Path | None:
    parent = root
    for component in ('facecast', 'effect-assets-v2', style):
        path = parent / component
        try:
            info = path.lstat()
        except FileNotFoundError:
            if not create:
                return None
            path.mkdir(exist_ok=True)
            info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or _is_link(info) or path.resolve().parent != parent:
            raise HTTPException(409, 'The Facecast effects cache folder is unavailable.')
        parent = path
    return parent


def _asset_stat(path: Path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode) or _is_link(info) or info.st_nlink != 1:
        raise HTTPException(409, 'The Facecast effect asset is unavailable.')
    return info


def _assets(path: Path) -> dict:
    items = {}
    for entry in path.iterdir():
        if entry.suffix != '.png' or not ASSET_NAME.fullmatch(entry.stem):
            continue
        try:
            info = _asset_stat(entry)
        except HTTPException:
            continue
        if info is not None:
            items[entry.stem] = info
    return items


def _revision(info) -> str:
    return f'{info.st_mtime_ns:x}-{info.st_ino:x}-{info.st_size:x}'


def _manifest(root: Path, style: StyleId) -> dict:
    folder = _folder(root, style)
    items = _assets(folder) if folder is not None else {}
    names = sorted(items)
    return {'assets': names, 'revisions': {name: _revision(items[name]) for name in names}}


def _read_asset(root: Path, style: StyleId, asset: str) -> tuple[bytes, str]:
    folder = _folder(root, style)
    if folder is not None:
        path = folder / f'{asset}.png'
        info = _asset_stat(path)
        if info is not None and info.st_size <= MAX_PNG_BYTES:
            flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
            try:
                with open(path, 'rb', opener=lambda file, _: os.open(file, flags)) as stream:
                    opened = os.fstat(stream.fileno())
                    if not stat.S_ISREG(opened.st_mode) or _is_link(opened) or opened.st_nlink != 1:
                        raise HTTPException(409, 'The Facecast effect asset is unavailable.')
                    data = stream.read(MAX_PNG_BYTES + 1)
            except FileNotFoundError:
                pass
            else:
                if 57 <= len(data) <= MAX_PNG_BYTES and data.startswith(PNG_SIGNATURE):
                    return data, _revision(opened)
    raise HTTPException(404, 'This Facecast effect sprite is not cached.')


def _pixel_passes(width, height, interlace, pixel_bits):
    offsets = ADAM7 if interlace else ((0, 0, 1, 1),)
    for left, top, step_x, step_y in offsets:
        columns = (width - left + step_x - 1) // step_x
        rows = (height - top + step_y - 1) // step_y
        if columns > 0 and rows > 0:
            yield (columns * pixel_bits + 7) // 8 + 1, rows


def _validate_png(raw: bytes):
    """Verify a bounded still PNG, including chunks and the pixel stream."""
    if len(raw) < 57 or not raw.startswith(PNG_SIGNATURE) or raw[8:16] != b'\0\0\0\rIHDR':
        raise ValueError('Invalid PNG header.')
    width, height, depth, color, compression, filtering, interlace = struct.unpack_from('>IIBBBBB', raw, 16)
    if not 1 <= width <= 1024 or not 1 <= height <= 1024:
        raise HTTPException(422, 'Use a PNG up to 1024 pixels per side.')
    channels, depths = PNG_FORMATS.get(color, (0, ()))
    if depth not in depths or compression or filtering or interlace not in (0, 1):
        raise ValueError('Invalid PNG pixel format.')

    png = memoryview(raw)
    offset, chunk_count = 8, 0
    image_data = []
    palette = False
    transparent = color in (4, 6)
    while offset + 12 <= len(raw):
        size, kind = struct.unpack_from('>I4s', png, offset)
        start, end = offset + 8, offset + 8 + size
        chunk_count += 1
        if end + 4 > len(raw) or chunk_count > 4096:
            raise ValueError('Invalid PNG chunk.')
        expected = struct.unpack_from('>I', png, end)[0]
        if zlib.crc32(png[offset + 4:end]) != expected:
            raise ValueError('Invalid PNG checksum.')
        if kind == b'IEND':
            if size or end + 4 != len(raw):
                raise ValueError('Invalid PNG terminator.')
            break
        if (kind == b'IHDR' and offset != 8) or kind in (b'acTL', b'fcTL', b'fdAT'):
            raise ValueError('Invalid still PNG.')
        if kind == b'IDAT':
            image_data.append(png[start:end])
        elif kind == b'PLTE':
            if palette or not 3 <= size <= 768 or size % 3 or image_data:
                raise ValueError('Invalid PNG palette.')
            palette = True
        elif kind == b'tRNS':
            if transparent or image_data or (color == 3 and not palette):
                raise ValueError('Invalid PNG transparency.')
            transparent = color == 3 and 1 <= size <= 256 or color == 0 and size == 2 or color == 2 and size == 6
        elif kind != b'IHDR' and not kind[0] & 32:
            raise ValueError('Unrecognised critical PNG chunk.')
        offset = end + 4
    else:
        raise ValueError('Incomplete PNG.')
    if not image_data or not transparent or (color == 3 and not palette):
        raise ValueError('A transparent still PNG is required.')

    passes = tuple(_pixel_passes(width, height, interlace, channels * depth))
    expected = sum(stride * rows for stride, rows in passes)
    decoder = zlib.decompressobj()
    pixels = decoder.decompress(b''.join(image_data), expected + 1)
    if len(pixels) != expected or not decoder.eof or decoder.unused_data:
        raise ValueError('Invalid PNG pixels.')
    offset = 0
    for stride, rows in passes:
        end = offset + stride * rows
        if any(value > 4 for value in pixels[offset:end:stride]):
            raise ValueError('Invalid PNG row filter.')
        offset = end


def _write_asset(root: Path, style: StyleId, asset: str, raw: bytes) -> str:
    folder = _folder(root, style, create=True)
    if folder is None:
        raise OSError('Could not open cache folder.')
    path = folder / f'{asset}.png'
    previous = _asset_stat(path)
    items = _assets(folder)
    remaining = sum(info.st_size for name, info in items.items() if name != asset)
    if (previous is None and len(items) >= MAX_ASSETS) or remaining + len(raw) > MAX_STYLE_BYTES:
        raise HTTPException(507, 'This Facecast style cache is full. Use smaller sprites or a different style.')
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix='.sprite-', suffix='.tmp', dir=folder, delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(raw)
        for attempt in range(5):
            try:
                temporary.replace(path)
                break
            except PermissionError as error:
                if getattr(error, 'winerror', None) not in (5, 32, 33) or attempt == 4:
                    raise
                time.sleep(.015 * (2 ** attempt))
        return _revision(path.stat())
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _read_style(store):
    with store.lock:
        value = store.data.get(STYLE_KEY)
        return value if isinstance(value, str) and value in STYLES else DEFAULT_STYLE


def _save_style(store, style: StyleId) -> bool:
    with store.lock:
        previous = store.data.get(STYLE_KEY)
        if previous == style:
            return False
        store.data[STYLE_KEY] = style
        try:
            store.save()
        except OSError:
            if previous is None:
                store.data.pop(STYLE_KEY, None)
            else:
                store.data[STYLE_KEY] = previous
            raise
        return True


@router.get('/effects-style')
async def read_style(request: Request):
    _authorize(request)
    value = await owned_thread(_read_style, request.app.state.store)
    return JSONResponse({'style': value}, headers=NO_STORE)


@router.put('/effects-style')
async def save_style(request: Request):
    _authorize(request, changing=True)
    if request.headers.get('content-type', '').partition(';')[0].strip().lower() != 'application/json':
        raise HTTPException(415, 'Choose a Facecast effects style.')
    raw = await read_body(request, 1024)
    try:
        payload = StyleSetting.model_validate_json(raw)
    except ValidationError:
        raise HTTPException(422, 'Choose a valid Facecast effects style.') from None
    state = request.app.state
    lock = getattr(state, 'facecast_v2_effect_style_lock', None)
    if lock is None:
        lock = state.facecast_v2_effect_style_lock = asyncio.Lock()
    async with lock:
        try:
            changed = await owned_thread(_save_style, state.store, payload.style)
        except OSError as error:
            raise HTTPException(503, 'Mymio could not save the Facecast effects style. Check local storage and try again.') from error
        if changed:
            await state.events.publish({'type': 'facecast_effect_style_changed', 'style': payload.style})
    return JSONResponse({'style': payload.style}, headers=NO_STORE)


def _validate_asset(asset: str):
    if not ASSET_NAME.fullmatch(asset) or RESERVED_NAMES.fullmatch(asset):
        raise HTTPException(422, 'Choose a valid Facecast effect asset.')


@router.get('/effect-assets/{style}')
async def read_manifest(style: StyleId, request: Request):
    _authorize(request)
    try:
        value = await owned_thread(_manifest, request.app.state.store.root, style)
    except OSError as error:
        raise HTTPException(503, 'Mymio could not read the Facecast effects cache.') from error
    return JSONResponse(value, headers=NO_STORE)


@router.get('/effect-assets/{style}/{asset}')
async def read_asset(style: StyleId, asset: str, request: Request):
    _authorize(request)
    _validate_asset(asset)
    try:
        data, revision = await owned_thread(_read_asset, request.app.state.store.root, style, asset)
    except OSError as error:
        raise HTTPException(503, 'Mymio could not read this Facecast effect sprite.') from error
    return Response(data, media_type='image/png', headers={**PNG_READ_HEADERS, 'X-Mymio-Asset-Revision': revision})


@router.put('/effect-assets/{style}/{asset}')
async def save_asset(style: StyleId, asset: str, request: Request):
    _authorize(request, changing=True)
    _validate_asset(asset)
    if request.headers.get('content-type', '').partition(';')[0].strip().lower() != 'image/png':
        raise HTTPException(415, 'Upload a transparent PNG effect sprite.')
    state = request.app.state
    uploads = getattr(state, 'facecast_v2_effect_uploads', None)
    if uploads is None:
        uploads = state.facecast_v2_effect_uploads = asyncio.Semaphore(MAX_UPLOADS)
    if uploads.locked():
        raise HTTPException(429, 'Mymio is saving other Facecast effect sprites. Try again in a moment.')
    async with uploads:
        raw = await read_body(request, MAX_PNG_BYTES)
        try:
            await owned_thread(_validate_png, raw)
        except (ValueError, zlib.error):
            raise HTTPException(422, 'Use a valid transparent PNG effect sprite.') from None
        locks = getattr(state, 'facecast_v2_effect_asset_locks', None)
        if locks is None:
            locks = state.facecast_v2_effect_asset_locks = {name: asyncio.Lock() for name in STYLES}
        async with locks[style]:
            try:
                revision = await owned_thread(_write_asset, state.store.root, style, asset, raw)
            except OSError as error:
                raise HTTPException(503, 'Mymio could not save the Facecast effect sprite. Check local storage and try again.') from error
            await state.events.publish({'type': 'facecast_effect_assets_changed', 'style': style})
    return Response(status_code=204, headers={**NO_STORE, 'X-Mymio-Asset-Revision': revision})

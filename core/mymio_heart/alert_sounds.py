"""Small, locally stored WAV sounds for donation alerts."""
import io
import hashlib
import wave
from typing import Literal

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field

from .bounded_multipart import bounded_multipart
from .overlay_soundtrack import BACKGROUND_LIBRARY, INTRO_LIBRARY, find_sound, resolve_soundtrack, soundtrack_resources
from .schemas import OverlaySoundtrack
from .storage import safe_id

MAX_BYTES = 4 * 1024 * 1024
MAX_SECONDS = 10
MAX_BACKGROUND_BYTES = 24 * 1024 * 1024
MAX_BACKGROUND_SECONDS = 120


class SoundRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()
        async def limited(request):
            if request.method == 'POST' and not request.url.path.endswith('/preview'):
                background = request.url.path.rstrip('/').endswith('/background-sounds')
                limit = MAX_BACKGROUND_BYTES if background else MAX_BYTES
                return await bounded_multipart(request, handler, limit + 65536, f'Choose a WAV file no larger than {limit // (1024*1024)} MB.')
            return await handler(request)
        return limited


router = APIRouter(prefix='/api/live/sounds', tags=['Alert sounds'], route_class=SoundRoute)
background_router = APIRouter(prefix='/api/live/background-sounds', tags=['Overlay background sounds'], route_class=SoundRoute)


def public_sound(item):
    return {**{key: item[key] for key in ('id', 'name', 'duration', 'audio_url')}, 'volume': item.get('volume', 1.0)}


class SoundLevel(BaseModel):
    model_config = ConfigDict(extra='forbid')
    volume: float = Field(ge=0, le=1, allow_inf_nan=False, strict=True)


@router.get('')
async def list_sounds(request: Request):
    return [public_sound(item) for item in request.app.state.store.data.get('alert_sounds', [])]


class PrivateMix(BaseModel):
    model_config = ConfigDict(extra='forbid')
    soundtrack: OverlaySoundtrack | None = None
    intro_id: str | None = Field(default=None, pattern=r'^[A-Za-z0-9_-]{1,80}$')
    explicit_intro: bool = False
    kind: Literal['reply', 'donation'] = 'donation'


@router.post('/preview')
def preview_mix(payload: PrivateMix, request: Request):
    data = request.app.state.store.data
    intro, background = resolve_soundtrack(data, {'soundtrack': payload.soundtrack.model_dump() if payload.soundtrack else None},
                                           payload.kind, find_sound(data, INTRO_LIBRARY, payload.intro_id), payload.explicit_intro)
    return {'alert_sound': intro, 'background_sound': background}


@router.post('', status_code=201)
def upload_sound(request: Request, file: UploadFile = File(...)):
    return store_sound(request.app.state.store, file, INTRO_LIBRARY)


@background_router.get('')
async def list_backgrounds(request: Request):
    return request.app.state.store.data.get(BACKGROUND_LIBRARY, [])


@background_router.post('', status_code=201)
def upload_background(request: Request, file: UploadFile = File(...)):
    return store_sound(request.app.state.store, file, BACKGROUND_LIBRARY)


def store_sound(store, file, library):
    background = library == BACKGROUND_LIBRARY
    maximum = MAX_BACKGROUND_BYTES if background else MAX_BYTES
    seconds = MAX_BACKGROUND_SECONDS if background else MAX_SECONDS
    data = file.file.read(maximum + 1)
    if len(data) > maximum:
        raise HTTPException(413, f'Choose a WAV file smaller than {maximum // (1024*1024)} MB.')
    try:
        with wave.open(io.BytesIO(data), 'rb') as audio:
            rate, frames = audio.getframerate(), audio.getnframes()
            if audio.getcomptype() != 'NONE' or audio.getnchannels() not in (1, 2) or audio.getsampwidth() not in (1, 2, 3, 4) or not 8000 <= rate <= 96000:
                raise ValueError('Choose an uncompressed mono or stereo PCM WAV file.')
            duration = frames / rate
            if not 0 < duration <= seconds:
                raise ValueError(f'The {"background track" if background else "alert sound"} must be no longer than {seconds} seconds.')
            if len(audio.readframes(frames)) != frames * audio.getnchannels() * audio.getsampwidth():
                raise ValueError('The WAV file is incomplete.')
    except (wave.Error, EOFError, ZeroDivisionError, ValueError) as error:
        raise HTTPException(422, str(error) or 'Choose a valid WAV file.') from error
    name = (file.filename or 'Alert sound').replace('\\', '/').split('/')[-1].strip()[:80] or 'Alert sound'
    digest = hashlib.sha256(name.encode('utf-8') + b'\0')
    digest.update(data)
    identifier = digest.hexdigest()[:32]
    folder = store.root / library
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f'{identifier}.wav'
    endpoint = 'background-sounds' if background else 'sounds'
    item = {'id': identifier, 'name': name, 'duration': duration, 'audio_url': f'/api/live/{endpoint}/{identifier}/audio', 'volume': 1.0}
    with store.lock:
        sounds = store.data.get(library, [])
        existing = next((row for row in sounds if row['id'] == identifier), None)
        if existing is not None:
            if not path.is_file():
                path.write_bytes(data)
            return public_sound(existing)
        if len(sounds) >= 20:
            raise HTTPException(409, f'You have 20 {"background tracks" if background else "alert sounds"}. Remove one before adding another.')
        try:
            path.write_bytes(data)
            store.data[library] = [*sounds, item]
            store.save()
        except BaseException:
            store.data[library] = sounds
            path.unlink(missing_ok=True)
            raise
    return item


@router.patch('/{identifier}')
def set_level(identifier: str, payload: SoundLevel, request: Request):
    store = request.app.state.store
    safe_id(identifier)
    with store.lock:
        sounds = store.data.get('alert_sounds', [])
        sound = next((row for row in sounds if row['id'] == identifier), None)
        if sound is None:
            raise HTTPException(404, 'This intro sound is no longer in your library.')
        if sound.get('volume', 1.0) == payload.volume:
            return public_sound(sound)
        updated = {**sound, 'volume': payload.volume}
        store.data['alert_sounds'] = [updated if row['id'] == identifier else row for row in sounds]
        try:
            store.save()
        except OSError as error:
            store.data['alert_sounds'] = sounds
            raise HTTPException(503, 'The intro volume could not be saved. Check workspace storage and try again.') from error
    return public_sound(updated)


@router.get('/{identifier}/audio')
async def sound_audio(identifier: str, request: Request):
    return library_audio(request.app.state.store, INTRO_LIBRARY, identifier)


@background_router.get('/{identifier}/audio')
async def background_audio(identifier: str, request: Request):
    return library_audio(request.app.state.store, BACKGROUND_LIBRARY, identifier)


def library_audio(store, library, identifier):
    safe_id(identifier)
    if not any(item['id'] == identifier for item in store.data.get(library, [])):
        raise HTTPException(404, 'Alert sound not found.')
    path = store.root / library / f'{identifier}.wav'
    if not path.is_file():
        raise HTTPException(404, 'Alert sound file is missing.')
    return FileResponse(path, media_type='audio/wav')


@router.delete('/{identifier}')
def delete_sound(identifier: str, request: Request):
    return remove_sound(request.app.state.store, INTRO_LIBRARY, identifier)


@background_router.delete('/{identifier}')
def delete_background(identifier: str, request: Request):
    return remove_sound(request.app.state.store, BACKGROUND_LIBRARY, identifier)


def remove_sound(store, library, identifier):
    safe_id(identifier)
    with store.lock:
        sounds = store.data.get(library, [])
        if not any(item['id'] == identifier for item in sounds):
            raise HTTPException(404, 'Alert sound not found.')
        settings = store.data.get('live_settings', {})
        if library == INTRO_LIBRARY and (settings.get('alert_sound_id') == identifier or any(rule.get('sound_id') == identifier for rule in settings.get('rules', []))):
            raise HTTPException(409, 'Remove this sound from your saved alert settings before deleting it.')
        designs = [store.data.get('live_appearance') or {}, *[p['appearance'] for p in settings.get('appearances', [])]]
        if any((library, identifier) in soundtrack_resources(design) for design in designs):
            raise HTTPException(409, 'Remove this sound from the saved overlay design before deleting it.')
        field = 'background_sound' if library == BACKGROUND_LIBRARY else 'alert_sound'
        if any(((item.get(field) or {}).get('id') == identifier or
                (library == INTRO_LIBRARY and (item.get('_routed_intro') or {}).get('id') == identifier))
               and item.get('status') in ('reviewing', 'held', 'queued', 'delivering') for item in store.data.get('live_alerts', [])):
            raise HTTPException(409, 'This sound is still used by a pending alert. Wait for the alert to finish before deleting it.')
        store.data[library] = [item for item in sounds if item['id'] != identifier]
        try:
            store.save()
        except BaseException:
            store.data[library] = sounds
            raise
        (store.root / library / f'{identifier}.wav').unlink(missing_ok=True)
    return {'deleted': True}

"""Edit recording metadata without replacing audio or in-flight snapshots."""
from copy import deepcopy
import io
from pathlib import Path
import wave

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .storage import safe_id

router = APIRouter(prefix='/api/references', tags=['Voice recordings'])


class ReferenceDetails(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    name: str | None = Field(default=None, min_length=1, max_length=80)
    transcript: str | None = Field(default=None, min_length=1, max_length=5000)
    language_id: str | None = Field(default=None, max_length=30)
    listened: bool | None = None
    preserve_performance: bool = False

    @field_validator('language_id')
    @classmethod
    def supported_language(cls, value):
        from .training_checks import training_language
        return training_language(value)

    @field_validator('name', mode='before')
    @classmethod
    def readable_name(cls, value):
        if isinstance(value, str):
            value = value.strip()
            if not value or any(ord(char) < 32 for char in value):
                raise ValueError('Give the recording a name without control characters.')
        return value

    @field_validator('name', 'transcript')
    @classmethod
    def valid_text(cls, value):
        if not isinstance(value, str) or not value.strip() or '\0' in value:
            raise ValueError('Enter the exact spoken transcript and a recording name without null characters.')
        try:
            value.encode('utf-8')
        except UnicodeError as error:
            raise ValueError('The recording details contain an incomplete Unicode character.') from error
        # A transcript is the user's exact words, including their punctuation,
        # spacing and line breaks. Editing metadata never transcribes/rephrases.
        return value

    @model_validator(mode='after')
    def complete_edit(self):
        if self.model_fields_set and self.model_fields_set <= {'language_id', 'preserve_performance'}:
            return self
        if not self.name or not self.transcript:
            raise ValueError('Give the recording a name and exact spoken words when editing its details.')
        return self


def public_reference(reference):
    public = {'emotion': 'neutral', 'speech_type': 'normal', 'preserve_performance': False,
            **{key: value for key, value in reference.items()
               if key != 'path' and not key.endswith('_path')}}
    if isinstance(public.get('speaker_check'), dict):
        public['speaker_check'] = {key:value for key,value in public['speaker_check'].items() if not key.startswith('_')}
        public['speaker_check']['can_compare'] = bool((reference.get('speaker_check') or {}).get('_speaker_vector'))
    return public


@router.get('/{reference_id}/channel/{side}')
async def audition_channel(reference_id: str, side: str, request: Request):
    """Play one original microphone channel without changing the saved recording."""
    from .request_receipts import owned_thread
    row = request.app.state.store.find('references',reference_id)
    if row is None or side not in ('left','right'):
        raise HTTPException(404,'Choose the left or right channel of a saved stereo recording.')
    path = Path(row.get('original_path') or row['path'])
    if not path.is_file():
        raise HTTPException(404,'The original recording is missing.')
    def render():
        import numpy as np
        import soundfile as sf
        from .pcm import encode_pcm
        with sf.SoundFile(path) as source:
            rate = source.samplerate
            if source.channels != 2 or not .3 <= source.frames/rate <= 30:
                raise HTTPException(422,'Choose a stereo reference recording.')
            samples = source.read(dtype='float64')[:,0 if side=='left' else 1]
        peak = np.max(np.abs(samples))
        if not np.isfinite(peak):
            raise HTTPException(422,'The selected channel contains invalid audio samples.')
        if peak > 1:
            samples = samples * (.89 / peak)
        out = io.BytesIO()
        with wave.open(out,'wb') as writer:
            writer.setparams((1,2,rate,0,'NONE','not compressed'))
            writer.writeframes(encode_pcm(samples))
        return out.getvalue()
    return Response(await owned_thread(render), media_type='audio/wav')


class TakeComparison(BaseModel):
    primary_id: str = Field(pattern=r'^[a-zA-Z0-9_-]{1,80}$')
    take_ids: list[str] = Field(max_length=12)


@router.post('/compare-takes')
async def compare_recordings(payload: TakeComparison, request: Request):
    from .reference_comparison import compare_takes
    from .request_receipts import owned_thread
    store = request.app.state.store
    await owned_thread(prepare_take_comparison, store, [payload.primary_id, *payload.take_ids])
    with store.lock:
        return compare_takes(store, payload.primary_id, payload.take_ids)


@router.post('/{reference_id}/speaker-check')
async def recheck_speaker(reference_id: str, request: Request):
    from .request_receipts import owned_thread
    result = await owned_thread(check_saved_take, request.app.state.store, reference_id)
    refresh_queued_voices(request.app.state, reference_id)
    return public_reference(result)


def refresh_queued_voices(state, reference_id):
    queue = getattr(state, 'live_queue', None)
    if queue is None:
        return
    with state.store.lock:
        profiles = [profile['id'] for profile in state.store.data['profiles']
                    if profile.get('reference_id') == reference_id or
                    any(take['reference_id'] == reference_id for take in profile.get('samples', []))]
    for profile_id in profiles:
        queue.voice_changed(profile_id)


def prepare_take_comparison(store, identifiers):
    """Prepare missing acoustic evidence once when assembling a multi-take voice."""
    from .voice_import_models import model_ready
    from .voice_import_runtime import runtime_python
    ids = list(dict.fromkeys(identifiers))
    if len(ids) < 2:
        return
    with store.lock:
        missing = [key for key in ids if (row := store.find('references', key)) and
                   not (row.get('speaker_check') or {}).get('speech_activity')]
    if not missing or not all(model_ready(store.root, key) for key in ('sherpa-diarization','silero-vad')):
        return
    try:
        runtime_python(store)
    except ValueError:
        return
    for key in missing:
        check_saved_take(store, key)


def check_saved_take(store, reference_id):
    from .reference_speaker_check import check_reference_speakers
    from .reference_comparison import compare_takes
    original = store.find('references', reference_id)
    if not original:
        raise HTTPException(404, 'This recording no longer exists. Refresh My Voices.')
    path = Path(original.get('original_path') or original['path'])
    if not path.is_file():
        raise HTTPException(404, 'The source audio is missing. Record or upload a replacement.')
    evidence = check_reference_speakers(store, path, required=True)
    with store.lock:
        current = store.find('references', reference_id)
        if not current or (current.get('original_path') or current['path']) != str(path):
            raise HTTPException(409, 'The recording changed. Refresh before checking again.')
        updated = {**current, 'speaker_check': evidence}
        previous = store.data['references']
        previous_profiles = store.data['profiles']
        try:
            store.data['references'] = [updated if row['id']==reference_id else row for row in previous]
            profiles = []
            available = {r['id'] for r in store.data['references']}
            for row in previous_profiles:
                takes = [take['reference_id'] for take in row.get('samples', [])]
                if row['reference_id'] in available and (reference_id == row['reference_id'] or reference_id in takes):
                    pending = [pair['reference_id'] for pair in compare_takes(store, row['reference_id'], [key for key in takes if key in available])
                               if pair['status']=='needs_listening' and pair['binding'] not in (row.get('speaker_confirmations') or [])]
                    row = {**row, 'pending_speaker_references': pending}
                profiles.append(row)
            store.data['profiles'] = profiles
            store.save()
        except BaseException:
            store.data['references'], store.data['profiles'] = previous, previous_profiles
            raise
    return updated


@router.patch('/{reference_id}')
async def edit_reference(reference_id: str, payload: ReferenceDetails, request: Request):
    try:
        safe_id(reference_id)
    except ValueError as error:
        raise HTTPException(400, 'The recording identifier is invalid.') from error
    store = request.app.state.store
    with store.lock:
        previous = store.data['references']
        original = next((item for item in previous if item['id'] == reference_id), None)
        if original is None:
            raise HTTPException(404, 'This voice recording no longer exists. Refresh My Voices before editing it.')
        changes = payload.model_dump(exclude_unset=True, exclude={'listened'})
        updated = {**deepcopy(original), **changes}
        if updated.get('transcript') != original.get('transcript') or updated.get('language_id') != original.get('language_id'):
            updated.pop('listening_confirmed', None)
        if payload.listened is not None:
            updated['listening_confirmed'] = payload.listened
        previous_profiles = store.data['profiles']
        try:
            store.data['references'] = [updated if item['id'] == reference_id else item for item in previous]
            if 'language_id' in changes:
                store.data['profiles'] = [
                    {**profile, 'samples': [{**s, 'language_id': payload.language_id} if s['reference_id']==reference_id else s
                                            for s in profile['samples']]}
                    if any(s['reference_id']==reference_id for s in profile.get('samples', [])) else profile
                    for profile in previous_profiles]
            store.save()
        except Exception as error:
            store.data['references'] = previous
            store.data['profiles'] = previous_profiles
            raise HTTPException(503, 'The recording details could not be saved. Your previous details and audio are kept; check free space and retry.') from error
    if any(updated.get(key) != original.get(key) for key in ('transcript', 'language_id', 'preserve_performance')):
        refresh_queued_voices(request.app.state, reference_id)
    return public_reference(updated)

"""Direct approved editor dialogue and render a bounded Fish Audio take."""
from __future__ import annotations

import asyncio
import logging
from math import isfinite
from pathlib import Path
import wave

from fastapi import HTTPException

from . import fish_assets, fish_backend, revoice_media, speech_expression
from .fish_readiness import runtime_readiness
from .live_audio import discard_unpublished
from .native_controls import fish_director_scope
from .request_receipts import fingerprint, owned_thread
from .schemas import GenerationOptions, SpeechSegment, SpeechTraits, SynthesisRequest
from .voice_import_source import ImportCancelled


log = logging.getLogger(__name__)


def readiness(service):
    """Expose a local readiness check without loading speech weights."""
    engine = getattr(service.app.state, 'engine', None)
    result = runtime_readiness(service.store, engine)
    return {key: result[key] for key in ('available', 'can_start', 'readiness_state', 'message', 'memory_message')}


def validate_profile(service, profile):
    """Resolve the selected saved voice's primary recording and exact transcript."""
    if not profile or not profile.get('id') or not (identifier := profile.get('reference_id')):
        raise ValueError('Choose a saved My Voices profile for this dialogue track.')
    if identifier in (profile.get('pending_speaker_references') or []):
        raise ValueError('Review the selected profile’s primary recording in My Voices before dubbing.')
    reference = service.store.find('references', identifier)
    if reference is None:
        raise ValueError('A selected voice lost its recording. Check it in My Voices and try again.')
    source, transcript = fish_backend._reference(service.store, reference)
    return reference, source, transcript


def _check_stop(stop):
    if stop.is_set():
        raise ImportCancelled()


def _line(row, cue):
    text = cue.get('target_text')
    if not isinstance(text, str) or not text.strip() or '\x00' in text or len(text) > 5000:
        raise ValueError('Enter the accepted words for this line before directing it.')
    start, end, length = cue.get('start'), cue.get('end'), row.get('duration')
    if (any(type(value) not in (int, float) or not isfinite(value) for value in (start, end, length))
            or not 0 <= start < end <= length + .001 or end - start < .05):
        raise ValueError('Move or resize this line so it fits inside the excerpt.')
    return text, end - start


def _generation(row, profile):
    options = {**(profile.get('generation') or {}), 'language_id': row['source']['target_language'],
               'duration': None, 'instruct': None, 'experimental_preset': None}
    return GenerationOptions.model_validate(options)


def direction_context(service, row):
    """Capture the expression policy and installed model once per render."""
    language = row['source']['target_language']
    try:
        settings = speech_expression.settings(service.store)
    except ValueError:
        return {'language': language, 'settings': 'invalid', 'grouping': 'precise', 'model': None}
    try:
        model = speech_expression._model(service.store, settings, language) if settings['enabled'] else None
    except (ValueError, HTTPException):
        model = None
    return {'language': language, 'settings': speech_expression._settings_key(settings, fish_assets.CHECKPOINT_ID),
            'grouping': settings['render_grouping'],
            'model': (model['id'], speech_expression._model_identity(service.store, model)) if model else None}


def direction_signature(context, cue, profile):
    return fingerprint({'adapter': fish_backend.ADAPTER_REVISION, 'context': context, 'text': cue['target_text'],
                        'reference': profile['reference_id'], 'speed': profile.get('speed', 1.),
                        'normalize': (profile.get('generation') or {}).get('normalize_text', False)})


def _segments(text, reference_id, fragments):
    fields = SpeechSegment.model_fields
    prepared = [SpeechSegment.model_validate({
        **{key: value for key, value in fragment.items() if key in fields}, 'reference_id': reference_id,
    }) for fragment in fragments]
    if not 1 <= len(prepared) <= 24 or ''.join(part.text for part in prepared) != text:
        raise ValueError('Fish direction must preserve the complete accepted dialogue.')
    return prepared


def _reusable_audio(path, budget):
    try:
        with wave.open(str(path), 'rb') as audio:
            return ((audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) == (48_000, 2, 2)
                    and 0 < audio.getnframes() <= (budget + .035) * 48_000
                    and path.stat().st_size >= 44 + 4 * audio.getnframes())
    except (OSError, wave.Error, EOFError):
        return False


async def direct_line(service, row, cue, profile, stop):
    """Label an accepted cue with typed Fish directions, leaving its words intact."""
    _check_stop(stop)
    text, _ = _line(row, cue)
    reference, _, _ = validate_profile(service, profile)
    generation = _generation(row, profile)
    voice = {'reference_id': profile['reference_id'], 'speed': profile.get('speed', 1.),
             'generation': generation.model_dump()}
    work = asyncio.create_task(speech_expression.plan_text(
        service.store, text, generation.language_id, checkpoint_id=fish_assets.CHECKPOINT_ID,
        context={'kind': 'reviewed video dialogue'}, mood='balanced'))
    try:
        while not work.done():
            _check_stop(stop)
            await asyncio.wait({work}, timeout=.25)
        plan = work.result()
    finally:
        if not work.done():
            work.cancel()
            await asyncio.gather(work, return_exceptions=True)
    _check_stop(stop)
    try:
        mapped = speech_expression.map_voice(plan, voice, speech_expression.render_grouping_setting(service.store),
                                             native_style_controls=True)
        segments = _segments(text, profile['reference_id'], mapped['render_segments'])
    except (KeyError, TypeError, ValueError):
        segments = _segments(text, profile['reference_id'], [{'text': text, 'speed': voice['speed']}])
        plan = {'source': 'neutral', 'reason': 'The delivery plan could not be applied. This line uses neutral delivery.'}
    controls = {'language_id': generation.language_id, 'normalize_text': generation.normalize_text}
    with fish_director_scope(False):
        preview = ' '.join(fish_backend._text(part.text, reference, {**controls, **part.model_dump()})
                           for part in segments)
    return {'source': plan['source'], 'reason': plan.get('reason'), 'model_id': plan.get('model_id'),
            'text_sha256': speech_expression.text_digest(text), 'model_text': preview,
            'segments': [part.model_dump(exclude_none=True) for part in segments]}


async def synthesize_line(service, row, cue, profile, direction, revision: Path, stop) -> Path:
    """Render one accepted line and reuse audibly identical saved cue files."""
    _check_stop(stop)
    text, budget = _line(row, cue)
    _, source, transcript = validate_profile(service, profile)
    if direction.get('text_sha256') != speech_expression.text_digest(text):
        raise ValueError('The words changed after direction. Approve the script again before rendering.')
    segments = _segments(text, profile['reference_id'], direction['segments'])
    generation = _generation(row, profile)
    request = SynthesisRequest(text=text, segments=segments, checkpoint_id=fish_assets.CHECKPOINT_ID,
                               reference_id=profile['reference_id'], profile_id=profile['id'],
                               speech_traits=SpeechTraits(), generation=generation, mood='balanced', align_words=False)
    stat = source.stat()
    signature = fingerprint({'version': 1, 'adapter': fish_backend.ADAPTER_REVISION,
                             'checkpoint': fish_assets.checkpoint_fingerprint(fish_assets.checkpoint_entry(service.store)),
                             'duration': round(budget, 6), 'recording': [str(source), stat.st_size, stat.st_mtime_ns],
                             'transcript': transcript, 'request': request.model_dump()})
    key = 'timeline-line-' + signature[:32]
    try:
        if (existing := service.asset(row, key, allow_missing=True)) and _reusable_audio(existing, budget):
            return existing
    except HTTPException as error:
        if error.status_code != 404:
            raise
    target = revision / (key + '.wav')
    pending = target.with_suffix('.partial.wav')
    result = None
    try:
        with fish_director_scope(False):
            result = await service.generate_line(request, stop)
        _check_stop(stop)
        audio = service.store.file('audio', result['id'], 'wav')
        await owned_thread(revoice_media.duration_match, audio, pending, budget, cue['id'], stop)
        _check_stop(stop)
        pending.replace(target)
        return service.artifact(row, target, key, 'Dubbed dialogue line', 'audio', 'Editor dialogue',
                                signature=signature)
    finally:
        pending.unlink(missing_ok=True)
        if result:
            try:
                discard_unpublished(service.store, result)
            except OSError:
                log.warning('A temporary Revoice editor speech file could not be released.', exc_info=True)

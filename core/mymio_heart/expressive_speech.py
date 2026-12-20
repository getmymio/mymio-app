"""Text-preserving expressive previews, renders and Studio timeline plans."""
from __future__ import annotations

import asyncio
from copy import deepcopy
from typing import Literal

import regex
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from . import speech_expression as expression
from .engine import speech_generation_capabilities
from .delivery_groups import MAX_GROUPS
from .native_controls import check_boundaries
from .request_receipts import owned_thread
from .schemas import (Emotion, FishActingCue, FishMood, GenerationOptions, MoodIntensity, ScriptBlock,
                      SpeechType, SynthesisRequest, TimelineRequest)

router = APIRouter(prefix='/api/speech-expression', tags=['Expressive speech'])
Mode = Literal['natural', 'automatic', 'manual']
Quality = Literal['fast', 'balanced', 'profile']


def _spoken_text(text):
    if not text.strip() or '\0' in text:
        raise ValueError('Enter spoken text without null characters.')
    try:
        text.encode('utf-8')
    except UnicodeError as error:
        raise ValueError('The text contains an incomplete Unicode character.') from error
    return text


def _boundaries(text, pieces):
    boundaries = {0, *(match.end() for match in regex.finditer(r'\X', text))}
    offset = 0
    for piece in pieces[:-1]:
        offset += len(piece)
        check_boundaries(text, (offset,))
        if offset not in boundaries:
            raise ValueError('Keep each complete Unicode character together when splitting delivery sections.')
        if text[offset - 1].isalnum() and text[offset].isalnum():
            raise ValueError('Split delivery sections at word or punctuation boundaries, keeping the original spaces.')


class DeliverySection(BaseModel):
    model_config = ConfigDict(extra='forbid')
    text: str = Field(min_length=1, max_length=20000)
    emotion: Emotion = 'neutral'
    speech_type: SpeechType = 'normal'
    pace: Literal['slow', 'normal', 'brisk'] = 'normal'
    intonation: Literal['statement', 'question', 'exclamation'] = 'statement'
    acting_cue: FishActingCue | None = None
    pause_after_ms: int = Field(default=0, ge=0, le=1200, strict=True)

    _text = field_validator('text')(_spoken_text)


class PlanRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    text: str = Field(min_length=1, max_length=20000)
    profile_id: str = Field(min_length=1, max_length=80, pattern=r'^[a-zA-Z0-9_-]+$')
    mode: Mode = 'natural'
    language: str = 'auto'
    mood: FishMood | None = None
    mood_intensity: MoodIntensity | None = None
    segments: list[DeliverySection] | None = Field(default=None, min_length=1, max_length=MAX_GROUPS)

    _text = field_validator('text')(_spoken_text)

    @field_validator('language')
    @classmethod
    def supported_language(cls, value):
        from .language_codes import speech_language_id
        if value == 'auto':
            return value
        language = speech_language_id(value)
        if not language:
            raise ValueError('Choose a supported speech language or Automatic.')
        return language

    @model_validator(mode='after')
    def exact_sections(self):
        if self.mode == 'manual':
            if not self.segments or ''.join(section.text for section in self.segments) != self.text:
                raise ValueError('Manual delivery sections must preserve the complete text in its original order.')
            _boundaries(self.text, [section.text for section in self.segments])
        elif self.segments is not None:
            raise ValueError('Choose manual delivery to supply your own sections.')
        return self


class RenderRequest(PlanRequest):
    text: str = Field(min_length=1, max_length=5000)
    quality: Quality = 'profile'
    align_words: bool = Field(default=True, strict=True)
    audition_id: str | None = Field(default=None, pattern=r'^[0-9a-f]{32}$')
    use_live_pronunciations: bool = Field(default=False, strict=True)
    comparison_seed: int | None = Field(default=None, ge=0, le=4294967295, strict=True)
    fish_director_cues: bool = Field(default=False, strict=True)

    @model_validator(mode='after')
    def private_comparison(self):
        if self.comparison_seed is not None and self.audition_id is None:
            raise ValueError('A comparison seed requires a private audition ID.')
        if self.audition_id and self.mode == 'automatic':
            raise ValueError('Use the existing reply delivery or natural speech for a private audition.')
        if self.fish_director_cues and (self.mode != 'manual' or self.audition_id or self.use_live_pronunciations):
            raise ValueError('Fish director cues are available for manually authored speech previews.')
        return self


class ExpressiveTimelineRequest(PlanRequest):
    reuse_cues: bool = Field(default=True, strict=True)
    force_regenerate: bool = Field(default=False, strict=True)
    blocks: list[ScriptBlock] = Field(min_length=1, max_length=100)

    @model_validator(mode='after')
    def source_blocks(self):
        if any(block.segments is not None for block in self.blocks):
            raise ValueError('Provide delivery sections for the full script; timeline sections are mapped automatically.')
        if any(not block.text.strip() for block in self.blocks):
            raise ValueError('Each timeline block needs spoken text.')
        if len({block.id for block in self.blocks}) != len(self.blocks):
            raise ValueError('Timeline block IDs must be unique.')
        _block_ranges(self.text, self.blocks)
        return self


def _plain_plan(text, language, source, sections=None, reason=None):
    sections = sections or [{'text': text, 'emotion': 'neutral', 'speech_type': 'normal', 'pace': 'normal'}]
    spans, offset = [], 0
    for index, section in enumerate(sections):
        spans.append({**section, 'index': index, 'start_char': offset, 'end_char': offset + len(section['text'])})
        offset += len(section['text'])
    return {'source': source, 'available': source == 'manual', 'reason': reason, 'model_id': None,
            'language': language, 'text_sha256': expression.text_digest(text), 'segments': spans,
            'timings': {'analysis_seconds': 0.0}}


def generation_for_language(generation, language):
    """Keep target-language conditioning aligned with an explicit selection.

    Delivery analysis and speech must use the same requested language. The
    saved recording language is only a fallback; it must not override a French
    request merely because this speaker originally recorded Polish. Automatic
    keeps that existing fallback and never sends the UI's ``auto`` token to
    OmniVoice. Return a copy so private previews cannot edit the saved voice.
    """
    value = deepcopy(generation)
    from .language_codes import speech_language_id
    code = speech_language_id(language)
    if code:
        value = {**(value or {}), 'language_id': code}
    return value


def map_render_plan(store, plan, profile, *, speed=None, generation=None, quality: Quality = 'profile', duration_per_cue=False):
    """Apply the effective render settings before choosing and grouping takes."""
    from .fish_assets import CHECKPOINT_ID
    from .voice_samples import profile_with_reference_languages

    speed = profile.get('speed', 1) if speed is None else speed
    controls = generation_for_language(profile.get('generation') if generation is None else generation, plan.get('language'))
    fish = profile.get('checkpoint_id') == CHECKPOINT_ID
    if quality != 'profile' and not fish:
        controls = {**(controls or {}), 'num_step': 16 if quality == 'fast' else GenerationOptions.model_fields['num_step'].default}
        if controls.pop('experimental_preset', None) == 'cpu10':
            controls['guidance_scale'] = GenerationOptions.model_fields['guidance_scale'].default
    if controls is not None:
        GenerationOptions.model_validate(controls)
    voice = {**profile_with_reference_languages(store, profile), 'speed': speed, 'generation': controls}
    grouping = expression.render_grouping_setting(store)
    style_options = {'native_style_controls': True} if fish else {}
    mapped = expression.map_voice(plan, voice, grouping, **style_options)
    if not fish and (controls or {}).get('duration') is not None and not duration_per_cue:
        if len(mapped['render_segments']) > 1:
            mapped = expression.map_voice({**plan, 'source': 'off', 'reason':
                'A fixed duration uses one Everyday reading for the complete message. Turn off fixed duration for multiple speaking styles.'},
                voice, grouping, **style_options)
        # Keep any native padding settings and omit the additional queue pause.
        mapped['render_segments'][0]['pause_after_ms'] = 0
    mapped.update(speed=speed, generation=controls)
    return mapped


def readiness(store, plan, *, engine=None):
    from .catalog import SUPPORTED_ARCHITECTURES, requirements
    from .fish_assets import CHECKPOINT_ID
    from .fish_readiness import runtime_readiness
    from .live_voice_readiness import recording_problem
    fish = plan['checkpoint_id'] == CHECKPOINT_ID
    if fish:
        availability = runtime_readiness(store, engine)
        missing_engine = not availability['available']
        missing_model = not availability.get('installed_local_weights', availability['available'])
        missing_vocabulary = missing_decoder = False
    else:
        checkpoint = store.find('checkpoints', plan['checkpoint_id'])
        bundle = requirements(checkpoint or {}, store, checkpoint)
        missing_model = not checkpoint or not bundle['weights_ready']
        missing_vocabulary = not bundle['vocabulary_ready']
        missing_decoder = not bundle['vocoder_ready']
        missing_engine = not speech_generation_capabilities()['available']
    references = list(dict.fromkeys(segment['reference_id'] for segment in plan['render_segments']))
    missing_references, missing_transcripts, unsuitable_references = [], [], []
    for identifier in references:
        problem = recording_problem(store.find('references', identifier))
        if problem == 'missing_recording':
            missing_references.append(identifier)
        elif problem == 'missing_transcript':
            missing_transcripts.append(identifier)
        elif problem == 'needs_single_speaker':
            unsuitable_references.append(identifier)
    # A saved transcript prevents implicit ASR downloads or transcription drift.
    transcript_required = True
    training = any(job.get('kind') == 'training' and job.get('status') in ('queued', 'running')
                   for job in store.data.get('jobs', []))
    reasons = []
    if fish:
        if missing_engine:
            reasons.append(availability['message'])
        elif availability['can_start'] is False:
            reasons.append(availability['memory_message'])
        if (plan.get('generation') or {}).get('duration') is not None:
            reasons.append('Fish Audio Drama 3 cannot target a fixed duration. Turn off fixed duration in this voice’s generation settings.')
    else:
        if missing_engine:
            reasons.append('Install or repair the local speech runtime in Mymio Setup before rendering.')
        if missing_model:
            reasons.append('Download this saved voice profile’s speech model in the Language Hub.')
        if missing_vocabulary:
            reasons.append('The OmniVoice text tokenizer is missing. Repair the complete model package in Models.')
        if checkpoint and checkpoint.get('model') not in SUPPORTED_ARCHITECTURES:
            reasons.append('Choose an OmniVoice model supported by this speech runtime.')
        if missing_decoder:
            reasons.append('The bundled OmniVoice audio codec is missing. Repair the complete model package in Models.')
        if checkpoint and not bundle['complete'] and not (missing_model or missing_vocabulary or missing_decoder):
            reasons.append('The OmniVoice configuration, model files or trained adapter failed their integrity check. Repair the model package in Models.')
    if missing_references:
        reasons.append('A selected voice recording is missing. Record or upload it again and update the saved profile.')
    if unsuitable_references:
        reasons.append('A selected recording needs a replacement. Choose a spoken take with one speaker in My Voices.')
    if transcript_required and missing_transcripts:
        reasons.append('Add the exact transcript for every selected recording before rendering. This avoids starting or downloading an automatic transcription model.')
    if training:
        reasons.append('Voice training is using the speech engine. Render when training finishes.')
    warnings = ['An exact reference transcript avoids automatic transcription.'] if missing_transcripts and not transcript_required else []
    if fish and availability['can_start'] is None and availability['memory_message']:
        warnings.append(availability['memory_message'])
    if plan['source'] in ('manual', 'llm', 'punctuation') and plan['fallback_count']:
        warnings.append('Some styles use a delivery cue with the closest available recording.' if fish else
                        'Some requested delivery styles have no exact recording. The matched style or primary recording will be used.')
    return {'renderable': not reasons, 'reasons': reasons, 'missing_engine': missing_engine, 'missing_model': bool(missing_model),
            'missing_vocabulary': bool(missing_vocabulary), 'missing_decoder': missing_decoder,
            'missing_references': missing_references, 'missing_transcripts': missing_transcripts,
            'unsuitable_references': unsuitable_references,
            'transcripts_required': transcript_required, 'training_active': training, 'warnings': warnings,
            **({'runtime_state': availability['readiness_state']} if fish else {})}


def speech_model_capabilities(store, checkpoint_id, *, fish_available=None):
    from .fish_assets import CHECKPOINT_ID, NAME, REPO, RUNTIME_VERSION, status as fish_status
    if checkpoint_id != CHECKPOINT_ID:
        return speech_generation_capabilities()
    from .native_controls import NONVERBAL_NAMES
    from .speech_expression_schema import FISH_ACTING_DIRECTIONS
    available = fish_status(store)['available'] if fish_available is None else fish_available
    return {'available': available, 'engine': NAME, 'version': RUNTIME_VERSION if available else None,
            'multiple_speech_type_generation': available, 'mode': 'cue-conditioned-segments',
            'requires_style_reference_samples': False, 'native_emotion_controls': True,
            'native_voice_attributes': False, 'native_nonverbal_controls': True,
            'streaming_mode': 'completed-span-pcm', 'max_segments': MAX_GROUPS,
            'generation_controls': ['speed', 'language_id', 'seed', 'normalize_text', 'mood', 'mood_intensity'],
            'acting_cues': list(FISH_ACTING_DIRECTIONS),
            'nonverbal_tags': list(NONVERBAL_NAMES),
            'source_url': f'https://huggingface.co/{REPO}',
            'message': 'Fish Audio Drama 3 uses delivery cues with the selected recording. The audio is available after each generated passage.'}


async def prepare_plan(store, payload: PlanRequest, *, context=None, speed=None, generation=None, quality: Quality = 'profile', engine=None):
    profile = store.find('profiles', payload.profile_id)
    if profile is None:
        raise HTTPException(404, 'Choose a saved voice profile before preparing delivery.')
    from .alignment import voice_language_context
    from .fish_assets import CHECKPOINT_ID
    from .language_codes import primary_language
    from .speech_mood import fish_mood_settings
    fish = profile.get('checkpoint_id') == CHECKPOINT_ID
    mood = fish_mood_settings(store, payload.mood, payload.mood_intensity) if fish else {}
    language = payload.language
    if language == 'auto':
        language = voice_language_context(store, profile)['language'] or primary_language(store) or 'auto'
    if payload.mode == 'automatic':
        from .chat_scheduler import inference_priority

        with inference_priority('preview'):
            options = {'checkpoint_id': CHECKPOINT_ID, **mood} if fish else {}
            raw = await expression.plan_text(store, payload.text, language, **options, **({'context': context} if context else {}))
    else:
        raw = _plain_plan(payload.text, language, payload.mode,
                          [section.model_dump(exclude_none=True) for section in payload.segments] if payload.segments else None)
    raw.update(mood)
    mapped = map_render_plan(store, raw, profile, speed=speed, generation=generation, quality=quality,
                             duration_per_cue=isinstance(payload, ExpressiveTimelineRequest))
    if payload.mode == 'natural':
        for segment in mapped['segments']:
            segment['reference_fallback'] = False
    mapped.update(planner_version=2, mode=payload.mode, profile_id=profile['id'], checkpoint_id=profile['checkpoint_id'],
                  reference_id=mapped['render_segments'][0]['reference_id'] if mapped.get('render_segments') else profile['reference_id'],
                  speech_traits=profile.get('speech_traits') or {'version': 1, 'rules': []})
    mapped['matched_count'] = sum(segment.get('reference_match') == 'exact' for segment in mapped['segments'])
    mapped['fallback_count'] = sum(bool(segment.get('reference_fallback')) for segment in mapped['segments'])
    mapped['readiness'] = await owned_thread(readiness, store, mapped, engine=engine)
    mapped['capabilities'] = speech_model_capabilities(store, mapped['checkpoint_id'],
                                                      fish_available=not mapped['readiness']['missing_engine'])
    from .observability import observe
    observe(store, category='analysis', event='delivery_prepared', message='Speaking styles were matched to saved recordings.',
            details={'mode': payload.mode, 'segment_count': len(mapped['segments']),
                     'matched_count': mapped['matched_count'], 'fallback_count': mapped['fallback_count'],
                     'render_grouping': mapped['render_grouping'], 'render_group_count': len(mapped['render_segments'])})
    return expression.public_plan(mapped)


def _native_segments(segments):
    return [{key: segment[key] for key in ('text', 'reference_id', 'emotion', 'speech_type', 'speed', 'intonation', 'pause_after_ms', 'acting_cue') if key in segment}
            for segment in segments]


def _require_ready(plan):
    readiness = plan['readiness']
    if not readiness['renderable']:
        message = readiness['reasons'][0] if readiness.get('runtime_state') == 'low_memory' else 'This voice is not ready to render.'
        raise HTTPException(409, {'message': message, 'reasons': readiness['reasons'], 'readiness': readiness})


@router.post('/plan')
async def plan_delivery(payload: PlanRequest, request: Request):
    return await prepare_plan(request.app.state.store, payload, engine=getattr(request.app.state, 'engine', None))


@router.post('/render')
async def render_delivery(payload: RenderRequest, request: Request, cancel_on_disconnect: bool = False):
    from .fish_assets import CHECKPOINT_ID
    from .native_controls import fish_director_scope

    if payload.fish_director_cues:
        profile = request.app.state.store.find('profiles', payload.profile_id)
        if not profile or profile.get('checkpoint_id') != CHECKPOINT_ID:
            raise HTTPException(422, 'Choose a Fish Audio Drama 3 voice to use director cues.')
    with fish_director_scope(payload.fish_director_cues):
        if payload.fish_director_cues:
            try:
                _boundaries(payload.text, [section.text for section in payload.segments])
            except ValueError as error:
                raise HTTPException(422, str(error)) from error
        if cancel_on_disconnect:
            from .speech_scheduler import while_connected
            return await while_connected(request, _render_delivery(payload, request), 'The private preview was stopped.')
        return await _render_delivery(payload, request)


def _persona_pronunciation(store, payload):
    from .donation_analysis import AnalysisSettings, prepare_reading, resolve_language, saved_settings
    saved = saved_settings(store)
    language = resolve_language(store, payload.language, payload.profile_id)
    profile = store.find('profiles', payload.profile_id)
    receipt = {'changed': False, 'spoken_text': payload.text, 'language': language, 'warnings': []}
    use_choices = saved.enabled and bool(saved.replacements or saved.pronunciation_banks or saved.seven_tv_pronunciations
                                        or saved.currency_mode == 'speak' or saved.time_mode == 'speak')
    rules = AnalysisSettings(replacements=saved.replacements, pronunciation_banks=saved.pronunciation_banks,
                             currency_mode=saved.currency_mode, time_mode=saved.time_mode,
                             express_reactions=saved.express_reactions, emoji_mode=saved.emoji_mode,
                             emoticon_mode=saved.emoticon_mode, seven_tv_mode=saved.seven_tv_mode,
                             seven_tv_pronunciations=saved.seven_tv_pronunciations).model_dump()
    reading = {'reactions_only': not use_choices, 'checkpoint_id': (profile or {}).get('checkpoint_id')}
    spoken, _, warnings, _ = prepare_reading(payload.text, rules, language, {}, **reading)
    receipt.update(changed=spoken != payload.text, spoken_text=spoken, warnings=warnings)
    if not spoken.strip():
        raise HTTPException(422, 'The saved pronunciation rules leave nothing to speak. Adjust them in Streamer and retry.')
    if len(spoken) > 5000:
        raise HTTPException(422, 'The spoken version exceeds the preview limit. Shorten the reply or its pronunciation rules.')
    if spoken == payload.text:
        return payload, receipt
    updates = {'text': spoken}
    if payload.segments:
        # Keep the original styles only when each rewrite contributes exactly
        # its part of the whole reading. A multiword alias may span sections.
        sections = []
        for section in payload.segments:
            words, _, _, _ = prepare_reading(section.text, rules, language, {}, **reading)
            if words != section.text:
                words = (section.text[:len(section.text) - len(section.text.lstrip())] + words.strip()
                         + section.text[len(section.text.rstrip()):])
            if words.strip():
                sections.append(section.model_copy(update={'text': words}))
        if ''.join(section.text for section in sections) == spoken:
            updates['segments'] = sections
        else:
            updates.update(segments=None, mode='natural')
            receipt['warnings'].append('A reading changed a speaking-style boundary. This take uses everyday delivery.')
    return payload.model_copy(update=updates), receipt


async def _render_delivery(payload: RenderRequest, request: Request):
    original = payload
    pronunciation = None
    if payload.use_live_pronunciations:
        payload, pronunciation = _persona_pronunciation(request.app.state.store, payload)
    plan = await prepare_plan(request.app.state.store, payload, quality=payload.quality,
                              engine=getattr(request.app.state, 'engine', None))
    _require_ready(plan)
    generation = deepcopy(plan['generation'])
    if payload.comparison_seed is not None and (generation or {}).get('seed', -1) == -1:
        generation = {**(generation or {}), 'seed': payload.comparison_seed}
    speech = SynthesisRequest(text=payload.text, reference_id=plan['reference_id'], checkpoint_id=plan['checkpoint_id'],
                              profile_id=plan['profile_id'], speech_traits=plan['speech_traits'],
                              speed=plan['speed'], generation=generation, segments=_native_segments(plan['render_segments']),
                              mood=plan.get('mood'), mood_intensity=plan.get('mood_intensity'),
                              align_words=payload.align_words)
    if payload.audition_id:
        from .persona_auditions import PersonaAuditions, voice_signature
        from .request_receipts import fingerprint
        state = request.app.state
        assets = await asyncio.to_thread(voice_signature, state.store, plan)
        key = fingerprint([original.model_dump(exclude={'audition_id'}), speech.model_dump(), assets])
        if not hasattr(state, 'persona_auditions'):
            state.persona_auditions = PersonaAuditions()
        result = await state.persona_auditions.run(state, payload.audition_id, key, speech)
    else:
        result = await request.app.state.render_speech(speech)
    plan.update(quality=payload.quality, generation=speech.generation.model_dump() if speech.generation is not None else None)
    return {**result, 'delivery_plan': plan, **({'pronunciation': pronunciation} if pronunciation is not None else {})}


def _block_ranges(text, blocks):
    ranges, offset = [], 0
    boundaries = {0, *(match.end() for match in regex.finditer(r'\X', text))}
    for block in blocks:
        start = text.find(block.text, offset)
        if start < 0 or text[offset:start].strip():
            raise ValueError('Timeline blocks must follow the script exactly; only whitespace may be omitted between blocks.')
        end = start + len(block.text)
        check_boundaries(text, (start, end))
        if start not in boundaries or end not in boundaries:
            raise ValueError('Timeline blocks must keep complete Unicode characters together.')
        ranges.append((start, end))
        offset = end
    if text[offset:].strip():
        raise ValueError('Timeline blocks must include the full script; only whitespace may be omitted.')
    return ranges


def timeline_sections(text, blocks, segments):
    """Intersect one full-script plan with ordered, exact source substrings."""
    result = []
    for block, (start, end) in zip(blocks, _block_ranges(text, blocks)):
        pieces, leading = [], ''
        for segment in segments:
            left, right = max(start, segment['start_char']), min(end, segment['end_char'])
            if left >= right:
                continue
            piece = {**segment, 'text': text[left:right]}
            if right < segment['end_char']:
                piece.update(pause_after_ms=0, intonation='statement')
            if not piece['text'].strip():
                if pieces:
                    pieces[-1]['text'] += piece['text']
                else:
                    leading += piece['text']
                continue
            piece['text'] = leading + piece['text']
            leading = ''
            pieces.append(piece)
        if leading or not pieces or ''.join(piece['text'] for piece in pieces) != block.text:
            raise ValueError('Every timeline block must preserve its complete spoken text.')
        result.append({'id': block.id, 'text': block.text, 'segments': _native_segments(pieces)})
    return result


@router.post('/timeline')
async def timeline_delivery(payload: ExpressiveTimelineRequest, request: Request):
    plan = await prepare_plan(request.app.state.store, payload, engine=getattr(request.app.state, 'engine', None))
    blocks = timeline_sections(payload.text, payload.blocks, plan['render_segments'])
    _require_ready(plan)
    timeline = TimelineRequest(reference_id=plan['reference_id'], checkpoint_id=plan['checkpoint_id'], speed=plan['speed'],
                               profile_id=plan['profile_id'], speech_traits=plan['speech_traits'],
                               generation=plan['generation'], blocks=blocks, mood=plan.get('mood'), mood_intensity=plan.get('mood_intensity'),
                               reuse_cues=payload.reuse_cues, force_regenerate=payload.force_regenerate)
    from .speech_scheduler import while_connected
    result = await while_connected(request, request.app.state.submit_timeline(timeline), "Timeline export was stopped.")
    return {**result, 'delivery_plan': plan}

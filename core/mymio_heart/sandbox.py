"""Private, request-scoped exercises of the production donation/speech stages.

No alerts, financial events, histories or saved preferences are written here.
Only an explicit render creates a normal generated WAV through the shared engine.
"""
from __future__ import annotations

from collections import OrderedDict, deque
import asyncio
from copy import deepcopy
from datetime import datetime, timezone
from functools import partial
import logging
import secrets
import threading
import time
from types import SimpleNamespace
from typing import Literal
import unicodedata
import weakref

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from . import chat, chat_actions, donation_analysis, expressive_speech, reply_facts, sandbox_personas, speech_expression
from .persona_donations import ROUTE_NAMES, STYLED_ROUTES, donation_route, preserves_literals
from .persona_auditions import voice_signature as _signature
from .language_codes import speech_language_id
from .moderation import filtered_text
from .observability import get_observer, operation
from .request_receipts import owned_thread
from .schemas import FishMood, GenerationOptions, LiveAppearance, LiveSettings, ModerationSettings, MoodIntensity, SynthesisRequest
from .storage import Store, new_id

router = APIRouter(prefix='/api/sandbox', tags=['Private speech sandbox'])
LANGUAGES = Literal['auto', 'en', 'pl', 'de', 'fr', 'it', 'sv', 'es']
IDENTIFIER = r'^[A-Za-z0-9_-]+$'
RUN_SECONDS = 15 * 60
MAX_RUNS = 16
FULLER_PERSONA_CHARACTERS = 1800
REPLY_OVERRIDES = frozenset({'model_id', 'model_selection', 'model_by_language', 'fallback_model_id', 'persona_id', 'language',
                            'reply_mode', 'content_mode', 'temperature', 'max_tokens', 'current_facts', 'custom_reply_language',
                            'donation_mode', 'donation_fallback'})
_runs = weakref.WeakKeyDictionary()
_runs_lock = threading.RLock()


class PrivateStore(Store):
    """A metadata snapshot that cannot persist and owns no native subprocess."""
    def __init__(self, source):
        self.runtime_owner = getattr(source, 'runtime_owner', source)
        self.root, self.path = source.root, source.path
        self.lock = threading.RLock()
        with source.lock:
            self.data = deepcopy(source.data)

    def save(self):
        pass

    @property
    def processing_device(self):
        return self.runtime_owner.processing_device


class Strict(BaseModel):
    model_config = ConfigDict(extra='forbid')


class ReplyOptions(Strict):
    enabled: bool = False
    settings: chat.ChatSettings | None = None
    model_id: str | None = Field(default=None, max_length=150, pattern=r'^[A-Za-z0-9_.-]+$')
    persona_id: str | None = Field(default=None, max_length=80, pattern=IDENTIFIER)
    preset_id: str | None = Field(default=None, max_length=80, pattern=IDENTIFIER)
    action_id: str | None = Field(default=None, max_length=64, pattern=IDENTIFIER)
    extra_prompt: str = Field(default='', max_length=2000)
    character_controls: chat.CharacterControls | None = None

    @model_validator(mode='after')
    def one_persona(self):
        if self.persona_id and self.preset_id:
            raise ValueError('Choose either a saved persona or a fictional sandbox preset for this test.')
        return self


class ReviewOptions(Strict):
    mode: Literal['off', 'manual', 'llm'] = 'off'
    model_id: str | None = Field(default=None, max_length=80, pattern=r'^[A-Za-z0-9_.-]+$')


class SpeechOptions(Strict):
    mode: Literal['natural', 'automatic'] = 'natural'
    quality: Literal['profile', 'fast', 'balanced'] = 'profile'
    speed: float | None = Field(default=None, ge=.5, le=2, allow_inf_nan=False)
    generation: GenerationOptions | None = None
    mood: FishMood | None = None
    mood_intensity: MoodIntensity | None = None


class SandboxInput(Strict):
    kind: Literal['donation', 'question', 'tts'] = 'donation'
    text: str = Field(min_length=1, max_length=1000)
    user: str = Field(default='Test viewer', min_length=1, max_length=80)
    amount: float = Field(default=10, ge=0, le=1000000, allow_inf_nan=False)
    currency: str = Field(default='EUR', pattern=r'^[A-Z]{3}$')
    tier: str | None = Field(default=None, max_length=50)
    language: LANGUAGES = 'auto'
    profile_id: str | None = Field(default=None, max_length=80, pattern=IDENTIFIER)
    routing: bool = True
    analysis: donation_analysis.AnalysisSettings | None = None
    filters: LiveSettings | None = None
    actions: chat_actions.ActionConfiguration | None = None
    chat: ReplyOptions = Field(default_factory=ReplyOptions)
    review: ReviewOptions = Field(default_factory=ReviewOptions)
    expression: speech_expression.ExpressionSettings | None = None
    speech: SpeechOptions = Field(default_factory=SpeechOptions)

    @field_validator('text', 'user')
    @classmethod
    def visible(cls, value):
        if not value.strip() or any(ord(char) < 32 and char not in '\n\r\t' for char in value):
            raise ValueError('Enter visible test text without hidden control characters.')
        try:
            value.encode('utf-8')
        except UnicodeError as error:
            raise ValueError('Keep complete Unicode characters in the test text.') from error
        return value


class RunInput(Strict):
    run_token: str = Field(min_length=20, max_length=100, pattern=r'^[A-Za-z0-9_-]+$')


class RenderInput(RunInput):
    attempt_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')


class RenderAttemptInput(RunInput):
    attempt_id: str = Field(pattern=r'^[a-f0-9]{32}$')


class CancelRenderInput(RenderAttemptInput):
    pass


def _request_for(store):
    return SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=store)))


def _configure(source, payload=None):
    store = PrivateStore(source)
    chat._initialise(store)
    chat_actions.configuration(store)
    if payload:
        overrides = [('donation_analysis_settings', payload.analysis), ('live_settings', payload.filters),
                     ('chat_actions', payload.actions), ('speech_expression_settings', payload.expression)]
        for key, value in overrides:
            if value is not None:
                resolved = value.model_dump()
                if key == 'speech_expression_settings':
                    from .speech_mood import fish_mood_settings
                    resolved.update({field: previous for field, previous in fish_mood_settings(store).items()
                                     if field not in value.model_fields_set})
                store.data[key] = resolved
        if payload.chat.settings is not None:
            saved = chat._settings(store)
            partial = payload.chat.settings.model_dump(exclude_unset=True, include=REPLY_OVERRIDES)
            if 'model_by_language' in partial:
                partial['model_by_language'] = {**saved['model_by_language'], **partial['model_by_language']}
            store.data['chat_settings'] = {**saved, **partial}
    return store


def _recommended_reply_models():
    alternatives = chat.CATALOG['sandbox_persona_alternatives']
    primary_short = chat.CATALOG['persona_language_fast_models']
    languages = [entry['id'] for entry in chat.LANGUAGES]
    return {
        'fast': {language: [primary_short[language], alternatives['short_by_language'].get(language, alternatives['short_model_id'])]
                 for language in languages},
        'quality': {language: [*chat._persona_quality_models(language), alternatives['fuller_model_id']][:2]
                    for language in languages},
    }


@router.get('/config')
async def config(request: Request):
    from .alignment import voice_language_context
    from .processing_presets import current_settings

    store = _configure(request.app.state.store)
    processing = current_settings(store)
    runtime, _ = chat._runtime_installed()
    models = await chat.models(_request_for(store))
    reply_settings = chat._settings(store)
    ready_models = {model['id'] for model in models if model['status'] == 'ready'}
    model_resolution_by_reply_mode = {
        mode: {entry['id']: chat._resolution(store, entry['id'], {**reply_settings, 'reply_mode': mode}, ready_models=ready_models)
               for entry in chat.LANGUAGES}
        for mode in ('fast', 'quality')
    }
    profile_languages, profile_language_sources, profile_speech_languages = {}, {}, {}
    for profile in store.data.get('profiles', []):
        context = voice_language_context(store, profile, store.find('checkpoints', profile['checkpoint_id']))
        language = context['language']
        profile_speech_languages[profile['id']] = language
        profile_languages[profile['id']] = language if language in donation_analysis.LANGUAGES else None
        profile_language_sources[profile['id']] = context['source'] if language in donation_analysis.LANGUAGES else None
    return {'defaults': {'analysis': processing['analysis'], 'filters': processing['filters'],
            'chat': {**reply_settings, 'max_tokens': chat.FULL_REPLY_TOKENS}, 'actions': chat_actions.configuration(store),
            'expression': speech_expression.settings(store), 'review': processing['review'], 'speech': processing['speech'],
            'profile_id': processing['profile_id'] or processing['filters']['default_profile_id'],
            'routed_profile_id': processing['profile_id'], 'language': processing['language'], 'routing': processing['routing'],
            'mapped_appearance': processing['mapped_appearance'], 'display_seconds': processing['display_seconds'], 'queue': processing['queue']},
            'models': models, 'personas': [chat.public_persona(persona) for persona in store.data['chat_personas']],
            'model_resolution_by_language': model_resolution_by_reply_mode[reply_settings['reply_mode']],
            'model_resolution_by_reply_mode': model_resolution_by_reply_mode,
            'recommended_reply_models_by_mode': _recommended_reply_models(),
            'persona_presets': sandbox_personas.catalog(), 'character_controls_available': True,
            'current_facts_available': True, 'current_facts_provider': reply_facts.NEWS_PROVIDER,
            'current_facts_public_references': True,
            'current_facts_video_search': reply_facts.video_search_available(store),
            'current_facts_wikipedia': True,
            'reply_token_limit': chat.FULL_REPLY_TOKENS,
            'profiles': deepcopy(store.data.get('profiles', [])), 'profile_languages': profile_languages,
            'profile_speech_languages': profile_speech_languages,
            'primary_language': chat.primary_language(store),
            'profile_language_sources': profile_language_sources, 'languages': chat.LANGUAGES,
            'appearance': LiveAppearance.model_validate(store.data.get('live_appearance') or {}).model_dump(),
            'runtime': {'runtime_available': runtime, 'message': None if runtime else 'Install the local chat runtime in Mymio Setup to test AI stages.'},
            'limits': {'text_characters': 1000, 'run_minutes': RUN_SECONDS // 60, 'retained_runs': MAX_RUNS},
            'analysis_budgets': {'repair': {'temperature': 0, 'max_tokens': 512},
                                 'review': {'temperature': .1, 'max_tokens': '64 in fast mode; 100 in fuller mode'},
                                 'expression': {'temperature': 0, 'max_tokens': 'Bounded by phrase count, up to 512'}}}


def _reason(error):
    detail = error.detail if isinstance(error, HTTPException) else str(error) if isinstance(error, (ValueError, RuntimeError)) else 'This test stage could not finish. Its input is kept.'
    if isinstance(detail, dict):
        detail = detail.get('message') or 'This test stage is unavailable.'
    return str(detail)[:500]


def _stage(stages, identifier, label, status, before, after=None, *, started=None, reason=None, model_id=None):
    value = {'id': identifier, 'label': label, 'status': status, 'input_text': before,
             'output_text': before if after is None else after,
             'seconds': max(0, time.perf_counter() - started) if started is not None else 0.0,
             'reason': reason, 'model_id': model_id}
    stages.append(value)
    return value


def _route(store, payload, rules):
    from .donation_flow import matching_voice_rule

    profile_id = payload.profile_id
    appearance_id = rules.default_appearance_id
    matched = None
    if payload.kind == 'donation' or payload.kind == 'question' and payload.routing:
        rule = matching_voice_rule(rules, {'routing': payload.routing}, amount=payload.amount, text=payload.text, tier=payload.tier)
        if rule is not None:
            appearance_id = rule.appearance_id or appearance_id
            matched = next(index for index, item in enumerate(rules.rules) if item is rule)
        profile_id = profile_id or (rule.profile_id if rule is not None else None) or rules.default_profile_id
    preset = next((item for item in rules.appearances if item.id == appearance_id), None)
    appearance = preset.appearance if preset else LiveAppearance.model_validate(store.data.get('live_appearance') or {})
    return profile_id, appearance_id, appearance.model_dump(), {'matched_rule': matched, 'profile_id': profile_id,
        'appearance_id': appearance_id, 'reason': 'An explicit voice overrides routed voices.' if payload.profile_id else
            'Matched an amount, command or tier rule.' if matched is not None else 'Using the default voice rule.' if profile_id else 'Choose a voice to render this test.'}


async def _reply(store, payload, action, language, route=None, checkpoint_id=None):
    settings = chat._settings(store)
    settings['language'] = language
    identifier = None if payload.chat.preset_id else (payload.chat.persona_id if 'persona_id' in payload.chat.model_fields_set else settings.get('persona_id'))
    preset_prompt = None
    if payload.chat.preset_id:
        persona, preset_prompt = sandbox_personas.resolve(payload.chat.preset_id, language, chat.QUESTIONS)
    else:
        persona = chat._persona(store, identifier) if identifier else {
            'id': 'sandbox-persona', 'name': 'Neutral test persona', 'language': language,
            'answers': {item['id']: '' for item in chat.QUESTIONS}}
    if payload.chat.character_controls is not None:
        persona = {**persona, 'character_controls': payload.chat.character_controls.model_dump()}
    styled = route in STYLED_ROUTES
    concise = settings['reply_mode'] == 'fast' and route != 'impersonator'
    long_form = (payload.kind == 'question' or route == 'answerer') and not concise
    custom_language = None if route == 'impersonator' else settings['custom_reply_language']
    if long_form and (payload.chat.settings is None or 'max_tokens' not in payload.chat.settings.model_fields_set):
        settings['max_tokens'] = chat.FULL_REPLY_TOKENS
    controls = chat.persona_character_controls(persona)
    reply = {'persona_id': persona['id'], 'persona_name': persona['name'], 'persona_temporary': identifier is None,
             'character_controls': controls, 'persona_preset_id': payload.chat.preset_id,
             'persona_inspired_by': persona.get('inspired_by'), 'is_ai': True}
    model_settings = settings
    if payload.chat.model_id is not None:
        model_settings = {**settings, 'model_selection': 'manual', 'model_id': payload.chat.model_id, 'fallback_model_id': None}
    resolution = chat._resolution(store, language, model_settings)
    if not resolution['selected_model_id']:
        raise RuntimeError(resolution['reason'])
    reading = donation_analysis.settings(store)
    reaction_sounds = reading['express_reactions']
    messages, facts, cards = await chat.prepare_persona_reply(
        store, persona, settings, language, resolution, action, private=True, character_brief=preset_prompt,
        detailed_characters=FULLER_PERSONA_CHARACTERS if payload.kind == 'question' and long_form else None,
        reaction_sounds=reaction_sounds, donation_route=route, checkpoint_id=checkpoint_id)
    if payload.chat.extra_prompt.strip():
        from .persona_prompts import spoken_format

        language_instruction = ('Preserve the language and meaning of the original donation.' if route == 'impersonator' else
                                f'Reply only in {custom_language}.' if custom_language else chat_actions.LANGUAGE_OUTPUT[language])
        messages[0]['content'] += ('\n\nAdditional owner instructions for this private test:\n' +
                                   payload.chat.extra_prompt.strip() + '\n' + language_instruction + ' ' +
                                   spoken_format('en' if custom_language else language, reaction_sounds=reaction_sounds,
                                                 checkpoint_id=checkpoint_id))
    budget = chat.reply_budget(settings, action, route)
    token = chat._inference_selection.set(resolution)
    try:
        result, facts_metadata = await chat.infer_persona_reply(
            store, messages, facts, action['message'], language, resolution['selected_model_id'],
            budget=budget, temperature=settings['temperature'], long_form=not concise and not styled, reaction_sounds=reaction_sounds,
            channel_cards=cards, channel_language=speech_language_id(custom_language) if custom_language else language,
            checkpoint_id=checkpoint_id)
    finally:
        chat._inference_selection.reset(token)
    if facts_metadata is not None:
        reply['current_facts'] = facts_metadata
    if result.get('channel_knowledge'):
        reply['channel_knowledge'] = result['channel_knowledge']
    if custom_language:
        reply['custom_reply_language'] = custom_language
    from .language_codes import persona_reply_languages
    reply_language, _ = persona_reply_languages(language, custom_language)
    text, finish, completion_warning, saved_answer = chat.grounded_reply_completion(result, concise, cards, speaker=persona['name'],
        question=action['message'] if chat.is_question_reply(action, donation_route=route) else '', style_answers=persona.get('answers'),
        text_limit=FULLER_PERSONA_CHARACTERS if payload.kind == 'question' and long_form else chat.REPLY_TEXT_LIMIT, language=reply_language,
        reaction_options=reading, checkpoint_id=checkpoint_id)
    if route == 'impersonator' and (finish == 'length' or not preserves_literals(action['message'], text)):
        raise RuntimeError('The persona reading may change or omit donation details. The original wording is ready to read.')
    if not text:
        raise RuntimeError('The local model did not return a short, usable reply. Choose another model or retry.')
    if saved_answer:
        reply['channel_answer_fallback'] = True
    return {**reply, 'text': text, 'model_id': resolution['selected_model_id'],
            'delivery_context': donation_analysis.reaction_hints(text if saved_answer else result['text']),
            'finish_reason': finish, 'completion_warning': completion_warning,
            'model_resolution': resolution, 'usage': result.get('usage'), 'timings': result.get('timings', {}),
            'reused_model': bool(result.get('reused_model', False))}




def _retain(store, response, private_store):
    token, now = secrets.token_urlsafe(32), time.time()
    response.update(run_token=token, expires_at=datetime.fromtimestamp(now + RUN_SECONDS, timezone.utc).isoformat())
    with _runs_lock:
        values = _runs.setdefault(store, OrderedDict())
        for key, item in list(values.items()):
            if item['expires'] <= now and not item['rendering']:
                values.pop(key)
        while len(values) >= MAX_RUNS:
            evict = next((key for key, item in values.items() if not item['rendering']), None)
            if evict is None:
                raise HTTPException(429, 'The sandbox is rendering its retained tests. Wait for one to finish.')
            values.pop(evict)
        values[token] = {'expires': now + RUN_SECONDS, 'response': deepcopy(response),
                         'signature': _signature(private_store, response['delivery_plan']),
                         'moderation_rules': ModerationSettings.model_validate(private_store.data.get('live_settings') or {}),
                         'rendering': False, 'audio': None}
    return response


@router.post('/prepare')
async def prepare(payload: SandboxInput, request: Request):
    from .speech_scheduler import while_connected

    return await while_connected(request, _prepare_owned(payload, request), 'The private text test was stopped.')


async def _prepare_owned(payload: SandboxInput, request: Request):
    from .chat_runtime import keep_model_for_request
    from .chat_scheduler import inference_priority
    source = request.app.state.store
    with inference_priority('preview'), operation(source, 'sandbox', 'Private Sandbox text test', new_id()) as identifier:
        async with keep_model_for_request(source):
            return await _prepare(payload, request, identifier)


async def _prepare(payload: SandboxInput, request: Request, operation_id: str):
    source = request.app.state.store
    observer = get_observer(source)
    observer.update(operation_id, stage='Checking voice and message rules')
    if payload.chat.preset_id:
        sandbox_personas.preset(payload.chat.preset_id)
    started = time.perf_counter()
    store = _configure(source, payload)
    rules = LiveSettings.model_validate(store.data.get('live_settings') or {})
    profile_id, appearance_id, appearance, routing = _route(store, payload, rules)
    from .alignment import voice_language_context

    language = donation_analysis.resolve_language(store, payload.language, profile_id, persona=payload.kind == 'question', default_voice=False)
    review_language = language
    # Text preparation is limited to the seven analysis languages. Automatic
    # speech can still use any supported language declared on the selected voice.
    voice_profile = store.find('profiles', profile_id) if profile_id else None
    voice_language = voice_language_context(store, voice_profile)['language'] if profile_id else None
    delivery_language = (voice_language if payload.language == 'auto' else None) or language
    stages = []
    _stage(stages, 'routing', 'Voice and overlay rules', 'passed' if profile_id else 'skipped', payload.text, reason=routing['reason'])
    action = chat_actions.ActionResolution(message=payload.text).model_dump()
    result = {'id': new_id(), 'private': True, 'kind': payload.kind, 'language': language, 'profile_id': profile_id,
              'original_text': payload.text, 'filtered_text': payload.text, 'repaired_text': payload.text,
              'spoken_text': payload.text, 'reply': None, 'action': action, 'analysis': None,
              'appearance': appearance, 'appearance_id': appearance_id, 'routing': routing,
              'review': {'decision': 'unreviewed', 'available': False, 'reason': 'This private test has not been reviewed.'},
              'delivery_plan': None, 'stages': stages, 'renderable': False, 'render_reasons': []}
    blocked = False
    failed_reply = False
    action_problem = None
    donation_settings = ({**chat._settings(store), 'enabled': payload.chat.enabled}
                         if payload.kind == 'donation' else None)
    tag, marker, reply_input = None, '', ''
    analysed = {}
    at = time.perf_counter()
    try:
        filtered = filtered_text(payload.text, rules)
        body = filtered
        result['filtered_text'] = filtered
        _stage(stages, 'filter-input', 'Words and character rules', 'changed' if filtered != payload.text else 'passed' if rules.filtering_enabled else 'skipped', payload.text, filtered, started=at,
               reason='Applied the test’s word, regex and character rules.' if rules.filtering_enabled else 'Message filtering is off for this test.')
    except ValueError as error:
        blocked = True
        _stage(stages, 'filter-input', 'Words and character rules', 'blocked', payload.text, started=at, reason=str(error))
        result['review'] = {'decision': 'block', 'available': True, 'reason': str(error)}
    if blocked:
        _stage(stages, 'action', 'Leading action tag', 'skipped', payload.text, reason='The input was blocked before action recognition.')
    else:
        try:
            action = (chat_actions.resolve_action(store, filtered, payload.chat.action_id, language=language) if payload.kind != 'tts'
                      else chat_actions.ActionResolution(message=filtered).model_dump())
            tag = (action['action'] or {}).get('matched_tag')
            if donation_settings and donation_settings.get('donation_mode') and donation_route(donation_settings, action) == 'read':
                # Standard reading treats a leading marker exactly as Live does.
                tag = None
            marker, body = chat_actions.split_action_marker(filtered, tag)
            if marker and body:
                # Match Live admission: a leading action can hide an anchored filter hit.
                safe_body = filtered_text(body, rules, native_speech=True)
                if safe_body != body:
                    result['filtered_text'] = filtered = marker + safe_body
                body = safe_body
                action['message'] = body.strip()
            result['action'] = action
            _stage(stages, 'action', 'Leading action tag', 'passed' if action['action'] else 'skipped', filtered, action['message'],
                   reason='Direct text to speech does not dispatch donation actions.' if payload.kind == 'tts' else
                          action['action']['name'] if action['action'] else 'No enabled leading action matched. No model is used for tag recognition.')
        except ValueError as error:
            blocked = True
            result['review'] = {'decision': 'block', 'available': True, 'reason': str(error)}
            _stage(stages, 'action', 'Leading action tag', 'blocked', filtered, reason=str(error))
        except HTTPException as error:
            action_problem = _reason(error)
            _stage(stages, 'action', 'Leading action tag', 'unavailable', filtered, reason=action_problem)
    if blocked:
        _stage(stages, 'cleanup', 'Typos, accents and reading rules', 'skipped', payload.text, reason='The input was blocked before AI or text preparation.')
    elif not body:
        result.update(repaired_text=filtered, spoken_text='')
        _stage(stages, 'cleanup', 'Typos, accents and reading rules', 'skipped', body, reason='The action tag has no message to prepare.')
    else:
        at = time.perf_counter()
        observer.update(operation_id, stage='Preparing text for speech')
        analysed = await donation_analysis.analyse_text(store, body, language, profile_id=profile_id)
        prepared_display = marker + analysed['repaired_text']
        result.update(analysis=analysed, repaired_text=prepared_display, spoken_text=analysed['spoken_text'])
        repair = analysed['repair']
        preparation_enabled = donation_analysis.settings(store)['enabled']
        prepared_changed = analysed['spoken_text'] != body or analysed['repaired_text'] != body
        preparation_reason = ('Only reaction handling was applied.' if not preparation_enabled and prepared_changed else
                              'Text preparation is off for this test.' if not preparation_enabled else
                              'Applied the requested text and reading rules.' if prepared_changed else
                              'Text preparation finished without changing the message.')
        if analysed['warnings']:
            preparation_reason += ' ' + ' '.join(analysed['warnings'])
        _stage(stages, 'cleanup', 'Typos, accents and reading rules', 'unavailable' if repair['requested'] and not repair['available'] or repair.get('reason') else
               'changed' if prepared_changed else 'passed' if preparation_enabled else 'skipped',
               body, analysed['spoken_text'], started=at, reason=preparation_reason, model_id=repair['model_id'] if repair['available'] else None)
        at = time.perf_counter()
        try:
            repaired_body = filtered_text(analysed['repaired_text'], rules) if marker else analysed['repaired_text']
            display = filtered_text(marker + repaired_body, rules)
            spoken = filtered_text(analysed['spoken_text'], rules, native_speech=True) if analysed['spoken_text'].strip() else ''
            result.update(repaired_text=display, spoken_text=spoken)
            approved_marker, reply_input = chat_actions.split_action_marker(display, tag)
            if marker and not approved_marker:
                action_problem = 'Text preparation removed the action tag before review.'
            _stage(stages, 'filter-output', 'Check prepared wording', 'changed' if spoken != analysed['spoken_text'] or display != prepared_display else 'passed',
                   analysed['spoken_text'], spoken, started=at, reason='Prepared display and speech obey the same test filters.')
        except ValueError as error:
            blocked = True
            result['review'] = {'decision': 'block', 'available': True, 'reason': str(error)}
            _stage(stages, 'filter-output', 'Check prepared wording', 'blocked', analysed['spoken_text'], started=at, reason=str(error))
    route = None
    if donation_settings is not None:
        route = donation_route(donation_settings, action)
        result.update(donation_route=route, display_text=result['repaired_text'])
    wants_reply = payload.chat.enabled and (payload.kind == 'question' or route not in (None, 'read'))
    reply_label = ROUTE_NAMES.get(route, 'AI answer')
    combined_delivery = route in ('commentator', 'answerer')
    original_spoken = result['spoken_text']
    original_delivery_language = delivery_language
    body_for_persona = reply_input.strip()
    if route in STYLED_ROUTES and not body_for_persona:
        wants_reply = False
    if action_problem and wants_reply:
        failed_reply = payload.kind == 'question'
        _stage(stages, 'reply', reply_label, 'unavailable', result['repaired_text'], reason=action_problem)
    elif not blocked and wants_reply:
        at = time.perf_counter()
        try:
            observer.update(operation_id, stage='Preparing the persona reply')
            if marker and reply_input:
                reply_input = filtered_text(reply_input, rules, native_speech=True)
            refreshed = {**action, 'message': reply_input.strip()}
            reply = await _reply(store, payload, refreshed, language, route,
                                 checkpoint_id=(voice_profile or {}).get('checkpoint_id'))
            result['reply'] = reply
            from .language_codes import persona_reply_languages

            review_language, persona_speech_language = persona_reply_languages(language, reply.get('custom_reply_language'))
            delivery_language = original_delivery_language if route in ('impersonator', 'commentator', 'answerer') else persona_speech_language
            facts = reply.get('current_facts') or {}
            method = facts.get('answer_method')
            if method == 'persona_grounded':
                if facts.get('provider') == 'wikipedia' and facts.get('kind') != 'background':
                    reply_label, reply_reason = 'Wikipedia background', 'The persona used Wikipedia for background on the topic.'
                else:
                    reply_label, reply_reason = 'Persona reply with sources', 'The persona wrote its own reply from selected source material.'
            elif method == 'persona_reaction':
                reply_label, reply_reason = 'In-character reaction', 'The persona reacted to the topic using its own style.'
            elif route in STYLED_ROUTES:
                reply_reason = ('The persona restyled the donor’s wording.' if route == 'impersonator'
                                else 'The persona added a comment after the donor’s message.')
            else:
                reply_label, reply_reason = 'AI answer', 'Generated privately using the selected model and personality.'
            _stage(stages, 'reply', reply_label, 'held' if reply['completion_warning'] else 'passed',
                   refreshed['message'], reply['text'], started=at,
                   reason=reply['completion_warning'] or reply_reason, model_id=reply['model_id'])
            before = reply['text']
            observer.update(operation_id, stage='Checking reply wording and reading rules')
            clean_reply = filtered_text(before, rules, native_sounds=True)
            # The same requested reading rules apply to the answer, but text
            # repair is not repeated for already generated model wording.
            reading = {**donation_analysis.settings(store), 'repair_spaces': False, 'repair_diacritics': False}
            reading_language = persona_speech_language if persona_speech_language in donation_analysis.LANGUAGES else language
            answer_reading = await donation_analysis.analyse_text(store, clean_reply, reading_language, reading, profile_id=profile_id)
            analysed = answer_reading
            spoken_reply = filtered_text(answer_reading['spoken_text'], rules, native_speech=True) if answer_reading['spoken_text'].strip() else ''
            if combined_delivery:
                pause = ' ' if not original_spoken or original_spoken[-1] in '.!?…。！？' else '. '
                result['spoken_text'] = (original_spoken + pause + spoken_reply).strip()
            else:
                result['spoken_text'] = spoken_reply
            result['reply']['display_text'] = clean_reply
            _stage(stages, 'filter-reply', 'Answer filters and reading', 'changed' if clean_reply != before or spoken_reply != before else 'passed', before, spoken_reply,
                   reason='The answer follows the same word, symbol and reading options.')
        except ValueError as error:
            blocked = payload.kind == 'question' or route == 'action'
            if blocked:
                result['review'] = {'decision': 'block', 'available': True, 'reason': str(error)}
            else:
                result.update(reply=None, spoken_text=original_spoken)
            _stage(stages, 'filter-reply', 'Answer filters and reading', 'blocked', result['reply']['text'] if result['reply'] else result['repaired_text'], reason=str(error))
        except Exception as error:
            failed_reply = payload.kind == 'question' or route == 'action'
            if not failed_reply:
                result.update(reply=None, spoken_text=original_spoken)
            _stage(stages, 'reply', reply_label, 'unavailable', result['repaired_text'], started=at, reason=_reason(error))
    else:
        reason = ('The input was blocked.' if blocked else 'This donation uses standard reading.' if route == 'read' and payload.chat.enabled
                  else 'There is no donation message for the persona.' if route in STYLED_ROUTES else 'AI answers are off for this test.')
        _stage(stages, 'reply', reply_label, 'skipped', result['repaired_text'], reason=reason)
    at = time.perf_counter()
    review_model_id = None
    if not blocked:
        observer.update(operation_id, stage='Checking live review rules')
        incomplete = result['reply'] and result['reply'].get('completion_warning')
        if incomplete:
            verdict = {'decision': 'hold', 'available': False, 'reason': incomplete}
        elif payload.review.mode == 'manual':
            verdict = {'decision': 'hold', 'available': True, 'reason': 'Manual review would hold this message before a live stream. Private audition is still available.'}
        elif payload.review.mode == 'off':
            verdict = {'decision': 'unreviewed', 'available': False, 'reason': 'AI review is off for this private test.'}
        else:
            try:
                from .live_queue import review_text
                if payload.review.model_id:
                    context = {'language': review_language, 'model_id': payload.review.model_id}
                else:
                    resolution = chat.review_resolution(store, review_language, use_saved=False)
                    context = {'language': review_language, 'model_id': resolution['selected_model_id']}
                review_input = review_text(payload.user, result['reply'].get('display_text', result['reply']['text']) if result['reply'] else result['repaired_text'],
                    original_text=payload.text, spoken_text=result['spoken_text'])
                verdict = await chat.classify_live_text(store, review_input, 'reply' if result['reply'] else 'donation', context)
                review_model_id = context['model_id'] if verdict['available'] and verdict.get('source') != 'rule' else None
            except Exception as error:
                verdict = {'decision': 'hold', 'available': False, 'reason': _reason(error)}
        result['review'] = verdict
    verdict = result['review']
    _stage(stages, 'review', 'Live review decision', 'blocked' if verdict['decision'] == 'block' else 'held' if verdict['decision'] == 'hold' else 'skipped' if verdict['decision'] == 'unreviewed' else 'passed',
           result['spoken_text'], started=at, reason=verdict['reason'], model_id=review_model_id)
    # Review holds/blocks describe Live eligibility; an explicit private audition
    # is permitted unless deterministic filtering rejected the requested text.
    at = time.perf_counter()
    if blocked or failed_reply or not result['spoken_text'].strip():
        reason = 'Change the test filters before rendering blocked text.' if blocked else 'Generate a usable answer before rendering this question.' if failed_reply else 'The reading options removed all spoken content.'
        result['render_reasons'] = [reason]
        _stage(stages, 'delivery', 'Speaking style and voice', 'skipped', result['spoken_text'], reason=reason)
    else:
        try:
            observer.update(operation_id, stage='Planning voice delivery')
            if profile_id:
                delivery_context = {**(result.get('reply') or {}).get('delivery_context', {}),
                    **analysed.get('delivery_context', {}),
                    **({'kind': 'reply', 'action_name': action['action']['name']} if result.get('reply') and action.get('action') else {})}
                plan = await expressive_speech.prepare_plan(store, expressive_speech.PlanRequest(text=result['spoken_text'], profile_id=profile_id,
                    mode=payload.speech.mode, language=delivery_language, mood=payload.speech.mood,
                    mood_intensity=payload.speech.mood_intensity), context=delivery_context or None,
                    speed=payload.speech.speed, quality=payload.speech.quality,
                    generation=payload.speech.generation.model_dump() if payload.speech.generation else None,
                    engine=getattr(request.app.state, 'engine', None))
                plan['quality'] = payload.speech.quality
                result['delivery_plan'] = plan
                result['renderable'] = plan['readiness']['renderable']
                result['render_reasons'] = plan['readiness']['reasons']
                fallback = payload.speech.mode == 'automatic' and plan['source'] not in ('llm', 'off')
                _stage(stages, 'delivery', 'Speaking style and voice', 'passed' if result['renderable'] and not fallback else 'unavailable', result['spoken_text'], started=at,
                       reason=(' '.join(result['render_reasons']) or plan.get('reason') or
                               ' '.join(plan['readiness']['warnings']) or 'The selected recordings are ready for a private render.'),
                       model_id=plan.get('model_id') if plan['source'] == 'llm' else None)
            else:
                if payload.speech.mode == 'automatic':
                    plan = await speech_expression.plan_text(
                        store, result['spoken_text'], delivery_language, allow_inference=False,
                    )
                else:
                    plan = expressive_speech._plain_plan(result['spoken_text'], delivery_language, 'natural')
                result['delivery_plan'] = speech_expression.public_plan(plan)
                result['render_reasons'] = ['Choose a saved voice profile to render this test.']
                _stage(stages, 'delivery', 'Speaking style and voice', 'unavailable', result['spoken_text'], started=at,
                       reason=result['render_reasons'][0], model_id=plan.get('model_id'))
        except Exception as error:
            result['render_reasons'] = [_reason(error)]
            _stage(stages, 'delivery', 'Speaking style and voice', 'unavailable', result['spoken_text'], started=at, reason=_reason(error))
    result['speech_language'] = delivery_language
    result['timings'] = {'total_seconds': time.perf_counter() - started}
    retained = _retain(source, result, store)
    observer.update(operation_id, stage='Text test results ready')
    return retained


def _render_error(status, code, message, *, reasons=None):
    detail = {'message': message, 'code': code}
    if reasons is not None:
        detail['reasons'] = reasons
    return HTTPException(status, detail)


def _live_run(source, token):
    run = _runs.get(source, {}).get(token)
    if run is None or not run['rendering'] and run['expires'] <= time.time():
        raise _render_error(410, 'sandbox_expired', 'This sandbox result expired. Run the text test again before generating speech.')
    return run


def _check_render_signature(source, run):
    if run['signature'] != _signature(source, run['response']['delivery_plan']):
        raise _render_error(409, 'sandbox_voice_changed', 'The voice profile, recordings, model or speech precision changed after this test. Run the text test again.')


def _remember_attempt(run, attempt_id, failure=None):
    if attempt_id is None:
        return
    attempts = run.setdefault('finished_attempts', OrderedDict())
    attempts[attempt_id] = failure
    attempts.move_to_end(attempt_id)
    if len(attempts) > 16:
        attempts.popitem(last=False)


def _remember_stop(run, attempt_id):
    if attempt_id is not None:
        stopped = run.setdefault('stopped_attempts', deque(maxlen=16))
        if attempt_id not in stopped:
            stopped.append(attempt_id)


def _render_failure(error):
    from .engine import EngineUnavailable

    if isinstance(error, HTTPException):
        failure = {'status': 'failed', 'message': _reason(error), 'status_code': error.status_code}
        if isinstance(error.detail, dict):
            if isinstance(error.detail.get('code'), str):
                failure['code'] = error.detail['code']
            if isinstance(error.detail.get('reasons'), list):
                reasons = [reason for reason in error.detail['reasons'] if isinstance(reason, str)]
                failure['message'] = ' '.join(dict.fromkeys([failure['message'], *reasons]))[:500]
        return failure
    if isinstance(error, (ValueError, EngineUnavailable)):
        return {'status': 'failed', 'message': _reason(error),
                'status_code': 400 if isinstance(error, ValueError) else 503}
    return {'status': 'failed', 'message': 'Speech generation could not finish. Try again or check the speech engine in Settings.', 'status_code': 500}


def _completed_render(run):
    return {'status': 'complete', 'audio': deepcopy(run['audio']),
            'expires_at': datetime.fromtimestamp(run['expires'], timezone.utc).isoformat()}


def _active_render_status(source, run):
    result = {'status': 'rendering'}
    snapshot = get_observer(source).operation_snapshot(run.get('operation_id'))
    if snapshot is None or snapshot['status'] not in ('queued', 'running'):
        return result
    updated_at = snapshot['updated_at']
    age = (datetime.now(timezone.utc) - datetime.fromisoformat(updated_at)).total_seconds()
    basis = snapshot['progress_basis']
    progress = {'stage': snapshot['stage'], 'status': snapshot['status'],
                'elapsed_seconds': snapshot['elapsed_seconds'], 'updated_at': updated_at,
                'last_update_age_seconds': round(max(0.0, age), 3), 'progress_basis': basis,
                'percent': snapshot['progress'] if basis != 'unknown' else None, 'eta_seconds': None}
    details = snapshot['details']
    if details.get('scope') == 'stage':
        progress['scope'] = 'stage'
    for prefix in ('chunk', 'passage'):
        index, total = details.get(f'{prefix}_index'), details.get(f'{prefix}_total')
        if prefix == 'chunk' and index is None:
            index = details.get('task_index')
        if type(index) is int and index > 0:
            progress[f'{prefix}_index'] = index
            if type(total) is int and total >= index:
                progress[f'{prefix}_total'] = total
    if basis == 'steps':
        completed = details.get('completed_steps')
        total = details.get('total_steps')
        if type(completed) is int and type(total) is int and 0 <= completed <= total and total > 0:
            progress.update(completed_steps=completed, total_steps=total)
            if 3 <= completed < total:
                progress['eta_seconds'] = snapshot['eta_seconds']
    result['progress'] = progress
    return result


@router.post('/render')
async def render(payload: RenderInput, request: Request, background: bool = False):
    if background and payload.attempt_id is None:
        raise HTTPException(422, 'Background speech generation needs an attempt ID.')
    source = request.app.state.store
    with _runs_lock:
        run = _live_run(source, payload.run_token)
        if payload.attempt_id in run.get('stopped_attempts', ()):
            raise _render_error(409, 'sandbox_render_stopped', 'This speech generation was stopped. Start a new render to try again.')
        if background:
            failure = run.get('finished_attempts', {}).get(payload.attempt_id)
            if failure:
                return deepcopy(failure)
            if run['rendering'] and run.get('attempt_id') == payload.attempt_id:
                return {'status': 'rendering'}
        response = run['response']
        if not response['renderable']:
            raise HTTPException(409, {'message': 'This test is not ready to render.', 'reasons': response['render_reasons']})
        _check_render_signature(source, run)
        if run['audio'] is not None:
            _remember_attempt(run, payload.attempt_id)
            if background:
                return _completed_render(run)
            return deepcopy(run['audio'])
        if run['rendering']:
            raise _render_error(409, 'sandbox_render_busy', 'This sandbox test is already rendering. Keep its result open and try again after it finishes.')
        run['rendering'] = True
        task = asyncio.create_task(_render_owned(run, source, request.app.state))
        run.update(task=task, attempt_id=payload.attempt_id)
    tasks = getattr(request.app.state, 'tasks', None)
    if tasks is None:
        request.app.state.tasks = tasks = set()
    tasks.add(task)
    def finished(completed):
        tasks.discard(completed)
        error = None if completed.cancelled() else completed.exception()
        with _runs_lock:
            if run.get('task') is completed:
                run.pop('task')
                run.pop('attempt_id')
                run.pop('operation_id', None)
                run['rendering'] = False
                if completed.cancelled():
                    _remember_stop(run, payload.attempt_id)
                else:
                    _remember_attempt(run, payload.attempt_id, _render_failure(error) if error else None)
                # A slow render can outlive the preparation token's original deadline.
                run['expires'] = max(run['expires'], time.time() + RUN_SECONDS)
    task.add_done_callback(finished)
    if background:
        return {'status': 'rendering'}
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        if not asyncio.current_task().cancelling() and task.cancelled():
            raise _render_error(409, 'sandbox_render_stopped', 'This speech generation was stopped.') from None
        raise


@router.post('/render/status')
async def render_status(payload: RenderAttemptInput, request: Request):
    source = request.app.state.store
    with _runs_lock:
        run = _live_run(source, payload.run_token)
        if payload.attempt_id in run.get('stopped_attempts', ()):
            raise _render_error(409, 'sandbox_render_stopped', 'This speech generation was stopped. Start a new render to try again.')
        if run['rendering'] and run.get('attempt_id') == payload.attempt_id:
            return _active_render_status(source, run)
        attempts = run.get('finished_attempts', {})
        if payload.attempt_id in attempts:
            failure = attempts[payload.attempt_id]
            if failure:
                return deepcopy(failure)
            _check_render_signature(source, run)
            return _completed_render(run)
        return {'status': 'not_started'}


@router.post('/render/cancel')
async def cancel_render(payload: CancelRenderInput, request: Request):
    source = request.app.state.store
    with _runs_lock:
        run = _runs.get(source, {}).get(payload.run_token)
        if run is None or (not run['rendering'] and run['expires'] <= time.time()):
            raise _render_error(410, 'sandbox_expired', 'This sandbox result expired.')
        if run['audio'] is not None:
            return {'stopped': False}
        # An explicit Stop can reach Heart before its matching render POST.
        # Remember only recent attempt IDs and leave another retry alone.
        _remember_stop(run, payload.attempt_id)
        task = run.get('task') if run.get('attempt_id') == payload.attempt_id else None
        if task is not None and not task.done() and not task.cancelling():
            task.cancel()
    if task is not None:
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            if asyncio.current_task().cancelling():
                raise
        except Exception:
            # The render endpoint owns its error. Stop only reports whether
            # an audio receipt was published before cancellation took effect.
            pass
    return {'stopped': run['audio'] is None}


async def _render_owned(run, source, state):
    with operation(source, 'speech', 'Private Sandbox preview', new_id()) as identifier:
        get_observer(source).update(identifier, stage='Checking the selected voice')
        with _runs_lock:
            run['operation_id'] = identifier
        return await _render_preview(run, source, state)


async def _render_preview(run, source, state):
    response = run['response']
    plan = deepcopy(response['delivery_plan'])
    current = PrivateStore(source)
    readiness = await owned_thread(expressive_speech.readiness, current, plan, engine=getattr(state, 'engine', None))
    if not readiness['renderable']:
        if readiness.get('runtime_state') == 'low_memory':
            raise _render_error(409, 'sandbox_voice_memory', readiness['reasons'][0], reasons=readiness['reasons'])
        raise _render_error(409, 'sandbox_voice_changed', 'The voice is no longer ready to render.', reasons=readiness['reasons'])
    reply = response.get('reply') or {}
    display_text = next((text for text in (reply.get('display_text'), reply.get('text')) if text is not None),
                        response['repaired_text'])
    spoken_text = response['spoken_text']
    # The overlay can use word timings only when its visible words match the audio.
    align_words = unicodedata.normalize('NFC', display_text).split() == unicodedata.normalize('NFC', spoken_text).split()
    speech = SynthesisRequest(text=spoken_text, reference_id=plan['reference_id'], checkpoint_id=plan['checkpoint_id'],
        profile_id=plan['profile_id'], speech_traits=plan['speech_traits'],
        speed=plan['speed'], generation=plan.get('generation'), segments=expressive_speech._native_segments(plan['render_segments']),
        mood=plan.get('mood'), mood_intensity=plan.get('mood_intensity'),
        align_words=align_words)
    from .live_queue import permits_prepared_speech
    from .speech_traits import allow_trait_text
    with allow_trait_text(partial(permits_prepared_speech, run['moderation_rules'])):
        output = await state.render_speech(speech)
    if run['signature'] != _signature(source, plan):
        from .live_audio import discard_unpublished
        try:
            discard_unpublished(source, output)
        except OSError:
            logging.getLogger(__name__).warning('Could not remove an unpublished sandbox render.', exc_info=True)
        raise _render_error(409, 'sandbox_voice_changed', 'The voice resources changed while rendering. Run the text test again before using this result.')
    result = {**output, 'delivery_plan': plan, 'run_id': response['id'], 'private': True}
    with _runs_lock:
        run['audio'] = deepcopy(result)
    return result

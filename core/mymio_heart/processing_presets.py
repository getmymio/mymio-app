"""Reusable non-persona processing settings shared by sandbox and Live.

Selecting a sandbox preset changes only its draft. Applying a preset to Live is
one atomic metadata transaction; already admitted alerts keep their own policy.
"""
from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import json
import threading
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator

from . import chat, donation_analysis, speech_expression
from .moderation import validate_patterns
from .request_receipts import owned_thread
from .sandbox import ReviewOptions, SpeechOptions
from .schemas import LiveAppearance, LiveSettings, ModerationSettings
from .storage import Store, new_id, safe_id

router = APIRouter(prefix='/api/processing-presets', tags=['Processing presets'])
KEY, LIVE_KEY, ACTIVE_KEY = 'processing_presets', 'live_processing_settings', 'active_processing_preset'
POLICY_KEY = '_processing_settings'
MAX_PRESETS, MAX_PRESET_BYTES, MAX_LIBRARY_BYTES = 40, 6 * 1024 * 1024, 16 * 1024 * 1024
LANGUAGES = Literal['auto', 'en', 'pl', 'de', 'fr', 'it', 'sv', 'es']
_MISSING = object()


class QueueOptions(BaseModel):
    """Reusable admission/timing preferences, never the operator's pause state.

    Null preserves the saved Live preference. This also lets older presets
    acquire these fields without changing queue behavior when applied.
    """
    model_config = ConfigDict(extra='forbid')
    cooldown_seconds: float | None = Field(default=None, ge=0, le=60, allow_inf_nan=False)
    max_pending: int | None = Field(default=None, ge=1, le=200, strict=True)


class ProcessingSettings(BaseModel):
    model_config = ConfigDict(extra='forbid')
    language: LANGUAGES = 'auto'
    profile_id: str | None = Field(default=None, max_length=80, pattern=r'^[A-Za-z0-9_-]+$')
    routing: bool = True
    analysis: donation_analysis.AnalysisSettings = Field(default_factory=donation_analysis.AnalysisSettings)
    filters: LiveSettings = Field(default_factory=LiveSettings)
    review: ReviewOptions = Field(default_factory=ReviewOptions)
    expression: speech_expression.ExpressionSettings = Field(default_factory=speech_expression.ExpressionSettings)
    speech: SpeechOptions = Field(default_factory=SpeechOptions)
    appearance: LiveAppearance = Field(default_factory=LiveAppearance)
    mapped_appearance: bool = True
    display_seconds: float = Field(default=8, ge=2, le=120, allow_inf_nan=False)
    queue: QueueOptions = Field(default_factory=QueueOptions)


class PresetInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    name: str = Field(min_length=1, max_length=80)
    description: str = Field(default='', max_length=300)
    settings: ProcessingSettings

    @field_validator('name', 'description')
    @classmethod
    def readable(cls, value, info):
        value = value.strip()
        if (info.field_name == 'name' and not value) or any(ord(char) < 32 for char in value):
            raise ValueError('Use a readable preset name and description without control characters.')
        return value


def _now():
    return datetime.now(timezone.utc).isoformat()


def _fingerprint(value):
    expression = {key: item for key, item in value['expression'].items() if key not in ('mood', 'mood_intensity')}
    return hashlib.sha256(json.dumps({**value, 'expression': expression}, sort_keys=True,
                                     ensure_ascii=False, separators=(',', ':')).encode('utf-8')).hexdigest()


def live_options(store):
    """Small admission options; legacy Live keeps its existing default behavior."""
    with store.lock:
        value = deepcopy(store.data.get(LIVE_KEY) or {})
    return {'language': value.get('language', 'auto'), 'profile_id': value.get('profile_id'),
            'routing': value.get('routing', True), 'mapped_appearance': value.get('mapped_appearance', True)}


def current_settings(store, *, for_alert=False):
    with store.lock:
        source = {key: store.data.get(key) for key in
            (LIVE_KEY, 'live_settings', 'live_appearance', 'live_queue_settings', 'speech_expression_settings', donation_analysis.KEY)}
        if for_alert:
            # Routing and appearance have already been resolved for this alert.
            # Its frozen speech policy only needs moderation and the default voice for language resolution.
            filters = source['live_settings'] or {}
            source['live_settings'] = {k: filters[k] for k in (*ModerationSettings.model_fields, 'default_profile_id') if k in filters}
            source['live_appearance'] = {}
        data = deepcopy(source)
        data[donation_analysis.KEY] = donation_analysis.settings(store)
    options, queue = data[LIVE_KEY] or {}, data['live_queue_settings'] or {}
    expression = speech_expression.ExpressionSettings.model_validate(data['speech_expression_settings'] or {}).model_dump()
    return ProcessingSettings.model_validate({
        'language': options.get('language', 'auto'), 'profile_id': options.get('profile_id'),
        'routing': options.get('routing', True), 'mapped_appearance': options.get('mapped_appearance', True),
        'analysis': data[donation_analysis.KEY] or {}, 'filters': data['live_settings'] or {},
        'review': {'mode': queue.get('review_mode', 'llm'), 'model_id': queue.get('review_model_id', options.get('review_model_id'))},
        'expression': expression,
        'speech': options.get('speech') or {'mode': 'automatic' if expression['enabled'] else 'natural'},
        'appearance': data['live_appearance'] or {}, 'display_seconds': queue.get('display_seconds', 8),
        'queue': {'cooldown_seconds': queue.get('cooldown_seconds', 2), 'max_pending': queue.get('max_pending', 100)},
    }).model_dump()


def _language(store, value, profile_id=None):
    return donation_analysis.resolve_language(store, value['language'], profile_id or value['profile_id'] or value['filters']['default_profile_id'])


def _ready_model(store, identifier, language):
    try:
        entry = chat._entry(identifier, store)
        return entry if chat._compatible(entry, language) and chat._ready(store, entry) else None
    except (HTTPException, ValueError, OSError):
        return None


def _builtins(store, current):
    rows = []
    definitions = [
        ('original-reading', 'Original reading', 'Keep the original words and use the saved voice naturally. Reaction sounds follow your settings.'),
        ('smart-cleanup', 'Smart text cleanup', 'Fix missing accents and spaces, and use voice sounds for clear reactions.'),
        ('polish-cleanup', 'Polish text cleanup', 'Prepare Polish spelling, spacing and reading rules before speech.'),
        ('expressive-reading', 'Expressive reading', 'Combine text cleanup, supported reactions and speaking-style analysis.'),
    ]
    for identifier, name, description in definitions:
        value = deepcopy(current)
        if identifier == 'original-reading':
            value['analysis']['enabled'] = False
            value['expression']['enabled'] = False
            value['speech']['mode'] = 'natural'
            value['review'] = {'mode': 'off', 'model_id': None}
        else:
            if identifier == 'polish-cleanup':
                value['language'] = 'pl'
                value['analysis']['language'] = 'pl'
                value['analysis']['model_id'] = 'auto'
                value['expression']['donation_language'] = 'pl'
            value['analysis'].update(enabled=True, repair_diacritics=True, repair_spaces=True,
                punctuation_mode='pause', symbol_mode='skip', emoji_mode='reaction', emoticon_mode='reaction', seven_tv_mode='preserve',
                express_reactions=True)
            value['speech']['mode'] = 'automatic' if identifier == 'expressive-reading' else 'natural'
            value['expression']['enabled'] = identifier == 'expressive-reading'
        rows.append({'id': identifier, 'name': name, 'description': description, 'builtin': True,
                     'settings': value})
    return rows


def resource_issues(store, value, *, voice_cache=None):
    issues = []
    # Match the live-settings endpoint before publishing a saved draft. An
    # invalid pattern must not turn every subsequent donation into a failure.
    for index, pattern in enumerate(value['filters']['patterns']):
        try:
            validate_patterns([pattern])
        except ValueError:
            issues.append({'code': 'invalid_filter', 'message': f'Word-filter pattern {index + 1} is invalid or longer than 250 characters. Load the preset in Sandbox and correct the filter before applying it.'})
    from .live_voice_readiness import inspect_routes
    filters = value['filters']
    if not filters.get('default_profile_id') and not value['profile_id']:
        filters = {**filters, 'default_profile_id': (store.data.get('live_settings') or {}).get('default_profile_id')}
    routes = inspect_routes(store, filters=filters, profile_id=value['profile_id'], routing=value['routing'],
                            language=value['language'], mode=value['speech']['mode'],
                            generation=value['speech'].get('generation'), cache=voice_cache,
                            include_runtime=False)
    issues.extend(routes['issues'])
    sounds = {item['id'] for item in store.data.get('alert_sounds', [])}
    wanted_sounds = {identifier for identifier in [value['filters'].get('alert_sound_id'),
                     *[rule.get('sound_id') for rule in value['filters']['rules'] if rule.get('sound_mode') != 'none']] if identifier}
    for identifier in sorted(wanted_sounds - sounds):
        issues.append({'code': 'missing_alert_sound', 'message': f'The saved alert sound {identifier} is unavailable. Choose another sound before applying this preset.'})
    from .overlay_soundtrack import check_soundtrack
    for design in [value.get('appearance') or {}, *[p['appearance'] for p in filters.get('appearances', [])]]:
        try:
            check_soundtrack(store.data, design)
        except ValueError as error:
            issues.append({'code': 'missing_overlay_sound', 'message': str(error)})
    language = _language(store, value)
    requested = []
    analysis = value['analysis']
    if analysis['enabled'] and (analysis['repair_diacritics'] or analysis['repair_spaces']):
        selected = donation_analysis._selected_model(store, analysis, language)
        requested.append(('Text cleanup', selected['id'] if selected else None))
    if value['speech']['mode'] == 'automatic' and value['expression']['enabled']:
        expression = value['expression']
        try:
            selected = speech_expression._model(store, expression, language)
            identifier = selected['id'] if selected else None
        except (HTTPException, ValueError):
            identifier = None
        requested.append(('Speaking-style analysis', identifier))
    if value['review']['mode'] == 'llm':
        identifier = value['review']['model_id']
        if not identifier:
            try:
                resolution = chat.review_resolution(store, language, use_saved=False)
                identifier = resolution['selected_model_id'] or resolution['requested_model_id']
            except (HTTPException, ValueError):
                identifier = None
        requested.append(('Live review', identifier))
    if requested and not chat._runtime_installed()[0]:
        issues.append({'code': 'missing_runtime', 'message': 'Install the local AI runtime before applying these AI processing stages.'})
    for label, identifier in requested:
        if not identifier or not _ready_model(store, identifier, language):
            issues.append({'code': 'missing_model', 'message': f'{label} needs an installed model compatible with {language}. Load this preset in the sandbox to choose one.'})
    return issues


def library(store):
    current = current_settings(store)
    with store.lock:
        saved, active = deepcopy(store.data.get(KEY) or []), deepcopy(store.data.get(ACTIVE_KEY))
    # Expand older definitions in this read-only response; do not rewrite them
    # or turn absent timing fields into an unwanted queue reset.
    for row in saved:
        row['settings'] = ProcessingSettings.model_validate(row['settings']).model_dump()
    rows = [*_builtins(store, current), *saved]
    voice_cache = {}
    for row in rows:
        row['issues'] = resource_issues(store, row['settings'], voice_cache=voice_cache)
    active_view = None
    selected = next((row for row in rows if isinstance(active, dict) and row['id'] == active.get('id')), None)
    if selected is not None:
        definition = deepcopy(selected['settings'])
        if definition['profile_id'] is None and definition['filters']['default_profile_id'] is None:
            definition['filters']['default_profile_id'] = current['filters']['default_profile_id']
        definition['queue'] = {key: definition['queue'][key] if definition['queue'][key] is not None else current['queue'][key]
                               for key in QueueOptions.model_fields}
        active_view = {'id': active['id'], 'name': selected['name'],
                       'modified': active.get('fingerprint') != _fingerprint(current) or active.get('fingerprint') != _fingerprint(definition)}
    return {'presets': rows, 'current': current, 'active': active_view}


def _find(store, identifier):
    safe_id(identifier)
    saved = next((row for row in store.data.get(KEY, []) if row['id'] == identifier), None)
    return saved or next((row for row in _builtins(store, current_settings(store)) if row['id'] == identifier), None)


def _commit(store, changes):
    previous = {key: store.data.get(key, _MISSING) for key in changes}
    try:
        store.data.update(changes)
        store.save()
    except Exception as error:
        for key, value in previous.items():
            if value is _MISSING:
                store.data.pop(key, None)
            else:
                store.data[key] = value
        raise HTTPException(503, 'The processing preset could not be saved. Your previous settings are kept.') from error


def _bounded(rows):
    if len(rows) > MAX_PRESETS or len(json.dumps(rows, ensure_ascii=False).encode('utf-8')) > MAX_LIBRARY_BYTES:
        raise HTTPException(400, 'Keep up to 40 processing presets and 16 MB of preset data. Remove an unused preset or large custom overlay images.')
    if any(len(json.dumps(row, ensure_ascii=False).encode('utf-8')) > MAX_PRESET_BYTES for row in rows):
        raise HTTPException(400, 'This preset exceeds 6 MB. Reduce custom overlay image sizes before saving.')


@router.get('')
async def get_presets(request: Request):
    return await owned_thread(library, request.app.state.store)


@router.post('', status_code=201)
async def create_preset(payload: PresetInput, request: Request):
    store = request.app.state.store
    with store.lock:
        rows = deepcopy(store.data.get(KEY) or [])
        if any(row['name'].casefold() == payload.name.casefold() for row in rows):
            raise HTTPException(409, 'A processing preset already uses that name. Choose another name or update it.')
        rows.append({'id': 'preset_' + new_id(), **payload.model_dump(), 'builtin': False, 'created_at': _now(), 'updated_at': _now()})
        _bounded(rows)
        _commit(store, {KEY: rows})
    return await owned_thread(library, store)


@router.put('/{identifier}')
async def update_preset(identifier: str, payload: PresetInput, request: Request):
    store = request.app.state.store
    with store.lock:
        current = _find(store, identifier)
        if current is None:
            raise HTTPException(404, 'This processing preset no longer exists.')
        if current['builtin']:
            raise HTTPException(403, 'Built-in presets are read-only. Save a new preset to customize them.')
        rows = deepcopy(store.data.get(KEY) or [])
        if any(row['id'] != identifier and row['name'].casefold() == payload.name.casefold() for row in rows):
            raise HTTPException(409, 'A processing preset already uses that name.')
        rows = [{**row, **payload.model_dump(), 'updated_at': _now()} if row['id'] == identifier else row for row in rows]
        _bounded(rows)
        _commit(store, {KEY: rows})
    return await owned_thread(library, store)


@router.delete('/{identifier}')
async def delete_preset(identifier: str, request: Request):
    store = request.app.state.store
    with store.lock:
        current = _find(store, identifier)
        if current is None:
            raise HTTPException(404, 'This processing preset no longer exists.')
        if current['builtin']:
            raise HTTPException(403, 'Built-in presets cannot be deleted.')
        changes = {KEY: [row for row in store.data.get(KEY, []) if row['id'] != identifier]}
        if (store.data.get(ACTIVE_KEY) or {}).get('id') == identifier:
            changes[ACTIVE_KEY] = None
        _commit(store, changes)
    return await owned_thread(library, store)


@router.post('/{identifier}/apply')
async def apply_preset(identifier: str, request: Request):
    from .speech_mood import fish_mood_settings

    store = request.app.state.store
    with store.lock:
        preset = _find(store, identifier)
        if preset is None:
            raise HTTPException(404, 'This processing preset no longer exists.')
        value = ProcessingSettings.model_validate(preset['settings']).model_dump()
    # The cold check may hash the model. Warm the shared integrity receipts
    # off the event loop before rechecking the current settings at commit.
    issues = await owned_thread(resource_issues, store, value)
    if issues:
        raise HTTPException(409, {'message': 'This preset needs attention before it can be applied to Live.', 'issues': issues})
    with store.lock:
        preset = _find(store, identifier)
        if preset is None:
            raise HTTPException(404, 'This processing preset no longer exists.')
        if ProcessingSettings.model_validate(preset['settings']).model_dump() != value:
            raise HTTPException(409, 'This preset changed while checking its models. Review it and apply it again.')
        issues = resource_issues(store, value)
        if issues:
            raise HTTPException(409, {'message': 'This preset needs attention before it can be applied to Live.', 'issues': issues})
        # Snapshot pending entries with their old policy before changing any
        # saved settings. Financial history/status/amounts are untouched.
        alerts = [capture_alert(store, deepcopy(item), force=True) if item.get('status') in ('reviewing', 'held', 'queued')
                  and POLICY_KEY not in item else item for item in store.data.get('live_alerts', [])]
        filters = deepcopy(value['filters'])
        if value['profile_id'] is None and filters['default_profile_id'] is None:
            filters['default_profile_id'] = (store.data.get('live_settings') or {}).get('default_profile_id')
        options = {'language': value['language'], 'profile_id': value['profile_id'], 'routing': value['routing'],
                   'mapped_appearance': value['mapped_appearance'], 'speech': value['speech'], 'review_model_id': value['review']['model_id']}
        existing_queue = store.data.get('live_queue_settings') or {}
        timing = QueueOptions.model_validate({key: value['queue'][key] if value['queue'][key] is not None else existing_queue.get(key, default)
                  for key, default in (('cooldown_seconds', 2), ('max_pending', 100))}).model_dump()
        queue = {**deepcopy(existing_queue), **timing, 'review_mode': value['review']['mode'],
                 'review_model_id': value['review']['model_id'], 'display_seconds': value['display_seconds']}
        changes = {donation_analysis.KEY: value['analysis'], 'live_settings': filters,
                   'speech_expression_settings': {**value['expression'], **fish_mood_settings(store)},
                   'live_appearance': value['appearance'],
                   'live_queue_settings': queue, LIVE_KEY: options, 'live_alerts': alerts}
        # Fingerprint the effective package, including the retained default
        # voice, so null means keep the current voice rather than clear it.
        effective = {**value, 'filters': filters, 'queue': timing}
        changes[ACTIVE_KEY] = {'id': preset['id'], 'name': preset['name'], 'fingerprint': _fingerprint(effective)}
        _commit(store, changes)
    queue_manager = getattr(request.app.state, 'live_queue', None)
    if queue_manager is not None:
        queue_manager.wake()
    from .observability import observe
    observe(store, category='settings', event='processing_preset_applied', message='A processing preset was applied to future Live alerts.',
            details={'profile_count': 1 if effective['profile_id'] or filters['default_profile_id'] else 0})
    return await owned_thread(library, store)


def capture_alert(store, item, *, force=False):
    if POLICY_KEY in item:
        return item
    if not force and LIVE_KEY not in store.data:
        # Legacy Live still uses global reading/mapping settings. Freeze just
        # the optional Fish mood so an approved cue survives a mid-stream edit.
        from .fish_assets import CHECKPOINT_ID
        from .speech_mood import fish_mood_settings

        profile = store.find('profiles', item['profile_id']) if item.get('profile_id') else None
        if (profile or {}).get('checkpoint_id') == CHECKPOINT_ID and '_fish_mood' not in item:
            return {**item, '_fish_mood': fish_mood_settings(store)}
        return item
    value = current_settings(store, for_alert=True)
    language = _language(store, value, item.get('profile_id'))
    policy = {key: deepcopy(value[key]) for key in ('analysis', 'expression', 'speech', 'review')}
    from .alignment import voice_language_context
    from .language_codes import primary_language, speech_language_id
    profile = store.find('profiles', item['profile_id']) if item.get('profile_id') else None
    policy['speech_language'] = (speech_language_id(value['language']) or voice_language_context(store, profile)['language']
                                 or primary_language(store))
    if item.get('source') == 'assistant' and item.get('kind') == 'reply':
        reply_language = (item.get('_review_context') or {}).get('language')
        if reply_language in speech_expression.ALL_LANGUAGES:
            policy['speech_language'] = reply_language
    policy.update(language=language, filters=ModerationSettings.model_validate({key: value['filters'][key] for key in ModerationSettings.model_fields}).model_dump())
    if isinstance(item.get('_analysis_settings'), dict):
        policy['analysis'] = deepcopy(item['_analysis_settings'])
    if policy['speech']['mode'] == 'natural':
        policy['expression']['enabled'] = False
    if policy['review']['mode'] == 'llm' and not policy['review']['model_id']:
        previous = item.get('_review_context')
        if isinstance(previous, dict):
            policy['review']['model_id'] = previous.get('model_id')
        else:
            try:
                resolution = chat.review_resolution(store, language)
                policy['review']['model_id'] = resolution['selected_model_id']
            except (HTTPException, ValueError):
                pass
    return {**item, POLICY_KEY: policy}


class ProcessingView(Store):
    def __init__(self, source, policy):
        self.runtime_owner = getattr(source, 'runtime_owner', source)
        self.root, self.path, self.lock = source.root, source.path, threading.RLock()
        with source.lock:
            self.data = dict(source.data)
        self.data[donation_analysis.KEY] = deepcopy(policy['analysis'])
        self.data['speech_expression_settings'] = deepcopy(policy['expression'])
        self.data['live_settings'] = deepcopy(policy['filters'])

    def save(self):
        pass

    @property
    def processing_device(self):
        return self.runtime_owner.processing_device


def alert_store(store, item):
    policy = item.get(POLICY_KEY)
    return ProcessingView(store, policy) if isinstance(policy, dict) else store


def alert_policy(item):
    return item.get(POLICY_KEY) if isinstance(item.get(POLICY_KEY), dict) else None

"""Local stream background and editable viewer notes. No autonomous AI writes."""
from __future__ import annotations

from collections import Counter
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import hashlib
from itertools import islice
import json
from math import log1p
import re
import unicodedata
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator

from . import reply_facts
from .payment_providers import PAYMENT_PROVIDERS
from .storage import new_id, safe_id

router = APIRouter(prefix='/api/streamer/intelligence', tags=['Stream context and viewer memory'])
MAX_VIEWERS = 500
MAX_HISTORY_SCAN = 400  # The queue retains up to 200 terminal alerts and 200 pending.
MAX_HISTORY_AGE = timedelta(hours=8)
MESSAGE_LIMIT = 180
PROVIDERS = (*PAYMENT_PROVIDERS, 'local')
Language = Literal['en', 'pl', 'sv', 'fr', 'it', 'es', 'de']


def now():
    return datetime.now(timezone.utc).isoformat()


class Strict(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)

    @field_validator('*', mode='before')
    @classmethod
    def visible_strings(cls, value):
        if isinstance(value, str):
            if any(ord(char) < 32 and char not in '\n\r\t' for char in value) or '\x7f' in value:
                raise ValueError('Use visible text without hidden control characters.')
            try:
                value.encode('utf-8')
            except UnicodeError:
                raise ValueError('Keep complete Unicode characters.')
        return value


class ContextSettings(Strict):
    enabled: bool = False
    game: str = Field(default='', max_length=120)
    topic: str = Field(default='', max_length=200)
    notes: str = Field(default='', max_length=1000)
    include_recent: bool = True
    recent_limit: int = Field(default=4, ge=1, le=8)


class ContextSave(ContextSettings):
    expected_revision: int | None = Field(default=None, ge=0)


class MemorySettings(Strict):
    enabled: bool = False
    auto_remember: bool = True


class MemorySave(MemorySettings):
    expected_revision: int | None = Field(default=None, ge=0)


class ViewerCreate(Strict):
    provider: Literal['streamelements', 'streamlabs', 'kofi', 'buymeacoffee', 'fourthwall', 'streampay', 'tipped', 'local'] = 'streamelements'
    match: Literal['name', 'account'] = 'name'
    identity: str = Field(min_length=1, max_length=160)
    display_name: str = Field(min_length=1, max_length=80)
    nickname: str = Field(default='', max_length=80)
    notes: str = Field(default='', max_length=1000)
    language: Language | None = None
    enabled: bool = True

    @field_validator('display_name', 'identity')
    @classmethod
    def present(cls, value):
        if not value.strip():
            raise ValueError('Enter a specific viewer name or account ID.')
        return value.strip()


class ViewerPatch(Strict):
    nickname: str = Field(default='', max_length=80)
    notes: str = Field(default='', max_length=1000)
    language: Language | None = None
    enabled: bool = True
    expected_revision: int | None = Field(default=None, ge=0)


class ClearMemory(Strict):
    turn_off: bool = True


def commit(store, **updates):
    """Caller holds Store.lock. Roll back memory as well as failed disk writes."""
    absent = object()
    previous = {key: store.data.get(key, absent) for key in updates}
    try:
        store.data.update(updates)
        store.save()
    except BaseException:
        for key, value in previous.items():
            if value is absent:
                store.data.pop(key, None)
            else:
                store.data[key] = value
        raise


def context_settings(store):
    return ContextSettings.model_validate(store.data.get('stream_context_settings', {}))


def memory_settings(store):
    return MemorySettings.model_validate(store.data.get('viewer_memory_settings', {}))


def identity(provider, name, account=None, *, accepted_providers=PROVIDERS):
    if provider not in accepted_providers or not isinstance(name, str) or not name.strip():
        return None
    match = 'account' if isinstance(account, str) and 0 < len(account.strip()) <= 160 else 'name'
    value = account.strip() if match == 'account' else re.sub(r'\s+', ' ', unicodedata.normalize('NFKC', name)).strip().casefold()
    if not value or match == 'name' and value in ('anonymous', 'anon', 'guest'):
        return None
    encoded = json.dumps([provider, match, value], ensure_ascii=True).encode()
    return {'key': hashlib.sha256(encoded).hexdigest(), 'provider': provider, 'match': match,
            'identity': value, 'display_name': name.strip()[:80]}


def alert_identity(item):
    saved = item.get('_viewer_identity')
    account = saved.get('identity') if isinstance(saved, dict) and saved.get('match') == 'account' and saved.get('provider') == item.get('source') else None
    return identity(item.get('source'), item.get('user'), account)


def identity_keys(who):
    if not who:
        return []
    fallback = identity(who['provider'], who['display_name'])
    return list(dict.fromkeys([who['key'], *([fallback['key']] if fallback else [])]))


def matching_viewer(rows, who):
    # A manually saved name binding remains useful if a provider later supplies
    # an account ID. Prefer the account binding, and never fuzzy-match names.
    return next((row for key in identity_keys(who) for row in rows if row['key'] == key), None)


def remember_delivery(store, item):
    """Build a bounded update inside the queue's existing atomic transaction."""
    if item.get('_viewer_memory_recorded') or item.get('kind', 'donation') != 'donation' or item.get('is_test', True):
        return item, None
    settings = memory_settings(store)
    who = alert_identity(item)
    if not settings.enabled or not who or who['provider'] == 'local' or any(key in store.data.get('viewer_memory_forgotten', []) for key in identity_keys(who)):
        return item, None
    rows = store.data.get('viewer_memories', [])
    saved = matching_viewer(rows, who)
    if saved is None:
        if not settings.auto_remember or len(rows) >= MAX_VIEWERS:
            return item, None
        saved = {**who, 'id': new_id(), 'nickname': '', 'notes': '', 'language': None,
                 'enabled': True, 'revision': 0, 'first_seen': None, 'last_seen': None, 'visits': 0, 'created_at': now()}
    if not saved.get('enabled', True):
        return item, None
    observed = item.get('delivered_at') or now()
    updated = {**saved, 'display_name': who['display_name'], 'first_seen': saved.get('first_seen') or observed,
               'last_seen': observed, 'visits': min(10_000_000, saved.get('visits', 0) + 1)}
    return {**item, '_viewer_memory_recorded': True}, [updated if row['id'] == saved['id'] else row for row in rows] if any(row['id'] == saved['id'] for row in rows) else [*rows, updated]


def _recent_history(store, *, exclude=None, search=False):
    boundary = store.data.get('stream_context_started_at') or ''
    if search:
        boundary = max(boundary, (datetime.now(timezone.utc) - MAX_HISTORY_AGE).isoformat())
    values = []
    for item in islice(reversed(store.data.get('live_alerts', [])), MAX_HISTORY_SCAN):
        if item['id'] == exclude or item.get('is_test', True) or not item.get('delivered_at') or item['delivered_at'] < boundary:
            continue
        if item.get('status') not in ('delivered', 'delivering') or item.get('delivery_phase') in ('preparing', 'waiting_scene'):
            continue
        text = item.get('text', '')[:1_000 if search else MESSAGE_LIMIT]
        if text.strip():
            values.append((item['delivered_at'], {'id': item['id'], 'speaker': item.get('user', '')[:80],
                           'kind': item.get('kind', 'donation'), 'text': text}))
    # A tip held for review can be delivered after ones submitted later.
    values.sort(key=lambda value: value[0], reverse=True)
    return [row for _, row in values]


def recent_messages(store, *, exclude=None):
    settings = context_settings(store)
    if not settings.enabled or not settings.include_recent:
        return []
    return list(reversed(_recent_history(store, exclude=exclude)[:settings.recent_limit]))


_FOLLOW_UP = re.compile(
    r"\b(?:you just (?:said|mentioned)|your (?:last|previous) (?:answer|message|reply)|"
    r"what (?:about that|do you mean(?: by that)?)|why (?:is|was) that|how so|"
    r"co (?:z tym|masz na mysli|przez to rozumiesz)|dlaczego tak|przed chwila mowil\w*|"
    r"was meinst du damit|warum ist das so|wie meinst du das|"
    r"que veux-tu dire|qu'est-ce que tu veux dire|pourquoi ca|"
    r"cosa intendi|che vuoi dire|perche cosi|"
    r"que quieres decir|por que eso|como asi|"
    r"vad menar du|hur sa|varfor det)\b"
)
_CONTEXT_FILLER = frozenset(
    'does why about think meant mean would should could might really please know works work tell today explain '
    'better good great doing talk thanks question message someone people something '
    'dlaczego czemu myslisz prosze dziala chodzi zrobic znaczy wlasnie dobrze dobra lepiej bardzo '
    'meinst denkst vraiment quiere intendi veramente tycker menar'.split()
)
_SHORT_TOPICS = frozenset(('obs', 'kda', 'fps', 'cs2', 'mmr', 'pve', 'pvp', 'vr'))


def _topic_tokens(text, language, cache=None):
    if cache is None:
        cache = {}
    for match in reply_facts._WORD.finditer(text):
        original = match.group()
        if original not in cache:
            word = reply_facts._fold(original)
            too_short = len(word) < 4 and word not in _SHORT_TOPICS and original != 'WoW'
            ignored = word.isdecimal() or word in reply_facts._SEARCH_FILLER or word in _CONTEXT_FILLER
            cache[original] = None if too_short or ignored else (word, reply_facts.public_term_forms(word, language))
        token = cache[original]
        if token is not None:
            yield match.start(), *token


def _relevant_excerpt(text, start):
    if len(text) <= MESSAGE_LIMIT:
        return text
    # Include the words near the most distinctive matching topic, even when it
    # was mentioned near the end of a longer message.
    offset = max(0, start - 60)
    if offset and text[offset - 1].isalnum() and text[offset].isalnum():
        boundary = text.find(' ', offset, start)
        if boundary != -1:
            offset = boundary + 1
    prefix = '… ' if offset else ''
    room = MESSAGE_LIMIT - len(prefix) - 1
    excerpt = text[offset:offset + room]
    if len(text) - offset > room:
        if text[offset + room].isalnum() and excerpt[-1].isalnum():
            clipped, _, _ = excerpt.rpartition(' ')
            if clipped and len(clipped) > start - offset:
                excerpt = clipped
        excerpt = excerpt.rstrip() + '…'
    return prefix + excerpt


def _recent_for_query(history, terms, language, *, limit, follow_up):
    if not terms:
        if follow_up and history:
            latest = history[0]
            return [(0, {**latest, 'text': _relevant_excerpt(latest['text'], 0)})]
        return []
    terms_by_form = {}
    for term, forms in terms.items():
        for form in forms:
            terms_by_form.setdefault(form, []).append(term)
    counts = Counter()
    candidates = []
    token_cache = {}
    for index, row in enumerate(history):
        hits = {}
        for offset, _, forms in _topic_tokens(row['text'], language, token_cache):
            for form in forms:
                for term in terms_by_form.get(form, ()):
                    hits.setdefault(term, offset)
        if hits:
            counts.update(hits.keys())
            candidates.append((index, hits))
    if not candidates:
        return []
    # Count a topic once per message. A distinctive term in a few messages
    # should outweigh an incidental term that appears throughout the stream.
    weights = {term: log1p(len(history) / count) for term, count in counts.items()}
    scores = sorted(((-sum(weights[term] for term in hits), index, hits) for index, hits in candidates),
                    key=lambda row: row[:2])
    cutoff = scores[0][0] * .6
    selected, seen = [], set()
    for score, index, hits in scores:
        if score > cutoff or len(selected) >= limit:
            break
        row = history[index]
        duplicate_key = (row['speaker'], row['kind'], reply_facts._fold(row['text']).strip())
        if duplicate_key in seen:
            continue
        seen.add(duplicate_key)
        anchor = min(hits, key=lambda term: (-weights[term], hits[term]))
        selected.append((index, {**row, 'text': _relevant_excerpt(row['text'], hits[anchor])}))
    return selected


def reply_background(store, *, trusted_viewer=None, preview_viewer_id=None, exclude_alert=None, scene=None,
                     query: str | None = None, language: Language = 'en'):
    """Only administrator selection or a trusted provider binding selects notes."""
    with store.lock:
        settings = context_settings(store)
        background = {}
        if settings.enabled:
            stream = {'game': settings.game[:120], 'topic': settings.topic[:200], 'notes': settings.notes[:480]}
            if scene:
                stream['scene'] = str(scene)[:120]
            background['stream'] = {key: value for key, value in stream.items() if value.strip()}
        viewer = None
        if memory_settings(store).enabled:
            rows = store.data.get('viewer_memories', [])
            viewer = next((row for row in rows if row['id'] == preview_viewer_id), None) if preview_viewer_id else matching_viewer(rows, trusted_viewer)
            if viewer and not viewer.get('enabled', True):
                viewer = None
        if query is not None:
            follow_up_phrases = list(_FOLLOW_UP.finditer(reply_facts._fold(query)))
            follow_up_words = {word for match in follow_up_phrases
                               for _, word, _ in _topic_tokens(match.group(), language)}
            terms = {word: forms for _, word, forms in _topic_tokens(query, language) if word not in follow_up_words}
        if viewer:
            background['viewer'] = {'display_name': viewer['display_name'], 'nickname': viewer.get('nickname', ''),
                'notes': viewer.get('notes', '')[:480], 'language_preference': viewer.get('language'),
                'recognition': 'provider account' if viewer['match'] == 'account' else 'saved provider/name match; identity not verified'}
            if query is not None:
                background['viewer'].pop('language_preference')
                note_forms = {form for _, _, forms in _topic_tokens(background['viewer']['notes'], language) for form in forms}
                if not preview_viewer_id and not any(forms & note_forms for forms in terms.values()):
                    background['viewer'].pop('notes')
        # Bound the entire supplement, even when both sets of notes are full.
        while len(json.dumps(background, ensure_ascii=False)) > 2000:
            fields = [(group, key) for group in ('stream', 'viewer') for key in ('notes',)
                      if background.get(group, {}).get(key)]
            if not fields:
                break
            group, key = max(fields, key=lambda pair: len(background[pair[0]][pair[1]]))
            background[group][key] = background[group][key][:-40]
        history = (_recent_history(store, exclude=exclude_alert, search=query is not None)
                   if settings.enabled and settings.include_recent else [])
        viewer_label = (viewer.get('nickname') or viewer['display_name']) if viewer else None
    if query is None:
        ranked = list(enumerate(history[:settings.recent_limit]))
    else:
        ranked = _recent_for_query(history, terms, language, limit=settings.recent_limit, follow_up=bool(follow_up_phrases))
    # Spend the prompt budget in relevance order and put the selected
    # conversations back into playback order for the model.
    selected = []
    for index, row in ranked:
        if query is not None:
            row = {key: row[key] for key in ('speaker', 'kind', 'text')}
        trial = {**background, 'recent_messages': [row, *(item for _, item in selected)]}
        if len(json.dumps(trial, ensure_ascii=False)) <= 2000:
            selected.append((index, row))
    if selected:
        background['recent_messages'] = [row for _, row in sorted(selected, reverse=True)]
    background = {key: value for key, value in background.items() if value}
    summary = {'stream': bool(background.get('stream')), 'recent_messages': len(selected),
               'viewer_memory': viewer is not None, 'viewer_label': viewer_label}
    return background, summary


def context_state(store):
    with store.lock:
        return {'settings': context_settings(store).model_dump(), 'revision': store.data.get('stream_context_revision', 0),
                'started_at': store.data.get('stream_context_started_at'), 'recent_messages': recent_messages(store)}


def viewers_state(store):
    with store.lock:
        return {'settings': memory_settings(store).model_dump(), 'revision': store.data.get('viewer_memory_revision', 0),
                'viewers': deepcopy(store.data.get('viewer_memories', [])), 'limit': MAX_VIEWERS,
                'forgotten_count': len(store.data.get('viewer_memory_forgotten', []))}


@router.get('/context')
async def get_context(request: Request):
    return context_state(request.app.state.store)


@router.put('/context')
async def save_context(payload: ContextSave, request: Request):
    store = request.app.state.store
    with store.lock:
        revision = store.data.get('stream_context_revision', 0)
        if payload.expected_revision is not None and payload.expected_revision != revision:
            raise HTTPException(409, 'Stream context changed elsewhere. Reload it before replacing your saved context; your draft is kept.')
        commit(store, stream_context_settings=payload.model_dump(exclude={'expected_revision'}), stream_context_revision=revision + 1)
    return context_state(store)


@router.post('/context/reset')
async def reset_context(request: Request):
    store = request.app.state.store
    with store.lock:
        commit(store, stream_context_started_at=now(), stream_context_revision=store.data.get('stream_context_revision', 0) + 1)
    return context_state(store)


@router.get('/viewers')
async def get_viewers(request: Request):
    return viewers_state(request.app.state.store)


@router.put('/viewers/settings')
async def save_memory(payload: MemorySave, request: Request):
    store = request.app.state.store
    with store.lock:
        revision = store.data.get('viewer_memory_revision', 0)
        if payload.expected_revision is not None and payload.expected_revision != revision:
            raise HTTPException(409, 'Viewer memory settings changed elsewhere. Reload before saving; your draft is kept.')
        commit(store, viewer_memory_settings=payload.model_dump(exclude={'expected_revision'}), viewer_memory_revision=revision + 1)
    return viewers_state(store)


@router.post('/viewers', status_code=201)
async def create_viewer(payload: ViewerCreate, request: Request):
    store = request.app.state.store
    who = identity(payload.provider, payload.identity if payload.match == 'name' else payload.display_name, payload.identity if payload.match == 'account' else None)
    if not who:
        raise HTTPException(422, 'Choose a specific viewer name or account ID; anonymous names cannot identify a returning viewer.')
    with store.lock:
        rows = store.data.get('viewer_memories', [])
        if any(row['key'] == who['key'] for row in rows):
            raise HTTPException(409, 'This viewer already has a saved memory. Edit the existing entry instead.')
        if len(rows) >= MAX_VIEWERS:
            raise HTTPException(409, 'Viewer memory is full. Forget an unused viewer before adding another.')
        row = {**who, **payload.model_dump(exclude={'identity', 'match', 'provider'}), 'id': new_id(), 'revision': 0,
               'first_seen': None, 'last_seen': None, 'visits': 0, 'created_at': now()}
        commit(store, viewer_memories=[*rows, row], viewer_memory_forgotten=[value for value in store.data.get('viewer_memory_forgotten', []) if value not in identity_keys(who)])
    return row


@router.patch('/viewers/{identifier}')
async def edit_viewer(identifier: str, payload: ViewerPatch, request: Request):
    safe_id(identifier)
    store = request.app.state.store
    with store.lock:
        rows = store.data.get('viewer_memories', [])
        current = next((row for row in rows if row['id'] == identifier), None)
        if not current:
            raise HTTPException(404, 'This viewer memory no longer exists. Refresh the list.')
        if payload.expected_revision is not None and payload.expected_revision != current['revision']:
            raise HTTPException(409, 'This viewer memory was edited elsewhere. Reload it before saving; your draft is kept.')
        row = {**current, **payload.model_dump(exclude={'expected_revision'}), 'revision': current['revision'] + 1}
        commit(store, viewer_memories=[row if old['id'] == identifier else old for old in rows])
    return row


@router.delete('/viewers/{identifier}')
async def forget_viewer(identifier: str, request: Request):
    safe_id(identifier)
    store = request.app.state.store
    with store.lock:
        rows = store.data.get('viewer_memories', [])
        row = next((row for row in rows if row['id'] == identifier), None)
        if not row:
            raise HTTPException(404, 'This viewer memory is already gone. Refresh the list.')
        forgotten = list(dict.fromkeys([*store.data.get('viewer_memory_forgotten', []), *identity_keys(row)]))[-MAX_VIEWERS:]
        commit(store, viewer_memories=[old for old in rows if old['id'] != identifier], viewer_memory_forgotten=forgotten)
    return {'forgotten': True}


@router.post('/viewers/clear')
async def clear_viewers(payload: ClearMemory, request: Request):
    store = request.app.state.store
    with store.lock:
        settings = memory_settings(store).model_dump()
        if payload.turn_off:
            settings['enabled'] = False
        commit(store, viewer_memories=[], viewer_memory_forgotten=[], viewer_memory_settings=settings,
               viewer_memory_revision=store.data.get('viewer_memory_revision', 0) + 1)
    return viewers_state(store)


@router.get('/preview')
async def preview(request: Request, viewer_id: str | None = None):
    if viewer_id:
        safe_id(viewer_id)
        if not any(row['id'] == viewer_id for row in request.app.state.store.data.get('viewer_memories', [])):
            raise HTTPException(404, 'This viewer memory no longer exists. Refresh the list.')
    background, usage = reply_background(request.app.state.store, preview_viewer_id=viewer_id)
    return {'background': background, 'usage': usage, 'inference_started': False}

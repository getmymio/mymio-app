"""Route opt-in audience actions through the existing Live review and delivery queue."""

import re
import unicodedata
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .launchpad_network import desktop
from .moderation import filtered_text
from .observability import observe
from .schemas import ModerationSettings
from .storage import new_id

router = APIRouter(prefix='/api/avatar-interactions', tags=['Facecast viewer interactions'])
SETTINGS_KEY = 'avatar_interaction_settings'
REWARD_LEDGER = 'avatar_interaction_reward_ledger'
QUEUE_KIND = 'avatar_interaction'
ProjectileEffect = Literal[
    'tomato', 'chair', 'wheelchair', 'bottle', 'snowball', 'banana',
    'splashgun', 'foamdart', 'paintsplat', 'slimeball', 'paperplane', 'sockball', 'candy-cane',
    'eggnog', 'snowball-barrage', 'coal',
]
Effect = Literal[
    ProjectileEffect, 'note', 'confetti', 'heart', 'bubble', 'spotlight', 'boop', 'shield',
    'glasses', 'headphones', 'water',
    'beachball', 'crown', 'partyhat', 'mustache', 'towel',
    'pettreat', 'applause', 'rainbow', 'fireworks', 'gift', 'belsnickel-verdict',
    'trucker', 'maid', 'rockstar', 'business', 'nerd', 'dinosaur',
]
RewardID = Annotated[str, Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')]
PROJECTILE_NAMES: dict[ProjectileEffect, str] = {
    'tomato': 'Tomato', 'chair': 'Chair', 'wheelchair': 'Wheelchair', 'bottle': 'Bottle',
    'snowball': 'Snowball', 'banana': 'Banana', 'splashgun': 'Splash Gun', 'foamdart': 'Foam Dart',
    'paintsplat': 'Paint Splat', 'slimeball': 'Slime Ball', 'paperplane': 'Paper Plane', 'sockball': 'Sock Ball',
    'candy-cane': 'Candy cane', 'eggnog': 'Eggnog splash',
    'snowball-barrage': 'Snowball barrage', 'coal': 'Lump of coal',
}
OUTFIT_NAMES = {
    'trucker': 'Trucker outfit', 'maid': 'Maid outfit', 'rockstar': 'Rockstar outfit',
    'business': 'Business suit', 'nerd': 'Nerd outfit', 'dinosaur': 'Dinosaur onesie',
}
EFFECT_NAMES = {
    **PROJECTILE_NAMES,
    'note': 'Note', 'confetti': 'Confetti', 'heart': 'Heart',
    'bubble': 'Bubble', 'spotlight': 'Spotlight', 'boop': 'Boop', 'shield': 'Shield',
    'glasses': 'Glasses', 'headphones': 'Headphones', 'water': 'Drink water',
    'beachball': 'Catch a beach ball', 'crown': 'Crown', 'partyhat': 'Party hat', 'mustache': 'Fake mustache',
    'towel': 'Towel off', 'pettreat': 'Pet treat', 'applause': 'Applause', 'rainbow': 'Rainbow', 'fireworks': 'Fireworks',
    'gift': 'Open a gift', 'belsnickel-verdict': 'Impish or admirable?',
    **OUTFIT_NAMES,
}
EFFECTS_HEADER = 'X-Mymio-Facecast-Effects'
_TAG = re.compile(r'^\s*\[(' + '|'.join(EFFECT_NAMES) + r')\]\s*', re.ASCII | re.IGNORECASE)
NOTE_LIMIT = 120
POINTS_LETTER_LIMIT = 5


class InteractionSettings(BaseModel):
    model_config = ConfigDict(extra='forbid')
    enabled: bool = False
    donation_enabled: bool = False
    donation_min_amount: float = Field(default=0, ge=0, le=1_000_000, allow_inf_nan=False)
    twitch_rewards: dict[RewardID, Effect] = Field(default_factory=dict, max_length=25)
    cooldown_seconds: float = Field(default=3, ge=0, le=60, allow_inf_nan=False)
    outfit_seconds: int = Field(default=60, strict=True, ge=10, le=600)


class InteractionPreview(BaseModel):
    model_config = ConfigDict(extra='forbid')
    effect: Effect
    text: str = Field(default='', max_length=NOTE_LIMIT)


class FacecastInteractionPreferences(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    waterHands: Literal['automatic', 'tracked']
    outfitTracking: bool


def settings(store):
    try:
        return InteractionSettings.model_validate(store.data.get(SETTINGS_KEY, {}))
    except ValidationError:
        return InteractionSettings()


def wants_rewards(store):
    value = settings(store)
    return bool(value.enabled and value.twitch_rewards)


def has_filters(filters):
    return bool(filters.filtering_enabled and (
        filters.patterns or filters.banned_words or filters.special_char_mode == 'allow_list'
        or filters.special_char_mode == 'block_list' and filters.special_characters))


def note_text(text, *, from_points=False):
    if not isinstance(text, str):
        return None
    text = unicodedata.normalize('NFC', text).strip()
    if from_points:
        letters = 0
        for character in text:
            category = unicodedata.category(character)
            if category.startswith('L'):
                letters += 1
            elif not (letters and category.startswith('M')):
                return None
        return text if 0 < letters <= POINTS_LETTER_LIMIT and len(text) <= 24 else None
    text = ' '.join(text.split())
    if not all(character.isprintable() or character in '\u200c\u200d' for character in text):
        return None
    return text if 0 < len(text) <= NOTE_LIMIT else None


def donation_action(store, payload, filters):
    """Recognize the control tag before filters, leaving the message under normal review."""
    value = settings(store)
    if not value.enabled or not value.donation_enabled or payload.kind != 'donation' or payload.is_test or payload.amount < value.donation_min_amount:
        return None
    match = _TAG.match(payload.text)
    if not match:
        return None
    effect = match[1].lower()
    body = payload.text[match.end():].strip()
    if effect == 'note':
        body = note_text(body[:NOTE_LIMIT])
        if not body:
            return None
    return {'effect': effect, 'source': 'donation', 'filtered': has_filters(filters)}, body, value.cooldown_seconds


def needs_note_review(item):
    action = item.get('_avatar_interaction') or {}
    return action.get('effect') == 'note' and not action.get('filtered')


def public_interaction(store, item):
    action = item.get('_avatar_interaction') or {}
    effect = action.get('effect')
    source = action.get('source')
    if effect not in EFFECT_NAMES or item.get('is_test') or item.get('_avatar_interaction_sent'):
        return None
    value = settings(store)
    if not value.enabled:
        return None
    if source == 'donation':
        if not value.donation_enabled or item['amount'] < value.donation_min_amount:
            return None
    elif source == 'channel_points':
        if value.twitch_rewards.get(action.get('reward_id')) != effect:
            return None
    else:
        return None
    text = ''
    if effect == 'note':
        if needs_note_review(item) and item.get('reviewed_by') not in ('human', 'llm'):
            return None
        text = note_text(item['text'], from_points=source == 'channel_points')
        if not text:
            return None
    interaction = {'id': item['id'], 'effect': effect, 'text': text, 'source': source}
    if effect in OUTFIT_NAMES:
        interaction['duration_seconds'] = value.outfit_seconds
    return interaction


def offer_reward(queue, event):
    """Accept an authenticated Twitch event once, with zero financial or voice effects."""
    from .live_queue import OFF_REVIEW_REASON, retained_alerts, timestamp

    if event.get('platform') != 'twitch' or str(event.get('redemption_status', '')).lower() not in ('fulfilled', 'unfulfilled'):
        return None
    store = queue.store
    value = settings(store)
    reward_id = event.get('reward_id')
    effect = value.twitch_rewards.get(reward_id) if value.enabled else None
    if not effect or not event.get('id') or not event.get('channel_id'):
        return None
    ledger_key = ':'.join(('twitch', str(event['channel_id']), str(event['id'])))
    filters = ModerationSettings.model_validate(store.data.get('live_settings') or {})
    text = EFFECT_NAMES[effect]
    if effect == 'note':
        text = note_text(event.get('text'), from_points=True)
        if text:
            try:
                text = note_text(filtered_text(text, filters), from_points=True)
            except ValueError:
                text = None
        if not text:
            observe(store, category='stream', event='avatar_reward_note_blocked', level='warning',
                    message='A Facecast reward note was blocked or did not contain up to five letters.')
            return None
    protected_by_filter = has_filters(filters)
    mode = queue.settings.review_mode if effect == 'note' else 'off'
    if effect == 'note' and not protected_by_filter and mode == 'off':
        mode = 'manual'
    item = {'id': new_id(), 'kind': QUEUE_KIND, 'text': text, 'user': ' '.join(str(event.get('user') or 'Viewer').split())[:80],
            'is_test': False, 'amount': 0, 'currency': 'USD', 'profile_id': None, 'spoken_text': '', 'created_at': timestamp(),
            'source': 'twitch', 'appearance': {'exit_animation': 'none'}, 'display_seconds': 4,
            'cooldown_seconds': value.cooldown_seconds, 'reviewed_by': None,
            'status': {'llm': 'reviewing', 'manual': 'held', 'off': 'queued'}[mode],
            'review_reason': {'llm': 'Waiting for local language review.',
                              'manual': 'Approve this Facecast note before it appears.', 'off': OFF_REVIEW_REASON}[mode],
            '_avatar_interaction': {'effect': effect, 'source': 'channel_points', 'reward_id': reward_id,
                                    'filtered': protected_by_filter}}
    viewer_id = event.get('user_id')
    if isinstance(viewer_id, str) and re.fullmatch(r'[A-Za-z0-9_:-]{1,128}', viewer_id):
        item['_facecast_viewer_id'] = viewer_id
    with store.lock:
        old_ledger = store.data.get(REWARD_LEDGER, {})
        if ledger_key in old_ledger or not queue.capacity(item):
            return None
        old_alerts = store.data['live_alerts']
        store.data[REWARD_LEDGER] = dict(list({**old_ledger, ledger_key: item['id']}.items())[-1000:])
        store.data['live_alerts'] = retained_alerts([*old_alerts, item])
        try:
            store.save()
        except OSError:
            store.data[REWARD_LEDGER] = old_ledger
            store.data['live_alerts'] = old_alerts
            observe(store, category='stream', event='avatar_reward_storage_failed', level='warning',
                    message='A Facecast reward could not be queued. Check local workspace storage.')
            return None
    queue.wake()
    return item


def _local_request(request, *, changing=False):
    if not desktop(request) or changing and request.headers.get('x-mymio-launchpad') != '1':
        raise HTTPException(403, 'Open Facecast through Mymio Live on this computer to manage viewer interactions.')


@router.get('/settings')
async def read_settings(request: Request, response: Response):
    _local_request(request)
    response.headers[EFFECTS_HEADER] = ','.join(EFFECT_NAMES)
    return settings(request.app.state.store)


@router.put('/settings')
async def save_settings(payload: InteractionSettings, request: Request, response: Response):
    _local_request(request, changing=True)
    store = request.app.state.store
    with store.lock:
        previous = store.data.get(SETTINGS_KEY)
        store.data[SETTINGS_KEY] = payload.model_dump(mode='json')
        try:
            store.save()
        except OSError as error:
            if previous is None:
                store.data.pop(SETTINGS_KEY, None)
            else:
                store.data[SETTINGS_KEY] = previous
            raise HTTPException(503, 'Facecast settings could not be saved. Check local workspace storage.') from error
    await request.app.state.events.publish({'type': 'avatar_interaction_settings', 'enabled': payload.enabled})
    await request.app.state.chatbot_live.refresh_listeners()
    request.app.state.live_queue.wake()
    response.headers[EFFECTS_HEADER] = ','.join(EFFECT_NAMES)
    return payload


def _test_interaction(payload):
    text = ''
    if payload.effect == 'note':
        text = note_text(payload.text or 'Hello, stream!')
        if text is None:
            raise HTTPException(422, 'Enter a note with up to 120 visible characters.')
    return {'id': new_id(), 'effect': payload.effect, 'text': text, 'source': 'test'}


async def dispatch_recipe_effect(state, effect):
    value = settings(state.store)
    if not value.enabled:
        raise HTTPException(409, 'Enable viewer interactions in Facecast to play this prop.')
    if effect not in EFFECT_NAMES or effect == 'note':
        raise HTTPException(422, 'Choose a built-in Facecast prop. Viewer notes use the moderated alert queue.')
    item = {'id':new_id(), 'effect':effect, 'text':'', 'source':'recipe'}
    if effect in OUTFIT_NAMES:
        item['duration_seconds'] = value.outfit_seconds
    await state.events.publish({'type':'avatar_interaction','interaction':item})
    return item


@router.post('/test')
async def private_test(payload: InteractionPreview, request: Request):
    _local_request(request, changing=True)
    return _test_interaction(payload)


@router.post('/obs-preview')
async def obs_preview(payload: InteractionPreview, request: Request, facecast_version: Literal['1', '2'] = '1'):
    _local_request(request, changing=True)
    interaction = _test_interaction(payload)
    event = {'type': 'avatar_interaction_preview', 'interaction': interaction}
    if facecast_version == '2':
        event['facecast_version'] = 2
    await request.app.state.events.publish(event)
    return interaction

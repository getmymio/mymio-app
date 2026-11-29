"""Local countdown control and the small public values used by OBS widgets."""
from heapq import nlargest
from time import time
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .launchpad_network import desktop_request
from .live_supporter import is_test_donation


router = APIRouter(prefix='/api/streamer/countdown', tags=['Stream countdown'])
COUNTDOWN_KEY = 'stream_widget_countdown'
ACTIVITY_LIMITS = frozenset({'3', '5', '8'})
_DEFAULT = {'title': 'Starting soon', 'finish_text': 'We’re live!', 'duration_seconds': 300,
            'ends_at_ms': None, 'paused_ms': None, 'revision': 0}


class CountdownDesign(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, str_strip_whitespace=True)
    revision: int = Field(ge=0)
    title: str = Field(min_length=1, max_length=80)
    finish_text: str = Field(min_length=1, max_length=80)
    duration_seconds: int = Field(ge=5, le=14400)

    @field_validator('title', 'finish_text')
    @classmethod
    def visible_text(cls, value):
        if any(not char.isprintable() for char in value):
            raise ValueError('Use one line of visible text.')
        return value


def countdown_value(store):
    return {**_DEFAULT, **(store.data.get(COUNTDOWN_KEY) or {})}


def countdown_snapshot(store):
    return {'countdown': countdown_value(store)}


def _activity_text(value, length):
    return ' '.join(''.join(c if c.isprintable() else ' ' for c in value).split())[:length] if isinstance(value, str) else ''


def activity_snapshot(store, limit: str):
    from .launchpad_activity import _stamp

    activity = [{key: row[key] for key in ('id', 'kind', 'platform', 'user', 'amount', 'currency', 'created_at') if key in row}
                for row in store.data.get('launchpad_activity_history', ()) if row.get('user') and row.get('created_at')]
    # Only show genuine completed donations. Provider feed messages and moderation
    # text never enter this public projection.
    for item in store.data.get('donations', ()):
        if (item.get('kind', 'donation') != 'donation' or item.get('status', 'delivered') != 'delivered'
                or is_test_donation(item) or not item.get('user') or not item.get('id') or not item.get('created_at')):
            continue
        activity.append({'id': 'donation-' + item['id'], 'kind': 'tip', 'platform': item.get('source') or 'local',
                         'user': item['user'], 'amount': item.get('amount'), 'currency': item.get('currency'),
                         'created_at': _stamp(item.get('delivered_at') or item['created_at'], '1970-01-01T00:00:00+00:00')})
    recent = nlargest(int(limit), activity, key=lambda row: row['created_at'])
    return {'activity': [{**row, 'user': _activity_text(row['user'], 80)} for row in recent]}


def _store_countdown(store, current, changed):
    previous = store.data.get(COUNTDOWN_KEY)
    updated = {**current, **changed, 'revision': current['revision'] + 1}
    store.data[COUNTDOWN_KEY] = updated
    try:
        store.save()
    except OSError:
        if previous is None:
            store.data.pop(COUNTDOWN_KEY, None)
        else:
            store.data[COUNTDOWN_KEY] = previous
        raise HTTPException(503, 'Mymio could not save the countdown. Check the data folder.') from None
    return updated


def _desk(request, changing=False):
    desktop_request(request, changing=changing)
    origin = request.headers.get('origin')
    if origin is not None and origin not in request.app.state.allowed_origins:
        raise HTTPException(403, 'Open the countdown in Mymio Live.')


def control_countdown(app, action):
    store = app.state.store
    now = int(time() * 1000)
    with store.lock:
        current = countdown_value(store)
        deadline = current['ends_at_ms']
        paused = current['paused_ms']
        running = deadline is not None and deadline > now
        if action == 'start' and not running and paused is None:
            changed = {'ends_at_ms': now + current['duration_seconds'] * 1000, 'paused_ms': None}
            message = 'Countdown started.'
        elif action == 'pause' and running:
            changed = {'ends_at_ms': None, 'paused_ms': deadline - now}
            message = 'Countdown paused.'
        elif action == 'resume' and paused is not None:
            changed = {'ends_at_ms': now + paused, 'paused_ms': None}
            message = 'Countdown resumed.'
        elif action == 'reset':
            changed = {'ends_at_ms': None, 'paused_ms': None}
            message = 'Countdown reset.'
        else:
            raise HTTPException(409, 'This countdown is already running or this control is unavailable in its current state.')
        updated = _store_countdown(store, current, changed)
    app.state.events.widgets.refresh('countdown')
    return {'message': message, 'countdown': updated}


@router.get('')
async def get_countdown(request: Request):
    _desk(request)
    return {'countdown': countdown_value(request.app.state.store)}


@router.put('')
async def save_countdown(payload: CountdownDesign, request: Request):
    _desk(request, True)
    store = request.app.state.store
    with store.lock:
        current = countdown_value(store)
        if current['revision'] != payload.revision:
            raise HTTPException(409, 'The countdown changed in another window. Reload before saving.')
        if current['paused_ms'] is not None or (current['ends_at_ms'] or 0) > int(time() * 1000):
            raise HTTPException(409, 'Reset the countdown before changing its design or duration.')
        updated = _store_countdown(store, current, {**payload.model_dump(exclude={'revision'}), 'ends_at_ms': None})
    request.app.state.events.widgets.refresh('countdown')
    return {'message': 'Countdown settings saved.', 'countdown': updated}


@router.post('/{action}')
async def countdown_action(action: Literal['start', 'pause', 'resume', 'reset'], request: Request):
    _desk(request, True)
    return control_countdown(request.app, action)

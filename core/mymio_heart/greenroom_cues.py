"""Test signals sent only to the separate, loopback Greenroom browser source."""

import asyncio
import time
from datetime import datetime, timezone
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, ConfigDict, Field

from .alert_sounds import public_sound
from .launchpad_network import desktop
from .overlay_soundtrack import INTRO_LIBRARY, find_sound, resolve_soundtrack
from .schemas import LiveAppearance, LiveSettings

router = APIRouter(tags=['Greenroom cues'])


class CueInput(BaseModel):
    model_config = ConfigDict(extra='forbid')

    kind: Literal['donation', 'chat', 'sound']
    amount: float = Field(default=10, ge=0, le=1000000, allow_inf_nan=False)
    currency: Literal['USD', 'EUR', 'GBP', 'PLN', 'SEK'] = 'USD'


def donation_cue(data, payload, identifier):
    rules = LiveSettings.model_validate(data.get('live_settings') or {})
    rule = next((entry for entry in sorted(rules.rules, key=lambda entry: entry.min_amount, reverse=True)
                 if entry.min_amount <= payload.amount and not entry.command and not entry.tier), None)
    preset_id = (rule.appearance_id if rule else None) or rules.default_appearance_id
    preset = next((entry for entry in rules.appearances if entry.id == preset_id), None)
    appearance = (preset.appearance if preset else LiveAppearance.model_validate(data.get('live_appearance') or {})).model_dump()
    explicit = rule is not None and rule.sound_mode in ('custom', 'none')
    intro_id = (rule.sound_id if rule.sound_mode == 'custom' else None) if explicit else rules.alert_sound_id
    intro, _ = resolve_soundtrack(data, appearance, 'donation', find_sound(data, INTRO_LIBRARY, intro_id), explicit)
    display_seconds = (rule.display_seconds if rule else None) or (data.get('live_queue_settings') or {}).get('display_seconds', 8)
    created_at = datetime.now(timezone.utc).isoformat()
    return {'id': identifier, 'kind': 'donation', 'user': 'Greenroom test', 'amount': payload.amount,
            'currency': payload.currency, 'text': 'This is a private rehearsal alert.', 'profile_id': None,
            'appearance': appearance, 'alert_sound': public_sound(intro) if intro else None,
            'display_seconds': display_seconds, 'created_at': created_at, 'delivered_at': created_at}


class GreenroomCues:
    def __init__(self, state):
        self.state = state
        self.sources = set()
        self.latest = None
        self.rate_lock = asyncio.Lock()

    async def send(self, payload):
        async with self.rate_lock:
            if not self.sources:
                raise HTTPException(409, 'Add the Greenroom browser source to the active scene in OBS first.')
            if self.latest and time.monotonic() - self.latest['created'] < .75:
                raise HTTPException(429, 'Give the previous cue a moment to appear.')
            rehearsal_id = await self.state.greenroom.active_rehearsal_id()
            if not rehearsal_id or self.state.greenroom.owned_rehearsal_id() != rehearsal_id:
                raise HTTPException(409, 'Start a private Greenroom recording while OBS is off air.')
            identifier = uuid4().hex
            donation = donation_cue(self.state.store.data, payload, identifier) if payload.kind == 'donation' else None
            duration = min(20, max(donation['display_seconds'], (donation['alert_sound'] or {}).get('duration', 0))) if donation else 5
            self.latest = {'id': identifier, 'kind': payload.kind, 'duration': duration, 'donation': donation,
                           'created': time.monotonic(), 'rehearsal': rehearsal_id}

    async def stream(self, ws):
        await ws.accept()
        self.sources.add(ws)
        cursor = self.latest['id'] if self.latest else None
        playing = None
        ping = 0.0
        try:
            while True:
                now = time.monotonic()
                owned = self.state.greenroom.owned_rehearsal_id()
                item = self.latest
                current = (item if item and owned == item['rehearsal'] and now - item['created'] < item['duration'] else None)
                if item and not current:
                    self.latest = None
                if current and current['id'] != cursor:
                    playing = cursor = current['id']
                    await ws.send_json({key: current[key] for key in ('id', 'kind', 'duration', 'donation')})
                    ping = now
                elif playing and (not current or current['id'] != playing):
                    playing = None
                    await ws.send_json({'kind': 'clear'})
                    ping = now
                elif now - ping >= (1 if playing else 10):
                    await ws.send_json({'kind': 'heartbeat'})
                    ping = now
                try:
                    message = await asyncio.wait_for(ws.receive(), timeout=.3 if owned else .75)
                except TimeoutError:
                    continue
                if message['type'] == 'websocket.disconnect':
                    break
        except (WebSocketDisconnect, OSError):
            pass
        finally:
            self.sources.discard(ws)


@router.get('/api/greenroom/source')
async def source_status(request: Request, response: Response):
    if not desktop(request):
        raise HTTPException(403, 'Open Greenroom on the computer running OBS.')
    response.headers['Cache-Control'] = 'no-store'
    return {'connected': bool(request.app.state.greenroom_cues.sources)}


@router.post('/api/greenroom/cues', status_code=202)
async def send_cue(payload: CueInput, request: Request):
    if not desktop(request) or request.headers.get('x-mymio-greenroom') != '1':
        raise HTTPException(403, 'Send a cue from Greenroom on the computer running OBS.')
    await request.app.state.greenroom_cues.send(payload)
    return {'sent': True}


@router.websocket('/ws/greenroom-source')
async def rehearsal_source(ws: WebSocket):
    if not desktop(ws) or ws.headers.get('origin') not in ws.app.state.allowed_origins:
        await ws.close(code=1008)
        return
    await ws.app.state.greenroom_cues.stream(ws)

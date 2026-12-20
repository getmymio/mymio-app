"""Local microphone captions, speech receipts and explicit spoken actions for Live."""
from __future__ import annotations

import re
from pathlib import Path
from time import monotonic
from typing import Literal
from unicodedata import normalize

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import Field, model_validator

from .launchpad_network import desktop
from .show_highlights import mark_show_highlight
from .stream_intelligence import Strict, commit

router = APIRouter(prefix='/api/production/captions', tags=['Live captions'])
KEY = 'live_captions'
ASSETS = Path(__file__).with_name('guest_assets')
OUTPUT = '/api/production/captions/output'
LANGUAGES = Literal['auto', 'en', 'pl', 'de', 'fr', 'it', 'sv', 'es']
ACTION = Literal['mark_highlight', 'queue_replay', 'next_cue', 'previous_cue', 'clear_captions']
CUE_SHORTCUTS = {'next_cue', 'previous_cue'}
NO_CACHE = {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}


def tokens(value):
    return tuple(re.findall(r'[^\W_]+', normalize('NFKC', value).casefold()))


class Shortcut(Strict):
    phrase: str = Field(min_length=3, max_length=70)
    action: ACTION
    enabled: bool = True


class Settings(Strict):
    microphone: bool = False
    alerts: bool = False
    shortcuts_enabled: bool = False
    language: LANGUAGES = 'auto'
    position: Literal['top', 'bottom'] = 'bottom'
    shortcuts: list[Shortcut] = Field(default_factory=list, max_length=12)

    @model_validator(mode='after')
    def distinct_shortcuts(self):
        phrases = [tokens(row.phrase) for row in self.shortcuts]
        if any(not 2 <= len(words) <= 9 for words in phrases):
            raise ValueError('Use two to nine words for each complete shortcut phrase.')
        if len(set(phrases)) != len(phrases):
            raise ValueError('Give each shortcut a different phrase.')
        return self


def caption_pages(text, width=78):
    """Fit two readable lines and omit acting and sound directions."""
    spoken = re.sub(r'\[[^]\r\n]{1,100}\]', ' ', text)
    pages, line = [], ''
    for word in spoken.split():
        word = word[:width]
        if line and len(line) + len(word) >= width:
            pages.append(line)
            line = word
        else:
            line = f'{line} {word}' if line else word
    if line:
        pages.append(line)
    return tuple(pages[:160])


class LiveCaptions:
    def __init__(self, state, *, production_shortcuts=True):
        self.state = state
        self.production_shortcuts = production_shortcuts
        self.settings = Settings.model_validate(state.store.data.get(KEY, {}))
        self.legacy_cues = [shortcut for shortcut in self.settings.shortcuts if shortcut.action in CUE_SHORTCUTS]
        if not production_shortcuts:
            self.settings = self.settings.model_copy(update={'shortcuts': [
                shortcut for shortcut in self.settings.shortcuts if shortcut.action not in CUE_SHORTCUTS]})
        self.microphone = None
        self.donation = None
        self.playback = None
        self.cooldown = 0.
        self.privacy_epoch = 0

    @property
    def private(self):
        return bool(getattr(getattr(self.state, 'obs_audio_mixer', None), 'privacy_active', False))

    def privacy_changed(self):
        self.privacy_epoch += 1
        self.donation = self.microphone = None

    def configure(self, settings):
        if not self.production_shortcuts and any(shortcut.action in CUE_SHORTCUTS for shortcut in settings.shortcuts):
            raise HTTPException(410, 'Use Lyv! to control show cues. Choose a caption or video action here.')
        with self.state.store.lock:
            changes = {KEY: settings.model_dump()}
            if not self.production_shortcuts and self.legacy_cues:
                changes['legacy_live_caption_cue_shortcuts'] = [shortcut.model_dump() for shortcut in self.legacy_cues]
            commit(self.state.store, **changes)
        self.settings = settings
        if not settings.microphone:
            self.microphone = None
        if not settings.alerts:
            self.donation = None

    def observe_playback(self, receipt, item):
        # Only the paired OBS Browser Source can attest that the voice is playing.
        key = (receipt.alert_id, receipt.delivery)
        if receipt.state in ('ended', 'failed') or receipt.muted:
            if self.playback and self.playback[0] == key:
                self.playback = (key, monotonic() + .75)
            if self.donation and self.donation['key'] == key:
                self.donation = None
            return
        if receipt.state != 'playing' or self.private:
            return
        prepared = item.get('spoken_text')
        if not isinstance(prepared, str):
            prepared = item.get('text') or ''
        duration = (item.get('_audio_timing') or {}).get('audio_seconds')
        if not isinstance(duration, (float, int)) or duration <= 0:
            duration = len(prepared.split()) / 2.65
        duration = min(600., max(1., duration))
        if not self.playback or self.playback[0] != key:
            self.playback = (key, monotonic() + duration + .75)
        if not self.settings.alerts or self.donation and self.donation['key'] == key:
            return
        pages = caption_pages(prepared)
        if pages:
            self.donation = {'key': key, 'at': monotonic(), 'duration': duration, 'pages': pages}

    def snapshot(self):
        position = self.settings.position
        if self.private:
            return {'text': '', 'kind': None, 'position': position}
        now = monotonic()
        if self.settings.alerts and self.donation:
            row = self.donation
            elapsed = now - row['at']
            if elapsed < row['duration'] + .5:
                pages = row['pages']
                index = min(len(pages) - 1, int(elapsed / row['duration'] * len(pages)))
                return {'text': pages[index], 'kind': 'alert', 'position': position}
        if self.settings.microphone and self.microphone and self.microphone[1] > now:
            return {'text': self.microphone[0], 'kind': 'microphone', 'position': position}
        return {'text': '', 'kind': None, 'position': position}

    async def heard(self, text, *, confident, delay, privacy_epoch):
        if self.private or privacy_epoch != self.privacy_epoch or not text.strip():
            return None
        settings = self.settings
        shortcut = next((row for row in settings.shortcuts if row.enabled and tokens(row.phrase) == tokens(text)), None)
        if shortcut and settings.shortcuts_enabled and confident:
            # A synthetic voice playing through desktop speakers must not become an operator.
            if (monotonic() < self.cooldown or delay > 5 or
                    self.playback and monotonic() - delay - .8 < self.playback[1]):
                return None
            self.cooldown = monotonic() + 5.
            if shortcut.action == 'queue_replay':
                await self.state.production_replay.queue_capture()
                return 'OBS replay capture queued.'
            if shortcut.action == 'mark_highlight':
                await mark_show_highlight(self.state, title='Spoken highlight', kind='voice', recognition_delay=delay)
                return 'Highlight marked.'
            if shortcut.action in CUE_SHORTCUTS:
                return await self.state.cue_cards.advance(1 if shortcut.action == 'next_cue' else -1)
            self.donation = self.microphone = None
            return 'Live captions cleared.'
        if settings.microphone:
            pages = caption_pages(text, width=100)
            self.microphone = ('\n'.join(pages[:2]), monotonic() + 4.) if pages else None
        return None


def service(request, write=False):
    if not desktop(request) or write and request.headers.get('x-mymio-production-tools') != '1':
        raise HTTPException(403, 'Open the Live production workspace on this computer.')
    return request.app.state.live_captions


def settings_response(captions):
    from .playback_receipts import source_config
    return JSONResponse({'settings': captions.settings.model_dump(), 'output': OUTPUT,
                         'alerts_paired': bool(source_config(captions.state.store))}, headers=NO_CACHE)


@router.get('')
def get_settings(request: Request):
    return settings_response(service(request))


@router.put('')
async def put_settings(payload: Settings, request: Request):
    captions = service(request, True)
    captions.configure(payload)
    return settings_response(captions)


@router.post('/clear')
async def clear_captions(request: Request):
    service(request, True).privacy_changed()
    return {'cleared': True}


@router.get('/output')
async def output(request: Request):
    service(request)
    return FileResponse(ASSETS / 'live-captions.html', headers=NO_CACHE)


@router.get('/output/state')
async def output_state(request: Request):
    return JSONResponse(service(request).snapshot(), headers=NO_CACHE)


@router.get('/assets/{filename}')
async def asset(filename: Literal['live-captions.js', 'live-captions.css'], request: Request):
    service(request)
    return FileResponse(ASSETS / filename, headers=NO_CACHE)

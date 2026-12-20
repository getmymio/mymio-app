"""Song prompt editing shares the installed Akustia music formatter with Remix."""

import asyncio
from collections import OrderedDict
import hashlib
import json
import re
from threading import Event
from typing import Annotated, Literal, get_args
import unicodedata

from fastapi import HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

SongLanguage = Literal['en', 'pl', 'de', 'fr', 'it', 'sv', 'es']
LANGUAGES = {'en': 'English', 'pl': 'Polish', 'de': 'German', 'fr': 'French', 'it': 'Italian',
             'sv': 'Swedish', 'es': 'Spanish'}
SETUP_URL = '/live/akustia/'
EXPAND_MODES = frozenset({'ace_expand', 'creative_expand'})
FORMAT_MODES = EXPAND_MODES | {'ace_format'}


def _key(text: str) -> str:
    return ' '.join(unicodedata.normalize('NFKC', text).casefold().split())


class MusicalControls(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    bpm: Annotated[int, Field(strict=True, ge=30, le=300)] | None = None
    key_scale: Annotated[str, Field(max_length=24)] | None = None
    time_signature: Annotated[int | str, Field(union_mode='left_to_right')] | None = None
    duration_seconds: Annotated[float, Field(strict=True, ge=.25, le=600)] | None = None
    language: Literal['auto', SongLanguage] | None = None
    sections: Annotated[list[Annotated[str, Field(max_length=30)]], Field(max_length=32)] | None = None


class SongPromptRefinement(BaseModel):
    model_config = ConfigDict(extra='forbid', str_strip_whitespace=True)
    rewrite_mode: Literal['ace_format', 'ace_expand', 'creative_expand'] = 'ace_format'
    seed: Annotated[int, Field(strict=True, ge=0, le=2**31 - 1)] | None = None
    topic: str = Field(default='', max_length=360)
    language: SongLanguage | None = None
    genres: list[Annotated[str, Field(min_length=1, max_length=120)]] = Field(default_factory=list, max_length=5)
    prompt: str = Field(default='', max_length=1200)
    workflow: Literal['music', 'vocals', 'cover', 'mashup', 'repaint', 'vocal2bgm'] = 'music'
    instrumental: bool = Field(default=False, strict=True)
    lyrics: str = Field(default='', max_length=6000)
    musical: MusicalControls = Field(default_factory=MusicalControls)

    @field_validator('genres')
    @classmethod
    def unique_genres(cls, genres: list[str]) -> list[str]:
        if len({_key(name) for name in genres}) != len(genres):
            raise ValueError('Choose each genre only once.')
        return genres

    @model_validator(mode='after')
    def has_description(self):
        if self.lyrics and not self.instrumental and self.workflow != 'vocal2bgm':
            return self
        if not self.prompt and not (self.topic and (self.genres or self.workflow == 'repaint')):
            raise ValueError('Enter a music description or choose a topic and genre.')
        return self


def refinement_status(runtime) -> dict:
    check = getattr(getattr(runtime, 'engines', None), 'formatter_available', None)
    ready = bool(check and check())
    status = {'ready': ready, 'model': None, 'setup_url': SETUP_URL,
              'reason': None if ready else 'model_unavailable'}
    return {**status, 'languages': {code: dict(status) for code in get_args(SongLanguage)}}


def _caption_context(prompt, workflow, instrumental):
    if workflow == 'vocal2bgm':
        return 'Instrumental accompaniment for an existing vocal. ' + prompt
    if instrumental and '[instrumental]' not in prompt.casefold():
        return 'Instrumental. ' + prompt
    return prompt


def _instrumental(workflow, instrumental, lyrics):
    return instrumental or workflow == 'vocal2bgm' or lyrics.strip().casefold() == '[instrumental]'


async def _format(request, runtime, prompt, lyrics, musical, *, mode, workflow, seed=None, interactive=True):
    """Serialize CPU workers and stop the child process if the requester leaves."""
    extension = request.app.state.akustia
    engines = getattr(runtime, 'engines', None)
    expand = mode in EXPAND_MODES and not _instrumental(workflow, False, lyrics)
    # Older extensions only know how to format a caption. Keep their saved
    # creative_expand requests usable without mislabelling the response.
    if mode == 'creative_expand' and not hasattr(engines, 'expand_music_prompt'):
        expand = False
    formatter = getattr(engines, 'expand_music_prompt' if expand else 'rewrite_music_caption', None)
    if expand:
        musical = {**musical, '_workflow': workflow}
    if seed is not None:
        musical = {**musical, '_rewrite_seed': seed}
    key = hashlib.sha256(json.dumps([expand, workflow, prompt, lyrics, musical], sort_keys=True).encode()).digest()
    stop = Event()
    try:
        async with asyncio.timeout(600 if expand else 170), extension.caption_lock:
            if not formatter or not (await asyncio.to_thread(refinement_status, runtime))['ready']:
                raise HTTPException(409, 'Install prompt improvement from Akustia music setup first.')
            cache = getattr(runtime, '_formatted_briefs', None)
            if cache is None:
                cache = runtime._formatted_briefs = OrderedDict()
            if key in cache:
                cache.move_to_end(key)
                return cache[key]
            music_busy = getattr(engines, 'music_busy', None)
            if interactive and music_busy and music_busy():
                raise HTTPException(429, 'The music engine is busy. Retry when the current generation finishes.')
            busy = getattr(runtime, 'foreground_busy', None)
            while busy and busy():
                if await request.is_disconnected():
                    raise HTTPException(499, 'Prompt improvement cancelled.')
                await asyncio.sleep(.25)
            worker = asyncio.create_task(asyncio.to_thread(formatter, prompt, lyrics, musical, stop))
            try:
                while not worker.done():
                    if await request.is_disconnected():
                        raise HTTPException(499, 'Prompt improvement cancelled.')
                    await asyncio.wait((worker,), timeout=.25)
                result = worker.result()
            finally:
                stop.set()
                await asyncio.gather(asyncio.shield(worker), return_exceptions=True)
            caption = result.get('caption') if isinstance(result, dict) else None
            if not isinstance(caption, str) or not caption.strip() or len(caption) > 1200:
                raise HTTPException(502, 'The formatter returned no usable description. Your prompt is unchanged.')
            if expand:
                words = result.get('lyrics')
                if (not isinstance(words, str) or len(words) > 6000 or
                        not any(c.isalnum() for c in re.sub(r'\[[^\]\r\n]*\]', '', words))):
                    raise HTTPException(502, 'No usable lyrics came back. Your description and lyrics are unchanged.')
            elif 'lyrics' in result:
                result = {k: v for k, v in result.items() if k != 'lyrics'}
            cache[key] = result
            if len(cache) > 24:
                cache.popitem(last=False)
            return result
    except TimeoutError:
        raise HTTPException(504, 'Prompt improvement timed out. Your prompt is unchanged.') from None
    except (ValueError, OSError, RuntimeError) as error:
        reason = getattr(error, 'reason', None)
        if reason == 'timeout':
            raise HTTPException(504, 'Prompt improvement timed out. Your prompt is unchanged.') from None
        detail = {
            'memory': 'Free some memory and try again.',
            'dependency': 'Repair prompt improvement in Akustia setup.',
            'lyrics_invalid': 'The writer could not finish the lyrics. Try a shorter description.',
            'format_invalid': 'Try a shorter description.',
            'io': 'Check free disk space and access to the Akustia folder.',
        }.get(reason, 'The local music formatter failed.')
        raise HTTPException(502, f'{detail} Your prompt is unchanged.') from None


async def refine_song_prompt(request: Request, value: SongPromptRefinement) -> dict:
    runtime = await request.app.state.akustia.ensure_runtime()
    musical = value.musical.model_dump(exclude_none=True)
    instrumental = _instrumental(value.workflow, value.instrumental, value.lyrics)
    language = value.language or musical.get('language')
    anchors = [style if i == 0 else f'{style} influence' for i, style in enumerate(value.genres)]
    if language in LANGUAGES and not instrumental:
        musical['language'] = language
        anchors.append(f'{LANGUAGES[language]} vocals')
    if value.topic:
        anchors.append(value.topic if instrumental or value.workflow == 'repaint' else 'lyrical theme: ' + value.topic)
    brief = value.prompt or ', '.join(anchors)
    missing = [item for item in anchors if _key(item) not in _key(brief)]
    if missing:
        brief = ', '.join([*missing, brief])
    prompt = _caption_context(brief, value.workflow, instrumental)
    result = await _format(request, runtime, prompt, '[Instrumental]' if instrumental else value.lyrics, musical,
                           mode=value.rewrite_mode, workflow=value.workflow, seed=value.seed)
    # Keep ordered genre choices and the literal topic visible even if the formatter paraphrased them.
    caption = result['caption'].strip()
    # Keep the primary style first if only some genres were recognised.
    genres = anchors[:len(value.genres)]
    position = 0
    for style in value.genres:
        found = _key(caption).find(_key(style), position)
        if found == -1:
            break
        position = found + len(_key(style))
    else:
        genres = []
    additional = [item for item in anchors[len(value.genres):] if _key(item) not in _key(caption)]
    prefix = ', '.join([*genres, *additional])
    if prefix:
        available = 1200 - len(prefix) - 2
        if available < 1:
            raise HTTPException(422, 'Shorten the topic or genre descriptions and try again.')
        if len(caption) > available:
            caption = caption[:available].rsplit(' ', 1)[0].rstrip(' ,.')
        caption = prefix + '. ' + caption
    tags = list(value.genres)
    seen = {_key(item) for item in tags}
    for tag in result.get('tags', []):
        if isinstance(tag, str) and _key(tag) not in seen:
            tags.append(tag)
            seen.add(_key(tag))
    return {**result, 'caption': caption, 'tags': tags[:16]}


async def rewrite_input(request, workflow, prompt, lyrics, options, runtime, *, prepared=None,
                        instrumental=False, settings=None, interactive=False):
    if options.get('approved_preview') or options.get('rewrite_mode') not in FORMAT_MODES:
        return None
    if not isinstance(prompt, str) or not isinstance(lyrics, str) or len(prompt) > 1200 or len(lyrics) > 6000:
        return None
    musical = dict((prepared or {}).get('metadata') or {})
    # Draft headings describe what exists so far. Only a deliberately chosen
    # arrangement should constrain the new verse/chorus sequence.
    if (prepared or {}).get('provenance', {}).get('sections') == 'lyrics':
        musical.pop('sections', None)
    musical.update({key: value for key, value in (options.get('musical') or {}).items()
                    if value not in (None, '', 'auto', [])})
    # A repaint's full source duration must never turn a short patch into a whole song.
    if workflow == 'repaint' and settings:
        start, end = settings.get('start_time'), settings.get('end_time')
        if type(start) in (float, int) and type(end) in (float, int) and end > start:
            musical['duration_seconds'] = end - start
    instrumental = _instrumental(workflow, instrumental, lyrics)
    try:
        return await _format(request, runtime, _caption_context(prompt, workflow, instrumental),
                             '[Instrumental]' if instrumental else lyrics, musical,
                             mode=options['rewrite_mode'], workflow=workflow, interactive=interactive,
                             seed=(options.get('inference') or {}).get('seed'))
    except HTTPException as error:
        if error.status_code not in (409, 502, 504):
            raise
        # The preparation receipt marks the fallback. The user's prompt remains usable.
        return None

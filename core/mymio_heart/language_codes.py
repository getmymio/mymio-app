"""Canonical IDs at boundaries between voice metadata and model consumers."""
from functools import lru_cache
import re

_ALIASES = {'eng': 'en', 'pol': 'pl', 'deu': 'de', 'ger': 'de', 'fra': 'fr',
            'fre': 'fr', 'ita': 'it', 'swe': 'sv', 'spa': 'es'}

WHISPER_LANGUAGE_CODES = frozenset(
    'en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur hr bg lt la mi ml cy sk te '
    'fa lv bn sr az sl kn et mk br eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd gu am yi lo uz fo '
    'ht ps tk nn mt sa lb my bo tl mg as tt haw ln ha ba jw su'.split()
)


def primary_language(store):
    """The workspace's chosen language, if the setup preference has been saved."""
    value = store.data.get('primary_language')
    return value if value in ('en', 'pl', 'de', 'fr', 'it', 'sv', 'es') else None


def canonical_language_id(value):
    # Locale suffixes are not separate OmniVoice language IDs. Retain other
    # three-letter IDs: many are genuine languages, not aliases to truncate.
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?', value):
        return value
    base = value.split('-', 1)[0].casefold()
    return _ALIASES.get(base, base)


def whisper_language_id(value):
    """Resolve a supported code without importing a tokenizer or loading assets."""
    code = canonical_language_id(value)
    return code if isinstance(code, str) and code in WHISPER_LANGUAGE_CODES else None


@lru_cache(maxsize=1)
def _speech_languages():
    from .catalog import CATALOG
    return {alias.casefold(): code for entry in CATALOG
            for code, name in zip(entry['language_codes'], entry['languages'])
            for alias in (code, name)}


def speech_language_id(value):
    """Resolve OmniVoice metadata without importing the speech or ASR engines."""
    if not isinstance(value, str):
        return None
    code = canonical_language_id(value.strip())
    return _speech_languages().get(code.casefold())


def persona_reply_languages(base_language, custom_language):
    """Resolve review and speech separately when a custom label is unknown."""
    native = speech_language_id(custom_language)
    return native or custom_language or base_language, native or base_language


def generation_language(generation, reference):
    selected = ((generation or {}).get('language_id') or reference.get('language_id')
                or reference.get('language') or reference.get('_checkpoint_language'))
    # Preserve explicit unsupported choices for the native model's validation.
    return speech_language_id(selected) or canonical_language_id(selected)

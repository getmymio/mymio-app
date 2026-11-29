"""Read short, attributed background extracts from the Wikipedia Action API."""
from __future__ import annotations

import json
import math
import threading
import time
import unicodedata
from urllib.error import HTTPError
from urllib.parse import quote

from .bing_news import _LANGUAGE_WORDS, _retry_delay, _topic_matches, _topic_words
from .persona_public_sources import _read, _text


_LANGUAGES = frozenset({'en', 'pl', 'sv', 'fr', 'it', 'es', 'de'})
_MAX_BODY = 32 * 1024
_CANDIDATES = 4
_MAX_SOURCES = 2
_EXCERPT_CHARS = 380
_TIMEOUT = 2.0
_requests = threading.BoundedSemaphore(1)
_guard = threading.Lock()
_clock = time.monotonic
_blocked_until = 0.0


def _source_url(domain: str, title: str) -> str | None:
    if (not 1 <= len(title) <= 255 or not title.strip('.') or
            any(unicodedata.category(char) in {'Cc', 'Cf', 'Cs'} for char in title)):
        return None
    return f'https://{domain}/wiki/{quote(title.replace(" ", "_"), safe="()")}'


def _sources(pages: list, domain: str, language: str, query: str) -> list[dict]:
    filler = _topic_words(' '.join(_LANGUAGE_WORDS[language]))
    raw_terms = _topic_words(query)
    terms = raw_terms - filler or raw_terms
    if not terms:
        return []
    minimum = (len(terms) * 2 + 2) // 3
    ranked = {}
    for page in pages[:_CANDIDATES]:
        if not isinstance(page, dict) or page.get('ns') != 0 or page.get('missing'):
            continue
        properties = page.get('pageprops')
        if isinstance(properties, dict) and 'disambiguation' in properties:
            continue
        raw_title = page.get('title')
        if not isinstance(raw_title, str):
            continue
        url = _source_url(domain, raw_title)
        title = _text(raw_title, 180)
        excerpt = _text(page.get('extract'), _EXCERPT_CHARS)
        if not url or not title or not excerpt or url in ranked:
            continue
        title_words = _topic_words(title)
        overlap = _topic_matches(title_words | _topic_words(excerpt), terms, language)
        title_overlap = _topic_matches(title_words, terms, language)
        if overlap < minimum or title_overlap == 0:
            continue
        index = page.get('index')
        rank = index if type(index) is int and index > 0 else _CANDIDATES + 1
        exact_title = raw_terms == title_words
        score = (exact_title, title_overlap, overlap, -rank)
        ranked[url] = (score, {'provider': 'wikipedia', 'publisher': 'Wikipedia', 'title': title,
                               'url': url, 'published_at': None, 'excerpt': excerpt})
    ordered = sorted(ranked.values(), key=lambda result: result[0], reverse=True)
    # A direct article title supersedes related pages about that topic.
    limit = 1 if ordered and ordered[0][0][0] else _MAX_SOURCES
    return [row for _, row in ordered[:limit]]


def _cool_off(delay: float):
    global _blocked_until
    with _guard:
        _blocked_until = max(_blocked_until, _clock() + delay)


def fetch_sources(language: str, query: str, *, timeout: float = _TIMEOUT) -> list[dict]:
    """Send one anonymous request containing an already approved public topic."""
    if (language not in _LANGUAGES or not isinstance(query, str) or not 3 <= len(query) <= 128
            or not math.isfinite(timeout) or timeout <= 0):
        raise ValueError('Wikipedia requires a short public query, a supported language and a positive time limit.')
    if not _requests.acquire(blocking=False):
        raise ValueError('Wikipedia lookups are busy.')
    domain = f'{language}.wikipedia.org'
    params = {
        'action': 'query', 'generator': 'search', 'gsrsearch': query, 'gsrnamespace': 0,
        'gsrlimit': _CANDIDATES, 'prop': 'extracts|pageprops', 'ppprop': 'disambiguation',
        'exintro': 1, 'explaintext': 1, 'exchars': _EXCERPT_CHARS, 'exlimit': _CANDIDATES,
        'format': 'json', 'formatversion': 2, 'maxlag': 5,
    }
    try:
        with _guard:
            if _clock() < _blocked_until:
                raise ValueError('Wikipedia asked Mymio to pause.')
        data = _read(f'https://{domain}/w/api.php', params, timeout=min(timeout, _TIMEOUT),
                     types={'application/json'}, maximum=_MAX_BODY,
                     user_agent='Mymio/0.1 (local persona encyclopedia lookup)')
        try:
            response = json.loads(data)
        except (UnicodeError, json.JSONDecodeError, RecursionError) as error:
            raise ValueError('Wikipedia returned invalid search data.') from error
        if not isinstance(response, dict):
            raise ValueError('Wikipedia returned invalid search data.')
        if 'error' in response:
            fault = response['error']
            if isinstance(fault, dict) and fault.get('code') in ('ratelimited', 'maxlag'):
                _cool_off(30)
            raise ValueError('Wikipedia could not complete the search.')
        result = response.get('query', {})
        pages = result.get('pages', []) if isinstance(result, dict) else None
        if not isinstance(pages, list):
            raise ValueError('Wikipedia returned invalid search data.')
        return _sources(pages, domain, language, query)
    except HTTPError as error:
        retry_after = error.headers.get('Retry-After', '') if error.headers else ''
        if error.code == 429 or (error.code == 503 and retry_after):
            _cool_off(_retry_delay(retry_after))
        error.close()
        raise
    finally:
        _requests.release()

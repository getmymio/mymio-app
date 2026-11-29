"""Find public video metadata with the installed media tools."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
import re
import subprocess
import threading
import time

from . import reply_facts
from .persona_public_sources import _text, _video_reference
from .voice_import_runtime import runtime_installed, runtime_python
from .voice_import_source import run_process


LOOKUP_SECONDS = 5.5
_RESULTS = 8
_DETAIL_FIELDS = '%(.{id,title,channel,description,upload_date,timestamp,availability,live_status})j'
_SEARCHES = threading.BoundedSemaphore(2)
_FILLER = re.compile(
    r'videos?|films?|filmy|filmik\w*|wideo|clips?|klipy?|material\w*|esport\w*|e-sport\w*|'
    r'powiedz|sadzisz|myslisz', re.IGNORECASE)
_PROMOTION = re.compile(
    r'^[^\w]*(?:(?:business|biznes|(?:private |public )?contact|kontakt|montaż|miniatura|thumbnail|editing|editor|'
    r'subscribe|follow|subskrybuj|wpadaj|zapraszam|link do donacji|drugi kanał|tutaj znajdziesz streama|'
    r'for more|visit our store|daily morning|watch .{0,30} with now)\b|(?:twitter|instagram|discord|dc)\s*:)',
    re.IGNORECASE)
_TRUNCATED_LINK = re.compile(r'\bhttps?\s*(?:\.{2,}|…|$)', re.IGNORECASE)


def available(store):
    return runtime_installed(store)


def _words(value):
    topic = re.sub(r'\bformul[ae]\s*1\b', 'f1', reply_facts._fold(value))
    return [word.removesuffix("'s") for word in reply_facts._WORD.findall(topic)]


def _description(value):
    if not isinstance(value, str):
        return ''
    lines = (line.strip() for line in value[:4096].splitlines())
    content = ' '.join(line for line in lines if line.strip('_-=*•~ ') and not line.startswith(('►', '▶'))
                       and not _PROMOTION.match(line))
    return _text(_TRUNCATED_LINK.sub('', content), 340)


def _upload_dates(entry):
    # The flat extractor estimates dates from relative timestamps. Use those
    # for relevance, while publishing exact dates only when explicitly supplied.
    value = entry.get('upload_date')
    if isinstance(value, str) and re.fullmatch(r'\d{8}', value):
        try:
            date = datetime.strptime(value, '%Y%m%d').date()
            return date, date.isoformat()
        except ValueError:
            pass
    stamp = entry.get('timestamp')
    if type(stamp) in (int, float):
        try:
            return datetime.fromtimestamp(stamp, timezone.utc).date(), None
        except (ValueError, OverflowError, OSError):
            pass
    return None, None


def _matches(entries, query, language, now):
    topic = _words(query)
    terms = {word for word in topic if (len(word) >= 2 or word.isdecimal())
             and not _FILLER.fullmatch(word) and not re.fullmatch(r'20\d{2}', word)}
    dispute_terms = {word for word in terms if reply_facts._DISPUTE.fullmatch(word)}
    anchors = terms - dispute_terms
    if not anchors:
        return []
    required = len(anchors) if dispute_terms else (2 * len(anchors) + 2) // 3
    expected = {term: reply_facts.public_term_forms(term, language) for term in anchors}
    phrase = ' ' + ' '.join(topic) + ' '
    years = set(reply_facts._YEAR.findall(query))
    today = now.date()
    earliest = today - timedelta(days=45)
    ranked = {}
    for entry in entries[:_RESULTS]:
        if not isinstance(entry, dict) or entry.get('ie_key') != 'Youtube':
            continue
        if entry.get('availability') not in (None, 'public') or entry.get('live_status') in ('is_live', 'is_upcoming'):
            continue
        url = _video_reference(entry.get('id'))
        title = _text(entry.get('title'), 180)
        if not url or url in ranked or not title:
            continue
        description = _description(entry.get('description'))
        if dispute_terms and len(anchors) == 1 and not reply_facts._DISPUTE.search(reply_facts._fold(f'{title} {description}')):
            continue
        title_words, excerpt_words = _words(title), _words(description)
        title_terms, excerpt_terms = set(title_words), set(excerpt_words)
        subject = {form for term in title_terms for form in reply_facts.public_term_forms(term, language)}
        context = subject | {form for term in excerpt_terms for form in reply_facts.public_term_forms(term, language)}
        covered = [forms for forms in expected.values() if forms & context]
        if len(covered) < required:
            continue
        date, published = _upload_dates(entry)
        year_in_text = bool(years & (title_terms | excerpt_terms))
        if years and not year_in_text and (date is None or str(date.year) not in years):
            continue
        if date and (date > today + timedelta(days=1) or not years and date < earliest):
            continue
        phrase_match = any(phrase in ' ' + ' '.join(words) + ' ' for words in (title_words, excerpt_words))
        score = (len(covered), phrase_match, sum(bool(forms & subject) for forms in covered), date or earliest)
        ranked[url] = (score, {'provider': 'youtube', 'title': title,
                               'publisher': _text(entry.get('channel'), 80) or 'YouTube', 'url': url,
                               'published_at': published, **({'excerpt': description} if description else {})})
    return [row for _, row in sorted(ranked.values(), key=lambda item: item[0], reverse=True)[:reply_facts.MAX_SOURCES]]


def _metadata(python, args, timeout):
    try:
        output = run_process(
            [python, '-I', '-X', 'utf8', '-m', 'yt_dlp', '--ignore-config', '--no-plugin-dirs',
             '--no-cache-dir', '--no-warnings', '--no-progress', '--socket-timeout', '3',
             '--retries', '0', '--extractor-retries', '0', '--skip-download', *args],
            timeout=timeout, max_output=192 * 1024,
        )
    except subprocess.SubprocessError as error:
        raise ValueError('The local video search could not finish.') from error
    return json.loads(output)


def _details(python, url, deadline):
    remaining = deadline - time.monotonic()
    if remaining < 1:
        return None
    try:
        info = _metadata(python, ['--no-playlist', '--print', _DETAIL_FIELDS, url], remaining)
    except (OSError, ValueError, RecursionError):
        return None
    if isinstance(info, dict) and _video_reference(info.get('id')) == url:
        return {key: value for key, value in info.items() if value is not None}
    return None


def search(store, language, query, *, now, timeout=LOOKUP_SECONDS):
    if not _SEARCHES.acquire(blocking=False):
        raise ValueError('The video search is busy.')
    try:
        python = runtime_python(store)
        deadline = time.monotonic() + timeout
        result = _metadata(python, ['--flat-playlist', '--dump-single-json', '--extractor-args',
                                   'youtubetab:approximate_date', f'ytsearch{_RESULTS}:{query}'], min(3.5, timeout))
        entries = result.get('entries') if isinstance(result, dict) else None
        if not isinstance(entries, list):
            raise ValueError('YouTube returned invalid search metadata.')
        matches = _matches(entries, query, language, now)
        missing = [row['url'] for row in matches if not row.get('excerpt') or row['publisher'] == 'YouTube']
        complete = len(matches) - len(missing)
        incomplete = missing[:max(0, 2 - complete)]
        if not incomplete:
            return matches
        # Some search responses omit descriptions or the publisher. Resolve
        # only the highest-ranked relevant videos, inside the same time budget.
        with ThreadPoolExecutor(max_workers=len(incomplete)) as workers:
            details = {info['id']: info for info in workers.map(lambda url: _details(python, url, deadline), incomplete) if info}
        if not details:
            return matches
        updated = [{**entry, **details.get(entry['id'], {})}
                   if isinstance(entry, dict) and isinstance(entry.get('id'), str) else entry
                   for entry in entries[:_RESULTS]]
        return _matches(updated, query, language, now)
    finally:
        _SEARCHES.release()

"""Read public Bing RSS results for persona news lookup."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from html import unescape
import re
import threading
import time
import unicodedata
from urllib.error import HTTPError
from urllib.parse import SplitResult, parse_qs, urlencode, urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
import xml.etree.ElementTree as ET


_ENDPOINT = 'https://www.bing.com/news/search'
_LOCALES = {'en': ('en-GB', 'gb'), 'pl': ('pl-PL', 'pl'), 'sv': ('sv-SE', 'se'),
            'fr': ('fr-FR', 'fr'), 'it': ('it-IT', 'it'), 'es': ('es-ES', 'es'), 'de': ('de-DE', 'de')}
_MAX_BODY = 192 * 1024
_MAX_SOURCES = 3
_MAX_CANDIDATES = 16
_MAX_URL = 2200
_XML_TYPES = {'application/rss+xml', 'application/xml', 'text/xml'}
_RESTRICTED_XML = re.compile(r'<!\s*(?:DOCTYPE|ENTITY)\b', re.IGNORECASE)
_YEAR = re.compile(r'\b20\d{2}\b')
_WORDS = re.compile(r'[^\W\d_]+', re.UNICODE)
_TITLE_WORDS = re.compile(r'[^\W_]+', re.UNICODE)
_LINK = re.compile(r'\b(?:https?://|www\.)\S+', re.IGNORECASE)
_MARKUP = re.compile(r'<[^>]{1,512}>')
_HIDDEN_MARKUP = re.compile(r'<(script|style)\b[^>]*>.*?</\1\s*>', re.IGNORECASE | re.DOTALL)
_CONTROL_MARKER = re.compile(
    r'\[/?(?:INST|SYS|THINK|laughter|sigh|(?:confirmation|question|surprise|dissatisfaction)-[a-z]+)\]|<<\/?SYS>>', re.IGNORECASE)
_HOSTNAME = re.compile(r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}\Z')
_NON_ARTICLE_HOSTS = frozenset({
    'bing.com', 'x.com', 'twitter.com', 'facebook.com', 'fb.com', 'instagram.com', 'reddit.com', 'tiktok.com',
    'threads.com', 'threads.net', 'youtube.com', 'youtu.be', 'twitch.tv', 'bsky.app', 'linkedin.com',
    'discord.com', 'discord.gg', 'wikipedia.org', 't.me', 'localhost',
})
_PRIVATE_SUFFIXES = frozenset({'local', 'internal', 'test', 'example', 'invalid', 'onion', 'localhost', 'lan'})

# Bing returns some results outside the requested edition and does not expose
# article language consistently. Use explicit item/URL locales when available
# and reject strongly identifiable mismatches. Short names and titles alone
# are often ambiguous, so avoid interpreting their language with certainty.
_LANGUAGE_WORDS = {language: frozenset(words.split()) for language, words in {
    'en': 'the and this that these those their were with will which after has have from into would said says for about before also been because there they them of as in is are was on to be you not new back while get can could more',
    'pl': 'się oraz jest jego jej którzy które który która tego już został została było będą został przez między według mówi powiedział polski polsce zostały miał ma',
    'sv': 'och att enligt från efter säger till för har det detta den som med också hade sina sedan där inte skulle hade när var under före över Sverige',
    'fr': 'une des les est sont avec dans ces cette ses leurs depuis après selon avait ont été aux par pour mais donc leur alors encore sur qui',
    'it': 'una gli delle degli nello sono stato stata nella delle dalla stato secondo dopo anche questo questa questi questi hanno siamo proprio quale quindi perché',
    'es': 'los las una está según después entre este esta durante para por pero sido sobre desde tras dijo fueron ante eran han porque aunque donde mientras',
    'de': 'der die das den dem ein eine einer und mit für nach seit auf als wurde wurden gegenüber noch sich auch bei über diese ist sind von sagte',
}.items()}


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class _BoundedFeed(ET.TreeBuilder):
    def __init__(self):
        super().__init__()
        self.depth = 0
        self.count = 0

    def start(self, tag, attrs):
        self.depth += 1
        self.count += 1
        if self.depth > 16 or self.count > 2000:
            raise ValueError('Bing News returned an oversized XML structure.')
        return super().start(tag, attrs)

    def end(self, tag):
        self.depth -= 1
        return super().end(tag)


_opener = build_opener(_NoRedirect())
_clock = time.monotonic
_requests = threading.BoundedSemaphore(3)
_cooloff_lock = threading.Lock()
_blocked_until = 0.0


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _parse_url(value: str) -> SplitResult | None:
    if not value or len(value) > _MAX_URL or any(char.isspace() or char == '\\' or ord(char) < 32 for char in value):
        return None
    try:
        url = urlsplit(value)
        if not url.hostname or url.username is not None or url.password is not None or url.port not in {None, 443}:
            return None
    except ValueError:
        return None
    return url


def _article_url(value: str) -> SplitResult | None:
    url = _parse_url(value)
    if url is None:
        return None
    if url.hostname in {'www.bing.com', 'bing.com'}:
        # Bing sometimes advertises the wrapper with http. Decode it as text.
        # The wrapper and publisher URL are never requested by Mymio.
        if url.scheme not in {'http', 'https'} or url.path.casefold() != '/news/apiclick.aspx':
            return None
        try:
            targets = parse_qs(url.query, max_num_fields=16).get('url', [])
        except ValueError:
            return None
        url = _parse_url(targets[0]) if len(targets) == 1 else None
    if url is None or url.scheme != 'https':
        return None
    hostname = url.hostname
    labels = hostname.split('.')
    if (not _HOSTNAME.fullmatch(hostname) or labels[-1] in _PRIVATE_SUFFIXES
            or any('.'.join(labels[index:]) in _NON_ARTICLE_HOSTS for index in range(len(labels)))):
        return None
    return url._replace(fragment='')


def _plain(value: str, limit: int) -> str:
    text = _CONTROL_MARKER.sub('', unescape(value[:4096]))
    text = _MARKUP.sub(' ', _HIDDEN_MARKUP.sub(' ', text))
    text = _LINK.sub('', text)
    text = ''.join(char for char in text if char.isspace() or unicodedata.category(char) not in {'Cc', 'Cf', 'Cs'})
    text = re.sub(r' +([.,])', r'\1', ' '.join(text.split()))
    if len(text) > limit:
        text = text[:limit-1].rpartition(' ')[0] or text[:limit-1]
        return text.rstrip('.,-–—') + '…'
    return text


def _date(value: str) -> datetime | None:
    if not value or len(value) > 40:
        return None
    try:
        date = parsedate_to_datetime(value)
        return date.astimezone(timezone.utc) if date.tzinfo else None
    except (TypeError, ValueError, OverflowError):
        return None


def _language_matches(item: ET.Element, url: SplitResult, language: str, title: str, excerpt: str) -> bool:
    explicit = item.get('{http://www.w3.org/XML/1998/namespace}lang') or item.findtext('language', '')
    code = explicit.casefold().replace('_', '-').split('-', 1)[0].strip()
    if re.fullmatch(r'[a-z]{2}', code):
        return code == language
    first_segment = url.path.split('/', 2)[1].casefold() if url.path.startswith('/') else ''
    locale = re.fullmatch(r'([a-z]{2})[-_][a-z]{2}', first_segment)
    if locale and locale[1] in _LOCALES and locale[1] != language:
        return False
    text = f'{title} {excerpt}'.casefold()
    letters = [char for char in text if char.isalpha()]
    if letters and sum(unicodedata.name(char, '').startswith('LATIN ') for char in letters) < len(letters) / 2:
        return False
    words = set(_WORDS.findall(text))
    scores = {code: len(words & tokens) for code, tokens in _LANGUAGE_WORDS.items()}
    return max(scores.values()) < max(4, scores[language] + 3)


def _topic_words(text: str) -> frozenset[str]:
    folded = unicodedata.normalize('NFKD', text.casefold()).replace('ł', 'l')
    return frozenset(_TITLE_WORDS.findall(''.join(char for char in folded if not unicodedata.combining(char))))


def _topic_matches(words: frozenset[str], terms: frozenset[str], language: str) -> int:
    exact = len(words & terms)
    if language != 'pl':
        return exact
    # Light matching for Polish inflections, used for ranking only. Require a
    # substantial common stem and only allow a short difference at the end.
    return exact + sum(
        any(word.startswith(term[:-2]) and abs(len(word) - len(term)) <= 2 for word in words)
        for term in terms - words if len(term) >= 7 and term.isalpha()
    )


def _topic_overlap(source: dict[str, str], terms: frozenset[str], language: str) -> tuple[int, int]:
    title = _topic_words(source['title'])
    excerpt = _topic_words(source['excerpt'])
    return _topic_matches(title | excerpt, terms, language), _topic_matches(title, terms, language)


def _sources(data: bytes | bytearray, language: str, query: str, now: datetime,
             *, limit: int = _MAX_SOURCES) -> list[dict[str, str]]:
    xml = data.decode('utf-8-sig')
    if _RESTRICTED_XML.search(xml):
        raise ValueError('Bing News returned unsupported XML declarations.')
    try:
        root = ET.fromstring(xml, parser=ET.XMLParser(target=_BoundedFeed()))
    except ET.ParseError as error:
        raise ValueError('Bing News returned malformed RSS.') from error
    channel = root.find('channel') if root.tag == 'rss' else None
    if channel is None:
        raise ValueError('Bing News returned malformed RSS.')

    oldest = now - timedelta(days=30 if _YEAR.search(query) else 7)
    terms = _topic_words(query) - _topic_words(' '.join(_LANGUAGE_WORDS[language]))
    sources: list[dict[str, str]] = []
    titles, urls = set(), set()
    for item in channel.iterfind('item'):
        published = _date(item.findtext('pubDate', ''))
        if published is None or not oldest <= published <= now:
            continue
        url = _article_url(item.findtext('link', ''))
        title = _plain(item.findtext('title', ''), 220)
        excerpt = _plain(item.findtext('description', ''), 260)
        if url is None or not title or not _language_matches(item, url, language, title, excerpt):
            continue
        canonical_url = urlunsplit(url)
        title_words = tuple(_TITLE_WORDS.findall(title.casefold()))
        if title_words in titles or canonical_url in urls:
            continue
        titles.add(title_words)
        urls.add(canonical_url)
        publisher = next((child.text for child in item if child.tag.rsplit('}', 1)[-1].casefold() == 'source'), None)
        sources.append({'provider': 'bing_news', 'title': title, 'url': canonical_url,
                        'published_at': published.isoformat(), 'publisher': _plain(publisher or '', 80) or url.hostname.removeprefix('www.'),
                        'excerpt': excerpt if tuple(_TITLE_WORDS.findall(excerpt.casefold())) != title_words else ''})
    if terms:
        # Prefer clear matches before the display cap. Keep Bing's order on
        # ties so unrecognised inflections and synonyms remain candidates.
        sources.sort(key=lambda source: _topic_overlap(source, terms, language), reverse=True)
    return sources[:limit]


def _read_feed(request: Request, *, timeout: float, deadline: float) -> bytearray:
    data = bytearray()
    with _opener.open(request, timeout=timeout) as response:
        mime = response.headers.get('Content-Type', '').partition(';')[0].strip().lower()
        encoding = response.headers.get('Content-Encoding', 'identity').strip().lower()
        length = response.headers.get('Content-Length', '')
        if mime not in _XML_TYPES or encoding != 'identity':
            raise ValueError('Bing News did not return an RSS or XML response.')
        if length.isdecimal() and int(length) > _MAX_BODY:
            raise ValueError('Bing News exceeded the response size limit.')
        while _clock() < deadline:
            chunk = response.read1(min(8192, _MAX_BODY + 1 - len(data)))
            if not chunk:
                break
            data.extend(chunk)
            if len(data) > _MAX_BODY:
                raise ValueError('Bing News exceeded the response size limit.')
        if _clock() >= deadline:
            raise TimeoutError('Bing News did not respond within the lookup time limit.')
    return data


def _retry_delay(value: str) -> float:
    if value.isascii() and value.isdecimal() and len(value) <= 5:
        return min(300, max(1, int(value)))
    date = _date(value)
    return min(300, max(1, (date - _now()).total_seconds())) if date else 30


def fetch_sources(language: str, query: str, *, timeout: float) -> list[dict[str, str]]:
    """Search one fixed HTTPS endpoint with a short, already approved public topic."""
    global _blocked_until
    if language not in _LOCALES or not 3 <= len(query) <= 128 or timeout <= 0:
        raise ValueError('Bing News requires a short query, a supported language and a positive time limit.')
    locale, country = _LOCALES[language]
    parameters = {'q': query, 'format': 'rss', 'setlang': locale, 'cc': country}
    request = Request(_ENDPOINT + '?' + urlencode(parameters), headers={
        'User-Agent': 'Mymio/0.1 (private RSS preview)', 'Accept-Language': locale,
        'Accept': 'application/rss+xml, application/xml, text/xml', 'Accept-Encoding': 'identity',
    })
    if not _requests.acquire(blocking=False):
        raise ValueError('Bing News is busy.')
    try:
        started = _clock()
        with _cooloff_lock:
            if started < _blocked_until:
                raise ValueError('Bing News asked Mymio to pause.')
        data = _read_feed(request, timeout=timeout, deadline=started + timeout)
        return _sources(data, language, query, _now(), limit=_MAX_CANDIDATES)
    except HTTPError as error:
        if error.code == 429:
            delay = _retry_delay(error.headers.get('Retry-After', '') if error.headers else '')
            with _cooloff_lock:
                _blocked_until = max(_blocked_until, _clock() + delay)
        raise
    finally:
        _requests.release()

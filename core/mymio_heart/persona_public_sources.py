"""Resolve individual public X posts and YouTube videos."""
from __future__ import annotations

from datetime import datetime
from html.parser import HTMLParser
import json
import math
import re
import threading
import time
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request, build_opener

from .bing_news import _NoRedirect, _plain


_SOURCE_LINK = re.compile(r'https?://[^\s<>"\'`]+', re.IGNORECASE)
_X_HOSTS = {'x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'}
_YOUTUBE_HOSTS = {'youtube.com', 'www.youtube.com', 'm.youtube.com'}
_X_POST = re.compile(r'/([a-zA-Z0-9_]{1,15})/status/([1-9][0-9]{0,19})/?')
_VIDEO_ID = re.compile(r'[A-Za-z0-9_-]{11}')
_EMAIL = re.compile(r'[\w.+-]+@[\w.-]+\.[a-z]{2,}', re.IGNORECASE)
_POST_MEDIA_LINK = re.compile(r'\b(?:pic\.twitter\.com|t\.co)/[a-z0-9_]+', re.IGNORECASE)
_X_ENDPOINT = 'https://publish.x.com/oembed'
_YOUTUBE_EMBED = 'https://www.youtube.com/oembed'
_MAX_JSON = 64 * 1024
_opener = build_opener(_NoRedirect())
_requests = threading.BoundedSemaphore(3)
_clock = time.monotonic


def _video_reference(video_id: str) -> str | None:
    if isinstance(video_id, str) and _VIDEO_ID.fullmatch(video_id):
        return 'https://www.youtube.com/watch?v=' + video_id
    return None


def _canonical(value: str) -> str | None:
    if not isinstance(value, str) or not 1 <= len(value) <= 512 or any(
        char.isspace() or char == '\\' or ord(char) < 32 for char in value
    ):
        return None
    try:
        url = urlsplit(value)
        if url.scheme not in {'https', 'http'} or url.netloc.casefold() != url.hostname:
            return None
        if url.hostname in _X_HOSTS and (post := _X_POST.fullmatch(url.path)):
            handle, post_id = post.groups()
            return f'https://x.com/{handle.lower()}/status/{post_id}'
        if url.hostname == 'youtu.be':
            return _video_reference(url.path[1:].rstrip('/'))
        if url.hostname not in _YOUTUBE_HOSTS:
            return None
        path = url.path.rstrip('/')
        if path == '/watch':
            ids = parse_qs(url.query, max_num_fields=12, keep_blank_values=True).get('v', [])
            return _video_reference(ids[0]) if len(ids) == 1 else None
        if path.startswith('/shorts/'):
            return _video_reference(path.removeprefix('/shorts/'))
    except (ValueError, OverflowError):
        return None
    return None


def references(text: str) -> tuple[str, ...]:
    """Canonicalize at most two public links and ignore other destinations."""
    links = []
    for match in _SOURCE_LINK.finditer(text[:2400]):
        link = _canonical(match[0].rstrip('),.!?:;]}…'))
        if link and link not in links:
            links.append(link)
            if len(links) == 2:
                break
    return tuple(links)


def reference_provider(url: str) -> str | None:
    canonical = _canonical(url)
    if canonical:
        return 'x' if canonical.startswith('https://x.com/') else 'youtube'
    return None


def _read(url, params, *, timeout, types, maximum, user_agent='Mymio/0.1 (private public reference)') -> bytearray:
    request = Request(url + '?' + urlencode(params), headers={
        'User-Agent': user_agent,
        'Accept': ', '.join(sorted(types)), 'Accept-Encoding': 'identity',
    })
    deadline = _clock() + timeout
    data = bytearray()
    with _opener.open(request, timeout=timeout) as response:
        mime = response.headers.get('Content-Type', '').partition(';')[0].strip().lower()
        encoding = response.headers.get('Content-Encoding', 'identity').strip().lower()
        length = response.headers.get('Content-Length', '')
        if mime not in types or encoding != 'identity':
            raise ValueError('The public source returned an unexpected response format.')
        if length.isdecimal() and int(length) > maximum:
            raise ValueError('The public source exceeded the response size limit.')
        while _clock() < deadline:
            chunk = response.read1(min(8192, maximum + 1 - len(data)))
            if not chunk:
                break
            data.extend(chunk)
            if len(data) > maximum:
                raise ValueError('The public source exceeded the response size limit.')
        if _clock() >= deadline:
            raise TimeoutError('The public source did not respond within the lookup time limit.')
    return data


def _embed(endpoint, params, timeout) -> dict:
    try:
        result = json.loads(_read(endpoint, params, timeout=timeout, types={'application/json', 'application/json+oembed'},
                                  maximum=_MAX_JSON))
    except (UnicodeError, json.JSONDecodeError, RecursionError) as error:
        raise ValueError('The public source returned invalid embed metadata.') from error
    if not isinstance(result, dict):
        raise ValueError('The public source returned invalid embed metadata.')
    return result


def _text(value, limit):
    return _plain(_EMAIL.sub('', value[:4096]), limit) if isinstance(value, str) else ''


class _PostText(HTMLParser):
    def __init__(self, url):
        super().__init__(convert_charrefs=True)
        self.url = url
        self.body = []
        self.date = []
        self.quote_depth = 0
        self.paragraph = False
        self.timestamp_link = False
        self.hidden = None

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag == 'blockquote' and (self.quote_depth or 'twitter-tweet' in (attributes.get('class') or '').split()):
            self.quote_depth += 1
        if self.quote_depth != 1 or self.hidden:
            return
        if tag in {'script', 'style', 'template'}:
            self.hidden = tag
        elif tag == 'p' and not self.body:
            self.paragraph = True
        elif tag == 'br' and self.paragraph:
            self.body.append(' ')
        elif tag == 'a' and not self.paragraph and _canonical(attributes.get('href') or '') == self.url:
            self.timestamp_link = True

    def handle_endtag(self, tag):
        if self.hidden:
            if tag == self.hidden:
                self.hidden = None
            return
        if self.quote_depth == 1:
            if tag == 'p':
                self.paragraph = False
            elif tag == 'a':
                self.timestamp_link = False
        if tag == 'blockquote' and self.quote_depth:
            self.quote_depth -= 1

    def handle_data(self, data):
        if self.quote_depth == 1 and not self.hidden:
            if self.paragraph:
                self.body.append(data)
            elif self.timestamp_link:
                self.date.append(data)


def _fetch_x(url, timeout) -> list[dict]:
    data = _embed(_X_ENDPOINT, {'url': url, 'omit_script': 'true', 'dnt': 'true', 'lang': 'en'}, timeout)
    html = data.get('html')
    if not isinstance(html, str) or not html or len(html) > 16 * 1024:
        return []
    post = _PostText(url)
    post.feed(html)
    post.close()
    excerpt = _text(_POST_MEDIA_LINK.sub('', ''.join(post.body)), 500)
    if not excerpt:
        return []
    try:
        published = datetime.strptime(''.join(post.date).strip(), '%B %d, %Y').date().isoformat()
    except ValueError:
        published = None
    handle = url.split('/')[3]
    author = _text(data.get('author_name'), 60)
    publisher = f'{author} (@{handle})' if author else f'@{handle}'
    return [{'provider': 'x', 'title': 'Public X post', 'publisher': publisher, 'url': url,
             'published_at': published, 'excerpt': excerpt}]


def _fetch_youtube_video(url, timeout) -> list[dict]:
    data = _embed(_YOUTUBE_EMBED, {'url': url, 'format': 'json'}, timeout)
    title = _text(data.get('title'), 180)
    if not title or data.get('type') != 'video':
        return []
    return [{'provider': 'youtube', 'title': title, 'publisher': _text(data.get('author_name'), 80) or 'YouTube',
             'url': url, 'published_at': None}]


def fetch_reference(url: str, *, timeout: float) -> list[dict]:
    """Resolve one explicit URL on a fixed provider endpoint within its time budget."""
    canonical = _canonical(url)
    if not canonical or not math.isfinite(timeout) or timeout <= 0:
        raise ValueError('Use an individual public X post or YouTube video link.')
    if not _requests.acquire(blocking=False):
        raise ValueError('Public references are busy.')
    try:
        if canonical.startswith('https://x.com/'):
            return _fetch_x(canonical, timeout)
        return _fetch_youtube_video(canonical, timeout)
    finally:
        _requests.release()

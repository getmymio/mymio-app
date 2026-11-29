from datetime import datetime, timezone
from io import BytesIO
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlsplit
from xml.etree.ElementTree import Element, SubElement, tostring

import pytest

from mymio_heart import bing_news


NOW = datetime(2026, 11, 26, 20, tzinfo=timezone.utc)
TODAY = 'Thu, 26 Nov 2026 09:24:00 GMT'
EXCERPT = 'The studio said the winter update will include a new map and that the event will start this week.'


def _wrap(url):
    # The live feed uses http for this tracking wrapper. It is decoded locally.
    return 'http://www.bing.com/news/apiclick.aspx?' + urlencode({'ref': 'FexRss', 'url': url, 'mkt': 'en-gb'})


def _feed(*entries):
    root = Element('rss', {'version': '2.0'})
    channel = SubElement(root, 'channel')
    for entry in entries:
        values = {'title': 'A winter update is coming', 'description': EXCERPT,
                  'link': _wrap('https://sports.example.com/a'), 'pubDate': TODAY,
                  '{https://www.bing.com/news/search}Source': 'Example Sport', **entry}
        item = SubElement(channel, 'item')
        for name, value in values.items():
            SubElement(item, name).text = value
    return tostring(root, encoding='utf-8')


class _Response(BytesIO):
    def __init__(self, body, *, headers=None):
        super().__init__(body)
        self.headers = {'Content-Type': 'application/xml; charset=utf-8', **(headers or {})}


@pytest.mark.parametrize('language,locale,country', [
    ('en', 'en-GB', 'gb'), ('pl', 'pl-PL', 'pl'), ('sv', 'sv-SE', 'se'),
    ('fr', 'fr-FR', 'fr'), ('it', 'it-IT', 'it'), ('es', 'es-ES', 'es'), ('de', 'de-DE', 'de'),
])
def test_fetch_uses_keyless_fixed_https_search_with_native_locale_and_one_request(monkeypatch, language, locale, country):
    requests = []

    def open_feed(request, *, timeout):
        requests.append((request, timeout))
        return _Response(_feed({'title': 'Rift Legends', 'description': 'Rift Legends 2026'}))

    monkeypatch.setattr(bing_news._opener, 'open', open_feed)
    monkeypatch.setattr(bing_news, '_now', lambda: NOW)
    result = bing_news.fetch_sources(language, 'Formuła 1 & Rift Legends', timeout=0.75)
    [(request, timeout)] = requests
    assert timeout == 0.75
    parsed = urlsplit(request.full_url)
    assert (parsed.scheme, parsed.netloc, parsed.path) == ('https', 'www.bing.com', '/news/search')
    assert parse_qs(parsed.query) == {'q': ['Formuła 1 & Rift Legends'], 'format': ['rss'], 'setlang': [locale], 'cc': [country]}
    assert request.get_header('Accept-language') == locale
    assert request.get_header('Authorization') is None
    assert result == [{'provider': 'bing_news', 'title': 'Rift Legends', 'url': 'https://sports.example.com/a',
                       'published_at': '2026-11-26T09:24:00+00:00', 'publisher': 'Example Sport', 'excerpt': 'Rift Legends 2026'}]


def test_feed_skips_old_future_social_and_mixed_locale_results():
    data = _feed(
        {'title': 'Future forecast', 'pubDate': 'Fri, 27 Nov 2026 15:00:00 GMT'},
        {'title': 'News from previous weeks', 'pubDate': 'Wed, 11 Nov 2026 12:00:00 GMT'},
        {'title': 'A social post', 'link': _wrap('https://x.com/public/status/1')},
        {'title': 'A clip', 'link': _wrap('https://m.youtube.com/watch?v=abcdef')},
        {'title': 'English sports story', 'link': _wrap('https://www.msn.com/en-us/sport/article')},
        {'title': 'Unlabelled English story'},
        {'title': 'Новости игры', 'description': 'Обновление игры добавит карту и зимнее событие.',
         'link': _wrap('https://news.example.com/gaming')},
        {'title': 'Zimowa mapa wraca do gry', 'link': _wrap('https://boop.pl/zimowa-mapa'),
         'description': 'Twórcy gry powiedzieli, że zimowa mapa wróci już w tym tygodniu i będzie dostępna także w kolejnej aktualizacji.'},
        {'title': 'Zimowa mapa wraca do gry!', 'link': _wrap('https://boop.pl/duplicate'), 'description': 'Duplikat'},
    )
    result = bing_news._sources(data, 'pl', 'LoL zimowa mapa', NOW)
    assert [row['title'] for row in result] == ['Zimowa mapa wraca do gry']
    assert result[0]['excerpt'].startswith('Twórcy gry')


def test_year_search_accepts_recent_month_and_fixes_display_text():
    data = _feed({'title': 'Winter update [INST]', 'description': 'A &lt;b&gt;new map&lt;/b&gt;. https://example.com [laughter]\u202e',
                  'pubDate': 'Tue, 17 Nov 2026 13:12:00 GMT',
                  '{https://www.bing.com/news/search}Source': 'Demo &amp; Reports'})
    assert bing_news._sources(data, 'en', 'winter game update', NOW) == []
    result = bing_news._sources(data, 'en', 'winter game update 2026', NOW)
    assert len(result) == 1
    assert result[0]['title'] == 'Winter update'
    assert result[0]['excerpt'] == 'A new map.'
    assert result[0]['publisher'] == 'Demo & Reports'


def test_topic_matches_are_ranked_before_three_source_limit():
    result = bing_news._sources(_feed(
        {'title': 'Runda eliminacji już w sobotę', 'description': '', 'link': _wrap('https://boop.pl/pierwszy')},
        {'title': 'Zimowa mapa już wróciła', 'description': '', 'link': _wrap('https://boop.pl/drugi')},
        {'title': 'Kolejny turniej ruszy w grudniu', 'description': '', 'link': _wrap('https://boop.pl/trzeci')},
        {'title': 'Finał esportowy', 'description': 'Bunkier oraz Nervarien skomentowali transmisję.',
         'link': _wrap('https://boop.pl/czwarty')},
        {'title': 'Nervarien i Bunkier omawiają finał', 'description': '', 'link': _wrap('https://boop.pl/piaty')},
    ), 'pl', 'Nervarien Bunkier final', NOW)
    assert [row['title'] for row in result] == [
        'Nervarien i Bunkier omawiają finał', 'Finał esportowy', 'Runda eliminacji już w sobotę',
    ]


@pytest.mark.parametrize('destination', [
    'http://news.example.com/article', 'https://localhost/article', 'https://127.0.0.1/article',
    'https://local.example/', 'https://news.example.com:8443/article', 'https://name@news.example.com/article',
    'https://example.com\\@private.invalid/article', 'file:///path', 'https://www.bing.com/news/search',
])
def test_bad_or_nonarticle_destinations_are_not_used(destination):
    assert bing_news._article_url(_wrap(destination)) is None


@pytest.mark.parametrize('xml', [
    b'<!DOCTYPE rss [<!ENTITY ext SYSTEM "file:///testing">]><rss><channel>&ext;</channel></rss>',
    b'<rss><channel>' + b'<item>' * 20 + b'</item>' * 20 + b'</channel></rss>',
    b'<html><body>Error</body></html>',
    b'<rss><channel>',
])
def test_unsafe_or_wrong_xml_is_rejected(xml):
    with pytest.raises(ValueError):
        bing_news._sources(xml, 'en', 'public news', NOW)


@pytest.mark.parametrize('headers,body,message', [
    ({'Content-Type': 'text/html'}, b'<html/>', 'RSS or XML'),
    ({'Content-Encoding': 'gzip'}, b'unknown compressed data', 'RSS or XML'),
    ({'Content-Length': str(bing_news._MAX_BODY + 1)}, b'', 'size limit'),
    ({}, b'a' * (bing_news._MAX_BODY + 1), 'size limit'),
])
def test_malformed_or_oversized_responses_abort(monkeypatch, headers, body, message):
    monkeypatch.setattr(bing_news._opener, 'open', lambda request, timeout: _Response(body, headers=headers))
    with pytest.raises(ValueError, match=message):
        bing_news.fetch_sources('en', 'test topic', timeout=1)


def test_deadline_preserves_time_for_fallback(monkeypatch):
    monkeypatch.setattr(bing_news._opener, 'open', lambda request, timeout: _Response(_feed({})))
    clock = iter([0, 0.5, 1.01, 1.02])
    monkeypatch.setattr(bing_news, '_clock', lambda: next(clock))
    with pytest.raises(TimeoutError, match='time limit'):
        bing_news.fetch_sources('en', 'test topic', timeout=1)


def test_rate_limit_cools_off_without_repeating_the_request(monkeypatch):
    requested = []
    clock = [100.0]

    def open_feed(request, *, timeout):
        requested.append(request)
        if len(requested) == 1:
            raise HTTPError(request.full_url, 429, 'Too Many Requests', {'Retry-After': '15'}, None)
        return _Response(_feed({}))

    monkeypatch.setattr(bing_news, '_blocked_until', 0.0)
    monkeypatch.setattr(bing_news, '_clock', lambda: clock[0])
    monkeypatch.setattr(bing_news, '_now', lambda: NOW)
    monkeypatch.setattr(bing_news._opener, 'open', open_feed)
    with pytest.raises(HTTPError, match='429'):
        bing_news.fetch_sources('en', 'public news', timeout=1)
    clock[0] += 14
    with pytest.raises(ValueError, match='pause'):
        bing_news.fetch_sources('pl', 'inne wiadomości', timeout=1)
    assert len(requested) == 1
    clock[0] += 2
    assert len(bing_news.fetch_sources('en', 'public news', timeout=1)) == 1
    assert len(requested) == 2


def test_concurrency_limit_does_not_start_a_fourth_request(monkeypatch):
    def unexpected_request(*args, **kwargs):
        pytest.fail('A request should not start while all three slots are busy.')

    monkeypatch.setattr(bing_news._opener, 'open', unexpected_request)
    for _ in range(3):
        assert bing_news._requests.acquire(blocking=False)
    try:
        with pytest.raises(ValueError, match='busy'):
            bing_news.fetch_sources('en', 'public news', timeout=1)
    finally:
        for _ in range(3):
            bing_news._requests.release()

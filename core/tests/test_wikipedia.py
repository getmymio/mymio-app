"""The Wikipedia lookup reads public articles with one bounded anonymous request."""
from io import BytesIO
import json
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

import pytest

from mymio_heart import persona_public_sources, wikipedia


def _page(title, extract, *, index=1, **extra):
    return {'ns': 0, 'title': title, 'extract': extract, 'index': index, **extra}


class _Response(BytesIO):
    def __init__(self, data):
        super().__init__(data)
        self.headers = {'Content-Type': 'application/json; charset=utf-8'}


def test_fetch_uses_local_wiki_and_matches_the_public_topic(monkeypatch):
    queries = []
    pages = [
        _page('Maria Skłodowska-Curie (ujednoznacznienie)', 'Lista znaczeń',
              pageprops={'disambiguation': ''}),
        _page('Uniwersytet', 'Strona wspomina o Marii Skłodowskiej-Curie.', index=2),
        _page('Maria Skłodowska-Curie', '<b>Polska uczona.</b> [laughter] https://example.com', index=3,
              fullurl='https://untrusted.invalid/must-not-use'),
        _page('Muzeum Marii Skłodowskiej-Curie w Warszawie', 'Muzeum upamiętnia Marię Skłodowską-Curie.', index=4),
    ]

    def open_response(request, *, timeout):
        queries.append((request, timeout))
        return _Response(json.dumps({'query': {'pages': pages}}).encode())

    monkeypatch.setattr(persona_public_sources._opener, 'open', open_response)
    rows = wikipedia.fetch_sources('pl', 'Maria Skłodowska Curie', timeout=.8)
    [(request, timeout)] = queries
    url = urlsplit(request.full_url)
    assert (url.scheme, url.netloc, url.path) == ('https', 'pl.wikipedia.org', '/w/api.php')
    params = parse_qs(url.query)
    assert params['gsrsearch'] == ['Maria Skłodowska Curie']
    assert params['generator'] == ['search'] and params['gsrnamespace'] == ['0']
    assert params['prop'] == ['extracts|pageprops'] and params['explaintext'] == ['1']
    assert request.get_header('Authorization') is None and request.get_header('Cookie') is None
    assert 'Mymio' in request.get_header('User-agent') and timeout == .8
    assert [row['title'] for row in rows] == ['Maria Skłodowska-Curie']
    assert rows[0] == {'provider':'wikipedia', 'publisher':'Wikipedia', 'title':'Maria Skłodowska-Curie',
                       'url':'https://pl.wikipedia.org/wiki/Maria_Sk%C5%82odowska-Curie', 'published_at':None,
                       'excerpt':'Polska uczona.'}


def test_empty_and_unrelated_wikipedia_data_do_not_supply_evidence(monkeypatch):
    result = {'query': {'pages': [
        _page('League of Legends', 'Popularna gra wideo.'),
        _page('Nervarien', ''),
        _page('Nervarien i Bunkier', 'Temat projektu.', ns=3),
    ]}}
    monkeypatch.setattr(wikipedia, '_read', lambda *args, **kwargs: json.dumps(result))
    assert wikipedia.fetch_sources('pl', 'Nervarien Bunkier') == []
    result.clear()
    assert wikipedia.fetch_sources('pl', 'Nervarien Bunkier') == []


def test_provider_obeys_retry_after_without_retrying(monkeypatch):
    now = [50.0]
    calls = []

    def read(url, *args, **kwargs):
        calls.append(url)
        if len(calls) == 1:
            raise HTTPError(url, 429, 'Too Many Requests', {'Retry-After': '12'}, None)
        return b'{}'

    monkeypatch.setattr(wikipedia, '_clock', lambda: now[0])
    monkeypatch.setattr(wikipedia, '_blocked_until', 0)
    monkeypatch.setattr(wikipedia, '_read', read)
    with pytest.raises(HTTPError):
        wikipedia.fetch_sources('en', 'quantum mechanics')
    with pytest.raises(ValueError, match='pause'):
        wikipedia.fetch_sources('pl', 'mechanika kwantowa')
    assert len(calls) == 1
    now[0] += 13
    assert wikipedia.fetch_sources('pl', 'mechanika kwantowa') == []
    assert len(calls) == 2

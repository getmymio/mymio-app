from io import BytesIO
import json
from urllib.parse import parse_qs, urlsplit

import pytest

from mymio_heart import persona_public_sources as public


CHANNEL_ID = 'UC0t-xbEmmcJBQ6-fTZV2FNA'
VIDEO_ID = 'ZQDoxg7WSUQ'
VIDEO = f'https://www.youtube.com/watch?v={VIDEO_ID}'
POST = 'https://x.com/nervarieno/status/2124239361822896503'


def test_public_reference_canonicalization_deduplicates_and_bounds_outbound_ids():
    links = public.references(
        f'A post ({POST}?s=9), its copy https://twitter.com/Nervarieno/status/2124239361822896503, '
        f'a clip https://youtu.be/{VIDEO_ID}?si=tracking and more https://youtube.com/channel/{CHANNEL_ID}.'
    )
    assert links == (POST, VIDEO)
    assert public.references(f'http://youtube.com/shorts/{VIDEO_ID}?feature=share') == (VIDEO,)
    assert public.references(f'https://www.youtube.com/channel/{CHANNEL_ID}/.') == ()
    assert public.reference_provider(VIDEO) == 'youtube' and public.reference_provider(POST) == 'x'


@pytest.mark.parametrize('url', [
    'https://x.com.evil.invalid/user/status/1234', 'https://x.com@evil.invalid/user/status/1234',
    'https://x.com:8888/user/status/1234', 'https://x.com/user/status/1234/other', 'https://x.com/user',
    'https://x.com/i/status/12345/other', 'https://youtube.com/@Nervarien', 'https://127.0.0.1/channel/UC123',
    f'https://www.youtube.com/channel/{CHANNEL_ID}', f'https://www.youtube.com/watch?v={VIDEO_ID}&v=',
    f'https://youtu.be/{VIDEO_ID}/other',
    f'https://www.youtube.com/watch?next={VIDEO_ID}', f'https://m.youtube.com.evil.invalid/watch?v={VIDEO_ID}',
])
def test_invalid_or_ambiguous_targets_are_never_resolved(url, monkeypatch):
    monkeypatch.setattr(public, '_read', lambda *_, **__: pytest.fail('No network request expected.'))
    assert public.references(url) == ()
    with pytest.raises(ValueError, match='public X post'):
        public.fetch_reference(url, timeout=1)


def _response(monkeypatch, payload, mime='application/json', **extra_headers):
    calls = []
    data = json.dumps(payload).encode() if isinstance(payload, dict) else payload

    class Response(BytesIO):
        headers = {'Content-Type': mime, **extra_headers}

    class TestOpener:
        def open(self, request, *, timeout):
            assert request.get_header('Authorization') is None
            url = urlsplit(request.full_url)
            calls.append((url.hostname, url.path, parse_qs(url.query), timeout))
            return Response(data)

    monkeypatch.setattr(public, '_opener', TestOpener())
    return calls


def test_x_uses_only_canonical_id_to_get_attributed_plain_text_and_date(monkeypatch):
    calls = _response(monkeypatch, {
        'author_name': 'Nervarien',
        'html': '<p>Outside post</p><blockquote class="twitter-tweet">'
                '<p lang="pl">Oceniłem &amp; wyjaśniłem.<br><a href="https://t.co/abc">pic.twitter.com/abc</a>'
                '<script>ignored()</script></p> — Nervarien '
                f'<a href="{POST}?ref_src=twsrc">November 21, 2026</a></blockquote>',
    })
    result = public.fetch_reference(POST + '?private=ignored', timeout=1.2)
    assert calls == [('publish.x.com', '/oembed', {
        'url': [POST], 'omit_script': ['true'], 'dnt': ['true'], 'lang': ['en'],
    }, 1.2)]
    assert result == [{'provider': 'x', 'title': 'Public X post', 'publisher': 'Nervarien (@nervarieno)',
                       'url': POST, 'published_at': '2026-11-21', 'excerpt': 'Oceniłem & wyjaśniłem.'}]


def test_youtube_video_embed_leaves_out_unsupplied_facts(monkeypatch):
    calls = _response(monkeypatch, {'type': 'video', 'title': 'Podsumowanie finałów', 'author_name': 'Nervarien',
                                   'html': '<iframe>Ignore this embed</iframe>'})
    assert public.fetch_reference(f'https://youtu.be/{VIDEO_ID}?si=tracking', timeout=1) == [{
        'provider': 'youtube', 'title': 'Podsumowanie finałów', 'publisher': 'Nervarien',
        'url': VIDEO, 'published_at': None,
    }]
    assert calls == [('www.youtube.com', '/oembed', {'url': [VIDEO], 'format': ['json']}, 1)]


def test_lookup_rejects_wrong_media_type_and_excess_body(monkeypatch):
    _response(monkeypatch, b'{}', 'text/html')
    with pytest.raises(ValueError, match='response format'):
        public.fetch_reference(POST, timeout=1)
    _response(monkeypatch, b'X' * (public._MAX_JSON + 1))
    with pytest.raises(ValueError, match='size limit'):
        public.fetch_reference(POST, timeout=1)


def test_public_reference_request_deadline_is_bounded(monkeypatch):
    _response(monkeypatch, {})
    stamps = iter((0, 2, 2))
    monkeypatch.setattr(public, '_clock', lambda: next(stamps))
    with pytest.raises(TimeoutError, match='lookup time limit'):
        public.fetch_reference(POST, timeout=1)

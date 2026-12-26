from datetime import datetime, timedelta, timezone
import io
import json
from pathlib import Path
import threading
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

import pytest

from mymio_heart import studio_twitch_clips as clips
from mymio_heart.studio_clip_render import ClipError
from mymio_heart.voice_import_source import ImportCancelled


@pytest.mark.parametrize("url", [
    "twitch.tv/A_channel/clips", "http://m.twitch.tv/A_CHANNEL/clips/",
    "https://www.twitch.tv/A_channel/clips?filter=clips&range=7d#more",
])
def test_channel_url_keeps_only_the_login(url):
    assert clips.parse_channel(url) == "a_channel"


@pytest.mark.parametrize("url", [
    "https://example.com/twitch.tv/login/clips", "https://twitch.tv@example.org/name/clips",
    "https://twitch.tv:443/name/clips", "twitch.tv//clips", "twitch.tv/a/clip/slug",
    "twitch.tv/a/../clips", "twitch.tv/videos/1234", "twitch.tv/not%2Fa_channel/clips",
    "twitch.tv/na\nme/clips", "twitch.tv/şomeone/clips", "twitch.tv/" + "x" * 26 + "/clips",
])
def test_rejects_non_channel_clips_links(url):
    with pytest.raises(ValueError):
        clips.parse_channel(url)


def _public_page(*ids, more=False, cursor=None):
    edges = [{"cursor": cursor, "node": {
        "slug": key, "title": "Co za gol!", "curator": {"displayName": "Łukasz"},
        "createdAt": "2024-03-19T02:04:05Z", "viewCount": 5, "durationSeconds": 16,
        "url": "https://other.invalid",
    }} for key in ids]
    return {"data": {"user": {"clips": {"edges": edges, "pageInfo": {"hasNextPage": more}}}}}


@pytest.fixture
def server(monkeypatch):
    # Replace only the connection to Twitch. Keep request serialization, bounds and parsing.
    responses = []
    requests = []

    def send(req, *, timeout):
        assert timeout <= 20
        requests.append(req)
        data = responses.pop(0)
        if isinstance(data, Exception):
            raise data
        return io.BytesIO(json.dumps(data).encode())

    monkeypatch.setattr(clips._HTTP, "open", send)
    return responses, requests


def test_public_channel_follows_cursors_deduplicates_and_canonicalises_urls(server):
    responses, requests = server
    responses.extend([_public_page("Slug-A", "Slug_B", more=True, cursor="next"),
                      _public_page("Slug_B", "Last")])
    rows = list(clips.iter_clips("chan", threading.Event()))
    assert [row["id"] for row in rows] == ["Slug-A", "Slug_B", "Last"]
    assert rows[0] == dict(id="Slug-A", title="Co za gol!", creator="Łukasz",
                           created_at="2024-03-19T02:04:05Z", duration=16,
                           views=5, url="https://clips.twitch.tv/Slug-A")
    assert json.loads(requests[1].data)["variables"]["cursor"] == "next"
    assert all(not req.has_header("Authorization") for req in requests)


@pytest.mark.parametrize("tail", [
    _public_page("Other", more=True, cursor="next"),
    _public_page("Other", more=True, cursor=None),
    {"errors": [{"message": "failed integrity check"}]},
    {"data": {"user": None}},
    {"data": {"user": {"clips": {}}}},
    _public_page("https://other.invalid/clip"),
])
def test_partial_public_result_does_not_silently_succeed(server, tail):
    responses, _ = server
    responses.extend([_public_page("First", more=True, cursor="next"), tail])
    pages = clips.iter_clips("chan", threading.Event())
    assert next(pages)["id"] == "First"
    with pytest.raises(ClipError):
        list(pages)


def test_stop_interrupts_listing_before_second_request(server):
    responses, requests = server
    responses.append(_public_page("First", more=True, cursor="next"))
    stop = threading.Event()
    pages = clips.iter_clips("chan", stop)
    assert next(pages)["id"] == "First"
    stop.set()
    with pytest.raises(ImportCancelled):
        next(pages)
    assert len(requests) == 1


def _helix(*ids, cursor=None):
    return {"data": [dict(id=key, creator_name="P", duration=15.5, title=key, view_count=1,
                          created_at="2023-04-15T13:12:11Z") for key in ids],
            "pagination": {"cursor": cursor} if cursor else {}}


def test_authenticated_history_only_sends_token_to_twitch_and_paginates(server):
    responses, requests = server
    responses.extend([{"client_id": "abc"}, {"data": [{"id": "301"}]},
                      _helix("First", cursor="next"), _helix("Second")])
    rows = list(clips.iter_clips("chan", threading.Event(), token="oauth:secret"))
    assert [row["id"] for row in rows] == ["First", "Second"]
    assert rows[1]["duration"] == 15.5
    assert [urlsplit(req.full_url).hostname for req in requests] == [
        "id.twitch.tv", "api.twitch.tv", "api.twitch.tv", "api.twitch.tv"]
    assert all("secret" not in req.full_url for req in requests)
    assert requests[-1].get_header("Authorization") == "Bearer secret"
    query = parse_qs(urlsplit(requests[-1].full_url).query)
    assert query["after"] == ["next"] and query["broadcaster_id"] == ["301"]


def test_full_helix_window_is_bisected_even_without_next_cursor(server):
    responses, requests = server
    responses.append({"data": [{"id": "301"}]})
    for i in range(10):
        responses.append(_helix(*(f"Id{100*i+j}" for j in range(100)),
                                cursor=f"next{i}" if i < 9 else None))
    responses.extend([_helix("FirstHalf", "Id0"), _helix("OtherHalf")])
    rows = list(clips.iter_clips("chan", threading.Event(), client_id="abc", token="secret"))
    assert len(rows) == 1002
    assert {r["id"] for r in rows} >= {"FirstHalf", "OtherHalf", "Id999"}
    bounds = []
    for request in requests[-2:]:
        args = parse_qs(urlsplit(request.full_url).query)
        assert "after" not in args
        bounds.append(tuple(datetime.fromisoformat(args[k][0]) for k in ("started_at", "ended_at")))
    first, second = sorted(bounds)
    assert first[1] == second[0]
    assert second[1] >= datetime.now(timezone.utc) - timedelta(minutes=1)


def test_expired_credentials_do_not_leak_into_error_or_fallback(server):
    responses, requests = server
    responses.append(HTTPError("https://api.twitch.tv", 401, "secret", {}, None))
    with pytest.raises(ClipError) as caught:
        list(clips.iter_clips("chan", threading.Event(), client_id="abc", token="secret"))
    assert "secret" not in str(caught.value)
    assert len(requests) == 1


def test_rate_limit_during_large_scan_resumes_same_page(server):
    responses, requests = server
    responses.extend([{"data": [{"id": "301"}]}, _helix("A", cursor="second"),
                      HTTPError("", 429, "slow down", {"Ratelimit-Reset": "1"}, None), _helix("B")])
    rows = list(clips.iter_clips("chan", threading.Event(), client_id="app", token="secret"))
    assert [row["id"] for row in rows] == ["A", "B"]
    assert requests[-2].full_url == requests[-1].full_url


def test_cancel_during_rate_limit_wait(server):
    responses, requests = server
    responses.append(HTTPError("", 429, "slow down", {"Retry-After": "20"}, None))
    stop = threading.Event()
    timer = threading.Timer(.02, stop.set)
    timer.start()
    try:
        with pytest.raises(ImportCancelled):
            list(clips.iter_clips("chan", stop, client_id="app", token="secret"))
        assert len(requests) <= 1
    finally:
        timer.cancel()


def test_nonempty_channel_clip_file_is_not_overwritten(tmp_path, monkeypatch):
    target = tmp_path / "out.mp4"
    target.write_bytes(b"previous export")
    monkeypatch.setattr(clips, "run_process", lambda *a, **kw: pytest.fail("duplicate download"))
    with pytest.raises(ClipError):
        clips.download_clip(Path("cli"), "ClipId", target, threading.Event(), print)
    assert target.read_bytes() == b"previous export"


@pytest.mark.parametrize("key", ["--help", "..", "https://invalid/", "A\nB", "a\\b", ""])
def test_download_uses_only_clip_slugs(tmp_path, monkeypatch, key):
    monkeypatch.setattr(clips, "run_process", lambda *a, **kw: pytest.fail("unsafe ID"))
    with pytest.raises(ClipError):
        clips.download_clip(Path("cli"), key, tmp_path / "out.mp4", threading.Event(), print)


def test_single_public_download_passes_bounded_arguments_and_commits_only_on_success(tmp_path, monkeypatch):
    target = tmp_path / "out.mp4"
    stop = threading.Event()

    def run(args, **options):
        assert args[1] == "clipdownload"
        assert args[args.index("-u")+1] == "Slug_A-1"
        assert options["cancel"] is stop
        assert 0 < options["timeout"] <= 300
        assert options["max_output"] <= 16 * 1024**2
        Path(args[args.index("-o")+1]).write_bytes(b"clip")
        assert not target.exists()

    monkeypatch.setattr(clips, "run_process", run)
    clips.download_clip(Path("cli"), "Slug_A-1", target, stop, print)
    assert target.read_bytes() == b"clip"


@pytest.mark.parametrize("mode", ["cancelled", "oversize", "empty", "timeout"])
def test_failed_download_leaves_no_partial_media(tmp_path, monkeypatch, mode):
    def run(args, **options):
        path = Path(args[args.index("-o")+1])
        path.write_bytes(b"" if mode == "empty" else b"clip")
        if mode == "cancelled":
            raise ImportCancelled()
        if mode == "timeout":
            raise TimeoutError()
        options["check_running"]()

    monkeypatch.setattr(clips, "run_process", run)
    monkeypatch.setattr(clips, "_MAX_CLIP_BYTES", 3)
    with pytest.raises(ImportCancelled if mode == "cancelled" else ClipError):
        clips.download_clip(Path("cli"), "Slug", tmp_path / "out.mp4", threading.Event(), print)
    assert not list(tmp_path.iterdir())

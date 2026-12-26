"""Channel clip discovery and bounded individual TwitchDownloader downloads."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from http.client import HTTPException
import json
import math
from pathlib import Path
import re
import shutil
import tempfile
import time
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

from .studio_clip_render import ClipError
from .voice_import_source import ImportCancelled, run_process


_LOGIN = r"[a-z0-9_]{1,25}"
_URL = re.compile(rf"(?:https?://)?(?:(?:www|m|go)\.)?twitch\.tv/({_LOGIN})/clips/?(?:[?#][^\s]*)?",
                  re.ASCII | re.I)
_SLUG = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,199}")
_MAX_CLIP_BYTES = 512 * 1024**2
_PUBLIC_QUERY = """
query ClipFarmChannel($login: String!, $cursor: Cursor) {
  user(login: $login) {
    clips(first: 100, after: $cursor, criteria: {filter: ALL_TIME}) {
      edges { cursor node { slug title createdAt durationSeconds viewCount curator { displayName } } }
      pageInfo { hasNextPage }
    }
  }
}"""
_INCOMPLETE = "Twitch returned an incomplete clip list. Retry to check for missing clips."
_UNAVAILABLE = "Twitch could not find this channel. Check the spelling of the channel link."


def parse_channel(url: str) -> str:
    """Never pass user-supplied hosts, query strings or credentials to any tool."""
    match = _URL.fullmatch(url.strip()) if isinstance(url, str) and len(url) <= 2048 else None
    if not match:
        raise ValueError("Paste a channel clips link such as twitch.tv/streamer/clips.")
    return match[1].lower()


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


_HTTP = build_opener(_NoRedirect())


def _check(stop):
    if stop.is_set():
        raise ImportCancelled()


def _fetch(request, stop, *, retry=True):
    _check(stop)
    try:
        with _HTTP.open(request, timeout=12) as response:
            raw = response.read(2 * 1024**2 + 1)
        _check(stop)
        if len(raw) > 2 * 1024**2:
            raise ValueError()
        result = json.loads(raw)
        if not isinstance(result, dict):
            raise ValueError()
        return result
    except HTTPError as exc:
        exc.close()
        if exc.code == 429:
            # Do not restart a long clip history when Twitch resets its quota.
            reset = (exc.headers or {}).get('Ratelimit-Reset', '')
            after = (exc.headers or {}).get('Retry-After', '')
            if retry and (reset or after):
                try:
                    delay = int(after) if after else int(reset) - int(time.time()) + 1
                except ValueError:
                    delay = 61
                if delay <= 60:
                    if stop.wait(max(1, delay)):
                        raise ImportCancelled() from None
                    return _fetch(request, stop, retry=False)
            raise ClipError("Twitch is limiting requests. Wait a minute and retry.") from None
        if exc.code in (401, 403):
            raise ClipError("Twitch denied access. Check your Twitch authorization and retry.") from None
        raise ClipError(_INCOMPLETE) from None
    except (HTTPException, OSError, ValueError, RecursionError):
        raise ClipError("Could not read the clip list from Twitch. Check your connection and retry.") from None


def _cursor(value, seen):
    if not isinstance(value, str) or not value or len(value) > 4096 or value in seen:
        raise ClipError(_INCOMPLETE)
    seen.add(value)
    return value


def _public(login, stop):
    # Same public metadata service as the Twitch VOD importer. Never use login cookies here.
    cursor = None
    previous = set()
    while True:
        body = json.dumps({"query": _PUBLIC_QUERY, "variables": {"login": login, "cursor": cursor}})
        response = _fetch(Request("https://gql.twitch.tv/gql", data=body.encode(), headers={
            "Client-ID": "kimne78kx3ncx6brgo4mv6wki5h1ko", "Content-Type": "text/plain"}), stop)
        if response.get("errors"):
            raise ClipError("Twitch limited public clip listings. Connect Twitch and retry to fetch the remaining clips.")
        user = response["data"]["user"]
        if user is None:
            raise ClipError(_UNAVAILABLE)
        page = user["clips"]
        edges = page["edges"]
        more = page["pageInfo"]["hasNextPage"]
        if not isinstance(edges, list) or not isinstance(more, bool) or (more and not edges):
            raise ClipError(_INCOMPLETE)
        for edge in edges:
            node = edge["node"]
            yield {"id": node["slug"], "creator_name": (node.get("curator") or {}).get("displayName"),
                   "title": node["title"], "view_count": node["viewCount"],
                   "created_at": node["createdAt"], "duration": node["durationSeconds"]}
        if not more:
            return
        cursor = _cursor(edges[-1]["cursor"], previous)


def _helix(login, stop, client_id, token):
    token = token.strip().removeprefix("oauth:")
    if not re.fullmatch(r"[a-zA-Z0-9._~+=-]{1,4096}", token):
        raise ClipError("Enter a valid Twitch access token.")
    if not client_id:
        client_id = _fetch(Request("https://id.twitch.tv/oauth2/validate", headers={
            "Authorization": "OAuth " + token}), stop)["client_id"]
    if not re.fullmatch(r"[a-zA-Z0-9]{1,128}", client_id):
        raise ClipError("Check your Twitch client ID.")

    def fetch(resource, **params):
        url = f"https://api.twitch.tv/helix/{resource}?" + urlencode(params)
        return _fetch(Request(url, headers={
            "Client-Id": client_id, "Authorization": "Bearer " + token}), stop)

    users = fetch("users", login=login)["data"]
    if not users:
        raise ClipError(_UNAVAILABLE)
    broadcaster = users[0]["id"]
    # Get Clips returns about 1,000 results per query, sorted by views.
    # Split saturated windows by whole minutes and deduplicate at the caller.
    end = datetime.now(timezone.utc).replace(second=0, microsecond=0) + timedelta(minutes=1)
    windows = [(datetime(2011, 1, 1, tzinfo=timezone.utc), end)]
    while windows:
        start, end = windows.pop()
        args = {"broadcaster_id": broadcaster, "first": 100,
                "started_at": start.isoformat(), "ended_at": end.isoformat()}
        previous = set()
        count = 0
        while True:
            page = fetch("clips", **args)
            items = page["data"]
            if not isinstance(items, list):
                raise ClipError(_INCOMPLETE)
            yield from items
            count += len(items)
            cursor = page["pagination"].get("cursor")
            if count >= 1000 or (count >= 900 and not cursor):
                minutes = (end - start) // timedelta(minutes=1)
                if minutes <= 1:
                    raise ClipError(_INCOMPLETE)
                mid = start + timedelta(minutes=minutes // 2)
                windows.extend([(start, mid), (mid, end)])
                break
            if not cursor:
                break
            args["after"] = _cursor(cursor, previous)


def iter_clips(login: str, stop, *, client_id: str = "", token: str = ""):
    """Stream distinct clips. Raise ClipError on partial listings so callers can resume."""
    if not isinstance(login, str) or not re.fullmatch(_LOGIN, login):
        raise ClipError("Use a valid Twitch channel name.")
    rows = _helix(login, stop, client_id, token) if token else _public(login, stop)
    seen = set()
    try:
        for row in rows:
            _check(stop)
            key = row["id"]
            if not isinstance(key, str) or not _SLUG.fullmatch(key):
                raise ClipError(_INCOMPLETE)
            if key in seen:
                continue
            duration, views = row["duration"], row["view_count"]
            if (type(duration) not in (int, float) or not math.isfinite(duration) or duration <= 0
                    or type(views) is not int or views < 0 or not isinstance(row["created_at"], str)):
                raise ClipError(_INCOMPLETE)
            seen.add(key)
            yield {"id": key, "title": (row["title"] or "").strip()[:200] or key,
                   "creator": (row.get("creator_name") or "").strip()[:100],
                   "created_at": row["created_at"][:40], "views": views,
                   "duration": duration, "url": f"https://clips.twitch.tv/{key}"}
    except (KeyError, TypeError, IndexError, AttributeError, OverflowError):
        raise ClipError(_INCOMPLETE) from None


def download_clip(cli: Path, clip_id: str, output: Path, stop, report) -> None:
    """Use only a validated slug and publish the result after a complete download."""
    if not isinstance(clip_id, str) or not _SLUG.fullmatch(clip_id):
        raise ClipError("Twitch supplied an invalid clip ID.")
    _check(stop)
    output = output.absolute()
    if output.exists():
        raise ClipError("The clip file already exists. Choose another file name.")
    try:
        with tempfile.TemporaryDirectory(dir=output.parent, prefix=".clip-") as directory:
            folder = Path(directory)
            target = folder / "clip.mp4"

            def check_size():
                _check(stop)
                if shutil.disk_usage(folder).free < 256 * 1024**2:
                    raise ClipError("Studio needs more disk space. Free some space and retry.")
                if target.exists() and target.stat().st_size > _MAX_CLIP_BYTES:
                    raise ClipError("This clip exceeds the 512 MiB file limit.")

            check_size()
            report(0, "Downloading Twitch clip.")
            run_process([cli, "clipdownload", "-u", clip_id, "-o", target, "--temp-path", folder,
                         "--collision", "Exit", "--encode-metadata=false", "--banner=false"],
                        cwd=folder, cancel=stop, check_running=check_size, timeout=300, max_output=4 * 1024**2)
            check_size()
            if not target.is_file() or not target.stat().st_size:
                raise ClipError("Twitch did not return a video for this clip.")
            target.rename(output)
            report(100, "Downloaded Twitch clip.")
    except ClipError:
        raise
    except (OSError, ValueError, TimeoutError):
        raise ClipError("TwitchDownloader could not save this clip. Check public access and retry.") from None

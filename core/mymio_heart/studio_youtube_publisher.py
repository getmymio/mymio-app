"""Desktop YouTube OAuth and resumable uploads for approved Clip Farm exports.

Credentials and provider session URLs stay outside the job store and HTTP responses.
Only the installed OAuth client ID and secret are read from the user's file. All
endpoints are fixed, including the permitted hosts for resumable PUT requests.
"""
from __future__ import annotations

import base64
from contextlib import contextmanager
import ctypes
from datetime import datetime, timezone
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import ipaddress
import json
from pathlib import Path
import re
import secrets
import sys
import threading
import time
from urllib.parse import parse_qs, urlencode, urlsplit

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from .voice_import_files import atomic_json
from .voice_import_source import ImportCancelled

router = APIRouter(prefix='/api/studio/video/youtube')
_SCOPES = ('https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly')
_MANAGE = 'https://www.googleapis.com/auth/youtube.force-ssl'
_API = 'https://www.googleapis.com'
_TOKEN = 'https://oauth2.googleapis.com/token'
_INSERT = _API + '/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status&notifySubscribers=false'
_CHUNK = 8 * 1024 * 1024


class PublishError(ValueError):
    def __init__(self, message, *, retryable=False):
        super().__init__(message)
        self.retryable = retryable


class UploadLimit(PublishError):
    """Stop the channel queue instead of attempting every remaining clip."""
    def __init__(self, message, delay_seconds):
        super().__init__(message)
        self.delay_seconds = delay_seconds


class ReconnectRequired(PublishError):
    """The approval remains valid, but a fresh grant for the same channel is needed."""


def _dpapi(data: bytes, decrypt=False) -> bytes:
    """Protect secrets with the Windows user's credentials, without UI prompts."""
    from ctypes import wintypes

    class Blob(ctypes.Structure):
        _fields_ = [('size', wintypes.DWORD), ('data', ctypes.c_void_p)]

    src = ctypes.create_string_buffer(data)
    incoming, result = Blob(len(data), ctypes.addressof(src)), Blob()
    library = ctypes.windll.crypt32
    transform = library.CryptUnprotectData if decrypt else library.CryptProtectData
    if not transform(ctypes.byref(incoming), None, None, None, None, 1, ctypes.byref(result)):
        raise OSError('Cannot access Windows credential protection.')
    try:
        return ctypes.string_at(result.data, result.size)
    finally:
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(result.data))


class _Vault:
    """Session-only storage if no supported OS credential store is available."""
    def __init__(self, root):
        self.root = root / 'studio-youtube'
        self.memory = {}
        self.keyring = None
        self.service = 'Yap! Clip Farm ' + hashlib.sha256(str(root).encode()).hexdigest()[:20]
        if sys.platform != 'win32':
            try:
                import keyring
                backend = keyring.get_keyring()
                if type(backend).__module__ in ('keyring.backends.macOS', 'keyring.backends.SecretService'):
                    self.keyring = backend
            except Exception:
                pass
        self.persistent = sys.platform == 'win32' or self.keyring is not None

    def read(self, key):
        try:
            if sys.platform == 'win32':
                file = self.root / (key + '.vault')
                if not file.exists():
                    return {}
                data = base64.b64decode(json.loads(file.read_text(encoding='utf-8')))
                return json.loads(_dpapi(data, decrypt=True))
            if self.keyring:
                return json.loads(self.keyring.get_password(self.service, key) or '{}')
            return self.memory.get(key, {})
        except Exception:
            raise PublishError('Could not open secure YouTube storage. Sign in to your original desktop account.') from None

    def write(self, key, value):
        try:
            payload = json.dumps(value, ensure_ascii=False)
            if sys.platform == 'win32':
                atomic_json(self.root / (key + '.vault'), base64.b64encode(_dpapi(payload.encode())).decode())
            elif self.keyring:
                self.keyring.set_password(self.service, key, payload)
            else:
                self.memory[key] = value
        except Exception:
            raise PublishError('Could not save YouTube progress securely. Check disk space and unlock your keychain.') from None


def _request(method, url, headers, data):
    """No redirects. Do not expose provider bodies, access tokens or session URLs in errors."""
    target = urlsplit(url)
    conn = http.client.HTTPSConnection(target.hostname, timeout=60)
    try:
        conn.request(method, target.path + ('?' + target.query if target.query else ''), data, headers)
        response = conn.getresponse()
        raw = response.read(1024 * 1024)
        try:
            body = json.loads(raw) if raw else {}
        except (ValueError, RecursionError):
            body = {}
        return response.status, {k.lower(): v for k, v in response.getheaders()}, body if isinstance(body, dict) else {}
    except (OSError, http.client.HTTPException):
        raise PublishError('YouTube did not respond. Check your connection and retry.', retryable=True) from None
    finally:
        conn.close()


def _check(code, body, headers=None):
    if code in (200, 201, 308):
        return
    error = body.get('error')
    errors = error.get('errors') if isinstance(error, dict) else None
    reason = errors[0].get('reason') if isinstance(errors, list) and errors and isinstance(errors[0], dict) else ''
    if reason in ('quotaExceeded', 'dailyLimitExceeded', 'uploadLimitExceeded'):
        raise UploadLimit('YouTube reached its upload or API limit.', 3600)
    if code == 429 or reason in ('rateLimitExceeded', 'userRateLimitExceeded'):
        wait = (headers or {}).get('retry-after', '')
        seconds = int(wait) if re.fullmatch(r'\d{1,6}', wait) else 0
        raise UploadLimit('YouTube asked us to slow down.', max(900, seconds))
    if code == 408 or code >= 500:
        raise PublishError('YouTube is temporarily unavailable. Retry in a few minutes.', retryable=True)
    if code == 401 or error == 'invalid_grant':
        raise ReconnectRequired('Your YouTube sign-in expired. Reconnect the same channel to resume uploads.')
    if reason in ('invalidPublishAt', 'forbiddenPrivacySetting'):
        raise PublishError('YouTube did not accept that release. Check the video privacy and date in YouTube Studio.')
    if reason in ('insufficientPermissions', 'youtubeSignupRequired'):
        raise ReconnectRequired('Reconnect your YouTube channel and allow both permissions to resume uploads.')
    if code == 403:
        raise PublishError('YouTube denied access. Enable YouTube Data API v3 and allow both permissions when signing in.')
    if code in (404, 410):
        raise PublishError('The YouTube upload session expired. Check YouTube Studio before starting a new upload.')
    raise PublishError('YouTube rejected this request. Check the channel, video details and publication time.')


def _token(config, **values):
    code, _, result = _request('POST', _TOKEN, {'Content-Type': 'application/x-www-form-urlencoded'},
                               urlencode({**config, **values}).encode())
    _check(code, result)
    scopes = set(str(result.get('scope', '')).split())
    if scopes and not set(_SCOPES) <= scopes:
        raise ReconnectRequired('Reconnect your channel and allow both YouTube permissions to upload clips.')
    if not result.get('access_token'):
        raise ReconnectRequired('Google did not return an access token. Reconnect your YouTube channel.')
    return result


def _channel(token):
    code, _, result = _request('GET', _API + '/youtube/v3/channels?part=snippet&mine=true',
                               {'Authorization': 'Bearer ' + token}, None)
    _check(code, result)
    items = result.get('items') or []
    if len(items) != 1 or not items[0].get('id'):
        raise ReconnectRequired('Select one Google account with an active YouTube channel, then reconnect.')
    return {'channel_id': items[0]['id'], 'channel_title': items[0]['snippet']['title']}


class _Publisher:
    def __init__(self, store):
        self.lock = threading.RLock()
        self.refresh_lock = threading.Lock()
        self.vault = _Vault(store.root)
        self.account = self.vault.read('account')
        self.access = ''
        self.deadline = 0
        self.message = ''
        self.attempt = None
        self.busy = set()

    def status(self):
        with self.lock:
            return dict(configured=bool(self.account.get('config')), connected=bool(self.account.get('refresh')),
                        can_schedule_private=bool(self.account.get('refresh') and self.account.get('manage')),
                        pending=bool(self.attempt), channel_title=self.account.get('channel_title', ''),
                        channel_id=self.account.get('channel_id', ''), message=self.message, persistent=self.vault.persistent)

    def configure(self, raw):
        config = raw.get('installed') if isinstance(raw, dict) else None
        if (not isinstance(config, dict)
                or not re.fullmatch(r'[a-zA-Z0-9_-]{1,256}\.apps\.googleusercontent\.com', str(config.get('client_id')))
                or not isinstance(config.get('client_secret'), str)
                or not re.fullmatch(r'[a-zA-Z0-9_-]{1,512}', config['client_secret'])):
            raise PublishError('Choose the desktop OAuth client JSON file from Google Cloud.')
        with self.lock:
            if self.attempt or self.account.get('refresh'):
                raise PublishError('Disconnect YouTube before changing the desktop OAuth client.')
            account = {'config': {k: config[k] for k in ('client_id', 'client_secret')}}
            self.vault.write('account', account)
            self.account = account
            self.message = 'Client saved. Sign in to choose your YouTube channel.'
            return self.status()

    def connect(self, manage=False):
        with self.lock:
            if not self.account.get('config'):
                raise PublishError('Choose a desktop OAuth client JSON first.')
            if self.account.get('refresh') and not manage:
                raise PublishError('Disconnect the current channel before switching accounts.')
            if self.busy:
                raise PublishError('Wait for the current video to finish before changing YouTube permissions.')
            if self.attempt and self.attempt.manage != manage:
                raise PublishError('Finish the current YouTube sign-in first.')
            if not self.attempt:
                try:
                    server = HTTPServer(('127.0.0.1', 0), _Callback)
                except OSError:
                    raise PublishError('Could not start the local sign-in listener. Allow loopback connections and retry.') from None
                server.timeout = .5
                server.publisher = self
                server.manage = manage
                server.expected_channel = self.account.get('channel_id')
                server.state = secrets.token_urlsafe(32)
                server.verifier = secrets.token_urlsafe(56)
                server.redirect = f'http://127.0.0.1:{server.server_port}/'
                challenge = base64.urlsafe_b64encode(hashlib.sha256(server.verifier.encode()).digest()).decode().rstrip('=')
                server.url = 'https://accounts.google.com/o/oauth2/v2/auth?' + urlencode({
                    'client_id': self.account['config']['client_id'], 'redirect_uri': server.redirect,
                    'response_type': 'code', 'state': server.state,
                    'scope': ' '.join((*_SCOPES, _MANAGE) if manage else _SCOPES),
                    'code_challenge': challenge, 'code_challenge_method': 'S256',
                    'access_type': 'offline', 'prompt': 'consent select_account',
                })
                self.attempt = server
                self.message = 'Finish sign-in in your browser within five minutes.'
                threading.Thread(target=self._listen, args=(server,), daemon=True, name='youtube-oauth').start()
            return {**self.status(), 'auth_url': self.attempt.url}

    def _listen(self, server):
        expires = time.monotonic() + 300
        with server:
            while self.attempt is server and time.monotonic() < expires:
                server.handle_request()
        with self.lock:
            if self.attempt is server:
                self.attempt = None
                self.message = 'Sign-in timed out. Connect again.'

    def _cache_access(self, token):
        self.access = token['access_token']
        self.deadline = time.monotonic() + int(token.get('expires_in', 3600)) - 60

    def complete(self, server, code):
        with self.lock:
            if self.attempt is not server:
                return False
            config = self.account['config']
        try:
            if not code:
                raise PublishError('YouTube sign-in cancelled.')
            token = _token(config, code=code, code_verifier=server.verifier,
                           redirect_uri=server.redirect, grant_type='authorization_code')
            if not token.get('refresh_token'):
                raise PublishError('Google did not grant offline access. Reconnect and allow the requested permissions.')
            if server.manage and _MANAGE not in str(token.get('scope','')).split():
                raise PublishError('Allow video management to schedule existing private videos.')
            account = {'config': config, 'refresh': token['refresh_token'], 'manage': server.manage,
                       **_channel(token['access_token'])}
            if server.expected_channel and account['channel_id'] != server.expected_channel:
                raise PublishError('Choose the same YouTube channel to add video management permission.')
            with self.lock:
                if self.attempt is not server:
                    return False
                self.vault.write('account', account)
                self.account = account
                self._cache_access(token)
                self.message = 'YouTube connected.'
                self.attempt = None
                return True
        except Exception as exc:
            with self.lock:
                if self.attempt is server:
                    self.message = str(exc) if isinstance(exc, PublishError) else 'Sign-in failed. Try connecting again.'
                    self.attempt = None
            return False

    def disconnect(self):
        with self.lock:
            if self.busy:
                raise PublishError('Stop the active YouTube upload before disconnecting.')
            self.attempt = None
            refresh = self.account.get('refresh')
            account = {'config': self.account.get('config')}
            self.vault.write('account', account)
            self.account, self.access = account, ''
            self.message = 'YouTube disconnected.'
            if refresh:
                try:
                    code, _, _ = _request('POST', 'https://oauth2.googleapis.com/revoke',
                                          {'Content-Type': 'application/x-www-form-urlencoded'},
                                          urlencode({'token': refresh}).encode())
                    if code != 200:
                        raise PublishError('Revocation failed.')
                except PublishError:
                    self.message = 'Disconnected locally. Remove access in your Google Account to revoke the grant.'
            return self.status()

    def send(self, method, url, headers, data):
        for attempt in range(2):
            # Active transfers pin the account. Keep slow token renewals out of
            # the lock used by the status panel and application shutdown.
            with self.refresh_lock:
                if attempt or not self.access or time.monotonic() >= self.deadline:
                    self.access = ''
                    token = _token(self.account['config'], refresh_token=self.account['refresh'], grant_type='refresh_token')
                    if _channel(token['access_token'])['channel_id'] != self.account['channel_id']:
                        raise ReconnectRequired('Google returned a different channel. Reconnect the channel you approved.')
                    self._cache_access(token)
                auth = {'Authorization': 'Bearer ' + self.access}
            code, response, body = _request(method, url, {**headers, **auth}, data)
            if code != 401 or attempt:
                _check(code, body, response)
                return code, response, body


class _Callback(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(3)
        super().setup()

    def log_message(self, *args):
        pass  # OAuth codes are in the browser URL.

    def do_GET(self):
        server = self.server
        try:
            url = urlsplit(self.path)
            fields = parse_qs(url.query, max_num_fields=24)
            valid = (self.headers.get('Host') == urlsplit(server.redirect).netloc and url.path == '/'
                     and secrets.compare_digest((fields.get('state') or [''])[0], server.state))
        except (ValueError, TypeError):
            valid = False
        ok = valid and server.publisher.complete(server, (fields.get('code') or [''])[0])
        self.send_response(200 if ok else 400)
        self.send_header('Content-Type', 'text/plain; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.end_headers()
        self.wfile.write(b'YouTube connected. Close this tab and return to Clip Farm.' if ok else
                         b'YouTube was not connected. Return to Clip Farm for details.')


def _publisher(store):
    with store.lock:
        if not hasattr(store, '_youtube_publisher'):
            store._youtube_publisher = _Publisher(store)
        return store._youtube_publisher


def status(store):
    return _publisher(store).status()


def close(store):
    publisher = getattr(store, '_youtube_publisher', None)
    if publisher:
        with publisher.lock:
            publisher.attempt = None


def require_desktop(request, changing=True):
    try:
        local = bool(request.client and ipaddress.ip_address(request.client.host).is_loopback)
    except ValueError:
        local = False
    if not local or changing and request.headers.get('X-Mymio-YouTube') != '1':
        raise HTTPException(403, 'Manage YouTube uploads on this computer in Clip Farm.')


def _response(request, action, *args):
    require_desktop(request, changing=action != 'status')
    try:
        result = getattr(_publisher(request.app.state.store), action)(*args)
    except PublishError as exc:
        raise HTTPException(400, str(exc)) from None
    return JSONResponse(result, headers={'Cache-Control': 'no-store'})


@router.get('/status')
def connection_status(request: Request):
    return _response(request, 'status')


@router.post('/config')
async def configure(request: Request):
    require_desktop(request)
    raw = bytearray()
    async for part in request.stream():
        if len(raw) + len(part) > 16384:
            raise HTTPException(413, 'Select a desktop OAuth client JSON file smaller than 16 KB.')
        raw.extend(part)
    try:
        config = json.loads(raw)
    except (ValueError, RecursionError):
        raise HTTPException(400, 'Select the desktop OAuth client JSON file from Google Cloud.') from None
    return await run_in_threadpool(_response, request, 'configure', config)


@router.post('/connect')
def connect(request: Request, manage: bool = False):
    return _response(request, 'connect', manage)


@router.post('/disconnect')
def disconnect(request: Request):
    return _response(request, 'disconnect')


def _session_url(url):
    """Never follow arbitrary redirects or send a bearer token to an untrusted session."""
    try:
        parts = urlsplit(url)
        valid = (isinstance(url, str) and len(url) <= 8192 and url.isascii()
                 and not re.search(r'[\x00-\x20\x7f\\]', url)
                 and parts.scheme == 'https' and parts.netloc in ('www.googleapis.com', 'youtube.googleapis.com')
                 and parts.path == '/upload/youtube/v3/videos' and not parts.fragment
                 and parse_qs(parts.query, max_num_fields=24).get('upload_id'))
    except (ValueError, TypeError):
        valid = False
    if not valid:
        raise PublishError('YouTube did not provide a valid upload address. No clip was sent there.')
    return url


def _metadata(title, description, tags, publish_at, made_for_kids, privacy):
    if not isinstance(title, str) or not title.strip() or len(title) > 100 or '<' in title or '>' in title:
        raise PublishError('Use a title of 1 to 100 characters without angle brackets.')
    if not isinstance(description, str) or len(description.encode()) > 5000 or '<' in description or '>' in description:
        raise PublishError('Shorten the description to 5,000 bytes and remove any angle brackets.')
    snippet = {'title': title, 'description': description, 'categoryId': '22'}
    if tags:
        if (not isinstance(tags, list) or any(not isinstance(tag, str) or not tag.strip() for tag in tags)
                or sum(len(tag) + 2 * (' ' in tag) for tag in tags) + len(tags) - 1 > 500):
            raise PublishError('Use non-empty YouTube tags with a combined length of at most 500 characters.')
        snippet['tags'] = tags
    if privacy not in ('private', 'public', 'unlisted'):
        raise PublishError('Choose a YouTube visibility setting.')
    if publish_at and privacy != 'private':
        raise PublishError('Scheduled releases must start private. Choose a schedule or upload immediately.')
    options = {'privacyStatus': privacy}
    if made_for_kids is not None:
        if not isinstance(made_for_kids, bool):
            raise PublishError('Choose whether this video is made for children.')
        options['selfDeclaredMadeForKids'] = made_for_kids
    if publish_at:
        try:
            date = datetime.fromisoformat(publish_at)
            if not date.tzinfo:
                raise ValueError
            options['publishAt'] = date.astimezone(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')
        except (TypeError, ValueError, OverflowError):
            raise PublishError('Choose a future publication time with a time zone.') from None
    return json.dumps({'snippet': snippet, 'status': options}, ensure_ascii=False).encode(), options.get('publishAt')


def _check_schedule(when):
    # A date that passes during an interrupted upload could publish immediately.
    if when and datetime.fromisoformat(when) <= datetime.now(timezone.utc):
        raise PublishError('The publication time has passed. Choose a future time and review the clip again.')


def _cancelled(stop):
    if stop and (stop() if callable(stop) else stop.is_set()):
        raise ImportCancelled()


def _finish(publisher, key, fingerprint, body):
    video_id = body.get('id')
    if not isinstance(video_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', video_id):
        raise PublishError('YouTube did not confirm the video ID. Retry to check this upload before creating another.')
    state = body.get('status') or {}
    result = {'video_id': video_id, 'url': 'https://youtu.be/' + video_id,
              'privacy': state.get('privacyStatus', 'private'), 'publish_at': state.get('publishAt')}
    publisher.vault.write(key, {'fingerprint': fingerprint, 'complete': result})
    return result


def _offset(headers, size):
    raw = headers.get('range', '')
    if not raw:
        return 0
    match = re.fullmatch(r'bytes=0-(\d{1,13})', raw)
    if not match or int(match[1]) + 1 >= size:
        raise PublishError('YouTube returned an invalid upload position. Verify the clip in YouTube Studio.')
    return int(match[1]) + 1


def _transfer(publisher, path, key, metadata, channel_id, when, stop, report):
    size = path.stat().st_size
    if path.suffix.lower() != '.mp4' or not 0 < size <= 256 * 1024**3:
        raise PublishError('Choose a finished, non-empty MP4 export up to 256 GiB.')
    with path.open('rb') as video:
        # Bind resumable uploads to the approved channel, metadata and exact file.
        signature = hashlib.sha256(channel_id.encode() + b'\0')
        while block := video.read(_CHUNK):
            _cancelled(stop)
            signature.update(block)
        fingerprint = {'source': signature.hexdigest(), 'metadata': hashlib.sha256(metadata).hexdigest()}
        record = publisher.vault.read(key)
        _cancelled(stop)
        if record:
            previous = record['fingerprint']
            if previous['source'] != fingerprint['source']:
                raise PublishError('The file or channel changed. Review and approve a new upload.')
            complete = record.get('complete')
            if not complete:
                url = _session_url(record.get('url'))
                code, headers, body = publisher.send('PUT', url, {'Content-Range': f'bytes */{size}'}, b'')
                if code == 308:
                    offset = _offset(headers, size)
                else:
                    complete = _finish(publisher, key, previous, body)
            if complete:
                if previous != fingerprint:
                    raise PublishError('Already uploaded with the previous settings. Make changes in YouTube Studio.')
                return complete
        # A fresh approval may change the schedule or audience. Start a replacement
        # session only after YouTube confirms that the original was incomplete.
        if not record or record['fingerprint'] != fingerprint:
            _cancelled(stop)
            _check_schedule(when)
            _, headers, _ = publisher.send('POST', _INSERT, {
                'Content-Type': 'application/json; charset=utf-8', 'X-Upload-Content-Length': str(size),
                'X-Upload-Content-Type': 'video/mp4',
            }, metadata)
            url = _session_url(headers.get('location'))
            publisher.vault.write(key, {'fingerprint': fingerprint, 'url': url})
            offset = 0
        while offset < size:
            _cancelled(stop)
            _check_schedule(when)
            if report:
                report(offset * 100 // size, 'Sending your clip to YouTube')
            video.seek(offset)
            chunk = video.read(min(_CHUNK, size - offset))
            if not chunk:
                raise PublishError('The clip changed during upload. Export it again and review before sending.')
            code, headers, body = publisher.send('PUT', url, {
                'Content-Type': 'video/mp4', 'Content-Range': f'bytes {offset}-{offset + len(chunk) - 1}/{size}',
            }, chunk)
            if code != 308:
                return _finish(publisher, key, fingerprint, body)
            next_offset = _offset(headers, size)
            if not offset < next_offset <= offset + len(chunk):
                raise PublishError('YouTube did not confirm the last chunk. Retry to check the upload position.', retryable=True)
            offset = next_offset


def upload_video(store, path: Path, *, upload_id: str, channel_id: str, title: str, description: str = '',
                 tags: list[str] | None = None, publish_at: str | None = None, made_for_kids: bool | None = None,
                 privacy: str = 'private', stop=None, report=None) -> dict:
    """Upload one approved MP4. Retries must keep the same upload_id and approval."""
    _cancelled(stop)
    publisher = _publisher(store)
    metadata, when = _metadata(title, description, tags, publish_at, made_for_kids, privacy)
    if not upload_id:
        raise PublishError('This clip needs an approved upload ID.')
    key = 'upload-' + hashlib.sha256(upload_id.encode()).hexdigest()
    with _approved_operation(publisher, key, channel_id):
        try:
            return _transfer(publisher, Path(path), key, metadata, channel_id, when, stop, report)
        except OSError:
            raise PublishError('Could not read this export. Restore the original MP4 or export the clip again.') from None


@contextmanager
def _approved_operation(publisher, key, channel_id, *, manage=False):
    with publisher.lock:
        if not channel_id or channel_id != publisher.account.get('channel_id') or not publisher.account.get('refresh'):
            raise ReconnectRequired('Reconnect the YouTube channel you approved for this upload.')
        if manage and not publisher.account.get('manage'):
            raise ReconnectRequired('Allow video management to schedule existing private videos.')
        if key in publisher.busy:
            raise PublishError('This clip is already uploading.')
        publisher.busy.add(key)
    try:
        yield
    except ReconnectRequired as error:
        # Clear only the stale grant. Keep the client and upload sessions for a safe resume.
        with publisher.lock:
            publisher.account = {'config': publisher.account.get('config')}
            publisher.access = ''
            publisher.message = str(error)
            publisher.vault.write('account', publisher.account)
        raise
    finally:
        with publisher.lock:
            publisher.busy.discard(key)


def schedule_video(store, *, video_id, channel_id, publish_at, stop=None):
    """Set a private upload's first publication date, without resending any media."""
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', video_id or '') or not publish_at:
        raise PublishError('Choose a private YouTube video and a future release time.')
    _, when = _metadata('Schedule', '', None, publish_at, None, 'private')
    publisher = _publisher(store)
    endpoint = _API + '/youtube/v3/videos'
    with _approved_operation(publisher, 'schedule-'+video_id, channel_id, manage=True):
        _cancelled(stop)
        _check_schedule(when)
        _, _, body = publisher.send('GET', endpoint+'?part=snippet,status&id='+video_id, {}, None)
        videos = body.get('items') or []
        if len(videos)!=1 or videos[0].get('id')!=video_id or videos[0].get('snippet',{}).get('channelId')!=channel_id:
            raise PublishError('This video is missing or belongs to a different YouTube channel.')
        video = videos[0]
        status = video.get('status') or {}
        if status.get('privacyStatus')!='private' or status.get('uploadStatus') in ('failed','rejected','deleted'):
            raise PublishError('Choose a private video that has never been published.')
        if not status.get('publishAt'):
            # videos.update resets these writable properties when omitted. Leave snippet untouched.
            required = ('license','embeddable','publicStatsViewable')
            if any(status.get(k) is None for k in required):
                raise PublishError('Could not verify all privacy settings. Check this video in YouTube Studio.')
            fields = (*required, 'selfDeclaredMadeForKids', 'containsSyntheticMedia')
            keep = {k:status[k] for k in fields if k in status}
            keep.update(privacyStatus='private', publishAt=when)
            payload = json.dumps(dict(id=video_id,status=keep)).encode()
            headers = {'Content-Type':'application/json; charset=utf-8'}
            if video.get('etag'):
                headers['If-Match'] = video['etag']
            _cancelled(stop)
            _check_schedule(when)
            _, _, video = publisher.send('PUT', endpoint+'?part=status', headers, payload)
            status = video.get('status') or {}
        # A retry after a lost acknowledgement may already have the expected date.
        actual = status.get('publishAt')
        if (video.get('id')!=video_id or status.get('privacyStatus')!='private' or not actual
                or datetime.fromisoformat(actual)!=datetime.fromisoformat(when)):
            raise PublishError('YouTube has a different schedule. Check the release in YouTube Studio.')
        return dict(video_id=video_id, publish_at=when)

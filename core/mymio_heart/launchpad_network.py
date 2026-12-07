"""Isolated, explicitly enabled local-network listener for the Live Launchpad."""
import asyncio
from collections import Counter
from contextlib import nullcontext
from datetime import datetime, timezone
import errno
import hashlib
import hmac
import ipaddress
import json
import logging
import os
from pathlib import Path
import re
import secrets
import socket
import ssl
import sys
import time
from typing import Annotated, Literal

from fastapi import APIRouter, FastAPI, HTTPException, Request, WebSocket
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response
from pydantic import BaseModel, ConfigDict, Field
import uvicorn

from .launchpad_discovery import HOSTNAME, AdvertiseError, announce_launchpad
from .launchpad_socket import MAX_MESSAGE, PadSockets


CODE_SECONDS, SESSION_SECONDS = 300, 12 * 3600
COOKIE = 'mymio_pad_device'
STANDARD_PORT = {'http': 80, 'https': 443}
INTERFACE_CHECK_SECONDS = 15
PRIVATE_RANGES = tuple(ipaddress.ip_network(cidr) for cidr in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16'))
ASSET = re.compile(r"""(?<![\w-])static/(?:chunks|media)/[a-zA-Z0-9_./~%-]+\.(?:css|js|woff2?|ttf|svg|png|webp|avif)\b""")
MEDIA = re.compile(r"""(?:\.\./media/|/static/media/)([a-zA-Z0-9_~%-]+\.(?:woff2?|ttf|svg|png|webp|avif))\b""")


def local_addresses() -> list[str]:
    candidates = set()
    try:
        candidates.update(info[4][0] for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET))
    except OSError:
        pass
    if sys.platform.startswith('linux'):
        # A local hostname can resolve to loopback even with a working Wi-Fi adapter.
        import fcntl
        import struct
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            for _, name in socket.if_nameindex():
                try:
                    info = fcntl.ioctl(probe, 0x8915, struct.pack('256s', name.encode()[:15]))
                    candidates.add(socket.inet_ntoa(info[20:24]))
                except OSError:
                    continue
    addresses = (ipaddress.ip_address(candidate) for candidate in candidates)
    return [str(ip) for ip in sorted(ip for ip in addresses if any(ip in network for network in PRIVATE_RANGES))]


def listen_ports(scheme):
    return STANDARD_PORT[scheme], 8766, 0


def open_listener(address, scheme):
    for port in listen_ports(scheme):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            sock.bind((address, port))
            sock.listen(32)
            sock.setblocking(False)
            return sock
        except OSError as exc:
            sock.close()
            busy = exc.errno in (errno.EADDRINUSE, errno.EACCES, errno.EPERM) or getattr(exc, 'winerror', None) in (10048, 10013)
            if not port or not busy:
                raise


def host_port(host, port, scheme):
    return host if port == STANDARD_PORT[scheme] else f'{host}:{port}'


async def supports_friendly_tls(address: str, port: int, cert: str) -> bool:
    # The configured chain is the local trust anchor for checking this server's
    # name. The phone checks the same name against its own trusted certificates.
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.verify_flags |= ssl.VERIFY_X509_PARTIAL_CHAIN
    writer = None
    try:
        context.load_verify_locations(cafile=cert)
        async with asyncio.timeout(3):
            _, writer = await asyncio.open_connection(address, port, ssl=context, server_hostname=HOSTNAME)
        return True
    except (OSError, TimeoutError):
        return False
    finally:
        if writer:
            writer.close()
            try:
                await asyncio.wait_for(writer.wait_closed(), 1)
            except (OSError, TimeoutError):
                pass


class PadFiles:
    """Only the pad document, its exported chunks and their local media."""
    def __init__(self, root: Path, *, extension=False):
        self.root = root.resolve()
        self.extension = extension
        prefix = '/live/launchpad' if extension else '/live'
        self.files = {}
        self.document = b''
        self.document_version = None
        self.entry = self.root / ('index.html' if extension else 'launchpad/index.html')
        entry = self.entry
        if not self.add('/live/launchpad/', entry):
            return
        before = self.version(entry)
        self.document = entry.read_bytes()
        page_dir = entry.parent
        self.add('/live/launchpad/index.html', entry)
        for name in ('icon.svg', 'launchpad.webmanifest'):
            self.add(f'{prefix}/{name}', self.root / name)
        documents = []
        for page_file in page_dir.glob('*.txt'):
            if page_file.name == 'index.txt' or page_file.name.startswith('__next.'):
                if self.add('/live/launchpad/' + page_file.name, page_file):
                    documents.append(page_file)
        segment = page_dir / '__next.launchpad' / '__PAGE__.txt'
        if self.add('/live/launchpad/__next.launchpad/__PAGE__.txt', segment):
            documents.append(segment)
        assets = set(ASSET.findall(self.document.decode('utf-8')))
        for document in documents:
            assets.update(ASSET.findall(document.read_text(encoding='utf-8')))
        complete = bool(self.document)
        for name in assets:
            path = self.root / '_next' / name
            if not self.add(f'{prefix}/_next/{name}', path):
                complete = False
                continue
            if path.suffix == '.css':
                for resource in MEDIA.findall(path.read_text(encoding='utf-8')):
                    if not self.add(f'{prefix}/_next/static/media/{resource}', self.root / '_next/static/media' / resource):
                        complete = False
        if complete and len(self.document) == before[1] and before == self.version(entry):
            self.document_version = before

    @staticmethod
    def version(entry: Path):
        stat = entry.stat()
        return stat.st_mtime_ns, stat.st_size

    def refreshed(self):
        if self.version(self.entry) == self.document_version:
            return self
        candidate = PadFiles(self.root, extension=self.extension)
        if candidate.document_version is None:
            raise OSError('Launchpad export is incomplete.')
        return candidate

    def add(self, url: str, path: Path) -> bool:
        resolved = path.resolve()
        if not resolved.is_relative_to(self.root) or not resolved.is_file():
            return False
        self.files[url] = resolved
        return True


class NetworkChange(BaseModel):
    model_config = ConfigDict(extra='forbid')
    enabled: bool
    address: Annotated[str, Field(max_length=45)] | None = None
    renew_code: bool = False
    revoke: bool = False
    role: Literal['operator', 'moderator'] | None = None


class PadServer(uvicorn.Server):
    # Only the process-wide Heart server should own signal handlers.
    def capture_signals(self):
        return nullcontext()


class LaunchpadTransport:
    def __init__(self, application, service):
        self.application = application
        self.service = service
        self.sockets = PadSockets(service)
        self.lock = asyncio.Lock()
        self.network_server = None
        self.server_task = None
        self.network_watch = None
        self.network_error = None
        self.address = ''
        self.port = 0
        self.scheme = 'http'
        self.advertisement = None
        self.friendly_notice = None
        self.code = ''
        self.code_role = 'operator'
        self.code_deadline = 0.0
        self.sessions = {}
        self.attempts = Counter()
        self.addresses = []
        self.checked = 0.0

    def notify(self):
        self.sockets.notify()

    def clear_devices(self):
        self.sessions.clear()
        self.code = ''
        self.code_deadline = 0
        self.attempts.clear()
        self.notify()

    def issue_code(self, role=None):
        self.code_role = role or self.code_role
        self.code = f'{secrets.randbelow(1_000_000):06d}'
        self.code_deadline = time.monotonic() + CODE_SECONDS
        self.attempts.clear()

    def prune(self):
        now = time.monotonic()
        self.sessions = {digest: session for digest, session in self.sessions.items() if session[0] > now}
        if now >= self.code_deadline:
            self.code = ''

    def paired(self, token):
        return self.device_role(token) is not None

    def device_role(self, token):
        if not token or len(token) > 64:
            return None
        expiry, role = self.sessions.get(hashlib.sha256(token.encode()).digest(), (0, None))
        return role if expiry > time.monotonic() else None

    def accept_code(self, peer: str, code: str) -> str:
        self.prune()
        if not self.code:
            raise HTTPException(409, 'Open Wi-Fi sharing on the desktop and get a new pairing code.')
        if self.attempts[peer] >= 5 or self.attempts.total() >= 20:
            raise HTTPException(429, 'Too many guesses. Get a new pairing code on the desktop.')
        if not re.fullmatch(r'[0-9]{6}', code) or not hmac.compare_digest(self.code, code):
            self.attempts[peer] += 1
            raise HTTPException(403, 'That pairing code does not match. Check the six digits on the desktop.')
        if len(self.sessions) >= 12:
            raise HTTPException(409, 'All device slots are in use. Disconnect the paired devices on the desktop.')
        self.code = ''
        self.attempts.clear()
        token = secrets.token_urlsafe(32)
        self.sessions[hashlib.sha256(token.encode()).digest()] = (time.monotonic() + SESSION_SECONDS, self.code_role)
        return token

    async def known_addresses(self, force=False):
        if force or time.monotonic() - self.checked > 12:
            self.addresses = await asyncio.to_thread(local_addresses)
            self.checked = time.monotonic()
        return self.addresses

    async def status(self):
        async with self.lock:
            return await self._status()

    async def _check_listener(self, addresses):
        if self.server_task is None:
            return
        if self.server_task.done():
            self.network_error = 'The Wi-Fi listener stopped. Turn Wi-Fi sharing on again to reconnect.'
        elif self.address not in addresses:
            self.network_error = 'Wi-Fi sharing stopped because its address is no longer on this computer. Reconnect Wi-Fi or choose an available address, then turn sharing on.'
        else:
            return
        await self.stop_listener()

    async def watch_listener(self, task):
        # Withdrawal must also happen when nobody has the Devices dialog open.
        while self.server_task is task:
            await asyncio.wait({task}, timeout=INTERFACE_CHECK_SECONDS)
            async with self.lock:
                if self.server_task is task:
                    await self._check_listener(await self.known_addresses())

    async def _status(self):
        self.prune()
        addresses = await self.known_addresses()
        await self._check_listener(addresses)
        enabled = self.server_task is not None
        remaining = max(0, self.code_deadline - time.monotonic())
        friendly = enabled and self.advertisement is not None
        return {'enabled': enabled, 'addresses': list(addresses), 'address': self.address if enabled else None,
                'port': self.port if enabled else 0, 'urls': [f'{self.scheme}://{host_port(self.address, self.port, self.scheme)}/live/launchpad/'] if enabled else [],
                'friendly_url': f'{self.scheme}://{host_port(HOSTNAME, self.port, self.scheme)}/launchpad' if friendly else None,
                'friendly_notice': self.friendly_notice if enabled else None,
                'error': self.network_error,
                'pair_code': self.code or None, 'paired_devices': len(self.sessions), 'pair_role': self.code_role,
                'pair_expires_at': datetime.fromtimestamp(time.time() + remaining, timezone.utc).isoformat() if self.code else None}

    async def change(self, change: NetworkChange):
        async with self.lock:
            if not change.enabled:
                await self.stop_listener()
                self.network_error = None
                return await self._status()
            addresses = await self.known_addresses(force=True)
            address = change.address or (self.address if self.address in addresses else next(iter(addresses), None))
            if not address or address not in addresses:
                raise HTTPException(409, 'Connect this computer to the same private network as your device, then choose an available network address.')
            if not self.server_task or self.server_task.done() or address != self.address:
                await self.stop_listener()
                await self.start_listener(address)
                self.issue_code(change.role)
                self.network_error = None
            elif change.revoke:
                self.clear_devices()
                self.issue_code(change.role)
            elif change.renew_code or change.role is not None and change.role != self.code_role:
                self.issue_code(change.role)
            return await self._status()

    async def start_listener(self, address):
        manager = getattr(self.application.state, 'extensions', None)
        installed = manager.site('launchpad') if manager else None
        root = installed or Path(os.getenv('MYMIO_LIVE_DIR', Path(__file__).resolve().parents[2] / 'apps/live/out'))
        cert, key = os.getenv('MYMIO_LAUNCHPAD_TLS_CERT'), os.getenv('MYMIO_LAUNCHPAD_TLS_KEY')
        if bool(cert) != bool(key):
            raise HTTPException(409, 'Configure both the Launchpad TLS certificate and its private key to share over HTTPS.')
        files = await asyncio.to_thread(PadFiles, root, extension=installed is not None)
        if '/live/launchpad/' not in files.files:
            raise HTTPException(503, 'The Launchpad page is missing from the local Mymio Live installation. Rebuild or update Live, then try again.')
        scheme = 'https' if cert else 'http'
        sock = None
        try:
            sock = open_listener(address, scheme)
            port = sock.getsockname()[1]
            app = self.make_remote(files, address, port, scheme)
            # OpenSSL otherwise prompts on the hidden service console when a
            # provided key is encrypted. Plain keys ignore the password.
            key_password = (os.getenv('MYMIO_LAUNCHPAD_TLS_PASSWORD') or secrets.token_hex(16)) if cert else None
            config = uvicorn.Config(app, host=address, port=port, lifespan='off', proxy_headers=False,
                                    log_config=None, access_log=False, server_header=False, backlog=32,
                                    ws_max_size=MAX_MESSAGE, ws_max_queue=8, ws_per_message_deflate=False,
                                    ssl_certfile=cert, ssl_keyfile=key, ssl_keyfile_password=key_password,
                                    limit_concurrency=64,
                                    timeout_keep_alive=5, timeout_graceful_shutdown=3)
            if cert:
                try:
                    await asyncio.to_thread(config.load)
                except (OSError, ValueError) as error:
                    raise HTTPException(409, 'The HTTPS certificate and private key could not be loaded. Check the configured PEM files.') from error
            server = PadServer(config)
            self.network_server = server
            self.server_task = asyncio.create_task(server.serve(sockets=[sock]))
            async with asyncio.timeout(5):
                while not server.started:
                    if self.server_task.done():
                        self.server_task.result()
                        raise RuntimeError('Listener stopped during startup.')
                    await asyncio.sleep(.025)
            self.address, self.port, self.scheme = address, port, scheme
            if cert and not await supports_friendly_tls(address, port, cert):
                self.friendly_notice = f'The configured HTTPS certificate could not be verified for {HOSTNAME}. Use the direct IP address if it is covered by that certificate.'
            else:
                try:
                    self.advertisement = await announce_launchpad(address, port, scheme)
                    if port != STANDARD_PORT[scheme]:
                        self.friendly_notice = f'Port {STANDARD_PORT[scheme]} is unavailable on this computer. Include port {port} when entering the address.'
                except AdvertiseError as error:
                    self.friendly_notice = str(error)
                except Exception:
                    logging.getLogger(__name__).exception('Could not announce the local Launchpad name.')
                    self.friendly_notice = 'The local name could not be announced. Use the direct IP address.'
            self.network_watch = asyncio.create_task(self.watch_listener(self.server_task))
        except BaseException as error:
            try:
                await self.stop_listener()
            finally:
                if sock is not None:
                    sock.close()
            if isinstance(error, (OSError, TimeoutError, RuntimeError)):
                raise HTTPException(503, 'Mymio could not open that network address. Choose another address or check the local firewall.') from error
            raise

    async def stop_listener(self):
        self.clear_devices()
        watch, self.network_watch = self.network_watch, None
        if watch and watch is not asyncio.current_task():
            watch.cancel()
            await asyncio.gather(watch, return_exceptions=True)
        advertisement, self.advertisement = self.advertisement, None
        self.friendly_notice = None
        if advertisement:
            try:
                await advertisement.close()
            except Exception:
                logging.getLogger(__name__).warning('Could not withdraw the local Launchpad name.', exc_info=True)
        server, task = self.network_server, self.server_task
        self.network_server, self.server_task = None, None
        self.address, self.port, self.scheme = '', 0, 'http'
        if server and task:
            server.should_exit = True
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=6)
            except TimeoutError:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            except asyncio.CancelledError:
                if not task.cancelled():
                    raise
            except Exception:
                logging.getLogger(__name__).warning('The local Launchpad listener ended unexpectedly.', exc_info=True)
            finally:
                for listener in getattr(server, 'servers', ()):
                    listener.close()
                    await listener.wait_closed()

    async def close(self):
        async with self.lock:
            await self.stop_listener()
            await self.sockets.close()

    def make_remote(self, files: PadFiles, address: str, port: int, scheme='http') -> FastAPI:
        app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
        refresh_lock = asyncio.Lock()
        origins = {}
        for hostname in (address, HOSTNAME):
            authority = host_port(hostname, port, scheme)
            origins[authority] = f'{scheme}://{authority}'
            origins[f'{hostname}:{port}'] = origins[authority]

        def matching_origin(connection, required=False):
            hosts = connection.headers.getlist('host')
            supplied = connection.headers.getlist('origin')
            if len(hosts) != 1:
                return None
            origin = origins.get(hosts[0].lower())
            if not origin or (not supplied and required) or len(supplied) > 1:
                return None
            if supplied:
                label, separator, site = supplied[0].lower().partition('://')
                if not separator or label != scheme or origins.get(site) != origin:
                    return None
            return origin

        @app.middleware('http')
        async def local_authority(request: Request, call_next):
            origin = matching_origin(request)
            if origin is None:
                return JSONResponse({'detail': 'Use the Wi-Fi address shown in Mymio Live.'}, status_code=403)
            ws_origin = origin.replace('http', 'ws', 1)
            response = await call_next(request)
            response.headers['X-Content-Type-Options'] = 'nosniff'
            response.headers['Referrer-Policy'] = 'no-referrer'
            asset = request.url.path.startswith(('/live/_next/static/', '/live/launchpad/_next/static/'))
            response.headers['Cache-Control'] = 'private, max-age=86400, immutable' if asset else 'no-store'
            response.headers['Content-Security-Policy'] = (
                "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
                "img-src 'self' data: blob: https://static-cdn.jtvnw.net; font-src 'self'; media-src 'self' blob:; manifest-src 'self'; "
                f"connect-src 'self' {ws_origin}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
            return response

        @app.get('/api/launchpad/access')
        async def access(request: Request):
            role = self.device_role(request.cookies.get(COOKIE))
            return {'remote': True, 'paired': role is not None, **({'role': role} if role == 'moderator' else {})}

        @app.post('/api/launchpad/pair')
        async def pair(request: Request):
            if matching_origin(request, required=True) is None or request.headers.get('content-type', '').split(';')[0].strip() != 'application/json':
                raise HTTPException(403, 'Pair from the Launchpad page on this device.')
            raw = bytearray()
            async for chunk in request.stream():
                if len(raw) + len(chunk) > 128:
                    raise HTTPException(413, 'Enter the six digits shown on the desktop.')
                raw.extend(chunk)
            try:
                body = json.loads(raw)
                if not isinstance(body, dict) or not isinstance(body.get('code'), str):
                    raise ValueError()
            except (ValueError, UnicodeError):
                raise HTTPException(400, 'Enter the six digits shown on the desktop.') from None
            token = self.accept_code(request.client.host, body['code'])
            response = JSONResponse({'remote': True, 'paired': True})
            response.set_cookie(COOKIE, token, max_age=SESSION_SECONDS, httponly=True, secure=scheme == 'https',
                                samesite='strict', path='/')
            return response

        @app.websocket('/ws/launchpad')
        async def stream(ws: WebSocket):
            if matching_origin(ws, required=True) is None:
                await ws.close(code=1008)
                return
            token = ws.cookies.get(COOKIE)
            actor = hashlib.sha256(token.encode()).digest() if token and len(token) <= 64 else None
            await self.sockets.connect(ws, lambda: self.paired(token), actor, self.device_role(token) or 'operator')

        @app.get('/')
        @app.get('/live/launchpad')
        @app.get('/launchpad')
        @app.get('/launchpad/')
        @app.get('/lunchpad')
        @app.get('/lunchpad/')
        async def root():
            return RedirectResponse('/live/launchpad/')

        @app.get('/live/{resource:path}')
        async def static(resource: str):
            nonlocal files
            if resource in ('launchpad/', 'launchpad/index.html'):
                async with refresh_lock:
                    try:
                        files = await asyncio.to_thread(files.refreshed)
                    except (OSError, UnicodeError):
                        raise HTTPException(503, 'Mymio Live is updating. Refresh the Launchpad in a moment.',
                                            headers={'Retry-After': '2'}) from None
                    # Return exactly the HTML that named the published chunks.
                    return Response(files.document, media_type='text/html')
            path = files.files.get('/live/' + resource)
            if path is None:
                raise HTTPException(404, 'This page is available only in Mymio Live on the desktop.')
            return FileResponse(path)

        return app


router = APIRouter()


def desktop(connection):
    host = connection.client.host if connection.client else ''
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def desktop_request(request: Request, changing=False) -> LaunchpadTransport:
    if not desktop(request) or changing and request.headers.get('x-mymio-launchpad') != '1':
        raise HTTPException(403, 'Use the Launchpad on this computer for this action.')
    return request.app.state.launchpad_connection


@router.get('/lunchpad', include_in_schema=False)
@router.get('/lunchpad/', include_in_schema=False)
@router.get('/launchpad', include_in_schema=False)
@router.get('/launchpad/', include_in_schema=False)
async def desktop_alias(request: Request):
    desktop_request(request)
    return RedirectResponse('/live/launchpad/')


@router.get('/api/launchpad/access')
async def local_access(request: Request):
    desktop_request(request)
    return {'remote': False, 'paired': True}


@router.get('/api/launchpad/network')
async def network(request: Request):
    return JSONResponse(await desktop_request(request).status(), headers={'Cache-Control':'no-store'})


@router.put('/api/launchpad/network')
async def configure_network(request: Request, change: NetworkChange):
    return JSONResponse(await desktop_request(request, changing=True).change(change), headers={'Cache-Control':'no-store'})


@router.post('/api/launchpad/run/{tile_id}')
async def run_tile(request: Request, tile_id: str):
    transport = desktop_request(request, changing=True)
    result = await transport.service.command('run_tile', {'tile_id': tile_id})
    transport.notify()
    return result


@router.websocket('/ws/launchpad')
async def desktop_stream(ws: WebSocket):
    if not desktop(ws) or ws.headers.get('origin') not in ws.app.state.allowed_origins:
        await ws.close(code=1008)
        return
    await ws.app.state.launchpad_connection.sockets.connect(ws, lambda: True, 'desktop')

"""Receive signed provider callbacks on a port that cannot serve Mymio Heart."""
from __future__ import annotations

import asyncio
import ipaddress
import json
import re
import socket
from collections import OrderedDict
from dataclasses import dataclass, field
from datetime import datetime, timezone
from urllib.parse import urlsplit

import uvicorn
from fastapi import APIRouter, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from starlette.requests import ClientDisconnect

from .donation_webhooks import PROVIDERS, TIPPED_KEY, WebhookError, parse_webhook
from .launchpad_network import PadServer, desktop_request


HOST = '127.0.0.1'
DEFAULT_PORT = 8772
MAX_WEBHOOK_BYTES = 64 * 1024
MAX_SETTINGS_BYTES = 4096
MAX_TEST_IDS = 128
DEFAULT_TEST_PROVIDERS = frozenset({'kofi', 'streampay', 'tipped'})
START_TIMEOUT = 3
READ_TIMEOUT = 5
STOP_TIMEOUT = 4
LABEL = re.compile(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', re.ASCII)
router = APIRouter(prefix='/api/donation-webhooks', tags=['Donation webhook settings'])


def public_origin(value):
    if value is None or value == '':
        return None
    if not isinstance(value, str) or len(value) > 512:
        raise HTTPException(400, 'Enter the public HTTPS address of your webhook relay.')
    value = value.strip()
    try:
        if not value.isascii() or any(ord(symbol) <= 32 or ord(symbol) == 127 for symbol in value) or any(
            symbol in value for symbol in ('?', '#', '\\', '@')
        ):
            raise ValueError
        parsed = urlsplit(value)
        if parsed.scheme != 'https' or not parsed.hostname or parsed.path not in ('', '/'):
            raise ValueError
        host = parsed.hostname.rstrip('.')
        port = parsed.port
        if port is not None and port < 1:
            raise ValueError
        try:
            address = ipaddress.ip_address(host)
        except ValueError:
            if ('.' not in host or host.endswith(('.local', '.localhost', '.internal', '.lan'))
                    or not all(LABEL.fullmatch(part) for part in host.split('.')) or host.rsplit('.', 1)[-1].isdigit()):
                raise ValueError from None
        else:
            if not address.is_global:
                raise ValueError
            if address.version == 6:
                host = f'[{host}]'
        return f'https://{host}' + (f':{port}' if port not in (None, 443) else '')
    except ValueError:
        raise HTTPException(400, 'Enter a public HTTPS address such as https://your-relay.example. Use the address without a path.') from None


async def read_body(request: Request, limit: int) -> bytes:
    length = request.headers.get('content-length')
    if length is not None:
        if not re.fullmatch(r'[0-9]{1,10}', length):
            raise HTTPException(400, 'Invalid request length.')
        if int(length) > limit:
            raise HTTPException(413, 'The request exceeds the permitted size.')
    raw = bytearray()
    try:
        async with asyncio.timeout(READ_TIMEOUT):
            async for chunk in request.stream():
                if len(raw) + len(chunk) > limit:
                    raise HTTPException(413, 'The request exceeds the permitted size.')
                raw.extend(chunk)
    except ClientDisconnect:
        raise HTTPException(400, 'The sender disconnected before the request completed.') from None
    except TimeoutError:
        raise HTTPException(408, 'The sender took too long to finish the request.') from None
    return bytes(raw)


@dataclass
class ProviderSession:
    secret: str = field(repr=False)
    base_url: str | None
    test_mode: bool
    last_event_at: str | None = None
    last_test_at: str | None = None
    test_ids: OrderedDict[str, None] = field(default_factory=OrderedDict, repr=False)

    def public_url(self, provider: str) -> str | None:
        if not self.base_url:
            return None
        endpoint = f'{self.base_url}/webhooks/{provider}'
        return f'{endpoint}/{self.secret}' if provider == 'tipped' else endpoint

    def record_test(self, event_id: str | None):
        self.last_test_at = datetime.now(timezone.utc).isoformat()
        if event_id is None:
            return
        self.test_ids[event_id] = None
        self.test_ids.move_to_end(event_id)
        if len(self.test_ids) > MAX_TEST_IDS:
            self.test_ids.popitem(last=False)


class DonationWebhookService:
    def __init__(self, integrations, port=DEFAULT_PORT):
        self.integrations = integrations
        self.port = port
        self._providers: dict[str, ProviderSession] = {}
        self._lock = asyncio.Lock()
        self._server: PadServer | None = None
        self._task: asyncio.Task | None = None
        self._socket: socket.socket | None = None
        self._failure: str | None = None
        self._closed = False

    def status(self) -> dict:
        if self._task is not None and not self._task.done() and self._server and self._server.started:
            listener, message = 'listening', 'Listening on this computer. Point your public HTTPS relay at the local receiver.'
        elif self._task is not None or self._failure:
            listener, message = 'error', self._failure or 'The donation receiver stopped. Enable a provider again to restart it.'
        else:
            listener, message = 'stopped', 'Enable a provider to start the local donation receiver.'
        providers = []
        for provider in PROVIDERS:
            session = self._providers.get(provider)
            providers.append({
                'id': provider,
                'enabled': session is not None,
                'status': 'disabled' if session is None else 'ready' if session.last_event_at or session.last_test_at else 'waiting',
                'test_mode': session.test_mode if session else provider in DEFAULT_TEST_PROVIDERS,
                'last_event_at': session.last_event_at if session else None,
                'last_test_at': session.last_test_at if session else None,
                'public_url': session.public_url(provider) if session else None,
            })
        return {'port': self.port, 'listener': listener, 'message': message, 'providers': providers}

    async def configure(self, provider: str, secret: str, base_url: str | None):
        async with self._lock:
            if self._closed:
                raise HTTPException(503, 'Mymio is closing. Open it again before connecting a provider.')
            if not self._task or self._task.done():
                await self._stop()
                await self._start()
            previous = self._providers.get(provider)
            if previous and previous.secret == secret:
                previous.base_url = base_url
            else:
                self._providers[provider] = ProviderSession(secret, base_url, test_mode=provider in DEFAULT_TEST_PROVIDERS)
            return self.status()

    async def change_mode(self, provider: str, test_mode: bool):
        async with self._lock:
            session = self._providers.get(provider)
            if session is None:
                raise HTTPException(409, 'Connect this provider before changing its mode.')
            session.test_mode = test_mode
            return self.status()

    async def disable(self, provider: str):
        async with self._lock:
            self._providers.pop(provider, None)
            if not self._providers:
                await self._stop()
                self._failure = None
            return self.status()

    async def close(self):
        async with self._lock:
            self._closed = True
            self._providers.clear()
            await self._stop()

    async def _start(self):
        self._failure = None
        try:
            self._socket = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
                self._socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            else:
                self._socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            self._socket.bind((HOST, self.port))
            self._socket.listen(16)
            self._socket.setblocking(False)
            self.port = self._socket.getsockname()[1]
            config = uvicorn.Config(
                self.receiver(), host=HOST, port=self.port, lifespan='off', proxy_headers=False,
                log_config=None, access_log=False, server_header=False, ws='none', backlog=16,
                limit_concurrency=32, timeout_keep_alive=2, timeout_graceful_shutdown=2,
            )
            self._server = PadServer(config)
            self._task = asyncio.create_task(self._server.serve(sockets=[self._socket]))
            async with asyncio.timeout(START_TIMEOUT):
                while not self._server.started:
                    if self._task.done():
                        raise RuntimeError('The local receiver terminated during startup.')
                    await asyncio.sleep(.025)
        except asyncio.CancelledError:
            await self._stop()
            raise
        except (OSError, RuntimeError, TimeoutError):
            await self._stop()
            self._failure = f'Could not open the local donation receiver on port {self.port}. Close the program using it and try again.'
            raise HTTPException(503, self._failure) from None

    async def _stop(self):
        server, self._server = self._server, None
        task, self._task = self._task, None
        listener, self._socket = self._socket, None
        try:
            if task:
                server.should_exit = True
                try:
                    await asyncio.wait_for(asyncio.shield(task), timeout=STOP_TIMEOUT)
                except TimeoutError:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                except asyncio.CancelledError:
                    if not task.cancelled():
                        raise
                except (OSError, RuntimeError):
                    # The socket is still released if the receiver failed.
                    pass
        finally:
            if listener:
                listener.close()
            for accepting in getattr(server, 'servers', ()):
                accepting.close()
                await accepting.wait_closed()

    def receiver(self) -> FastAPI:
        app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False)

        @app.post('/webhooks/{provider}')
        @app.post('/webhooks/{provider}/{key}')
        async def receive(provider: str, request: Request):
            session = self._providers.get(provider)
            key = request.path_params.get('key', '')
            if session is None or (provider == 'tipped') != bool(key):
                raise HTTPException(404, 'This donation receiver is unavailable.')
            if key and not TIPPED_KEY.fullmatch(key):
                raise HTTPException(404, 'This donation receiver is unavailable.')
            test_mode = session.test_mode
            header = PROVIDERS[provider]
            signatures = request.headers.getlist(header) if header else []
            signature = signatures[0] if len(signatures) == 1 and len(signatures[0]) <= 256 else ''
            raw = await read_body(request, MAX_WEBHOOK_BYTES)
            # A credential can be rotated while the body is being read.
            if self._providers.get(provider) is not session:
                raise HTTPException(503, 'The donation receiver was updated. Please retry.')
            try:
                event = parse_webhook(
                    provider, raw, request.headers.get('content-type', ''), signature, session.secret, endpoint_key=key,
                )
            except WebhookError as error:
                raise HTTPException(error.status_code, error.detail) from None
            if event is not None:
                if test_mode or session.test_mode or event.is_test:
                    session.record_test(None if event.is_test else event.event_id)
                elif event.event_id not in session.test_ids:
                    result = await self.integrations.accept_webhook(provider, event.event_id, event.tip)
                    if result in ('accepted', 'duplicate'):
                        session.last_event_at = datetime.now(timezone.utc).isoformat()
            return Response(status_code=200, headers={'Cache-Control': 'no-store'})

        return app


def service(request: Request) -> DonationWebhookService:
    desktop_request(request, changing=True)
    origins = request.headers.getlist('origin')
    if origins and (len(origins) != 1 or origins[0] not in request.app.state.allowed_origins):
        raise HTTPException(403, 'Open donation provider settings in Mymio Live.')
    return request.app.state.donation_webhooks


async def settings(request: Request) -> dict:
    if request.headers.get('content-type', '').split(';', 1)[0].strip().lower() != 'application/json':
        raise HTTPException(415, 'Open donation provider settings in Mymio Live.')
    raw = await read_body(request, MAX_SETTINGS_BYTES)
    try:
        value = json.loads(raw)
        if not isinstance(value, dict):
            raise ValueError
    except (ValueError, UnicodeError):
        raise HTTPException(400, 'Enter valid donation provider settings.') from None
    return value


def require_provider(provider: str):
    if provider not in PROVIDERS:
        raise HTTPException(404, 'Choose a supported donation provider.')


def status_response(value: dict):
    return JSONResponse(value, headers={'Cache-Control': 'no-store'})


@router.get('')
async def list_providers(request: Request):
    return status_response(service(request).status())


@router.put('/{provider}')
async def save_provider(provider: str, request: Request):
    manager = service(request)
    require_provider(provider)
    data = await settings(request)
    secret = data.get('secret')
    if isinstance(secret, str):
        secret = secret.strip()
    if (data.keys() - {'secret', 'public_base_url'} or not isinstance(secret, str)
            or not 8 <= len(secret) <= 1024 or not all(32 <= ord(symbol) < 127 for symbol in secret)):
        raise HTTPException(400, 'Enter the verification token or signing secret from your provider dashboard.')
    if provider == 'tipped' and not TIPPED_KEY.fullmatch(secret):
        raise HTTPException(400, 'Generate a private Tipped webhook key or enter the one you used before.')
    base_url = public_origin(data.get('public_base_url'))
    return status_response(await manager.configure(provider, secret, base_url))


@router.put('/{provider}/mode')
async def set_provider_mode(provider: str, request: Request):
    manager = service(request)
    require_provider(provider)
    data = await settings(request)
    if data.keys() != {'test_mode'} or not isinstance(data['test_mode'], bool):
        raise HTTPException(400, 'Choose whether this provider should receive live donations or test callbacks.')
    return status_response(await manager.change_mode(provider, data['test_mode']))


@router.delete('/{provider}')
async def remove_provider(provider: str, request: Request):
    manager = service(request)
    require_provider(provider)
    return status_response(await manager.disable(provider))

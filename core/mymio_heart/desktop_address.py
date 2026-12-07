"""Optional loopback HTTPS address for the existing desktop application."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager, nullcontext
import logging
import os
from pathlib import Path
import secrets
import socket

import uvicorn

from .launchpad_discovery import HOSTNAME


LOCAL_HOST = 'mymio.localhost'
LOCAL_ORIGIN = f'http://{LOCAL_HOST}:8765'
TLS_ORIGIN = f'https://{HOSTNAME}'
TLS_PORT = 443
TLS_DIRECTORY = Path(__file__).resolve().parents[2] / '.runtime' / 'desktop-tls'
logger = logging.getLogger(__name__)


class DesktopServer(uvicorn.Server):
    def capture_signals(self):
        # The primary Heart listener owns the process and the app lifecycle.
        return nullcontext()


@asynccontextmanager
async def desktop_https(app):
    app.state.desktop_browser_origin = LOCAL_ORIGIN
    certificate = TLS_DIRECTORY / 'cert.pem'
    key = TLS_DIRECTORY / 'key.pem'
    if not certificate.exists() and not key.exists():
        yield
        return

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        server = None
        task = None
        original_origins = app.state.allowed_origins
        try:
            try:
                if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
                    listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
                else:
                    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                listener.bind(('127.0.0.1', TLS_PORT))
                config = uvicorn.Config(
                    app, lifespan='off', log_config=None, proxy_headers=False,
                    ssl_certfile=certificate, ssl_keyfile=key,
                    # A hidden launcher cannot respond to OpenSSL's password prompt.
                    ssl_keyfile_password=os.getenv('MYMIO_DESKTOP_TLS_PASSWORD') or secrets.token_hex(16),
                    timeout_graceful_shutdown=3,
                )
                await asyncio.to_thread(config.load)
                server = DesktopServer(config)
                task = asyncio.create_task(server.serve(sockets=[listener]))
                async with asyncio.timeout(4):
                    while not server.started:
                        if task.done():
                            task.result()
                            raise RuntimeError('Desktop HTTPS stopped during startup.')
                        await asyncio.sleep(.025)
                app.state.desktop_browser_origin = TLS_ORIGIN
                app.state.allowed_origins |= {TLS_ORIGIN}
            except (OSError, ValueError, RuntimeError, TimeoutError):
                logger.warning('Could not start https://%s. Check port %s and the desktop TLS files in %s.',
                               HOSTNAME, TLS_PORT, TLS_DIRECTORY, exc_info=True)
            yield
        finally:
            app.state.allowed_origins = original_origins
            if task is not None:
                server.should_exit = True
                try:
                    await asyncio.wait_for(asyncio.shield(task), timeout=5)
                except TimeoutError:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                except Exception:
                    logger.warning('The desktop HTTPS listener stopped unexpectedly.', exc_info=True)
                finally:
                    for endpoint in getattr(server, 'servers', ()):
                        endpoint.close()
                        await endpoint.wait_closed()

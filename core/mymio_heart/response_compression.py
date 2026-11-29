"""Compress large public model lists without buffering speech or private data."""
from starlette.middleware.gzip import GZipMiddleware
from starlette.types import ASGIApp, Receive, Scope, Send


class CatalogCompressionMiddleware:
    """Leave transport negotiation and response headers to Starlette."""

    paths = frozenset({"/api/catalog", "/api/checkpoints"})

    def __init__(self, app: ASGIApp) -> None:
        self.app = app
        self.compressed = GZipMiddleware(app, minimum_size=4096, compresslevel=1)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["method"] == "GET" and scope["path"] in self.paths:
            await self.compressed(scope, receive, send)
        else:
            await self.app(scope, receive, send)

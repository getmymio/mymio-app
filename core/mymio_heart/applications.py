"""Serve independent Studio and Live static builds beside their shared Heart."""
import os
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from starlette.datastructures import MutableHeaders


class ExtensionFiles:
    def __init__(self, identifier: str, application: FastAPI, bundled: Path | None):
        self.identifier = identifier
        self.application = application
        self.bundled = bundled
        self.selected = None
        self.server = None

    async def __call__(self, scope, receive, send):
        if scope['type'] == 'websocket':
            await send({'type': 'websocket.close', 'code': 1008})
            return
        manager = getattr(self.application.state, 'extensions', None)
        directory = (manager.site(self.identifier) if manager else None) or self.bundled
        if self.identifier in ('trivioza', 'akustia'):
            runtime = getattr(self.application.state, self.identifier, None)
            if runtime is not None and runtime.site is not None:
                directory = runtime.site
        if directory is None:
            await RedirectResponse('/live/settings/#extensions', status_code=302)(scope, receive, send)
            return
        if directory != self.selected:
            self.server = StaticFiles(directory=directory, html=True)
            self.selected = directory
        if self.identifier == 'akustia':
            # The same URLs serve each installed build. Revalidate HTML and
            # imported modules together so the browser uses the active build.
            async def send_revalidated(message):
                if message['type'] == 'http.response.start':
                    MutableHeaders(scope=message)['Cache-Control'] = 'no-cache'
                await send(message)

            await self.server(scope, receive, send_revalidated)
            return
        await self.server(scope, receive, send)


def mount_applications(application: FastAPI) -> None:
    root = Path(__file__).resolve().parents[2]
    exports = {
        name: Path(os.getenv(f"MYMIO_{name.upper()}_DIR") or root / "apps" / name / "out")
        for name in ("studio", "live")
    }
    optional_routes = {
        'facecast-v1': ('/live/facecast', exports['live'] / 'facecast'),
        'facecast-v2': ('/live/facecast-v2', exports['live'] / 'facecast-v2'),
        'launchpad': ('/live/launchpad', exports['live'] / 'launchpad'),
        'studio': ('/studio', exports['studio']),
        'trivioza': ('/live/trivioza', exports['live'] / 'trivioza'),
        'akustia': ('/live/akustia', exports['live'] / 'akustia'),
    }
    # Full-document navigation gives installed extensions their own static routes
    # and asset trees. Old installations can keep using their exported workspace.
    application.state.bundled_extensions = {
        name: directory for name, (_, directory) in optional_routes.items()
        if (directory / 'index.html').is_file()
    }
    async def extension_root(request: Request):
        return RedirectResponse(request.url.replace(path=request.url.path + '/'), status_code=307)

    for path, _ in optional_routes.values():
        application.add_api_route(path, extension_root, methods=['GET'], include_in_schema=False)
    for name, (route, _) in optional_routes.items():
        application.mount(route, ExtensionFiles(name, application, application.state.bundled_extensions.get(name)),
                          name=f'mymio-{name}')

    @application.get('/live/studio', include_in_schema=False)
    @application.get('/live/studio/', include_in_schema=False)
    async def legacy_studio(request: Request):
        target = '/studio/editor/'
        if request.url.query:
            target += '?' + request.url.query
        return RedirectResponse(target, status_code=302)

    if exports['live'].is_dir():
        application.mount('/live', StaticFiles(directory=exports['live'], html=True), name='mymio-live')

    web_override = os.getenv("MYMIO_WEB_DIR")
    web_directory = Path(web_override or root / "apps" / "web" / "out")

    # Existing bookmarks keep working; the original build remains a compatibility
    # shell for /voices etc. New app launchers always use the independent builds.
    @application.get("/", include_in_schema=False)
    async def home():
        if not web_override and (exports["live"] / "voices" / "index.html").is_file():
            return RedirectResponse("/live/voices/")
        index = web_directory / "index.html"
        if index.is_file():
            return FileResponse(index)
        raise HTTPException(404, "Build Mymio Studio and Live before opening the apps.")

    if web_directory.is_dir():
        application.mount("/", StaticFiles(directory=web_directory, html=True), name="mymio-web")

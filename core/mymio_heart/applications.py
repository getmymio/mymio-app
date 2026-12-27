"""Serve independent Studio and Live static builds beside their shared Heart."""
import os
import re
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from starlette.datastructures import MutableHeaders

from .extensions import CATALOG

LYV_HOME = 'http://mymio.localhost:8780/'
LYV_SHORTCUTS = {
    'lyv': '?mode={mode}',
    'launchpad': '?mode={mode}#launchpad',
    'trivioza/studio': 'live/trivioza/?mode={mode}',
}
WORKSPACE_HANDOFF = {
    'launchpad': ('Launchpad', '#launchpad'),
    'cue-cards': ('Cue Cards', '#cues'),
    'chat-lens': ('Live desk', '#livedesk'),
}
LYV_OVERLAYS = {'chat-overlay': 'chat-feed', 'counter-overlay': 'counter', 'stream-widget': 'countdown'}
HANDOFF_HEADERS = {'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer'}


async def product_handoff(request: Request):
    path = request.url.path.strip('/')
    tool, _, tail = path.removeprefix('live/').partition('/')
    mode = 'rehearsal' if request.query_params.get('mode') == 'rehearsal' else 'live'
    if path in LYV_SHORTCUTS:
        return RedirectResponse(LYV_HOME + LYV_SHORTCUTS[path].format(mode=mode), headers=HANDOFF_HEADERS)
    # Never send OBS an operator page or forward Mymio keys and private preview parameters.
    if tool in LYV_OVERLAYS:
        source = 'source=live&' if mode == 'live' else ''
        destination = f'{LYV_HOME}display?{source}widget={LYV_OVERLAYS[tool]}'
        counter = request.query_params.get('id', '')
        if tool == 'counter-overlay' and re.fullmatch(r'[a-zA-Z0-9_-]{1,80}', counter):
            destination += '&counter=' + counter
        return RedirectResponse(destination, headers=HANDOFF_HEADERS)
    if tool == 'trivioza':
        if not path.startswith('live/') or tail.split('/')[0] == 'overlay':
            return RedirectResponse(f'{LYV_HOME}trivioza/?mode={mode}', headers=HANDOFF_HEADERS)
        label, destination = 'Trivioza', f'{LYV_HOME}live/trivioza/?mode={mode}'
    else:
        label, section = WORKSPACE_HANDOFF[tool]
        destination = f'{LYV_HOME}?mode={mode}{section}'
    return HTMLResponse(
        '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
        f'<title>{label} · Lyv! by Mymio</title><main><h1>{label} is in Lyv!</h1>'
        '<p>Start Lyv! on this computer, then open your workspace.</p>'
        f'<p><a href="{destination}">Open {label} in Lyv!</a></p><p><a href="/live/voices/">Back to Yap!</a></p></main></html>',
        headers=HANDOFF_HEADERS,
    )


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
        if self.identifier == 'revoice' and self.bundled:
            # Old installations may still have a separate copy. Prefer the one shipped with Yap!
            directory = self.bundled
        if self.identifier in ('trivioza', 'akustia'):
            runtime = getattr(self.application.state, self.identifier, None)
            if runtime is not None and runtime.site is not None:
                directory = runtime.site
        if directory is None:
            await RedirectResponse(self.application.state.addons_url, status_code=302)(scope, receive, send)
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
    # Earlier Live bundles put the add-on manager inside Settings.
    legacy_settings = (exports['live'] / 'settings/index.html').is_file() and not (exports['live'] / 'addons/index.html').is_file()
    application.state.addons_url = '/live/settings/#extensions' if legacy_settings else '/live/addons/'
    optional_routes = {
        'facecast-v1': ('/live/facecast', exports['live'] / 'facecast'),
        'facecast-v2': ('/live/facecast-v2', exports['live'] / 'facecast-v2'),
        'studio': ('/studio', exports['studio']),
        'akustia': ('/live/akustia', exports['live'] / 'akustia'),
        'revoice': ('/live/revoice', exports['live'] / 'revoice'),
    }
    # Full-document navigation gives installed extensions their own static routes
    # and asset trees. Old installations can keep using their exported workspace.
    application.state.bundled_extensions = {
        name: directory for name, (_, directory) in optional_routes.items()
        if (directory / 'index.html').is_file()
        and (name != 'revoice' or all((directory / file).is_file() and (directory / file).stat().st_size
                                     for file in CATALOG[name].required_files))
    }
    async def extension_root(request: Request):
        return RedirectResponse(request.url.replace(path=request.url.path + '/'), status_code=307)

    async def stream_widget(request: Request):
        # The original activity source still consumes Yap's provider and delivered-alert feed.
        if request.query_params.get('kind') == 'activity':
            index = exports['live'] / 'stream-widget' / 'index.html'
            if not index.is_file():
                raise HTTPException(404, 'Build the Yap! Live workspace to open the activity source.')
            return FileResponse(index, headers=HANDOFF_HEADERS)
        return await product_handoff(request)

    for path in ('/lyv', '/lyv/'):
        application.add_api_route(path, product_handoff, methods=['GET', 'HEAD'], include_in_schema=False)
    for scope in ('','/live'):
        for name in sorted(WORKSPACE_HANDOFF.keys() | LYV_OVERLAYS.keys() | {'trivioza'}):
            path = f'{scope}/{name}'
            handler = stream_widget if name == 'stream-widget' else product_handoff
            application.add_api_route(path, handler, methods=['GET','HEAD'], include_in_schema=False)
            application.add_api_route(f'{path}/{{tail:path}}', handler, methods=['GET','HEAD'], include_in_schema=False)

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
    async def home(request: Request):
        # Optional desktop TLS belongs to Heart. Its bare root opens the tray
        # chooser while direct voice, studio and OBS bookmarks stay in Heart.
        chooser = os.getenv('MYMIO_DESKTOP_HOME', '')
        if (request.url.scheme == 'https' and request.url.hostname == 'mymio.local'
                and re.fullmatch(r'http://mymio\.localhost(?::[0-9]{1,5})?/', chooser)):
            return RedirectResponse(chooser, status_code=302, headers=HANDOFF_HEADERS)
        index = web_directory / "index.html"
        if web_override and index.is_file():
            return FileResponse(index)
        if (exports["live"] / "voices" / "index.html").is_file():
            return RedirectResponse("/live/voices/")
        if index.is_file():
            return FileResponse(index)
        raise HTTPException(404, "Build the Yap! workspace before opening it.")

    if web_directory.is_dir():
        application.mount("/", StaticFiles(directory=web_directory, html=True), name="mymio-web")

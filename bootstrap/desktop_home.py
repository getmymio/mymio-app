"""Loopback app chooser owned by the MyMio Core desktop tray."""
from __future__ import annotations

from collections.abc import Callable
import html
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import threading
import time
from urllib.parse import parse_qs, urlsplit

YAP = 'http://mymio.localhost:8765'
LAUNCH_LOCK = threading.Lock()


def lyv_ready(port: int) -> bool:
    client = http.client.HTTPConnection('127.0.0.1', port, timeout=0.5)
    try:
        client.request('GET', '/api/status', headers={'Host': f'mymio.localhost:{port}'})
        reply = client.getresponse()
        if reply.status != 200:
            return False
        result = json.loads(reply.read(4096))
        return isinstance(result, dict) and result.get('product') == 'Lyv! by Mymio'
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        client.close()


def launch_lyv(root: Path, port: int) -> bool:
    """Only the validated installation selected by the tray can be started."""
    launcher = root / 'Open Lyv!.ps1'
    if os.name != 'nt' or not launcher.is_file() or not LAUNCH_LOCK.acquire(blocking=False):
        return False
    try:
        if not lyv_ready(port):
            powershell = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
            process = subprocess.Popen(
                [str(powershell), '-NoProfile', '-ExecutionPolicy', 'RemoteSigned',
                 '-File', str(launcher), '-FromCore', '-NoBrowser'],
                cwd=root, env={**os.environ, 'LYV_PORT': str(port)}, creationflags=subprocess.CREATE_NO_WINDOW,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            deadline = time.monotonic() + 12
            while process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.1)
        return lyv_ready(port)
    except OSError:
        return False
    finally:
        LAUNCH_LOCK.release()


def home_page(ready: bool, installed: bool, mode: str, message: str = '') -> str:
    links = []
    for path, name, info, accent in (
        ('yap', 'Yap!', 'Voices and live alerts', '#ffac8b'),
        ('addons', 'Add-ons', 'Manage Studio, Akustia and Facecast in Yap!', '#ffac8b'),
        ('lyv', 'Lyv!', 'Live desk, chat and games', '#acf098'),
        ('launchpad', 'Launchpad', 'Pair a PC, phone or tablet', '#96cbff'),
        ('trivioza/studio', 'Trivioza', 'Set up and host a quiz', '#d1b8ff'),
    ):
        launch = path not in ('yap', 'addons') and not ready and installed
        url = f'/{path}/?mode={mode}'
        label = 'Start Lyv!' if launch and path == 'lyv' else 'Open'
        if path == 'addons':
            url = YAP + '/live/addons/'
        elif not ready and not installed and path == 'lyv':
            url = 'https://github.com/getmymio/lyv/releases'
            label = 'Get Lyv!'
            info = 'Includes Launchpad, Trivioza and games'
        elif not ready and not installed and path != 'yap':
            continue
        content = (f'<i aria-hidden="true" style="background:{accent}"></i><span><strong>{name}</strong>'
                   f'<small>{info}</small></span><b>{label} <span aria-hidden="true">↗</span></b>')
        if launch:
            links.append(f'<form method="post" action="{url}"><button>{content}</button></form>')
        else:
            links.append(f'<a href="{url}">{content}</a>')
    status = 'Lyv! connected' if ready else ('Lyv! stopped' if installed else 'Lyv! not found on this computer')
    return f"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>MyMio Core</title>
<style>
*{{box-sizing:border-box}}body{{margin:0;background:#111417;color:#f2f4f2;font:16px/1.45 system-ui,sans-serif;
min-height:100vh;display:grid;align-content:center;padding:32px 0}}
main{{width:100%;max-width:620px;margin:0 auto;padding:0 22px}}
h1{{font-size:clamp(32px,7vw,46px);letter-spacing:-.05em;margin:0 0 28px}}
p{{color:#b9c2c5}}main>small{{color:#b9c2c5;letter-spacing:.1em;text-transform:uppercase}}
a,button{{color:inherit;font:inherit;text-decoration:none;display:flex;align-items:center;gap:16px;
width:100%;text-align:left;padding:20px 10px;border:0;border-top:1px solid #33383d;background:none;cursor:pointer}}
a:hover,button:hover{{background:#1d2327}}:focus-visible{{outline:3px solid #acf098}}
strong{{display:block;font-size:20px}}small,b{{font-size:14px;color:#b9c2c5}}b{{margin-left:auto;white-space:nowrap}}
i{{width:9px;height:26px;border-radius:3px;flex:none}}footer{{border-top:1px solid #33383d;padding-top:16px;color:#b9c2c5;font-size:14px}}
@media(max-width:440px){{a,button{{padding:16px 0;gap:10px}}small{{font-size:13px}}}}
</style></head><body><main><small>On this computer</small><h1>MyMio Core</h1>
{'<p role="alert">'+html.escape(message)+'</p>' if message else ''}
{''.join(links)}<footer>{status} · {mode.capitalize()}</footer></main></body></html>"""


class DesktopHandler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(3)
        super().setup()

    def log_message(self, *args):
        pass

    def send(self, status, body='', location=None):
        data = body.encode('utf-8')
        self.send_response(status)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-MyMio-Desktop', 'home-v1')
        self.send_header('Referrer-Policy', 'no-referrer' if location else 'same-origin')
        self.send_header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' " + self.server.lyv)
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        if location:
            self.send_header('Location', location)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(data)

    def route(self):
        host = self.headers.get('Host')
        if (self.client_address[0] != '127.0.0.1' or self.headers.get_all('Host') != [host]
                or host not in self.server.desktop_hosts or 'Forwarded' in self.headers
                or any(name.lower().startswith('x-forwarded-') for name in self.headers)):
            return self.send(403)
        origin = 'http://' + host
        post = self.command == 'POST'
        if post and self.headers.get_all('Origin') != [origin]:
            return self.send(403)
        try:
            url = urlsplit(self.path)
            params = parse_qs(url.query, max_num_fields=24)
        except ValueError:
            return self.send(400)
        if url.netloc or url.scheme:
            return self.send(400)
        mode = 'rehearsal' if params.get('mode') == ['rehearsal'] else 'live'
        path = url.path.rstrip('/')
        source = self.server.lyv_root
        root = source() if callable(source) else source
        port = self.server.lyv_port
        if not post:
            if not path:
                return self.send(200, home_page(lyv_ready(port), root is not None, mode))
            if path in ('/yap', '/live/streamer'):
                return self.send(307, location=YAP + '/live/streamer/')
            if path in ('/trivioza', '/trivioza/overlay', '/live/trivioza/overlay'):
                return self.send(307, location=self.server.lyv + '/trivioza/?mode=' + mode)
        targets = {
            '/lyv': '/?mode=' + mode,
            '/launchpad': '/?mode=' + mode + '#launchpad',
            '/live/launchpad/board': '/?mode=' + mode + '#launchpad',
            '/live/launchpad': '/launchpad-popout.html?mode=' + mode,
            '/trivioza/studio': '/live/trivioza/?mode=' + mode,
            '/live/trivioza': '/live/trivioza/?mode=' + mode,
        }
        if path not in targets:
            return self.send(404)
        if not lyv_ready(port):
            if not post:
                return self.send(200, home_page(False, root is not None, mode))
            if not root or not launch_lyv(root, port):
                return self.send(503, home_page(False, root is not None, mode, 'Open Lyv! from its installation folder, then retry.'))
        self.send(303 if post else 307, location=self.server.lyv + targets[path])

    do_HEAD = do_GET = do_POST = route


class DesktopServer(ThreadingHTTPServer):
    allow_reuse_address = False


def start_home(lyv_root: Path | None | Callable[[], Path | None], *, port=None, lyv_port=None):
    """Port 80 is optional. A conflict never replaces another local service."""
    try:
        if port is None:
            port = int(os.getenv('MYMIO_HOME_PORT', '80'))
            if port == 0:
                return None
        lyv_port = lyv_port or int(os.getenv('LYV_PORT', '8780'))
        if not 1 <= lyv_port <= 65535:
            return None
        server = DesktopServer(('127.0.0.1', port), DesktopHandler)
    except (ValueError, OverflowError, OSError):
        return None
    suffix = '' if server.server_port == 80 else f':{server.server_port}'
    server.desktop_hosts = {'mymio.localhost' + suffix, 'mymio.local' + suffix}
    server.home_url = 'http://mymio.localhost' + suffix + '/'
    server.lyv_root = lyv_root
    server.lyv_port = lyv_port
    server.lyv = f'http://mymio.localhost:{lyv_port}'
    threading.Thread(target=server.serve_forever, args=(0.1,), name='MyMio home', daemon=True).start()
    return server

"""Smoke-test an extracted desktop release using the files in that folder only."""
from html.parser import HTMLParser
import os
from pathlib import Path
import sys
import tempfile
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]


class LiveAssets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.assets = set()

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag == 'script' and attributes.get('src'):
            self.assets.add(attributes['src'])
        if tag == 'link' and attributes.get('rel') == 'stylesheet':
            self.assets.add(attributes['href'])


def check():
    from release_ui import packaged_ui_ready
    if not packaged_ui_ready(ROOT):
        raise RuntimeError('Missing or stale prebuilt Live interface')
    from fastapi.testclient import TestClient
    from mymio_heart import app
    if not Path(app.__file__).resolve().is_relative_to(ROOT / 'core'):
        raise RuntimeError('The backend came from a different install')
    with TestClient(app.create_app(Path(os.environ['MYMIO_DATA_DIR']))) as client:
        client.get('/api/health').raise_for_status()
        if client.get('/api/profiles').raise_for_status().json() != []:
            raise RuntimeError('The clean installation found existing profiles')
        assets = LiveAssets()
        for route in ['/', '/live/sandbox/', '/live/settings/', '/live/streamer/', '/live/addons/']:
            page = client.get(route).raise_for_status()
            if route == '/' and page.url.path != '/live/voices/':
                raise RuntimeError(f'Unexpected startup screen: {page.url.path}')
            assets.feed(page.text)
        if not assets.assets:
            raise RuntimeError('No workspace scripts or styles loaded')
        for url in sorted(assets.assets):
            parsed = urlsplit(url)
            if parsed.scheme or parsed.netloc or not parsed.path.startswith('/live/'):
                raise RuntimeError(f'Unexpected external asset: {url}')
            response = client.get(url).raise_for_status()
            if not response.content or 'text/html' in response.headers.get('content-type', ''):
                raise RuntimeError(f'Invalid workspace asset: {url}')
        print(f'Live opens with an empty library. Checked {len(assets.assets)} local scripts and styles.')


if __name__ == '__main__':
    sys.path[:0] = [str(ROOT / 'bootstrap'), str(ROOT / 'core')]
    with tempfile.TemporaryDirectory(prefix='Yap! first run ') as temp:
        for key in list(os.environ):
            if key.startswith('MYMIO_'):
                del os.environ[key]
        os.environ.update(MYMIO_DATA_DIR=temp, HF_HOME=str(Path(temp) / 'hub'), HF_HUB_OFFLINE='1')
        check()

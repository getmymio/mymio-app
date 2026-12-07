import os
import struct
import threading
import zlib
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from mymio_heart import facecast_v2_effect_assets as effects


STYLE_PATH = '/api/facecast/v2/effects-style'
ASSETS = '/api/facecast/v2/effect-assets'
PACK = ASSETS + '/CHIBI_PIXEL'
ORIGIN = 'http://127.0.0.1:8765'
AUTH = {'X-Mymio-Launchpad': '1', 'Origin': ORIGIN}
UPLOAD = {**AUTH, 'Content-Type': 'image/png'}


def _chunk(kind, data):
    return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))


def png(width=4, height=4, *, red=0, color=6, stride=None):
    header = _chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, color, 0, 0, 0))
    row = b'\0' + bytes((red, 0, 0, 0)) * width
    pixels = _chunk(b'IDAT', zlib.compress((row if stride is None else b'\0' * stride) * height))
    return effects.PNG_SIGNATURE + header + pixels + _chunk(b'IEND', b'')


@pytest.fixture
def app(tmp_path):
    service = FastAPI()
    service.state.allowed_origins = {ORIGIN}
    service.state.store = SimpleNamespace(root=tmp_path.resolve(), lock=threading.RLock(), data={}, save=lambda: None)
    service.state.published = []

    async def publish(message):
        service.state.published.append(message)

    service.state.events = SimpleNamespace(publish=publish)
    service.include_router(effects.router)
    return service


@pytest.fixture
def client(app):
    with TestClient(app, client=('127.0.0.1', 50000)) as local:
        yield local


def test_disk_cache_revisions_and_style_isolation(client, app):
    asset = PACK + '/tomato'
    assert client.get(PACK).json() == {'assets': [], 'revisions': {}}
    assert client.get(asset).status_code == 404
    put = client.put(asset, content=png(), headers=UPLOAD).raise_for_status()
    revision = put.headers['X-Mymio-Asset-Revision']
    assert client.get(PACK).json() == {'assets': ['tomato'], 'revisions': {'tomato': revision}}
    assert client.get(ASSETS + '/MANGA_INK').json()['assets'] == []

    with TestClient(app, client=('127.0.0.1', 50001)) as obs:
        result = obs.get(asset).raise_for_status()
        assert result.content == png()
        assert result.headers['X-Mymio-Asset-Revision'] == revision
        assert result.headers['Cache-Control'] == 'no-store'
        assert result.headers['Content-Type'] == 'image/png'
        assert result.headers['X-Content-Type-Options'] == 'nosniff'

    replacement = client.put(asset, content=png(red=100), headers=UPLOAD).raise_for_status()
    assert replacement.headers['X-Mymio-Asset-Revision'] != revision
    assert client.get(asset).content == png(red=100)
    assert app.state.published == [{'type': 'facecast_effect_assets_changed', 'style': 'CHIBI_PIXEL'}] * 2
    assert list(app.state.store.root.rglob('*.tmp')) == []


@pytest.mark.parametrize('style', ('MANGA_INK', 'KAWAII_JAPANESE', 'KAWAII_KOREAN'))
def test_style_setting_persists_and_rolls_back_when_save_fails(client, app, monkeypatch, style):
    store = app.state.store
    store.data.update({'other': 'v1'})
    assert client.get(STYLE_PATH).json() == {'style': 'ANIME_LIVE2D'}
    choice = {'style': style}
    assert client.put(STYLE_PATH, json=choice, headers=AUTH).json() == choice
    assert client.put(STYLE_PATH, json=choice, headers=AUTH).json() == choice
    assert client.get(STYLE_PATH).json() == choice
    assert store.data == {'other': 'v1', effects.STYLE_KEY: style}
    assert app.state.published == [{'type': 'facecast_effect_style_changed', 'style': style}]

    def failed_save():
        raise OSError('Synthetic disk failure.')

    monkeypatch.setattr(store, 'save', failed_save)
    assert client.put(STYLE_PATH, json={'style': 'MASCOT_BADGE'}, headers=AUTH).status_code == 503
    assert client.get(STYLE_PATH).json() == choice
    assert len(app.state.published) == 1


def test_only_desktop_and_valid_style_names_are_allowed(client, app):
    with TestClient(app, client=('192.0.2.12', 50000)) as remote:
        assert remote.get(PACK).status_code == remote.get(STYLE_PATH).status_code == 403
        assert remote.put(PACK + '/tomato', content=png(), headers=UPLOAD).status_code == 403
    assert client.get(PACK, headers={'Origin': 'https://unrelated.invalid'}).status_code == 403
    assert client.put(PACK + '/tomato', content=png(), headers={'Content-Type': 'image/png'}).status_code == 403
    assert client.put(STYLE_PATH, json={'style': 'MANGA_INK'}).status_code == 403
    assert client.put(STYLE_PATH, json={'style': 'old'}, headers=AUTH).status_code == 422
    assert client.get(ASSETS + '/old').status_code == 422
    assert client.put(PACK + '/wrong.png', content=png(), headers=UPLOAD).status_code == 422
    assert client.put(PACK + '/nul', content=png(), headers=UPLOAD).status_code == 422
    assert client.put(PACK + '/tomato', content=png(), headers=AUTH).status_code == 415


@pytest.mark.parametrize('invalid', [b'GIF89a', png()[:-10], png(width=1025), png(color=2), png(stride=22),
                                    png()[:29] + bytes((png()[29] ^ 1,)) + png()[30:]])
def test_rejects_invalid_or_nontransparent_pngs(client, invalid):
    assert client.put(PACK + '/tomato', content=invalid, headers=UPLOAD).status_code == 422
    assert client.get(PACK).json()['assets'] == []


def test_bounds_uploads_and_per_style_disk_quota(client, monkeypatch):
    data = png()
    monkeypatch.setattr(effects, 'MAX_ASSETS', 1)
    monkeypatch.setattr(effects, 'MAX_STYLE_BYTES', len(data))
    assert client.put(PACK + '/tomato', content=data, headers=UPLOAD).status_code == 204
    assert client.put(PACK + '/bottle', content=data, headers=UPLOAD).status_code == 507
    assert client.put(PACK + '/tomato', content=data, headers=UPLOAD).status_code == 204
    assert client.put(ASSETS + '/MANGA_INK/tomato', content=data, headers=UPLOAD).status_code == 204
    monkeypatch.setattr(effects, 'MAX_PNG_BYTES', len(data) - 1)
    assert client.put(PACK + '/tomato', content=data, headers=UPLOAD).status_code == 413


def test_refuses_links_in_cache(client, app):
    root = app.state.store.root
    external = root / 'elsewhere'
    external.mkdir()
    (external / 'tomato.png').write_bytes(png())
    folder = root / 'facecast' / 'effect-assets-v2'
    folder.mkdir(parents=True)
    link = folder / 'CHIBI_PIXEL'
    try:
        link.symlink_to(external, target_is_directory=True)
    except OSError:
        if os.name != 'nt':
            pytest.skip('Creating symlinks requires additional privileges on this platform.')
        from _winapi import CreateJunction

        try:
            CreateJunction(str(external), str(link))
        except OSError:
            pytest.skip('This Windows filesystem cannot create directory junctions.')
    assert client.get(PACK).status_code == 409
    assert client.put(PACK + '/tomato', content=png(red=100), headers=UPLOAD).status_code == 409
    assert (external / 'tomato.png').read_bytes() == png()


def test_refuses_hard_linked_sprites(client, app):
    root = app.state.store.root
    external = root / 'source.png'
    external.write_bytes(png())
    folder = root / 'facecast' / 'effect-assets-v2' / 'CHIBI_PIXEL'
    folder.mkdir(parents=True)
    try:
        os.link(external, folder / 'tomato.png')
    except OSError:
        pytest.skip('Hard links are unavailable on this filesystem.')
    assert client.get(PACK).json()['assets'] == []
    assert client.get(PACK + '/tomato').status_code == 409
    assert client.put(PACK + '/tomato', content=png(red=100), headers=UPLOAD).status_code == 409


def test_heart_reloads_style_and_sprites_after_restart(tmp_path):
    from mymio_heart.app import create_app

    data = png()
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50000)) as live:
        with live.websocket_connect('/ws/events?delivery=2') as socket:
            assert socket.receive_json()['type'] == 'connected'
            live.put(STYLE_PATH, json={'style': 'CHIBI_PIXEL'}, headers=AUTH).raise_for_status()
            assert socket.receive_json() == {'type': 'facecast_effect_style_changed', 'style': 'CHIBI_PIXEL'}
            response = live.put(PACK + '/tomato', content=data, headers=UPLOAD).raise_for_status()
            assert socket.receive_json() == {'type': 'facecast_effect_assets_changed', 'style': 'CHIBI_PIXEL'}
            revision = response.headers['X-Mymio-Asset-Revision']

    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50001)) as obs:
        assert obs.get(STYLE_PATH).json() == {'style': 'CHIBI_PIXEL'}
        assert obs.get(PACK).json() == {'assets': ['tomato'], 'revisions': {'tomato': revision}}
        assert obs.get(PACK + '/tomato').content == data
        assert obs.get('/api/facecast/output').json() == {'output': None}

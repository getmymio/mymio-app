import hashlib
from io import BytesIO
import json
import stat
import threading
import time
from urllib.error import HTTPError, URLError
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart import extensions
from mymio_heart.launchpad_network import PadFiles


ORIGIN = 'http://127.0.0.1:8765'
HEADERS = {'Origin': ORIGIN, 'X-Mymio-Launchpad': '1'}


def package(id, version='0.1.0', *, files=None):
    output = BytesIO()
    with ZipFile(output, 'w', compression=ZIP_DEFLATED) as archive:
        archive.writestr(extensions.MANIFEST, json.dumps({'schema': 1, 'id': id, 'version': version, 'host_api': 1}))
        for name in extensions.CATALOG[id].required_files:
            archive.writestr('site/' + name, f'{id} {version} {name}')
        for name, text in (files or {}).items():
            archive.writestr(name, text)
    return output.getvalue()


def github(monkeypatch, id, archive, *, version='0.1.0', digest=None, open_archive=BytesIO):
    extension = extensions.CATALOG[id]
    url = f'{extension.repository}/releases/download/v{version}/{id}.zip'
    metadata = json.dumps({'tag_name': f'v{version}', 'assets': [{
        'name': f'{id}.zip', 'browser_download_url': url, 'size': len(archive),
        'digest': 'sha256:' + (digest or hashlib.sha256(archive).hexdigest()),
    }]}).encode()

    class GitHub:
        def open(self, request, timeout):
            if request.full_url == url:
                return open_archive(archive)
            assert request.full_url == f'https://api.github.com/repos/getmymio/mymio-{id}/releases/latest'
            return BytesIO(metadata)

    monkeypatch.setattr(extensions, 'build_opener', lambda *_: GitHub())


def wait_for_install(client, id):
    timeout = time.monotonic() + 5
    while time.monotonic() < timeout:
        response = client.get('/api/extensions', headers=HEADERS)
        item = next(item for item in response.json()['extensions'] if item['id'] == id)
        if item['status'] != 'installing':
            return item
        time.sleep(.02)
    pytest.fail('Extension installation did not finish')


def checked_update(client, id):
    result = client.get(f'/api/extensions/{id}/check', headers=HEADERS).raise_for_status().json()
    assert result['update_target']
    return {'target': result['update_target']}


@pytest.fixture
def host(tmp_path, monkeypatch):
    live = tmp_path / 'live'
    (live / 'voices').mkdir(parents=True)
    (live / 'voices/index.html').write_text('My Voices', encoding='utf-8')
    monkeypatch.setenv('MYMIO_LIVE_DIR', str(live))
    monkeypatch.setenv('MYMIO_STUDIO_DIR', str(tmp_path / 'absent'))
    monkeypatch.setattr('mymio_heart.desktop_address.TLS_DIRECTORY', tmp_path / 'tls')
    return lambda: TestClient(create_app(tmp_path / 'data'), base_url=ORIGIN, client=('127.0.0.1', 57000))


def test_verified_install_activates_existing_route_and_survives_restart(monkeypatch, host):
    github(monkeypatch, 'facecast-v2', package('facecast-v2'))
    with host() as client:
        assert client.get('/').text == 'My Voices'
        assert client.get('/live/facecast-v2/index.html', follow_redirects=False).headers['location'] == '/live/addons/'
        assert client.post('/api/extensions/facecast-v2/install').status_code == 403
        assert client.post('/api/extensions/unrecognized/install', headers=HEADERS).status_code == 404
        assert client.post('/api/extensions/facecast-v2/install', headers=HEADERS).status_code == 202
        entry = wait_for_install(client, 'facecast-v2')
        assert entry['status'] == 'installed' and entry['version'] == '0.1.0'
        assert client.get(entry['open_path']).text == 'facecast-v2 0.1.0 index.html'
    with host() as client:
        assert client.get('/live/facecast-v2/index.html').text == 'facecast-v2 0.1.0 index.html'
        assert client.get('/live/studio/', follow_redirects=False).headers['location'] == '/studio/editor/'
        response = client.get('/live/studio/?voice=voice-1', follow_redirects=False)
        assert response.headers['location'] == '/studio/editor/?voice=voice-1'


def test_old_live_exports_keep_their_original_settings_destination(tmp_path, host):
    settings = tmp_path / 'live/settings'
    settings.mkdir()
    (settings / 'index.html').write_text('Legacy settings')
    with host() as client:
        response = client.get('/studio/editor/', follow_redirects=False)
        assert response.headers['location'] == '/live/settings/#extensions'


def test_included_revoice_uses_yap_files_and_has_no_package_actions(tmp_path, host):
    directory = tmp_path / 'live/revoice'
    directory.mkdir()
    for name in extensions.CATALOG['revoice'].required_files:
        (directory / name).write_text('included', encoding='utf-8')
    with host() as client:
        entry = wait_for_install(client, 'revoice')
        assert entry['status'] == 'bundled' and entry['open_available']
        assert client.get(entry['open_path']).text == 'included'
        assert entry['repository'] == 'https://github.com/getmymio/mymio-app'
        assert client.get('/api/extensions/revoice/check', headers=HEADERS).status_code == 410
        assert client.post('/api/extensions/revoice/install', headers=HEADERS).status_code == 410
        assert not client.app.state.extensions.tasks

    (directory / 'revoice.js').unlink()
    with host() as client:
        entry = wait_for_install(client, 'revoice')
        assert not entry['open_available'] and 'Yap!' in entry['message']
        assert client.get(entry['open_path'], follow_redirects=False).status_code == 302

    # A previous standalone copy stays usable until a complete Yap! bundle is present.
    legacy = tmp_path / 'data/extensions/revoice'
    site = legacy / ('0.1.0-' + 'a' * 64) / 'site'
    site.mkdir(parents=True)
    (legacy / 'active.json').write_text(json.dumps({'version': '0.1.0', 'digest': 'a' * 64}), encoding='utf-8')
    for name in extensions.CATALOG['revoice'].required_files:
        (site / name).write_text('legacy', encoding='utf-8')
    with host() as client:
        assert client.get('/live/revoice/').text == 'legacy'
    (directory / 'revoice.js').write_text('restored', encoding='utf-8')
    with host() as client:
        assert wait_for_install(client, 'revoice')['status'] == 'bundled'
        assert client.get('/live/revoice/').text == 'included'
        assert (site / 'index.html').read_text(encoding='utf-8') == 'legacy'


def test_local_workspace_stays_open_without_a_versioned_download(monkeypatch, tmp_path, host):
    github(monkeypatch, 'studio', package('studio'))
    site = tmp_path / 'absent'
    (site / 'editor').mkdir(parents=True)
    (site / 'index.html').write_text('Local Studio', encoding='utf-8')
    (site / 'editor/index.html').write_text('Local editor', encoding='utf-8')
    with host() as client:
        entry = wait_for_install(client, 'studio')
        assert entry['status'] == 'bundled' and entry['version'] is None
        assert client.get(entry['open_path']).text == 'Local editor'
        assert client.post('/api/extensions/studio/install', headers=HEADERS).status_code == 409


def test_check_reads_only_metadata_and_install_requires_the_checked_update(monkeypatch, host):
    github(monkeypatch, 'studio', package('studio', '0.1.9'), version='0.1.9')
    with host() as client:
        url = '/api/extensions/studio'
        client.post(f'{url}/install', headers=HEADERS).raise_for_status()
        assert wait_for_install(client, 'studio')['version'] == '0.1.9'
        folder = client.app.state.extensions.directory / 'studio'
        before = {p: p.stat().st_mtime_ns for p in folder.rglob('*')}
        archive = package('studio', '0.1.10')
        github(monkeypatch, 'studio', archive, version='0.1.10', open_archive=lambda _: pytest.fail('Downloaded during check'))
        assert client.get(f'{url}/check', headers={**HEADERS, 'Origin': 'https://foreign.example'}).status_code == 403
        response = client.get(f'{url}/check', headers=HEADERS)
        assert response.status_code == 200 and response.headers['cache-control'] == 'no-store'
        assert response.json()['latest_version'] == '0.1.10'
        target = response.json()['update_target']
        assert target and not client.app.state.extensions.tasks
        assert client.post(f'{url}/install', headers=HEADERS).status_code == 409
        assert before == {p: p.stat().st_mtime_ns for p in folder.rglob('*')}
        assert client.get('/studio/editor/').text == 'studio 0.1.9 editor/index.html'
        github(monkeypatch, 'studio', archive, version='0.1.10')
        assert client.post(f'{url}/install', params={'target': target}, headers=HEADERS).status_code == 202
        assert wait_for_install(client, 'studio')['version'] == '0.1.10'
        assert client.get(f'{url}/check', headers=HEADERS).json()['update_target'] is None


def test_failed_check_keeps_catalog_and_active_files_unchanged(monkeypatch, host):
    class Offline:
        def open(self, request, timeout):
            raise URLError('offline')

    github(monkeypatch, 'studio', package('studio'))
    with host() as client:
        client.post('/api/extensions/studio/install', headers=HEADERS).raise_for_status()
        entry = wait_for_install(client, 'studio')
        monkeypatch.setattr(extensions, 'build_opener', lambda *_: Offline())
        response = client.get('/api/extensions/studio/check', headers=HEADERS)
        assert response.status_code == 502
        assert wait_for_install(client, 'studio') == entry
        assert client.get(entry['open_path']).text == 'studio 0.1.0 editor/index.html'


def test_replaced_release_and_downgrade_never_replace_studio(monkeypatch, host):
    github(monkeypatch, 'studio', package('studio', '0.1.10'), version='0.1.10')
    with host() as client:
        url = '/api/extensions/studio'
        client.post(f'{url}/install', headers=HEADERS).raise_for_status()
        assert wait_for_install(client, 'studio')['version'] == '0.1.10'
        github(monkeypatch, 'studio', package('studio', '0.1.11'), version='0.1.11')
        target = checked_update(client, 'studio')
        replacement = package('studio', '0.1.11', files={'site/changed.js': 'changed'})
        github(monkeypatch, 'studio', replacement, version='0.1.11')
        assert client.post(f'{url}/install', params=target, headers=HEADERS).status_code == 202
        assert wait_for_install(client, 'studio')['status'] == 'error'
        older = package('studio', '0.1.9')
        github(monkeypatch, 'studio', older, version='0.1.9')
        assert client.get(f'{url}/check', headers=HEADERS).json()['update_target'] is None
        forced = {'target': '0.1.9-' + hashlib.sha256(older).hexdigest()}
        client.post(f'{url}/install', params=forced, headers=HEADERS).raise_for_status()
        assert wait_for_install(client, 'studio')['version'] == '0.1.10'
        assert client.get('/studio/editor/').text == 'studio 0.1.10 editor/index.html'


def test_failed_update_preserves_installed_studio(monkeypatch, host):
    github(monkeypatch, 'studio', package('studio'))
    with host() as client:
        assert client.post('/api/extensions/studio/install', headers=HEADERS).status_code == 202
        assert wait_for_install(client, 'studio')['status'] == 'installed'
        github(monkeypatch, 'studio', package('studio', '0.1.1'), version='0.1.1', digest='0' * 64)
        client.post('/api/extensions/studio/install', params=checked_update(client, 'studio'), headers=HEADERS)
        item = wait_for_install(client, 'studio')
        assert 'checksum' in item['message']
        assert item['version'] == '0.1.0'
        assert client.get('/studio/editor/').text == 'studio 0.1.0 editor/index.html'


def test_cancel_download_reports_progress_and_preserves_the_active_version(monkeypatch, host):
    github(monkeypatch, 'studio', package('studio'))
    url = '/api/extensions/studio'
    with host() as client:
        assert client.post(f'{url}/install', headers=HEADERS).status_code == 202
        assert wait_for_install(client, 'studio')['version'] == '0.1.0'
        downloading, unblock = threading.Event(), threading.Event()

        class SlowArchive(BytesIO):
            def read(self, size=-1):
                if not self.tell():
                    return super().read(32)
                downloading.set()
                assert unblock.wait(5)
                return super().read(size)

        archive = package('studio', '0.1.1')
        github(monkeypatch, 'studio', archive, version='0.1.1', open_archive=SlowArchive)
        try:
            assert client.post(f'{url}/install', params=checked_update(client, 'studio'), headers=HEADERS).status_code == 202
            assert downloading.wait(5)
            installed = next(row for row in client.get('/api/extensions').json()['extensions'] if row['id'] == 'studio')
            assert installed['installation'] == {'phase':'downloading','downloaded_bytes':32,
                                                  'total_bytes':len(archive),'can_cancel':True}
            assert client.post(f'{url}/cancel').status_code == 403
            assert client.post(f'{url}/cancel', headers=HEADERS).status_code == 202
        finally:
            unblock.set()
        installed = wait_for_install(client, 'studio')
        assert installed['status'] == 'installed' and installed['version'] == '0.1.0'
        assert 'Installation stopped' in installed['message']
        assert client.get('/studio/editor/').text == 'studio 0.1.0 editor/index.html'
        github(monkeypatch, 'studio', archive, version='0.1.1')
        assert client.post(f'{url}/install', params=checked_update(client, 'studio'), headers=HEADERS).status_code == 202
        assert wait_for_install(client, 'studio')['version'] == '0.1.1'


def test_verified_reinstall_repairs_a_missing_extension_file(monkeypatch, host):
    github(monkeypatch, 'studio', package('studio'))
    with host() as client:
        url = '/api/extensions/studio/install'
        client.post(url, headers=HEADERS)
        assert wait_for_install(client, 'studio')['status'] == 'installed'
        _, site = client.app.state.extensions.active['studio']
        (site / 'editor/index.html').write_text('', encoding='utf-8')
        client.post(url, headers=HEADERS)
        assert wait_for_install(client, 'studio')['status'] == 'installed'
        assert client.get('/studio/editor/').text == 'studio 0.1.0 editor/index.html'
        [old_folder] = site.parent.parent.glob('damaged-*')
        assert (old_folder / 'site/editor/index.html').stat().st_size == 0


@pytest.mark.parametrize('damage', ['checksum', 'missing-file'])
def test_akustia_can_repair_a_damaged_build_after_restart_without_downgrading(monkeypatch, host, damage):
    url = '/api/extensions/akustia/install'
    files = {name: '# backend' for name in extensions.CATALOG['akustia'].private_files}
    files['site/studio.js'] = 'studio'
    contents = {**files, 'site/index.html': 'akustia 0.1.10 index.html'}
    index = {path: hashlib.sha256(data.encode()).hexdigest() for path, data in contents.items()}
    archive = package('akustia', '0.1.10', files={**files, extensions.AKUSTIA_INDEX: json.dumps(index)})
    github(monkeypatch, 'akustia', archive, version='0.1.10')
    with host() as client:
        client.post(url, headers=HEADERS).raise_for_status()
        assert wait_for_install(client, 'akustia')['version'] == '0.1.10'
        site = client.app.state.extensions.site('akustia')
    if damage == 'checksum':
        index['site/studio.js'] = '0' * 64
        (site.parent / extensions.AKUSTIA_INDEX).write_text(json.dumps(index), encoding='utf-8')
    else:
        (site / 'index.html').unlink()
    with host() as client:
        entry = wait_for_install(client, 'akustia')
        assert not entry['open_available'] and not entry['restart_required']
        assert entry['installed_version'] is None
        github(monkeypatch, 'akustia', package('akustia', '0.1.9', files=files), version='0.1.9')
        client.post(url, headers=HEADERS).raise_for_status()
        failed = wait_for_install(client, 'akustia')
        assert failed['status'] == 'error' and not failed['open_available']
        assert 'older' in failed['message']
        github(monkeypatch, 'akustia', archive, version='0.1.10')
        client.post(url, headers=HEADERS).raise_for_status()
        restored = wait_for_install(client, 'akustia')
        assert restored['version'] == '0.1.10' and not restored['restart_required']
        assert client.get(restored['open_path']).text == 'akustia 0.1.10 index.html'
    with host() as client:
        assert wait_for_install(client, 'akustia')['version'] == '0.1.10'


def test_akustia_update_keeps_the_live_site_until_restart(monkeypatch, host):
    files = {name: '# fixture backend' for name in extensions.CATALOG['akustia'].private_files}
    github(monkeypatch, 'akustia', package('akustia', files=files))
    with host() as client:
        url = '/api/extensions/akustia/install'
        assert client.post(url, headers=HEADERS).status_code == 202
        assert wait_for_install(client, 'akustia')['version'] == '0.1.0'
        github(monkeypatch, 'akustia', package('akustia', '0.1.1', files=files), version='0.1.1')
        assert client.post(url, params=checked_update(client, 'akustia'), headers=HEADERS).status_code == 202
        entry = wait_for_install(client, 'akustia')
        assert entry['version'] == '0.1.0' and entry['installed_version'] == '0.1.1'
        assert entry['restart_required'] and entry['active_build'] != entry['installed_build']
        assert client.get('/api/extensions/akustia/check', headers=HEADERS).status_code == 409
        assert '0.1.0' in client.get('/live/akustia/').text
    with host() as client:
        entry = wait_for_install(client, 'akustia')
        assert entry['version'] == '0.1.1' and not entry['restart_required']
        assert '0.1.1' in client.get('/live/akustia/').text


@pytest.mark.parametrize('entry', ['site/../../outside.js', 'site/backslash.html', 'site/CON.txt',
                                 'site/INDEX.HTML', 'site/index.html.'])
def test_unsafe_paths_are_rejected(monkeypatch, host, entry):
    archive = package('facecast-v1', files={entry: 'bad'})
    if entry == 'site/backslash.html':
        archive = archive.replace(b'site/backslash.html', b'site\\backslash.html')
    github(monkeypatch, 'facecast-v1', archive)
    with host() as client:
        client.post('/api/extensions/facecast-v1/install', headers=HEADERS)
        item = wait_for_install(client, 'facecast-v1')
        assert item['status'] == 'error'
        assert 'archive entry' in item['message'] or 'conflicting filenames' in item['message']


def test_symlinks_are_rejected(monkeypatch, host):
    link = ZipInfo('site/aliased')
    link.create_system = 3
    link.external_attr = (stat.S_IFLNK | 0o777) << 16
    github(monkeypatch, 'facecast-v1', package('facecast-v1', files={link: '..'}))
    with host() as client:
        client.post('/api/extensions/facecast-v1/install', headers=HEADERS)
        assert 'archive entry' in wait_for_install(client, 'facecast-v1')['message']


def test_missing_release_and_untrusted_redirect_are_reported(monkeypatch, host):
    class NoRelease:
        def open(self, request, timeout):
            raise HTTPError(request.full_url, 404, 'Not Found', None, None)

    monkeypatch.setattr(extensions, 'build_opener', lambda *_: NoRelease())
    with host() as client:
        assert client.post('/api/extensions/launchpad/install', headers=HEADERS).status_code == 410
        assert client.get('/api/extensions/trivioza/check', headers=HEADERS).status_code == 410
        client.post('/api/extensions/studio/install', headers=HEADERS)
        assert 'not available yet' in wait_for_install(client, 'studio')['message']
    with pytest.raises(extensions.ExtensionError):
        extensions.GitHubRedirects().redirect_request(None, None, 302, '', {}, 'http://github.com/path')


def test_remote_launchpad_whitelists_its_extension_assets_only(tmp_path, host):
    site = tmp_path / 'installed-launchpad'
    chunks = site / '_next' / 'static' / 'chunks'
    chunks.mkdir(parents=True)
    (chunks / 'pad.js').write_text('true', encoding='utf-8')
    (chunks / 'unrelated.js').write_text('false', encoding='utf-8')
    (site / 'board').mkdir()
    (site / 'board/index.html').write_text('desktop only', encoding='utf-8')
    (site / 'index.html').write_text('<script src="/live/launchpad/_next/static/chunks/pad.js"></script>', encoding='utf-8')
    files = PadFiles(site, extension=True)
    with host() as client:
        transport = client.app.state.launchpad_connection
        remote = transport.make_remote(files, '192.168.0.25', 80)
        with TestClient(remote, base_url='http://192.168.0.25') as device:
            assert device.get('/live/launchpad/').status_code == 200
            assert device.get('/live/launchpad/_next/static/chunks/pad.js').text == 'true'
            assert device.get('/live/launchpad/_next/static/chunks/unrelated.js').status_code == 404
            assert device.get('/api/extensions').status_code == 404
            assert device.get('/live/launchpad/board/').status_code == 404

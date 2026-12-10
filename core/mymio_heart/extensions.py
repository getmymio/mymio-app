"""Download and activate versioned Mymio extensions."""

import asyncio
from dataclasses import dataclass
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import stat
import tempfile
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from zipfile import BadZipFile, ZipFile

from fastapi import APIRouter, HTTPException, Request as AppRequest
from fastapi.responses import JSONResponse

from .launchpad_network import desktop


HOST_API = 1
MAX_ARCHIVE = 128 * 1024 ** 2
MAX_EXPANDED = 384 * 1024 ** 2
MAX_FILES = 16000
MAX_METADATA = 1024 ** 2
MAX_TIME = 300
VERSION = re.compile(r'(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2}')
SHA256 = re.compile(r'[a-f0-9]{64}')
WINDOWS_DEVICE = re.compile(r'(?i:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])')
SAFE_MEMBER = re.compile(r'[a-zA-Z0-9._@+%~-]+')
MANIFEST = 'mymio-extension.json'
GITHUB = 'https://github.com/getmymio'
ASSET_HOSTS = frozenset({'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'})
logger = logging.getLogger(__name__)
router = APIRouter(prefix='/api/extensions', tags=['Extensions'])


@dataclass(frozen=True)
class Extension:
    id: str
    name: str
    description: str
    path: str
    required_files: tuple[str, ...] = ('index.html',)
    private_files: tuple[str, ...] = ()
    website_url: str | None = None
    optional_private_files: tuple[str, ...] = ()

    def complete(self, package: Path) -> bool:
        return all(
            (package / entry).is_file() and (package / entry).stat().st_size > 0
            for entry in (*(f'site/{filename}' for filename in self.required_files), *self.private_files)
        )

    @property
    def repository(self) -> str:
        return f'{GITHUB}/mymio-{self.id}'

    @property
    def website(self) -> str:
        return self.website_url or f'https://getmymio.github.io/addons/#{self.id}'


CATALOG = {item.id: item for item in (
    Extension('facecast-v1', 'Facecast V1', 'Track a 2D avatar with a camera or microphone and add it to OBS.',
              '/live/facecast/index.html', ('index.html', 'snow.js')),
    Extension('facecast-v2', 'Facecast V2', 'Create tracked avatars with illustrated styles, expressions, and viewer effects.',
              '/live/facecast-v2/index.html', ('index.html', 'snow.js', 'modules/avatarStylesV2.js')),
    Extension('launchpad', 'Launchpad', 'Control OBS, alerts, polls, and macros from a button board or paired device.',
              '/live/launchpad/board/', ('index.html', 'board/index.html')),
    Extension('studio', 'Studio', 'Edit clips, captions, and voiceovers from recordings and OBS replays.',
              '/studio/editor/', ('index.html', 'editor/index.html')),
    Extension('trivioza', 'Trivioza', 'Run live Twitch chat quizzes with an animated OBS game show.',
              '/live/trivioza/', ('index.html', 'overlay/index.html'),
              ('backend/trivioza_runtime.py', 'backend/market.py', 'data/seed.json.gz',
               'data/tv-references.json', 'data/README.md'),
              f'{GITHUB}/mymio-trivioza#readme'),
    Extension('akustia', 'Akustia', 'Create music and singing, or replace the vocal in an existing track.',
              '/live/akustia/', ('index.html',),
              ('backend/akustia_runtime.py', 'backend/adapters.py'),
              f'{GITHUB}/mymio-akustia#readme',
              ('backend/restoration_apollo.py', 'backend/restoration_storm.py', 'backend/vocal_gain.py',
               'backend/quick_video.py', 'backend/quick_video_reactive.py',
               'backend/lyric_overlay.py', 'backend/lyric_timing.py',
               'backend/mossformer.py', 'backend/mossformer_sources.py', 'backend/vocal_split.py', 'backend/pitch_shift.py')),
)}


class ExtensionError(Exception):
    """An installation problem that can be explained to the user."""


def _asset_host(url: str) -> bool:
    parsed = urlsplit(url)
    return parsed.scheme == 'https' and parsed.netloc in ASSET_HOSTS


class GitHubRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not _asset_host(newurl):
            raise ExtensionError('GitHub redirected the download to an unexpected address.')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


@dataclass(frozen=True)
class Release:
    version: str
    asset_url: str
    digest: str
    size: int


def _release(extension: Extension) -> Release:
    repo = f'https://api.github.com/repos/getmymio/mymio-{extension.id}'
    request = Request(f'{repo}/releases/latest', headers={
        'Accept': 'application/vnd.github+json', 'User-Agent': 'Mymio-Extensions',
    })
    try:
        with build_opener(GitHubRedirects()).open(request, timeout=10) as response:
            raw = response.read(MAX_METADATA + 1)
    except HTTPError as error:
        if error.code == 404:
            raise ExtensionError('A public release for this extension is not available yet.') from None
        if error.code in (403, 429):
            if extension.id not in ('trivioza', 'akustia'):
                raise ExtensionError('GitHub is temporarily limiting requests. Try again later.') from None
            alternate = Request(f'{extension.repository}/releases/latest/download/{extension.id}-release.json', headers={
                'Accept': 'application/json', 'User-Agent': 'Mymio-Extensions',
            })
            try:
                with build_opener(GitHubRedirects()).open(alternate, timeout=10) as response:
                    raw = response.read(MAX_METADATA + 1)
            except URLError:
                raise ExtensionError('GitHub is temporarily limiting requests. Try again later.') from None
        else:
            raise
    try:
        metadata = json.loads(raw) if len(raw) <= MAX_METADATA else None
    except ValueError as error:
        raise ExtensionError('GitHub returned unreadable release information.') from error
    if not isinstance(metadata, dict) or metadata.get('draft') or metadata.get('prerelease'):
        raise ExtensionError('GitHub did not return a stable public release.')
    tag = metadata.get('tag_name')
    if not isinstance(tag, str) or not tag.startswith('v') or not VERSION.fullmatch(tag[1:]):
        raise ExtensionError('The extension release uses an unsupported version format.')
    name = f'{extension.id}.zip'
    assets = metadata.get('assets')
    asset = next((value for value in assets if isinstance(value, dict) and value.get('name') == name), None) if isinstance(assets, list) else None
    if not asset:
        raise ExtensionError('The release is missing its Mymio installation package.')
    expected_url = f'{extension.repository}/releases/download/{tag}/{name}'
    digest = asset.get('digest')
    size = asset.get('size')
    if (asset.get('browser_download_url') != expected_url or
            not isinstance(digest, str) or not digest.startswith('sha256:') or not SHA256.fullmatch(digest[7:]) or
            type(size) is not int or not 0 < size <= MAX_ARCHIVE):
        raise ExtensionError('GitHub could not verify the extension package.')
    return Release(tag[1:], expected_url, digest[7:], size)


def _check_stop(stop: threading.Event, deadline: float) -> None:
    if stop.is_set():
        raise ExtensionError('Installation stopped because Mymio is closing.')
    if time.monotonic() > deadline:
        raise ExtensionError('The download took too long. Try again when your connection is stable.')


def _download(release: Release, target: Path, stop: threading.Event, deadline: float) -> None:
    digest = hashlib.sha256()
    total = 0
    request = Request(release.asset_url, headers={'User-Agent': 'Mymio-Extensions'})
    with build_opener(GitHubRedirects()).open(request, timeout=10) as response, target.open('xb') as output:
        while True:
            _check_stop(stop, deadline)
            chunk = response.read(256 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > release.size:
                raise ExtensionError('The download was larger than GitHub reported.')
            digest.update(chunk)
            output.write(chunk)
    if total != release.size or digest.hexdigest() != release.digest:
        raise ExtensionError('The download did not match GitHub’s checksum. Try again.')


def _unpack(archive: Path, destination: Path, extension: Extension, release: Release,
            stop: threading.Event, deadline: float) -> None:
    private_files = frozenset((*extension.private_files, *extension.optional_private_files))
    private_dirs = {str(Path(name).parent).replace(os.sep, '/') for name in private_files}
    with ZipFile(archive) as package:
        items = package.infolist()
        if len(items) > MAX_FILES or sum(item.file_size for item in items) > MAX_EXPANDED:
            raise ExtensionError('The extension package exceeds Mymio’s size limits.')
        names = {}
        for item in items:
            _check_stop(stop, deadline)
            parts = item.orig_filename.rstrip('/').split('/')
            valid_components = all(
                SAFE_MEMBER.fullmatch(part) and part not in ('.', '..') and not part.endswith('.') and
                not WINDOWS_DEVICE.fullmatch(part.split('.', 1)[0])
                for part in parts
            )
            mode = stat.S_IFMT(item.external_attr >> 16)
            path = '/'.join(parts)
            allowed = parts == [MANIFEST] or parts[0] == 'site' or path in private_files or (
                item.is_dir() and path in private_dirs
            )
            if (not valid_components or mode not in (0, stat.S_IFREG, stat.S_IFDIR) or
                    not allowed or
                    item.flag_bits & 1 or len(item.orig_filename) > 220):
                raise ExtensionError('The extension contains an unsupported or unsafe archive entry.')
            name = '/'.join(parts).casefold()
            if name in names:
                raise ExtensionError('The extension contains conflicting filenames.')
            names[name] = item
        manifest_item = names.get(MANIFEST)
        if not manifest_item or manifest_item.file_size > 4096:
            raise ExtensionError('The extension package does not contain a valid manifest.')
        try:
            manifest = json.loads(package.read(manifest_item))
        except (ValueError, UnicodeError) as error:
            raise ExtensionError('Mymio could not read the extension manifest.') from error
        if manifest != {'schema': 1, 'id': extension.id, 'version': release.version, 'host_api': HOST_API}:
            raise ExtensionError('This package is for a different extension or Mymio version.')
        for item in items:
            _check_stop(stop, deadline)
            if item.filename == MANIFEST:
                continue
            target = destination.joinpath(*item.filename.rstrip('/').split('/'))
            if item.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with package.open(item) as source, target.open('xb') as output:
                while chunk := source.read(256 * 1024):
                    _check_stop(stop, deadline)
                    output.write(chunk)
    if not extension.complete(destination):
        raise ExtensionError('The extension is missing files it needs to open.')


class Extensions:
    def __init__(self, directory: Path):
        self.directory = directory
        self.active: dict[str, tuple[str, Path]] = {}
        self.errors: dict[str, str] = {}
        self.tasks: dict[str, asyncio.Task] = {}
        self.stop = threading.Event()

    def load(self) -> None:
        for extension in CATALOG.values():
            if installed := self.published(extension.id):
                self.active[extension.id] = installed

    def published(self, identifier: str) -> tuple[str, Path] | None:
        extension = CATALOG[identifier]
        folder = self.directory / identifier
        try:
            record = json.loads((folder / 'active.json').read_text(encoding='utf-8'))
            version, digest = record['version'], record['digest']
            if VERSION.fullmatch(version) and SHA256.fullmatch(digest):
                site = folder / f'{version}-{digest}' / 'site'
                if site.resolve().is_relative_to(folder.resolve()) and extension.complete(site.parent):
                    return version, site
        except (OSError, KeyError, TypeError, ValueError):
            pass
        return None

    def site(self, identifier: str) -> Path | None:
        installed = self.active.get(identifier)
        return installed[1] if installed else None

    def _install(self, extension: Extension) -> tuple[str, Path]:
        release = _release(extension)
        deadline = time.monotonic() + MAX_TIME
        _check_stop(self.stop, deadline)
        folder = self.directory / extension.id
        folder.mkdir(parents=True, exist_ok=True)
        published = folder / f'{release.version}-{release.digest}'
        with tempfile.TemporaryDirectory(prefix='install-', dir=folder) as temp:
            working = Path(temp)
            if not extension.complete(published):
                archive = working / 'download.zip'
                _download(release, archive, self.stop, deadline)
                staging = working / 'package'
                _unpack(archive, staging, extension, release, self.stop, deadline)
                if published.exists():
                    raise ExtensionError('The extension folder already exists with missing files.')
                staging.replace(published)
            _check_stop(self.stop, deadline)
            record = working / 'active.json'
            record.write_text(json.dumps({'version': release.version, 'digest': release.digest}), encoding='utf-8')
            record.replace(folder / 'active.json')
        return release.version, published / 'site'

    def start(self, extension: Extension) -> None:
        identifier = extension.id
        if identifier in self.tasks:
            return
        self.errors.pop(identifier, None)

        async def install():
            try:
                self.active[identifier] = await asyncio.to_thread(self._install, extension)
            except ExtensionError as error:
                self.errors[identifier] = str(error)
            except (URLError, TimeoutError):
                self.errors[identifier] = 'Mymio could not download the extension from GitHub. Try again.'
            except (BadZipFile, NotImplementedError, RuntimeError, OSError):
                logger.warning('Extension installation failed for %s.', identifier, exc_info=True)
                self.errors[identifier] = 'Mymio could not unpack or save the extension. Check free space and try again.'
            finally:
                self.tasks.pop(identifier, None)

        self.tasks[identifier] = asyncio.create_task(install(), name=f'install-extension:{identifier}')

    async def close(self) -> None:
        self.stop.set()
        if self.tasks:
            await asyncio.gather(*self.tasks.values(), return_exceptions=True)


def _manager(request: AppRequest, *, changing=False) -> Extensions:
    origins = request.headers.getlist('origin')
    if (not desktop(request) or (changing and request.headers.get('x-mymio-launchpad') != '1') or
            origins and (len(origins) != 1 or origins[0] not in request.app.state.allowed_origins)):
        # The launcher is a native loopback client. Browser requests are limited
        # to Heart's configured origins and require the mutation header.
        raise HTTPException(403, 'Open the Extensions manager on this computer.')
    return request.app.state.extensions


@router.get('')
async def catalog(request: AppRequest):
    manager = _manager(request)
    entries = []
    for extension in CATALOG.values():
        identifier = extension.id
        active = manager.active.get(identifier)
        bundled = identifier in request.app.state.bundled_extensions
        message = manager.errors.get(identifier)
        if identifier in manager.tasks:
            status, message = 'installing', 'Downloading and verifying the extension from GitHub.'
        elif message:
            status = 'error'
        elif active:
            status = 'installed'
        elif bundled:
            status = 'bundled'
        else:
            status = 'available'
        runtime = getattr(request.app.state, identifier, None) if extension.private_files else None
        entries.append({
            'id': identifier, 'name': extension.name, 'description': extension.description,
            'repository': extension.repository, 'website': extension.website, 'status': status,
            'version': active[0] if active else None, 'message': message,
            'open_path': extension.path, 'open_available': bool(active or bundled),
            'restart_required': bool(runtime and runtime.restart_required),
        })
    return JSONResponse({'extensions': entries}, headers={'Cache-Control': 'no-store'})


@router.post('/{identifier}/install', status_code=202)
async def install_extension(identifier: str, request: AppRequest):
    manager = _manager(request, changing=True)
    if identifier not in CATALOG:
        raise HTTPException(404, 'Choose an extension from the Mymio catalog.')
    manager.start(CATALOG[identifier])
    return {'id': identifier, 'status': 'installing'}

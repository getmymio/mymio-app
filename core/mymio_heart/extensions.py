"""Download and activate versioned Mymio extensions."""

import asyncio
from dataclasses import dataclass, field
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
from uuid import uuid4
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
RETIRED_EXTENSIONS = frozenset({'launchpad','trivioza'})
AKUSTIA_INDEX = 'backend/package-files.json'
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

    def complete(self, package: Path, *, verify_bundle=False) -> bool:
        required = (*(f'site/{filename}' for filename in self.required_files), *self.private_files)
        if not all(
            (package / entry).is_file() and (package / entry).stat().st_size > 0
            for entry in required
        ):
            return False
        index = package / AKUSTIA_INDEX
        if self.id != 'akustia' or not verify_bundle or not index.is_file():
            return True
        try:
            if index.stat().st_size > MAX_METADATA:
                return False
            files = json.loads(index.read_text(encoding='utf-8'))
            if not isinstance(files, dict) or not set(required).issubset(files) or 'site/studio.js' not in files:
                return False
            for entry, digest in files.items():
                parts = entry.split('/')
                path = package.joinpath(*parts)
                if (len(parts) < 2 or parts[0] not in {'site', 'backend'}
                        or any(part in {'.', '..'} or not SAFE_MEMBER.fullmatch(part) for part in parts)
                        or not isinstance(digest, str) or not SHA256.fullmatch(digest) or path.is_symlink()
                        or not path.resolve().is_relative_to(package.resolve())):
                    return False
                with path.open('rb') as contents:
                    if hashlib.file_digest(contents, 'sha256').hexdigest() != digest:
                        return False
            return True
        except (TypeError, ValueError, OSError):
            return False

    @property
    def repository(self) -> str:
        if self.id == 'revoice':
            return f'{GITHUB}/mymio-app'
        return f'{GITHUB}/mymio-{self.id}'

    @property
    def website(self) -> str:
        return self.website_url or f'https://getmymio.github.io/addons/{self.id}/'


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
              (AKUSTIA_INDEX, 'backend/restoration_apollo.py', 'backend/restoration_storm.py', 'backend/vocal_gain.py',
               'backend/quick_video.py', 'backend/quick_video_reactive.py',
               'backend/lyric_overlay.py', 'backend/lyric_timing.py',
               'backend/mossformer.py', 'backend/mossformer_sources.py', 'backend/vocal_split.py', 'backend/pitch_shift.py',
               'backend/vocal_masks.py',
               'backend/ace018.py', 'backend/ace018_assets.py', 'backend/ace018_worker.py', 'backend/ace018_formatter.py',
               'backend/music_transform.py', 'backend/music_transform_inference.py',
               'backend/conditioning.py', 'backend/lrc.py', 'backend/mastering_flow.py',
               'backend/mastering_sonic.py')),
    Extension('revoice', 'Revoice', 'Edit speaker tracks, translate and dub videos with saved voices, and apply optional lip-sync.',
              '/live/revoice/', ('index.html', 'revoice.js', 'revoice-drafts.js', 'revoice-batches.js', 'revoice.css',
                                'revoice-timeline.js', 'revoice-timeline.css', 'revoice-comparison.js',
                                'revoice-context-menu.js', 'revoice-context-menu.css', 'revoice-keymap.js', 'revoice-keymap.css',
                                'revoice-audio-tools.js', 'revoice-audio-tools.css',
                                'revoice-project-drawers.css', 'revoice-overview-layout.css'),
              website_url='https://getmymio.github.io/downloads/'),
)}


class ExtensionError(Exception):
    """An installation problem that can be explained to the user."""


class InstallationCancelled(Exception):
    pass


@dataclass
class Installation:
    stop: threading.Event = field(default_factory=threading.Event)
    lock: threading.Lock = field(default_factory=threading.Lock)
    progress: tuple[str, int, int | None] = ('checking', 0, None)

    def cancel(self) -> bool:
        with self.lock:
            if self.progress[0] == 'publishing':
                return False
            self.stop.set()
            return True

    def publish(self, deadline: float) -> None:
        with self.lock:
            _check_stop(self.stop, deadline)
            self.progress = ('publishing', 0, None)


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

    @property
    def target(self) -> str:
        return f'{self.version}-{self.digest}'

    def newer_than(self, version: str) -> bool:
        return tuple(map(int, self.version.split('.'))) > tuple(map(int, version.split('.')))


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
        raise InstallationCancelled()
    if time.monotonic() > deadline:
        raise ExtensionError('The download took too long. Try again when your connection is stable.')


def _download(release: Release, target: Path, job: Installation, deadline: float) -> None:
    digest = hashlib.sha256()
    total = 0
    request = Request(release.asset_url, headers={'User-Agent': 'Mymio-Extensions'})
    with build_opener(GitHubRedirects()).open(request, timeout=10) as response, target.open('xb') as output:
        while True:
            _check_stop(job.stop, deadline)
            chunk = response.read(256 * 1024)
            _check_stop(job.stop, deadline)
            if not chunk:
                break
            total += len(chunk)
            if total > release.size:
                raise ExtensionError('The download was larger than GitHub reported.')
            digest.update(chunk)
            output.write(chunk)
            job.progress = ('downloading', total, release.size)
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
    if not extension.complete(destination, verify_bundle=True):
        raise ExtensionError('The extension is missing files it needs to open.')


class Extensions:
    def __init__(self, directory: Path):
        self.directory = directory
        self.active: dict[str, tuple[str, Path]] = {}
        self.errors: dict[str, str] = {}
        self.notices: dict[str, str] = {}
        self.tasks: dict[str, asyncio.Task] = {}
        self.installations: dict[str, Installation] = {}
        self.closed = False

    def load(self) -> None:
        for extension in CATALOG.values():
            if extension.id in RETIRED_EXTENSIONS:
                continue
            if installed := self.published(extension.id, verify_bundle=True):
                self.active[extension.id] = installed
            elif extension.id == 'akustia':
                self.restore_akustia()

    def published(self, identifier: str, *, verify_bundle=False) -> tuple[str, Path] | None:
        return self._installed(identifier, 'active.json', verify_bundle=verify_bundle)

    def _record(self, identifier: str, record_name: str = 'active.json') -> tuple[str, Path] | None:
        # Keep the version for downgrade protection even if the package needs repair.
        folder = self.directory / identifier
        try:
            record = json.loads((folder / record_name).read_text(encoding='utf-8'))
            version, digest = record['version'], record['digest']
            if VERSION.fullmatch(version) and SHA256.fullmatch(digest):
                site = folder / f'{version}-{digest}' / 'site'
                if site.resolve().is_relative_to(folder.resolve()):
                    return version, site
        except (OSError, KeyError, TypeError, ValueError):
            pass
        return None

    def _installed(self, identifier: str, record_name: str, *, verify_bundle=False) -> tuple[str, Path] | None:
        record = self._record(identifier, record_name)
        try:
            if record and CATALOG[identifier].complete(record[1].parent, verify_bundle=verify_bundle):
                return record
        except OSError:
            pass
        return None

    def site(self, identifier: str) -> Path | None:
        installed = self.active.get(identifier)
        return installed[1] if installed else None

    def restore_akustia(self, failed_site=None):
        previous = self._installed('akustia', 'previous.json', verify_bundle=True)
        if previous is None or previous[1] == failed_site:
            return None
        folder = self.directory / 'akustia'
        with tempfile.TemporaryDirectory(prefix='restore-', dir=folder) as staging:
            record = Path(staging) / 'active.json'
            record.write_bytes((folder / 'previous.json').read_bytes())
            record.replace(folder / 'active.json')
        self.active['akustia'] = previous
        self.errors['akustia'] = 'The update could not open. Mymio restored the previous Akustia build.'
        return previous[1]

    def _install(self, extension: Extension, job: Installation, target: str | None) -> tuple[str, Path]:
        deadline = time.monotonic() + MAX_TIME
        _check_stop(job.stop, deadline)
        release = _release(extension)
        _check_stop(job.stop, deadline)
        active = self.active.get(extension.id)
        recorded = self._record(extension.id)
        current = self.published(extension.id, verify_bundle=True)
        if recorded and recorded[0] != release.version and not release.newer_than(recorded[0]):
            raise ExtensionError('The available release is older than your installed build.')
        if target is not None:
            if (release.target != target or not current or current != active or not release.newer_than(current[0])):
                raise ExtensionError('The release changed. Check for updates again.')
        elif current or (active and active[1].parent.name != release.target):
            # An unpinned install can only add a missing package or repair the exact active build.
            raise ExtensionError('Check for updates before replacing this build.')
        folder = self.directory / extension.id
        folder.mkdir(parents=True, exist_ok=True)
        published = folder / release.target
        if published.resolve().parent != folder.resolve():
            raise ExtensionError('The existing package points outside the extension folder. Move that link before retrying.')
        with tempfile.TemporaryDirectory(prefix='install-', dir=folder) as temp:
            working = Path(temp)
            staging = None
            if not extension.complete(published, verify_bundle=True):
                archive = working / 'download.zip'
                job.progress = ('downloading', 0, release.size)
                _download(release, archive, job, deadline)
                staging = working / 'package'
                job.progress = ('verifying', 0, None)
                _unpack(archive, staging, extension, release, job.stop, deadline)
            if (self._record(extension.id) != recorded or
                    self.published(extension.id, verify_bundle=True) != current):
                raise ExtensionError('The installed build changed. Check for updates again.')
            job.publish(deadline)
            if staging is not None:
                if published.exists() or published.is_symlink():
                    damaged = folder / f'damaged-{uuid4().hex}'
                    published.replace(damaged)
                    try:
                        staging.replace(published)
                    except OSError:
                        damaged.replace(published)
                        raise
                else:
                    staging.replace(published)
            if extension.id == 'akustia' and active and active[1].parent != published:
                previous_digest = active[1].parent.name.removeprefix(active[0] + '-')
                if SHA256.fullmatch(previous_digest):
                    previous = working / 'previous.json'
                    previous.write_text(json.dumps({'version': active[0], 'digest': previous_digest}), encoding='utf-8')
                    previous.replace(folder / 'previous.json')
            record = working / 'active.json'
            record.write_text(json.dumps({'version': release.version, 'digest': release.digest}), encoding='utf-8')
            record.replace(folder / 'active.json')
        return release.version, published / 'site'

    def start(self, extension: Extension, target: str | None = None) -> None:
        identifier = extension.id
        if identifier in self.tasks:
            return
        if self.closed:
            raise HTTPException(409, 'Yap! is closing. Reopen it to install this extension.')
        self.errors.pop(identifier, None)
        self.notices.pop(identifier, None)
        job = self.installations[identifier] = Installation()

        def failed(message: str) -> None:
            if job.stop.is_set():
                self.notices[identifier] = 'Installation stopped. You can try again when ready.'
            else:
                self.errors[identifier] = message

        async def install():
            try:
                installed = await asyncio.to_thread(self._install, extension, job, target)
                if identifier != 'akustia' or identifier not in self.active:
                    self.active[identifier] = installed
            except InstallationCancelled:
                self.notices[identifier] = 'Installation stopped. You can try again when ready.'
            except ExtensionError as error:
                failed(str(error))
            except (URLError, TimeoutError):
                failed('Yap! could not download the extension from GitHub. Try again.')
            except (BadZipFile, NotImplementedError, RuntimeError, OSError):
                logger.warning('Extension installation failed for %s.', identifier, exc_info=True)
                failed('Yap! could not unpack or save the extension. Check free space and try again.')
            finally:
                self.tasks.pop(identifier, None)
                self.installations.pop(identifier, None)

        self.tasks[identifier] = asyncio.create_task(install(), name=f'install-extension:{identifier}')

    async def close(self) -> None:
        self.closed = True
        for job in self.installations.values():
            job.cancel()
        if self.tasks:
            await asyncio.gather(*self.tasks.values(), return_exceptions=True)


def _manager(request: AppRequest, *, require_header=False) -> Extensions:
    origins = request.headers.getlist('origin')
    if (not desktop(request) or (require_header and request.headers.get('x-mymio-launchpad') != '1') or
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
        if identifier in RETIRED_EXTENSIONS:
            continue
        bundled = identifier in request.app.state.bundled_extensions
        active = None if identifier == 'revoice' and bundled else manager.active.get(identifier)
        message = manager.errors.get(identifier)
        job = manager.installations.get(identifier)
        installation = None
        if job:
            phase, fetched, total = job.progress
            if job.stop.is_set():
                phase = 'cancelling'
            status = 'installing'
            message = {'checking':'Checking the GitHub release…','downloading':'Downloading the extension…',
                       'verifying':'Verifying and unpacking the extension…','publishing':'Finishing installation…',
                       'cancelling':'Stopping installation…'}[phase]
            installation = {'phase':phase,'downloaded_bytes':fetched,'total_bytes':total,
                            'can_cancel':phase not in ('publishing','cancelling')}
        elif message:
            status = 'error'
        elif active:
            status = 'installed'
        elif bundled:
            status = 'bundled'
        elif identifier == 'revoice':
            status = 'error'
            message = 'Reinstall Yap! to restore the missing Revoice files.'
        else:
            status = 'available'
        if job is None and not message:
            message = manager.notices.get(identifier)
        runtime = getattr(request.app.state, identifier, None) if extension.private_files else None
        if identifier == 'akustia':
            installed = manager.published(identifier) if active else None
            versions = {'host_api': HOST_API, 'installed_version': installed[0] if installed else None,
                        'active_build': active[1].parent.name.rsplit('-', 1)[-1][:12] if active else None,
                        'installed_build': installed[1].parent.name.rsplit('-', 1)[-1][:12] if installed else None}
        else:
            versions = {}
        entries.append({
            'id': identifier, 'name': extension.name, 'description': extension.description,
            'repository': extension.repository, 'website': extension.website, 'status': status,
            'version': active[0] if active else None, 'message': message,
            'open_path': extension.path, 'open_available': bool(active or bundled),
            'restart_required': bool(runtime and runtime.restart_required),
            'installation': installation,
            **versions,
        })
    return JSONResponse({'extensions': entries}, headers={'Cache-Control': 'no-store'})


def _package(identifier: str, request: AppRequest, manager: Extensions) -> Extension:
    if identifier in RETIRED_EXTENSIONS:
        raise HTTPException(410, 'Start Lyv! by Mymio separately to use production tools.')
    if identifier == 'revoice':
        raise HTTPException(410, 'Revoice is included with Yap! Update Yap! to update Revoice.')
    if identifier not in CATALOG:
        raise HTTPException(404, 'Choose an extension from the Mymio catalog.')
    if identifier not in manager.active and identifier in request.app.state.bundled_extensions:
        raise HTTPException(409, 'This local build is managed outside the add-on catalog.')
    if identifier == 'akustia' and request.app.state.akustia.restart_required:
        raise HTTPException(409, 'Restart Yap! to use your downloaded Akustia update first.')
    return CATALOG[identifier]


@router.get('/{identifier}/check')
async def check_extension(identifier: str, request: AppRequest):
    manager = _manager(request, require_header=True)
    extension = _package(identifier, request, manager)
    current = manager.active.get(identifier)
    if not current or identifier in manager.tasks:
        raise HTTPException(409, 'Finish installing this add-on before checking for updates.')
    try:
        release = await asyncio.to_thread(_release, extension)
    except ExtensionError as error:
        raise HTTPException(502, str(error)) from error
    except OSError as error:
        raise HTTPException(502, 'Yap! could not reach GitHub. Check your connection and try again.') from error
    return JSONResponse({
        'latest_version': release.version,
        'update_target': release.target if release.newer_than(current[0]) else None,
    }, headers={'Cache-Control': 'no-store'})


@router.post('/{identifier}/install', status_code=202)
async def install_extension(identifier: str, request: AppRequest, target: str | None = None):
    manager = _manager(request, require_header=True)
    extension = _package(identifier, request, manager)
    if target is None and await asyncio.to_thread(manager.published, identifier, verify_bundle=True):
        raise HTTPException(409, 'Check for updates and choose the version to install.')
    manager.start(extension, target)
    return {'id': identifier, 'status': 'installing'}


@router.post('/{identifier}/cancel', status_code=202)
async def cancel_extension(identifier: str, request: AppRequest):
    manager = _manager(request, require_header=True)
    if identifier in RETIRED_EXTENSIONS or identifier not in CATALOG:
        raise HTTPException(404, 'Choose an extension from the Yap! catalog.')
    job = manager.installations.get(identifier)
    if not job or not job.cancel():
        raise HTTPException(409, 'This extension is already finishing or has stopped. Refresh its status.')
    return {'id':identifier,'status':'cancelling'}

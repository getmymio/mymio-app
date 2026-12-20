"""Install and run isolated offline music and drum-kit separation for Revoice."""

from __future__ import annotations

from dataclasses import dataclass
from importlib.util import find_spec
from pathlib import Path, PurePosixPath
import sys
import tarfile
from tempfile import TemporaryDirectory
from threading import Lock
from urllib.error import URLError
from urllib.request import Request, urlopen
from zipfile import ZipFile

import soundfile as sf

from .asset_integrity import FileVerifier, sha256_file
from .audio_hardware import worker_environment, worker_threads
from .voice_import_source import ImportCancelled, MediaToolError, run_process


@dataclass(frozen=True)
class Asset:
    name: str
    url: str
    size: int
    digest: str


RUNTIME = Asset(
    'demucs_infer-4.4.0-py3-none-any.whl',
    'https://files.pythonhosted.org/packages/f4/f8/95fb05e0bf18bda49189535bde5d1a40900a60374ce0642673c2a22e997a/demucs_infer-4.4.0-py3-none-any.whl',
    106_128, 'ba34e159817e4664345b1619775826c0612f1eccb1c20ae059049dcb27852059',
)
JULIUS = Asset(
    'julius-0.2.7.tar.gz',
    'https://files.pythonhosted.org/packages/a1/19/c9e1596b5572c786b93428d0904280e964c930fae7e6c9368ed9e1b63922/julius-0.2.7.tar.gz',
    59_640, '3c0f5f5306d7d6016fcc95196b274cae6f07e2c9596eed314e4e7641554fbb08',
)
MUSIC = Asset(
    '955717e8-8726e21a.th',
    'https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/955717e8-8726e21a.th',
    84_141_911, '8726e21a993978c7ba086d3872e7608d7d5bfca646ca4aca459ffda844faa8b4',
)
DRUMS = Asset(
    '49469ca8.th',
    'https://github.com/ZFTurbo/Music-Source-Separation-Training/releases/download/v1.0.5/model_drumsep.th',
    167_400_043, 'aefaa8543c9b9c75e22f5f32b53ab86dfe416457849af1383ff1aef83401423f',
)
MODE_FILES = {'music': (RUNTIME, JULIUS, MUSIC), 'drums': (RUNTIME, JULIUS, MUSIC, DRUMS)}
ROLES = {'music': ('vocals', 'drums', 'bass', 'other'), 'drums': ('kick', 'snare', 'cymbals', 'toms')}
FAILURES = {
    'insufficient_disk': 'Stem separation ran out of working space. Free some space or select a shorter range.',
    'insufficient_memory': 'Stem separation ran out of memory. Close other heavy tasks or select a shorter range.',
    'runtime_dependency_failed': 'A local speech runtime dependency could not load. Repair Mymio Setup and try again.',
}
_verifier = FileVerifier(capacity=32)
_install_lock = Lock()
_inference_lock = Lock()
_worker = Path(__file__).with_name('revoice_music_worker.py').resolve()


def _folder(root):
    return Path(root).resolve() / 'revoice-tools' / 'stem-separation'


def _runtime_available():
    return all(find_spec(name) is not None for name in ('torch', 'numpy', 'scipy', 'soundfile', 'yaml', 'einops', 'tqdm'))


def _verified(folder, asset):
    return _verifier.matches(folder / asset.name, asset.size, asset.digest)


def status(root):
    folder = _folder(root)
    runtime = _runtime_available()
    assets = {asset: _verified(folder, asset) for asset in MODE_FILES['drums']} if runtime else {}
    result = {}
    for mode, required in MODE_FILES.items():
        pending = [asset for asset in required if not assets.get(asset)]
        if not runtime:
            message = 'Install the local speech runtime in Mymio Setup to use stem separation.'
        elif pending:
            message = 'Download these separation files once to use this tool locally.'
        else:
            message = 'Ready to separate stems on this computer.'
        result[mode] = {'ready': runtime and not pending, 'message': message,
                        'size_mb': round(sum(asset.size for asset in pending) / 1_000_000, 1),
                        'can_install': runtime}
    return result


def _cancel(stop):
    if stop.is_set():
        raise ImportCancelled()


def _acquire(lock, stop, report):
    if not lock.acquire(blocking=False):
        report('waiting', 0, 'Waiting for another local stem operation to finish.')
        while not lock.acquire(timeout=.2):
            _cancel(stop)


def _download(asset, target, update, stop):
    try:
        request = Request(asset.url, headers={'User-Agent': 'Mymio Revoice', 'Accept-Encoding': 'identity'})
        with urlopen(request, timeout=20) as response, target.open('wb') as output:
            done = 0
            while block := response.read(1024 * 1024):
                _cancel(stop)
                done += len(block)
                if done > asset.size:
                    raise ValueError('A stem download did not match its expected size. Try setup again.')
                output.write(block)
                update(done)
    except (OSError, URLError) as error:
        raise ValueError('A stem download could not be saved. Check your connection and available disk space, then retry.') from error
    _cancel(stop)
    if target.stat().st_size != asset.size or sha256_file(target) != asset.digest:
        raise ValueError('A stem download did not pass verification. Try setup again.')


def install(root, mode, report, stop):
    required = MODE_FILES[mode]
    if not _runtime_available():
        raise ValueError('Install the local speech runtime in Mymio Setup, then try setting up stem separation again.')
    folder = _folder(root)
    _acquire(_install_lock, stop, report)
    try:
        _cancel(stop)
        pending = [asset for asset in required if not _verified(folder, asset)]
        total = sum(asset.size for asset in pending)
        downloaded, previous = 0, -1

        def show_progress(count):
            nonlocal previous
            percent = min(99, (downloaded + count) * 100 // total)
            if percent != previous:
                previous = percent
                report('install', percent, 'Downloading verified local separation files.')

        folder.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(prefix='download-', dir=folder) as temp:
            for asset in pending:
                _cancel(stop)
                show_progress(0)
                target = Path(temp) / asset.name
                _download(asset, target, show_progress, stop)
                _cancel(stop)
                target.replace(folder / asset.name)
                downloaded += asset.size
        report('install', 100, 'Local stem separation is ready.')
    finally:
        _install_lock.release()


def _copy_package(archive, name, source, output):
    location = PurePosixPath(name)
    if location.is_absolute() or '..' in location.parts or '\\' in name or ':' in name:
        raise ValueError('A local separation package did not pass verification.')
    path = output.joinpath(*location.parts)
    path.parent.mkdir(parents=True, exist_ok=True)
    with source(archive) as stream:
        path.write_bytes(stream.read())


def _unpack_runtime(folder, output):
    # Extract just the verified package modules into the private worker directory.
    with ZipFile(folder / RUNTIME.name) as package:
        for entry in package.infolist():
            if entry.filename.startswith('demucs_infer/') and not entry.is_dir():
                _copy_package(entry, entry.filename, package.open, output)
    with tarfile.open(folder / JULIUS.name, 'r:gz') as package:
        for entry in package.getmembers():
            prefix = 'julius-0.2.7/'
            if entry.name.startswith(prefix + 'julius/') and entry.name.endswith('.py') and entry.isfile():
                _copy_package(entry, entry.name.removeprefix(prefix), package.extractfile, output)


def separate(root, mode, source, work, report, stop, *, drums_only=False, cpu_threads=None):
    required = MODE_FILES[mode]
    folder, source, work = _folder(root), Path(source).resolve(), Path(work).resolve()
    if not _runtime_available() or not all(_verified(folder, asset) for asset in required):
        raise ValueError('Set up local stem separation before you run this tool.')
    if drums_only and mode != 'drums':
        raise ValueError('A drum-only input is only supported by the drum-kit tool.')
    try:
        clip = sf.info(source)
    except (OSError, RuntimeError) as error:
        raise ValueError('Revoice could not open this audio selection. Try another clip or range.') from error
    if clip.channels not in (1, 2) or clip.frames < 1 or not 8_000 <= clip.samplerate <= 192_000:
        raise ValueError('Select a non-empty mono or stereo clip for stem separation.')
    work.mkdir(parents=True, exist_ok=True)
    destinations = [(role, work / f'{role}.wav') for role in ROLES[mode]]
    if any(path == source or path.exists() for _role, path in destinations):
        raise ValueError('This stem operation needs a fresh output folder.')
    _acquire(_inference_lock, stop, report)
    try:
        _cancel(stop)
        with TemporaryDirectory(prefix='stem-worker-', dir=work) as temp:
            temp = Path(temp)
            runtime = temp / 'packages'
            _unpack_runtime(folder, runtime)
            report('separate', 0, 'Loading local stem separation.')

            def progress(event):
                report('separate', event['percent'], event['detail'])

            limit = max(600, min(14400, int(clip.duration * (8 if mode == 'drums' else 4) + 600)))
            python = Path(sys.executable)
            if python.name.lower() == 'pythonw.exe':
                python = python.with_name('python.exe')
            threads = worker_threads(cpu_threads)
            command = [python, '-I', '-B', _worker, runtime, mode, source, temp, folder / MUSIC.name,
                       folder / DRUMS.name, 'drums-only' if drums_only else 'full-mix', threads]
            try:
                run_process(command, cwd=temp, timeout=limit, cancel=stop, progress=progress,
                            env=worker_environment(threads))
            except TimeoutError as error:
                raise ValueError('Stem separation took too long. Try a shorter selection.') from error
            except MediaToolError as error:
                message = FAILURES.get(error.reason_code, 'Stem separation stopped unexpectedly. Try a shorter selection or repair the local speech runtime in Mymio Setup.')
                raise ValueError(message) from error
            for role, _destination in destinations:
                pending = temp / f'{role}.wav'
                if not pending.is_file():
                    raise ValueError('A separated stem was missing. Try this selection again.')
                info = sf.info(pending)
                if (info.frames, info.samplerate, info.channels) != (clip.frames, clip.samplerate, 2):
                    raise ValueError('A separated stem did not match the source timeline. Try this selection again.')
            _cancel(stop)
            for role, destination in destinations:
                (temp / f'{role}.wav').replace(destination)
        return destinations
    finally:
        _inference_lock.release()

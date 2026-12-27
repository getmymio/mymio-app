"""Add the clean Live export to a Git source archive, keeping the source intact."""
import argparse
import os
from pathlib import Path, PurePosixPath
import stat
import sys
import tempfile
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'bootstrap'))
from release_ui import EXPORT, STAMP, fingerprint, packaged_ui_ready

REQUIRED = {'setup.bat', 'setup.command', 'setup.sh', 'Start Mymio.ps1', 'Open Yap!.cmd',
            'Open Mymio.cmd', 'launcher/LICENSE', 'launcher/core.ps1', 'launcher/packages.ps1',
            'launcher/home.xaml', 'launcher/product.xaml',
            'bootstrap/windows.ps1', 'bootstrap/tray.py', 'bootstrap/setup_gui.py',
            'bootstrap/release_ui.py', 'core/pyproject.toml', 'package-lock.json', 'LICENSE'}
LOCAL = {'.git', '.codex', '.agents', '.claude', '.runtime', '.mymio', '.venv', '.next',
         'node_modules', '__pycache__', 'test-results', 'playwright-report', '.vectordb'}


def check_path(name):
    path = PurePosixPath(name)
    parts = [part.lower() for part in path.parts]
    if (not parts or path.is_absolute() or '\\' in name or ':' in name or '..' in parts
            or LOCAL.intersection(parts) or parts[0] in {'data', 'artifacts', 'research'}
            or any(part == '.env' or part.startswith(('.env.', '.venv-')) for part in parts)
            or path.suffix.lower() in {'.gguf', '.safetensors', '.sqlite', '.sqlite3', '.pfx', '.p12', '.log'}):
        raise ValueError(f'Unexpected local file in release: {name}')


def package(source: Path, output: Path, root: Path) -> None:
    if source.resolve() == output.resolve():
        raise ValueError('Choose a separate output for the desktop ZIP.')
    with ZipFile(source) as archive:
        entries = archive.infolist()
        folders = {item.filename.split('/')[0] for item in entries}
        if len(folders) != 1:
            raise ValueError('Expected a source archive with one top-level directory.')
        folder = folders.pop()
        check_path(folder)
        prefix = folder + '/'
        names = set()
        for item in entries:
            if item.filename == prefix:
                continue
            name = item.filename.removeprefix(prefix)
            check_path(name)
            if (stat.S_ISLNK(item.external_attr >> 16) or name.startswith(EXPORT + '/')
                    or name == STAMP or name in names):
                raise ValueError(f'Unexpected archive entry: {name}')
            names.add(name)
        missing = REQUIRED - names
        if missing:
            raise ValueError(f'Missing setup files: {sorted(missing)}')

    stamp = fingerprint(root)
    assets = []
    for path in sorted((root / EXPORT).rglob('*')):
        if not path.is_file():
            continue
        relative = path.relative_to(root).as_posix()
        check_path(relative)
        if path.suffix not in {'.html', '.txt', '.js', '.css', '.svg', '.webmanifest', '.woff2', '.png', '.webp', '.ico'}:
            raise ValueError(f'Unexpected file in the Live export: {relative}')
        if path.resolve() != path.absolute():
            raise ValueError(f'Unexpected redirected path: {relative}')
        assets.append((path, relative))

    with tempfile.TemporaryDirectory(dir=output.parent) as temp:
        pending = Path(temp) / 'desktop.zip'
        with ZipFile(source) as original, ZipFile(pending, 'w', compression=ZIP_DEFLATED) as archive:
            for entry in original.infolist():
                relative = entry.filename.removeprefix(prefix)
                # The desktop build deliberately excludes Facecast. Its optional
                # add-on ships its own art. Retain all code and license files.
                if (relative.startswith(('apps/live/facecast-v2/art-source/', 'apps/live/public/facecast-v2/art/'))
                        and relative.endswith(('.png', '.webp'))):
                    continue
                archive.writestr(entry, original.read(entry))
            for path, relative in assets:
                archive.write(path, prefix + relative)
            archive.writestr(prefix + STAMP, stamp + '\n')
        # Check the actual bytes a new user receives, including source line endings.
        with ZipFile(pending) as archive:
            archive.extractall(Path(temp) / 'fresh')
        if not packaged_ui_ready(Path(temp) / 'fresh' / folder):
            raise ValueError('The packaged interface does not match this source archive.')
        os.replace(pending, output)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    package(args.source, args.output, ROOT)
    print('Verified', args.output)

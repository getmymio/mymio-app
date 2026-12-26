"""Detect a complete desktop export from the release ZIP without running Node."""
from __future__ import annotations

import hashlib
from pathlib import Path

STAMP = 'bootstrap/live-export.sha256'
EXPORT = 'apps/live/out'
PAGES = ('', 'voices', 'sandbox', 'settings', 'streamer', 'addons')


def fingerprint(root: Path) -> str:
    """Detect stale or damaged builds. This is a cache key, not a signature."""
    output = root / EXPORT
    for page in PAGES:
        if not (output / page / 'index.html').is_file():
            raise FileNotFoundError(f'Missing Live page: {page or "home"}')
    if not any((output / '_next/static').rglob('*.js')):
        raise FileNotFoundError('Missing Live scripts')
    files = [root / 'package-lock.json']
    for folder in (root / 'apps/live', root / 'apps/web'):
        files.extend(folder.glob('*.json'))
        files.extend(folder.glob('*.config.*'))
        files.extend((folder / 'src').rglob('*'))
    files.extend(output.rglob('*'))
    digest = hashlib.sha256()
    for path in sorted(files, key=lambda p: p.relative_to(root).as_posix()):
        if path.is_symlink():
            raise ValueError('Unexpected link in the packaged interface')
        if path.is_file() and path.name not in ('.DS_Store', 'Thumbs.db', 'desktop.ini'):
            digest.update(path.relative_to(root).as_posix().encode('utf-8') + b'\0')
            with path.open('rb') as stream:
                digest.update(hashlib.file_digest(stream, 'sha256').digest())
    return digest.hexdigest()


def packaged_ui_ready(root: Path) -> bool:
    try:
        expected = (root / STAMP).read_text(encoding='ascii').strip()
        return expected == fingerprint(root)
    except (OSError, ValueError):
        return False

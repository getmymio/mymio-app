"""A pinned portable Quick Tunnel runtime for small remote guest sessions."""
from __future__ import annotations

import hashlib
import platform
import shutil
import sys
from tempfile import NamedTemporaryFile
from pathlib import Path
from urllib.request import Request, urlopen


RELEASE = '2026.12.0'
# SHA-256 values published with github.com/cloudflare/cloudflared/releases/tag/2026.12.0.
ASSETS = {
    ('win32', 'x86_64'): ('cloudflared-windows-amd64.exe', 'd0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba'),
    ('linux', 'x86_64'): ('cloudflared-linux-amd64', '55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef'),
    ('linux', 'arm64'): ('cloudflared-linux-arm64', '113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373'),
}
MAX_BYTES = 96 * 1024 ** 2


def supported_asset():
    machine = platform.machine().lower()
    architecture = {'amd64': 'x86_64', 'aarch64': 'arm64'}.get(machine, machine)
    return ASSETS.get((sys.platform, architecture))


def local_binary(root):
    system = shutil.which('cloudflared')
    if system:
        return system
    asset = supported_asset()
    if asset:
        path = root / 'guest-tools' / RELEASE / asset[0]
        if path.is_file():
            return str(path)
    return None


def install(root):
    asset = supported_asset()
    if not asset:
        raise OSError('Install cloudflared for this platform.')
    name, expected = asset
    target = root / 'guest-tools' / RELEASE / name
    target.parent.mkdir(parents=True, exist_ok=True)
    request = Request(f'https://github.com/cloudflare/cloudflared/releases/download/{RELEASE}/{name}',
                      headers={'User-Agent': 'Mymio-Guest-Room'})
    partial = None
    try:
        with NamedTemporaryFile(dir=target.parent, suffix='.download', delete=False) as output:
            partial = Path(output.name)
            with urlopen(request, timeout=12) as response:
                digest = hashlib.sha256()
                length = 0
                while chunk := response.read(1024 * 1024):
                    length += len(chunk)
                    if length > MAX_BYTES:
                        raise OSError('The download is larger than expected.')
                    output.write(chunk)
                    digest.update(chunk)
                if digest.hexdigest() != expected:
                    raise OSError('The downloaded file did not match the release checksum.')
        if sys.platform != 'win32':
            partial.chmod(0o750)
        partial.replace(target)
        return str(target)
    finally:
        if partial is not None:
            partial.unlink(missing_ok=True)

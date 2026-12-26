"""Resolve a local TwitchDownloaderCLI, installing a pinned build only for an import."""
from __future__ import annotations

import hashlib
from http.client import HTTPException
import os
from pathlib import Path
import platform
import shutil
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, build_opener
from zipfile import BadZipFile, ZipFile

from .voice_import_source import ImportCancelled

VERSION = "1.56.7"
_RELEASES = "https://github.com/lay295/TwitchDownloader/releases"
_MANUAL = (f"Install TwitchDownloaderCLI from {_RELEASES} and add it to PATH, "
           "or set MYMIO_TWITCH_DOWNLOADER to the full executable path.")
_BIN = Path(__file__).resolve().parents[2] / ".runtime" / "bin"
_EXE = "TwitchDownloaderCLI.exe" if os.name == "nt" else "TwitchDownloaderCLI"
_LOCK = threading.Lock()

# Exact release archives, byte lengths and SHA-256 digests from GitHub's release API.
# Do not follow a mutable latest tag or download a checksum alongside the archive.
_PACKAGES = {
    ("win32", "x64"): ("Windows-x64", 39881785, "8d726dd16899c58cee30964fd6c0619740fc7b88999829bb5d2be2873d938793"),
    ("darwin", "x64"): ("MacOS-x64", 37602179, "76340e982c04695f7233ddfb18929e21372267ba8e461937103f0501acd97a67"),
    ("darwin", "arm64"): ("MacOSArm64", 36780132, "2d9c8bed3a11adf24b6b1366e62b0329d040deda1017c474e89274300e4aa540"),
    ("linux", "x64"): ("Linux-x64", 34389901, "a56853b291b096687c3bb67f747959cea9b58695fb578a4e5719315f14931926"),
    ("linux", "arm64"): ("LinuxArm64", 33762890, "75973c20d80ef4289c4db5065bd17148115d3e01e718b326d097a71113f73d7f"),
    ("linux", "armv7l"): ("LinuxArm", 32146021, "0f0e22bf52b19dace6b96c9deb32a92c46681a6c30d9d6c1ab3cfb7e366ee28f"),
    ("alpine", "x64"): ("LinuxAlpine-x64", 35495666, "319f5c68737e2f39f4c5a772dd6f7f04ccdc4f27b77f9b6bf1184b14d248760f"),
}


def _asset():
    system = "alpine" if sys.platform == "linux" and Path("/etc/alpine-release").is_file() else sys.platform
    machine = platform.machine().lower()
    return _PACKAGES.get((system, {"amd64": "x64", "x86_64": "x64", "aarch64": "arm64"}.get(machine, machine)))


def _usable(path: Path):
    return (path.is_absolute() and path.is_file() and os.access(path, os.X_OK)
            and (os.name != "nt" or path.suffix.lower() == ".exe"))


def find_cli() -> Path | None:
    """Discovery is offline and never launches an executable."""
    override = os.environ.get("MYMIO_TWITCH_DOWNLOADER")
    if override:
        custom = Path(override)
        return custom if _usable(custom) else None
    local = _BIN / _EXE
    if _usable(local):
        return local
    package = _asset()
    if package:
        cached = _BIN / f"twitch-{VERSION}-{package[0]}" / _EXE
        if _usable(cached):
            try:
                # Detect incomplete copies even if the file happens to be executable.
                expected = (cached.parent / "sha256").read_text("ascii")
                with cached.open("rb") as src:
                    if hashlib.file_digest(src, "sha256").hexdigest() == expected:
                        return cached
            except (OSError, UnicodeError):
                pass
    # Windows shutil.which can implicitly search the current working directory.
    for entry in os.get_exec_path():
        candidate = Path(entry.strip('"')) / _EXE
        if _usable(candidate):
            return candidate
    return None


class _Redirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urlsplit(newurl)
        if target.scheme != "https" or target.netloc not in {"github.com", "release-assets.githubusercontent.com"}:
            raise RuntimeError("TwitchDownloaderCLI download redirected outside GitHub. " + _MANUAL)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _open(url):
    return build_opener(_Redirects()).open(url, timeout=20)


def _check(stop):
    if stop.is_set():
        raise ImportCancelled()


def _install(package, stop, report):
    target, size, sha256 = package
    url = f"{_RELEASES}/download/{VERSION}/TwitchDownloaderCLI-{VERSION}-{target}.zip"
    destination = _BIN / f"twitch-{VERSION}-{target}"
    report(0, f"Downloading TwitchDownloaderCLI {VERSION} from GitHub.")
    _check(stop)
    _BIN.mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(_BIN).free < 128 * 1024**2:
        raise RuntimeError("Free at least 128 MiB for TwitchDownloaderCLI. " + _MANUAL)
    deadline = time.monotonic() + 300
    with tempfile.TemporaryFile() as archive:
        digest = hashlib.sha256()
        last_percent = 0
        with _open(url) as response:
            while True:
                _check(stop)
                if time.monotonic() > deadline:
                    raise TimeoutError
                block = response.read(256 * 1024)
                if not block:
                    break
                if archive.tell() + len(block) > size:
                    raise RuntimeError("TwitchDownloaderCLI download exceeded its expected size. " + _MANUAL)
                digest.update(block)
                archive.write(block)
                percent = 90 * archive.tell() // size
                if percent != last_percent:
                    report(percent, "Downloading TwitchDownloaderCLI from GitHub.")
                    last_percent = percent
        if archive.tell() != size or digest.hexdigest() != sha256:
            raise RuntimeError("TwitchDownloaderCLI failed its integrity check. Retry the download. " + _MANUAL)
        report(92, "Installing the verified TwitchDownloaderCLI package.")
        _check(stop)
        with ZipFile(archive) as z, tempfile.TemporaryDirectory(dir=_BIN, prefix=".twitch-") as temp:
            members = [m for m in z.infolist() if m.filename == _EXE]
            if len(members) != 1 or not 0 < members[0].file_size <= 128 * 1024**2:
                raise RuntimeError("Unexpected TwitchDownloaderCLI package contents. " + _MANUAL)
            exe = Path(temp) / _EXE
            digest = hashlib.sha256()
            with z.open(members[0]) as src, exe.open("xb") as output:
                while block := src.read(256 * 1024):
                    _check(stop)
                    output.write(block)
                    digest.update(block)
            exe.chmod(0o755)
            checksum = exe.parent / "sha256"
            checksum.write_text(digest.hexdigest(), encoding="ascii")
            _check(stop)
            destination.mkdir(exist_ok=True)
            exe.replace(destination / _EXE)
            checksum.replace(destination / "sha256")
    report(100, "TwitchDownloaderCLI is ready.")
    return destination / _EXE


def ensure_cli(stop, report) -> Path:
    """Resolve or install for an explicit VOD request. Report progress from 0 to 100."""
    while not _LOCK.acquire(timeout=0.2):
        _check(stop)
    try:
        _check(stop)
        existing = find_cli()
        if existing:
            return existing
        if os.environ.get("MYMIO_TWITCH_DOWNLOADER"):
            raise RuntimeError("Check MYMIO_TWITCH_DOWNLOADER. Choose the full path to TwitchDownloaderCLI.")
        package = _asset()
        if not package:
            raise RuntimeError("Automatic TwitchDownloaderCLI setup is unavailable for this platform. " + _MANUAL)
        try:
            return _install(package, stop, report)
        except (OSError, BadZipFile, HTTPException) as error:
            raise RuntimeError("Could not install TwitchDownloaderCLI. Check the connection and disk space. "
                               + _MANUAL) from error
    finally:
        _LOCK.release()

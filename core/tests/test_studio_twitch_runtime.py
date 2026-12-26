from hashlib import sha256
from io import BytesIO
import os
from pathlib import Path
import threading
from zipfile import ZipFile

import pytest

from mymio_heart.voice_import_source import ImportCancelled
from mymio_heart import studio_twitch_runtime as runtime


def cli(folder: Path) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / ("TwitchDownloaderCLI.exe" if os.name == "nt" else "TwitchDownloaderCLI")
    path.write_bytes(b"existing local tool")
    path.chmod(0o755)
    return path


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.delenv("MYMIO_TWITCH_DOWNLOADER", raising=False)
    monkeypatch.setenv("PATH", str(tmp_path / "tools"))
    monkeypatch.setattr(runtime, "_BIN", tmp_path / "bin")
    monkeypatch.setattr(runtime, "_open", lambda _: pytest.fail("unexpected network request"))


def test_manual_cli_before_local_bin_before_path(tmp_path, monkeypatch):
    assert runtime.find_cli() is None
    assert cli(tmp_path / "tools") == runtime.find_cli()
    assert cli(tmp_path / "bin") == runtime.find_cli()
    exe = cli(tmp_path / "custom tool")
    monkeypatch.setenv("MYMIO_TWITCH_DOWNLOADER", str(exe))
    assert runtime.ensure_cli(threading.Event(), lambda *_: None) == exe
    assert exe.read_bytes() == b"existing local tool"


def test_invalid_explicit_path_never_installs_or_runs_another_tool(tmp_path, monkeypatch):
    cli(tmp_path / "tools")
    monkeypatch.setenv("MYMIO_TWITCH_DOWNLOADER", str(tmp_path / "missing"))
    assert runtime.find_cli() is None
    with pytest.raises(RuntimeError, match="MYMIO_TWITCH_DOWNLOADER"):
        runtime.ensure_cli(threading.Event(), lambda *_: None)


def install_fixture(monkeypatch, *, filename=None, corrupt=False):
    content = BytesIO()
    with ZipFile(content, "w") as archive:
        archive.writestr(filename or runtime._EXE, b"example program")
        archive.writestr("../../outside.txt", b"not the executable")
        archive.writestr("symbols.pdb", b"irrelevant")
    raw = content.getvalue()
    sha = sha256(raw).hexdigest()
    monkeypatch.setattr(runtime, "_asset", lambda: ("Test", len(raw), sha))
    calls = []

    class TinyPackets(BytesIO):
        def read(self, n=-1):
            return super().read(3)

    def fetch(url):
        calls.append(url)
        return TinyPackets(raw if not corrupt else raw[:-1] + b"!")

    monkeypatch.setattr(runtime, "_open", fetch)
    return calls


def test_verified_package_only_extracts_executable_once(tmp_path, monkeypatch):
    calls = install_fixture(monkeypatch)
    reports = []
    path = runtime.ensure_cli(threading.Event(), lambda value, _: reports.append(value))
    assert path.is_relative_to(tmp_path / "bin")
    assert path.read_bytes() == b"example program"
    assert os.access(path, os.X_OK)
    assert reports and reports[-1] == 100 and reports == sorted(reports)
    assert runtime.ensure_cli(threading.Event(), lambda *_: None) == path
    assert len(calls) == 1 and calls[0].startswith("https://github.com/lay295/TwitchDownloader/releases/download/")
    assert not any(tmp_path.rglob("*.pdb")) and not any(tmp_path.rglob("outside.txt"))
    path.write_bytes(b"incomplete replacement")
    assert runtime.find_cli() is None


def test_download_progress_each_percent_only_once(monkeypatch):
    install_fixture(monkeypatch)
    progress = []
    runtime.ensure_cli(threading.Event(), lambda percent, _: progress.append(percent))
    assert progress == sorted(set(progress))


def test_cancellation_before_first_request(monkeypatch):
    install_fixture(monkeypatch)
    stop = threading.Event()
    monkeypatch.setattr(runtime, "_open", lambda _: pytest.fail("download started after cancellation"))
    with pytest.raises(ImportCancelled):
        runtime.ensure_cli(stop, lambda *_: stop.set())


@pytest.mark.parametrize("options", [{"corrupt": True}, {"filename": "../TwitchDownloaderCLI.exe"}])
def test_bad_archive_never_publishes_an_executable(monkeypatch, tmp_path, options):
    install_fixture(monkeypatch, **options)
    with pytest.raises(RuntimeError, match="TwitchDownloaderCLI"):
        runtime.ensure_cli(threading.Event(), lambda *_: None)
    assert not [p for p in tmp_path.rglob("*") if p.is_file()]


def test_cancel_between_download_and_extract_never_publishes_cli(monkeypatch, tmp_path):
    stop = threading.Event()
    install_fixture(monkeypatch)

    def cancel_at_progress(value, _):
        if value > 0:
            stop.set()

    with pytest.raises(ImportCancelled):
        runtime.ensure_cli(stop, cancel_at_progress)
    assert not [p for p in tmp_path.rglob("*") if p.is_file()]


@pytest.mark.parametrize("url", ["http://github.com/file", "https://other.invalid/asset",
                                 "https://github.com@other.invalid/asset", "https://github.com:8000/asset"])
def test_rejects_redirects_away_from_official_release_hosts(url):
    with pytest.raises(RuntimeError):
        runtime._Redirects().redirect_request(None, None, None, None, None, url)


def test_manual_instructions_include_official_source_when_unsupported(monkeypatch):
    monkeypatch.setattr(runtime, "_asset", lambda: None)
    with pytest.raises(RuntimeError, match=r"github.com/lay295/TwitchDownloader/releases"):
        runtime.ensure_cli(threading.Event(), lambda *_: None)

"""Desktop Core integration. Heart remains the sole owner of AI models."""
from __future__ import annotations

from contextlib import closing
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

from setup_gui import CREATE_NO_WINDOW, stop_process_tree

if os.name == "nt":
    import _winapi
    import ctypes
    from ctypes.wintypes import BOOL, DWORD, HANDLE, LPCWSTR, LPVOID

    # Python 3.11 exposes the wait helpers but not CreateEventW or OpenEventW.
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateEventW.argtypes = (LPVOID, BOOL, BOOL, LPCWSTR)
    kernel.CreateEventW.restype = HANDLE
    kernel.OpenEventW.argtypes = (DWORD, BOOL, LPCWSTR)
    kernel.OpenEventW.restype = HANDLE

EVENT_PREFIX = r"Local\Mymio"


class SharedCore:
    """One Yap! worker per desktop session, controlled by the shared tray."""

    actions = ("Quit", "Repair", "Alias")

    def __init__(self):
        self.events = []
        self.registration = None

    @staticmethod
    def ready() -> bool:
        # Open only for this probe. Holding a reference after a Core crash
        # would keep its signalled event alive indefinitely.
        event = kernel.OpenEventW(_winapi.SYNCHRONIZE, False, f"{EVENT_PREFIX}.Core.Ready.v1")
        if not event:
            return False
        try:
            return _winapi.WaitForSingleObject(event, 0) == _winapi.WAIT_OBJECT_0
        finally:
            _winapi.CloseHandle(event)

    def attach(self, root: Path) -> bool:
        script = root / "launcher/core.ps1"
        if os.name != "nt" or not script.is_file():
            return False
        try:
            for action in self.actions:
                event = kernel.CreateEventW(None, False, False, f"{EVENT_PREFIX}.Yap.{action}.v1")
                if not event:
                    raise ctypes.WinError(ctypes.get_last_error())
                self.events.append(event)
            powershell = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32/WindowsPowerShell/v1.0/powershell.exe"
            env = os.environ.copy()
            env.pop("MYMIO_OPEN_ADDONS", None)
            env.pop("MYMIO_OPEN_PANEL", None)
            self.registration = subprocess.Popen(
                [str(powershell), "-NoProfile", "-STA", "-ExecutionPolicy", "RemoteSigned",
                 "-File", str(script), "-Register", "yap", "-Background"],
                cwd=root, env=env, creationflags=CREATE_NO_WINDOW, stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            deadline = time.monotonic() + 12
            while time.monotonic() < deadline:
                if self.ready():
                    return True
                if self.registration.poll() not in (None, 0):
                    break
                time.sleep(0.1)
        except OSError:
            pass
        self.close()
        return False

    def wait(self) -> str | None:
        result = _winapi.WaitForMultipleObjects(self.events, False, 500)
        if result == _winapi.WAIT_TIMEOUT:
            return None if self.ready() else "Quit"
        return self.actions[result - _winapi.WAIT_OBJECT_0]

    def close(self) -> None:
        while self.events:
            _winapi.CloseHandle(self.events.pop())
        # Registration can become the long-lived Core. Never terminate it.
        if self.registration:
            self.registration.poll()


def find_lyv(yap_root: Path | None = None) -> Path | None:
    """Only the standalone tray supplies a Yap! root for legacy paired folders."""
    explicit = os.environ.get("MYMIO_LYV_ROOT")
    roots = [Path(explicit)] if explicit else []
    if not explicit and yap_root:
        roots = [yap_root.parent / name for name in ("lyv!", "lyv")]
    required = ("Open Lyv!.ps1", "server.mjs", "mymio-core/agent.py")
    local = os.environ.get("LOCALAPPDATA")
    registration = Path(local) / "Mymio/Core/lyv.json" if local else None
    registered = not explicit and registration is not None and registration.is_file()
    if registered:
        # Do not silently substitute a neighbouring copy for a moved installation.
        try:
            record = json.loads(registration.read_text(encoding="utf-8-sig"))
            saved = record.get("root") if isinstance(record, dict) else None
            if not isinstance(saved, str) or not Path(saved).is_absolute() or saved.startswith(("\\\\", "//")):
                return None
            roots = [Path(saved)]
            required += ("Open Lyv!.cmd", "tools/start-desktop.mjs")
        except (OSError, ValueError):
            return None
    for root in roots:
        try:
            root = root.resolve()
            manifest = root / "package.json"
            if manifest.stat().st_size > 1024 * 1024:
                continue
            package = json.loads(manifest.read_text(encoding="utf-8-sig"))
            if (isinstance(package, dict) and package.get("name") == "lyv-by-mymio"
                    and (not registered or re.fullmatch(r"\d{1,6}\.\d{1,6}\.\d{1,6}", str(package.get("version"))))
                    and all((root / name).is_file() and (root / name).resolve() == root / name for name in required)):
                return root
        except (OSError, ValueError, RuntimeError):
            continue
    return None


def running_core(workspace: Path) -> dict | None:
    """Check the workspace descriptor against the same loopback instance, without a token."""
    try:
        info = json.loads(Path(f"{workspace}.core.json").read_text(encoding="utf-8"))
        if not (isinstance(info, dict) and info.get("product") == "MyMio Core" and info.get("version") == 1
                and type(info.get("port")) is int and 0 < info["port"] < 65536
                and type(info.get("pid")) is int and info["pid"] > 0
                and re.fullmatch("[a-f0-9]{32}", info.get("instance", ""))
                and re.fullmatch("[a-f0-9]{64}", info.get("token", ""))):
            return None
        with closing(HTTPConnection("127.0.0.1", info["port"], timeout=1)) as client:
            client.request("GET", "/health")
            response = client.getresponse()
            if response.status != 200:
                return None
            report = json.loads(response.read(1024))
        if isinstance(report, dict) and all(report.get(k) == info[k] for k in ("product", "version", "instance")):
            return info
    except (OSError, ValueError, TypeError, HTTPException):
        pass
    return None


class LyvWorker:
    """The tray serializes start and stop with its desktop lifecycle lock."""

    def __init__(self, root: Path, yap_root: Path, logs: Path):
        self.root = root
        self.yap_root = yap_root
        self.logs = logs
        self.workspace = (root / (os.getenv("LYV_DATA") or ".local/workspace.json")).resolve()
        self.child: subprocess.Popen | None = None

    def start(self) -> None:
        if self.child is not None and self.child.poll() is None:
            return
        self.child = None
        if running_core(self.workspace):
            return
        self.logs.mkdir(parents=True, exist_ok=True)
        # Use the underlying interpreter on Windows. The venv launcher can have
        # a different PID from its child, which would defeat ownership checks.
        python = getattr(sys, "_base_executable", None) or sys.executable
        with (self.logs / "trivioza.log").open("ab", buffering=0) as output:
            self.child = subprocess.Popen(
                [python, "-B", str(self.root / "mymio-core/agent.py"), str(self.workspace)],
                cwd=self.root, stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
                creationflags=CREATE_NO_WINDOW, start_new_session=os.name != "nt",
            )

    def stop(self) -> None:
        child = self.child
        if child is None or child.poll() is not None:
            return
        info = running_core(self.workspace)
        if info and info["pid"] == child.pid and child.poll() is None:
            try:
                with closing(HTTPConnection("127.0.0.1", info["port"], timeout=2)) as client:
                    client.request("POST", "/quit", headers={"X-Mymio-Core-Token":info["token"]})
                    client.getresponse().read(1024)
                child.wait(timeout=3)
                return
            except (OSError, HTTPException, subprocess.TimeoutExpired):
                pass
        # A stale descriptor or a startup race must never target another tray.
        stop_process_tree(child)

    def lost_worker(self) -> bool:
        """A racing external launcher can win the workspace lock. Keep using it."""
        if self.child is None or self.child.poll() is None:
            return False
        self.child = None
        return running_core(self.workspace) is None

    def launch(self, switch: str = "") -> None:
        if switch not in ("", "-Trivioza", "-Launchpad"):
            raise ValueError("Choose a Lyv desktop action.")
        powershell = (str(Path(os.environ.get("SystemRoot", r"C:\Windows")) /
                          "System32/WindowsPowerShell/v1.0/powershell.exe") if os.name == "nt" else "pwsh")
        args = [powershell, "-NoProfile", "-ExecutionPolicy", "RemoteSigned",
                "-File", str(self.root / "Open Lyv!.ps1"), "-FromCore"]
        if switch:
            args.append(switch)
        env = dict(os.environ, MYMIO_YAP_ROOT=str(self.yap_root), MYMIO_LYV_ROOT=str(self.root),
                   LYV_DATA=str(self.workspace))
        self.logs.mkdir(parents=True, exist_ok=True)
        with (self.logs / "lyv-launch.log").open("ab", buffering=0) as output:
            subprocess.Popen(args, cwd=self.root, env=env, stdin=subprocess.DEVNULL,
                             stdout=output, stderr=subprocess.STDOUT, creationflags=CREATE_NO_WINDOW)

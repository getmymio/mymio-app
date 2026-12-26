"""Lyv desktop integration. Heart remains the sole owner of AI models."""
from __future__ import annotations

from contextlib import closing
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from setup_gui import CREATE_NO_WINDOW, stop_process_tree


def find_lyv(yap_root: Path) -> Path | None:
    explicit = os.environ.get("MYMIO_LYV_ROOT")
    roots = [Path(explicit)] if explicit else [yap_root.parent / name for name in ("lyv!", "lyv")]
    for root in roots:
        try:
            package = json.loads((root / "package.json").read_text(encoding="utf-8-sig"))
            if (isinstance(package, dict) and package.get("name") == "lyv-by-mymio"
                    and all((root / name).is_file() for name in ("Open Lyv!.ps1", "server.mjs", "mymio-core/agent.py"))):
                return root.resolve()
        except (OSError, ValueError):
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

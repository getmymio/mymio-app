"""Own the local server lifecycle from a system tray, without a console."""
from __future__ import annotations

from contextlib import closing
from http.client import HTTPSConnection, HTTPException
import ipaddress
import json
import os
import socket
import subprocess
import sys
import threading
import time
import tkinter as tk
import traceback
import webbrowser
from pathlib import Path
from urllib.error import URLError
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "bootstrap"))
from setup_gui import CREATE_NO_WINDOW, runtime_env, show_error, stop_process_tree, local_port_in_use  # noqa: E402

BASE = "http://127.0.0.1:8765"
NAMED_ORIGIN = "http://mymio.localhost:8765"
FRIENDLY_ORIGIN = "https://mymio.local"
HOME = BASE + "/live/voices/"
LOG = ROOT / ".runtime" / "logs" / "heart.log"


def read_health(response) -> dict | None:
    if response.status != 200:
        return None
    report = json.load(response)
    if (isinstance(report, dict) and report.get("status") == "ok"
            and isinstance(report.get("engine_available"), bool)
            and isinstance(report.get("training_available"), bool)
            and isinstance(report.get("version"), str)):
        return report
    return None


def health_report() -> dict | None:
    try:
        with urlopen(BASE + "/api/health", timeout=1) as response:
            return read_health(response)
    except (URLError, OSError, ValueError, HTTPException):
        return None


def healthy() -> bool:
    return health_report() is not None


def trusted_friendly_origin() -> bool:
    hostname = "mymio.local"
    try:
        addresses = socket.getaddrinfo(hostname, 443, type=socket.SOCK_STREAM)
        if not addresses or any(not ipaddress.ip_address(address[4][0]).is_loopback for address in addresses):
            return False
        with closing(HTTPSConnection(hostname, timeout=2)) as connection:
            connection.request("GET", "/api/health")
            with connection.getresponse() as response:
                report = read_health(response)
        return bool(report and report.get("desktop_browser_origin") == FRIENDLY_ORIGIN)
    except (OSError, ValueError, HTTPException):
        return False


def browser_origin() -> str:
    reported = (health_report() or {}).get("desktop_browser_origin")
    if reported == FRIENDLY_ORIGIN and trusted_friendly_origin():
        return FRIENDLY_ORIGIN
    if reported in (NAMED_ORIGIN, FRIENDLY_ORIGIN):
        return NAMED_ORIGIN
    return BASE


def heart_port_in_use() -> bool:
    """A busy/unhealthy service is still owned by somebody; never replace it."""
    try:
        return local_port_in_use(8765)
    except OSError:
        # A timeout is not proof that a busy listener has stopped.
        return True


class MymioTray:
    def __init__(self) -> None:
        self.home_path = "/studio/voices/" if os.getenv("MYMIO_LAUNCH_APP") == "studio" else "/live/voices/"
        self.server: subprocess.Popen[bytes] | None = None
        self.stopping = threading.Event()
        self.ready = threading.Event()
        self.icon = None
        self.fallback_window: tk.Tk | None = None
        self.log_file = None
        self.lock = socket.socket()
        self.startup_started = False
        self.stop_lock = threading.Lock()
        self.lifecycle_lock = threading.RLock()
        self.repair_requested = threading.Event()
        self.shutdown_failure: Exception | None = None

    def acquire(self) -> bool:
        # A separate loopback socket is an OS-released lock, so stale PID files
        # cannot prevent a subsequent launch after a crash.
        try:
            self.lock.bind(("127.0.0.1", 18765))
            self.lock.listen(1)
            return True
        except OSError:
            if healthy():
                self.open_page(self.home_path)
            else:
                show_error("Mymio is already starting, or its local control port is busy. Wait a moment and open Mymio again.")
            self.lock.close()
            return False

    def start_server(self) -> None:
        try:
            with self.lifecycle_lock:
                if self.stopping.is_set():
                    return
                if healthy():
                    self.ready.set()
                    self.open_voices()
                    return
                LOG.parent.mkdir(parents=True, exist_ok=True)
                self.log_file = LOG.open("ab", buffering=0)
                self.server = subprocess.Popen([sys.executable, "-m", "uvicorn", "mymio_heart.app:app", "--host", "127.0.0.1", "--port", "8765"], cwd=ROOT, env=runtime_env(), stdout=self.log_file, stderr=subprocess.STDOUT, creationflags=CREATE_NO_WINDOW, start_new_session=os.name != "nt")
            deadline = time.monotonic() + 60
            while not self.stopping.wait(0.3):
                if healthy():
                    self.ready.set()
                    if self.icon:
                        self.icon.title = "Mymio · Ready"
                    self.open_voices()
                    return
                if self.server.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError("The local Heart server could not start.\n\nOpen setup to repair the installation.\nDetails: " + str(LOG))
        except Exception as error:
            LOG.parent.mkdir(parents=True, exist_ok=True)
            with LOG.open("a", encoding="utf-8") as output:
                output.write(traceback.format_exc())
            show_error(str(error))
            self.stop()

    def open_page(self, path: str) -> None:
        webbrowser.open(browser_origin() + path)

    def open_voices(self, *args) -> None:
        if self.ready.is_set():
            self.open_page(self.home_path)

    def open_studio(self, *args) -> None:
        if self.ready.is_set():
            self.open_page("/studio/editor/")

    def open_live(self, *args) -> None:
        if self.ready.is_set():
            self.open_page("/live/streamer/")

    def open_extensions(self, *args) -> None:
        if self.ready.is_set():
            self.open_page("/live/settings/#extensions")

    def open_setup(self, *args) -> None:
        # Menu callbacks may run on a native event thread. Queue the handoff;
        # setup starts on run()'s main thread only after this tray is shut down.
        with self.lifecycle_lock:
            if self.stopping.is_set():
                return
            owned = self.server is not None and self.server.poll() is None
            if not owned and heart_port_in_use():
                show_error("This Heart was started outside this tray. Quit it using its own tray or launcher, then choose Setup / repair in Start Mymio.ps1. Mymio will not stop a process it does not own.")
                return
            self.repair_requested.set()
            self.ready.clear()
        self.stop()

    def finish_repair(self) -> None:
        if not self.repair_requested.is_set():
            return
        if threading.current_thread() is not threading.main_thread():
            raise RuntimeError("Repair must be handed off from the tray's main thread.")
        self.repair_requested.clear()
        if self.shutdown_failure is not None or (self.server is not None and self.server.poll() is None):
            show_error("Heart could not be stopped safely, so setup has not opened. Quit the remaining Mymio process, then choose Setup / repair in Start Mymio.ps1. Details are in the Heart log.")
            return
        if heart_port_in_use():
            show_error("Mymio's local port is still in use. Quit the Heart started by its other tray or launcher before opening Setup / repair. No running process has been replaced.")
            return
        try:
            python = Path(sys.executable)
            if os.name == "nt":
                python = python.with_name("pythonw.exe")
            LOG.parent.mkdir(parents=True, exist_ok=True)
            with (LOG.parent / "repair-launcher.log").open("ab", buffering=0) as output:
                subprocess.Popen([str(python), str(ROOT / "bootstrap" / "setup_gui.py")], cwd=ROOT, env=runtime_env(), stdout=output, stderr=subprocess.STDOUT, creationflags=CREATE_NO_WINDOW)
        except Exception as error:
            show_error(f"Setup could not open. Start Mymio.ps1 and choose Setup / repair.\n\n{error}")

    def open_logs(self, *args) -> None:
        folder = LOG.parent
        if os.name == "nt":
            os.startfile(str(folder))
        else:
            subprocess.Popen(["open" if sys.platform == "darwin" else "xdg-open", str(folder)])

    def stop(self, *args) -> None:
        if not self.stop_lock.acquire(blocking=False):
            return
        try:
            if self.stopping.is_set():
                return
            self.stopping.set()
            self.ready.clear()
            with self.lifecycle_lock:
                if self.server is not None:
                    stop_process_tree(self.server)
                    if self.server.poll() is None:
                        raise RuntimeError("The owned Heart process did not exit.")
            self.ready.clear()
        except Exception as error:
            self.shutdown_failure = error
            LOG.parent.mkdir(parents=True, exist_ok=True)
            with LOG.open("a", encoding="utf-8") as output:
                output.write(traceback.format_exc())
            if not self.repair_requested.is_set():
                show_error(f"Mymio could not finish stopping Heart.\n\n{error}\n\nDetails: {LOG}")
        finally:
            if self.icon:
                self.icon.stop()
            if self.log_file:
                self.log_file.close()
            self.lock.close()
            self.stop_lock.release()

    def run(self) -> None:
        if not self.acquire():
            return
        if not all((ROOT / "apps" / name / "out" / "voices" / "index.html").is_file() for name in ("studio", "live")):
            show_error("Mymio's web workspace has not been built. Open setup and choose Repair or change installation, then Install and open Mymio.")
            self.lock.close()
            return
        try:
            import pystray
            from PIL import Image, ImageDraw
            artwork = Image.new("RGBA", (64, 64), "#111714")
            brush = ImageDraw.Draw(artwork)
            for x, height in ((12, 19), (22, 32), (32, 44), (42, 27), (52, 17)):
                brush.rounded_rectangle((x - 3, (64 - height) / 2, x + 3, (64 + height) / 2), radius=3, fill="#ef957f")
            self.icon = pystray.Icon("mymio", artwork, "Mymio · Starting", pystray.Menu(
                pystray.MenuItem("Open My Voices", self.open_voices, default=True),
                pystray.MenuItem("Open Mymio Studio", self.open_studio),
                pystray.MenuItem("Open Mymio Live", self.open_live),
                pystray.MenuItem("Manage extensions", self.open_extensions),
                pystray.MenuItem("Setup / repair", self.open_setup),
                pystray.MenuItem("Open logs", self.open_logs),
                pystray.Menu.SEPARATOR,
                pystray.MenuItem("Quit Mymio", self.stop),
            ))
            self.startup_started = True
            threading.Thread(target=self.start_server, daemon=True).start()
            self.icon.run()
        except Exception as error:
            # Desktop environments without tray support still get a GUI-owned
            # process and an explicit Quit button, never an orphan server.
            self.icon = None
            if self.stopping.is_set():
                return
            self.fallback_window = tk.Tk()
            self.fallback_window.title("Mymio · Local engine")
            self.fallback_window.geometry("350x230")
            tk.Label(self.fallback_window, text="Mymio is running locally", font=("Arial", 16)).pack(pady=22)
            tk.Button(self.fallback_window, text="Open My Voices", command=self.open_voices).pack()
            tk.Button(self.fallback_window, text="Manage extensions", command=self.open_extensions).pack(pady=(8, 0))
            tk.Button(self.fallback_window, text="Quit Mymio", command=self.stop).pack(pady=12)
            self.fallback_window.protocol("WM_DELETE_WINDOW", self.stop)
            if not self.startup_started:
                self.startup_started = True
                threading.Thread(target=self.start_server, daemon=True).start()
            def poll_stop():
                if self.stopping.is_set():
                    self.fallback_window.destroy()
                else:
                    self.fallback_window.after(100, poll_stop)
            self.fallback_window.after(100, poll_stop)
            self.fallback_window.mainloop()
        finally:
            self.stop()
            self.finish_repair()


if __name__ == "__main__":
    try:
        MymioTray().run()
    except Exception as error:
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with LOG.open("a", encoding="utf-8") as output:
            output.write(traceback.format_exc())
        show_error(f"Mymio could not open.\n\n{error}\n\nDetails: {LOG}")
        sys.exit(1)

"""Own the local server lifecycle from a system tray, without a console."""
from __future__ import annotations

from contextlib import closing, ExitStack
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
from setup_gui import (  # noqa: E402
    CREATE_NO_WINDOW, live_available, local_port_in_use, runtime_env, show_error, stop_process_tree,
)
from desktop_core import LyvWorker, SharedCore, find_lyv  # noqa: E402
from desktop_home import start_home  # noqa: E402

BASE = "http://127.0.0.1:8765"
NAMED_ORIGIN = "http://mymio.localhost:8765"
FRIENDLY_ORIGIN = "https://mymio.local"
HOME = BASE + "/live/voices/"
LOG = ROOT / ".runtime" / "logs" / "heart.log"
CORE_NAME = "MyMio Core"


def log_failure() -> None:
    try:
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with LOG.open("a", encoding="utf-8") as output:
            traceback.print_exc(file=output)
    except OSError:
        pass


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
    def __init__(self, *, from_lyv: bool = False) -> None:
        self.from_lyv = from_lyv
        self.lyv_root = find_lyv(ROOT)
        self.worker = LyvWorker(self.lyv_root, ROOT, LOG.parent) if self.lyv_root else None
        self.shared = False
        self.home_server = None
        self.heart_failed = False
        self.quiz_failed = False
        self.home_path = "/studio/voices/" if os.getenv("MYMIO_LAUNCH_APP") == "studio" else "/live/voices/"
        self.start_path = {
            "alerts": "/live/streamer/",
            "studio": "/studio/editor/",
        }.get(os.getenv("MYMIO_OPEN_PANEL"), self.home_path)
        if os.getenv("MYMIO_OPEN_ADDONS") == "1":
            self.start_path = "/live/addons/"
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
            if self.from_lyv:
                self.lock.close()
                return False
            if healthy():
                self.open_page(self.start_path)
            else:
                show_error("Yap! is already starting, or its local control port is busy. Wait a moment and open Yap! again.")
            self.lock.close()
            return False

    def update_title(self) -> None:
        if not self.icon:
            return
        offline = []
        if self.heart_failed:
            offline.append("Yap!")
        if self.quiz_failed:
            offline.append("Trivioza")
        status = " / ".join(offline) + " unavailable" if offline else ("Ready" if self.ready.is_set() else "Starting")
        self.icon.title = f"{CORE_NAME} · {status}"

    def ensure_quiz(self) -> None:
        if not self.worker:
            return
        try:
            self.worker.start()
            self.quiz_failed = False
        except Exception:
            self.quiz_failed = True
            log_failure()

    def start_services(self) -> None:
        # Neither the desktop links nor quizzes depend on model startup.
        with self.lifecycle_lock:
            if self.stopping.is_set():
                return
            self.ensure_quiz()
            try:
                self.home_server = start_home(find_lyv if self.shared else self.lyv_root)
            except Exception:
                log_failure()
        self.start_server()

    def check_children(self) -> None:
        with self.lifecycle_lock:
            if self.stopping.is_set():
                return
            if self.server is not None and self.server.poll() is not None:
                self.server = None
                if not healthy():
                    self.ready.clear()
                    self.heart_failed = True
                    self.update_title()
            if self.worker and self.worker.lost_worker():
                self.quiz_failed = True
                self.update_title()

    def supervise(self) -> None:
        self.start_services()
        while not self.stopping.wait(3):
            self.check_children()
            if self.shared and self.heart_failed:
                return  # Release the worker lock so Open Yap! can retry.

    def heart_ready(self) -> None:
        with self.lifecycle_lock:
            if self.stopping.is_set():
                return
            self.ready.set()
            self.heart_failed = False
            self.update_title()
        if not self.from_lyv and self.ready.is_set():
            self.open_page(self.start_path)

    def start_server(self) -> None:
        try:
            with self.lifecycle_lock:
                if self.stopping.is_set():
                    return
                if healthy():
                    self.heart_ready()
                    return
                if heart_port_in_use():
                    raise RuntimeError("Port 8765 is busy. Check the existing Heart service before opening Yap! again.")
                LOG.parent.mkdir(parents=True, exist_ok=True)
                self.log_file = LOG.open("ab", buffering=0)
                env = runtime_env()
                env["MYMIO_DESKTOP_HOME"] = self.home_server.home_url if self.home_server else ""
                self.server = subprocess.Popen([sys.executable, "-m", "uvicorn", "mymio_heart.app:app", "--host", "127.0.0.1", "--port", "8765"], cwd=ROOT, env=env, stdout=self.log_file, stderr=subprocess.STDOUT, creationflags=CREATE_NO_WINDOW, start_new_session=os.name != "nt")
            deadline = time.monotonic() + 60
            while not self.stopping.wait(0.3):
                if healthy():
                    self.heart_ready()
                    return
                if self.server.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError("The local Heart server could not start.\n\nOpen setup to repair the installation.\nDetails: " + str(LOG))
        except Exception as error:
            log_failure()
            if self.stopping.is_set():
                return
            self.heart_failed = True
            self.update_title()
            if not self.from_lyv:
                show_error(str(error))

    def open_home(self, *args) -> None:
        if self.home_server is not None:
            webbrowser.open(self.home_server.home_url)
        else:
            show_error("MyMio Home is unavailable. Check the local home port or open an app from the tray.")

    def setup_local_alias(self, *args) -> None:
        if os.name != "nt" or self.stopping.is_set():
            return
        powershell = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32/WindowsPowerShell/v1.0/powershell.exe"
        try:
            subprocess.Popen([str(powershell), "-NoProfile", "-ExecutionPolicy", "RemoteSigned",
                              "-File", str(ROOT / "bootstrap" / "desktop_alias.ps1")],
                             cwd=ROOT, creationflags=CREATE_NO_WINDOW)
        except OSError as error:
            show_error(f"Could not open desktop name setup.\n\n{error}")

    def launch_lyv(self, switch: str = "") -> None:
        with self.lifecycle_lock:
            if self.stopping.is_set():
                return
            if not self.worker:
                show_error("Install Lyv! beside Yap! or set MYMIO_LYV_ROOT and restart MyMio Core.")
                return
            self.ensure_quiz()
            self.update_title()
            try:
                self.worker.launch(switch)
            except OSError as error:
                show_error(f"Lyv! could not open. Check the Lyv! installation and PowerShell.\n\n{error}")

    def open_lyv(self, *args) -> None:
        self.launch_lyv()

    def open_quiz(self, *args) -> None:
        self.launch_lyv("-Trivioza")

    def open_launchpad(self, *args) -> None:
        self.launch_lyv("-Launchpad")

    def open_page(self, path: str) -> None:
        webbrowser.open(browser_origin() + path)

    def open_voices(self, *args) -> None:
        if self.ready.is_set():
            self.open_page(self.home_path)
        elif self.heart_failed:
            show_error("Yap! is unavailable. Check the Heart log or choose Setup / repair.")

    def open_studio(self, *args) -> None:
        if self.ready.is_set():
            self.open_page("/studio/editor/")

    def open_live(self, *args) -> None:
        if self.ready.is_set():
            self.open_page("/live/streamer/")

    def open_extensions(self, *args) -> None:
        if self.ready.is_set():
            self.open_page("/live/addons/")

    def open_setup(self, *args) -> None:
        # Menu callbacks may run on a native event thread. Queue the handoff;
        # setup starts on run()'s main thread only after this tray is shut down.
        with self.lifecycle_lock:
            if self.stopping.is_set():
                return
            owned = self.server is not None and self.server.poll() is None
            if not owned and heart_port_in_use():
                show_error("This engine was started outside this tray. Quit it using its own tray or launcher, then choose Setup / repair in the Yap! launcher.")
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
            show_error("Heart could not be stopped safely, so setup has not opened. Quit the remaining Yap! process, then choose Setup / repair in the launcher. Details are in the Heart log.")
            return
        if heart_port_in_use():
            show_error("The Yap! local port is still in use. Quit the engine started by its other tray or launcher before opening Setup / repair.")
            return
        try:
            python = Path(sys.executable)
            if os.name == "nt":
                python = python.with_name("pythonw.exe")
            LOG.parent.mkdir(parents=True, exist_ok=True)
            with (LOG.parent / "repair-launcher.log").open("ab", buffering=0) as output:
                subprocess.Popen([str(python), str(ROOT / "bootstrap" / "setup_gui.py")], cwd=ROOT, env=runtime_env(), stdout=output, stderr=subprocess.STDOUT, creationflags=CREATE_NO_WINDOW)
        except Exception as error:
            show_error(f"Setup could not open. Open the Yap! launcher and choose Setup / repair.\n\n{error}")

    def open_logs(self, *args) -> None:
        folder = LOG.parent
        if os.name == "nt":
            os.startfile(str(folder))
        else:
            subprocess.Popen(["open" if sys.platform == "darwin" else "xdg-open", str(folder)])

    def stop(self, *args) -> None:
        if self.stopping.is_set() or not self.stop_lock.acquire(blocking=False):
            return
        try:
            self.stopping.set()
            self.ready.clear()
            # Run every cleanup even if one service fails to stop.
            with self.lifecycle_lock, ExitStack() as cleanup:
                if self.home_server is not None:
                    cleanup.callback(self.home_server.server_close)
                    cleanup.callback(self.home_server.shutdown)
                    self.home_server = None
                if self.worker:
                    cleanup.callback(self.worker.stop)
                if self.server is not None:
                    stop_process_tree(self.server)
                    if self.server.poll() is None:
                        raise RuntimeError("The owned Heart process did not exit.")
            self.ready.clear()
        except Exception as error:
            self.shutdown_failure = error
            log_failure()
            if not self.repair_requested.is_set():
                show_error(f"MyMio Core could not finish stopping a service.\n\n{error}\n\nDetails: {LOG}")
        finally:
            if self.icon:
                self.icon.stop()
            if self.log_file:
                self.log_file.close()
            self.lock.close()
            self.stop_lock.release()

    def run_shared(self, core: SharedCore) -> None:
        # Lyv! owns its quiz worker. On Windows Core supplies the only icon.
        self.shared = True
        self.worker = None
        supervisor = threading.Thread(target=self.supervise, daemon=True)
        try:
            supervisor.start()
            while not self.stopping.is_set() and supervisor.is_alive():
                action = core.wait()
                if action == "Quit":
                    break
                if action == "Repair":
                    self.open_setup()
                elif action == "Alias":
                    self.setup_local_alias()
        finally:
            self.stop()
            core.close()
            self.finish_repair()

    def run(self) -> None:
        if not self.acquire():
            return
        if not self.worker and not live_available(ROOT):
            show_error("Yap! is missing its Live workspace. Run setup again and choose Repair and open Yap!.")
            self.lock.close()
            return
        core = SharedCore()
        if core.attach(ROOT):
            self.run_shared(core)
            return
        try:
            import pystray
            from PIL import Image, ImageDraw
            artwork = Image.new("RGBA", (64, 64), "#111714")
            brush = ImageDraw.Draw(artwork)
            for x, height in ((12, 19), (22, 32), (32, 44), (42, 27), (52, 17)):
                brush.rounded_rectangle((x - 3, (64 - height) / 2, x + 3, (64 + height) / 2), radius=3, fill="#ef957f")
            self.icon = pystray.Icon("mymio", artwork, f"{CORE_NAME} · Starting", pystray.Menu(
                pystray.MenuItem("Open MyMio Home", self.open_home, default=True),
                pystray.MenuItem("Set up mymio.local on this PC", self.setup_local_alias, visible=os.name == "nt"),
                pystray.MenuItem("Open Lyv!", self.open_lyv, enabled=bool(self.worker)),
                pystray.MenuItem("Trivioza", self.open_quiz, enabled=bool(self.worker)),
                pystray.MenuItem("Launchpad", self.open_launchpad, enabled=bool(self.worker)),
                pystray.Menu.SEPARATOR,
                pystray.MenuItem("Open My Voices", self.open_voices),
                pystray.MenuItem("Open Studio", self.open_studio),
                pystray.MenuItem("Open Live alerts", self.open_live),
                pystray.MenuItem("Manage extensions", self.open_extensions),
                pystray.MenuItem("Setup / repair", self.open_setup),
                pystray.MenuItem("Open logs", self.open_logs),
                pystray.Menu.SEPARATOR,
                pystray.MenuItem("Quit MyMio Core", self.stop),
            ))
            self.startup_started = True
            threading.Thread(target=self.supervise, daemon=True).start()
            self.icon.run()
        except Exception as error:
            # Desktop environments without tray support still get a GUI-owned
            # process and an explicit Quit button, never an orphan server.
            self.icon = None
            if self.stopping.is_set():
                return
            self.fallback_window = tk.Tk()
            self.fallback_window.title(CORE_NAME)
            tk.Label(self.fallback_window, text="MyMio Core", font=("Arial", 16)).pack(padx=48, pady=18)
            tk.Button(self.fallback_window, text="Open MyMio Home", command=self.open_home).pack()
            if os.name == "nt":
                tk.Button(self.fallback_window, text="Set up mymio.local on this PC", command=self.setup_local_alias).pack()
            if self.worker:
                tk.Button(self.fallback_window, text="Open Lyv!", command=self.open_lyv).pack()
                tk.Button(self.fallback_window, text="Trivioza", command=self.open_quiz).pack()
                tk.Button(self.fallback_window, text="Launchpad", command=self.open_launchpad).pack()
            tk.Button(self.fallback_window, text="Open My Voices", command=self.open_voices).pack()
            tk.Button(self.fallback_window, text="Open Studio", command=self.open_studio).pack()
            tk.Button(self.fallback_window, text="Open Live alerts", command=self.open_live).pack()
            tk.Button(self.fallback_window, text="Manage extensions", command=self.open_extensions).pack(pady=(8, 0))
            tk.Button(self.fallback_window, text="Setup / repair", command=self.open_setup).pack()
            tk.Button(self.fallback_window, text="Open logs", command=self.open_logs).pack()
            tk.Button(self.fallback_window, text="Quit MyMio Core", command=self.stop).pack(pady=12)
            self.fallback_window.protocol("WM_DELETE_WINDOW", self.stop)
            if not self.startup_started:
                self.startup_started = True
                threading.Thread(target=self.supervise, daemon=True).start()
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
        MymioTray(from_lyv="--from-lyv" in sys.argv[1:]).run()
    except Exception as error:
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with LOG.open("a", encoding="utf-8") as output:
            output.write(traceback.format_exc())
        if "--from-lyv" not in sys.argv[1:]:
            show_error(f"MyMio Core could not open.\n\n{error}\n\nDetails: {LOG}")
        sys.exit(1)

"""Yap!'s graphical first-run installer. Never installs into the system Python."""
from __future__ import annotations

import hashlib
import json
import os
import platform
import queue
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tarfile
import threading
import time
import tkinter as tk
from pathlib import Path
from tkinter import messagebox, ttk
from urllib.request import Request, urlopen
import zipfile

ROOT = Path(__file__).resolve().parent.parent
RUNTIME = ROOT / ".runtime"
VENV = ROOT / ".venv"
PRODUCT_NAME = "Yap! by Mymio"
PYTHON = VENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
NODE_VERSION = "22.22.0"
NODE_HASHES = {
    "win-x64.zip": "c97fa376d2becdc8863fcd3ca2dd9a83a9f3468ee7ccf7a6d076ec66a645c77a",
    "win-arm64.zip": "5b44fd410df7b4cd0a1891a05a7b606f8fb7d8786a94997b996a372e82478d7a",
    "darwin-arm64.tar.gz": "5ed4db0fcf1eaf84d91ad12462631d73bf4576c1377e192d222e48026a902640",
    "darwin-x64.tar.gz": "5ea50c9d6dea3dfa3abb66b2656f7a4e1c8cef23432b558d45fb538c7b5dedce",
    "linux-x64.tar.gz": "c33c39ed9c80deddde77c960d00119918b9e352426fd604ba41638d6526a4744",
    "linux-arm64.tar.gz": "25ba95dfb96871fa2ef977f11f95ea90818c8fa15c0f2110771db08d4ba423be",
}
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
SPEECH_ENGINE = "omnivoice"
BASE_CHECKPOINT_ID = "omnivoice"
INSTALLATION_VERSION = 2
OPTIONAL_TORCH_DEVICES = {"xpu": "Intel XPU", "rocm": "AMD ROCm"}
TORCH_DEVICE_NAMES = {"cpu": "CPU", "cuda": "NVIDIA CUDA", "apple": "Apple Metal", **OPTIONAL_TORCH_DEVICES}


def processing_preference(metadata: Path | None = None) -> str | None:
    """Read the same explicit runtime choice as General Settings, before imports."""
    try:
        value = json.loads((metadata or ROOT / "data" / "metadata.json").read_text(encoding="utf-8"))
        settings = value.get("processing_settings") if isinstance(value, dict) else None
        requested = settings.get("requested_device") if isinstance(settings, dict) else None
        if requested not in {"auto", "cpu", "cuda", "rocm", "xpu", "mps"}:
            return None
        version = settings.get("policy_version")
        # Mirror Heart's migration of the previous forced-CPU default. A CPU
        # choice made under the corrected policy remains an explicit choice.
        if requested == "cpu" and not (isinstance(version, (int, float)) and version >= 2):
            return "auto"
        return requested
    except (OSError, ValueError, TypeError):
        return None


def live_available(root: Path) -> bool:
    """Studio comes from Add-ons. A core installation only needs Live."""
    return (root / "apps/live/out/voices/index.html").is_file()


def installation_ready(root: Path, python: Path) -> bool:
    if not python.is_file() or not live_available(root):
        return False
    try:
        installed = json.loads((root / ".runtime/installed.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return isinstance(installed, dict) and (
        installed.get("engine") is False or
        (installed.get("engine") is True and installed.get("engine_id") == SPEECH_ENGINE)
    )


def npm_cli_for(node: Path) -> Path:
    return node.parent / ("node_modules/npm/bin/npm-cli.js" if os.name == "nt" else "../lib/node_modules/npm/bin/npm-cli.js")


def runtime_env() -> dict[str, str]:
    env = os.environ.copy()
    # A desktop shortcut can inherit another Python project from the calling
    # terminal. Keep its modules and pip install destinations out of this copy.
    for key in ("PYTHONHOME", "PYTHONPATH", "PIP_TARGET", "PIP_PREFIX", "PIP_USER"):
        env.pop(key, None)
    env["HF_HOME"] = str(ROOT / "data" / "huggingface")
    env["MYMIO_DATA_DIR"] = str(ROOT / "data")
    env["PYTHONUNBUFFERED"] = "1"
    # Hidden Windows children write to pipes/logs, where Python otherwise uses
    # the system code page. Speech logs can contain non-ASCII reference text.
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8:backslashreplace"
    env["PATH"] = str(RUNTIME / "bin") + os.pathsep + env.get("PATH", "")
    # General Settings controls the runtime. Auto chooses a usable GPU, then
    # falls back to CPU; an inherited variable cannot override a saved choice.
    env["MYMIO_DEVICE"] = processing_preference() or "auto"
    return env


def show_error(message: str, parent: tk.Misc | None = None) -> None:
    """Visible failure reporting also works before Tk initializes or on a worker."""
    if parent is not None:
        messagebox.showerror(PRODUCT_NAME, message, parent=parent)
    elif os.name == "nt":
        import ctypes
        ctypes.windll.user32.MessageBoxW(None, message, PRODUCT_NAME, 0x10)
    elif sys.platform == "darwin":
        # Cocoa windows must be created on the main thread. Let the OS own this
        # dialog rather than creating a Tk root inside the tray startup worker.
        subprocess.run(["osascript", "-e", 'on run argv\ndisplay alert (item 1 of argv) message (item 2 of argv) as critical\nend run', PRODUCT_NAME, message], check=False)
    elif shutil.which("zenity"):
        subprocess.run(["zenity", "--error", "--title=" + PRODUCT_NAME, "--text=" + message], check=False)
    else:
        window = tk.Tk()
        window.withdraw()
        messagebox.showerror(PRODUCT_NAME, message, parent=window)
        window.destroy()


def stop_process_tree(process: subprocess.Popen) -> None:
    """Stop only the child process/group created by this installer."""
    if process.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(["taskkill.exe", "/PID", str(process.pid), "/T", "/F"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=CREATE_NO_WINDOW, timeout=10, check=False)
    else:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        if os.name == "nt":
            process.kill()
        else:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        process.wait(timeout=3)


def torch_packages(device: str) -> list[str]:
    """Keep the Torch and Torchaudio wheels on the same pinned runtime."""
    index = {"cuda": "cu128", "rocm": "rocm6.4", "xpu": "xpu"}.get(device, "cpu")
    local = "" if platform.system() == "Darwin" else "+" + index
    packages = [f"torch==2.8.0{local}", f"torchaudio==2.8.0{local}"]
    if platform.system() != "Darwin":
        packages += ["--index-url", "https://download.pytorch.org/whl/" + index]
    return packages


def check_disk_space(root: Path, device: str | None) -> None:
    # Includes a staging margin for wheels, model weights, and the web build.
    # User datasets/training output may require additional space later.
    accelerated = device in {"cuda", "rocm", "xpu"}
    required_gb = 14 if accelerated else 8 if device else 2
    free_gb = shutil.disk_usage(root).free / (1024 ** 3)
    if free_gb < required_gb:
        choice = "Select CPU or turn off the speech-engine option to install just the workspace." if accelerated else "Turn off the speech-engine option to install just the workspace." if device else "Free some space and try again."
        raise RuntimeError(f"Yap! needs about {required_gb} GB free for this installation; this drive has {free_gb:.1f} GB. {choice}")


def local_port_in_use(port: int) -> bool:
    if os.name == "nt":
        # Closed loopback connects may be silently dropped by Windows filtering.
        # Query the native listener table instead, without probing any service.
        # Layouts: Microsoft MIB_TCPROW_OWNER_PID / MIB_TCP6ROW_OWNER_PID.
        import ctypes
        from ctypes import wintypes
        query = ctypes.WinDLL("iphlpapi").GetExtendedTcpTable
        query.argtypes = [ctypes.c_void_p, ctypes.POINTER(wintypes.DWORD), wintypes.BOOL, wintypes.ULONG, ctypes.c_int, wintypes.ULONG]
        query.restype = wintypes.DWORD
        for family, row_size, port_offset, state_offset in ((2, 24, 8, 0), (23, 56, 20, 48)):
            for _ in range(3):
                size = wintypes.DWORD()
                result = query(None, ctypes.byref(size), False, family, 3, 0)
                if result == 50 and family == 23:  # IPv6 is unavailable.
                    break
                if result not in (0, 122) or not 4 <= size.value <= 16 * 1024 * 1024:
                    raise OSError(f"Cannot inspect local TCP listeners (Windows error {result}).")
                buffer = ctypes.create_string_buffer(size.value)
                result = query(buffer, ctypes.byref(size), False, family, 3, 0)
                if result == 122:  # The table grew between the two reads.
                    continue
                if result:
                    raise OSError(f"Cannot inspect local TCP listeners (Windows error {result}).")
                data = buffer.raw
                count = struct.unpack_from("<I", data)[0]
                if 4 + count * row_size > len(data):
                    raise OSError("The Windows TCP listener table is incomplete.")
                for index in range(count):
                    offset = 4 + index * row_size
                    if struct.unpack_from("<I", data, offset + state_offset)[0] == 2 and struct.unpack_from(">H", data, offset + port_offset)[0] == port:
                        return True
                break
            else:
                raise OSError("The local TCP listener table changed too quickly. Retry setup.")
        return False
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.5):
            return True
    except ConnectionRefusedError:
        return False


def acquire_install_guard(control_port: int = 18765, api_port: int = 8765) -> socket.socket:
    """Share the tray's lifetime lock so installation cannot race its startup."""
    guard = socket.socket()
    try:
        guard.bind(("127.0.0.1", control_port))
        guard.listen(1)
    except OSError as error:
        guard.close()
        raise RuntimeError("MyMio Core is running, starting, or another installation is active. Select Quit MyMio Core in the tray menu and wait for it to stop before installing or repairing.") from error
    try:
        try:
            occupied = local_port_in_use(api_port)
        except OSError as error:
            raise RuntimeError("Yap! could not verify that Heart has stopped. Close the other Yap! windows and retry setup before changing the installation.") from error
        if not occupied:
            return guard
        raise RuntimeError("Heart or another local app is still using the Yap! port. Setup can only stop processes it owns. Quit the running app, then retry setup.")
    except BaseException:
        guard.close()
        raise


class Cancelled(Exception):
    pass


def installation_preferences(engine_supported: bool, marker: Path | None = None, metadata: Path | None = None) -> tuple[bool, str]:
    """Keep installed components; resolve engine packages from current policy."""
    engine, selected = engine_supported, "auto"
    previous_device = None
    try:
        value = json.loads((marker or RUNTIME / "installed.json").read_text(encoding="utf-8"))
        if isinstance(value, dict) and isinstance(value.get("engine"), bool):
            engine = value["engine"] and engine_supported
            if engine:
                previous_device = value.get("device")
    except (OSError, ValueError, TypeError):
        pass
    preference = processing_preference(metadata)
    choices = speech_package_choices(platform.system())
    if preference in (None, "auto") and previous_device in ("rocm", "xpu") and previous_device in choices:
        selected = previous_device
    elif preference in choices:
        selected = preference
    elif preference == "mps":
        selected = "apple"
    return engine, selected


def speech_package_choices(system: str) -> tuple[str, ...]:
    if system == "Darwin":
        return "auto", "cpu", "apple"
    if system == "Windows":
        return "auto", "cpu", "cuda", "xpu"
    if system == "Linux":
        return "auto", "cpu", "cuda", "rocm", "xpu"
    return "auto", "cpu"


def engine_upgrade_required(marker: Path | None = None) -> bool:
    """An old speech install needs repair; workspace-only installs stay usable."""
    try:
        value = json.loads((marker or RUNTIME / "installed.json").read_text(encoding="utf-8"))
        return isinstance(value, dict) and value.get("engine") is True and value.get("engine_id") != SPEECH_ENGINE
    except (OSError, ValueError, TypeError):
        return False


def engine_runtime_probe(device: str, automatic: bool, *, exact_pins: bool = False) -> str:
    """Check imports and verify the explicitly selected optional accelerator."""
    probe = "import torch; from omnivoice import OmniVoice, VoiceClonePrompt; "
    if exact_pins:
        packages = [tuple(package.split("==", 1)) for package in torch_packages(device)[:2]]
        probe += f"from importlib.metadata import version; assert all(version(name) == expected for name, expected in {packages!r}), 'Installed speech packages do not match the selected runtime'; "
    if device == "cuda" and not automatic:
        probe += "assert not getattr(getattr(torch, 'version', None), 'hip', None) and torch.cuda.is_available(), 'NVIDIA acceleration unavailable; choose Auto or CPU in setup'; "
    elif device == "rocm":
        probe += "assert getattr(getattr(torch, 'version', None), 'hip', None) and torch.cuda.is_available(), 'AMD ROCm cannot reach a supported GPU. Choose CPU packages or check your AMD driver and ROCm hardware support.'; "
    elif device == "xpu":
        probe += "assert hasattr(torch, 'xpu') and torch.xpu.is_available(), 'Intel XPU cannot reach a supported GPU. Select CPU packages or check your Intel graphics driver.'; "
    if device in OPTIONAL_TORCH_DEVICES:
        native_device = "cuda" if device == "rocm" else device
        probe += f"assert (torch.ones(1, device={native_device!r}, dtype=torch.float16) + 1).cpu().item() == 2, 'The accelerator failed its FP16 device check'; "
    probe += "print('OmniVoice dependencies ready.')"
    return probe


def write_installation_marker(engine: bool, device: str, *, pending: bool = False) -> None:
    marker = RUNTIME / "installed.json"
    partial = marker.with_suffix(".json.tmp")
    partial.write_text(json.dumps({"version": INSTALLATION_VERSION, "engine": engine,
        "engine_id": SPEECH_ENGINE if engine and not pending else None, "device": device,
        "installed_at": time.time()}, indent=2), encoding="utf-8")
    partial.replace(marker)


class Installer:
    def __init__(self, window: tk.Tk):
        self.window = window
        self.events: queue.Queue[tuple[str, str]] = queue.Queue()
        self.cancelled = threading.Event()
        self.process: subprocess.Popen[str] | None = None
        self.running = False
        self.closed = False
        self.install_guard: socket.socket | None = None
        self.log_path = RUNTIME / "logs" / "setup.log"
        self.log_path.parent.mkdir(parents=True, exist_ok=True)
        self.window.title(f"{PRODUCT_NAME} · Setup")
        self.window.geometry("680x660")
        self.window.minsize(580, 570)
        self.window.configure(bg="#101314")
        self.window.protocol("WM_DELETE_WINDOW", self.close)
        style = ttk.Style()
        style.theme_use("clam")
        style.configure("TFrame", background="#101314")
        style.configure("TLabel", background="#101314", foreground="#e9f0ec", font=("Segoe UI", 11))
        style.configure("TCheckbutton", background="#101314", foreground="#e9f0ec", font=("Segoe UI", 11))
        style.map("TCheckbutton", background=[("active", "#101314")])
        style.configure("TButton", font=("Segoe UI", 11), padding=(14, 10))
        outer = ttk.Frame(window, padding=24)
        outer.pack(fill="both", expand=True)
        # Reserve the actions before the expanding log; pack otherwise drops
        # later siblings when the user chooses the minimum window size.
        footer = ttk.Frame(outer)
        footer.pack(side="bottom", fill="x")
        ttk.Label(outer, text="Yap!", font=("Segoe UI", 30, "bold"), foreground="#ef957f").pack(anchor="w")
        ttk.Label(outer, text="Your voice. Your workspace.", font=("Segoe UI", 18)).pack(anchor="w", pady=(4, 10))
        ttk.Label(outer, text="Set up Live and your local voice library.\nYou can install Studio later from Add-ons.", wraplength=580).pack(anchor="w")
        self.engine_supported = not (platform.system() == "Darwin" and platform.machine().lower() not in {"arm64", "aarch64"})
        saved_engine, saved_device = installation_preferences(self.engine_supported)
        self.engine = tk.BooleanVar(value=saved_engine)
        self.gpu = tk.StringVar(value=saved_device)
        self.engine_check = ttk.Checkbutton(outer, text="Install OmniVoice and its multilingual voice model", variable=self.engine)
        self.engine_check.pack(anchor="w", pady=(12, 6))
        if not self.engine_supported:
            self.engine_check.configure(state="disabled")
        engine_note = "Downloads several GB once; speech runs locally on CPU or a supported GPU.\nYour existing recordings and voice profiles are kept." if self.engine_supported else "This pinned PyTorch stack supports Apple Silicon, not Intel Macs.\nYou can install the web workspace and local Heart without speech."
        if platform.system() == 'Windows' and platform.machine().lower() in {'amd64', 'x86_64'}:
            engine_note += '\nYou can also set up Fish Audio Drama 3 from Voice models after Yap! opens.'
        ttk.Label(outer, text=engine_note, wraplength=530, font=("Segoe UI", 9), foreground="#9ca9a1").pack(anchor="w")
        self.advanced_button = ttk.Button(outer, text="Advanced installation (package repair)", command=self.toggle_advanced)
        self.advanced_button.pack(fill="x", pady=(8, 6))
        self.advanced_frame = ttk.Frame(outer)
        device_row = ttk.Frame(self.advanced_frame)
        device_row.pack(fill="x", pady=(16, 6))
        ttk.Label(device_row, text="Speech engine packages").pack(side="left")
        package_choices = speech_package_choices(platform.system())
        self.device = ttk.Combobox(device_row, values=package_choices, textvariable=self.gpu, state="readonly", width=14)
        self.device.pack(side="right")
        ttk.Label(self.advanced_frame, text="Auto installs compatible NVIDIA or Apple acceleration when available. CPU works on AMD and Intel PCs. Select XPU for a supported Intel GPU or ROCm for a supported AMD GPU on Linux. On Windows, check Vulkan in Yap! for compatible AMD graphics. Each GPU option needs its matching driver.", wraplength=550, font=("Segoe UI", 9), foreground="#9ca9a1").pack(anchor="w", pady=(0, 12))
        self.status = tk.StringVar(value="Ready to prepare your workspace.")
        self.status_label = ttk.Label(outer, textvariable=self.status, wraplength=580)
        self.status_label.pack(anchor="w", pady=(0, 10))
        outer.bind("<Configure>", lambda event: self.status_label.configure(wraplength=max(240, event.width - 48)))
        self.progress = ttk.Progressbar(outer, mode="indeterminate")
        self.progress.pack(fill="x")
        self.details = tk.Text(outer, height=2, bg="#191e1b", fg="#a9baae", relief="flat", font=("Consolas", 8), state="disabled")
        self.details.pack(fill="both", expand=True, pady=(6, 8))
        self.action = ttk.Button(footer, text="Install and open Yap!", command=self.start)
        self.action.pack(fill="x")
        ttk.Label(footer, text="Setup details are saved in .runtime/logs/setup.log", font=("Segoe UI", 8), foreground="#9ca9a1").pack(pady=(8, 0))
        self.window.after(100, self.poll)
        if engine_upgrade_required():
            self.status.set("Update the speech engine to OmniVoice. Your recordings, profiles and workspace are kept.")
            self.action.configure(text="Update to OmniVoice and open Yap!")
        elif installation_ready(ROOT, PYTHON):
            self.action.configure(text="Open Yap!", command=self.launch)
            self.status.set("Your saved installation choice is kept. Hardware processing is managed in Yap! Settings.")
            ttk.Button(footer, text="Repair or change installation", command=lambda: self.action.configure(text="Apply choices and open Yap!", command=self.start)).pack(fill="x", pady=(6, 0))
        elif (RUNTIME / "installed.json").exists():
            self.action.configure(text="Repair and open Yap!")
            self.status.set("Some setup files are missing or incomplete. Repair keeps your voice library.")

    def toggle_advanced(self) -> None:
        if self.advanced_frame.winfo_manager():
            self.advanced_frame.pack_forget()
            self.advanced_button.configure(text="Advanced installation (package repair)")
            self.window.minsize(580, 570)
            # Undo only our expansion. Keep a deliberate resize or move made
            # while Advanced was open, including the user's current position.
            if (self.window.winfo_width(), self.window.winfo_height()) == self._expanded_size:
                self.window.geometry(f"{self._collapsed_size[0]}x{self._collapsed_size[1]}")
        else:
            self.window.update_idletasks()
            self._collapsed_size = (self.window.winfo_width(), self.window.winfo_height())
            self.advanced_frame.pack(fill="x", before=self.status_label)
            self.advanced_button.configure(text="Hide advanced installation")
            self.window.update_idletasks()
            extra_height = self.advanced_frame.winfo_reqheight()
            self._expanded_size = (self._collapsed_size[0], self._collapsed_size[1] + extra_height)
            self.window.minsize(580, 570 + extra_height)
            self.window.geometry(f"{self._expanded_size[0]}x{self._expanded_size[1]}")

    def poll(self) -> None:
        try:
            while True:
                kind, value = self.events.get_nowait()
                if kind == "status":
                    self.status.set(value)
                elif kind == "log":
                    self.details.configure(state="normal")
                    self.details.insert("end", value + "\n")
                    self.details.see("end")
                    self.details.configure(state="disabled")
                elif kind == "done":
                    self.running = False
                    self.progress.stop()
                    self.status.set("Your workspace is ready.")
                    self.action.configure(text="Open Yap!", state="normal", command=self.launch)
                    if value:
                        messagebox.showinfo("Yap! speech setup", value, parent=self.window)
                    if self.launch():
                        return
                elif kind == "error":
                    self.running = False
                    self.progress.stop()
                    self.status.set("Setup paused. Your files are preserved; you can retry.")
                    self.action.configure(state="normal", text="Retry setup")
                    self.engine_check.configure(state="normal" if self.engine_supported else "disabled")
                    self.device.configure(state="readonly")
                    self.advanced_button.configure(state="normal")
                    messagebox.showerror("Yap! setup", value + "\n\nDetails: " + str(self.log_path))
        except queue.Empty:
            pass
        if not self.closed:
            self.window.after(100, self.poll)

    def log(self, message: str) -> None:
        with self.log_path.open("a", encoding="utf-8") as file:
            file.write(message + "\n")
        self.events.put(("log", message))

    def stage(self, message: str) -> None:
        self.check_cancel()
        self.events.put(("status", message))
        self.log(message)

    def check_cancel(self) -> None:
        if self.cancelled.is_set():
            raise Cancelled("Setup was cancelled.")

    def run(self, command: list[str | Path], env: dict[str, str] | None = None) -> str:
        self.check_cancel()
        collected: list[str] = []
        self.process = subprocess.Popen([str(part) for part in command], cwd=ROOT, env=env or runtime_env(), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace", creationflags=CREATE_NO_WINDOW, start_new_session=os.name != "nt")
        if self.cancelled.is_set():
            stop_process_tree(self.process)
        assert self.process.stdout is not None
        for line in self.process.stdout:
            if self.cancelled.is_set():
                stop_process_tree(self.process)
            self.log(line.rstrip())
            collected.append(line)
        code = self.process.wait()
        self.process = None
        self.check_cancel()
        if code:
            raise RuntimeError(f"A setup step failed (code {code}). Check the setup details, then retry.\n" + "".join(collected[-5:]))
        return "".join(collected)

    def download(self, url: str, destination: Path, sha256: str) -> None:
        if destination.exists() and hashlib.sha256(destination.read_bytes()).hexdigest() == sha256:
            return
        partial = destination.with_suffix(destination.suffix + ".part")
        destination.parent.mkdir(parents=True, exist_ok=True)
        for attempt in range(3):
            self.check_cancel()
            try:
                digest = hashlib.sha256()
                request = Request(url, headers={"User-Agent": "Mymio-Setup/0.1"})
                with urlopen(request, timeout=30) as response, partial.open("wb") as output:
                    while chunk := response.read(1024 * 1024):
                        self.check_cancel()
                        digest.update(chunk)
                        output.write(chunk)
                if digest.hexdigest() != sha256:
                    raise RuntimeError("The download checksum did not match. The file will not be executed.")
                partial.replace(destination)
                return
            except Cancelled:
                raise
            except Exception:
                partial.unlink(missing_ok=True)
                if attempt == 2:
                    raise
                self.log("Download interrupted; retrying…")
                time.sleep(1)

    def node(self) -> Path:
        node = shutil.which("node")
        if node and npm_cli_for(Path(node)).is_file():
            try:
                version = self.run([node, "-v"]).strip()
            except (OSError, RuntimeError):
                self.log("The installed Node.js could not start. Using the private runtime.")
                version = ""
            match = re.fullmatch(r"v(\d+)\.(\d+)\.\d+", version)
            if match and (int(match[1]), int(match[2])) >= (20, 9):
                return Path(node)
        self.stage("Preparing a private Node.js runtime…")
        system = {"Windows": "win", "Darwin": "darwin", "Linux": "linux"}.get(platform.system())
        machine = platform.machine().lower()
        architecture = "arm64" if machine in {"arm64", "aarch64"} else "x64" if machine in {"x86_64", "amd64"} else "unsupported"
        suffix = f"{system}-{architecture}." + ("zip" if os.name == "nt" else "tar.gz")
        if suffix not in NODE_HASHES:
            raise RuntimeError("Node.js is unavailable for this processor. Install Node.js 22 LTS, then retry.")
        filename = f"node-v{NODE_VERSION}-{suffix}"
        archive = RUNTIME / "downloads" / filename
        target = RUNTIME / "node"
        executable = target / f"node-v{NODE_VERSION}-{system}-{architecture}" / ("node.exe" if os.name == "nt" else "bin/node")
        if not executable.is_file() or not npm_cli_for(executable).is_file():
            self.download(f"https://nodejs.org/dist/v{NODE_VERSION}/{filename}", archive, NODE_HASHES[suffix])
            target.mkdir(parents=True, exist_ok=True)
            if os.name == "nt":
                with zipfile.ZipFile(archive) as bundle:
                    for member in bundle.namelist():
                        if not (target / member).resolve().is_relative_to(target.resolve()):
                            raise RuntimeError("Unsafe path in Node.js archive.")
                    bundle.extractall(target)
            else:
                with tarfile.open(archive) as bundle:
                    bundle.extractall(target, filter="data")
        return executable

    def processing_device(self) -> str:
        requested = self.selected_device
        if requested == "cpu":
            return "cpu"
        if requested in ("xpu", "rocm"):
            if requested not in speech_package_choices(platform.system()) or platform.machine().lower() not in ("amd64", "x86_64"):
                raise RuntimeError("These GPU packages are unavailable for this operating system or architecture. Choose CPU. In Yap!, check the optional Vulkan speech backend for compatible graphics.")
            return requested
        if platform.system() == "Darwin":
            if requested == "cuda":
                raise RuntimeError("CUDA packages require NVIDIA hardware. Choose CPU here; Apple GPU processing is available on supported Apple Silicon devices.")
            if requested in {"auto", "apple"}:
                if platform.machine().lower() in {"arm64", "aarch64"}:
                    return "apple"
                if requested == "auto":
                    return "cpu"
            raise RuntimeError("Apple GPU packages require Apple Silicon. Choose CPU for this installation.")
        if requested not in {"auto", "cuda"}:
            raise RuntimeError("Choose Auto, CPU, or CUDA engine packages in Advanced installation. Runtime hardware is managed in Yap! Settings.")
        nvidia = shutil.which("nvidia-smi")
        if not nvidia and os.name == "nt":
            # NVIDIA's standard driver folders work even when its utility was
            # not added to PATH; the user never needs to supply CUDA paths.
            candidates = [Path(os.environ.get("WINDIR", "C:/Windows")) / "System32/nvidia-smi.exe"]
            for variable in ("ProgramW6432", "ProgramFiles"):
                folder = os.environ.get(variable)
                if folder:
                    candidates.append(Path(folder) / "NVIDIA Corporation/NVSMI/nvidia-smi.exe")
            nvidia = next((str(candidate) for candidate in candidates if candidate.is_file()), None)
        if nvidia:
            try:
                info = self.run([nvidia])
                match = re.search(r"CUDA Version:\s*(\d+)\.(\d+)", info)
                if match and (int(match[1]), int(match[2])) >= (12, 8):
                    return "cuda"
            except RuntimeError:
                if requested == "cuda":
                    raise
        if requested == "cuda":
            raise RuntimeError("This CUDA package needs an NVIDIA driver supporting CUDA 12.8 or newer. Update your graphics driver, or select CPU. No CUDA toolkit configuration is needed.")
        return "cpu"

    def start(self) -> None:
        if self.running:
            return
        self.install_engine = self.engine.get()
        self.selected_device = self.gpu.get()
        self.cancelled.clear()
        self.running = True
        self.action.configure(state="disabled")
        self.engine_check.configure(state="disabled")
        self.device.configure(state="disabled")
        self.advanced_button.configure(state="disabled")
        self.progress.start(12)
        # Keep ownership through package cancellation even after the setup
        # window closes. The worker releases the installation guard last.
        threading.Thread(target=self.install).start()

    def _probe_engine_packages(self, device: str, *, automatic: bool = False, exact_pins: bool = False) -> None:
        self.run([PYTHON, "-c", engine_runtime_probe(device, automatic, exact_pins=exact_pins)])

    def _install_engine_packages(self, device: str, *, automatic: bool = False, exact_pins: bool = False) -> None:
        self.stage(f"Installing the speech engine ({device}). This is the largest download…")
        self.run([PYTHON, "-m", "pip", "install", *torch_packages(device)])
        self.run([PYTHON, "-m", "pip", "install", "-e", str(ROOT / "core") + "[engine,integrations]"])
        self._probe_engine_packages(device, automatic=automatic, exact_pins=exact_pins)

    def _previous_engine_packages(self, candidate: str) -> str | None:
        try:
            marker = json.loads((RUNTIME / "installed.json").read_text(encoding="utf-8"))
            previous = marker.get("device") if isinstance(marker, dict) and marker.get("engine") is True and marker.get("engine_id") == SPEECH_ENGINE else None
            if previous == candidate or previous not in speech_package_choices(platform.system()) or previous not in TORCH_DEVICE_NAMES:
                return None
            self._probe_engine_packages(previous, exact_pins=True)
            return previous
        except (OSError, RuntimeError, ValueError):
            return None

    def _prepare_engine_packages(self, device: str) -> tuple[str, str]:
        if device not in OPTIONAL_TORCH_DEVICES:
            self._install_engine_packages(device, automatic=self.selected_device == "auto")
            return device, ""
        previous = self._previous_engine_packages(device)
        # An interrupted replacement may leave the venv partially changed.
        # Mark setup pending so launchers return here while it needs repair.
        self.check_cancel()
        write_installation_marker(True, previous or "cpu", pending=True)
        try:
            self._install_engine_packages(device, exact_pins=True)
            return device, ""
        except (OSError, RuntimeError) as error:
            name = OPTIONAL_TORCH_DEVICES[device]
            self.log(f"{name} setup could not be validated. {error}")
        for fallback in dict.fromkeys((previous or "cpu", "cpu")):
            self.stage(f"Checking {TORCH_DEVICE_NAMES[fallback]} speech after the accelerator setup failed…")
            try:
                try:
                    self._probe_engine_packages(fallback, exact_pins=True)
                except (OSError, RuntimeError):
                    self._install_engine_packages(fallback, exact_pins=True)
                return fallback, (f"{name} could not be set up. Yap! verified {TORCH_DEVICE_NAMES[fallback]} for speech. "
                    "You can open Yap! now and check GPU alternatives under Settings → Performance.")
            except (OSError, RuntimeError) as error:
                self.log(f"Speech recovery with {TORCH_DEVICE_NAMES[fallback]} failed. {error}")
        raise RuntimeError(f"{name} could not be set up and CPU speech could not be repaired. Choose CPU in Advanced installation and retry. Check the setup log for details.")

    def _prepare_workspace(self) -> None:
        if __package__:
            from .release_ui import STAMP, packaged_ui_ready
        else:
            from release_ui import STAMP, packaged_ui_ready

        if (ROOT / STAMP).is_file():
            self.stage("Checking the included Yap! interface…")
            if packaged_ui_ready(ROOT):
                self.log("The included workspace is ready. Skipping the Node.js download and build.")
                return
            self.log("The included workspace is incomplete or out of date. Rebuilding it from source.")
        node = self.node()
        npm_cli = npm_cli_for(node)
        if not npm_cli.exists():
            raise RuntimeError("Node.js is installed without npm. Install Node.js 22 LTS with npm, then retry.")
        env = runtime_env()
        # The source build needs TypeScript and the CSS toolchain even if a
        # developer shell normally installs production dependencies only.
        env.pop("NODE_ENV", None)
        env["NEXT_TELEMETRY_DISABLED"] = "1"
        env["PATH"] = str(node.parent) + os.pathsep + env["PATH"]
        self.stage("Installing the Yap! workspace…")
        self.run([node, npm_cli, "ci" if (ROOT / "package-lock.json").exists() else "install", "--include=dev", "--no-audit", "--no-fund"], env)
        self.stage("Building your local workspace…")
        # Users with an earlier desktop build can keep their copies until
        # they install the corresponding releases in the Extensions manager.
        previous_live = ROOT / "apps" / "live" / "out"
        legacy = any((previous_live / name / "index.html").is_file()
                     for name in ("facecast", "facecast-v2", "launchpad"))
        self.run([node, npm_cli, "run", "build" if legacy else "build:desktop"], env)

    def install(self) -> None:
        try:
            # This is an actual cross-process exclusion, not a stale health
            # snapshot. The tray must acquire the same port before spawning.
            self.install_guard = acquire_install_guard()
            self.stage("Checking your device and available space…")
            device = self.processing_device() if self.install_engine else None
            check_disk_space(ROOT, device)
            self.stage("Creating your private Python environment…")
            if sys.version_info[:2] != (3, 11):
                raise RuntimeError("The Yap! engine uses Python 3.11. Start setup.bat or setup.command to prepare it automatically.")
            if not PYTHON.exists():
                self.run([sys.executable, "-m", "venv", VENV])
            self.run([PYTHON, "-c", "import sys; assert sys.version_info[:2] == (3, 11), 'The existing .venv uses another Python version. Rename it to .venv-backup in your file manager, then retry setup.'"])
            self.run([PYTHON, "-m", "pip", "install", "--upgrade", "pip"])
            self.stage("Installing the local Heart server and MyMio Core tray controls…")
            self.run([PYTHON, "-m", "pip", "install", "-e", str(ROOT / "core") + "[integrations]", "pystray==0.19.5", "pillow>=11,<13"])
            self._prepare_workspace()
            self.stage("Preparing audio tools…")
            ffmpeg = Path(self.run([PYTHON, "-c", "import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())"]).strip())
            bindir = RUNTIME / "bin"
            bindir.mkdir(exist_ok=True)
            ffmpeg_dest = bindir / ("ffmpeg.exe" if os.name == "nt" else "ffmpeg")
            if ffmpeg.resolve() != ffmpeg_dest.resolve():
                shutil.copy2(ffmpeg, ffmpeg_dest)
            fallback_notice = ""
            if device is not None:
                device, fallback_notice = self._prepare_engine_packages(device)
                self.stage("Preparing OmniVoice. Keep this window open…")
                self.run([PYTHON, "-m", "mymio_heart.prefetch", "--checkpoint-id", BASE_CHECKPOINT_ID])
            write_installation_marker(self.install_engine, device or "uninstalled")
            # The GUI can consume this event immediately. Release the shared
            # lock first so its newly spawned tray can acquire it reliably.
            self.install_guard.close()
            self.install_guard = None
            self.events.put(("done", fallback_notice))
        except Exception as error:
            self.log(f"{type(error).__name__}: {error}")
            self.events.put(("error", str(error)))
        finally:
            if self.install_guard is not None:
                self.install_guard.close()
                self.install_guard = None

    def launch(self) -> bool:
        if not PYTHON.exists():
            self.start()
            return False
        try:
            python = PYTHON.with_name("pythonw.exe") if os.name == "nt" else PYTHON
            with (self.log_path.parent / "launcher.log").open("ab", buffering=0) as log:
                subprocess.Popen([str(python), str(ROOT / "bootstrap" / "tray.py")], cwd=ROOT, env=runtime_env(), stdout=log, stderr=subprocess.STDOUT, creationflags=CREATE_NO_WINDOW)
            self.closed = True
            self.window.destroy()
            return True
        except Exception as error:
            self.log(f"Launcher failed: {error}")
            show_error(f"Yap! could not open. Run setup again to repair it.\n\n{error}", self.window)
            return False

    def close(self) -> None:
        if self.running and not messagebox.askyesno("Pause setup?", "Yap! can resume when you run setup again. Pause this installation?"):
            return
        self.cancelled.set()
        if self.process:
            try:
                stop_process_tree(self.process)
            except (OSError, subprocess.TimeoutExpired) as error:
                self.log(f"Unable to stop setup child: {error}")
        self.closed = True
        self.window.destroy()


if __name__ == "__main__":
    setup_lock = socket.socket()
    try:
        setup_lock.bind(("127.0.0.1", 18766))
    except OSError:
        show_error("Another Yap! setup is already open, or its local control port is busy. Close the other setup window before retrying.")
        sys.exit(1)
    try:
        Installer(tk.Tk()).window.mainloop()
    except Exception as error:
        folder = RUNTIME / "logs"
        folder.mkdir(parents=True, exist_ok=True)
        import traceback
        (folder / "setup-error.log").write_text(traceback.format_exc(), encoding="utf-8")
        show_error(f"Yap! setup could not open.\n\n{error}\n\nDetails: {folder / 'setup-error.log'}")
        sys.exit(1)
    finally:
        setup_lock.close()

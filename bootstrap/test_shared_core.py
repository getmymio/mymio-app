"""Exercise the Windows IPC contract with a private, short-lived Core fixture."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch
import uuid

from tray import MymioTray


@unittest.skipUnless(os.name == "nt", "Windows Core events")
class SharedCoreTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = self.root = Path(folder.name) / "Yap! & Voices"
        for name in ("apps/live/out/voices/index.html", "bootstrap/setup_gui.py", "launcher/core.ps1"):
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch()
        (root / "bootstrap/setup_gui.py").write_text("open('repair-started', 'w').close()")
        self.prefix = "Local\\MymioTest." + uuid.uuid4().hex
        self.icon = Mock()
        for context in (
            patch.dict(os.environ, LOCALAPPDATA=folder.name, MYMIO_HOME_PORT="0", TEST_PREFIX=self.prefix),
            patch.multiple("tray", ROOT=root, LOG=root / "logs/heart.log"),
            patch("desktop_core.EVENT_PREFIX", self.prefix, create=True),
            patch.dict(sys.modules, {"pystray": self.icon, "PIL": Mock()}),
            patch("tray.healthy", return_value=True),
            patch("tray.heart_port_in_use", return_value=False),
            patch("tray.browser_origin", return_value="http://127.0.0.1:8765"),
            patch("tray.webbrowser.open", side_effect=lambda url: (root / "opened").write_text(url)),
            patch("tray.show_error", side_effect=AssertionError),
            patch("tray.tk.Tk", side_effect=AssertionError),
        ):
            context.start()
            self.addCleanup(context.stop)
        self.tray = MymioTray()
        self.addCleanup(self.tray.lock.close)
        self.tray.acquire = lambda: True
        self.worker = self.tray.worker = Mock()
        self.tray.setup_local_alias = lambda: (root / "alias").touch()

    def run_worker(self):
        # Our fake tray exits after sending its signal. Real Core outlives Yap!
        # Wait for both fixtures to release their Windows working directories.
        children = []
        start = subprocess.Popen
        def launch(*args, **kwargs):
            child = start(*args, **kwargs)
            children.append(child)
            return child
        timeout = threading.Timer(15, self.tray.stop)
        timeout.start()
        try:
            with patch("subprocess.Popen", side_effect=launch):
                self.tray.run()
            self.assertTrue(timeout.is_alive(), "Worker failed to stop after Core exited")
        finally:
            timeout.cancel()
            for child in children:
                self.assertEqual(child.wait(timeout=8), 0)

    def exercise(self, action):
        (self.root / "launcher/core.ps1").write_text(r"""
param([string]$Register, [switch]$Background)
$ErrorActionPreference = 'Stop'
if ($Register -cne 'yap' -or !$Background) { exit 1 }
$ready = [Threading.EventWaitHandle]::new($true, 'ManualReset', "$env:TEST_PREFIX.Core.Ready.v1")
function Wait-ForMarker($name) {
    $timeout = [DateTime]::UtcNow.AddSeconds(5)
    while (!(Test-Path -LiteralPath $name)) {
        if ([DateTime]::UtcNow -gt $timeout) { throw "Timeout: $name" }
        Start-Sleep -Milliseconds 40
    }
}
try {
    Wait-ForMarker 'opened'
    foreach ($request in @('Alias', $env:TEST_ACTION)) {
        if ($request -eq 'Crash') { break }
        $handle = [Threading.EventWaitHandle]::OpenExisting("$env:TEST_PREFIX.Yap.$request.v1")
        try { [void]$handle.Set() } finally { $handle.Dispose() }
        if ($request -eq 'Alias') { Wait-ForMarker 'alias' }
    }
    [IO.File]::WriteAllText((Join-Path $PWD 'sent'), $env:TEST_ACTION)
} finally { $ready.Dispose() }
""")
        with patch.dict(os.environ, TEST_ACTION=action):
            self.run_worker()
        self.assertTrue((self.root / "opened").exists(), "Yap! should join the shared Core")
        self.assertTrue((self.root / "alias").exists())
        self.assertEqual((self.root / "sent").read_text(), action)
        self.assertTrue(self.tray.stopping.is_set())
        self.assertIsNone(self.tray.home_server)
        self.icon.Icon.assert_not_called()
        self.worker.start.assert_not_called()
        self.worker.stop.assert_not_called()

    def test_shared_ownership_and_quit(self):
        self.exercise("Quit")
        self.assertFalse((self.root / "repair-started").exists())

    def test_core_loss_cleans_up_without_pinning_the_ready_event(self):
        self.exercise("Crash")

    def test_repair_hands_off_to_setup(self):
        self.exercise("Repair")
        self.assertTrue((self.root / "repair-started").exists())

    def test_unavailable_core_preserves_standalone_tray(self):
        (self.root / "launcher/core.ps1").write_text("exit 1")
        with patch("tray.threading.Thread"):
            self.tray.run()
        self.icon.Icon.return_value.run.assert_called_once()

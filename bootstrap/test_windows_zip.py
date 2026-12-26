"""Exercise Windows entry points against isolated, inert extracted ZIP fixtures."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest


@unittest.skipUnless(os.name == "nt", "Windows ZIP launch")
class WindowsZipTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name) / "Yap! & Voices"
        self.root.mkdir()
        self.source = Path(__file__).resolve().parents[1]
        shutil.copy2(self.source / "setup.bat", self.root)

    def run_entry(self, filename):
        return subprocess.run(
            [os.environ["COMSPEC"], "/d", "/v:on" if filename == "setup.bat" else "/v:off", "/c", filename],
            cwd=self.root, input="\n", text=True, capture_output=True,
            timeout=12, creationflags=subprocess.CREATE_NO_WINDOW,
        )

    def make_workspace(self):
        shutil.copy2(self.source / "Open Yap!.cmd", self.root)
        for file in (
            "bootstrap/setup_gui.py", "bootstrap/tray.py", "bootstrap/desktop_core.py",
            "bootstrap/desktop_home.py", "bootstrap/windows.ps1", "bootstrap/release_ui.py",
            "bootstrap/launcher-processes.ps1", "core/pyproject.toml",
        ):
            target = self.root / file
            target.parent.mkdir(exist_ok=True)
            target.touch()
        script = self.root / "Start Mymio.ps1"
        script.write_text(
            "param([switch]$Setup)\n"
            "[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'result'), [string]$Setup.IsPresent)\n"
        )
        return script

    def test_setup_from_inside_zip_explains_extraction(self):
        result = self.run_entry("setup.bat")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Extract All", result.stdout)

    def test_download_mark_on_launcher_explains_windows_block(self):
        file = self.make_workspace()
        try:
            Path(str(file) + ":Zone.Identifier").write_text("[ZoneTransfer]\nZoneId=3\n")
        except OSError:
            self.skipTest("This drive does not support alternate streams")
        result = self.run_entry("setup.bat")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Unblock", result.stdout)
        self.assertFalse((self.root / "result").exists())

    def test_setup_explains_a_folder_where_the_log_cannot_be_created(self):
        self.make_workspace()
        (self.root / '.runtime').touch()
        result = self.run_entry("setup.bat")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("writable folder", result.stdout)
        self.assertFalse((self.root / "result").exists())

    def test_setup_and_normal_launch_keep_paths_and_mode(self):
        self.make_workspace()
        flag = self.root / "result"
        for entry, expected in (("setup.bat", "True"), ("Open Yap!.cmd", "False")):
            with self.subTest(entry=entry):
                result = self.run_entry(entry)
                self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
                deadline = time.monotonic() + 6
                while not flag.is_file() and time.monotonic() < deadline:
                    time.sleep(0.05)
                self.assertTrue(flag.is_file(), result.stderr + result.stdout)
                self.assertEqual(flag.read_text(), expected)
                flag.unlink()

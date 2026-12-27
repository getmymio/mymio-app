"""Exercise the shipping boundary with no installed browsers or models."""
from pathlib import Path
import sys
import tempfile
import unittest
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'bootstrap'))


class ReleaseArchiveTest(unittest.TestCase):
    def setUp(self):
        from package_desktop import package
        self.package = package
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.source = self.root / 'source.zip'
        self.output = self.root / 'Yap-desktop.zip'
        with ZipFile(self.source, 'w') as files:
            for path in ['setup.bat', 'Open Yap!.cmd', 'setup.sh', 'setup.command', 'bootstrap/setup_gui.py',
                         'Open Mymio.cmd', 'launcher/LICENSE', 'launcher/core.ps1', 'launcher/packages.ps1',
                         'launcher/home.xaml', 'launcher/product.xaml',
                         'Start Mymio.ps1', 'bootstrap/tray.py', 'bootstrap/release_ui.py', 'package-lock.json',
                         'bootstrap/windows.ps1', 'core/pyproject.toml', 'apps/web/src/voice.tsx', 'LICENSE']:
                files.writestr('yap/' + path, path)
                self.put(path)
        for path in ['index.html', 'voices/index.html', 'settings/index.html', 'streamer/index.html',
                     'sandbox/index.html', 'addons/index.html', '_next/static/chunks/example.js']:
            self.put('apps/live/out/' + path)

    def put(self, name):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(name, encoding='utf8')

    def test_installs_from_archive_with_no_personal_state(self):
        from release_ui import packaged_ui_ready
        for file in ['.env', 'data/voices/test.wav', '.runtime/logs/log.txt', 'node_modules/bin/thing']:
            self.put(file)
        with ZipFile(self.source, 'a') as files:
            files.writestr('yap/apps/live/facecast-v2/art-source/avatars/sheet.png', 'image')
            files.writestr('yap/apps/live/public/facecast-v2/art/avatars/character.webp', 'image')
            files.writestr('yap/apps/live/public/facecast-v2/art/LICENSE', 'keep')
        self.package(self.source, self.output, self.root)
        with ZipFile(self.source) as source:
            self.assertIn('yap/apps/live/facecast-v2/art-source/avatars/sheet.png', source.namelist())
        destination = self.root / 'Another PC'
        with ZipFile(self.output) as files:
            files.extractall(destination)
            self.assertIn('yap/apps/live/public/facecast-v2/art/LICENSE', files.namelist())
            self.assertNotIn('yap/apps/live/facecast-v2/art-source/avatars/sheet.png', files.namelist())
            self.assertNotIn('yap/apps/live/public/facecast-v2/art/avatars/character.webp', files.namelist())
            for name in files.namelist():
                self.assertTrue(name.startswith('yap/'))
                self.assertFalse({'data', '.env', '.runtime', 'node_modules'} & set(Path(name).parts))
        self.assertTrue(packaged_ui_ready(destination / 'yap'))

    def test_unexpected_local_data_in_source_blocks_publication(self):
        with ZipFile(self.source, 'a') as files:
            files.writestr('yap/data/voices/private.wav', 'example')
        with self.assertRaises(ValueError):
            self.package(self.source, self.output, self.root)
        self.assertFalse(self.output.exists())

    def test_missing_tray_script_blocks_publication(self):
        source = self.root / 'incomplete.zip'
        with ZipFile(self.source) as src, ZipFile(source, 'w') as dst:
            for name in src.namelist():
                if name != 'yap/launcher/core.ps1':
                    dst.writestr(name, src.read(name))
        with self.assertRaisesRegex(ValueError, 'launcher/core.ps1'):
            self.package(source, self.output, self.root)

    def test_incomplete_export_does_not_create_a_desktop_zip(self):
        (self.root / 'apps/live/out/voices/index.html').unlink()
        with self.assertRaises(FileNotFoundError):
            self.package(self.source, self.output, self.root)
        self.assertFalse(self.output.exists())

    def test_local_artifacts_in_export_are_never_bundled(self):
        self.put('apps/live/out/microphone.wav')
        with self.assertRaises(ValueError):
            self.package(self.source, self.output, self.root)
        self.assertFalse(self.output.exists())

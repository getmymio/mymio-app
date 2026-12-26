"""The same source tree must work both with and without a packaged interface."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from setup_gui import Installer


class DesktopReleaseTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / 'Łukasz' / 'Yap! by Mymio'
        self.out = self.root / 'apps/live/out'
        for name in ['index.html', 'voices/index.html', 'settings/index.html', 'streamer/index.html',
                     'sandbox/index.html', 'addons/index.html', '_next/static/chunks/example.js']:
            self.put('apps/live/out/' + name, name)
        self.put('package-lock.json', '{}')
        self.put('apps/web/src/voice.tsx', 'export default "Voice"')
        self.installer = Installer.__new__(Installer)
        self.installer.stage = Mock()
        self.installer.log = Mock()
        self.installer.run = Mock()
        self.installer.node = Mock(side_effect=AssertionError("A packaged setup tried to run Node.js"))
        root = patch('setup_gui.ROOT', self.root)
        root.start()
        self.addCleanup(root.stop)

    def put(self, name, text):
        file = self.root / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text, encoding='utf-8')

    def stamp(self):
        from release_ui import fingerprint
        self.put('bootstrap/live-export.sha256', fingerprint(self.root))

    def test_desktop_zip_skips_node_even_when_the_install_folder_is_renamed(self):
        self.stamp()
        moved = self.root.with_name('New folder')
        self.root.rename(moved)
        with patch('setup_gui.ROOT', moved):
            self.installer._prepare_workspace()
        self.installer.node.assert_not_called()
        self.installer.run.assert_not_called()

    def expect_rebuild(self):
        node = self.root / 'node'
        self.installer.node = Mock(return_value=node)
        from setup_gui import npm_cli_for
        cli = npm_cli_for(node)
        cli.parent.mkdir(parents=True, exist_ok=True)
        cli.touch()
        self.installer._prepare_workspace()
        commands = [call.args[0][2:] for call in self.installer.run.call_args_list]
        self.assertEqual(commands[0][0], 'ci')
        self.assertIn('--include=dev', commands[0])
        self.assertNotIn('NODE_ENV', self.installer.run.call_args_list[0].args[1])
        self.assertEqual(commands[-1], ['run', 'build:desktop'])

    def test_source_checkout_builds_even_if_an_unverified_export_exists(self):
        with patch.dict('os.environ', {'NODE_ENV': 'production'}):
            self.expect_rebuild()

    def test_missing_chunk_rebuilds_instead_of_serving_a_blank_screen(self):
        self.stamp()
        (self.out / '_next/static/chunks/example.js').unlink()
        self.expect_rebuild()

    def test_stale_export_is_not_used_for_new_source(self):
        self.stamp()
        self.put('apps/web/src/voice.tsx', 'export default "Updated"')
        self.expect_rebuild()

"""Launch destination checks do not open browsers or start a real engine."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from tray import BASE, HOME, MymioTray


class LaunchHomeTests(unittest.TestCase):
    def setUp(self):
        self.tray = MymioTray()

    def tearDown(self):
        self.tray.lock.close()
        if self.tray.log_file:
            self.tray.log_file.close()

    def test_repeat_launch_opens_my_voices(self):
        self.tray.lock.close()
        self.tray.lock = Mock()
        self.tray.lock.bind.side_effect = OSError('Another tray is already running')
        with patch('tray.healthy', return_value=True), patch('tray.webbrowser.open') as browser:
            self.assertFalse(self.tray.acquire())
        browser.assert_called_once_with(BASE + '/live/voices/')

    def test_attaching_to_ready_heart_opens_my_voices(self):
        with patch('tray.healthy', return_value=True), patch('tray.webbrowser.open') as browser:
            self.tray.start_server()
        self.assertTrue(self.tray.ready.is_set())
        self.assertIsNone(self.tray.server)
        browser.assert_called_once_with(HOME)

    def test_new_owned_heart_opens_my_voices_when_ready(self):
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory) / 'heart.log'
            with patch('tray.LOG', log), patch('tray.healthy', side_effect=[False, True]), patch('tray.subprocess.Popen') as process, patch('tray.webbrowser.open') as browser:
                self.tray.start_server()
                self.assertIs(self.tray.server, process.return_value)
                self.assertTrue(self.tray.ready.is_set())
                browser.assert_called_once_with(HOME)
            self.tray.log_file.close()

    def test_my_voices_is_available_without_removing_explicit_studio_access(self):
        self.tray.ready.set()
        with patch('tray.webbrowser.open') as browser:
            self.tray.open_voices()
            browser.assert_called_once_with(BASE + '/live/voices/')
            browser.reset_mock()
            self.tray.open_studio()
            browser.assert_called_once_with(BASE + '/studio/editor/')


if __name__ == '__main__':
    unittest.main()

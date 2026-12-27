"""Launch destination checks do not open browsers or start a real engine."""
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import Mock, patch

from tray import BASE, FRIENDLY_ORIGIN, HOME, NAMED_ORIGIN, MymioTray, trusted_friendly_origin


class LaunchHomeTests(unittest.TestCase):
    def setUp(self):
        self.tray = MymioTray()
        report = patch('tray.health_report', return_value={
            'status': 'ok', 'version': '0.2.2', 'engine_available': True, 'training_available': False,
        })
        self.report = report.start()
        self.addCleanup(report.stop)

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
            with patch('tray.LOG', log), patch('tray.healthy', side_effect=[False, True]), \
                    patch('tray.heart_port_in_use', return_value=False), \
                    patch('tray.subprocess.Popen') as process, patch('tray.webbrowser.open') as browser:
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
            browser.reset_mock()
            self.tray.open_extensions()
            browser.assert_called_once_with(BASE + '/live/addons/')

    def test_addons_request_only_changes_the_initial_destination(self):
        with patch.dict(os.environ, MYMIO_OPEN_ADDONS='1'), patch('tray.webbrowser.open') as browser:
            tray = MymioTray()
            self.addCleanup(tray.lock.close)
            tray.start_server()
            tray.open_voices()
        self.assertEqual([call.args[0] for call in browser.call_args_list], [
            BASE + '/live/addons/', BASE + '/live/voices/',
        ])

    def test_core_can_open_only_known_yap_panels_on_cold_start(self):
        for panel, path in (('alerts', '/live/streamer/'), ('studio', '/studio/editor/'),
                            ('//other.example', '/live/voices/'), ('Studio', '/live/voices/')):
            with self.subTest(panel=panel), patch.dict(os.environ, MYMIO_OPEN_PANEL=panel,
                    MYMIO_OPEN_ADDONS='', MYMIO_LAUNCH_APP='live'), patch('tray.webbrowser.open') as browser:
                tray = MymioTray()
                self.addCleanup(tray.lock.close)
                tray.heart_ready()
                browser.assert_called_once_with(BASE + path)

    def test_new_heart_uses_named_loopback_for_all_destinations(self):
        self.report.return_value['desktop_browser_origin'] = NAMED_ORIGIN
        self.tray.ready.set()
        with patch('tray.trusted_friendly_origin') as probe, patch('tray.webbrowser.open') as browser:
            self.tray.open_voices()
            self.tray.open_live()
            self.tray.open_studio()
        probe.assert_not_called()
        self.assertEqual([call.args[0] for call in browser.call_args_list], [
            NAMED_ORIGIN + '/live/voices/', NAMED_ORIGIN + '/live/streamer/', NAMED_ORIGIN + '/studio/editor/',
        ])

    def test_friendly_name_requires_trusted_health_probe(self):
        self.report.return_value['desktop_browser_origin'] = FRIENDLY_ORIGIN
        self.tray.ready.set()
        with patch('tray.trusted_friendly_origin', side_effect=[False, True]), patch('tray.webbrowser.open') as browser:
            self.tray.open_voices()
            self.tray.open_voices()
        self.assertEqual([call.args[0] for call in browser.call_args_list], [
            NAMED_ORIGIN + '/live/voices/', FRIENDLY_ORIGIN + '/live/voices/',
        ])

    def test_friendly_probe_rejects_mixed_local_and_lan_dns_answers(self):
        addresses = [(socket.AF_INET, socket.SOCK_STREAM, 6, '', (address, 443))
                     for address in ('127.0.0.1', '192.168.0.10')]
        with patch('tray.socket.getaddrinfo', return_value=addresses), patch('tray.HTTPSConnection') as connection:
            self.assertFalse(trusted_friendly_origin())
        connection.assert_not_called()

    def test_friendly_probe_requires_a_valid_response_without_redirects(self):
        addresses = [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('127.0.0.1', 443))]
        with patch('tray.socket.getaddrinfo', return_value=addresses), patch('tray.HTTPSConnection', spec=HTTPSConnection) as connection:
            response = connection.return_value.getresponse.return_value.__enter__.return_value
            response.status = 302
            self.assertFalse(trusted_friendly_origin())
            response.read.assert_not_called()
            response.status = 200
            response.read.return_value = json.dumps(self.report.return_value).encode()
            self.assertFalse(trusted_friendly_origin())
            response.read.return_value = json.dumps(dict(self.report.return_value, desktop_browser_origin=FRIENDLY_ORIGIN)).encode()
            self.assertTrue(trusted_friendly_origin())
        connection.return_value.request.assert_called_with('GET', '/api/health')


if __name__ == '__main__':
    unittest.main()

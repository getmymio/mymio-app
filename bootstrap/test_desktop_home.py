import os
import unittest
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch

import desktop_home


class HomeTests(unittest.TestCase):
    def setUp(self):
        self.server = desktop_home.start_home(Path('lyv!'), port=0, lyv_port=12345)
        self.assertIsNotNone(self.server)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.origin = self.server.home_url.rstrip('/')

    def request(self, path='/', method='GET', headers=None):
        client = HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
        self.addCleanup(client.close)
        client.request(method, path, headers={'Host': self.origin[7:], **(headers or {})})
        response = client.getresponse()
        return response.status, response.headers, response.read().decode()

    @patch('desktop_home.lyv_ready', return_value=True)
    def test_home_and_bookmarks(self, _):
        status, headers, page = self.request()
        self.assertEqual(status, 200)
        self.assertIn('no-store', headers['Cache-Control'])
        for item in ('MyMio Core', 'Yap!', 'Lyv!', 'Trivioza', 'Launchpad'):
            self.assertIn(item, page)
        for path, destination in {
            '/yap/': '8765/live/streamer/', '/lyv/': '12345/?mode=live',
            '/launchpad?mode=rehearsal&pin=1234': '12345/?mode=rehearsal#launchpad',
            '/trivioza/studio/': '12345/live/trivioza/?mode=live',
            '/live/trivioza/': '12345/live/trivioza/?mode=live',
            '/trivioza/overlay/?private=x': '12345/trivioza/?mode=live',
            '/trivioza/?mode=rehearsal': '12345/trivioza/?mode=rehearsal',
        }.items():
            status, headers, _ = self.request(path)
            self.assertEqual(status, 307)
            self.assertEqual(headers['Location'], 'http://mymio.localhost:' + destination)
            self.assertEqual(headers['Referrer-Policy'], 'no-referrer')

    @patch('desktop_home.launch_lyv', return_value=True)
    @patch('desktop_home.lyv_ready', return_value=False)
    def test_desktop_launch_is_explicit_and_same_origin(self, _, launch):
        self.assertEqual(self.request(headers={'Host': 'evil.localhost'})[0], 403)
        self.assertEqual(self.request('/api/session')[0], 404)
        self.assertEqual(self.request('/launchpad/')[0], 200)
        self.assertEqual(self.request('/trivioza/')[0], 307)
        self.assertEqual(self.request('/launchpad/', 'POST')[0], 403)
        self.assertEqual(self.request('/launchpad/', 'POST', {'Origin': 'http://localhost'})[0], 403)
        self.assertEqual(self.request('/other', 'POST', {'Origin': self.origin})[0], 404)
        launch.assert_not_called()
        status, headers, _ = self.request('/launchpad/?pin=123', 'POST', {'Origin': self.origin})
        self.assertEqual(status, 303)
        self.assertEqual(headers['Location'], 'http://mymio.localhost:12345/?mode=live#launchpad')
        launch.assert_called_once_with(Path('lyv!'), 12345)

    @patch('desktop_home.lyv_ready', return_value=True)
    def test_desktop_alias_shows_the_same_apps_and_enforces_its_own_origin(self, _):
        host = f'mymio.local:{self.server.server_port}'
        status, headers, page = self.request(headers={'Host': host})
        self.assertEqual(status, 200)
        for text in ('Yap!', 'Lyv!', 'Trivioza', 'Launchpad'):
            self.assertIn(text, page)
        self.assertEqual(self.request('/lyv/', 'POST', {'Host': host, 'Origin': self.origin})[0], 403)
        self.assertEqual(self.request('/lyv/', 'POST', {'Host': host, 'Origin': 'http://' + host})[0], 303)
        self.assertEqual(self.request(headers={'Host': host + '.example'})[0], 403)
        self.assertEqual(self.request(headers={'Host': host, 'Forwarded': 'for=127.0.0.1'})[0], 403)

    def test_listener_conflict_is_nonfatal(self):
        self.assertIsNone(desktop_home.start_home(None, port=self.server.server_port))
        with patch.dict(os.environ, {'MYMIO_HOME_PORT': '0'}):
            self.assertIsNone(desktop_home.start_home(None))

"""Real socket exclusion checks; all ports are isolated OS-assigned fixtures."""
import socket
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from setup_gui import Installer, acquire_install_guard, local_port_in_use


class InstallGuardTests(unittest.TestCase):
    def test_unknown_listener_state_never_allows_dependency_changes(self):
        with patch('setup_gui.local_port_in_use', side_effect=OSError('listener table unavailable')):
            with self.assertRaisesRegex(RuntimeError, 'could not verify'):
                acquire_install_guard(control_port=0)

    @unittest.skipUnless(os.name == 'nt', 'Windows native IPv6 listener table')
    def test_native_windows_probe_recognizes_ipv6_listener(self):
        try:
            listener = socket.socket(socket.AF_INET6)
            listener.bind(('::1', 0))
            listener.listen(1)
        except OSError:
            self.skipTest('IPv6 loopback is unavailable.')
        try:
            self.assertTrue(local_port_in_use(listener.getsockname()[1]))
        finally:
            listener.close()

    def test_tray_lock_blocks_repair_even_before_health_is_ready(self):
        with socket.socket() as starting_tray:
            starting_tray.bind(('127.0.0.1', 0))
            starting_tray.listen(1)
            with self.assertRaisesRegex(RuntimeError, 'running, starting'):
                acquire_install_guard(control_port=starting_tray.getsockname()[1])

    def test_unowned_api_listener_is_not_replaced_and_guard_is_released(self):
        with socket.socket() as unrelated_heart, socket.socket() as port_reservation:
            unrelated_heart.bind(('127.0.0.1', 0))
            unrelated_heart.listen(1)
            port_reservation.bind(('127.0.0.1', 0))
            port = port_reservation.getsockname()[1]
            port_reservation.close()
            with self.assertRaisesRegex(RuntimeError, 'only stop processes it owns'):
                acquire_install_guard(control_port=port, api_port=unrelated_heart.getsockname()[1])
            with socket.socket() as retry:
                retry.bind(('127.0.0.1', port))
            self.assertNotEqual(unrelated_heart.fileno(), -1)

    def test_install_lock_blocks_concurrent_tray_start_then_releases_for_handoff(self):
        # A bound but non-listening API fixture cannot accept a connection and
        # prevents any unrelated service taking its port during this check.
        with socket.socket() as inactive_api:
            inactive_api.bind(('127.0.0.1', 0))
            guard = acquire_install_guard(control_port=0, api_port=inactive_api.getsockname()[1])
            port = guard.getsockname()[1]
            try:
                with socket.socket() as racing_tray:
                    with self.assertRaises(OSError):
                        racing_tray.bind(('127.0.0.1', port))
            finally:
                guard.close()
            with socket.socket() as new_tray:
                new_tray.bind(('127.0.0.1', port))
                new_tray.listen(1)

    def test_installer_releases_guard_before_gui_can_consume_success(self):
        class Guard:
            closed = False
            def close(self):
                self.closed = True
        guard = Guard()
        events = []
        def receive_event(event):
            if event[0] == 'done':
                self.assertTrue(guard.closed, 'The GUI must be able to launch its tray immediately.')
            events.append(event)
        def dependency_step(command, env=None):
            self.assertFalse(guard.closed, 'Dependency changes must hold the exclusive lifecycle lock.')
            if any('import imageio_ffmpeg' in str(argument) for argument in command):
                return str(audio_tool)
            self.assertNotIn('mymio_heart.prefetch', command)
            return ''
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = root / '.runtime'
            runtime.mkdir()
            python = root / 'python'
            python.touch()
            audio_tool = root / 'packaged-ffmpeg'
            audio_tool.write_bytes(b'FFmpeg fixture')
            node = root / 'bin' / 'node'
            npm = node.parent / ('node_modules/npm/bin/npm-cli.js' if os.name == 'nt' else '../lib/node_modules/npm/bin/npm-cli.js')
            npm.parent.mkdir(parents=True)
            npm.touch()
            setup = Installer.__new__(Installer)
            setup.install_guard = None
            setup.install_engine = False
            setup.stage = Mock()
            setup.log = Mock()
            setup.run = Mock(side_effect=dependency_step)
            setup.node = Mock(return_value=node)
            setup.events = Mock(put=Mock(side_effect=receive_event))
            with patch('setup_gui.acquire_install_guard', return_value=guard), patch('setup_gui.ROOT', root), patch('setup_gui.RUNTIME', runtime), patch('setup_gui.PYTHON', python), patch('setup_gui.sys.version_info', (3, 11, 18)), patch('setup_gui.check_disk_space') as disk_check:
                setup.install()
                disk_check.assert_called_once_with(root, None)
            installed_audio = runtime / 'bin' / ('ffmpeg.exe' if os.name == 'nt' else 'ffmpeg')
            self.assertEqual(installed_audio.read_bytes(), audio_tool.read_bytes())
        self.assertEqual([kind for kind, _ in events], ['done'])
        self.assertTrue(guard.closed)
        self.assertIsNone(setup.install_guard)


if __name__ == '__main__':
    unittest.main()

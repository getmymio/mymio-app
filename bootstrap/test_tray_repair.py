"""Repair lifecycle tests use owned child fixtures and preserve the user's Heart."""
from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

from setup_gui import CREATE_NO_WINDOW, stop_process_tree
from tray import MymioTray


class FakeProcess:
    def __init__(self):
        self.returncode = None

    def poll(self):
        return self.returncode


class TrayRepairTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        root = Path(self.folder.name)
        self.locations = patch.multiple('tray', ROOT=root, LOG=root / 'logs' / 'heart.log')
        self.locations.start()
        self.tray = MymioTray()
        self.tray.icon = Mock()
        self.children = []

    def tearDown(self):
        for child in self.children:
            stop_process_tree(child)
            if child.stdout:
                child.stdout.close()
        self.tray.lock.close()
        if self.tray.log_file:
            self.tray.log_file.close()
        self.locations.stop()
        self.folder.cleanup()

    def test_live_only_export_starts_without_studio_or_neighbouring_lyv(self):
        page = Path(self.folder.name) / 'apps/live/out/voices/index.html'
        page.parent.mkdir(parents=True)
        page.write_text('Voice library')
        self.tray.worker = None
        modules = {'pystray': Mock(), 'PIL': Mock()}
        with patch.dict(sys.modules, modules), patch.object(self.tray, 'acquire', return_value=True), \
                patch('tray.threading.Thread') as thread, patch('tray.show_error') as dialog:
            self.tray.run()
        dialog.assert_not_called()
        thread.assert_called_once_with(target=self.tray.supervise, daemon=True)
        modules['pystray'].Icon.return_value.run.assert_called_once()

    def test_missing_live_export_still_offers_repair(self):
        self.tray.worker = None
        with patch.object(self.tray, 'acquire', return_value=True), \
                patch('tray.threading.Thread') as thread, patch('tray.show_error') as dialog:
            self.tray.run()
        thread.assert_not_called()
        self.assertIn('Repair', dialog.call_args.args[0])

    def test_owned_real_child_is_reaped_before_setup_can_start(self):
        child = subprocess.Popen([sys.executable, '-u', '-c', "import time; print('owned fixture ready',flush=True); time.sleep(60)"], stdout=subprocess.PIPE, text=True, creationflags=CREATE_NO_WINDOW, start_new_session=os.name != 'nt')
        self.children.append(child)
        self.assertEqual(child.stdout.readline().strip(), 'owned fixture ready')
        self.tray.server = child
        self.tray.ready.set()
        with patch('tray.heart_port_in_use', return_value=False):
            self.tray.open_setup()
            self.assertIsNotNone(child.poll())
            self.assertTrue(self.tray.stopping.is_set())
            self.assertTrue(self.tray.repair_requested.is_set())
            self.assertFalse(self.tray.ready.is_set())
            with patch('tray.subprocess.Popen') as launch:
                self.tray.finish_repair()
                self.assertIsNotNone(child.poll())
                self.assertEqual(Path(launch.call_args.args[0][1]).name, 'setup_gui.py')
                self.assertFalse(self.tray.repair_requested.is_set())

    def test_unowned_or_unhealthy_listener_is_never_killed_or_repaired(self):
        self.tray.ready.set()
        with patch('tray.heart_port_in_use', return_value=True), patch('tray.stop_process_tree') as stop, patch('tray.subprocess.Popen') as launch, patch('tray.show_error') as dialog:
            self.tray.open_setup()
            self.tray.finish_repair()
        stop.assert_not_called()
        launch.assert_not_called()
        self.assertFalse(self.tray.stopping.is_set())
        self.assertFalse(self.tray.repair_requested.is_set())
        self.assertIn('outside this tray', dialog.call_args.args[0])

    def test_failed_shutdown_blocks_installer(self):
        self.tray.server = FakeProcess()
        with patch('tray.stop_process_tree', side_effect=RuntimeError('owned child would not stop')), patch('tray.subprocess.Popen') as launch, patch('tray.show_error') as dialog:
            self.tray.open_setup()
            self.tray.finish_repair()
        launch.assert_not_called()
        self.assertIsNotNone(self.tray.shutdown_failure)
        self.assertIn('setup has not opened', dialog.call_args.args[0])

    def test_another_listener_after_owned_shutdown_blocks_setup(self):
        owned = FakeProcess()
        self.tray.server = owned
        def reaped(process):
            process.returncode = 0
        with patch('tray.stop_process_tree', side_effect=reaped) as stop, patch('tray.heart_port_in_use', return_value=True), patch('tray.subprocess.Popen') as launch, patch('tray.show_error') as dialog:
            self.tray.open_setup()
            self.tray.finish_repair()
        stop.assert_called_once_with(owned)
        launch.assert_not_called()
        self.assertIn('local port is still in use', dialog.call_args.args[0])

    def test_native_callback_defers_setup_until_main_thread_handoff(self):
        owned = FakeProcess()
        self.tray.server = owned
        def reaped(process):
            process.returncode = 0
        with patch('tray.stop_process_tree', side_effect=reaped), patch('tray.heart_port_in_use', return_value=False), patch('tray.subprocess.Popen') as launch:
            callback = threading.Thread(target=self.tray.open_setup)
            callback.start(); callback.join(timeout=5)
            self.assertFalse(callback.is_alive())
            launch.assert_not_called()
            self.assertTrue(self.tray.repair_requested.is_set())
            self.tray.finish_repair()
            launch.assert_called_once()

    def test_pending_startup_cannot_spawn_after_shutdown(self):
        self.tray.stopping.set()
        with patch('tray.healthy') as health, patch('tray.subprocess.Popen') as launch:
            self.tray.start_server()
        launch.assert_not_called()
        health.assert_not_called()


if __name__ == '__main__':
    unittest.main()

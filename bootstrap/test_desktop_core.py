"""Shared desktop lifecycle. All browsers, listeners and services are fakes."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from desktop_core import LyvWorker, find_lyv, running_core
from tray import MymioTray


class DesktopCoreTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve() / "yap!"
        self.lyv = self.root.parent / "lyv!"
        self.root.mkdir()
        (self.lyv / "mymio-core").mkdir(parents=True)
        for name in ("Open Lyv!.ps1", "server.mjs", "mymio-core/agent.py"):
            (self.lyv / name).touch()
        (self.lyv / "package.json").write_text('{"name":"lyv-by-mymio"}')
        self.log = self.root / "logs" / "heart.log"
        for context in (patch.dict(os.environ, {}, clear=True),
                        patch.multiple("tray", ROOT=self.root, LOG=self.log)):
            context.start()
            self.addCleanup(context.stop)
        self.worker = LyvWorker(self.lyv, self.root, self.log.parent)

    def tray(self, **options):
        tray = MymioTray(**options)
        self.addCleanup(tray.lock.close)
        return tray

    def test_known_layout_only_and_relative_data_resolves_from_lyv(self):
        self.assertEqual(find_lyv(self.root), self.lyv)
        self.assertEqual(self.worker.workspace, self.lyv / ".local" / "workspace.json")
        elsewhere = self.lyv.rename(self.lyv.parent / "custom app")
        self.assertIsNone(find_lyv(self.root))
        os.environ.update(MYMIO_LYV_ROOT=str(elsewhere), LYV_DATA="bank/room.json")
        self.assertEqual(find_lyv(self.root), elsewhere)
        self.assertEqual(LyvWorker(elsewhere, self.root, self.log.parent).workspace,
                         elsewhere / "bank" / "room.json")
        (elsewhere / "mymio-core/agent.py").unlink()
        self.assertIsNone(find_lyv(self.root))

    def test_lyv_registration_survives_relocation_and_respects_explicit_overrides(self):
        local = self.root.parent / "Local"
        os.environ["LOCALAPPDATA"] = str(local)
        registration = local / "Mymio/Core/lyv.json"
        registration.parent.mkdir(parents=True)
        elsewhere = self.lyv.rename(self.lyv.parent / "new home")
        for invalid in ('{', '[]', '{"root":false}', '{"root":"."}'):
            registration.write_text(invalid)
            self.assertIsNone(find_lyv(self.root))
        registration.write_text(json.dumps({"root": str(elsewhere)}), encoding="utf-8-sig")
        self.assertIsNone(find_lyv(self.root), "Core registration needs the complete Lyv! desktop entry points")
        (elsewhere / "Open Lyv!.cmd").touch()
        (elsewhere / "tools").mkdir()
        (elsewhere / "tools/start-desktop.mjs").touch()
        (elsewhere / "package.json").write_text('{"name":"lyv-by-mymio","version":"0.3.2"}')
        self.assertEqual(find_lyv(self.root), elsewhere)
        with patch.dict(os.environ, MYMIO_LYV_ROOT=str(self.lyv)):
            self.assertIsNone(find_lyv(self.root))
        (elsewhere / "package.json").write_text('{"name":"unrelated"}')
        self.assertIsNone(find_lyv(self.root))

    def test_shared_home_does_not_launch_unregistered_neighbours(self):
        tray = self.tray()
        tray.shared = True
        tray.worker = None
        with patch("tray.start_home") as home, patch.object(tray, "start_server"):
            tray.start_services()
        resolve = home.call_args.args[0]
        self.assertIsNone(resolve())
        with patch.dict(os.environ, MYMIO_LYV_ROOT=str(self.lyv)):
            self.assertEqual(resolve(), self.lyv)

    def test_health_matches_current_instance_and_never_sends_the_token(self):
        data = dict(product="MyMio Core", version=1, instance="a"*32, pid=42, port=31411, token="b"*64)
        file = Path(f"{self.worker.workspace}.core.json")
        file.parent.mkdir()
        file.write_text(json.dumps(data))
        with patch("desktop_core.HTTPConnection") as connection:
            response = connection.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = json.dumps({**data, "instance":"c"*32}).encode()
            self.assertIsNone(running_core(self.worker.workspace))
            response.read.return_value = json.dumps(data).encode()
            self.assertEqual(running_core(self.worker.workspace), data)
            connection.assert_called_with("127.0.0.1", 31411, timeout=1)
            connection.return_value.request.assert_called_with("GET", "/health")
            response.status = 302
            self.assertIsNone(running_core(self.worker.workspace))

    def test_reused_worker_is_never_stopped_or_restarted(self):
        with patch("desktop_core.running_core", return_value={"pid":21}), \
                patch("desktop_core.subprocess.Popen") as start, patch("desktop_core.HTTPConnection") as http:
            self.worker.start()
            self.worker.stop()
        start.assert_not_called()
        http.assert_not_called()

    def test_owned_worker_starts_once_and_receives_authenticated_quit(self):
        data = {"pid":42, "port":31411, "token":"b"*64}
        with patch("desktop_core.running_core", side_effect=[None, data]), \
                patch("desktop_core.subprocess.Popen") as start, patch("desktop_core.HTTPConnection") as http:
            child = start.return_value
            child.pid = 42
            child.poll.return_value = None
            self.worker.start()
            self.worker.start()
            start.assert_called_once()
            self.assertEqual(start.call_args.args[0][1:], ["-B", str(self.lyv / "mymio-core/agent.py"),
                                                         str(self.worker.workspace)])
            self.worker.stop()
        http.return_value.request.assert_called_once_with("POST", "/quit", headers={"X-Mymio-Core-Token":data["token"]})
        child.wait.assert_called_once()

    def test_failed_launch_race_does_not_stop_the_winning_service(self):
        with patch("desktop_core.running_core", side_effect=[None, {"pid":77}]), \
                patch("desktop_core.subprocess.Popen") as start, patch("desktop_core.HTTPConnection") as http, \
                patch("desktop_core.stop_process_tree") as stop:
            child = start.return_value
            child.pid = 42
            child.poll.return_value = None
            self.worker.start()
            self.worker.stop()
        http.assert_not_called()
        stop.assert_called_once_with(child)

    def test_lyv_launch_does_not_raise_yap_or_errors_for_a_running_tray(self):
        tray = self.tray(from_lyv=True)
        tray.lock.close()
        tray.lock = Mock()
        tray.lock.bind.side_effect = OSError("busy")
        with patch("tray.healthy", return_value=True), patch("tray.webbrowser.open") as browser, \
                patch("tray.show_error") as dialog:
            self.assertFalse(tray.acquire())
            tray.start_server()
        self.assertTrue(tray.ready.is_set())
        browser.assert_not_called()
        dialog.assert_not_called()

    def test_heart_failure_preserves_trivioza_and_home_until_quit(self):
        tray = self.tray(from_lyv=True)
        tray.worker = Mock()
        with patch("tray.start_home") as home, patch("tray.healthy", return_value=False), \
                patch("tray.heart_port_in_use", return_value=True), patch("tray.subprocess.Popen") as launch, \
                patch("tray.show_error") as dialog, patch("tray.webbrowser.open") as browser:
            home.return_value.home_url = "http://mymio.localhost:8899/"
            tray.start_services()
            home.assert_called_once_with(self.lyv)
            tray.worker.start.assert_called_once()
            tray.worker.stop.assert_not_called()
            self.assertFalse(tray.stopping.is_set())
            self.assertFalse(tray.ready.is_set())
            self.assertIsNone(tray.server)
            launch.assert_not_called()
            dialog.assert_not_called()
            tray.open_home()
            browser.assert_called_once_with(home.return_value.home_url)
            tray.stop()
            tray.worker.stop.assert_called_once()
            home.return_value.shutdown.assert_called_once()
            home.return_value.server_close.assert_called_once()

    def test_yap_only_start_does_not_launch_node_and_menu_uses_fixed_switches(self):
        tray = self.tray()
        tray.worker.start = Mock()
        with patch("tray.start_home", return_value=None), patch("tray.healthy", return_value=True), \
                patch("tray.webbrowser.open"), patch("tray.browser_origin", return_value="http://127.0.0.1:8765"), \
                patch("tray.subprocess.Popen") as launch:
            tray.start_services()
            launch.assert_not_called()
            tray.open_lyv()
            tray.open_quiz()
            tray.open_launchpad()
            tray.stop()
        self.assertEqual([c.args[0][-1] for c in launch.call_args_list],
                         ["-FromCore", "-Trivioza", "-Launchpad"])
        for call in launch.call_args_list:
            self.assertIn(str(self.lyv / "Open Lyv!.ps1"), call.args[0])
            self.assertIn("-FromCore", call.args[0])
            self.assertEqual(call.kwargs["env"]["MYMIO_YAP_ROOT"], str(self.root))
            self.assertEqual(call.kwargs["env"]["MYMIO_LYV_ROOT"], str(self.lyv))
            self.assertEqual(call.kwargs["env"]["LYV_DATA"], str(tray.worker.workspace))

    def test_detects_child_exit_without_restarting_models_or_losing_the_other_service(self):
        tray = self.tray()
        tray.icon = Mock()
        tray.ready.set()
        tray.server = Mock()
        tray.server.poll.return_value = 1
        tray.worker.child = Mock()
        tray.worker.child.poll.return_value = None
        with patch("tray.healthy", return_value=False), patch("desktop_core.running_core", return_value=None), \
                patch("tray.subprocess.Popen") as start:
            tray.check_children()
            self.assertFalse(tray.ready.is_set())
            self.assertIn("Yap!", tray.icon.title)
            self.assertIsNotNone(tray.worker.child)
            self.assertFalse(tray.stopping.is_set())
            tray.worker.child.poll.return_value = 1
            tray.check_children()
            self.assertIn("Trivioza", tray.icon.title)
            start.assert_not_called()

    def test_quiz_launch_and_home_failures_do_not_break_yap(self):
        tray = self.tray()
        tray.worker.start = Mock(side_effect=OSError("quiz unavailable"))
        with patch("tray.start_home", side_effect=OSError("port unavailable")), \
                patch("tray.healthy", return_value=True), patch("tray.browser_origin", return_value="http://localhost:8765"), \
                patch("tray.webbrowser.open") as browser:
            tray.start_services()
            self.assertTrue(tray.ready.is_set())
            browser.assert_called_once_with("http://localhost:8765/live/voices/")
            tray.stop()

    def test_tray_menu_keeps_yap_and_lyv_actions_when_web_assets_are_missing(self):
        tray = self.tray(from_lyv=True)
        fake_icon = Mock()
        modules = {"pystray":fake_icon, "PIL":Mock()}
        with patch.dict(sys.modules, modules), patch.object(tray, "acquire", return_value=True), \
                patch("tray.threading.Thread") as thread, patch("tray.tk.Tk") as window, \
                patch("tray.subprocess.Popen") as start, patch("tray.show_error") as dialog:
            tray.run()
        window.assert_not_called()
        dialog.assert_not_called()
        start.assert_not_called()
        thread.assert_called_once_with(target=tray.supervise, daemon=True)
        fake_icon.Icon.return_value.run.assert_called_once()
        menu = {c.args[0]:c.args[1] for c in fake_icon.MenuItem.call_args_list}
        self.assertEqual(menu["Open MyMio Home"], tray.open_home)
        self.assertEqual(menu["Set up mymio.local on this PC"], tray.setup_local_alias)
        self.assertEqual(menu["Open Lyv!"], tray.open_lyv)
        self.assertEqual(menu["Launchpad"], tray.open_launchpad)
        self.assertEqual(menu["Trivioza"], tray.open_quiz)
        self.assertEqual(menu["Open My Voices"], tray.open_voices)
        self.assertEqual(menu["Open Studio"], tray.open_studio)
        self.assertEqual(menu["Open Live alerts"], tray.open_live)
        self.assertEqual(menu["Manage extensions"], tray.open_extensions)
        self.assertEqual(menu["Setup / repair"], tray.open_setup)
        self.assertEqual(menu["Quit MyMio Core"], tray.stop)

    @unittest.skipUnless(os.name == "nt", "Windows-only hosts setup")
    def test_alias_menu_starts_only_the_unprivileged_confirmation_helper(self):
        tray = self.tray()
        with patch("tray.subprocess.Popen") as start:
            tray.setup_local_alias()
        start.assert_called_once()
        args = start.call_args.args[0]
        self.assertEqual(args[-2:], ["-File", str(self.root / "bootstrap" / "desktop_alias.ps1")])
        self.assertNotIn("-Change", args)
        self.assertNotIn("RunAs", args)

    def test_other_services_still_stop_once_when_heart_shutdown_fails(self):
        tray = self.tray(from_lyv=True)
        tray.server = Mock()
        tray.worker = Mock()
        home = tray.home_server = Mock()
        with patch("tray.stop_process_tree", side_effect=RuntimeError("could not stop")), patch("tray.show_error"):
            tray.stop()
            tray.stop()
        self.assertIsNotNone(tray.shutdown_failure)
        home.shutdown.assert_called_once()
        home.server_close.assert_called_once()
        tray.worker.stop.assert_called_once()


if __name__ == "__main__":
    unittest.main()

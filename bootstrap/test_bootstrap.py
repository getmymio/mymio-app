"""Lightweight installer checks that do not download packages or need a GPU."""
from __future__ import annotations

import hashlib
import io
import json
import os
import subprocess
import sys
from pathlib import Path
import queue
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch

from setup_gui import Cancelled, Installer, runtime_env, stop_process_tree, torch_packages, check_disk_space, installation_preferences, processing_preference, engine_upgrade_required, engine_runtime_probe
from tray import healthy


def installer() -> Installer:
    instance = Installer.__new__(Installer)
    instance.events = queue.Queue()
    instance.cancelled = threading.Event()
    instance.log = lambda message: None
    instance.selected_device = "auto"
    return instance


class BootstrapTests(unittest.TestCase):
    def test_source_setup_falls_back_when_system_node_has_no_usable_npm(self):
        from setup_gui import NODE_VERSION
        import platform
        system = {'Windows': 'win', 'Darwin': 'darwin', 'Linux': 'linux'}[platform.system()]
        machine = 'arm64' if platform.machine().lower() in {'arm64', 'aarch64'} else 'x64'
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / 'Yap! first install'
            public = root / 'public/node'
            public.parent.mkdir(parents=True)
            public.touch()
            private = root / 'node' / f'node-v{NODE_VERSION}-{system}-{machine}' / ('node.exe' if os.name == 'nt' else 'bin/node')
            private.parent.mkdir(parents=True)
            private.touch()
            npm = private.parent / ('node_modules/npm/bin/npm-cli.js' if os.name == 'nt' else '../lib/node_modules/npm/bin/npm-cli.js')
            npm.parent.mkdir(parents=True)
            npm.touch()
            setup = installer()
            setup.run = Mock(return_value='v22.22.0')
            with patch('setup_gui.RUNTIME', root), patch('setup_gui.shutil.which', return_value=str(public)), \
                    patch('setup_gui.urlopen', side_effect=AssertionError('Should reuse private Node')):
                self.assertEqual(setup.node(), private)
                public_npm = public.parent / ('node_modules/npm/bin/npm-cli.js' if os.name == 'nt' else '../lib/node_modules/npm/bin/npm-cli.js')
                public_npm.parent.mkdir(parents=True)
                public_npm.touch()
                self.assertEqual(setup.node(), public)

    def test_repair_uses_the_workspace_on_this_machine(self):
        from setup_gui import installation_ready
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / 'Yap! voices'
            live = root / 'apps/live/out/voices/index.html'
            python = root / '.venv/python'
            marker = root / '.runtime/installed.json'
            for file in (python, marker, live):
                file.parent.mkdir(parents=True)
                file.touch()
            marker.write_text('{"engine":false}')
            self.assertTrue(installation_ready(root, python))
            marker.write_text('{broken')
            self.assertFalse(installation_ready(root, python))
            marker.write_text('{"engine":true,"engine_id":"omnivoice"}')
            self.assertTrue(installation_ready(root, python))
            live.unlink()
            self.assertFalse(installation_ready(root, python))

    def test_old_speech_install_needs_omnivoice_upgrade_without_forcing_workspace_only(self):
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory) / 'installed.json'
            self.assertFalse(engine_upgrade_required(marker))
            for payload, expected in [
                ({'version': 1, 'engine': True}, True),
                ({'version': 1, 'engine': False}, False),
                ({'version': 2, 'engine': True, 'engine_id': 'omnivoice'}, False),
                ({'version': 2, 'engine': True, 'engine_id': 'other-engine'}, True),
                ({'engine': 'true'}, False),
            ]:
                marker.write_text(json.dumps(payload), encoding='utf-8')
                self.assertEqual(engine_upgrade_required(marker), expected)
            marker.write_text('{unfinished', encoding='utf-8')
            self.assertFalse(engine_upgrade_required(marker))

    def test_runtime_probe_accepts_cpu_and_auto_fallback_without_loading_a_model(self):
        torch = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False))
        omnivoice = SimpleNamespace(OmniVoice=object, VoiceClonePrompt=object)
        with patch.dict(sys.modules, {'torch': torch, 'omnivoice': omnivoice}), patch('builtins.print'):
            exec(engine_runtime_probe('cpu', automatic=False), {})
            exec(engine_runtime_probe('cuda', automatic=True), {})
            with self.assertRaisesRegex(AssertionError, 'choose Auto or CPU'):
                exec(engine_runtime_probe('cuda', automatic=False), {})

    def test_runtime_probe_checks_explicit_available_cuda(self):
        torch = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: True))
        omnivoice = SimpleNamespace(OmniVoice=object, VoiceClonePrompt=object)
        with patch.dict(sys.modules, {'torch': torch, 'omnivoice': omnivoice}), patch('builtins.print'):
            exec(engine_runtime_probe('cuda', automatic=False), {})
            torch.version = SimpleNamespace(hip='6.4')
            with self.assertRaisesRegex(AssertionError, 'NVIDIA acceleration unavailable'):
                exec(engine_runtime_probe('cuda', automatic=False), {})

    def test_optional_probe_checks_fp16_operation_on_the_native_device(self):
        tensor = Mock()
        tensor.__add__ = Mock(return_value=SimpleNamespace(cpu=lambda: SimpleNamespace(item=lambda: 2)))
        torch = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: True),
                                version=SimpleNamespace(hip='6.4'), xpu=SimpleNamespace(is_available=lambda: True),
                                float16=object(), ones=Mock(return_value=tensor))
        omnivoice = SimpleNamespace(OmniVoice=object, VoiceClonePrompt=object)
        with patch.dict(sys.modules, {'torch': torch, 'omnivoice': omnivoice}), patch('builtins.print'):
            exec(engine_runtime_probe('rocm', automatic=False), {})
            exec(engine_runtime_probe('xpu', automatic=False), {})
        self.assertEqual(torch.ones.call_args_list, [call(1, device='cuda', dtype=torch.float16), call(1, device='xpu', dtype=torch.float16)])

    def test_failed_optional_runtime_restores_the_verified_predecessor(self):
        setup = installer()
        setup._probe_engine_packages = Mock(side_effect=[None, RuntimeError('Torch has been replaced')])
        setup._install_engine_packages = Mock(side_effect=[RuntimeError('XPU kernel failed'), None])
        with tempfile.TemporaryDirectory() as directory, patch('setup_gui.RUNTIME', Path(directory)), patch('setup_gui.platform.system', return_value='Windows'):
            marker = Path(directory) / 'installed.json'
            marker.write_text(json.dumps({'engine': True, 'engine_id': 'omnivoice', 'device': 'cuda'}))
            device, notice = setup._prepare_engine_packages('xpu')
            # Final success is recorded only by install() after the audio/model steps.
            self.assertIsNone(json.loads(marker.read_text())['engine_id'])
        self.assertEqual(device, 'cuda')
        self.assertIn('verified NVIDIA CUDA', notice)
        self.assertEqual(setup._probe_engine_packages.call_args_list, [call('cuda', exact_pins=True)] * 2)
        self.assertEqual(setup._install_engine_packages.call_args_list, [call('xpu', exact_pins=True), call('cuda', exact_pins=True)])

    def test_failed_optional_runtime_repairs_to_cpu_without_a_verified_predecessor(self):
        setup = installer()
        setup._probe_engine_packages = Mock(side_effect=RuntimeError('CPU runtime absent'))
        setup._install_engine_packages = Mock(side_effect=[RuntimeError('ROCm driver failed'), None])
        with tempfile.TemporaryDirectory() as directory, patch('setup_gui.RUNTIME', Path(directory)):
            device, notice = setup._prepare_engine_packages('rocm')
        self.assertEqual(device, 'cpu')
        self.assertIn('verified CPU', notice)
        self.assertEqual(setup._install_engine_packages.call_args_list, [call('rocm', exact_pins=True), call('cpu', exact_pins=True)])

    def test_cancelled_optional_runtime_leaves_repair_pending_without_installing_fallback(self):
        setup = installer()
        setup._probe_engine_packages = Mock()
        setup._install_engine_packages = Mock(side_effect=Cancelled('Setup was cancelled'))
        with tempfile.TemporaryDirectory() as directory, patch('setup_gui.RUNTIME', Path(directory)):
            with self.assertRaises(Cancelled):
                setup._prepare_engine_packages('xpu')
            marker = json.loads((Path(directory) / 'installed.json').read_text())
        self.assertIsNone(marker['engine_id'])
        setup._probe_engine_packages.assert_not_called()
        setup._install_engine_packages.assert_called_once_with('xpu', exact_pins=True)

    def test_optional_runtime_cpu_recovery_completes_setup_with_accurate_marker(self):
        setup = installer()
        setup.selected_device = 'xpu'
        setup.install_engine = True
        guard = Mock()
        installed = 'uninstalled'
        with tempfile.TemporaryDirectory() as directory, patch('setup_gui.platform.system', return_value='Windows'), patch('setup_gui.platform.machine', return_value='AMD64'):
            root = Path(directory)
            runtime = root / '.runtime'
            runtime.mkdir()
            python = root / 'python'
            python.touch()
            node = root / 'bin' / 'node'
            npm = node.parent / ('node_modules/npm/bin/npm-cli.js' if os.name == 'nt' else '../lib/node_modules/npm/bin/npm-cli.js')
            npm.parent.mkdir(parents=True)
            npm.touch()
            audio_tool = root / 'ffmpeg'
            audio_tool.touch()
            marker = runtime / 'installed.json'
            setup.node = Mock(return_value=node)
            def run(command, env=None):
                nonlocal installed
                guard.close.assert_not_called()
                if 'torch==2.8.0+xpu' in command:
                    self.assertIsNone(json.loads(marker.read_text())['engine_id'])
                    installed = 'xpu'
                if 'torch==2.8.0+cpu' in command:
                    installed = 'cpu'
                if command[1:2] == ['-c']:
                    code = command[2]
                    if 'FP16 device check' in code or '2.8.0+cpu' in code and installed != 'cpu':
                        raise RuntimeError('Accelerator or CPU variant unavailable')
                    if 'get_ffmpeg_exe' in code:
                        return str(audio_tool)
                if 'mymio_heart.prefetch' in command:
                    self.assertEqual(installed, 'cpu')
                    self.assertIsNone(json.loads(marker.read_text())['engine_id'])
                return ''
            setup.run = run
            with patch('setup_gui.ROOT', root), patch('setup_gui.RUNTIME', runtime), patch('setup_gui.PYTHON', python), patch('setup_gui.acquire_install_guard', return_value=guard), patch('setup_gui.check_disk_space'), patch('setup_gui.sys.version_info', (3, 11, 18)):
                setup.install()
            value = json.loads(marker.read_text())
        self.assertEqual((value['engine_id'], value['device']), ('omnivoice', 'cpu'))
        guard.close.assert_called_once()
        events = list(setup.events.queue)
        self.assertEqual(events[-1][0], 'done')
        self.assertIn('verified CPU', events[-1][1])

    def test_pinned_intel_and_amd_install_packages_and_platform_gates(self):
        setup = installer()
        setup.selected_device = 'xpu'
        with patch('setup_gui.platform.system', return_value='Windows'), patch('setup_gui.platform.machine', return_value='AMD64'):
            self.assertEqual(setup.processing_device(), 'xpu')
            self.assertEqual(torch_packages('xpu'), ['torch==2.8.0+xpu', 'torchaudio==2.8.0+xpu', '--index-url', 'https://download.pytorch.org/whl/xpu'])
            setup.selected_device = 'rocm'
            with self.assertRaisesRegex(RuntimeError, 'Vulkan'):
                setup.processing_device()
        with patch('setup_gui.platform.system', return_value='Linux'), patch('setup_gui.platform.machine', return_value='x86_64'):
            self.assertEqual(setup.processing_device(), 'rocm')
            self.assertEqual(torch_packages('rocm'), ['torch==2.8.0+rocm6.4', 'torchaudio==2.8.0+rocm6.4', '--index-url', 'https://download.pytorch.org/whl/rocm6.4'])

    def test_repair_preserves_components_and_defaults_packages_to_auto(self):
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory) / 'installed.json'
            metadata = Path(directory) / 'metadata.json'
            marker.write_text(json.dumps({'engine': True, 'device': 'cpu'}))
            self.assertEqual(installation_preferences(True, marker, metadata), (True, 'auto'))
            marker.write_text(json.dumps({'engine': False, 'device': 'uninstalled'}))
            self.assertEqual(installation_preferences(True, marker, metadata), (False, 'auto'))

    def test_automatic_repair_keeps_optional_runtime_until_cpu_is_explicit(self):
        with tempfile.TemporaryDirectory() as directory, patch('setup_gui.platform.system', return_value='Windows'):
            marker = Path(directory) / 'installed.json'
            metadata = Path(directory) / 'metadata.json'
            marker.write_text(json.dumps({'engine': True, 'device': 'xpu'}))
            metadata.write_text(json.dumps({'processing_settings': {'requested_device': 'auto', 'policy_version': 2}}))
            self.assertEqual(installation_preferences(True, marker, metadata), (True, 'xpu'))
            metadata.write_text(json.dumps({'processing_settings': {'requested_device': 'cpu', 'policy_version': 2}}))
            self.assertEqual(installation_preferences(True, marker, metadata), (True, 'cpu'))

    def test_repair_validates_corrupt_and_unsupported_preferences(self):
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory) / 'installed.json'
            metadata = Path(directory) / 'metadata.json'
            self.assertEqual(installation_preferences(True, marker, metadata), (True, 'auto'))
            marker.write_text('{incomplete')
            self.assertEqual(installation_preferences(True, marker, metadata), (True, 'auto'))
            marker.write_text(json.dumps({'engine': 'false', 'device': 'invalid'}))
            self.assertEqual(installation_preferences(True, marker, metadata), (True, 'auto'))
            marker.write_text(json.dumps({'engine': True, 'device': 'apple'}))
            self.assertEqual(installation_preferences(True, marker, metadata), (True, 'auto'))
            self.assertEqual(installation_preferences(False, marker, metadata), (False, 'auto'))
            marker.write_text(json.dumps({'engine': True, 'device': 'cuda'}))
            self.assertEqual(installation_preferences(True, marker, metadata), (True, 'auto'))

    def test_general_settings_cpu_overrides_old_cuda_package_repair_choice(self):
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory) / 'installed.json'
            metadata = Path(directory) / 'metadata.json'
            marker.write_text(json.dumps({'engine': True, 'device': 'cuda'}))
            metadata.write_text(json.dumps({'processing_settings': {'requested_device': 'cpu', 'policy_version': 2}}))
            self.assertEqual(installation_preferences(True, marker, metadata), (True, 'cpu'))
            metadata.write_text(json.dumps({'processing_settings': {'requested_device': 'mps'}}))
            self.assertEqual(installation_preferences(True, marker, metadata), (True, 'apple'))
            metadata.write_text(json.dumps({'processing_settings': {'requested_device': 'cuda'}}))
            self.assertEqual(installation_preferences(True, marker, metadata), (True, 'cuda'))

    def test_invalid_processing_preferences_do_not_enable_a_device(self):
        with tempfile.TemporaryDirectory() as directory:
            metadata = Path(directory) / 'metadata.json'
            for value in [{}, {'processing_settings': {'requested_device': 'invalid'}}, {'processing_settings': {'requested_device': []}}]:
                metadata.write_text(json.dumps(value))
                self.assertIsNone(processing_preference(metadata))

    def test_previous_forced_cpu_policy_migrates_to_auto_but_new_cpu_is_explicit(self):
        with tempfile.TemporaryDirectory() as directory:
            metadata = Path(directory) / 'metadata.json'
            for version, expected in [(None, 'auto'), (1, 'auto'), (2, 'cpu'), (3, 'cpu')]:
                settings = {'requested_device': 'cpu'}
                if version is not None:
                    settings['policy_version'] = version
                metadata.write_text(json.dumps({'processing_settings': settings}))
                self.assertEqual(processing_preference(metadata), expected)
            metadata.write_text(json.dumps({'processing_settings': {'requested_device': 'auto', 'policy_version': 2}}))
            self.assertEqual(processing_preference(metadata), 'auto')

    @unittest.skipUnless(os.name == 'nt', 'Windows native argument quoting')
    def test_powershell_runtime_probe_can_detect_a_real_python(self):
        script = Path(__file__).with_name('windows.ps1').read_text(encoding='utf-8')
        probe = next(line.strip() for line in script.splitlines() if '$version = & $candidate -c ' in line)
        with tempfile.TemporaryDirectory() as folder:
            check = Path(folder) / 'check.ps1'
            check.write_text('param([string]$candidate)\n' + probe + '\nif ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\nWrite-Output $version\n', encoding='utf-8')
            result = subprocess.run(['powershell.exe', '-NoProfile', '-File', str(check), sys.executable], capture_output=True, text=True, timeout=20, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), f'{sys.version_info.major}.{sys.version_info.minor}')

    def test_full_engine_checks_space_before_large_downloads(self):
        with patch('setup_gui.shutil.disk_usage', return_value=Mock(free=5 * 1024**3)):
            with self.assertRaisesRegex(RuntimeError, '8 GB'):
                check_disk_space(Path('.'), 'cpu')
            check_disk_space(Path('.'), None)

    def test_cuda_staging_needs_more_space_than_cpu(self):
        with patch('setup_gui.shutil.disk_usage', return_value=Mock(free=10 * 1024**3)):
            check_disk_space(Path('.'), 'cpu')
            with self.assertRaisesRegex(RuntimeError, '14 GB'):
                check_disk_space(Path('.'), 'cuda')

    def test_download_is_verified_before_atomic_publish(self):
        setup = installer()
        payload = b"verified download"
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "runtime.zip"
            with patch("setup_gui.urlopen", return_value=io.BytesIO(payload)):
                setup.download("https://example.test/runtime", output, hashlib.sha256(payload).hexdigest())
            self.assertEqual(output.read_bytes(), payload)
            self.assertFalse(output.with_suffix(".zip.part").exists())

    def test_bad_checksum_never_publishes_executable(self):
        setup = installer()
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "runtime.zip"
            with patch("setup_gui.urlopen", side_effect=lambda *args, **kwargs: io.BytesIO(b"bad")), patch("setup_gui.time.sleep"):
                with self.assertRaisesRegex(RuntimeError, "checksum"):
                    setup.download("https://example.test/runtime", output, "0" * 64)
            self.assertFalse(output.exists())
            self.assertFalse(output.with_suffix(".zip.part").exists())

    def test_cancel_prevents_download(self):
        setup = installer()
        setup.cancelled.set()
        with tempfile.TemporaryDirectory() as directory, patch("setup_gui.urlopen") as network:
            with self.assertRaises(Cancelled):
                setup.download("https://example.test/runtime", Path(directory) / "file", "0" * 64)
            network.assert_not_called()

    def test_cuda_package_install_requires_explicit_selection(self):
        setup = installer()
        setup.selected_device = 'cuda'
        setup.run = lambda command: "NVIDIA-SMI 570.86 CUDA Version: 12.8"
        with patch("setup_gui.platform.system", return_value="Windows"), patch("setup_gui.shutil.which", return_value="nvidia-smi"):
            self.assertEqual(setup.processing_device(), "cuda")

    def test_auto_installs_cuda_for_a_supported_nvidia_driver(self):
        setup = installer()
        setup.run = lambda command: 'NVIDIA-SMI 570.86 CUDA Version: 12.8'
        with patch('setup_gui.platform.system', return_value='Windows'), patch('setup_gui.shutil.which', return_value='nvidia-smi'):
            self.assertEqual(setup.processing_device(), 'cuda')

    def test_auto_falls_back_to_cpu_without_supported_nvidia(self):
        setup = installer()
        setup.run = Mock(side_effect=RuntimeError('No NVIDIA device'))
        with patch('setup_gui.platform.system', return_value='Windows'), patch('setup_gui.shutil.which', return_value='nvidia-smi'):
            self.assertEqual(setup.processing_device(), 'cpu')
        setup.run.assert_called_once()

    @unittest.skipUnless(os.name == 'nt', 'Windows NVIDIA driver folders')
    def test_auto_finds_standard_nvidia_folder_without_cuda_path_configuration(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            utility = root / 'NVIDIA Corporation/NVSMI/nvidia-smi.exe'
            utility.parent.mkdir(parents=True)
            utility.touch()
            setup = installer()
            setup.run = Mock(return_value='NVIDIA-SMI 570.86 CUDA Version: 12.8')
            with patch('setup_gui.platform.system', return_value='Windows'), patch('setup_gui.shutil.which', return_value=None), patch.dict('setup_gui.os.environ', {'WINDIR': str(root / 'Windows'), 'ProgramFiles': str(root), 'ProgramW6432': str(root)}):
                self.assertEqual(setup.processing_device(), 'cuda')
            self.assertEqual(setup.run.call_args.args[0], [str(utility)])

    def test_explicit_cpu_does_not_probe_or_enable_the_gpu(self):
        setup = installer()
        setup.selected_device = 'cpu'
        with patch('setup_gui.shutil.which') as detect_hardware:
            self.assertEqual(setup.processing_device(), 'cpu')
        detect_hardware.assert_not_called()

    def test_auto_selects_apple_gpu_on_apple_silicon(self):
        setup = installer()
        with patch('setup_gui.platform.system', return_value='Darwin'), patch('setup_gui.platform.machine', return_value='arm64'):
            self.assertEqual(setup.processing_device(), 'apple')
        with patch('setup_gui.platform.system', return_value='Darwin'), patch('setup_gui.platform.machine', return_value='x86_64'):
            self.assertEqual(setup.processing_device(), 'cpu')

    def test_cuda_package_selection_rejects_older_driver(self):
        setup = installer()
        setup.run = lambda command: "NVIDIA-SMI 535 CUDA Version: 12.2"
        with patch("setup_gui.platform.system", return_value="Windows"), patch("setup_gui.shutil.which", return_value="nvidia-smi"):
            self.assertEqual(setup.processing_device(), "cpu")
            setup.selected_device = "cuda"
            with self.assertRaisesRegex(RuntimeError, "driver"):
                setup.processing_device()

    def test_runtime_data_stays_local(self):
        env = runtime_env()
        self.assertTrue(env["HF_HOME"].endswith(str(Path("data/huggingface"))))
        self.assertTrue(env["MYMIO_DATA_DIR"].endswith("data"))

    def test_runtime_cannot_import_an_unrelated_checkout_or_redirect_pip(self):
        with tempfile.TemporaryDirectory() as directory:
            old = Path(directory) / 'old copy'
            old.mkdir()
            (old / 'yap_foreign_probe.py').write_text('stale = True')
            foreign = {'PYTHONPATH': str(old), 'PIP_TARGET': str(old)}
            with patch.dict(os.environ, foreign):
                env = runtime_env()
                result = subprocess.run([
                    sys.executable, '-B', '-c',
                    'import importlib.util, os; print(importlib.util.find_spec("yap_foreign_probe"), os.getenv("PIP_TARGET"))'
                ], cwd=directory, env=env, capture_output=True, text=True, timeout=15)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), 'None None')
                self.assertEqual(os.environ['PYTHONPATH'], str(old))

    def test_runtime_overrides_legacy_io_encoding_without_changing_parent(self):
        inherited = {'PYTHONUTF8': '0', 'PYTHONIOENCODING': 'cp1252:strict'}
        with patch.dict(os.environ, inherited):
            env = runtime_env()
            self.assertEqual(env['PYTHONUTF8'], '1')
            self.assertEqual(env['PYTHONIOENCODING'], 'utf-8:backslashreplace')
            for key, value in inherited.items():
                self.assertEqual(os.environ[key], value)

    def test_redirected_runtime_child_preserves_multilingual_speech_and_paths(self):
        speech = 'Cześć, dziękuję! Zażółć gęślą jaźń. Svenska: sjö. Français: cœur. 😀'
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / 'Mymio głos – źródło'
            data = root / 'data'
            data.mkdir(parents=True)
            (data / 'metadata.json').write_text(json.dumps({'processing_settings': {'requested_device': 'cuda'}}), encoding='utf-8')
            script = (
                'import os, sys; from pathlib import Path; '
                'assert sys.flags.utf8_mode == 1; '
                'assert os.environ["MYMIO_DEVICE"] == "cuda"; '
                f'text = {ascii(speech)}; '
                'Path(os.environ["MYMIO_DATA_DIR"], "speech.txt").write_text(text); '
                'print(text); print(text, file=sys.stderr); '
                'print(os.environ["MYMIO_DATA_DIR"])'
            )
            with patch('setup_gui.ROOT', root), patch('setup_gui.RUNTIME', root), patch.dict(os.environ, {'PYTHONUTF8': '0', 'PYTHONIOENCODING': 'cp1252:strict'}):
                result = subprocess.run([sys.executable, '-c', script], cwd=root, env=runtime_env(), capture_output=True, timeout=20, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            self.assertEqual(result.returncode, 0, result.stderr.decode('utf-8', errors='replace'))
            self.assertEqual(result.stdout.decode('utf-8').splitlines(), [speech, str(data)])
            self.assertEqual(result.stderr.decode('utf-8').splitlines(), [speech])
            self.assertEqual((data / 'speech.txt').read_bytes(), speech.encode('utf-8'))

    @unittest.skipUnless(os.name == 'nt', 'Windows GUI launcher output redirection')
    def test_windows_launcher_encoding_reaches_first_hidden_python_process(self):
        launcher = Path(__file__).with_name('windows.ps1').read_text(encoding='utf-8')
        startup = launcher.split('Add-Type -AssemblyName System.Windows.Forms', 1)[0]
        encoding_lines = [line for line in startup.splitlines() if line.startswith('$env:PYTHON')]
        self.assertEqual(len(encoding_lines), 2, 'Set Python encoding before launching any interpreter')
        speech = 'Dziękuję za wiadomość! Åäö, èéê, ñ, ß.'
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            probe = root / 'probe.py'
            probe.write_text(f'import sys\nassert sys.flags.utf8_mode == 1\nprint({ascii(speech)})\nprint({ascii(speech)}, file=sys.stderr)\n', encoding='ascii')
            check = root / 'check.ps1'
            check.write_text(
                'param([string]$python, [string]$probe, [string]$output, [string]$errorLog)\n'
                + '\n'.join(encoding_lines)
                + '\n$child = Start-Process -FilePath $python -ArgumentList @("`"$probe`"") -WindowStyle Hidden -RedirectStandardOutput $output -RedirectStandardError $errorLog -Wait -PassThru\nexit $child.ExitCode\n',
                encoding='utf-8',
            )
            output, error_log = root / 'stdout.log', root / 'stderr.log'
            python = Path(sys.executable).with_name('pythonw.exe')
            if not python.exists():
                python = Path(sys.executable)
            with patch.dict(os.environ, {'PYTHONUTF8': '0', 'PYTHONIOENCODING': 'cp1252:strict'}):
                result = subprocess.run(['powershell.exe', '-NoProfile', '-File', str(check), str(python), str(probe), str(output), str(error_log)], capture_output=True, timeout=20, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            self.assertEqual(result.returncode, 0, result.stderr.decode('utf-8', errors='replace'))
            self.assertEqual(output.read_text(encoding='utf-8').strip(), speech)
            self.assertEqual(error_log.read_text(encoding='utf-8').strip(), speech)

    def test_saved_apple_runtime_preference_survives_inherited_cpu(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'data').mkdir()
            (root / 'data/metadata.json').write_text(json.dumps({'processing_settings': {'requested_device': 'mps'}}))
            with patch("setup_gui.ROOT", root), patch("setup_gui.RUNTIME", root), patch.dict("setup_gui.os.environ", {'MYMIO_DEVICE': 'cpu'}, clear=True):
                self.assertEqual(runtime_env()["MYMIO_DEVICE"], "mps")

    def test_saved_cpu_overrides_legacy_cuda_packages_and_environment(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'data').mkdir()
            (root / "installed.json").write_text(json.dumps({"device": "cuda"}))
            (root / 'data/metadata.json').write_text(json.dumps({'processing_settings': {'requested_device': 'cpu', 'policy_version': 2}}))
            with patch("setup_gui.ROOT", root), patch("setup_gui.RUNTIME", root), patch.dict("setup_gui.os.environ", {"MYMIO_DEVICE": "cuda"}, clear=True):
                self.assertEqual(runtime_env()["MYMIO_DEVICE"], "cpu")

    def test_corrupt_marker_does_not_prevent_repair(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "installed.json").write_text("{incomplete")
            with patch("setup_gui.ROOT", root), patch("setup_gui.RUNTIME", root), patch.dict("setup_gui.os.environ", {'MYMIO_DEVICE': 'cuda'}, clear=True):
                self.assertEqual(runtime_env()["MYMIO_DEVICE"], 'auto')

    def test_cpu_repair_selects_exact_cpu_variant(self):
        with patch("setup_gui.platform.system", return_value="Windows"):
            packages = torch_packages("cpu")
        self.assertIn("torch==2.8.0+cpu", packages)
        self.assertIn("torchaudio==2.8.0+cpu", packages)
        self.assertEqual(packages[-1], "https://download.pytorch.org/whl/cpu")

    def test_cuda_repair_selects_exact_cuda_variant(self):
        with patch("setup_gui.platform.system", return_value="Windows"):
            packages = torch_packages("cuda")
        self.assertIn("torch==2.8.0+cu128", packages)
        self.assertIn("torchaudio==2.8.0+cu128", packages)
        self.assertEqual(packages[-1], "https://download.pytorch.org/whl/cu128")

    def test_mac_uses_combined_cpu_mps_wheel(self):
        with patch("setup_gui.platform.system", return_value="Darwin"):
            self.assertEqual(torch_packages("apple"), ["torch==2.8.0", "torchaudio==2.8.0"])

    def test_stopping_finished_child_does_not_signal_any_pid(self):
        process = Mock()
        process.poll.return_value = 0
        with patch("setup_gui.subprocess.run") as signal_process:
            stop_process_tree(process)
        signal_process.assert_not_called()
        process.kill.assert_not_called()

    def test_windows_stops_only_own_process_tree(self):
        process = Mock(pid=12345)
        process.poll.return_value = None
        with patch("setup_gui.os.name", "nt"), patch("setup_gui.subprocess.run") as signal_process:
            stop_process_tree(process)
        self.assertEqual(signal_process.call_args.args[0], ["taskkill.exe", "/PID", "12345", "/T", "/F"])
        process.wait.assert_called_once_with(timeout=5)

    def test_health_rejects_unrelated_json_service(self):
        response = io.BytesIO(b'{"status":"ok"}')
        response.status = 200
        with patch("tray.urlopen", return_value=response):
            self.assertFalse(healthy())

    def test_health_accepts_heart_contract(self):
        response = io.BytesIO(b'{"status":"ok","version":"0.1.0","engine_available":false,"training_available":false}')
        response.status = 200
        with patch("tray.urlopen", return_value=response):
            self.assertTrue(healthy())


if __name__ == "__main__":
    unittest.main()

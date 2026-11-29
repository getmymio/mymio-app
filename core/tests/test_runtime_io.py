"""Windows ANSI logs must never abort multilingual native speech generation."""
import io
import os
from pathlib import Path
import subprocess
import sys
import textwrap

import pytest

from mymio_heart.runtime_io import configure_unicode_output


def test_existing_ansi_output_becomes_utf8_without_changing_speech(monkeypatch):
    output_bytes, error_bytes = io.BytesIO(), io.BytesIO()
    output = io.TextIOWrapper(output_bytes, encoding="cp1252", errors="strict", newline="\n")
    error = io.TextIOWrapper(error_bytes, encoding="cp1252", errors="strict", newline="\n")
    with monkeypatch.context() as patch:
        patch.setattr(sys, "stdout", output)
        patch.setattr(sys, "stderr", error)
        configure_unicode_output()
        print("Dziękuję. Zażółć gęślą jaźń. Svenska: hej! Français: ça va. 🙂", flush=True)
        print("Błąd: żółw 🦉", file=sys.stderr, flush=True)
    assert output_bytes.getvalue().decode("utf-8") == "Dziękuję. Zażółć gęślą jaźń. Svenska: hej! Français: ça va. 🙂\n"
    assert error_bytes.getvalue().decode("utf-8") == "Błąd: żółw 🦉\n"


@pytest.mark.parametrize("stream", [None, io.StringIO(), "closed", "managed"])
def test_absent_closed_and_embedded_output_does_not_prevent_startup(monkeypatch, stream):
    if stream == "closed":
        stream = io.TextIOWrapper(io.BytesIO(), encoding="cp1252")
        stream.close()
    elif stream == "managed":
        class ManagedStream:
            def reconfigure(self, **kwargs):
                raise OSError("Managed by the host")
        stream = ManagedStream()
    with monkeypatch.context() as patch:
        patch.setattr(sys, "stdout", stream)
        patch.setattr(sys, "stderr", None)
        configure_unicode_output()


def test_service_startup_repairs_legacy_logs_before_native_synthesis(tmp_path):
    """Real redirected interpreter + HTTP route, including a styled response.

    Only model computation is substituted: diagnostic prints follow the native
    OmniVoice diagnostic pattern and all scheduling, PCM conversion, WAV serving and API handling
    run normally. PYTHONIOENCODING deliberately reproduces the broken launcher.
    """
    script = textwrap.dedent('''
        import io
        import sys
        import wave
        from pathlib import Path
        from fastapi.testclient import TestClient
        from mymio_heart.app import create_app

        assert sys.stdout.encoding == 'cp1252'
        transcript = 'Dziękuję za wsparcie. Zażółć gęślą jaźń.'
        text = 'Cześć, świecie! 🙂'
        calls = []
        class Model:
            device = 'cpu'
            def generate(self, **kwargs):
                assert kwargs['ref_text'] == transcript
                assert kwargs['text'] == text
                print('\\nref_text  ', kwargs['ref_text'])
                print('gen_text 0', kwargs['text'])
                print('Ładowanie głosu 🦉', file=sys.stderr)
                calls.append(kwargs['text'])
                return [0.25, -0.25] * 1200, 24000

        from mymio_heart import omnivoice_runtime
        def native_adapter(model, reference, text, speed, store, controls, *, cancelled=None):
            return model.generate(ref_audio=reference['path'], ref_text=reference['transcript'], text=text, speed=speed, **controls)
        omnivoice_runtime.generate_audio = native_adapter

        with TestClient(create_app(Path(sys.argv[1]))) as client:
            assert sys.stdout.encoding == 'utf-8'
            assert sys.stderr.encoding == 'utf-8'
            engine = client.app.state.engine
            engine.store.data['alignment_enabled'] = False
            engine.validate = lambda *_: ({}, {'path': 'sample.wav', 'transcript': transcript})
            engine._load = lambda _: Model()
            for styled in (False, True):
                payload = {'text': text, 'reference_id': 'sample', 'checkpoint_id': 'polish'}
                if styled:
                    payload['segments'] = [{'text': text, 'reference_id': 'sample', 'emotion': 'happy'}]
                response = client.post('/api/synthesize', json=payload)
                assert response.status_code == 200, response.text
                result = response.json()
                served = client.get(result['audio_url'])
                assert served.status_code == 200
                with wave.open(io.BytesIO(served.content)) as audio:
                    assert audio.getnframes() == 2400
                    assert audio.getframerate() == 24000
                    assert audio.readframes(1) != b'\\x00\\x00'
            assert len(calls) == 2
    ''')
    env = dict(os.environ, PYTHONIOENCODING="cp1252:strict", PYTHONUTF8="0")
    core = Path(__file__).resolve().parents[1]
    env["PYTHONPATH"] = str(core)
    completed = subprocess.run([sys.executable, "-c", script, str(tmp_path)], cwd=core,
                               env=env, capture_output=True, timeout=90)
    assert completed.returncode == 0, completed.stderr.decode("utf-8", errors="replace")
    assert "ref_text   Dziękuję za wsparcie." in completed.stdout.decode("utf-8")
    assert "gen_text 0 Cześć, świecie! 🙂" in completed.stdout.decode("utf-8")
    assert "Ładowanie głosu 🦉" in completed.stderr.decode("utf-8")

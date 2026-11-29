import asyncio
from pathlib import Path
import sys
import threading
from types import SimpleNamespace

import pytest

from mymio_heart import studio_voice_detector as detector
from mymio_heart.studio_voice_detector_worker import matches_command


def heard(text, logprob=-.34, silence=.12):
    return SimpleNamespace(text=text, avg_logprob=logprob, no_speech_prob=silence)


def test_requires_entire_utterance_and_acoustic_evidence():
    assert matches_command([heard(' RECORD '), heard('Video!')])
    assert matches_command([heard('Please record video.')])
    assert matches_command([heard('Record video, please.')])
    for phrase in ('Do not record video', 'How do I record video?', 'Record videos', 'Record audio',
                   'He said record video', 'Record video settings', 'Recorded video', 'Reward video'):
        assert not matches_command([heard(phrase)])
    assert not matches_command([heard('record video', logprob=-1.3)])
    assert not matches_command([heard('record video', silence=.98)])
    assert not matches_command([])


def test_runtime_and_model_setup_are_independent(tmp_path, monkeypatch):
    store = SimpleNamespace(root=tmp_path)
    models = {'whisper-small', 'whisper-base'}
    monkeypatch.setattr(detector, 'runtime_installed', lambda store: False)
    monkeypatch.setattr(detector, 'model_ready', lambda root, name, verify_hash: verify_hash and name in models)
    assert detector.detector_status(store) == {'ready': False, 'model_id': 'whisper-base', 'install_model_ids': []}
    models.add('whisper-tiny')
    monkeypatch.setattr(detector, 'runtime_installed', lambda store: True)
    assert detector.detector_status(store) == {'ready': True, 'model_id': 'whisper-tiny', 'install_model_ids': []}
    models.clear()
    assert detector.detector_status(store) == {'ready': False, 'model_id': None, 'install_model_ids':['whisper-tiny']}


@pytest.mark.parametrize('during_start', [True, False])
def test_disarm_interrupts_startup_or_pending_decode_and_releases_child(tmp_path, monkeypatch, during_start):
    from mymio_heart.owned_native_process import spawn_owned

    launched = threading.Event()
    children = []
    def launch(command, **opts):
        worker = 'import time;time.sleep(60)' if during_start else (
            "import sys,time;sys.stdout.buffer.write(b'R');sys.stdout.buffer.flush();sys.stdin.buffer.read(4);time.sleep(60)")
        child, job = spawn_owned([sys.executable, '-I', '-u', '-c', worker], **opts)
        children.append(child)
        launched.set()
        return child, job
    monkeypatch.setattr(detector, 'spawn_owned', launch)
    monkeypatch.setattr(detector, 'detector_status', lambda _: {'ready':True, 'model_id':'whisper-tiny'})
    monkeypatch.setattr(detector, 'runtime_python', lambda _: Path(sys.executable))
    monkeypatch.setattr(detector, 'threads_for', lambda *a, **kw: 1)
    async def exercise():
        recognizer = detector.VoiceDetector(SimpleNamespace(root=tmp_path))
        if during_start:
            pending = asyncio.create_task(recognizer.start())
            assert await asyncio.to_thread(launched.wait, 3)
        else:
            assert await recognizer.start() == 'whisper-tiny'
            assert await recognizer.detect(b'') is False
            assert await recognizer.detect(bytes(detector.MAX_PCM_BYTES + 2)) is False
            pending = asyncio.create_task(recognizer.detect(bytes(detector.MAX_PCM_BYTES)))
            await asyncio.sleep(.02)
        await asyncio.wait_for(recognizer.close(), 3)
        with pytest.raises((OSError, RuntimeError, ValueError)):
            await asyncio.wait_for(pending, 3)
        assert len(children)==1 and children[0].poll() is not None
        await recognizer.close()
    asyncio.run(exercise())

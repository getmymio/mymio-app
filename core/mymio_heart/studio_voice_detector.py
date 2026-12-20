"""One opt-in local command recognizer, released as soon as its listener disarms."""
import asyncio
from contextlib import suppress
import json
import os
from pathlib import Path
import struct
import subprocess
import threading

from .audio_hardware import threads_for, worker_environment
from .owned_native_process import spawn_owned
from .request_receipts import owned_thread
from .studio_voice_detector_worker import MAX_PCM_BYTES, MIN_PCM_BYTES
from .voice_import_models import model_directory, model_ready
from .voice_import_runtime import runtime_installed, runtime_python


def detector_status(store):
    model_id = next((key for key in ('whisper-tiny', 'whisper-base', 'whisper-small')
                     if model_ready(store.root, key, verify_hash=True)), None)
    return {'ready': bool(model_id and runtime_installed(store)), 'model_id': model_id,
            'install_model_ids': [] if model_id else ['whisper-tiny']}


class VoiceDetector:
    def __init__(self, store, *, phrase='record video', language=None):
        self.store = store
        self.phrase = phrase
        self.language = language
        self.model_id = None
        self._ready = False
        self._closed = False
        self._process = None
        self._job = None
        self._state = threading.Lock()
        self._recognizing = asyncio.Lock()

    def _spawn(self):
        status = detector_status(self.store)
        if not status['ready']:
            raise RuntimeError('Set up local speech recognition before arming the voice trigger.')
        model = status['model_id']
        threads = threads_for(self.store, import_limit=2)
        command = [runtime_python(self.store), '-I', '-u', Path(__file__).with_name('studio_voice_detector_worker.py'),
                   model_directory(self.store.root, model), str(threads)]
        command.extend((self.phrase,) if self.phrase is not None else ('--text', self.language or ''))
        env = {**os.environ, **worker_environment(threads), 'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1'}
        with self._state:
            if self._closed or self._process is not None:
                raise RuntimeError('Arm a new voice trigger session.')
            self._process, self._job = spawn_owned(command, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                                   stderr=subprocess.DEVNULL,
                                                   creationflags=getattr(subprocess, 'BELOW_NORMAL_PRIORITY_CLASS', 0))
            self.model_id = model
            return self._process

    async def start(self):
        try:
            # Works on Windows' selector event loop as well as Proactor/Unix.
            process = await owned_thread(self._spawn)
            ready = await asyncio.wait_for(asyncio.to_thread(process.stdout.read, 1), 35)
            if ready != b'R' or self._closed:
                raise RuntimeError('The local recognizer could not start. Repair the media tools and arm again.')
            self._ready = True
            return self.model_id
        except TimeoutError as error:
            await self.close()
            raise RuntimeError('The local voice recognizer took too long to start. Close an unused app and arm again.') from error
        except BaseException:
            await self.close()
            raise

    async def detect(self, pcm):
        if len(pcm) % 2 or not MIN_PCM_BYTES <= len(pcm) <= MAX_PCM_BYTES:
            return False if self.phrase is not None else {'text': '', 'confidence': False}
        if self._recognizing.locked():
            raise RuntimeError('The voice trigger is already checking an utterance.')
        async with self._recognizing:
            process = self._process
            if self._closed or not self._ready or process is None:
                raise RuntimeError('Arm the voice trigger before checking speech.')

            def exchange():
                process.stdin.write(struct.pack('<I', len(pcm)))
                process.stdin.write(pcm)
                process.stdin.flush()
                if self.phrase is not None:
                    return process.stdout.read(1)
                size = process.stdout.read(4)
                if len(size) != 4 or not 1 <= (size := struct.unpack('<I', size)[0]) <= 2048:
                    raise RuntimeError('The local speech recognizer returned an unreadable caption.')
                return json.loads(process.stdout.read(size))

            try:
                result = await asyncio.wait_for(asyncio.to_thread(exchange), 12)
                if self.phrase is None:
                    return result
                if result not in (b'0', b'1'):
                    raise RuntimeError('The voice recognizer stopped. Arm the voice trigger again.')
                return result == b'1' and not self._closed
            except TimeoutError as error:
                await self.close()
                raise RuntimeError('The local voice recognizer stopped responding. Arm the voice trigger again.') from error
            except BaseException:
                # A late result from a failed/cancelled request must never be consumed as the next phrase.
                await self.close()
                raise

    def _stop(self):
        with self._state:
            self._closed = True
            self._ready = False
            process, job = self._process, self._job
            self._process = self._job = None
        if process is None:
            return
        try:
            if job is not None:
                job.close()  # Windows venv executable and its inference subprocess.
            elif process.poll() is None:
                process.kill()
            process.wait(timeout=5)
        finally:
            # A concurrent disarm can interrupt a buffered pipe write.
            with suppress(OSError):
                process.stdin.close()
            with suppress(OSError):
                process.stdout.close()

    async def close(self):
        await owned_thread(self._stop)

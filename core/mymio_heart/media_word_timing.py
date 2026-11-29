"""Use the explicitly installed media recognizer for optional voice word timing."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import subprocess
import sys


def available(store):
    from .voice_import_models import model_ready
    from .voice_import_runtime import _receipt
    return bool(_receipt(store)) and model_ready(store.root, "whisper-base", verify_hash=True)


def model_path(store):
    from .voice_import_models import model_directory
    return model_directory(store.root, "whisper-base")


class MediaWordTiming:
    """One offline CPU worker, serialized and evicted by the existing alignment owner."""
    def __init__(self, store, threads):
        from .audio_hardware import worker_environment
        from .owned_native_process import spawn_owned
        from .voice_import_runtime import _env, runtime_python
        env = {**_env(), **worker_environment(threads), "HF_HUB_OFFLINE": "1", "TOKENIZERS_PARALLELISM": "false"}
        self.process, self.job = spawn_owned(
            [str(runtime_python(store)), "-I", "-u", str(Path(__file__).resolve()), str(model_path(store).resolve()), str(threads)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
        self.reader = ThreadPoolExecutor(max_workers=1, thread_name_prefix="caption-response")

    def chunks(self, path, language, duration):
        request = json.dumps({"path": str(Path(path).resolve()), "language": language}).encode("utf-8") + b"\n"
        if len(request) > 16384:
            raise ValueError("The local caption request is too long.")
        self.process.stdin.write(request)
        self.process.stdin.flush()
        packet = self.reader.submit(self.process.stdout.readline, 512 * 1024 + 1).result(
            timeout=max(45, min(180, 30 + 1.5 * duration)))
        if not packet.endswith(b"\n") or len(packet) > 512 * 1024:
            raise ValueError("The local media recognizer returned an incomplete result.")
        chunks = json.loads(packet)
        if not isinstance(chunks, list):
            raise ValueError("The local media recognizer could not align this recording.")
        return chunks

    def close(self):
        if self.job is not None:
            self.job.close()
        if self.process.poll() is None:
            self.process.kill()
        self.process.wait(timeout=5)
        self.reader.shutdown(wait=True, cancel_futures=True)
        self.process.stdout.close()
        self.process.stdin.close()


def worker(folder, threads):
    from math import gcd
    import soundfile as sf
    from faster_whisper import WhisperModel
    from scipy.signal import resample_poly
    model = WhisperModel(folder, device="cpu", compute_type="int8", cpu_threads=threads, local_files_only=True)
    while packet := sys.stdin.buffer.readline(16385):
        if len(packet) > 16384 or not packet.endswith(b"\n"):
            return
        try:
            request = json.loads(packet)
            with sf.SoundFile(request["path"]) as source:
                if not 0 < len(source) <= 300 * source.samplerate or source.channels != 1:
                    raise ValueError("Expected generated mono speech.")
                samples = source.read(dtype="float32")
                rate = source.samplerate
            if rate != 16000:
                divisor = gcd(rate, 16000)
                samples = resample_poly(samples, 16000 // divisor, rate // divisor)
            segments, _ = model.transcribe(samples, language=request["language"], beam_size=3,
                                           word_timestamps=True, condition_on_previous_text=False)
            chunks = [{"text": w.word, "timestamp": [w.start, w.end]} for s in segments for w in s.words or []]
            output = json.dumps(chunks, ensure_ascii=True, allow_nan=False).encode("ascii")
        except Exception:
            output = b"null"
        sys.stdout.buffer.write((output if len(output) < 512 * 1024 else b"null") + b"\n")
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    worker(sys.argv[1], int(sys.argv[2]))

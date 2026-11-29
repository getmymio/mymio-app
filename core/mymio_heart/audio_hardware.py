"""CPU budget and runtime capabilities for the local audio-analysis workers."""
from __future__ import annotations

import os


DEFAULT_THREADS = 2
TINY_CAPTION_THREADS = 4
MAX_THREADS = 8
CAPTION_ACCELERATORS = {'cuda': 'NVIDIA CUDA', 'rocm': 'AMD ROCm', 'xpu': 'Intel XPU'}


def cpu_count() -> int:
    # Newer Python can see the current process' allowed CPU set directly.
    return max(1, getattr(os, 'process_cpu_count', os.cpu_count)() or 1)


def worker_threads(value=None) -> int:
    choice = value if type(value) is int and 1 <= value <= MAX_THREADS else DEFAULT_THREADS
    return min(choice, cpu_count())


def requested_threads(store) -> int:
    from .model_memory import memory_settings
    return memory_settings(store).get('audio_cpu_threads', 0)


def caption_preference(store) -> str:
    from .model_memory import memory_settings
    return memory_settings(store).get('caption_device', 'cpu')


def caption_target(store) -> str:
    if caption_preference(store) == 'auto':
        from .engine import runtime_capabilities
        try:
            options = runtime_capabilities('auto')
        except (ImportError, OSError, RuntimeError):
            return 'cpu'
        return next((device for device in CAPTION_ACCELERATORS if options.get(f'{device}_available')), 'cpu')
    return 'cpu'


def threads_for(store, *, import_limit=None, default=DEFAULT_THREADS) -> int:
    """An explicit workspace budget caps, or supplies, a job's thread choice."""
    budget = requested_threads(store)
    if import_limit is None:
        return worker_threads(budget or default)
    threads = worker_threads(import_limit)
    return min(threads, budget) if budget else threads


def worker_environment(threads: int) -> dict[str, str]:
    value = str(threads)
    return {
        'OMP_NUM_THREADS': value,
        'OPENBLAS_NUM_THREADS': value,
        'MKL_NUM_THREADS': value,
    }


def status(store) -> dict:
    """Read preferences and installation receipt without loading model runtimes."""
    from .voice_import_runtime import runtime_installed
    from .alignment import recognizer_status

    preference = caption_preference(store)
    recognizer = recognizer_status(store)
    media = store.data.get('alignment_backend') == 'media-base'
    actual, target = recognizer.get('device'), recognizer.get('target_device')
    if media:
        caption_message = 'Whisper Base uses the media CPU worker. The GPU choice applies to Whisper Tiny word timing.'
    elif actual == 'cpu' and target in CAPTION_ACCELERATORS:
        caption_message = f'{CAPTION_ACCELERATORS[target]} could not finish word timing. Whisper Tiny switched to CPU. Choose CPU to keep this route, or restart Mymio after checking the GPU driver and runtime.'
    elif actual == 'cpu' and preference == 'auto':
        caption_message = ('Whisper Tiny used CPU. This installation did not detect a compatible PyTorch GPU. '
                           'Check your driver and PyTorch CUDA, ROCm or XPU build to try GPU word timing.')
    elif actual in CAPTION_ACCELERATORS:
        caption_message = f'Whisper Tiny is using {CAPTION_ACCELERATORS[actual]}. A failed GPU attempt will retry on CPU.'
    elif preference == 'auto':
        caption_message = ('Whisper Tiny tries a compatible NVIDIA CUDA, AMD ROCm or Intel XPU runtime. It uses CPU when no accelerator is available or word timing fails on the GPU.')
    else:
        caption_message = 'Whisper Tiny uses CPU so your GPU is available for speech, OBS or games.'

    return {
        'device': 'cpu',
        'cpu_only': True,
        'requested_cpu_threads': requested_threads(store),
        'effective_cpu_threads': threads_for(store),
        'caption_cpu_threads': threads_for(store, default=TINY_CAPTION_THREADS),
        'caption_device': preference,
        'caption_effective_device': actual,
        'caption_message': caption_message,
        'cpu_count': cpu_count(),
        'media_tools_installed': runtime_installed(store),
        'models': [
            {'id': 'caption-whisper-tiny', 'name': 'Whisper Tiny word timing', 'runtime': 'PyTorch CPU or compatible GPU'},
            {'id': 'media-whisper', 'name': 'Whisper Tiny, Base and Small transcription and Whisper Base word timing', 'runtime': 'CTranslate2 CPU INT8'},
            {'id': 'audio-detection', 'name': 'Silero VAD, YAMNet and Pyannote segmentation', 'runtime': 'ONNX Runtime CPU'},
            {'id': 'speaker-enhancement', 'name': 'TitaNet speaker checks and DPDFNet speech enhancement', 'runtime': 'sherpa-onnx CPU'},
        ],
        'message': ('Audio analysis runs on AMD and Intel CPUs. Automatic uses up to four threads for Whisper Tiny word timing and up to two for '
                    'Whisper Base word timing, detailed audio review and speaker checks. Media imports can choose their own limit. '
                    'A custom workspace budget caps the import limit and applies to new jobs.'),
        'gpu_message': ('The media import and Audio Review workers run on CPU for AMD, Intel and NVIDIA systems. Use Whisper Tiny for a faster import, '
                        'Quick checks in Audio Review, or disable precise word timing if your stream needs more CPU headroom.'),
    }

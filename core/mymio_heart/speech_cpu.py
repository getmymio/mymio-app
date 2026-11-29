"""CPU worker thread controls shared with the native OmniVoice adapter."""
from __future__ import annotations

from contextlib import contextmanager
import logging
import os

_log = logging.getLogger(__name__)


def requested_mode(store) -> str:
    from .model_memory import memory_settings
    return memory_settings(store).get('speech_cpu_mode', 'auto')


def requested_threads(store) -> int:
    from .model_memory import memory_settings
    return memory_settings(store).get('speech_cpu_threads', 0)


def quantize_llm(model, torch) -> int:
    """Quantize only an owned CPU inference instance, never files/the codec.

    Keep this opt-in: unlike skipping unused diffusion caches, lower-precision
    linear layers can change the generated voice. Unsupported runtimes must
    explain how to recover rather than claim INT8 while using FP32.
    """
    import warnings
    try:
        if str(torch.backends.quantized.engine) == 'none':
            raise ValueError('No quantized CPU backend')
        with warnings.catch_warnings():
            warnings.simplefilter('ignore', DeprecationWarning)
            model.llm = torch.ao.quantization.quantize_dynamic(
                model.llm, {torch.nn.Linear}, dtype=torch.qint8, inplace=True)
        count = sum(isinstance(layer, torch.ao.nn.quantized.dynamic.Linear) for layer in model.llm.modules())
        if not count:
            raise ValueError('No supported CPU linear layers')
        return count
    except (AttributeError, OSError, RuntimeError, ValueError, NotImplementedError) as error:
        raise ValueError('Faster INT8 speech is not supported by this runtime. Choose Full precision in Settings → Performance, then generate again.') from error


def _thread_count(torch) -> int | None:
    probe = getattr(torch, 'get_num_threads', None)
    if callable(probe):
        try:
            value = probe()
            if type(value) is int and value > 0:
                return value
        except (OSError, RuntimeError, TypeError, ValueError):
            pass
    return None


@contextmanager
def _cpu_threads(torch, requested: int):
    """Scope an explicit intra-op preference to the owned native CPU worker.

    Automatic never calls a setter. Optional unavailable controls keep the
    runtime's current thread count. A successful or partially failed attempt
    is restored even if generation/fallback raises; restoration failure must
    be surfaced instead of pretending the process was left unchanged.
    """
    previous, setter = _thread_count(torch), getattr(torch, 'set_num_threads', None)
    target = None
    if requested and previous is not None and callable(setter):
        try:
            count = os.cpu_count()
            if type(count) is int and count > 0:
                target = min(requested, count)
        except (OSError, RuntimeError):
            pass
    attempted = target is not None and target != previous

    def restore():
        try:
            setter(previous)
        except (OSError, RuntimeError, TypeError, ValueError) as error:
            raise RuntimeError('CPU speech thread settings could not be restored. Restart Mymio or choose Automatic speech CPU threads.') from error

    if attempted:
        try:
            setter(target)
        except (OSError, RuntimeError, TypeError, ValueError):
            restore()
            attempted = False
            _log.warning('This runtime could not apply the requested speech CPU threads; its original thread count is kept.', exc_info=True)
    try:
        yield _thread_count(torch)
    finally:
        if attempted:
            restore()


def idle_status(store) -> dict:
    """Status is lazy and never imports Torch or initializes an accelerator."""
    chosen = requested_mode(store)
    return {'requested_mode': chosen, 'mode': 'pending' if chosen == 'int8' else 'fp32',
            'requested_threads': requested_threads(store), 'effective_threads': None,
            'hardware_supported': None, 'fallback': False,
            'message': ('Faster INT8 CPU speech will be applied when the next speech model loads. Lower precision can change pronunciation and voice matching.' if chosen == 'int8' else
                        'OmniVoice uses full precision on CPU with native SDPA attention. Automatic skips unused padded transformer positions when supported; Compatibility keeps the original layout. Automatic selects up to eight CPU threads when speech starts.')}


def model_status(model, store) -> dict:
    if model is not None and str(getattr(model, 'device', '')).split(':', 1)[0] in ('cuda', 'xpu', 'mps'):
        return {'requested_mode': requested_mode(store), 'mode': 'inactive', 'hardware_supported': None, 'fallback': False,
                'requested_threads': requested_threads(store), 'effective_threads': None,
                'message': 'CPU thread settings apply only to CPU speech. GPU processing keeps its native settings.'}
    status = getattr(model, '_mymio_cpu_sampler', None)
    return status() if callable(status) else idle_status(store)

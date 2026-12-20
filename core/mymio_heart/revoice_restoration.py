"""Restore the center of nearly mono dialogue with the installed Apollo model."""

from __future__ import annotations

import importlib.util
import logging
import os
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory

import numpy as np
import soundfile as sf


RATE = 48_000
OVERALL_SIDE_RATIO = 10 ** (-30 / 10)
WINDOW_SIDE_RATIO = 10 ** (-24 / 10)
QUIET_SIDE_ENERGY = 10 ** (-60 / 10)
MAX_FRAMES = RATE * 360
log = logging.getLogger(__name__)


def _components(audio):
    return (audio[:, 0] + audio[:, 1]) * .5, (audio[:, 0] - audio[:, 1]) * .5


def can_restore_center(audio, rate=RATE):
    """Require quiet sides overall and in each overlapping one-second window."""
    if (rate != RATE or audio.ndim != 2 or audio.shape[1] != 2 or
            not 0 < len(audio) <= MAX_FRAMES or not np.isfinite(audio).all()):
        return False
    center, side = _components(audio)
    center_power = np.square(center)
    side_power = np.square(side)
    if np.mean(side_power, dtype=np.float64) > OVERALL_SIDE_RATIO * np.mean(center_power, dtype=np.float64):
        return False
    for start in range(0, len(audio), rate // 2):
        left, right = center_power[start:start + rate], side_power[start:start + rate]
        local_side = np.mean(right, dtype=np.float64)
        if local_side > max(QUIET_SIDE_ENERGY, WINDOW_SIDE_RATIO * np.mean(left, dtype=np.float64)):
            return False
    return True


def _read_stereo(path):
    details = sf.info(path)
    if (details.samplerate != RATE or details.channels != 2 or
            not 0 < details.frames <= MAX_FRAMES or details.subtype not in {"PCM_16", "PCM_24"}):
        raise ValueError("Center restoration requires stereo 48 kHz PCM dialogue.")
    audio, rate = sf.read(path, dtype="float32", always_2d=True)
    if audio.shape != (details.frames, 2) or not can_restore_center(audio, rate):
        raise ValueError("Stereo information requires the normal two-channel restoration.")
    return details, audio


def _merge(center, side):
    stereo = np.stack((center + side, center - side), axis=1)
    if not np.isfinite(stereo).all():
        raise ValueError("Apollo center restoration returned invalid samples.")
    peak = float(np.max(np.abs(stereo)))
    if peak < 1 / 32768:
        raise ValueError("Apollo center restoration returned a silent stem.")
    ceiling = 32767 / 32768
    if peak > ceiling:
        stereo *= ceiling / peak
    return stereo


def _load_adapter(path):
    spec = importlib.util.spec_from_file_location("_revoice_apollo_adapter", path)
    if spec is None or spec.loader is None:
        raise RuntimeError("Apollo adapter is unavailable.")
    adapter = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = adapter
    spec.loader.exec_module(adapter)
    return adapter


def _worker(adapter_file, assets, source, target):
    from scipy.signal import resample_poly
    import torch

    adapter = _load_adapter(adapter_file)
    if not adapter._assets_ready(assets):
        raise RuntimeError("Apollo source or checkpoint did not pass verification.")
    details, audio = _read_stereo(source)
    center, side = _components(audio)
    del audio
    native = resample_poly(center[:, None], 147, 160, axis=0)
    torch.set_num_threads(int(os.environ.get("OMP_NUM_THREADS", "4")))
    torch.set_num_interop_threads(1)
    model = adapter._load_model(assets)

    def predict(chunk):
        length = len(chunk)
        minimum = adapter.MODEL_RATE // 100 + 1
        if length < minimum:
            chunk = np.pad(chunk, ((0, minimum - length), (0, 0)), mode="edge")
        tensor = torch.from_numpy(chunk.T.copy()).unsqueeze(0)
        return model(tensor).squeeze(0).cpu().numpy().T[:length]

    with torch.inference_mode():
        restored = adapter._predict_windows(
            native, predict, lambda index, count: print(f"APOLLO_WINDOW {index} {count}", flush=True))
    center = resample_poly(restored[:, 0], 160, 147)[:details.frames]
    if center.shape != side.shape:
        raise RuntimeError("Apollo center restoration changed the vocal timeline.")
    sf.write(target, _merge(center, side), details.samplerate, subtype=details.subtype)


def try_apollo_center(engines, source, target, report, stop):
    """Write an exact-length accelerated Apollo result, or request stereo fallback."""
    source, target = Path(source).resolve(), Path(target).resolve()
    if source == target:
        return False
    try:
        details, _audio = _read_stereo(source)
    except (OSError, RuntimeError, ValueError):
        return False
    del _audio
    if stop.is_set():
        raise InterruptedError("Akustia job was cancelled.")
    try:
        adapter = engines._restoration_module("apollo")
        options = engines._restoration_options(stop, report)
        runtime, models = options["runtime"], options["models"]
        if not adapter.ready(runtime, models):
            return False

        def observe(line):
            match = re.fullmatch(r"APOLLO_WINDOW (\d+) ([1-9]\d*)", line.strip())
            if match:
                index, count = map(int, match.groups())
                report("restoration", min(99, index * 100 // count),
                       f"Restoring near-mono dialogue ({index} of {count})")

        target.parent.mkdir(parents=True, exist_ok=True)
        report("restoration", 0, "Restoring the dialogue center and preserving the stereo sides.")
        with TemporaryDirectory(prefix="apollo-center-", dir=target.parent) as directory:
            pending = Path(directory) / "restored.wav"
            options["run"](
                [str(adapter._worker_python(runtime)), "-B", str(Path(__file__).resolve()),
                 str(Path(adapter.__file__).resolve()), str((models / "apollo").resolve()), str(source), str(pending)],
                cwd=Path(directory), env=adapter._worker_env(options["env"]), stop=stop,
                label="Apollo center restoration", observe=observe,
            )
            restored = adapter._vocal_info(pending)
            if (restored.frames, restored.channels, restored.samplerate, restored.subtype) != (
                    details.frames, details.channels, details.samplerate, details.subtype):
                raise RuntimeError("Apollo center restoration changed the audio format or timeline.")
            if stop.is_set():
                raise InterruptedError("Akustia job was cancelled.")
            pending.replace(target)
        report("restoration", 100, "Apollo center restoration is ready.")
        return True
    except InterruptedError:
        raise
    except (AttributeError, OSError, RuntimeError, TypeError, ValueError):
        if stop.is_set():
            raise InterruptedError("Akustia job was cancelled.")
        log.warning("Apollo center restoration unavailable. Retrying with the normal stereo path.", exc_info=True)
        return False


def restore_vocal(engines, engine, source, target, report, stop):
    """Keep Akustia's default route for wider audio and other restorers."""
    if engine == "apollo" and callable(getattr(engines, "_restoration_module", None)):
        if try_apollo_center(engines, source, target, report, stop):
            return
    return engines.restore_vocal(engine, source, target, report, stop)


if __name__ == "__main__":
    if len(sys.argv) != 5:
        sys.exit("The Apollo worker needs the adapter, model, source and target paths.")
    _worker(*(Path(value) for value in sys.argv[1:]))

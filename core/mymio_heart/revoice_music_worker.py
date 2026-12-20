"""Private offline CPU worker for the verified Revoice separation packages."""

from __future__ import annotations

from contextlib import ExitStack
import json
from math import gcd
from pathlib import Path
import sys

import numpy as np
from scipy.signal import resample_poly
import soundfile as sf
import torch


MUSIC = {'vocals': 'vocals', 'drums': 'drums', 'bass': 'bass', 'other': 'other'}
DRUM_KIT = {'kick': 'bombo', 'snare': 'redoblante', 'cymbals': 'platillos', 'toms': 'toms'}


def _report(percent, detail):
    print('MYMIO_PROGRESS ' + json.dumps({'percent': int(percent), 'detail': detail}), flush=True)


def _resample(audio, rate, target):
    divisor = gcd(rate, target)
    return resample_poly(audio, target // divisor, rate // divisor, axis=0) if rate != target else audio


def _predict(audio, rate, model, apply_model, indices):
    if not np.isfinite(audio).all():
        raise ValueError('The selected audio contains invalid sample values.')
    if np.max(np.abs(audio)) < 1e-7:
        return np.zeros((len(indices), len(audio), 2), dtype=np.float32)
    native = _resample(audio, rate, model.samplerate)
    waveform = torch.from_numpy(native.T.copy())
    mean = waveform.mean()
    scale = waveform.mean(0).std(unbiased=False).clamp_min(1e-5)
    # Side-heavy stereo can have a silent center. Keep its level usable for the model.
    scale = torch.maximum(scale, waveform.std(unbiased=False) / 4)
    normalized = (waveform - mean) / scale
    with torch.inference_mode():
        estimates = apply_model(model, normalized[None], device='cpu', split=True, shifts=0)[0]
    estimates = estimates[indices] * scale + mean / len(model.sources)
    stems = _resample(estimates.permute(2, 0, 1).numpy(), model.samplerate, rate)[:len(audio)]
    if len(stems) != len(audio) or not np.isfinite(stems).all():
        raise ValueError('The separation result did not match the source audio.')
    return stems.transpose(1, 0, 2)


def _run_pass(source, output, checkpoint, tracks, label, base, span):
    from demucs_infer.apply import apply_model
    from demucs_infer.states import load_model

    _report(base, 'Loading the separation model.')
    model = load_model(checkpoint)
    if model.audio_channels != 2 or not set(tracks.values()) <= set(model.sources):
        raise ValueError('This separation checkpoint does not contain the expected stems.')
    indices = [model.sources.index(stem) for stem in tracks.values()]
    with ExitStack() as stack:
        clip = stack.enter_context(sf.SoundFile(source))
        rate, total = clip.samplerate, len(clip)
        if clip.channels not in (1, 2) or total < 1 or not 8_000 <= rate <= 192_000:
            raise ValueError('Choose a non-empty mono or stereo audio selection.')
        writers = [stack.enter_context(sf.SoundFile(output / f'{role}.wav', mode='w', samplerate=rate,
                                                   channels=2, subtype='FLOAT', format='WAV')) for role in tracks]
        overlap = rate
        window = 24 * rate
        offset = 0
        tail = None
        while offset < total:
            clip.seek(offset)
            audio = clip.read(min(window, total - offset), dtype='float32', always_2d=True)
            if clip.channels == 1:
                audio = np.repeat(audio, 2, axis=1)
            end = offset + len(audio)
            stems = _predict(audio, rate, model, apply_model, indices)
            if tail is not None:
                fade = np.linspace(0, 1, overlap, dtype=np.float32)[None, :, None]
                stems[:, :overlap] = tail * (1 - fade) + stems[:, :overlap] * fade
            ready = stems if end == total else stems[:, :-overlap]
            for stem, writer in zip(ready, writers, strict=True):
                writer.write(stem)
            tail = None if end == total else stems[:, -overlap:].copy()
            offset = end if end == total else end - overlap
            _report(base + span * offset // total, label)


def main(package_folder, mode, source, output, music, drums, intake, threads):
    sys.path.insert(0, str(package_folder))
    torch.set_num_threads(threads)
    torch.set_num_interop_threads(1)
    if mode == 'music':
        _run_pass(source, output, music, MUSIC, 'Separating the music stems', 3, 96)
        return
    if mode != 'drums':
        raise ValueError('Unknown stem separation mode.')
    if intake != 'drums-only':
        _run_pass(source, output, music, {'drums': 'drums'}, 'Isolating the drum track', 3, 43)
        source = output / 'drums.wav'
    start = 3 if intake == 'drums-only' else 48
    _run_pass(source, output, drums, DRUM_KIT, 'Separating individual drums', start, 99 - start)


if __name__ == '__main__':
    packages, mode, source, output, music, drums, intake, threads = sys.argv[1:]
    main(Path(packages), mode, Path(source), Path(output), Path(music), Path(drums), intake, int(threads))

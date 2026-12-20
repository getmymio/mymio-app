"""CPU subprocess for exact-length model-based audio separation."""

from __future__ import annotations

from contextlib import ExitStack
from fractions import Fraction
import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory
from types import ModuleType
import json
import sys

import numpy as np
from scipy.signal import resample_poly
import soundfile as sf

RATE = 48000
MAX_FRAMES = RATE * 360
BLOCK = 65_536


def _load_model(mode, folder):
    import torch
    from safetensors.torch import load

    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from mymio_heart.revoice_scene_separator import _assets

    def source():
        files = {}
        for leaf, _url, size, sha in _assets(mode):
            with (folder / leaf).open('rb') as stream:
                data = stream.read(size + 1)
            if len(data) != size or hashlib.sha256(data).hexdigest() != sha:
                raise ValueError('A required model file did not pass verification.')
            files[leaf] = data
        return files

    files = source()

    # Namespace packages isolate just the verified upstream inference modules
    # without importing their training entry points and other model families.
    if mode == 'scene':
        packages = ('dbs', 'dbs.models', 'dbs.modules')
        modules = ('dbs.hub', 'dbs.modules.band_split', 'dbs.modules.dbs', 'dbs.models.tiger')
        name = 'DBSTIGER'
    else:
        packages = ('look2hear', 'look2hear.models', 'look2hear.layers')
        modules = ('look2hear.layers.activations', 'look2hear.layers.normalizations',
                   'look2hear.models.base_model', 'look2hear.models.tiger')
        name = 'TIGER'
    for package in packages:
        namespace = ModuleType(package)
        namespace.__path__ = []
        sys.modules[package] = namespace
    for module in modules:
        leaf = module.replace('.', '/') + '.py'
        path = str(folder / leaf)
        upstream = ModuleType(module)
        upstream.__file__ = path
        upstream.__package__, component = module.rsplit('.', 1)
        sys.modules[module] = upstream
        setattr(sys.modules[upstream.__package__], component, upstream)
        # Execute the bytes that were verified above, even if the data folder
        # contains unrelated Python modules or bytecode.
        exec(compile(files[leaf], path, 'exec'), upstream.__dict__)
    architecture = getattr(sys.modules[modules[-1]], name)
    config = json.loads(files['config.json'])
    model = architecture(**config).to(device='cpu', dtype=torch.float32)
    model.load_state_dict(load(files['model.safetensors']), strict=True)
    return model.eval()


def _resample(audio, old_rate, new_rate):
    ratio = Fraction(new_rate, old_rate)
    return resample_poly(audio, ratio.numerator, ratio.denominator, axis=-1)


def _prefer_swap(previous, current):
    """Compare assignments of the same two signals in adjacent windows."""
    left, right = previous.astype(np.float64), current.astype(np.float64)
    # Energy weighting keeps a faint leaking voice from overriding the main
    # speaker's alignment in a window in which the other person stops speaking.
    correlation = left @ right.T
    return correlation[0, 1] + correlation[1, 0] > correlation[0, 0] + correlation[1, 1]


def _separate_windows(read, predict, length, count, channels, chunk, overlap, *, track_speakers=False):
    fade = np.linspace(0, 1, overlap, dtype=np.float32)
    pending = None
    for start in range(0, length, chunk - overlap):
        end = min(start + chunk, length)
        estimate = predict(read(start, end))
        if estimate.shape != (count, channels, end - start) or not np.isfinite(estimate).all():
            raise ValueError('A separation model returned invalid audio samples.')
        if pending is not None:
            if track_speakers and _prefer_swap(pending[:, 0], estimate[:, 0, :overlap]):
                estimate = estimate[::-1]
            estimate[..., :overlap] = pending * (1 - fade) + estimate[..., :overlap] * fade
        if end == length:
            yield estimate
            return
        pending = estimate[..., -overlap:].copy()
        yield estimate[..., :-overlap]


def _window_count(length, chunk, overlap):
    stride = chunk - overlap
    return 1 + (max(0, length - chunk) + stride - 1) // stride


def _input_channels(clip, speaker_mode):
    peaks = np.zeros(clip.channels, dtype=np.float32)
    centre_peak = 0.
    mono = True
    for block in clip.blocks(blocksize=BLOCK, dtype='float32', always_2d=True):
        if not np.isfinite(block).all():
            raise ValueError('The selected audio contains invalid samples.')
        peaks = np.maximum(peaks, np.abs(block).max(axis=0))
        if clip.channels == 2:
            mono = mono and np.array_equal(block[:, 0], block[:, 1])
            if speaker_mode:
                centre_peak = max(centre_peak, float(np.max(np.abs(block.mean(axis=1)))))
    if not np.any(peaks):
        raise ValueError('The selected audio is silent.')
    if mono:
        return (0,)
    if speaker_mode and centre_peak < .1 * peaks.max():
        # Preserve a useful input for antiphase stereo dialogue.
        return (int(peaks.argmax()),)
    return (0, 1)


def _process(model, mode, source, output):
    import torch

    speaker_mode = mode == 'speakers'
    native_rate, count = (16000, 2) if speaker_mode else (44100, 3)
    chunk, overlap = (RATE * 4, RATE * 2) if speaker_mode else (RATE * 6, RATE * 3)
    with TemporaryDirectory(prefix='aligned-', dir=output) as directory:
        tracks = [Path(directory) / f'{index}.wav' for index in range(count)]
        with sf.SoundFile(source) as clip, ExitStack() as stack, torch.inference_mode():
            if clip.samplerate != RATE or clip.channels not in (1, 2) or not 0 < clip.frames <= MAX_FRAMES:
                raise ValueError('Choose a valid audio range of up to six minutes.')
            input_channels = _input_channels(clip, speaker_mode)
            channels = 1 if speaker_mode else len(input_channels)
            writers = [stack.enter_context(sf.SoundFile(track, mode='w', samplerate=RATE,
                                                        channels=channels, subtype='FLOAT')) for track in tracks]

            def read(start, end):
                clip.seek(start)
                block = clip.read(end - start, dtype='float32', always_2d=True)[:, input_channels]
                return block.mean(axis=1, keepdims=True).T if speaker_mode else block.T

            def predict(block):
                length = block.shape[-1]
                aligned = np.zeros((count, channels, length), dtype=np.float32)
                for channel, samples in enumerate(block):
                    if not np.any(samples):
                        continue
                    native = _resample(samples, RATE, native_rate)
                    size = len(native)
                    # The shortest selections still need enough STFT frames through the network.
                    native = np.pad(native, (0, max(0, native_rate // 2 - size)))
                    estimates = model(torch.from_numpy(native).unsqueeze(0))[0, :, :size].cpu().numpy()
                    aligned[:, channel] = _resample(estimates, native_rate, RATE)[:, :length]
                return aligned

            windows = _window_count(clip.frames, chunk, overlap)
            peak = 0.
            for index, stems in enumerate(_separate_windows(read, predict, clip.frames, count, channels,
                                                            chunk, overlap, track_speakers=speaker_mode), 1):
                peak = max(peak, float(np.max(np.abs(stems))))
                for stem, writer in zip(stems, writers, strict=True):
                    writer.write(stem.T)
                print('MYMIO_PROGRESS ' + json.dumps({'window': index, 'count': windows}), flush=True)

        if peak <= 1 / 32768:
            raise ValueError('Separation did not return audible stems for this range.')
        # Apply one safety gain to all stems without holding the excerpt in memory.
        gain = min(1., (32767 / 32768) / peak)
        for index, track in enumerate(tracks, 1):
            with sf.SoundFile(track) as stem, sf.SoundFile(output / f'native-{mode}-{index}.wav', mode='w',
                                                          samplerate=RATE, channels=channels, subtype='PCM_16') as writer:
                for block in stem.blocks(blocksize=BLOCK, dtype='float32', always_2d=True):
                    writer.write(block * gain)


def main():
    import torch

    arguments = sys.argv[1:]
    if len(arguments) not in (3, 5) or arguments[0] not in ('scene', 'speakers'):
        raise SystemExit('Invalid Revoice audio tool arguments.')
    mode, folder = arguments[0], Path(arguments[1]).resolve()
    torch.set_num_threads(int(arguments[2]))
    torch.set_num_interop_threads(1)
    model = _load_model(mode, folder)
    if len(arguments) == 5:
        _process(model, mode, Path(arguments[3]), Path(arguments[4]))


if __name__ == '__main__':
    main()

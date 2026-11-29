"""Private DSP subprocess entrypoint: NumPy/SciPy only, no speech models."""
from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import re
import sys

MAX_PACKET_BYTES = 4_096


def _reply(packet):
    raw = json.dumps(packet, ensure_ascii=True, allow_nan=False, separators=(',', ':'))
    if len(raw.encode('utf-8')) > 65_536:
        raise ValueError('The audio safety receipt exceeded its bounded response size.')
    sys.stdout.write(raw + '\n')
    sys.stdout.flush()


def run(root):
    # Defensive limits also apply if this module is launched directly.
    for key in ('OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS',
                'NUMEXPR_NUM_THREADS', 'VECLIB_MAXIMUM_THREADS', 'BLIS_NUM_THREADS'):
        os.environ[key] = '1'
    import numpy as np
    from .speech_levels import balance_speech

    root = Path(root).resolve(strict=True)
    if not root.is_dir() or not root.name.startswith('mymio-speech-levels-'):
        raise ValueError('The volume-balancing worker needs an owned temporary directory.')
    while True:
        raw = sys.stdin.buffer.readline(MAX_PACKET_BYTES + 1)
        if not raw:
            return
        if len(raw) > MAX_PACKET_BYTES or not raw.endswith(b'\n'):
            raise ValueError('Invalid volume-balancing request length.')
        packet = json.loads(raw)
        if not isinstance(packet, dict) or packet.get('version') != 1 or not re.fullmatch('[a-f0-9]{32}', str(packet.get('job_id', ''))):
            raise ValueError('Invalid volume-balancing request.')
        identifier = packet['job_id']
        try:
            rate, frames = packet.get('sample_rate'), packet.get('frames')
            if type(rate) is not int or not 8_000 <= rate <= 192_000 or type(frames) is not int or not 0 < frames <= rate * 300:
                raise ValueError('Invalid mono waveform bounds.')
            scratch = root / identifier
            if scratch.is_symlink() or not scratch.is_dir() or scratch.resolve().parent != root:
                raise ValueError('The passage directory is not owned by this worker.')
            source = scratch / 'input.npy'
            if source.is_symlink() or not source.is_file() or source.stat().st_size > frames * 4 + 1024:
                raise ValueError('Invalid bounded audio input file.')
            audio = np.load(source, allow_pickle=False, max_header_size=1024)
            if not isinstance(audio, np.ndarray):
                if hasattr(audio, 'close'):
                    audio.close()
                raise ValueError('Expected a bounded NPY waveform, not an archive.')
            if audio.shape != (frames,) or audio.dtype != np.float32 or not np.isfinite(audio).all():
                raise ValueError('Invalid finite mono float32 audio.')
            anchor = packet.get('reference_level_dbfs')
            if anchor is not None and (type(anchor) not in (int, float) or not math.isfinite(anchor) or not -120 <= anchor <= 0):
                raise ValueError('Invalid speech-level anchor.')
            kwargs = {} if anchor is None else {'reference_level_dbfs': float(anchor)}
            if 'audition_louder' in packet:
                if type(packet['audition_louder']) is not bool:
                    raise ValueError('Invalid reference level choice.')
                kwargs['audition_louder'] = packet['audition_louder']
            output, receipt = balance_speech(audio, rate, **kwargs)
            if not isinstance(output, np.ndarray) or output.shape != audio.shape or output.dtype != np.float32 or not np.isfinite(output).all() or float(np.max(np.abs(output))) >= 1.0:
                raise ValueError('The audio level processor did not produce safe complete float32 output.')
            if not isinstance(receipt, dict):
                raise ValueError('The audio level processor omitted its safety receipt.')
            json.dumps(receipt, allow_nan=False)
            np.save(scratch / 'output.npy', output, allow_pickle=False)
            _reply({'version': 1, 'job_id': identifier, 'ok': True, 'receipt': receipt})
        except Exception as error:
            # No stack traces or filenames enter the protocol. Stderr remains
            # separate and is bounded by the parent reader.
            _reply({'version': 1, 'job_id': identifier, 'ok': False,
                    'error': f'{type(error).__name__}: {str(error)[:400]}'})


def main():
    parser = argparse.ArgumentParser(description='Mymio private speech-level worker')
    parser.add_argument('--root', required=True)
    args = parser.parse_args()
    run(args.root)


if __name__ == '__main__':
    main()

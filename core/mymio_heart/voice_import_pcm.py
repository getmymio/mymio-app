"""Bounded native-rate analysis with one time-aligned 16 kHz model input."""
import math


def channel_policy(analysis):
    """The source-wide rule relevant to an excerpt that keeps both channels."""
    if (analysis or {}).get('method') == 'average':
        return {'method': 'average', 'channel': None}
    return None


def apply_channel_policy(samples, choice):
    if choice['channel'] is None:
        if samples.shape[1] != 2:
            raise ValueError('The analysed stereo channels are missing from this recording.')
        return (samples[:, 0] + samples[:, 1]) * .5
    return samples[:, choice['channel']]


def prepare_analysis_signal(path, cancelled=lambda: False):
    import numpy as np
    import soundfile as sf
    from .voice_import_analysis import RATE, _local_phase_loss, _quality_summary, _stereo_choice, resample

    with sf.SoundFile(path) as source:
        frames, channels, rate = len(source), source.channels, source.samplerate
        duration = frames / rate
        if not .3 <= duration <= 360.01 or channels not in (1, 2):
            raise ValueError('Analyse a finite mono/stereo recording between 0.3 seconds and 6 minutes.')
        # Blocks begin on polyphase boundaries. The overlap includes the FIR
        # filter's full support, so chunk edges do not introduce transients.
        gcd = math.gcd(rate, RATE)
        up, down = RATE // gcd, rate // gcd
        block = down * max(1, 65536 // down)
        halo = down * math.ceil((10 * max(up, down) + up) / (up * down))
        squares = np.zeros(channels)
        sums = np.zeros(channels)
        clipped = np.zeros(channels)
        peaks = np.zeros(channels)
        probe = []
        phase_loss = False
        phase_tail = np.empty((0, 2), dtype=np.float32)
        phase_width = max(1, round(rate * .25))
        stride = max(1, frames // 16000)
        for first in range(0, frames, block):
            if cancelled():
                raise InterruptedError('The import was cancelled.')
            chunk = source.read(min(block, frames-first), dtype='float32', always_2d=True)
            if len(chunk) != min(block, frames-first) or not np.isfinite(chunk).all():
                raise ValueError('The recording contains missing or invalid samples.')
            for i in range(channels):
                values = chunk[:,i]
                absolute = np.abs(values)
                clipped[i] += np.count_nonzero(absolute >= .999)
                peaks[i] = max(peaks[i], absolute.max())
                squares[i] += np.einsum('i,i->', values, values, dtype=np.float64)
                sums[i] += values.sum(dtype=np.float64)
            if channels == 2:
                probe.append(chunk[(-first) % stride::stride].copy())
                if not phase_loss:
                    window = np.concatenate((phase_tail, chunk)) if len(phase_tail) else chunk
                    phase_loss = _local_phase_loss(window, rate)
                    phase_tail = window[len(window)//phase_width*phase_width:].copy()
        stats = _quality_summary(math.sqrt(squares.sum()/(frames*channels)), float(peaks.max()),
                                 float(clipped.sum()/(frames*channels)), float(sums.sum()/(frames*channels)))
        choice = {'method':'mono', 'channel':0}
        if channels == 2:
            sample = np.concatenate(probe)
            correlation = float(np.corrcoef(sample.T)[0, 1]) if min(sample.std(axis=0)) > 1e-7 else 0.
            per_channel = [_quality_summary(math.sqrt(squares[i]/frames), float(peaks[i]),
                           float(clipped[i]/frames), float(sums[i]/frames)) for i in range(2)]
            choice = _stereo_choice(per_channel, correlation, phase_loss)

        audio = np.empty((frames*up + down-1)//down, dtype=np.float32)
        bins = min(frames, 1000)
        width, extra = divmod(frames, bins)
        edges = np.arange(bins+1)*width + np.minimum(np.arange(bins+1), extra)
        waveform = np.zeros(bins, dtype=np.float32)
        for first in range(0, frames, block):
            if cancelled():
                raise InterruptedError('The import was cancelled.')
            end = min(frames, first + block)
            left, right = max(0, first-halo), min(frames, end+halo)
            source.seek(left)
            chunk = source.read(right-left, dtype='float32', always_2d=True)
            if len(chunk) != right-left:
                raise ValueError('The recording changed while preparing speech analysis.')
            mono = apply_channel_policy(chunk, choice)
            native = np.abs(mono[first-left:end-left])
            low, high = np.searchsorted(edges, [first,end-1], side='right') - 1
            offsets = np.r_[0, edges[low+1:high+1]-first]
            waveform[low:high+1] = np.maximum(waveform[low:high+1], np.maximum.reduceat(native, offsets))
            part = resample(mono, rate, RATE)
            start, stop = first * up // down, (end * up + down-1) // down
            offset = (first-left) * up // down
            audio[start:stop] = part[offset:offset+stop-start]
    return audio, rate, channels, duration, choice, stats, [round(float(x),5) for x in waveform]

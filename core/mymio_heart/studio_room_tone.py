"""Sample-preserving speech edits. Source and render clocks stay in seconds."""
from array import array
import io
import math
import sys
import wave

from .voice_import_source import ImportCancelled, ffmpeg_tool, run_process

RATE = 48000
FRAME = 4  # two little-endian signed 16-bit samples
PCM_INPUT = ['-f', 's16le', '-ar', str(RATE), '-ac', '2']


class ToneUnavailable(ValueError):
    """Safe for display. A noisy or missing bed must never paste speech into another line."""


def samples(raw):
    data = array('h', raw)
    if sys.byteorder != 'little':
        data.byteswap()
    return data


def nearby_bed(stream, start, end, frames):
    """Look on both sides for 200 ms without obvious transients or speech."""
    length = RATE // 5
    best, score = None, math.inf
    for i in range(19):
        distance = round(.12 * RATE) + i * length
        for pos in (start-distance-length, end+distance):
            if pos < 0 or pos + length > frames:
                continue
            stream.seek(pos * FRAME)
            bed = samples(stream.read(length * FRAME))
            if len(bed) != 2 * length or max(map(abs, bed)) > 1100:
                continue
            energy = sum(x*x for x in bed) / len(bed)
            if energy > 260**2:  # reject sustained sound above roughly -42 dBFS
                continue
            # Prefer a close, quiet window. Never amplify the recording.
            cost = energy * (1 + i / 16)
            if cost < score:
                best, score = bed, cost
        if best is not None and (score == 0 or i >= 5):
            break
    if best is None:
        raise ToneUnavailable('No quiet room tone near this word. Keep the original or use a picture and sound cut.')
    return best


def replace_samples(original, bed):
    """Loop stereo ambience with overlap, then crossfade just inside the selected word."""
    length, count = len(bed)//2, len(original)//2
    blend = min(RATE // 80, length // 4)
    edge = min(blend, count // 2)
    if not edge:
        return original
    curve = [(math.cos(i*math.pi/(2*blend)), math.sin(i*math.pi/(2*blend))) for i in range(blend)]
    for frame in range(count):
        cursor = frame % (length-blend)
        margin = min(frame, count-1-frame)
        for channel in (0, 1):
            j = cursor*2 + channel
            value = bed[j]
            if frame >= length-blend and cursor < blend:
                a, b = curve[cursor]
                value = a*bed[j+2*(length-blend)] + b*value
            k = frame*2 + channel
            if margin < edge:
                a, b = curve[margin*blend//edge]
                value = a*original[k] + b*value
            original[k] = max(-32768, min(32767, round(value)))
    return original


def prepare_tone(source, local_input, track, start, end, duration, spans, path, cancel=None):
    """Decode one affected cut to disk. Keep only the short repair windows in memory."""
    first, last = max(0, start-4), min(duration, end+4)
    run_process([ffmpeg_tool('ffmpeg'), '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
                 *local_input, '-ss', f'{first:.6f}', '-threads', '1', '-i', source, '-map', f'0:a:{track}',
                 '-af', 'aresample=48000:async=1:first_pts=0', '-t', f'{last-first:.6f}',
                 '-c:a', 'pcm_s16le', *PCM_INPUT, path], timeout=max(25, (last-first)*2), cancel=cancel)
    frames = path.stat().st_size // FRAME
    with path.open('r+b') as stream:
        plan = []
        for span in spans:
            if cancel is not None and cancel.is_set():
                raise ImportCancelled()
            a, b = round((span.start-first)*RATE), round((span.end-first)*RATE)
            if a < 0 or b > frames or b <= a:
                raise ToneUnavailable('This selection extends beyond the recorded audio. Choose a shorter word.')
            plan.append((a, b, nearby_bed(stream, a, b, frames)))
        for a, b, bed in plan:
            if cancel is not None and cancel.is_set():
                raise ImportCancelled()
            stream.seek(a * FRAME)
            original = samples(stream.read((b-a)*FRAME))
            changed = replace_samples(original, bed)
            if sys.byteorder != 'little':
                changed.byteswap()
            stream.seek(a * FRAME)
            stream.write(changed.tobytes())
    return start-first


def preview_tone(source, local_input, track, span, duration, path, cut_start, cut_end, original=False):
    start, end = max(cut_start, span.start-.9), min(cut_end, span.end+.9)
    offset = prepare_tone(source, local_input, track, start, end, duration, [] if original else [span], path)
    buffer = io.BytesIO()
    with path.open('rb') as pcm, wave.open(buffer, 'wb') as out:
        pcm.seek(round(offset*RATE)*FRAME)
        out.setparams((2, 2, RATE, 0, 'NONE', ''))
        out.writeframes(pcm.read(round((end-start)*RATE)*FRAME))
    return buffer.getvalue()

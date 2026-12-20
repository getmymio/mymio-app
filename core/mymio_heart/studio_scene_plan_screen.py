"""Find changes that settle on a new screen, using a bounded local video proxy."""
from __future__ import annotations

import json
import math
import tempfile
from pathlib import Path

from .studio_video_media import LOCAL_INPUT
from .voice_import_files import atomic_json
from .voice_import_source import ImportCancelled, ffmpeg_tool, run_process


WIDTH, HEIGHT, FPS = 192, 108, 4
WINDOW, OVERLAP = 600, 8
FRAME = WIDTH * HEIGHT
PACKET = FRAME + FRAME//2  # planar YUV 4:2:0


def windows(start, end):
    """Assign each seam to exactly one worker while reading context on both sides."""
    left = start
    while left < end:
        right = min(left + WINDOW, end)
        yield left, right, left if left == start else left + OVERLAP/2, right if right == end else right - OVERLAP/2
        if right == end:
            break
        left = right - OVERLAP


def _moving_insets(np, frames, stop):
    # Ignore a persistently moving camera inset, video thumbnail or spinner.
    # Do not suppress the entire screen on a camera recording or during scrolls.
    height, width = HEIGHT//12, WIDTH//12
    counts = np.zeros((height, width), dtype=np.int32)
    for i in range(1, len(frames)):
        if stop.is_set():
            raise ImportCancelled()
        moving = np.abs(frames[i].astype(np.int16)-frames[i-1]) > 23
        counts += moving.reshape(height, 12, width, 12).sum(axis=(1, 3)) > 12
    active = counts >= max(9, len(frames)*.28)
    if active.mean() > .20:
        active.fill(False)
    return active.repeat(12, 0).repeat(12, 1)


def screen_events(frames, origin, stop, chroma=None):
    """A new state needs before/after evidence and at least 0.75s on screen."""
    import numpy as np

    def delta(i, j):
        # A status indicator can go from red to green at equal brightness.
        difference = np.abs(frames[i].astype(np.int16)-frames[j])
        if chroma is not None:
            tint = np.abs(chroma[i].astype(np.int16)-chroma[j]).max(axis=0)
            if tint.max() >= 17:
                difference = np.maximum(difference, tint.repeat(2, 0).repeat(2, 1))
        return difference

    inactive = _moving_insets(np, frames, stop)
    transitions = []
    for i in range(1, len(frames)):
        if stop.is_set():
            raise ImportCancelled()
        changed = delta(i, i-1) > 20
        changed &= ~inactive
        if np.count_nonzero(changed) >= 18:
            if transitions and i-transitions[-1][1] <= 2:
                transitions[-1][1] = i
            else:
                transitions.append([i, i])

    events = []
    for index, (first, last) in enumerate(transitions):
        if stop.is_set():
            raise ImportCancelled()
        next_change = transitions[index+1][0] if index+1 < len(transitions) else len(frames)
        if next_change-last < 3:
            continue
        # A one-frame flash, a returned hover or a bouncing pointer is not a result.
        current = frames[last+2]
        stable = ((delta(first-1, last+2) >= 24) & ~inactive & (delta(last+2, last+1) < 17)
                  & (delta(first-1, max(0, first-2)) < 17))
        y, x = np.nonzero(stable)
        if len(x) < 21 or len(x) < 45 and (np.ptp(x) < 5 or np.ptp(y) < 3):
            continue
        # If two far-apart regions changed together, their centroid would
        # point at blank space. Use the densest changed tile instead.
        change = len(x)/FRAME
        spread = (int(np.ptp(x))+1)*(int(np.ptp(y))+1)/FRAME
        focus = None
        if change < .24 and spread < .62:
            if spread > .08 and change < spread*.2:
                bins = (y//18)*12 + x//16
                cluster = bins == np.bincount(bins).argmax()
                x, y = x[cluster], y[cluster]
            focus = {'x': round((float(np.median(x))+.5)/WIDTH, 4),
                     'y': round((float(np.median(y))+.5)/HEIGHT, 4)}
        time = origin + first/FPS
        settled = origin + last/FPS
        events.append({
            'at': round(time, 3), 'before': round(max(origin, time-.5), 3),
            'after': round(settled+.5, 3), 'hold': (next_change-last)/FPS,
            'change': round(change, 5), 'focus': focus,
            'contrast': round(min(1., float(current.std())/48), 3),
            'kind': 'motion' if last-first >= 2 else 'region' if focus else 'screen',
        })
    return events


def scan(folder, start, end, stop, report):
    """Cache numeric observations only. No frames, captions or prompt are retained."""
    import numpy as np

    if stop.is_set():
        raise ImportCancelled()
    source = folder / 'source.media'
    info = source.stat()
    key = [3, info.st_size, info.st_mtime_ns, start, end, WINDOW, OVERLAP, FPS, WIDTH, HEIGHT]
    cache = folder / 'scene-evidence.json'
    spans = list(windows(start, end))
    events = []
    completed = 0
    try:
        data = json.loads(cache.read_text('utf-8'))
        done = data['completed']
        if (data['key'] == key and type(done) is int and 0 < done <= len(spans)
                and isinstance(data['events'], list)):
            completed, events = done, data['events']
    except (ValueError, OSError, KeyError, TypeError):
        pass

    if completed == len(spans):
        return events
    if completed:
        report(2 + 80 * (spans[completed][0] - start) / (end - start),
               f'Resuming screen review after {completed} of {len(spans)} sections')
    with tempfile.TemporaryDirectory(dir=folder, prefix='screen-') as temp:
        output = Path(temp) / 'proxy.yuv'
        for index in range(completed, len(spans)):
            if stop.is_set():
                raise ImportCancelled()
            left, right, include_start, include_end = spans[index]
            seconds = right-left

            def progress(t):
                report(2+80*(left-start+min(t, seconds))/(end-start), 'Looking for changes that stay on screen')

            progress(0)
            run_process([
                ffmpeg_tool('ffmpeg'), '-nostdin', '-hide_banner', '-v', 'error', '-progress', 'pipe:1',
                '-filter_threads', '1', '-threads', '2', '-ss', str(left), '-t', str(seconds), *LOCAL_INPUT,
                '-i', source, '-map', '0:V:0', '-an', '-vf',
                f'fps={FPS}:start_time=0,scale={WIDTH}:{HEIGHT}:flags=area', '-pix_fmt', 'yuv420p',
                '-frames:v', str(math.ceil(seconds*FPS)), '-threads', '1', '-f', 'rawvideo', '-y', output,
            ], cancel=stop, timeout=max(90, seconds*2), ffmpeg_elapsed=progress)
            if output.stat().st_size < PACKET or output.stat().st_size % PACKET:
                raise ValueError('Incomplete screen proxy')
            samples = np.fromfile(output, dtype=np.uint8).reshape((-1, PACKET))
            frames = samples[:, :FRAME].reshape((-1, HEIGHT, WIDTH))
            chroma = samples[:, FRAME:].reshape((-1, 2, HEIGHT//2, WIDTH//2))
            for event in screen_events(frames, left, stop, chroma):
                if include_start <= event['at'] < include_end and event['after'] < end:
                    events.append(event)
            del frames, chroma, samples
            # Only publish completed sections. Retrying uses the same seam boundaries
            # and re-evaluates any new brief, transcript or privacy choices.
            if stop.is_set():
                raise ImportCancelled()
            try:
                atomic_json(cache, {'key': key, 'completed': index + 1, 'events': events})
            except OSError:
                pass  # A full disk should not discard usable analysis.
    if stop.is_set():
        raise ImportCancelled()
    return events

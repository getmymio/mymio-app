"""Local, cancellable shot analysis for a single proposed clip."""
from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
import sys

from .revoice_lipsync import proposal_available
from .studio_clip_render import ClipRender
from .studio_video_media import LOCAL_INPUT
from .voice_import_files import atomic_json
from .voice_import_runtime import runtime_python
from .voice_import_source import ImportCancelled, MediaToolError, ffmpeg_tool, run_process


def _validate_target(target):
    if target is None:
        return
    if (not isinstance(target, dict) or set(target) != {'x', 'y', 'w', 'h'}
            or any(type(v) not in (float, int) or not math.isfinite(v) for v in target.values())
            or any(target[p] < 0 or target[s] < .001 or target[p]+target[s] > 1.00001
                   for p, s in (('x', 'w'), ('y', 'h')))):
        raise ValueError('Draw a box around the subject inside the first frame.')


def _validate(data, start, end):
    # Only offer proposals that can be rendered. In particular never let an
    # incomplete cached track strand the user at the later approval step.
    if not isinstance(data, dict) or not isinstance(data.get('warnings'), list) or not all(
            isinstance(warning, str) for warning in data['warnings']):
        raise ValueError('The saved framing is incomplete.')
    ClipRender(start=start, end=end, scenes=data.get('scenes'),
               panels=[dict(source='screen', x=0, y=0, w=1, h=1)])


def detect(store, folder, meta, start, end, stop, report, *, target=None):
    """Return source-time cuts, suggested boxes and object keyframes, never raw frames."""
    if stop.is_set():
        raise ImportCancelled()
    if not (math.isfinite(start) and math.isfinite(end) and 0 <= start < end
            and end <= meta['duration'] + .001 and .499999 <= end-start <= 300.000001):
        raise ValueError('Select between half a second and five minutes within this recording for framing.')
    _validate_target(target)
    width, height = meta['width'], meta['height']
    if min(width, height) <= 0:
        raise ValueError('This recording has no readable picture size.')
    source = Path(folder) / 'source.media'
    stat = source.stat()
    faces = proposal_available(store)
    key = json.dumps([3, stat.st_size, stat.st_mtime_ns, width, height, float(start), float(end), target, faces], sort_keys=True)
    path = source.with_name('clip-framing-' + hashlib.sha256(key.encode()).hexdigest() + '.json')
    try:
        cached = json.loads(path.read_text('utf-8'))
        _validate(cached, start, end)
    except (OSError, ValueError):
        pass
    else:
        report(100, 'Restored saved framing for this clip.')
        return cached

    # Send the decoder to the same owned process group as the analysis. Cancellation
    # stops both and there are no frame files or model downloads on this path.
    scale = 640/max(width, height)
    w, h = (max(16, round(d*scale/2)*2) for d in (width, height))
    fps = 4
    decoder = [str(ffmpeg_tool('ffmpeg')), '-nostdin', '-hide_banner', '-v', 'error', '-filter_threads', '1',
               '-threads', '2', '-ss', str(start), '-t', str(end-start), *LOCAL_INPUT, '-i', str(source),
               '-map', '0:V:0', '-an', '-vf', f'fps={fps}:start_time=0:round=up,scale={w}:{h}:flags=area',
               '-pix_fmt', 'bgr24', '-threads', '1', '-frames:v', str(min(1200, math.ceil((end-start)*fps))),
               '-f', 'rawvideo', 'pipe:1']
    message = 'Checking scenes, cameras, chat and motion.' if faces else 'Checking scenes, chat and motion.'
    if target is not None:
        message = 'Tracking the selected area through the recording.'
    report(1, message)

    def analyze(with_faces):
        request = dict(decoder=decoder, width=w, height=h, fps=fps, start=start, end=end,
                       target=target, faces=with_faces)
        command = [runtime_python(store) if with_faces else sys.executable, '-u', '-m',
                   'mymio_heart.studio_clip_eyes_worker', json.dumps(request)]
        output = run_process(command, cancel=stop, timeout=max(60, 2*(end-start)), max_output=512*1024,
                             progress=lambda event: report(event['percent'], message))
        return json.loads(output.splitlines()[-1])

    try:
        result = analyze(faces)
    except (MediaToolError, OSError):
        if not faces:
            raise
        # Missing native components should not prevent chat and object framing.
        result = analyze(False)
    if stop.is_set():
        raise ImportCancelled()
    _validate(result, start, end)
    cameras_checked = result.pop('cameras_checked')
    if not cameras_checked and target is None:
        result['warnings'].append('For automatic cameras, set up or repair local speech analysis. '
                                  'You can place camera boxes manually.')
    if cameras_checked == faces:
        try:
            atomic_json(path, result, indent=None)
            previous = sorted(source.parent.glob('clip-framing-*.json'), key=lambda f: f.stat().st_mtime,
                              reverse=True)
            for stale in previous[64:]:
                stale.unlink(missing_ok=True)
        except OSError:
            pass  # Finished proposals remain usable even when the cache is full.
    report(100, 'Framing ready for review.')
    return result

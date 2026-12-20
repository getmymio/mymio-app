"""Local LatentSync edits scoped to a reviewed face rectangle and time window."""
from __future__ import annotations

from array import array
from functools import lru_cache
import json
import logging
import math
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
from time import monotonic
import wave

from .asset_integrity import FileVerifier
from .audio_hardware import threads_for
from .voice_import_source import ImportCancelled, MediaToolError, ffmpeg_tool, run_process
from .voice_import_runtime import runtime_installed, runtime_python


FPS = 25
GUIDE_RATE = 16000
FACE_MODEL = Path(__file__).with_name('assets') / 'revoice-yunet.onnx'
FACE_MODEL_SHA256 = '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4'
ACTIVE_SPEAKER_MODEL = FACE_MODEL.with_name('revoice-light-asd.onnx')
ACTIVE_SPEAKER_SHA256 = '87f95a3a7318fc49e03b399233fdce035cf4c1ed060b8c018dbf0ba5a623c1ae'
_face_models = FileVerifier(capacity=8)
log = logging.getLogger(__name__)


@lru_cache(maxsize=16)
def _is_latentsync(weights, _stamp):
    from .chat_imports import inspect_gguf

    family = 'audiocpp.model_spec.family'
    try:
        metadata = inspect_gguf(weights, extra_fields=(family,))
    except (OSError, ValueError):
        return False
    return metadata.get('general.architecture') == 'audiocpp' and metadata.get(family) == 'latentsync'


def _assets(store):
    bundle = store.root / 'revoice-runtime'
    try:
        configured = json.loads((bundle / 'runtime.json').read_text('utf-8'))
    except (OSError, ValueError):
        configured = {}
    configured = {key: value for key, value in configured.items()
                  if isinstance(value, str) and '\x00' not in value} if isinstance(configured, dict) else {}
    executable = 'audiocpp_cli.exe' if os.name == 'nt' else 'audiocpp_cli'
    cli = Path(os.environ.get('MYMIO_REVOICE_LATENTSYNC_CLI') or configured.get('cli') or bundle / executable)
    weights = Path(os.environ.get('MYMIO_REVOICE_LATENTSYNC_WEIGHTS') or configured.get('weights') or bundle / 'latentsync-1.6-q8_0-f16.gguf')
    backend = str(os.environ.get('MYMIO_REVOICE_LATENTSYNC_BACKEND') or configured.get('backend') or 'vulkan').lower()
    ffmpeg = ffmpeg_tool('ffmpeg', required=False)
    if backend not in ('vulkan', 'cpu') or not (ffmpeg and cli.is_file() and weights.is_file()):
        return None
    try:
        weights = weights.resolve(strict=True)
        stat = weights.stat()
        if not _is_latentsync(weights, (stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_ino)):
            return None
    except OSError:
        return None
    return cli.resolve(), weights, Path(ffmpeg).resolve(), backend


def available(store):
    return _assets(store) is not None


def proposal_available(store):
    """Check installed files without starting the face detector or LatentSync."""
    return bool(runtime_installed(store) and ffmpeg_tool('ffmpeg', required=False)
                and _face_models.matches(FACE_MODEL, 232_589, FACE_MODEL_SHA256)
                and _face_models.matches(ACTIVE_SPEAKER_MODEL, 4_106_051, ACTIVE_SPEAKER_SHA256))


def _candidate_windows(cues, duration):
    first, alternates = [], []
    for cue in cues:
        start, end, score = (cue.get(key) for key in ('start', 'end', 'confidence'))
        if cue.get('keep_original') or any(type(value) not in (float, int) or not math.isfinite(value)
                                           for value in (start, end)):
            continue
        if not 0 <= start < end <= duration + .02 or end - start < .64:
            continue
        confidence = score if type(score) in (float, int) and math.isfinite(score) else .65
        if end - start <= 1.5:
            first.append((-confidence, start, end))
        else:
            # A long line may span several shots. Check shorter windows inside it.
            first.append((-confidence, start + .12, start + 1.32))
            midpoint = (start + end) / 2
            alternates.extend(((-confidence, midpoint - .6, midpoint + .6), (-confidence, end - 1.32, end - .12)))
    ranked = sorted(first) + sorted(alternates)
    windows = {}
    for _, start, end in ranked:
        first_frame = math.ceil(start * FPS - 1e-8)
        last_frame = math.floor(end * FPS + 1e-8)
        if last_frame - first_frame >= 14:
            windows.setdefault((first_frame, last_frame), {'start': first_frame / FPS, 'end': last_frame / FPS})
        if len(windows) == 8:
            break
    return list(windows.values())


def propose_masks(store, video, cues, cancel, *, source_audio=None, max_masks=1):
    """Find short dialogue windows with one stable face and matching mouth motion."""
    default = {'status': 'no_confident_face', 'masks': [], 'reviewed_windows': 0}
    try:
        if not proposal_available(store):
            return {**default, 'status': 'unavailable',
                    'message': 'Automatic face analysis is unavailable. Repair the local import tools to use it.'}
        ffmpeg = ffmpeg_tool('ffmpeg')
        width, height, duration = _video_info(ffmpeg, video, cancel)
        windows = _candidate_windows(cues, duration)
        if not windows:
            return default
        request = {'ffmpeg': str(ffmpeg), 'video': str(Path(video).resolve()), 'width': width, 'height': height,
                   'audio': str(Path(source_audio or video).resolve()), 'max_masks': max(1, min(3, max_masks)),
                   'windows': windows}
        with tempfile.TemporaryDirectory(prefix='revoice-face-probe-') as directory:
            manifest = Path(directory) / 'windows.json'
            manifest.write_text(json.dumps(request, allow_nan=False), encoding='utf-8')
            raw = run_process([runtime_python(store), '-X', 'utf8', '-m', 'mymio_heart.revoice_face_worker', manifest],
                              timeout=100, cancel=cancel, max_output=65536)
            result = json.loads(raw)
        masks = result['masks']
        if not isinstance(masks, list) or len(masks) > request['max_masks']:
            raise ValueError('Unexpected automatic mask response.')
        prior = []
        for mask in masks:
            _window(mask, width, height, duration)
            if not any(cue['start'] <= mask['start'] < mask['end'] <= cue['end'] for cue in windows):
                raise ValueError('Automatic face analysis returned an unrequested window.')
            if any(mask['start'] < end and start < mask['end'] for start, end in prior):
                raise ValueError('Automatic face analysis returned overlapping windows.')
            prior.append((mask['start'], mask['end']))
        aligned = []
        for mask in masks:
            first = math.ceil(mask['start'] * FPS - 1e-8)
            last = math.floor(mask['end'] * FPS + 1e-8)
            if last - first >= math.ceil(.4 * FPS):
                aligned.append({**mask, 'start': first / FPS, 'end': last / FPS})
        masks = aligned
        reviewed = result['reviewed_windows']
        if type(reviewed) is not int or not 0 <= reviewed <= len(request['windows']):
            raise ValueError('Unexpected number of checked windows.')
    except TimeoutError:
        return {**default, 'status': 'unavailable',
                'message': 'Automatic face analysis took too long. Select a short speaking shot for manual lip-sync.'}
    except (OSError, ValueError, KeyError, TypeError):
        log.debug('Revoice automatic face analysis did not finish.', exc_info=True)
        return {**default, 'status': 'unavailable',
                'message': 'Automatic face analysis could not read this shot. Manual lip-sync is still available.'}
    return {**default, 'status': 'ready' if masks else 'no_confident_face', 'masks': masks, 'reviewed_windows': reviewed}


def _video_info(ffmpeg, video, cancel):
    info = run_process([ffmpeg, '-hide_banner', '-nostdin', '-protocol_whitelist', 'file,pipe',
        '-i', video, '-map', '0:v:0', '-frames:v', '0', '-f', 'null', '-'],
        timeout=30, cancel=cancel, capture_stderr=True)
    header = info.partition('Stream mapping:')[0]
    duration = re.search(r'Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)', header)
    stream = next((line for line in header.splitlines() if 'Stream #0:' in line and 'Video:' in line), '')
    dimensions = re.search(r'\b(\d{2,5})x(\d{2,5})\b', stream)
    if duration is None or dimensions is None:
        raise ValueError('Revoice could not read the selected video frame size and duration.')
    hours, minutes, seconds = map(float, duration.groups())
    width, height = map(int, dimensions.groups())
    return width, height, hours * 3600 + minutes * 60 + seconds


def _window(mask, width, height, duration):
    keys = ('x', 'y', 'width', 'height', 'start', 'end')
    if not isinstance(mask, dict) or any(type(mask.get(key)) not in (int, float) or not math.isfinite(mask[key]) for key in keys):
        raise ValueError('Choose a face rectangle and the start and end of its speech.')
    x, y, w, h, start, end = (mask[key] for key in keys)
    if not (0 <= x < 1 and 0 <= y < 1 and 0 < w <= 1-x and 0 < h <= 1-y):
        raise ValueError('Keep the face rectangle fully inside the video frame.')
    if not (0 <= start < end <= duration + .02 and .4 - 1e-8 <= end-start <= 8 + 1e-8):
        raise ValueError('Choose one visible speaking turn between 0.4 and 8 seconds.')
    left, top = int(x*width)//2*2, int(y*height)//2*2
    crop_width, crop_height = int(w*width)//2*2, int(h*height)//2*2
    if min(crop_width, crop_height) < 160 or crop_width * crop_height > 1_700_000:
        raise ValueError('Use a face region at least 160 pixels across and crop out surrounding people.')
    return left, top, crop_width, crop_height, round(start*FPS), round(end*FPS)


def _feather(path, width, height):
    edge = min(24, width//10, height//10)
    horizontal = [min(255, round(255 * min(x, width-1-x) / edge)) for x in range(width)]
    with path.open('wb') as image:
        image.write(f'P5\n{width} {height}\n255\n'.encode('ascii'))
        for y in range(height):
            vertical = min(255, round(255 * min(y, height-1-y) / edge))
            image.write(bytes(min(x, vertical) for x in horizontal))


def _ffmpeg_path(ffmpeg, work):
    executable = 'ffmpeg.exe' if os.name == 'nt' else 'ffmpeg'
    directory = ffmpeg.parent
    if ffmpeg.name.casefold() != executable:
        # The bundled imageio executable has a versioned filename. audio.cpp
        # resolves FFmpeg by name in its own subprocess environment.
        alias = work / executable
        try:
            os.link(ffmpeg, alias)
        except OSError:
            shutil.copy2(ffmpeg, alias)
        directory = work
    return str(directory) + os.pathsep + os.environ.get('PATH', '')


def _mouth_motion(cli, weights, ffmpeg, backend, work, face, guide, cancel, report, *, threads=8):
    from .vulkan_backend import available_host_bytes

    env = {'PATH': _ffmpeg_path(ffmpeg, work), 'TMP': str(work), 'TEMP': str(work)}
    for device in (('vulkan', 'cpu') if backend == 'vulkan' else ('cpu',)):
        destination = work / device
        destination.mkdir()
        started = last_update = monotonic()

        def show_elapsed():
            nonlocal last_update
            instant = monotonic()
            if instant - last_update >= 10:
                last_update = instant
                progress = 32 if backend == 'vulkan' and device == 'cpu' else 30
                report('lipsync', progress, f'Generating mouth motion on the {"GPU" if device == "vulkan" else "CPU"}. '
                       f'{int(instant - started)} seconds elapsed.')

        try:
            run_process([cli, '--task', 'gen', '--family', 'latentsync', '--model', weights, '--backend', device,
                         '--threads', str(threads), '--audio', guide, '--session-option', 'latentsync.mem_saver=true',
                         '--request-option', f'reference_video_file={face}', '--request-option', 'num_inference_steps=8',
                         '--request-option', 'frames_per_chunk=8', '--request-option', 'guidance_scale=1.0',
                         '--request-option', 'cache_interval=3', '--out-dir', destination, '--log'],
                        cwd=destination, timeout=900, cancel=cancel, capture_stderr=True, env=env,
                        check_running=show_elapsed)
            return destination, device
        except TimeoutError as error:
            raise ValueError('Lip-sync took too long on this shot. Try a shorter speaking range.') from error
        except MediaToolError as error:
            diagnostic = error.diagnostic_tail.casefold()
            if 'face not detected' in diagnostic:
                raise ValueError('No face was detected in the mask. Select one clear face from forehead to chin.') from error
            gpu_failure = ('vk_error_' in diagnostic or 'vulkan' in diagnostic and any(
                token in diagnostic for token in ('no device', 'no vulkan device', 'not available', 'failed to initialize',
                                                   'initialization failed', 'could not allocate', 'out of memory')))
            if device == 'vulkan' and gpu_failure:
                if cancel.is_set():
                    raise ImportCancelled() from error
                available = available_host_bytes()
                if available is not None and available < 6 * 1024**3:
                    raise ValueError('GPU lip-sync stopped and there is too little free memory for CPU lip-sync. '
                                     'Free memory and retry this shot.') from error
                report('lipsync', 32, 'GPU lip-sync could not start. Retrying this shot on the CPU.')
                continue
            raise ValueError('The local lip-sync tool stopped. Check the local tools or choose a shorter speaking shot.') from error


def _guide_audio(ff, dubbed, guide, first, last):
    samples = (last - first) * (GUIDE_RATE // FPS)
    ff('-ss', f'{first / FPS:.6f}', '-protocol_whitelist', 'file,pipe', '-i', dubbed, '-vn', '-map', '0:a:0',
       '-af', f'aresample={GUIDE_RATE},apad=whole_len={samples},atrim=end_sample={samples}',
       '-t', f'{(last - first) / FPS:.6f}', '-ac', '1', '-c:a', 'pcm_s16le', guide)
    with wave.open(str(guide), 'rb') as reader:
        if reader.getnframes() != samples:
            raise ValueError('The selected range does not have a complete lip-sync guide.')
        spoken = array('h', reader.readframes(samples))
    if sys.byteorder != 'little':
        spoken.byteswap()
    if max(spoken) - min(spoken) < 16:
        raise ValueError('This range has no audible dubbed speech. Select part of a spoken line.')


def render(store, video, dubbed, output, mask, cancel, report=None, *, output_audio=None):
    assets = _assets(store)
    if not assets:
        raise ValueError('Install the local LatentSync runner and compatible model before rendering a face mask.')
    cli, weights, ffmpeg, backend = assets
    video, dubbed, output = [Path(path).resolve() for path in (video, dubbed, output)]
    mixed = Path(output_audio).resolve() if output_audio is not None else dubbed
    if output in (video, dubbed, mixed):
        raise ValueError('Choose a new destination for the lip-sync preview.')
    width, height, duration = _video_info(ffmpeg, video, cancel)
    x, y, w, h, first, last = _window(mask, width, height, duration)
    start = first / FPS
    if shutil.disk_usage(output.parent).free < w*h*3*(last-first+8) + 128*1024**2:
        raise ValueError('Free space for this face mask or choose a shorter speaking turn.')
    report = report or (lambda *_args: None)
    with tempfile.TemporaryDirectory(prefix='face-mask-', dir=output.parent) as temporary:
        work = Path(temporary)
        face, guide, matte = work/'face.mp4', work/'guide.wav', work/'matte.pgm'
        candidate = work/'rendered.mp4'

        def ff(*args):
            return run_process([ffmpeg, '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', *args],
                               timeout=180, cancel=cancel, capture_stderr=True)

        report('lipsync', 10, 'Preparing the selected face and matching dubbed audio.')
        _guide_audio(ff, dubbed, guide, first, last)
        # Seek on the model frame grid with one second of preroll for VFR sources.
        # Only the crop is sampled at 25 FPS, and FFmpeg stops after its last frame.
        seek = max(0, first - FPS)
        crop = (f'fps={FPS}:start_time=0,trim=start_frame={first-seek},'
                f'setpts=PTS-STARTPTS,crop={w}:{h}:{x}:{y}')
        ff('-ss', f'{seek / FPS:.6f}', '-protocol_whitelist', 'file,pipe', '-noautorotate', '-i', video,
           '-an', '-vf', crop, '-frames:v', str(last - first),
           '-c:v', 'libx264', '-threads:v', '3', '-preset', 'fast', '-crf', '15', face)
        report('lipsync', 30, 'Generating mouth motion for the selected speaking turn.')
        results, backend = _mouth_motion(cli, weights, ffmpeg, backend, work, face, guide, cancel, report,
                                         threads=threads_for(store, default=8))
        raw = results/'latentsync_video_rgb24.rgb'
        try:
            spec = json.loads((results/'latentsync_video.json').read_text('utf-8'))
            frames, residue = divmod(raw.stat().st_size, w*h*3)
            if ((spec['width'], spec['height'], round(spec['fps']), spec['format']) != (w, h, FPS, 'rgb24')
                or residue or frames < last-first-1 or frames != spec['frames']):
                raise ValueError('Unexpected video frames.')
        except (ValueError, KeyError, TypeError, OSError) as error:
            raise ValueError('LatentSync did not return a complete face edit. Check the mask and retry.') from error
        _feather(matte, w, h)
        report('lipsync', 85, 'Blending the face region back into the original video.')
        applied_frames = min(frames, last-first)
        end = (first + applied_frames) / FPS
        graphs = ('[0:v]setpts=PTS-STARTPTS[base];'
                  f'[1:v][2:v]alphamerge=shortest=1,trim=end_frame={applied_frames},fade=t=in:s=0:n=2:alpha=1,'
                  f'fade=t=out:s={applied_frames-3}:n=2:alpha=1,setpts=PTS+{start:.6f}/TB[patch];'
                  f"[base][patch]overlay={x}:{y}:eof_action=pass:repeatlast=0:enable='gte(t,{start:.6f})*lt(t,{end:.6f})'[result]")
        audio_input, audio_output = ([], ['-map', '0:a:0', '-c:a', 'copy']) if mixed == video else (
            ['-protocol_whitelist', 'file,pipe', '-i', mixed],
            ['-map', '3:a:0', '-af', 'apad', '-c:a', 'aac', '-b:a', '192k', '-shortest'])
        ff('-protocol_whitelist', 'file,pipe', '-noautorotate', '-i', video,
           '-f', 'rawvideo', '-pixel_format', 'rgb24', '-video_size', f'{w}x{h}', '-framerate', str(FPS), '-i', raw,
           '-loop', '1', '-framerate', str(FPS), '-i', matte, *audio_input,
           '-filter_complex', graphs, '-map', '[result]', *audio_output, '-fps_mode', 'passthrough',
           '-enc_time_base:v', 'filter',
           '-c:v', 'libx264', '-threads:v', '3', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p',
           '-movflags', '+faststart', candidate)
        encoded_width, encoded_height, encoded_duration = _video_info(ffmpeg, candidate, cancel)
        if (encoded_width, encoded_height) != (width, height) or abs(encoded_duration-duration) > .12:
            raise ValueError(f'The lip-sync export returned {encoded_width}×{encoded_height} at {encoded_duration:.2f}s. '
                             f'Expected {width}×{height} at {duration:.2f}s.')
        if cancel.is_set():
            raise ImportCancelled()
        candidate.replace(output)
    report('lipsync', 100, 'The masked lip-sync preview is ready.')
    return {'start': start, 'end': end, 'frames': applied_frames, 'backend': backend}

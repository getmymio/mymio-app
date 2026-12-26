"""Bounded media acquisition; source URLs never become shell command text."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
import array
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import parse_qs, urlparse
import wave

from fastapi import HTTPException
from .voice_import_files import atomic_json

MAX_UPLOAD = 256 * 1024 * 1024
MAX_SOURCE_SECONDS = 30 * 60
MAX_RANGE_SECONDS = 360
MAX_OUTPUT = 4 * 1024 * 1024


class ImportCancelled(Exception):
    pass


class MediaToolError(ValueError):
    """Public actionable reason plus bounded, redacted local diagnostics."""
    def __init__(self, reason_code, message, diagnostic='', returncode=None):
        super().__init__(message)
        self.reason_code, self.diagnostic_tail, self.returncode = reason_code, redact_diagnostic(diagnostic), returncode


def redact_diagnostic(value):
    value = str(value)[-32768:]
    value = re.sub(r'https?://[^\s<>]+', '[media URL redacted]', value, flags=re.I)
    value = re.sub(r'(?im)^.*(?:authorization:|cookie:|set-cookie:|password[=:]|access_token[=:]|refresh_token[=:]).*$', '[credential line redacted]', value)
    value = re.sub(r'\bhf_[A-Za-z0-9]{10,}\b', '[token redacted]', value)
    return value.encode('utf-8', errors='replace').decode('utf-8')[-16384:]


def process_failure(command, diagnostic, returncode):
    text = diagnostic.lower()
    if any(token in text for token in ('sign in to confirm', 'login required', 'cookies-from-browser', 'private video', 'members-only')):
        code, message = 'source_access_required', 'YouTube requires account access or is blocking this request. Upload a local copy you are allowed to use, or try another public video.'
    elif any(token in text for token in ('video unavailable', 'video has been removed', 'copyright', 'not available in your country')):
        code, message = 'source_unavailable', 'This video is unavailable to the downloader. Choose another public video or upload a local recording.'
    elif any(token in text for token in ('javascript runtime', 'challenge solving failed', 'n challenge', 'signature solving')):
        code, message = 'youtube_challenge_failed', 'YouTube changed or rejected its playback challenge. Retry to refresh the media address; if it persists, repair the import tools or upload a local file.'
    elif any(token in text for token in ('403', 'forbidden', 'http error 429', 'too many requests')):
        code, message = 'youtube_media_denied', 'YouTube refused the media download. Mymio can retry with a fresh media address; if it persists, wait or upload a local recording.'
    elif any(token in text for token in ('timed out', 'timeout', 'connection reset', 'temporarily unavailable', 'network is unreachable', 'unable to download webpage', 'http error 5')):
        code, message = 'network_transient', 'The media connection was interrupted. Retry the source; your saved recordings are kept.'
    elif 'requested format is not available' in text or 'no video formats' in text:
        code, message = 'source_format_unavailable', 'YouTube did not provide a usable audio format. Retry to refresh the format list, or upload a local file.'
    elif any(token in text for token in ('no space left', 'disk full', 'not enough space')):
        code, message = 'insufficient_disk', 'The media tool ran out of working space. Remove an unused import or choose a shorter range, then retry.'
    elif any(token in text for token in ('out of memory', 'memoryerror', 'bad allocation')):
        code, message = 'insufficient_memory', 'Local analysis ran out of memory. Close other heavy tasks, choose a shorter range or use the smaller transcription model.'
    elif 'modulenotfounderror' in text or 'dll load failed' in text:
        code, message = 'runtime_dependency_failed', 'A local import dependency could not load. Repair the import tools from this page, then retry.'
    elif any(token in text for token in ('invalid data found', 'moov atom not found', 'could not find codec', 'does not contain any stream')):
        code, message = 'audio_decode_failed', 'The selected audio could not be decoded. Try another range, or upload a WAV, MP3, M4A or WebM recording.'
    else:
        native = any('voice_import_worker' in str(part) for part in command)
        code = 'analysis_worker_failed' if native else 'media_tool_failed'
        message = 'Local audio analysis stopped unexpectedly. Open this import’s stage log, repair its tools if needed, and retry.' if native else 'The media tool could not complete this stage. Open this import’s stage log and retry, or upload a local recording.'
    return MediaToolError(code, message, diagnostic, returncode)


def now():
    return datetime.now(timezone.utc).isoformat()


def contained(root, path):
    root, path = Path(root).resolve(), Path(path).resolve()
    if not path.is_relative_to(root) or path == root:
        raise ValueError('The import file is outside its owned workspace.')
    return path


def youtube_url(value):
    if not isinstance(value, str) or len(value) > 2048:
        raise ValueError('Paste one YouTube video link.')
    parsed = urlparse(value.strip())
    if parsed.scheme != 'https' or parsed.username or parsed.password or parsed.port not in (None, 443):
        raise ValueError('Use a secure YouTube video link.')
    host = (parsed.hostname or '').lower()
    parts = parsed.path.strip('/').split('/')
    if host in ('youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'):
        if parsed.path == '/watch':
            identifier = parse_qs(parsed.query).get('v', [''])[0]
        elif len(parts) == 2 and parts[0] in ('shorts', 'embed', 'live'):
            identifier = parts[1]
        else:
            raise ValueError('Use one video link; channels and playlists cannot be imported.')
    elif host == 'youtu.be' and len(parts) == 1:
        identifier = parts[0]
    else:
        raise ValueError('Only youtube.com and youtu.be video links are supported.')
    if not re.fullmatch(r'[A-Za-z0-9_-]{11}', identifier):
        raise ValueError('This YouTube link does not contain a valid video ID.')
    return f'https://www.youtube.com/watch?v={identifier}', identifier


def youtube_start(value):
    """Public watch, short, embed and share links can carry a proposed time."""
    parsed = urlparse(value.strip())
    for part in (parsed.query, parsed.fragment):
        args = parse_qs(part)
        for key in ('t', 'start'):
            if key not in args:
                continue
            text = args[key][0].lower()
            if re.fullmatch(r'[0-9]{1,9}(?:\.[0-9]{1,6})?s?', text):
                return float(text.removesuffix('s'))
            match = re.fullmatch(r'(?:(\d{1,6})h)?(?:(\d{1,6})m)?(?:(\d{1,6})s)?', text)
            if match and any(match.groups()):
                h, m, s = (int(v or 0) for v in match.groups())
                return float(h*3600+m*60+s)
    return 0.


def _terminate(process):
    if process.poll() is not None:
        return
    if sys.platform == 'win32':
        subprocess.run(['taskkill.exe', '/PID', str(process.pid), '/T', '/F'],
                       capture_output=True, timeout=15, creationflags=subprocess.CREATE_NO_WINDOW)
    else:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    try:
        process.wait(timeout=8)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=8)


@contextmanager
def cooperative_media_pause(folder, speech_busy):
    """Pause an owned CPU worker at model boundaries while speech owns the engine."""
    if speech_busy is None:
        yield None, None
        return
    pause = folder / ('.speech-' + os.urandom(8).hex() + '.pause')
    acknowledgement = pause.with_suffix('.paused')

    def status():
        if speech_busy():
            if not pause.exists():
                pause.touch()
        else:
            pause.unlink(missing_ok=True)
        return acknowledgement.is_file()

    try:
        status()
        yield str(pause), status
    finally:
        pause.unlink(missing_ok=True)
        acknowledgement.unlink(missing_ok=True)


def run_process(command, *, timeout=90, cancel=None, progress=None, cwd=None, max_output=MAX_OUTPUT, capture_stderr=False, accept_codes=(0,), pause_status=None, ffmpeg_elapsed=None, env=None, check_running=None, status_line=None):
    """Join the owned process tree before acknowledging cancellation or timeout."""
    cancel = cancel or threading.Event()
    if cancel.is_set():
        raise ImportCancelled()
    environment = dict(os.environ, PYTHONUTF8='1', PYTHONIOENCODING='utf-8',
                       OMP_NUM_THREADS='2', OPENBLAS_NUM_THREADS='2', MKL_NUM_THREADS='2')
    environment['PYTHONPATH'] = str(Path(__file__).resolve().parents[1])
    environment.update(env or {})
    options = {'creationflags': subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP} if sys.platform == 'win32' else {'start_new_session': True}
    with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
        process = subprocess.Popen([str(arg) for arg in command], stdin=subprocess.DEVNULL,
                                   stdout=output, stderr=errors, cwd=cwd, env=environment, **options)
        previous, active_seconds, offset = time.monotonic(), 0., 0
        try:
            while True:
                if cancel.is_set():
                    raise ImportCancelled()
                if check_running is not None:
                    check_running()
                finished = process.poll() is not None
                instant = time.monotonic()
                if finished or pause_status is None or not pause_status():
                    active_seconds += instant-previous
                previous = instant
                if not finished and active_seconds > timeout:
                    raise TimeoutError('This import stage took too long. Its owned process was stopped; you can retry.')
                if output.seek(0, 2) > max_output or errors.seek(0, 2) > max_output:
                    raise ValueError('The media tool produced too much diagnostic output.')
                if progress or ffmpeg_elapsed or status_line:
                    output.seek(offset)
                    lines = output.read().splitlines(keepends=True)
                    for line in lines:
                        if not line.endswith((b'\n', b'\r')):
                            break
                        offset += len(line)
                        if status_line:
                            status_line(line)
                        if ffmpeg_elapsed and line.startswith(b'out_time_us='):
                            microseconds = line.strip().split(b'=', 1)[1]
                            if microseconds.isdigit():
                                ffmpeg_elapsed(int(microseconds) / 1000000)
                        elif progress and line.startswith(b'MYMIO_PROGRESS '):
                            try:
                                progress(json.loads(line[len(b'MYMIO_PROGRESS '):]))
                            except (ValueError, TypeError):
                                pass
                if finished:
                    break
                time.sleep(.1)
            if cancel.is_set():
                raise ImportCancelled()
            output.seek(0)
            result = output.read(max_output + 1)
            errors.seek(0)
            diagnostic = errors.read(max_output + 1)
            if len(result) > max_output or len(diagnostic) > max_output:
                raise ValueError('The media tool produced too much diagnostic output.')
            if process.returncode not in accept_codes:
                # Native messages can contain signed media URLs and local paths.
                # Keep them out of API errors and shared logs.
                raise process_failure(command, diagnostic.decode('utf-8', errors='replace') or result.decode('utf-8', errors='replace'), process.returncode)
            return (diagnostic if capture_stderr else result).decode('utf-8', errors='replace')
        finally:
            _terminate(process)


def ffmpeg_tool(name, *, required=True):
    value = shutil.which(name)
    if not value:
        local = Path(__file__).resolve().parents[2] / '.runtime' / 'bin' / (name + ('.exe' if sys.platform == 'win32' else ''))
        if local.is_file():
            value = str(local)
    if not value and name == 'ffmpeg':
        try:
            import imageio_ffmpeg
            candidate = Path(imageio_ffmpeg.get_ffmpeg_exe())
            value = str(candidate) if candidate.is_file() else None
        except (ImportError, OSError, RuntimeError):
            pass
    if not value:
        if not required:
            return None
        raise ValueError(f'{name} is unavailable. Install the import tools from this page, or repair Mymio Setup.')
    return value


def _audio_tracks(duration, streams, *, timeline_origin=0.):
    tracks = []
    for index, stream in enumerate(streams):
        tags = stream.get('tags') or {}
        layout = str(stream.get('channel_layout') or '').strip()
        count = int(stream.get('channels') or 0)
        timing = {}
        try:
            raw_start = float(stream.get('start_time', timeline_origin)) - timeline_origin
            span = float(stream['duration'])
            first, last = max(0., raw_start), min(duration, raw_start + span)
            if math.isfinite(raw_start) and math.isfinite(span) and first < last:
                timing = {'start_time': first, 'end_time': last}
        except (KeyError, TypeError, ValueError):
            pass
        available = ['left', 'right'] if count == 2 else []
        if count >= 3 and layout in {'3.0', '3.1', '4.0', '4.1', '5.0', '5.0(side)', '5.1', '5.1(side)',
                                    '6.0', '6.1', '6.1(back)', '7.0', '7.1', '7.1(wide)', '7.1(wide-side)'}:
            available = ['left', 'right', 'center']
        tracks.append({'index': index, 'channels': count, **timing,
                       'channel_layout': layout, 'channels_available': available,
                       'sample_rate': int(stream.get('sample_rate') or 0), 'codec': str(stream.get('codec_name') or 'unknown'),
                       'language': str(tags.get('language') or '')[:24], 'title': str(tags.get('title') or '')[:120]})
    if not tracks:
        raise ValueError('This file has no readable audio track.')
    default_timing = {'audio_start':tracks[0]['start_time'], 'audio_end':tracks[0]['end_time']} if 'end_time' in tracks[0] else {}
    return {'duration': duration, **default_timing, 'track_timing_version':2,
            **{key: tracks[0][key] for key in ('channels', 'sample_rate', 'codec')}, 'audio_tracks': tracks}


def inspected_channels(source):
    version = 'audio_track_version' if source.get('kind') == 'youtube' else 'track_timing_version'
    return 'audio_tracks' in source and source.get(version) == 2


def select_source_audio(source, track=None, channel=None, format_id=None, track_key=None):
    """Track numbers are ordinals among audio streams, independent of video streams."""
    tracks = source.get('audio_tracks') or [{'index': 0, 'channels': source.get('channels', 2),
                                          'sample_rate': source.get('sample_rate', 48000)}]
    if source['kind'] == 'youtube' and track is None and format_id is None and track_key is None and len(tracks) > 1:
        raise MediaToolError('source_track_selection_required',
                             'This video has multiple audio tracks. Choose and listen to the intended track before analysing.')
    if track_key is not None:
        matches = [row for row in tracks if row.get('selection_key') == track_key] if source['kind'] == 'youtube' else []
        if len(matches) != 1:
            raise MediaToolError('source_format_unavailable',
                                 'The audio tracks have changed. Refresh this recording and choose the intended track.')
        selected = matches[0]
    elif format_id is not None:
        if source['kind'] != 'youtube':
            raise ValueError('Choose a listed audio track for this local recording.')
        selected = next((row for row in tracks if row.get('format_id') == format_id), None)
    else:
        selected = next((row for row in tracks if row['index'] == (track or 0)), None)
    if selected is None:
        raise ValueError('This audio track is unavailable. Check the recording and choose a listed track.')
    available = selected.get('channels_available', ['left', 'right'] if selected.get('channels') == 2 else [])
    if channel is not None and channel not in available:
        raise ValueError('Choose a listed channel. Left and right require stereo or a known surround layout; centre requires a mapped centre channel.')
    return {**source, 'audio_start': selected.get('start_time', 0.), 'audio_end': selected.get('end_time', source.get('duration')),
            'channels': selected.get('channels') or 2, 'sample_rate': selected.get('sample_rate') or 48000,
            'audio_track': selected['index'], 'audio_channel': channel, '_format_id': selected.get('format_id'),
            '_track_identity': selected.get('identity')}


def _local_audio_extent(path, track, duration, cancel):
    # FFmpeg's header duration describes the container. The first decoded
    # audio PTS and a packet-copy pass measure one track on that same clock.
    # Packet copy reads the local container without decoding the whole video.
    base = [ffmpeg_tool('ffmpeg'), '-hide_banner', '-nostdin', '-protocol_whitelist', 'file,pipe']
    stream = ['-i', str(path), '-map', f'0:a:{track}']
    first = run_process([*base, '-v', 'info', *stream, '-af', 'ashowinfo', '-frames:a', '1',
                         '-f', 'null', '-'], timeout=30, cancel=cancel, capture_stderr=True)
    start = re.search(r'\bpts_time:([-+\d.eE]+)', first)
    if not start:
        return {}
    progress = run_process([*base, '-v', 'error', *stream, '-c:a', 'copy', '-f', 'null', '-',
                            '-progress', 'pipe:1'], timeout=30, cancel=cancel)
    times = re.findall(r'^out_time_us=(-?\d+)\r?$', progress, re.MULTILINE)
    if not times:
        return {}
    left, right = max(0., float(start[1])), min(duration, int(times[-1])/1_000_000)
    if not math.isfinite(left) or right <= left:
        return {}
    return {'start_time': left, 'duration': right-left}


def refresh_local_track(source, track, cancel=None):
    if not inspected_channels(source):
        source = {**source, **inspect_media(source['_path'], cancel=cancel)}
    rows = source.get('audio_tracks') or []
    selected = next((row for row in rows if row['index'] == (track or 0)), None)
    if selected is None or 'end_time' in selected:
        return source
    extent = _local_audio_extent(source['_path'], selected['index'], source['duration'], cancel)
    if not extent:
        return source
    first, last = extent['start_time'], extent['start_time'] + extent['duration']
    measured = {**selected, 'start_time':first, 'end_time':last}
    return {**source, **({'audio_start':first, 'audio_end':last} if selected['index']==0 else {}),
            'audio_tracks':[measured if row is selected else row for row in rows]}


def inspect_media(path, *, cancel=None):
    # The existing Windows bootstrap bundles FFmpeg but not FFprobe. Integer
    # PCM WAV headers need neither tool; other files use a zero-length FFmpeg
    # decode to inspect bounded headers without decoding a 30-minute source.
    try:
        with wave.open(str(path), 'rb') as source:
            frames, rate, channels, width = source.getnframes(), source.getframerate(), source.getnchannels(), source.getsampwidth()
            duration = frames/rate if rate else 0
            if not 0 < duration <= MAX_SOURCE_SECONDS or not 8000 <= rate <= 192000 or not 1 <= channels <= 8 or width not in (1, 2, 3, 4):
                raise ValueError('Use a finite recording up to 30 minutes at 8–192 kHz.')
            if frames*channels*width > Path(path).stat().st_size:
                raise ValueError('This WAV source is truncated. Export it again before importing.')
            if channels <= 2:
                return _audio_tracks(duration, [{'sample_rate': rate, 'channels': channels, 'duration': duration, 'codec_name': f'pcm_s{width*8}le'}])
    except (wave.Error, EOFError):
        pass
    probe = ffmpeg_tool('ffprobe', required=False)
    if not probe:
        output = run_process([ffmpeg_tool('ffmpeg'), '-hide_banner', '-nostdin',
            '-protocol_whitelist', 'file,pipe', '-probesize', '5000000', '-analyzeduration', '5000000',
            '-guess_layout_max', '0', '-i', str(path), '-map', '0:a:0', '-t', '0', '-f', 'null', '-'], timeout=30, cancel=cancel,
            capture_stderr=True, accept_codes=(0, 1))
        timing = re.search(r'^\s*Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)', output, re.MULTILINE)
        header = output.split('Stream mapping:')[0].split('Output #')[0]
        audio = re.findall(r'^\s*Stream #0:\d+(?:\[[^\]]*\])?(?:\(([^)]*)\))?: Audio:\s*([^,\n]+),\s*(\d+) Hz,\s*([^,\n]+)', header, re.MULTILINE)
        if timing is None or not audio:
            raise ValueError('This file has no readable finite audio track. Export it as WAV, MP3, M4A or WebM and retry.')
        duration = int(timing[1])*3600 + int(timing[2])*60 + float(timing[3])
        if not math.isfinite(duration) or not 0 < duration <= MAX_SOURCE_SECONDS:
            raise ValueError('Local source files must contain between 0 and 30 minutes of audio.')
        def channel_count(layout):
            layout = layout.split('(')[0].strip()
            if layout=='mono': return 1
            if layout=='stereo': return 2
            if re.fullmatch(r'\d+\.\d+', layout):
                return sum(map(int, layout.split('.')))
            match = re.fullmatch(r'(\d+) channels?', layout)
            return int(match[1]) if match else {'quad':4, 'hexagonal':6, 'octagonal':8}.get(layout, 0)
        streams = [{'channels': channel_count(layout), 'channel_layout': layout, 'sample_rate': rate,
                    'codec_name': codec.split()[0], 'tags': {'language': lang}} for lang, codec, rate, layout in audio]
        # Most recordings have only one or two tracks. Cap initial probe I/O
        # for containers with many streams; further tracks are checked on use.
        for index, stream in enumerate(streams[:4]):
            try:
                stream.update(_local_audio_extent(path, index, duration, cancel))
            except (MediaToolError, TimeoutError):
                continue  # A separate unreadable track cannot veto a usable one.
        return _audio_tracks(duration, streams)
    output = run_process([probe, '-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_entries',
                          'format=duration,start_time:stream=codec_type,sample_rate,channels,channel_layout,codec_name,start_time,duration:stream_tags=language,title', '-of', 'json', str(path)],
                         timeout=30, cancel=cancel)
    try:
        value = json.loads(output)
        duration = float(value['format']['duration'])
        audio = [stream for stream in value['streams'] if stream.get('codec_type') == 'audio']
    except (KeyError, ValueError, TypeError, StopIteration) as error:
        raise ValueError('This file has no readable, finite audio track.') from error
    if not math.isfinite(duration) or duration <= 0 or duration > MAX_SOURCE_SECONDS:
        raise ValueError('Local source files must contain between 0 and 30 minutes of audio. Choose a shorter source first.')
    try:
        origin = float(value['format'].get('start_time', 0.))
    except (ValueError, TypeError):
        origin = 0.
    return _audio_tracks(duration, audio, timeline_origin=origin if math.isfinite(origin) else 0.)


def _ytdlp(python):
    command = [str(python), '-X', 'utf8', '-m', 'yt_dlp', '--ignore-config', '--no-plugin-dirs',
               '--no-playlist', '--no-warnings', '--no-progress', '--socket-timeout', '15', '--retries', '1']
    node = shutil.which('node')
    if node:
        command.extend(['--js-runtimes', f'node:{node}'])
    ffmpeg = ffmpeg_tool('ffmpeg', required=False)
    if ffmpeg:
        command.extend(['--ffmpeg-location', ffmpeg])
    return command


def _youtube_track(item):
    language = str(item.get('language') or '')[:24]
    display = str(item.get('format_note') or '').partition(',')[0].strip()
    provider = item.get('audio_track')
    provider = provider if isinstance(provider, dict) else {}
    provider_id = str(item.get('audio_track_id') or provider.get('id') or '')[:80]
    name = str(provider.get('displayName') or display).removesuffix(' (default)').strip()[:120]
    preference = item.get('language_preference')
    roles = (
        ('description', ('descriptive', 'audio description'), preference == -10 or language.endswith('-desc')),
        ('commentary', ('commentary',), False),
        ('original', ('original',), preference == 10),
        ('auto-dubbed', ('auto-dubbed', 'automatically dubbed', 'auto dubbed'), False),
        ('dubbed', ('dubbed', 'dub'), False),
    )
    role = next((key for key, labels, hinted in roles
                 if hinted or any(re.search(rf'\b{label}\b', name, flags=re.I) for label in labels)), '')
    language = language.removesuffix('-desc')
    # A provider display name can distinguish two tracks in the same
    # language and role, unlike a generic encoding quality label.
    name = name if provider or role and name.casefold() not in ('low', 'medium', 'high', 'drc') else ''
    return language, role, name, [language.casefold(), role, provider_id, name.casefold()]


def _youtube_audio_tracks(formats):
    # The provider orders formats by preference. Its format IDs and numbered
    # suffixes describe encodings, not stable audio-track IDs.
    available = [item for item in formats if item.get('acodec') not in (None, 'none') and not item.get('has_drm')
                 and re.fullmatch(r'[A-Za-z0-9_.-]{1,80}', str(item.get('format_id') or ''))]
    tracks = {}
    for item in reversed([item for item in available if item.get('vcodec') == 'none'] or available):
        language, role, name, identity = _youtube_track(item)
        key = tuple(identity)
        uncompressed_dynamics = not re.search(r'\bdrc\b', str(item.get('format_note') or ''), flags=re.I)
        if key in tracks and (not uncompressed_dynamics or tracks[key][0]):
            continue
        selection_key = hashlib.sha256(json.dumps(identity).encode()).hexdigest() if any(identity) else None
        tracks[key] = uncompressed_dynamics, {'language': language, 'format_id': str(item['format_id']), 'title': name, 'role': role,
                                              'identity': identity, 'selection_key': selection_key,
                                              'channels': int(item.get('audio_channels') or 0),
                                              'sample_rate': int(item.get('asr') or 0)}
    return [{'index': index, **row} for index, (_, row) in enumerate(tracks.values())]


def inspect_youtube(python, url, *, cancel=None):
    canonical, identifier = youtube_url(url)
    output = run_process([*_ytdlp(python), '--skip-download', '--dump-single-json', canonical], timeout=65, cancel=cancel)
    try:
        value = json.loads(output)
        duration = float(value['duration'])
    except (KeyError, ValueError, TypeError) as error:
        raise ValueError('YouTube did not provide a finite duration. Try a normal video or upload a local file.') from error
    if value.get('_type') in ('playlist', 'multi_video') or value.get('is_live') or value.get('live_status') in ('is_live', 'is_upcoming', 'post_live'):
        raise ValueError('Live streams and playlists are not supported. Choose a normal video or upload a local recording.')
    if not math.isfinite(duration) or duration <= 0:
        raise ValueError('This video has no finite audio duration.')
    tracks = _youtube_audio_tracks(value.get('formats') or [])
    if not tracks:
        raise MediaToolError('source_format_unavailable',
                             'YouTube did not list a playable audio track for this video. Refresh the downloader or upload a local recording.')
    return {'kind': 'youtube', 'title': str(value.get('title') or 'YouTube video')[:250],
            'duration': duration, 'url': canonical, 'video_id': identifier, 'audio_tracks': tracks,
            'audio_track_version': 2, 'suggested_start': youtube_start(url)}


def _rebind_youtube_format(python, source, cancel):
    refreshed = inspect_youtube(python, source['url'], cancel=cancel)
    identity = source.get('_track_identity')
    tracks = refreshed['audio_tracks']
    exact = [row for row in tracks if row.get('format_id') == source.get('_format_id')]
    if identity and any(identity):
        matches = [row for row in tracks if row['identity'] == identity]
    else:
        # No semantic identity in a legacy or unlabelled listing. An
        # unchanged format ID alone cannot distinguish a refreshed dub.
        matches = exact if len(tracks) == 1 and not any(tracks[0]['identity']) else []
    if len(matches) != 1:
        raise MediaToolError('source_format_unavailable',
                             'YouTube changed the available audio tracks. Check the link again and select the intended track.')
    rebound = select_source_audio({**source, **refreshed}, channel=source.get('audio_channel'),
                                  format_id=matches[0]['format_id'])
    return {**rebound, 'audio_track': source.get('audio_track', rebound['audio_track'])}


YOUTUBE_FORMAT_STAMP = 'before_dl:%(.{format_id,language,language_preference,format_note,audio_track_id,audio_track})j'


def _verify_youtube_format(output, source):
    try:
        metadata = json.loads(output.strip())
    except ValueError:
        metadata = {}
    if (not isinstance(metadata, dict) or metadata.get('format_id') != source['_format_id']
            or _youtube_track(metadata)[-1] != source['_track_identity']):
        raise MediaToolError('source_format_unavailable', 'YouTube returned a different audio track. Mymio will recheck the intended track.')


def check_range(source, start, end):
    if not all(type(number) in (int, float) and math.isfinite(number) for number in (start, end)):
        raise ValueError('Choose finite start and end times.')
    if start < 0 or end <= start or end > source['duration'] + .02 or end - start > MAX_RANGE_SECONDS + 1e-7 or end - start < .3:
        raise ValueError('Choose a range of 0.3 to 360 seconds that stays inside the source.')


def _first_audio_timestamp(media, cancel):
    log = run_process([ffmpeg_tool('ffmpeg'), '-v', 'info', '-nostdin', '-protocol_whitelist', 'file,pipe',
                       '-copyts', '-i', str(media), '-map', '0:a:0', '-af', 'ashowinfo', '-frames:a', '1',
                       '-f', 'null', '-'], capture_stderr=True, timeout=30, cancel=cancel)
    match = re.search(r'\bpts_time:([-+\d.eE]+)', log)
    if match:
        stamp = float(match[1])
        if math.isfinite(stamp):
            return stamp
    raise MediaToolError('range_origin_unverified', 'The downloaded audio has no usable source timestamps. Upload the local recording and choose the same range.')


def unverified_youtube_range(record):
    acquisition = record.get('acquisition') or {}
    return ((record.get('source') or {}).get('kind') == 'youtube' and (record.get('start') or 0) > 0
            and acquisition.get('strategy') != 'whole-short-audio'
            and acquisition.get('range_origin') not in ('source-zero', 'source-pts'))


def reusable_master(record, folder, cancel=None):
    """Only resume a complete decoder output belonging to the original selection."""
    path = Path(record.get('master_path') or '')
    expected = record.get('sha256')
    if (not expected or unverified_youtube_range(record) or path.resolve() != (Path(folder)/'master.wav').resolve()
            or not path.is_file() or record.get('source_offset') != record.get('start')):
        return False
    try:
        with wave.open(str(path), 'rb') as audio:
            actual_duration = audio.getnframes() / audio.getframerate()
        if abs(actual_duration - record['duration']) > .002:
            return False
        full_short = (record.get('acquisition') or {}).get('complete_stream')
        if abs(actual_duration - (record['end'] - record['start'])) > (2 if full_short else .3):
            return False
    except (EOFError, OSError, ValueError, TypeError, KeyError, wave.Error):
        return False
    checksum = hashlib.sha256()
    with path.open('rb') as stream:
        for packet in iter(lambda: stream.read(1024*1024), b''):
            if cancel is not None and cancel.is_set():
                raise ImportCancelled()
            checksum.update(packet)
    return checksum.hexdigest() == expected


def acquire_master(python, source, folder, start, end, *, cancel=None, progress=None):
    check_range(source, start, end)
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    if source['kind'] == 'youtube':
        # Keep previous downloads available for diagnosis when a retry changes
        # formats or is interrupted. Only a verified decode replaces them.
        pending = folder/'download.pending'
        if pending.resolve() != folder.resolve()/'download.pending':
            raise ValueError('The import download folder is unavailable. Start a new import.')
        pending.mkdir(exist_ok=True)
        def discard_partials():
            for partial in pending.glob('acquired.*'):
                if partial.is_file() or partial.is_symlink():
                    partial.unlink(missing_ok=True)
        discard_partials()
        try:
            return _decode_master(python, source, folder, start, end, pending, cancel, progress)
        finally:
            discard_partials()
            if not any(pending.iterdir()):
                pending.rmdir()
    return _decode_master(python, source, folder, start, end, None, cancel, progress)


def _decode_master(python, source, folder, start, end, download_folder, cancel, progress):
    acquisition = {'strategy': 'local-source', 'attempts': 0}
    if source['kind'] == 'youtube':
        # A previously interrupted attempt can contain a rebased or truncated
        # segment. Never allow yt-dlp's "already downloaded" path on a retry.
        template = download_folder / 'acquired.%(ext)s'
        short = source['duration'] <= MAX_RANGE_SECONDS
        complete = start < .001 and abs(end-source['duration']) < .02
        strategies = ['whole-short-audio', 'whole-short-audio'] if short and complete else ['selected-range', 'whole-short-audio' if short else 'selected-range', 'selected-range']
        refreshed = False
        use_zero_prefix = False
        for attempt, strategy in enumerate(strategies, 1):
            if cancel and cancel.is_set():
                raise ImportCancelled()
            if progress:
                progress({'stage': 'Downloading source audio', 'attempt': attempt, 'strategy': strategy})
            command = [*_ytdlp(python), '--force-overwrites', '--no-continue', '-f', source.get('_format_id') or 'bestaudio/best',
                       '--max-filesize', str(MAX_UPLOAD), '--output', str(template)]
            verify_track = source.get('_format_id') and any(source.get('_track_identity') or ())
            if verify_track:
                command.extend(['--no-simulate', '--print', YOUTUBE_FORMAT_STAMP])
            timestamped = strategy == 'selected-range' and start > 90 and not use_zero_prefix
            if strategy == 'selected-range':
                # For the first 90 seconds fetch from a known zero and crop
                # locally. Later ranges retain the input's presentation clock
                # through the packet-copy container, including fragment preroll.
                # A rebased packet copy cannot prove where a late excerpt began.
                fetch_start = max(0., start-2) if timestamped else 0.
                fetch_end = min(source['duration'], end+.25)
                command.extend(['--download-sections', f'*{fetch_start:.6f}-{fetch_end:.6f}'])
                mux = f'ffmpeg_o:-vn -fs {MAX_UPLOAD}'
                if timestamped:
                    mux += ' -copyts -avoid_negative_ts disabled -f matroska'
                command.extend(['--downloader-args', mux])
            try:
                output = run_process([*command, source['url']], timeout=120, cancel=cancel)
                if verify_track:
                    _verify_youtube_format(output, source)
                acquisition = {'strategy': strategy, 'attempts': attempt}
                matches = [path for path in download_folder.glob('acquired.*')
                           if re.fullmatch(r'acquired\.[a-zA-Z0-9]{1,10}', path.name)
                           and path.suffix not in ('.part', '.ytdl', '.temp')]
                if len(matches) != 1 or matches[0].stat().st_size > MAX_UPLOAD:
                    raise ValueError('The selected audio could not be downloaded within its size limit. Try uploading a local file.')
                media = matches[0]
                acquisition['range_origin'] = 'source-pts' if timestamped else 'source-zero'
                if timestamped:
                    first = _first_audio_timestamp(media, cancel)
                    if not start-60 <= first <= start+.002:
                        raise MediaToolError('range_origin_unverified', 'The downloaded timestamps do not cover the selected start. Upload the local recording and choose the same range.')
                    acquisition['first_audio_pts'] = first
                decode_all = False
                if strategy == 'whole-short-audio' and complete:
                    # YouTube rounds duration metadata. Keep a complete short
                    # stream when its measured length matches the selection.
                    acquired = inspect_media(media, cancel=cancel)
                    decode_all = acquired['duration'] <= MAX_RANGE_SECONDS and abs(acquired['duration']-source['duration']) <= 2
                    acquisition.update(acquired_duration=acquired['duration'], complete_stream=decode_all)
                return _decode_audio(source, folder, media, start, end, acquisition, cancel,
                                     timestamped=timestamped, decode_all=decode_all, download_folder=download_folder)
            except (MediaToolError, TimeoutError) as error:
                diagnostics = folder / 'diagnostics'
                diagnostics.mkdir(exist_ok=True)
                (diagnostics / f'download-attempt-{attempt}.txt').write_text(
                    getattr(error, 'diagnostic_tail', str(error)), 'utf-8')
                reason = getattr(error, 'reason_code', 'network_timeout')
                verify_range = reason in ('range_origin_unverified', 'range_decode_duration_mismatch')
                retryable = isinstance(error, TimeoutError) or (verify_range and end <= MAX_RANGE_SECONDS) or reason in (
                    'youtube_media_denied', 'network_transient', 'youtube_challenge_failed', 'source_format_unavailable')
                if not retryable or attempt == len(strategies):
                    raise
                if reason == 'source_format_unavailable' and source.get('_format_id'):
                    if refreshed:
                        raise
                    if progress:
                        progress({'stage': 'Checking available audio tracks', 'attempt': attempt, 'reason_code': reason})
                    source = _rebind_youtube_format(python, source, cancel)
                    refreshed = True
                if progress:
                    progress({'stage': 'Checking the selected timestamps' if verify_range else 'Refreshing media address',
                              'attempt': attempt, 'reason_code': reason, 'message': str(error)})
                for partial in download_folder.glob('acquired.*'):
                    if partial.is_file() or partial.is_symlink():
                        partial.unlink(missing_ok=True)
                if verify_range:
                    # A bounded prefix provides a trusted zero clock when a
                    # ranged download has rebased its packet timestamps.
                    use_zero_prefix = end <= MAX_RANGE_SECONDS
                    continue
                deadline = time.monotonic() + min(2, attempt)
                while time.monotonic() < deadline:
                    if cancel and cancel.is_set():
                        raise ImportCancelled()
                    time.sleep(.1)
        raise ValueError('YouTube audio acquisition did not complete.')
    media = Path(source['_path'])
    track = source.get('audio_track', 0)
    timing = next((row for row in source.get('audio_tracks', []) if row.get('index') == track), {})
    if 'end_time' not in timing:
        timing = _local_audio_extent(media, track, source['duration'], cancel)
        if timing:
            timing['end_time'] = timing['start_time'] + timing['duration']
    if 'end_time' in timing:
        first, last = max(start, timing['start_time']), min(end, timing['end_time'])
        if last-first < .3:
            raise ValueError(f"The selected range contains less than 0.3 seconds of this audio track. Choose a range from {timing['start_time']:.2f} to {timing['end_time']:.2f} seconds.")
        if first != start or last != end:
            acquisition.update(requested_range=[start, end], audio_range=[first, last])
            start, end = first, last
    return _decode_audio(source, folder, media, start, end, acquisition, cancel)


def _decode_audio(source, folder, media, start, end, acquisition, cancel, *,
                  timestamped=False, decode_all=False, download_folder=None):
    destination = folder / 'master.wav'
    temporary = folder / 'master.pending.wav'
    try:
        track = 0 if source['kind'] == 'youtube' else source.get('audio_track', 0)
        channel = source.get('audio_channel')
        selection = ['-map', f'0:a:{track}', '-vn']
        if channel:
            selection.extend(['-af', 'pan=mono|c0=' + {'left':'c0', 'right':'c1', 'center':'FC'}[channel]])
        seek = ['-ss', f'{start:.9f}']
        if source['kind'] == 'youtube' and start > 0:
            # Input seeking in a rebased Opus stream can discard codec delay a
            # second time. Count decoded samples on the zero-origin prefix.
            # Later excerpts instead use their retained absolute PTS.
            seek = ['-copyts'] if timestamped else []
            filters = f'atrim=start={start:.9f}:end={end:.9f},asetpts=PTS-STARTPTS'
            if not timestamped:
                filters = 'asettb=expr=1/sr,asetpts=N,' + filters
            if '-af' in selection:
                selection[-1] = filters + ',' + selection[-1]
            else:
                selection.extend(['-af', filters])
        run_process([ffmpeg_tool('ffmpeg'), '-v', 'error', '-nostdin', '-y', '-protocol_whitelist', 'file,pipe', *seek,
                     '-i', str(media), *selection, *([] if decode_all else ['-t', f'{end-start:.9f}']), '-acodec', 'pcm_s16le',
                     '-ac', str(1 if channel else min(2, max(1, int(source.get('channels') or 2)))), str(temporary)],
                    timeout=90, cancel=cancel)
        metadata = inspect_media(temporary, cancel=cancel)
        tolerance = 2 if decode_all else .3 if source['kind'] == 'upload' or abs(end-source['duration']) <= .02 else .025
        if metadata['duration'] > MAX_RANGE_SECONDS + .05 or abs(metadata['duration'] - (end-start)) > tolerance:
            raise MediaToolError('range_decode_duration_mismatch',
                                 'The decoded range does not match the selected time range. Try a different range or local file.')
        checksum = hashlib.sha256()
        with temporary.open('rb') as handle:
            for packet in iter(lambda: handle.read(1024 * 1024), b''):
                if cancel is not None and cancel.is_set():
                    raise ImportCancelled()
                checksum.update(packet)
        if download_folder:
            media.replace(folder/media.name)
        temporary.replace(destination)
        if download_folder:
            for previous in folder.glob('acquired.*'):
                if previous.name != media.name and previous.is_file():
                    previous.unlink(missing_ok=True)
        if 'audio_track' in source:
            acquisition.update(audio_track=source['audio_track'], audio_channel=channel)
        if source.get('_format_id'):
            acquisition['format_id'] = source['_format_id']
        return {**metadata, 'sha256': checksum.hexdigest(), 'source_offset': start, 'master_path': str(destination.resolve()), 'acquisition': acquisition}
    finally:
        temporary.unlink(missing_ok=True)


def cut_wav(source_path, destination, start, end, *, max_seconds=30, channel=None):
    """Frame-accurate immutable-source slicing, without inventing speech gaps."""
    with wave.open(str(source_path), 'rb') as source:
        rate = source.getframerate()
        channels, width = source.getnchannels(), source.getsampwidth()
        if channel is not None and (type(channel) is not int or not 0 <= channel < channels):
            raise ValueError('The selected analysis channel is not present in the source audio.')
        first, last = round(start * rate), min(source.getnframes(), round(end * rate))
        if first < 0 or last <= first or not .3 <= (last-first)/rate <= min(360, max_seconds):
            raise ValueError('This audio region is too short or too long after rounding to source frames.')
        source.setpos(first)
        destination = Path(destination)
        destination.parent.mkdir(parents=True, exist_ok=True)
        temporary = destination.with_suffix('.pending.wav')
        try:
            with wave.open(str(temporary), 'wb') as output:
                output.setparams(source.getparams())
                if channel is not None:
                    output.setnchannels(1)
                remaining = last-first
                while remaining:
                    count = min(remaining, 32768)
                    packet = source.readframes(count)
                    if len(packet) != count * source.getnchannels() * source.getsampwidth():
                        raise ValueError('The imported source is truncated.')
                    if channel is not None and channels > 1:
                        if width in (2, 4):
                            values = array.array('h' if width == 2 else 'i')
                            values.frombytes(packet)
                            packet = values[channel::channels].tobytes()
                        elif width == 1:
                            packet = packet[channel::channels]
                        else:
                            packet = b''.join(packet[index+channel*width:index+(channel+1)*width]
                                              for index in range(0, len(packet), channels*width))
                    output.writeframesraw(packet)
                    remaining -= count
            temporary.replace(destination)
        finally:
            temporary.unlink(missing_ok=True)
    return first/rate, last/rate


def pcm_quality(path):
    """Measure the actual derived clip; never reuse scores after boundary edits."""
    from .training_data import PCMQuality
    with wave.open(str(path), 'rb') as source:
        meter = PCMQuality(source.getsampwidth())
        while packet := source.readframes(32768):
            meter.add(packet)
    if meter.peak:
        result = meter.result()
    else:
        result = {'rms_dbfs': -120., 'peak_dbfs': -120., 'clipped_fraction': 0.,
                  'warnings': ['This adjusted clip is silent. Choose speech before accepting it.']}
    return {**result, 'dc_offset': meter.sum/max(1, meter.count)/meter.scale,
            'peak': meter.peak/meter.scale, 'measurement_scope': 'current_clip'}

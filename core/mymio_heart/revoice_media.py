"""Bounded media operations for a Revoice excerpt."""
from array import array
from collections import Counter, defaultdict
from contextlib import ExitStack
import math
import re
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import wave

from .studio_video_media import inspect_source
from .voice_import_runtime import downloader_python
from .voice_import_source import ImportCancelled, _ytdlp, ffmpeg_tool, inspect_media, inspect_youtube, run_process


MAX_UPLOAD = 1024**3
MAX_EXCERPT = 360
SAMPLE_RATE = 48000
MAX_SPEAKER_TRACKS = 16


def ffmpeg(arguments, stop=None, *, timeout=300):
    return run_process([ffmpeg_tool('ffmpeg'), '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
                        *arguments], cancel=stop, timeout=timeout)


def input_file(path):
    return ['-protocol_whitelist', 'file,pipe', '-i', path]


def inspect_upload(path):
    try:
        video = inspect_source(path)
    except (ValueError, RuntimeError):
        audio = inspect_media(path)
        return {'duration': audio['duration'], 'has_video': False, 'audio_tracks': audio['audio_tracks']}
    if not video['has_audio']:
        raise ValueError('Choose a local video with an audio track.')
    return {'duration': video['duration'], 'has_video': True, 'audio_tracks': video['audio_tracks']}


def _source_track(tracks, language):
    aliases = {'deu': 'de', 'ger': 'de', 'eng': 'en', 'fra': 'fr', 'fre': 'fr',
               'ita': 'it', 'pol': 'pl', 'spa': 'es', 'swe': 'sv'}
    eligible = [track for track in tracks if track.get('role') not in ('description', 'commentary')]
    if not eligible:
        return None

    def preference(track):
        code = track.get('language', '').lower().split('-')[0]
        requested = language != 'auto' and aliases.get(code, code) == language
        role = track.get('role', '')
        return role not in ('dubbed', 'auto-dubbed'), requested, role == 'original'

    return max(eligible, key=preference)


def _check_range(duration, start, end):
    if end > duration + .1:
        raise ValueError(f'The selected range goes past the end of this {duration:.2f}-second source.')


def acquire(store, spec, upload, folder, stop):
    start, end = spec['start'], spec['end']
    duration = end - start
    with TemporaryDirectory(prefix='acquisition-', dir=folder) as scratch:
        work = Path(scratch)
        if upload:
            source = upload['path']
            has_video = upload['has_video']
            _check_range(upload['duration'], start, end)
            selected_audio = _source_track(upload.get('audio_tracks', []), spec.get('source_language', 'auto'))
            audio_index = selected_audio['index'] if selected_audio else 0
        else:
            python = downloader_python(store)
            metadata = inspect_youtube(python, spec['youtube_url'], cancel=stop)
            _check_range(metadata['duration'], start, end)
            selected_audio = _source_track(metadata['audio_tracks'], spec.get('source_language', 'auto'))
            if not selected_audio:
                raise ValueError('This video no longer lists a usable original audio track. Upload a local copy instead.')
            audio_format = selected_audio['format_id']
            # Keep the intended narration if pre-dubbed tracks are offered.
            # The second choice covers providers exposing only combined media.
            formats = f'{audio_format}[height<=1080]/bv[height<=1080]+{audio_format}'
            run_process([*_ytdlp(python), '-f', formats,
                         '--merge-output-format', 'mkv', '--no-continue', '--force-overwrites',
                         '--download-sections', f'*{start:.6f}-{end:.6f}', '--force-keyframes-at-cuts',
                         '--max-filesize', str(MAX_UPLOAD), '--downloader-args', f'ffmpeg_o:-fs {MAX_UPLOAD}',
                         '-o', str(work / 'excerpt.%(ext)s'), metadata['url']],
                        cancel=stop, timeout=max(180, int(duration * 3)))
            candidates = [path for path in work.iterdir() if path.is_file() and
                          re.fullmatch(r'excerpt\.(?:mkv|mp4|webm)', path.name)]
            if len(candidates) != 1 or candidates[0].stat().st_size >= MAX_UPLOAD:
                raise ValueError('YouTube did not return one bounded video excerpt. Upload a local copy of the excerpt.')
            source = candidates[0]
            received = inspect_source(source)
            if not received['has_audio'] or abs(received['duration'] - duration) > 1.0:
                raise ValueError('The downloaded clip did not match the selected length. Upload a local copy for precise timing.')
            # The section downloader rebases the already-trimmed clip.
            start, has_video, audio_index = 0., True, 0
        audio = folder / 'original.wav'
        ffmpeg(['-ss', f'{start:.6f}', *input_file(source), '-t', f'{duration:.6f}',
                '-map', f'0:a:{audio_index}', '-af', 'aresample=async=1:first_pts=0,apad=pad_dur=0.25', '-ar', '48000', '-ac', '2',
                '-c:a', 'pcm_s16le', audio], stop)
        if abs(wav_duration(audio) - duration) > 1 / SAMPLE_RATE:
            raise ValueError('The source audio does not cover the selected interval. Try a shorter excerpt.')
        if has_video:
            target = folder / 'source.mp4'
            ffmpeg(['-ss', f'{start:.6f}', *input_file(source), '-t', f'{duration:.6f}', '-map', '0:v:0', '-an',
                    '-vf', "scale='min(1920,iw)':-2,tpad=stop_mode=clone:stop_duration=0.25",
                    '-c:v', 'libx264', '-preset', 'veryfast',
                    '-pix_fmt', 'yuv420p', '-movflags', '+faststart', target], stop)
    return audio, target if has_video else None


def wav_duration(path):
    try:
        with wave.open(str(path), 'rb') as audio:
            return audio.getnframes() / audio.getframerate()
    except (wave.Error, EOFError):
        return inspect_media(path)['duration']


def combine_scene_backing(stems, target, stop):
    """Place the non-dialogue scene stems on one backing track without clipping."""
    if set(stems) != {'dialogue', 'music', 'effects'}:
        raise ValueError('The soundtrack model did not return dialogue, music and effects.')
    ffmpeg([*input_file(stems['music']), *input_file(stems['effects']), '-filter_complex',
            'amix=inputs=2:normalize=0', '-c:a', 'pcm_f32le', target], stop)
    return target


def clean(source, target, stop, *, high_pass=True, low_pass=True):
    filters = [frequency for enabled, frequency in ((high_pass, 'highpass=f=95'), (low_pass, 'lowpass=f=17000'))
               if enabled]
    ffmpeg([*input_file(source), *(['-af', ','.join(filters)] if filters else []),
            '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', target], stop)
    return target


def level(source, target, stop):
    # Give the loudness filter time to flush its look-ahead without losing
    # the final syllable. Trim that padding on the same sample timeline.
    frames = round(wav_duration(source) * SAMPLE_RATE)
    filters = ('apad=pad_dur=0.2,loudnorm=I=-17:TP=-1.5:LRA=9,aresample=48000,asetpts=N/SR/TB,'
               f'apad=whole_len={frames},atrim=end_sample={frames}')
    ffmpeg([*input_file(source), '-af', filters,
            '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', target], stop)
    return target


def slice_audio(source, target, start, end, stop):
    ffmpeg(['-ss', f'{start:.6f}', *input_file(source), '-t', f'{end - start:.6f}',
            '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', target], stop)
    return target


def speaker_stems(source, folder, turns, overlaps, stop=None):
    """Route prepared vocals to full-length speaker tracks, keeping overlap together."""
    import numpy as np
    import soundfile as sf

    shared = 'unassigned'
    eligible = Counter()
    for row in turns:
        if row.get('speaker_id') and (row.get('confidence', 1.) or 0.) >= .55:
            eligible[row['speaker_id']] += row['end'] - row['start']
    kept = {speaker for speaker, _ in eligible.most_common(MAX_SPEAKER_TRACKS)}
    with sf.SoundFile(source) as audio, TemporaryDirectory(prefix='speaker-stems-', dir=folder) as scratch:
        frames, rate = audio.frames, audio.samplerate
        events = defaultdict(list)
        labels = [(row, row.get('speaker_id') if (row.get('confidence', 1.) or 0.) >= .55 else shared) for row in turns]
        labels.extend((row, shared) for row in overlaps)
        for row, speaker in labels:
            if not all(math.isfinite(row[key]) for key in ('start', 'end')):
                continue
            start, end = (min(frames, max(0, round(row[key] * rate))) for key in ('start', 'end'))
            if start < end:
                label = speaker if speaker in kept else shared
                events[start].append((label, 1))
                events[end].append((label, -1))

        active, spans, assigned = Counter(), [], 0
        events[frames]
        for position, changes in sorted(events.items()):
            if position > assigned:
                speaker = next(iter(active)) if len(active) == 1 else shared
                if spans and spans[-1][2] == speaker:
                    spans[-1] = (spans[-1][0], position, speaker)
                else:
                    spans.append((assigned, position, speaker))
            assigned = position
            for speaker, change in changes:
                active[speaker] += change
                if active[speaker] <= 0:
                    del active[speaker]

        speakers = list(dict.fromkeys(speaker for _, _, speaker in spans))
        regions = defaultdict(list)
        audible = Counter()
        meter = max(1, rate // 50)
        with ExitStack() as files:
            writers = {}
            for speaker in speakers:
                path = Path(scratch) / f'dialogue-{len(writers) + 1}.flac'
                writers[speaker] = files.enter_context(sf.SoundFile(path, 'w', rate, audio.channels, subtype='PCM_16'))

            for start, end, active_speaker in spans:
                regions[active_speaker].append([round(start / rate, 6), round(end / rate, 6)])
                remaining = end - start
                while remaining:
                    if stop is not None and stop.is_set():
                        raise ImportCancelled('Speaker track export was cancelled.')
                    size = min(remaining, meter * 20)
                    block = audio.read(frames=size, dtype='int16', always_2d=True)
                    quiet = np.zeros_like(block)
                    for speaker, writer in writers.items():
                        writer.write(block if speaker == active_speaker else quiet)
                    windows = size // meter
                    if windows:
                        power = np.square(block[:windows * meter], dtype='float32').reshape(windows, -1)
                        audible[active_speaker] += meter * np.count_nonzero(power.mean(axis=1) >= 96**2)
                    if size % meter and np.square(block[windows * meter:], dtype='float32').mean() >= 96**2:
                        audible[active_speaker] += size % meter
                    remaining -= size

        result = []
        for speaker, writer in writers.items():
            if speaker == shared and not audible[speaker]:
                continue
            intermediate = Path(writer.name)
            target = folder / intermediate.name
            intermediate.replace(target)
            result.append({'speaker_id': speaker, 'path': target, 'regions': regions[speaker],
                           'speech_seconds': round(audible[speaker] / rate, 3)})
    return result


def _speech_edges(source, duration, budget, stop):
    """Trim excess padding and locate quiet gaps only when timing needs rescue."""
    try:
        with wave.open(str(source), 'rb') as wav:
            if wav.getsampwidth() != 2:
                return 0., duration, []
            width, rate = wav.getnchannels(), wav.getframerate()
            samples = array('h', wav.readframes(wav.getnframes()))
    except (wave.Error, EOFError):
        return 0., duration, []
    if sys.byteorder == 'big':
        samples.byteswap()
    peak = max(map(abs, samples), default=0)
    threshold = max(24., min(256., .012 * peak))
    # Require a few milliseconds of activity so a stray click in the silence
    # cannot prevent padding removal. Keep the quiet transition into speech.
    block = round(.01 * rate) * width
    minimum = max(1, block // 8)
    active = [position for position in range(0, len(samples), block)
              if sum(abs(value) > threshold for value in samples[position:position + block]) >= minimum]
    if not active:
        raise ValueError('The generated take contains no audible speech.')
    start = max(0., active[0] / (rate * width) - .03)
    end = min(duration, (active[-1] + block) / (rate * width) + .045)
    start, end = start if start >= .05 else 0., end if duration - end >= .05 else duration
    cuts = []
    if end - start > budget * 1.42:
        # A stalled take can contain near-silent pauses long enough to rescue
        # without another TTS call. Keep the onset and tail of every gap. The
        # stricter peak gate protects quiet consonants and audible breaths.
        quiet_start = None
        for position in range(active[0], active[-1] + block, block):
            if stop is not None and stop.is_set():
                raise ImportCancelled()
            if max(map(abs, samples[position:position + block]), default=0) <= 32:
                quiet_start = position if quiet_start is None else quiet_start
            elif quiet_start is not None:
                if position - quiet_start >= .24 * rate * width:
                    cuts.append((quiet_start / (rate * width) + .075, position / (rate * width) - .075))
                quiet_start = None
        remaining = end - start - budget * 1.3
        selected = []
        for left, right in sorted(cuts, key=lambda cut: cut[1] - cut[0], reverse=True)[:16]:
            amount = min(right - left, remaining)
            middle = (left + right) / 2
            selected.append((middle - amount / 2, middle + amount / 2))
            remaining -= amount
            if remaining <= .001:
                break
        cuts = sorted(selected)
    return start, end, cuts


class CueFitError(ValueError):
    """A usable take exceeded its position on the original timeline."""


def duration_match(source, target, budget, cue, stop):
    duration = wav_duration(source)
    start, end, cuts = _speech_edges(source, duration, budget, stop)
    active_duration = end - start - sum(right - left for left, right in cuts)
    speed = max(1.0, active_duration / budget)
    if speed > 1.42:
        raise CueFitError(f'Cue {cue} needs too much time. Shorten its translation or extend its time before rendering again.')
    pace = f',atempo={speed:.6f}' if speed > 1.0 else ''
    if cuts:
        regions = zip([start, *[right for _, right in cuts]], [*[left for left, _ in cuts], end])
        length = len(cuts) + 1
        sources = ''.join(f'[part{index}]' for index in range(length))
        trimmed = ''.join(f'[kept{index}]' for index in range(length))
        filters = ('-filter_complex', ';'.join([
            f'[0:a]asplit={length}{sources}',
            *(f'[part{index}]atrim=start={left:.6f}:end={right:.6f},asetpts=PTS-STARTPTS[kept{index}]'
              for index, (left, right) in enumerate(regions)),
            f'{trimmed}concat=n={length}:v=0:a=1{pace}[dub]',
        ]), '-map', '[dub]')
    else:
        filters = ('-af', f'atrim=start={start:.6f}:end={end:.6f},asetpts=PTS-STARTPTS{pace}')
    ffmpeg([*input_file(source), *filters,
            '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', target], stop)
    measured = wav_duration(target)
    if measured > budget + .035:
        raise CueFitError(f'Cue {cue} did not fit its time window. Allow a little more time before rendering again.')


def assemble(track, parts, duration, *, source_bed=None):
    with ExitStack() as files:
        output = files.enter_context(wave.open(str(track), 'wb'))
        bed = files.enter_context(wave.open(str(source_bed), 'rb')) if source_bed else None
        if bed and (bed.getnchannels(), bed.getsampwidth(), bed.getframerate()) != (2, 2, SAMPLE_RATE):
            raise ValueError('The original dialogue has an unexpected audio format.')

        def fill_gap(start, end):
            frames = end - start
            if bed:
                bed.setpos(min(start, bed.getnframes()))
                audio = bed.readframes(frames)
            else:
                audio = b''
            output.writeframes(audio + b'\x00' * (frames * 4 - len(audio)))

        output.setparams((2, 2, SAMPLE_RATE, 0, 'NONE', ''))
        written = previous_end = 0
        total = round(duration * SAMPLE_RATE)
        for start, end, path in parts:
            first, last = round(start * SAMPLE_RATE), min(total, round(end * SAMPLE_RATE))
            with wave.open(str(path), 'rb') as source:
                if first < previous_end or last <= first:
                    raise ValueError('The generated cues do not fit the output timeline.')
                if (source.getnchannels(), source.getsampwidth(), source.getframerate()) != (2, 2, SAMPLE_RATE):
                    raise ValueError('A rendered cue has an unexpected audio format.')
                if source.getnframes() > last - first + round(.035 * SAMPLE_RATE):
                    raise ValueError('A rendered cue is longer than its time window.')
                pcm = source.readframes(last - first)
            samples = array('h', pcm)
            if sys.byteorder == 'big':
                samples.byteswap()
            fade = min(round(.006 * SAMPLE_RATE), len(samples) // 4)
            for index in range(fade):
                for channel in range(2):
                    left, right = 2 * index + channel, 2 * (index + 1) - channel
                    samples[left] = round(samples[left] * index / fade)
                    samples[-right] = round(samples[-right] * index / fade)
            if sys.byteorder == 'big':
                samples.byteswap()
            fill_gap(written, first)
            pcm = samples.tobytes()
            output.writeframes(pcm)
            written = first + len(pcm) // 4
            if bed:
                # The dubbed cue replaces the whole slot, including any
                # movement between the end of the take and the next phrase.
                output.writeframes(b'\x00' * (4 * (last - written)))
                written = last
            previous_end = last
        fill_gap(written, total)


def mix(speech, backing, target, stop):
    ffmpeg([*input_file(speech), *input_file(backing), '-filter_complex',
            '[1:a]volume=0.32[bed];[0:a][bed]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.86:level=0:latency=1',
            '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', target], stop)


def mux(video, audio, output, stop):
    ffmpeg([*input_file(video), *input_file(audio), '-map', '0:v:0', '-map', '1:a:0', '-map_metadata', '-1',
            '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-shortest', output], stop)

"""Verify a combined Revoice bundle before it becomes downloadable."""
from fractions import Fraction
import math
import re
import wave

from . import revoice_media as media
from .revoice_extension import _check_stop, captions
from .voice_import_source import now


DEFAULT_FRAME_RATE = Fraction(25)
PCM = (2, 2, media.SAMPLE_RATE, 'NONE')
FRAME_BYTES = PCM[0] * PCM[1]
AUDIO_BOUNDARY_SAMPLES = round(media.SAMPLE_RATE * .04)


def picture_profile(picture):
    """Choose the export size and cadence from the first rendered excerpt."""
    width, height = picture['width'], picture['height']
    max_width, max_height = (1080, 1920) if height > width else (1920, 1080)
    scale = min(1, max_width / width, max_height / height)
    size = tuple(max(2, int(axis * scale / 2) * 2) for axis in (width, height))
    value = str(picture.get('frame_rate', ''))
    # The FFmpeg-only probe prints rounded rates such as 59.94. Recover the
    # common fraction so the rounding does not accumulate across a long VOD.
    for numerator in (24000, 30000, 48000, 60000, 120000):
        if value == f'{numerator / 1001:.2f}':
            return (*size, Fraction(numerator, 1001))
    try:
        rate = Fraction(value).limit_denominator(10_000)
    except (ValueError, ZeroDivisionError):
        rate = DEFAULT_FRAME_RATE
    if not 0 < rate <= 240:
        rate = DEFAULT_FRAME_RATE
    # A sub-second final excerpt must receive at least one picture frame.
    return (*size, max(Fraction(4), rate))


def check_timeline(row, inputs):
    excerpts = row['excerpts']
    if not excerpts or len(inputs) != len(excerpts):
        raise ValueError('One or more excerpts are missing from the export. Check the excerpt list and retry.')
    previous = row['start']
    seen = set()
    for index, (planned, (item, *_)) in enumerate(zip(excerpts, inputs, strict=True), 1):
        start, end = item['start'], item['end']
        if (item != planned or item['index'] != index or item['id'] in seen or
                not math.isfinite(end) or start != previous or end <= start):
            raise ValueError(f'Excerpt {index} is missing, out of order, or leaves a gap in the export.')
        previous = end
        seen.add(item['id'])
    if previous != row['end']:
        raise ValueError('The excerpts do not reach the end of the selected source range.')


def pcm_format(wav):
    return wav.getnchannels(), wav.getsampwidth(), wav.getframerate(), wav.getcomptype()


def verify_audio(row, inputs, path, stop):
    total_samples = round((row['end'] - row['start']) * media.SAMPLE_RATE)
    with wave.open(str(path), 'rb') as joined:
        if pcm_format(joined) != PCM or joined.getnframes() != total_samples:
            raise ValueError('The combined audio does not match the full timeline. Retry the export.')
        for item, source, _, _ in inputs:
            _check_stop(stop)
            start, end = (round((item[key] - row['start']) * media.SAMPLE_RATE) for key in ('start', 'end'))
            count = end - start
            with wave.open(str(source), 'rb') as child:
                available = child.getnframes()
                remaining = min(count, available)
                adjustment = count - available
                if pcm_format(child) != PCM or abs(adjustment) > AUDIO_BOUNDARY_SAMPLES:
                    raise ValueError(f'Excerpt {item["index"]} audio does not match its range. Render that excerpt again.')
                while remaining:
                    _check_stop(stop)
                    block = min(48_000, remaining)
                    samples = child.readframes(block)
                    if len(samples) != block * FRAME_BYTES or joined.readframes(block) != samples:
                        raise ValueError(f'Excerpt {item["index"]} audio could not be joined. Render that excerpt again.')
                    remaining -= block
                if adjustment > 0 and joined.readframes(adjustment) != bytes(adjustment * FRAME_BYTES):
                    raise ValueError(f'Excerpt {item["index"]} has an invalid audio boundary. Retry the export.')
    return total_samples


def verify_video(path, duration, frame_rate, stop):
    expected = round(duration * frame_rate)
    # AAC can finish on a padded packet independently of the picture cadence.
    tolerance = max(.05, 1.5 / float(frame_rate))
    try:
        progress = ['-xerror', '-stats_period', '30', '-progress', 'pipe:1']
        source = ['-threads', '4', *media.input_file(path)]
        timeout = max(120, math.ceil(duration * 2))
        result = media.ffmpeg([*progress, *source, '-map', '0:v:0', '-an',
                               '-fps_mode', 'passthrough', '-f', 'null', '-'], stop, timeout=timeout)
        # Verify the sound clock separately so the picture cannot hide truncated audio.
        sound = media.ffmpeg([*progress, *source, '-map', '0:a:0', '-af', 'asetpts=N/SR/TB',
                              '-f', 'null', '-'], stop, timeout=timeout)
    except (OSError, RuntimeError, ValueError) as error:
        _check_stop(stop)
        raise ValueError('Revoice could not decode the combined picture and sound. Retry the export.') from error
    frames = re.findall(r'^frame=\s*(\d+)$', result, re.M)
    video_elapsed = re.findall(r'^out_time_us=(\d+)$', result, re.M)
    if ('progress=end' not in result or not frames or int(frames[-1]) != expected or not video_elapsed or
            abs(int(video_elapsed[-1]) / 1_000_000 - duration) > tolerance):
        raise ValueError('The combined video is missing picture frames or has the wrong timing. Retry the export.')
    elapsed = re.findall(r'^out_time_us=(\d+)$', sound, re.M)
    if 'progress=end' not in sound or not elapsed or abs(int(elapsed[-1]) / 1_000_000 - duration) > tolerance:
        raise ValueError('The combined video sound does not reach the end of the timeline. Retry the export.')
    return expected


def verify_bundle(row, stop, inputs, work, cues, review, reading):
    check_timeline(row, inputs)
    try:
        samples = verify_audio(row, inputs, work / 'project.wav', stop)
    except (wave.Error, EOFError, OSError) as error:
        raise ValueError('An audio file could not be read during verification. Render any missing excerpts and retry.') from error
    if (work / 'project.srt').read_text('utf-8') != captions(cues, 'text'):
        raise ValueError('The combined subtitle times or text do not match the excerpts. Retry the export.')
    if reading is not None and (work / 'reading.srt').read_text('utf-8') != captions(reading, 'text'):
        raise ValueError('The reading subtitles do not match the translated excerpts. Retry the export.')
    duration = row['end'] - row['start']
    picture_frames = None
    frame_rate = None
    if inputs[0][2]:
        _, _, frame_rate = picture_profile(media.inspect_source(inputs[0][2]))
        picture_frames = verify_video(work / 'project.mp4', duration, frame_rate, stop)
    report = {
        'status': 'verified_review_draft' if review is not None else 'verified_export',
        'verified_at': now(), 'source_start': row['start'], 'source_end': row['end'],
        'duration_seconds': round(duration, 6), 'excerpts': len(inputs), 'audio_samples_per_channel': samples,
        'sample_rate': media.SAMPLE_RATE, 'subtitle_cues': len(cues), 'decoded_picture_frames': picture_frames,
        'retained_for_review': review['retained_for_review'] if review is not None else 0,
    }
    if reading is not None:
        report['reading_subtitle_cues'] = len(reading)
    if frame_rate is not None:
        report['picture_frame_rate'] = str(frame_rate)
    return report

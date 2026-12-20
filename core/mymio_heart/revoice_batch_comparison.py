"""Serve the original audio across a long project as one seekable WAV."""

from dataclasses import dataclass
from pathlib import Path
import re
import struct
import wave

from fastapi import HTTPException, Request
from fastapi.responses import Response, StreamingResponse

from .revoice_export import AUDIO_BOUNDARY_SAMPLES, FRAME_BYTES, PCM, check_timeline, pcm_format


RANGE = re.compile(r'bytes=(\d{0,12})-(\d{0,12})', re.I)
BLOCK_FRAMES = 24_000


@dataclass(frozen=True)
class ExcerptAudio:
    path: Path
    first: int
    last: int
    available: int


def original_timeline(service, row):
    """Build a sample map from existing files without copying or re-encoding audio."""
    inputs = []
    for item in row['excerpts']:
        child = service.project_or_none(item['id'])
        if not child or any(abs(child['source'][key] - item[key]) > 1e-6 for key in ('start', 'end')):
            raise HTTPException(404, 'Original audio for an excerpt is no longer available.')
        source = service.service.checkpoint(child, 'original')
        if not source:
            raise HTTPException(404, 'Original audio for an excerpt is no longer available.')
        inputs.append((item, source))

    sample_rate = PCM[2]
    segments = []
    try:
        check_timeline(row, inputs)
        for item, source in inputs:
            first, last = (round((item[key] - row['start']) * sample_rate) for key in ('start', 'end'))
            with wave.open(str(source), 'rb') as audio:
                available = audio.getnframes()
                if pcm_format(audio) != PCM or abs(last - first - available) > AUDIO_BOUNDARY_SAMPLES:
                    raise ValueError(f'Original audio for excerpt {item["index"]} does not match its timeline.')
                if available:
                    audio.setpos(available - 1)
                    if len(audio.readframes(1)) != FRAME_BYTES:
                        raise ValueError(f'Original audio for excerpt {item["index"]} is truncated.')
            segments.append(ExcerptAudio(source, first * FRAME_BYTES, last * FRAME_BYTES, available))
    except (OSError, EOFError, wave.Error, ValueError) as error:
        raise HTTPException(422, 'Revoice could not align the saved original audio with the project.') from error
    return segments


def requested_bytes(value, length):
    if value is None:
        return 0, length
    match = RANGE.fullmatch(value)
    if match:
        first, last = match.groups()
        if first:
            start = int(first)
            end = min(int(last) + 1, length) if last else length
            if start < end:
                return start, end
        elif last and int(last):
            return max(0, length - int(last)), length
    raise HTTPException(416, 'The requested audio range is unavailable.', headers={'Content-Range': f'bytes */{length}'})


def pcm_slices(segment, first, last):
    frame, skipped = divmod(first, FRAME_BYTES)
    remaining = last - first
    with wave.open(str(segment.path), 'rb') as source:
        source.setpos(min(frame, segment.available))
        while remaining:
            frames = min(BLOCK_FRAMES, (remaining + skipped + FRAME_BYTES - 1) // FRAME_BYTES)
            available = min(frames, segment.available - source.tell())
            block = source.readframes(available)
            if len(block) != available * FRAME_BYTES:
                raise ValueError('The recorded audio changed while Revoice was playing it.')
            block = block.ljust(frames * FRAME_BYTES, b'\x00')
            part = block[skipped:skipped + remaining]
            yield part
            remaining -= len(part)
            skipped = 0


def wave_slices(header, segments, start, end):
    length = len(header)
    if start < length:
        yield header[start:end]
    first = max(start - length, 0)
    last = end - length
    for segment in segments:
        if segment.first >= last:
            break
        if segment.last > first:
            begin = max(first, segment.first) - segment.first
            stop = min(last, segment.last) - segment.first
            yield from pcm_slices(segment, begin, stop)


def original_response(request: Request, segments):
    size = segments[-1].last
    channels, sample_width, rate, _ = PCM
    header = struct.pack('<4sI4s4sIHHIIHH4sI', b'RIFF', size + 36, b'WAVE', b'fmt ', 16,
                         1, channels, rate, rate * FRAME_BYTES, FRAME_BYTES, 8 * sample_width, b'data', size)
    length = len(header) + size
    range_header = request.headers.get('range')
    start, end = requested_bytes(range_header, length)
    headers = {'Accept-Ranges': 'bytes', 'Content-Length': str(end - start), 'Cache-Control': 'no-store'}
    code = 206 if range_header else 200
    if range_header:
        headers['Content-Range'] = f'bytes {start}-{end - 1}/{length}'
    if request.method == 'HEAD':
        return Response(status_code=code, headers=headers, media_type='audio/wav')
    return StreamingResponse(wave_slices(header, segments, start, end), status_code=code, headers=headers,
                             media_type='audio/wav')

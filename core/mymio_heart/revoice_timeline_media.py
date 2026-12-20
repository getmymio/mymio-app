"""Block-based audio rendering for the edited Revoice timeline."""

from collections import defaultdict
from contextlib import ExitStack
from dataclasses import dataclass, replace
from functools import lru_cache
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory

import numpy as np
from scipy.signal import butter, sosfilt
import soundfile as sf

from . import revoice_media as media
from .revoice_extension import _check_stop
from .revoice_timeline import line_track


RATE = media.SAMPLE_RATE
BLOCK = 32768


@dataclass
class Piece:
    track: str
    path: Path
    start: int
    end: int
    source: int
    scale: float
    fades: tuple
    filters: list


@lru_cache(maxsize=48)
def waveform(path, modified, size):
    # The stat arguments keep the cached peaks tied to that version of the audio.
    with sf.SoundFile(path) as source:
        count = min(768, len(source))
        if not count:
            raise ValueError('This source has no samples to display.')
        length = len(source)
        boundaries = [round(index * length / count) for index in range(count + 1)]
        peaks = []
        for start, stop in zip(boundaries, boundaries[1:]):
            samples = source.read(stop - start, dtype='float32', always_2d=True)
            np.nan_to_num(samples, copy=False, posinf=0., neginf=0.)
            peaks.append(round(min(1., float(np.max(np.abs(samples)))), 4))
        return {'duration': length / source.samplerate, 'peaks': peaks}


def routed_pieces(path, track, start, end, source_start, masks, tracks, *, source_track=None):
    nearby = [mask for mask in masks if mask.start < end and mask.end > start]
    leaving = {track.id} | {mask.target_track_id for mask in nearby if mask.track_id == track.id and mask.action == 'move'}
    if source_track:
        leaving.add(source_track)
    relevant = [mask for mask in nearby if mask.track_id in leaving]
    cuts = sorted({start, end, *(max(start, mask.start) for mask in relevant), *(min(end, mask.end) for mask in relevant)})
    for left, right in zip(cuts, cuts[1:]):
        first, last = round(left * RATE), round(right * RATE)
        if last <= first:
            continue
        active = [mask for mask in relevant if mask.start <= left < mask.end]
        target = track
        for mask in active:
            if mask.track_id == track.id and mask.action == 'move':
                target = tracks[mask.target_track_id]
        applied = [mask for mask in active if mask.track_id in (track.id, target.id, source_track) and mask.action != 'move']
        if target.muted or any(mask.action in ('mute', 'remove') for mask in applied):
            continue
        decibels = target.gain_db + sum(mask.gain_db for mask in applied if mask.action == 'gain')
        fades = tuple((mask.action, round(mask.start * RATE), round(mask.end * RATE))
                      for mask in applied if mask.action in ('fade-in', 'fade-out'))
        filters = []
        for mask in applied:
            if mask.action in ('lowpass', 'highpass'):
                sos = butter(2, mask.frequency, mask.action, output='sos', fs=RATE)
                filters.append([sos, np.zeros((len(sos), 2, 2))])
        yield Piece(target.id, path, first, last, round((source_start + left - start) * RATE),
                    10 ** (min(24, decibels) / 20), fades, filters)


def render_parts(service, row, document, generated, work, stop):
    tracks = {track.id: track for track in document.tracks}
    normalized = {}
    pieces = []
    for region in document.regions:
        _check_stop(stop)
        track = tracks[region.track_id]
        if region.muted or track.muted:
            continue
        takes = [(line_track(region, line, tracks, document.masks), generated[line.id]) for line in region.lines
                 if generated and line.id in generated]
        if takes:
            shared_source = region.track_id if track.kind == 'unassigned' or len(takes) == 1 else None
            for voice, path in takes:
                if not voice.muted:
                    audio = stereo_source(path, normalized, work, stop)
                    pieces.extend(routed_pieces(audio, voice, region.start, region.end, 0., document.masks, tracks,
                                                source_track=shared_source))
        elif region.artifact_id and (generated is None or not region.lines or all(line.keep_original for line in region.lines)):
            # One kept line can follow its speaker stem. A shared recording
            # stays on its original lane so several assignments cannot double it.
            voice = track
            if generated is not None and len(region.lines) == 1:
                voice = line_track(region, region.lines[0], tracks, document.masks)
            if voice.muted:
                continue
            source = service.asset(row, region.artifact_id)
            audio = stereo_source(source, normalized, work, stop)
            pieces.extend(routed_pieces(audio, voice, region.start, region.end, region.source_start,
                                        document.masks, tracks, source_track=track.id))
    return tracks, sorted(pieces, key=lambda item: (item.start, item.end))


def stereo_source(path, normalized, work, stop):
    if path not in normalized:
        info = sf.info(path)
        target = path
        if (info.samplerate, info.channels) != (RATE, 2):
            target = work / f'normalized-{len(normalized)}.wav'
            media.ffmpeg([*media.input_file(path), '-ar', str(RATE), '-ac', '2', '-c:a', 'pcm_f32le', target], stop)
        normalized[path] = target
    return normalized[path]


def _piece_block(piece, first, last):
    with sf.SoundFile(piece.path) as source:
        position = piece.source + first - piece.start
        source.seek(min(position, len(source)))
        block = source.read(last - first, dtype='float32', always_2d=True, fill_value=0.)
    np.nan_to_num(block, copy=False, posinf=0., neginf=0.)
    if piece.fades:
        indices = np.arange(first, last)
        for direction, start, end in piece.fades:
            ramp = (indices - start) / max(1, end - start)
            block *= (ramp if direction == 'fade-in' else 1 - ramp).clip(0, 1)[:, None]
    for filter_state in piece.filters:
        filtered, filter_state[1] = sosfilt(filter_state[0], block, axis=0, zi=filter_state[1])
        block = filtered
    return block * piece.scale


def _stem_headroom(block):
    """Soften only peaks near clipping when several sources share one stem."""
    over = np.abs(block) > .9
    if np.any(over):
        values = block[over]
        block = block.copy()
        block[over] = np.copysign(.9 + .09 * np.tanh((np.abs(values) - .9) / .09), values)
    return block


def mix_blocks(pieces, total, stop):
    remaining = iter(pieces)
    upcoming, active = next(remaining, None), []
    for start in range(0, total, BLOCK):
        _check_stop(stop)
        end = min(total, start + BLOCK)
        active = [piece for piece in active if piece.end > start]
        while upcoming is not None and upcoming.start < end:
            active.append(upcoming)
            upcoming = next(remaining, None)
        blank = np.zeros((end - start, 2), dtype='float32')
        components = defaultdict(blank.copy)
        for piece in active:
            first, last = max(start, piece.start), min(end, piece.end)
            components[piece.track][first - start:last - start] += _piece_block(piece, first, last)
        yield blank, components


def _uncovered(piece, occupied):
    """Avoid playing a shared original twice when two routes reach the same stem."""
    cursor = piece.start
    for start, end in sorted(occupied):
        if end <= cursor:
            continue
        if start >= piece.end:
            break
        if start > cursor:
            filters = [[sos, state.copy()] for sos, state in piece.filters]
            yield replace(piece, start=cursor, end=start, source=piece.source + cursor - piece.start, filters=filters)
        cursor = max(cursor, end)
        if cursor >= piece.end:
            return
    if cursor < piece.end:
        yield replace(piece, start=cursor, source=piece.source + cursor - piece.start)


def write_track_comparison(document, track_id, routes, duration, target, stop):
    """Make an aligned FLAC containing just one edited original stem."""
    total = round(duration * RATE)
    if shutil.disk_usage(target.parent).free < total * 4:
        raise ValueError('Free disk space before preparing this track comparison.')
    tracks = {track.id: track for track in document.tracks}
    normalized = {}
    pieces, contains_shared = [], False
    for region, candidates, shared, source in routes:
        _check_stop(stop)
        path = stereo_source(source, normalized, target.parent, stop)
        occupied = []
        # Prefer the assignment for this stem when it is backed by the same
        # waveform as a second route from the original lane.
        order = sorted(candidates, key=lambda key: (key != track_id, key != region.track_id, key))
        for key in order:
            routed = routed_pieces(path, tracks[key], region.start, region.end, region.source_start,
                                   document.masks, tracks, source_track=region.track_id)
            for piece in routed:
                if piece.track != track_id:
                    continue
                distinct = list(_uncovered(piece, occupied))
                occupied.extend((part.start, part.end) for part in distinct)
                pieces.extend(distinct)
        contains_shared = contains_shared or (shared and bool(occupied))
    if not pieces:
        return False, False
    pieces.sort(key=lambda item: (item.start, item.end))
    with sf.SoundFile(target, 'w', RATE, 2, subtype='PCM_16') as audio:
        for blank, components in mix_blocks(pieces, total, stop):
            audio.write(_stem_headroom(components.get(track_id, blank)))
    return True, contains_shared


def write_mix(service, row, document, generated, speech_path, mix_path, directory, stop, *, save_tracks):
    total = round(row['duration'] * RATE)
    with TemporaryDirectory(prefix='timeline-audio-', dir=directory) as temporary:
        work = Path(temporary)
        tracks, pieces = render_parts(service, row, document, generated, work, stop)
        output_paths = ({item.track: directory / f'timeline-stem-{item.track}.wav' for item in pieces}
                        if save_tracks else {})
        raw = {'mix': work / 'mix.wav'}
        if speech_path is not None:
            raw['speech'] = work / 'speech.wav'
        scratch_space = total * (8 * len(raw) + 4 * (len(output_paths) + len(raw)))
        if shutil.disk_usage(directory).free < scratch_space:
            raise ValueError('Free disk space or select a shorter excerpt to mix these timeline tracks.')
        with ExitStack() as stack:
            out = {name: stack.enter_context(sf.SoundFile(path, 'w', RATE, 2, subtype='FLOAT')) for name, path in raw.items()}
            stems = {name: stack.enter_context(sf.SoundFile(path, 'w', RATE, 2, subtype='PCM_16'))
                     for name, path in output_paths.items()}
            for blank, components in mix_blocks(pieces, total, stop):
                mix, speech = blank.copy(), blank.copy()
                for identifier, block in components.items():
                    mix += block
                    if tracks[identifier].kind != 'background':
                        speech += block
                out['mix'].write(mix)
                if 'speech' in out:
                    out['speech'].write(speech)
                for identifier, writer in stems.items():
                    writer.write(_stem_headroom(components.get(identifier, blank)))
        destinations = {'mix': mix_path, 'speech': speech_path}
        for key, raw_path in raw.items():
            media.ffmpeg([*media.input_file(raw_path), '-af', 'alimiter=limit=0.95:level=0:latency=1',
                          '-ar', str(RATE), '-ac', '2', '-c:a', 'pcm_s16le', destinations[key]], stop)
    return output_paths


def render_timeline_media(service, row, document, parts, revision, stop):
    speech, mix = revision / 'timeline-dialogue.wav', revision / 'timeline-mix.wav'
    tracks = write_mix(service, row, document, parts, speech, mix, revision, stop, save_tracks=True)
    return speech, mix, tracks

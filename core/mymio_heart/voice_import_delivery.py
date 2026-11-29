"""Local, advisory delivery evidence for a speaker in one recording.

Event windows overlap. Count covered time once, compare levels within the same
speaker and recording, and leave emotional interpretation to the listener.
"""
from __future__ import annotations

from collections import defaultdict
import math
import re
from statistics import median

from .voice_import_quality import reference_preference


EVENT_CLASSES = {
    'projected': ('Shout', 'Yell', 'Bellow'),
    'soft': ('Whispering',),
    'chant': ('Chant', 'Mantra'),
    'group': ('Crowd', 'Hubbub, speech noise, speech babble', 'Choir', 'Children shouting'),
    'laughter': ('Laughter', 'Giggle', 'Snicker', 'Belly laugh', 'Chuckle, chortle'),
    'narration': ('Narration, monologue',),
    'conversation': ('Conversation',),
}
SCENE_ONLY_CLASSES = {'cheering': ('Cheering',), 'applause': ('Applause', 'Clapping'), 'scream': ('Screaming',)}
_SCENE_LABELS = {'group': 'Group vocals or crowd', 'overlap': 'Overlapping speakers', 'chant': 'Chanting',
                 'projected': 'Shouting', 'soft': 'Whispering', 'laughter': 'Laughter', 'scream': 'Screaming',
                 'cheering': 'Cheering', 'applause': 'Applause or clapping', 'spatial_group': 'Possible background group vocals'}
_CUETYPES = {**EVENT_CLASSES, **SCENE_ONLY_CLASSES}
_LABELS = {'everyday': 'Everyday candidate', 'projected': 'Projected voice', 'soft': 'Possible whisper',
           'chant': 'Possible solo chant', 'group': 'Group or overlapping voices', 'laughter': 'Audible laughter',
           'narration': 'Narration', 'conversation': 'Conversational speech', 'uncertain': 'Listen to identify delivery'}
_TYPES = {'everyday': 'normal', 'projected': 'shout', 'soft': 'whisper', 'chant': 'chant',
          'narration': 'narration', 'conversation': 'conversation'}


def _number(value):
    return type(value) in (float, int) and math.isfinite(value)


def _coverage(intervals):
    seconds, last = 0., -math.inf
    for start, end in sorted(intervals):
        seconds += max(0., end - max(start, last))
        last = max(last, end)
    return seconds


def source_delivery_scenes(events, overlaps=(), source_offset=0.):
    """Audition markers across the master, including stretches discarded before ASR.

    Accept raw inference rows and older retained regional event receipts.
    Overlap identified by diarization is independent of a crowd sound label.
    """
    classes = {key: names for key, names in _CUETYPES.items() if key in _SCENE_LABELS}
    hits = defaultdict(dict)
    spatial = []
    for row in events:
        if not _number(row.get('start')) or not _number(row.get('end')) or row['end'] <= row['start']:
            continue
        bounds = (max(0., row['start']), row['end'])
        if row.get('spatial_group_cues'):
            spatial.append((bounds, row['spatial_group_cues']))
        reported = {item['name']: item['score'] for item in row.get('labels', [])}
        for key, names in classes.items():
            score = row.get('delivery_' + key, max((reported.get(name, 0.) for name in names), default=0.))
            if key == 'group':
                score = max(score, row.get('crowd', 0.), row.get('score', 0.) if row.get('kind') == 'crowd' else 0.)
            if score >= .30:
                hits[key][bounds] = max(hits[key].get(bounds, 0.), score)
    # Spatial spread alone is common in music and stereo reverb. Require two
    # successive 0.48 s hops, two distinct group-related classes
    # and a strong peak before offering even an audition-only marker.
    spatial.sort(key=lambda item: item[0])
    for (first, before), (second, after) in zip(spatial, spatial[1:]):
        if not .46 < second[0]-first[0] < .50 or second[1]-first[0] < 1.1:
            continue
        peaks = [max(scores.values()) for scores in (before, after)]
        classes = {cue for scores in (before, after) for cue, value in scores.items() if value >= .20}
        if min(peaks) >= .20 and max(peaks) >= .50 and len(classes) >= 2:
            hits['spatial_group'][(first[0], second[1])] = max(peaks)
    for row in overlaps:
        left, right = row.get('start'), row.get('end')
        if _number(left) and _number(right) and right > left:
            hits['overlap'][(max(0., left), right)] = 1.
    scenes = []
    for kind, windows in hits.items():
        runs = []
        for (left, right), score in sorted(windows.items()):
            if not runs or left > runs[-1]['end']+.02:
                runs.append({'start': left, 'end': right, 'starts': {left}, 'peak': score})
            else:
                run = runs[-1]
                run['end'] = max(run['end'], right)
                run['starts'].add(left)
                run['peak'] = max(run['peak'], score)
        for run in runs:
            start, end = run['start'], run['end']
            if kind == 'overlap':
                if end-start < .20:
                    continue
                reason = 'Speaker segmentation detected simultaneous voices here.'
            elif kind == 'spatial_group':
                reason = 'The difference between the stereo channels contains recurring crowd, cheer or chant cues. Listen to the original to distinguish the background from the speaker.'
            else:
                if len(run['starts']) < 2 or end-start < 1.1 or run['peak'] < .40:
                    continue
                reason = f'The sound-event model detected {_SCENE_LABELS[kind].lower()} in successive windows. Listen to identify the source.'
            scenes.append({'kind': kind, 'label': _SCENE_LABELS[kind], 'start': round(start, 3), 'end': round(end, 3),
                           'source_start': round(source_offset+start, 3), 'source_end': round(source_offset+end, 3),
                           'reasons': [reason], 'reference_allowed': False, 'experimental': kind == 'spatial_group',
                           'evidence_source': {'spatial_group': 'stereo_difference', 'overlap': 'speaker_segmentation'}.get(kind, 'sound_event')})
    if len(scenes) > 96:
        # Preserve examples of every cue before filling the remaining timeline
        # slots with the longest stretches.
        by_length = sorted(scenes, key=lambda item: item['end'] - item['start'], reverse=True)
        chosen = {kind: next(item for item in by_length if item['kind'] == kind) for kind in {item['kind'] for item in scenes}}
        scenes = [*chosen.values(), *(item for item in by_length if item is not chosen[item['kind']])][:96]
    return sorted(scenes, key=lambda item: (item['start'], item['end'], item['kind']))


def spatial_residual(stereo, rate):
    """Use a difference-channel probe only for a genuinely wide stereo scene."""
    import numpy as np
    if stereo is None or stereo.ndim != 2 or stereo.shape[1] != 2 or len(stereo) < rate * 1.1:
        return None
    probe = stereo[::max(1, int(rate / 4000))].astype(np.float64)
    probe -= probe.mean(axis=0)
    power = np.mean(probe * probe, axis=0)
    if min(power) < 1e-6 or min(power) < max(power) * .1:
        return None
    correlation = np.mean(probe[:, 0] * probe[:, 1]) / math.sqrt(power[0] * power[1])
    # Extreme antiphase is usually a wiring effect. Near-identical/delayed
    # mono and silence should not pay for a second event-model inference.
    if not -.20 < correlation < .65 or np.mean((probe[:, 0] - probe[:, 1])**2) < .20 * np.mean((probe[:, 0] + probe[:, 1])**2):
        return None
    return (stereo[:, 0] - stereo[:, 1]) * .5


def _event_cues(events, start, end):
    spans = defaultdict(list)
    for row in events:
        left, right = max(start, row['start']), min(end, row['end'])
        if right - left < .15:
            continue
        labels = {item['name']: item['score'] for item in row.get('labels', [])}
        for key, names in _CUETYPES.items():
            # Older cached inference retains the four highest AudioSet scores.
            score = row.get('delivery_' + key, max((labels.get(name, 0.) for name in names), default=0.))
            if score >= .30:
                spans[key].append((left, right, score))
    result = {}
    for key, values in spans.items():
        duration = _coverage([(left, right) for left, right, _ in values])
        # Reject a single patch or the sliver of an event in the next phrase.
        if duration >= min(1.2, .5 * (end - start)) and len({row[0] for row in values}) >= 2:
            result[key] = {'seconds': round(duration, 2), 'peak': round(max(row[2] for row in values), 3)}
    return result


def _voiced_acoustics(section, rate, start, speech):
    """Sample a 40 ms frame every 100 ms of VAD speech, before gain staging."""
    import numpy as np
    frame, step = round(.04 * rate), round(.10 * rate)
    if len(section) < frame:
        return {}
    frames = np.lib.stride_tricks.sliding_window_view(section, frame)[::step]
    times = start + (np.arange(len(frames)) * step + frame / 2) / rate
    active = np.zeros(len(times), dtype=bool)
    for left, right in speech:
        if left <= times[-1] and right >= times[0]:
            active |= (times >= left) & (times <= right)
    if active.sum() < 6:
        return {}
    frames = frames[active].astype(np.float64)
    frames -= frames.mean(axis=1, keepdims=True)
    levels = 10 * np.log10(np.maximum(1e-12, np.mean(frames * frames, axis=1)))
    voiced = levels >= max(-58., float(np.percentile(levels, 75)) - 16)
    if voiced.sum() < 6:
        return {}
    frames, levels = frames[voiced], levels[voiced]
    measured = {'level_dbfs': round(float(np.median(levels)), 2)}
    # Autocorrelation for periodic frames only. A quiet line or a large gain
    # change alone is insufficient evidence of a whisper or a shout.
    nfft = 1 << (2 * frame - 1).bit_length()
    spectrum = np.fft.rfft(frames, n=nfft, axis=1)
    corr = np.fft.irfft(spectrum * spectrum.conj(), n=nfft, axis=1)[:, :frame]
    corr /= np.maximum(1e-12, corr[:, :1])
    first, stop = int(rate / 450), math.ceil(rate / 65)
    band = corr[:, first:stop]
    peaks = (band >= corr[:, first-1:stop-1]) & (band > corr[:, first+1:stop+1])
    peaks &= band >= np.maximum(.52, .91 * band.max(axis=1, keepdims=True))
    periodic = peaks.any(axis=1)
    if periodic.sum() >= max(5, .20 * len(frames)):
        periods = first + peaks[periodic].argmax(axis=1)
        measured['pitch_hz'] = round(float(np.median(rate / periods)), 1)
    return measured


def _refrain(words, start, end):
    """Require a repeated multi-word unit, regular onsets and reliable timings."""
    aligned = []
    for word in words:
        if word.get('probability', 0) < .7 or not start <= word['start'] < word['end'] <= end:
            continue
        token = re.sub(r'[^\w]+', '', word['word'].casefold())
        if token:
            aligned.append((token, word['start']))
    tokens = [token for token, _ in aligned]
    for width in (2, 3, 4):
        for idx in range(len(tokens) - 3 * width + 1):
            unit = tokens[idx:idx + width]
            if len(set(unit)) < 2 or tokens[idx:idx + 3 * width] != unit * 3:
                continue
            a, b, c = (aligned[idx + offset * width][1] for offset in range(3))
            if .45 <= b-a <= 4.5 and abs((c-b) - (b-a)) <= .2 * (b-a):
                return True
    return False


def measure_delivery(candidate, passage, audio, rate, speech, events):
    """Preserve a short reference and listen to up to 12 seconds on each side."""
    start, end = candidate['start'], candidate['end']
    left, right = max(passage['start'], start-12.), min(passage['end'], end+12.)
    section = audio[round(start * rate):round(end * rate)]
    relevant = [row for row in events if row['start'] < right and row['end'] > left]
    return {'version': 1, 'start': start, 'end': end, 'context_start': left, 'context_end': right,
            'cues': _event_cues(relevant, start, end), 'context_cues': _event_cues(relevant, left, right),
            'context_refrain': _refrain(passage.get('words', []), left, right),
            **_voiced_acoustics(section, rate, start, speech)}


def _possible_block(candidate, record, checks, cues):
    start, end = candidate['start'], candidate['end']
    classification = candidate.get('classification', candidate.get('status'))
    crowd_evidence = [row for row in (
        *candidate.get('event_evidence', []),
        *(row for row in record.get('events', []) if row['start'] < end and row['end'] > start),
    ) if row.get('kind') == 'crowd']
    if (candidate.get('mixed') or classification == 'mixed' or candidate.get('_original_classification') == 'mixed'
            or (candidate.get('speaker_purity') or {}).get('status') == 'multiple_speakers'
            or any(row['start'] < end and row['end'] > start for row in record.get('overlaps', []))
            or any(row.get('status') == 'mixed' and row.get('score', .55) >= .55 for row in crowd_evidence)):
        return 'group', 'This passage contains evidence of group vocals or a speaker overlap.'
    if candidate.get('_delivery_bounds_missing'):
        return 'uncertain', 'This saved excerpt has no source timestamps for comparing delivery.'
    if any(scene.get('kind') == 'spatial_group' and min(end, scene['end']) - max(start, scene['start']) >= .48
           for scene in record.get('delivery_scenes', [])):
        return 'uncertain', 'Possible group vocals are audible in the stereo background. Listen to the original range and the single-speaker excerpt.'
    if crowd_evidence or 'group' in cues:
        return 'uncertain', 'There is a possible crowd sound. Listen for another voice before using this excerpt.'
    if any(cue in cues for cue in ('scream', 'cheering', 'applause')):
        return 'uncertain', 'A scream, cheer or audience sound may interrupt this phrase. Check the source before choosing an individual delivery.'
    if (classification == 'contaminated' or any(row.get('kind') in ('effects', 'music')
            for row in candidate.get('event_evidence', []))):
        return 'uncertain', 'Background audio may account for the apparent change in delivery.'
    if candidate.get('_automated_evidence_stale') or candidate.get('variant') == 'enhanced':
        return 'uncertain', 'The excerpt or its labels have changed since this recording was analysed.'
    if checks.get('file_decoded') is False or end-start < 3 or not candidate.get('persona_id', candidate.get('speaker_id')):
        return 'uncertain', 'A longer decodable phrase from one assigned speaker is needed.'
    purity = candidate.get('speaker_purity') or {}
    if ((purity and purity.get('status') != 'single_speaker')
            or checks.get('speaker_purity_required') and not checks.get('speaker_purity_current')
            or (candidate.get('speaker_support') or {}).get('adequate_support') is False
            or (record.get('capabilities') or {}).get('overlap') is False):
        return 'uncertain', 'The single-speaker evidence is uncertain for this passage.'
    quality = candidate.get('quality') or checks.get('quality') or {}
    if (quality.get('clipped_fraction') or 0) >= .001 or quality.get('warnings'):
        return 'uncertain', 'Check the recording quality before interpreting a change in delivery.'
    return None


def delivery_suggestions(record, candidate_checks=()):
    """Project fresh and historical imports without I/O, reanalysis or mutation."""
    checks = {row['id']: row for row in candidate_checks}
    entries, baselines = [], defaultdict(list)
    for candidate in record.get('candidates', []):
        start, end = candidate.get('start'), candidate.get('end')
        if not _number(start) or not _number(end) or end <= start:
            start, end = 0., 0.
            candidate = {**candidate, 'start': start, 'end': end, '_delivery_bounds_missing': True}
        identifier = candidate['id']
        source = candidate.get('delivery_measurements') or {}
        current = (source.get('version') == 1 and _number(source.get('start')) and _number(source.get('end'))
                   and abs(start-source['start']) <= .002 and abs(end-source['end']) <= .002)
        cues = source.get('cues', {}) if current else {}
        row_check = checks.get(identifier, {})
        block = _possible_block(candidate, record, row_check, cues)
        if source and not current and not block:
            block = 'uncertain', 'The saved delivery evidence describes different excerpt boundaries.'
        if not current and not source and not block:
            # Legacy events contain top labels repeated once per overlapping
            # contamination category. Exact window deduplication avoids votes.
            retained = {(row['start'], row['end']): row for row in record.get('events', [])
                        if row.get('labels') and start < row['end'] and end > row['start']}
            cues = _event_cues(retained.values(), start, end)
            block = _possible_block(candidate, record, row_check, cues)
        quality = candidate.get('quality') or row_check.get('quality') or {}
        level = source.get('level_dbfs') if current else quality.get('rms_dbfs')
        pitch = source.get('pitch_hz') if current else None
        persona = candidate.get('persona_id', candidate.get('speaker_id'))
        key = (persona, current)  # active-speech levels and whole-clip RMS differ
        if not block and _number(level) and not (set(cues) - {'conversation', 'narration'}):
            baselines[key].append((identifier, start, end, level, pitch))
        entries.append((candidate, source if current else {}, cues, key, block, level, pitch))
    result = {}
    for candidate, source, cues, key, block, level, pitch in entries:
        start, end, identifier = candidate['start'], candidate['end'], candidate['id']
        others = [row for row in baselines[key] if row[2] <= start+.002 or row[1] >= end-.002]
        usable = len(others) >= 2 and _coverage([(row[1], row[2]) for row in others]) >= 8.
        delta = level-median(row[3] for row in others) if usable and _number(level) else None
        pitches = [row[4] for row in others if _number(row[4]) and row[4] > 0]
        semitones = 12*math.log2(pitch/median(pitches)) if usable and _number(pitch) and pitch > 0 and len(pitches) >= 2 else None
        parent_start, parent_end = candidate.get('parent_start'), candidate.get('parent_end')
        context_start = source.get('context_start', max(parent_start, start-12.) if _number(parent_start) else start)
        context_end = source.get('context_end', min(parent_end, end+12.) if _number(parent_end) else end)
        kind, status, reasons = 'uncertain', 'inconclusive', []
        conflicting_delivery = False
        if block:
            kind, reason = block
            reasons.append(reason)
            if kind == 'group':
                status = 'excluded'
        else:
            present = {cue for cue, values in cues.items() if values.get('peak', 0) >= .40}
            styles = present & {'projected', 'soft', 'chant', 'laughter'}
            projected_acoustics = delta is not None and delta >= 5. and semitones is not None and 2.5 <= semitones <= 9.
            if len(styles) > 1:
                conflicting_delivery = True
                reasons.append('Different delivery cues occur in this excerpt. Listen for a change of style.')
            elif styles or (present & {'narration', 'conversation'} and not projected_acoustics):
                kind = next(iter(styles)) if styles else max(present & {'narration', 'conversation'}, key=lambda cue: (cues[cue]['seconds'], cue))
                cue_name = {'projected': 'shouting', 'soft': 'whispering', 'chant': 'chanting',
                            'narration': 'narration', 'conversation': 'conversation', 'laughter': 'laughter'}[kind]
                reasons.append(f"The sound-event model detected {cue_name} across {cues[kind]['seconds']:g} seconds of this excerpt.")
                context_seconds = source.get('context_cues', {}).get(kind, {}).get('seconds', 0)
                if context_seconds > cues[kind]['seconds'] + 1.:
                    reasons.append(f'The same cue spans {context_seconds:g} seconds in the surrounding speaker turn.')
                if kind == 'chant' and source.get('context_refrain'):
                    reasons.append('A repeated phrase has regularly spaced starts in the surrounding speaker turn.')
                if kind == 'chant' and (candidate.get('speaker_purity') or {}).get('status') != 'single_speaker':
                    kind = 'uncertain'
                    conflicting_delivery = True
                    reasons.append('A solo chant needs a verified single-speaker excerpt. Listen for voices chanting together.')
                else:
                    status = 'suggested'
                    if kind in ('conversation', 'narration') and delta is not None and abs(delta) <= 3. and (semitones is None or abs(semitones) <= 2.):
                        kind = 'everyday'
                        reasons.append('Level and available pitch evidence are typical for this speaker in this recording.')
            elif projected_acoustics:
                kind, status = 'projected', 'suggested'
                reasons.append(f'Active speech is {delta:.1f} dB louder and the typical pitch is {semitones:.1f} semitones higher than this speaker’s other excerpts.')
            elif any(key in cues for key in ('chant', 'soft', 'projected', 'laughter')):
                conflicting_delivery = True
                reasons.append('The sound-event evidence is too weak to identify this delivery.')
            elif delta is not None and abs(delta) <= 3. and (semitones is None or abs(semitones) <= 2.):
                kind, status = 'everyday', 'suggested'
                reasons.append(f'The speech level is within 3 dB of this speaker’s other excerpts ({len(others)} compared).')
            elif delta is not None:
                conflicting_delivery = abs(delta) >= 5.
                reasons.append(f'The level differs from this speaker’s other excerpts by {delta:+.1f} dB. Volume alone cannot identify a delivery.')
            else:
                reasons.append('There is too little comparable speech from this speaker to identify a delivery.')
        ordinary = kind in ('everyday', 'uncertain') or (kind in ('conversation', 'narration') and (delta is None or abs(delta) <= 3.)
                                                        and (semitones is None or abs(semitones) <= 2.))
        missing_timeline = candidate.get('_delivery_bounds_missing') and kind == 'uncertain'
        result[identifier] = {'kind': kind, 'label': _LABELS[kind], 'status': status, 'reasons': reasons,
                              'speech_type': _TYPES.get(kind), 'emotion': None, 'baseline_count': len(others),
                              'everyday_eligible': not conflicting_delivery and ordinary and (not block or bool(missing_timeline)),
                              'context_start': round(context_start, 3), 'context_end': round(context_end, 3),
                              'evidence_source': 'source_acoustics' if source else 'saved_analysis'}
    return result


def everyday_preference(candidate, suggestion, *, allow_reviewed=False):
    """Order potential primary takes only after the caller's eligibility checks."""
    if (candidate.get('emotion', 'neutral') != 'neutral' or candidate.get('speech_type', 'normal') != 'normal'
            or suggestion.get('kind') == 'group' or suggestion.get('status') == 'excluded'):
        return None
    eligible = suggestion.get('everyday_eligible', suggestion.get('kind') in ('everyday', 'uncertain'))
    if not eligible and not (allow_reviewed and candidate.get('reviewed') is True):
        return None
    return (suggestion['kind'] == 'everyday', *reference_preference(candidate))

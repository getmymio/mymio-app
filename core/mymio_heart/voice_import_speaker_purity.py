"""Independent, local checks that a reference does not blend speaking turns.

Global clustering and whole-clip embeddings can blend sequential people. This
check keeps the segmentation model's local speaker classes and separately
compares speech-island and short-window embeddings. Similarities are diagnostic
thresholds, never calibrated identity probabilities. Ambiguous clips need review.
No models are downloaded or constructed by this module.
"""
from __future__ import annotations

from hashlib import sha256
import math

VERSION = 1
RATE = 16000
QUALIFICATION = ('Local speaker labels and embedding similarities are acoustic diagnostics, '
                 'not verified identities, an exact person count or a guarantee of one speaker.')


def recovery_word_groups(words, start, purity):
    """Propose whole-word regions for a fresh check, using local transition hints."""
    if purity.get('status') != 'multiple_speakers' and not (
        purity.get('status') == 'uncertain' and (purity.get('segmentation') or {}).get('multiple_speaker_evidence')
    ):
        return []
    gaps = [(index, (left['end'] + right['start']) / 2.) for index, (left, right) in
            enumerate(zip(words, words[1:]), start=1) if right['start'] - left['end'] >= .08 - 1e-9]
    cuts = set()
    for hint in purity.get('transition_hints', []):
        if not gaps or hint.get('source') not in ('local-segmentation', 'embedding-change'):
            continue
        point = start + hint['time']
        index, midpoint = min(gaps, key=lambda gap: abs(gap[1] - point))
        if abs(midpoint - point) <= .30:
            cuts.add(index)
    if not cuts:
        return []
    boundaries = [0, *sorted(cuts), len(words)]
    return [words[first:last] for first, last in zip(boundaries, boundaries[1:])
            if words[last - 1]['end'] - words[first]['start'] >= 3.][:3]


def _intervals(values, duration):
    result = []
    for item in values:
        start, end = (item['start'], item['end']) if isinstance(item, dict) else item
        start, end = float(start), float(end)
        if not math.isfinite(start) or not math.isfinite(end):
            raise ValueError('Speaker checks require finite speech boundaries.')
        start, end = max(0., start), min(duration, end)
        if end <= start:
            continue
        result.append((start, end))
    merged = []
    for start, end in sorted(result):
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(end, merged[-1][1]))
        else:
            merged.append((start, end))
    return merged


def _runs(labels, starts, ends):
    result = []
    for label, start, end in zip(labels, starts, ends):
        label = int(label)
        if result and result[-1]['label'] == label and start <= result[-1]['end'] + .0001:
            result[-1]['end'] = float(end)
        else:
            result.append({'start': float(start), 'end': float(end), 'label': label})
    return result


def segmentation_frames(logits, metadata, sample_count):
    """Decode classes on the window clock and discard the zero-padded tail."""
    import numpy as np
    stride = int(metadata.get('receptive_field_shift', 270))
    receptive = int(metadata.get('receptive_field_size', 991))
    window = int(metadata.get('window_size', 160000))
    if (int(metadata.get('num_classes', 7)) != 7 or int(metadata.get('num_speakers', 3)) != 3
            or int(metadata.get('powerset_max_classes', 2)) != 2
            or int(metadata.get('sample_rate', RATE)) != RATE
            or not 0 < stride <= receptive <= window):
        raise ValueError('The local speaker model metadata changed; revalidate the import tools.')
    scores = np.asarray(logits, dtype=np.float64)
    if scores.ndim == 3 and scores.shape[0] == 1:
        scores = scores[0]
    if scores.ndim != 2 or scores.shape[1] != 7 or not len(scores) or not np.isfinite(scores).all():
        raise ValueError('The local speaker model returned invalid class evidence.')
    centres = (np.arange(len(scores)) * stride + receptive / 2) / RATE
    duration = sample_count / RATE
    valid = centres < duration
    scores, centres = scores[valid], centres[valid]
    probabilities = np.exp(scores - np.max(scores, axis=1, keepdims=True))
    probabilities /= probabilities.sum(axis=1, keepdims=True)
    start = np.maximum(0., centres - stride / (2 * RATE))
    end = np.minimum(duration, centres + stride / (2 * RATE))
    winner = probabilities.argmax(axis=1)
    best = probabilities.max(axis=1)
    runner_up = np.partition(probabilities, -2, axis=1)[:, -2]
    overlaps = probabilities[:, 4:].sum(axis=1)
    labels = np.full(len(winner), -1, dtype=np.int8)
    labels[(winner == 0) & (best >= .55)] = 0
    for speaker in (1, 2, 3):
        labels[(winner == speaker) & (best >= .55) & (best - runner_up >= .15) & (overlaps < .35)] = speaker
    labels[overlaps >= .55] = 4  # simultaneous voices, not a fourth person
    return centres, start, end, labels, overlaps, stride / RATE


def sequential_boundaries(labels, starts, ends, duration):
    """Return sustained local changes to guide embedding windows."""
    runs = []
    for row in _runs(labels, starts, ends):
        if row['label'] not in (1, 2, 3):
            continue
        # Bridge a brief low-confidence syllable when the same speaker
        # returns, retaining measured support for the sustained-turn test.
        support = row['end'] - row['start']
        if runs and runs[-1]['label'] == row['label'] and row['start'] - runs[-1]['end'] <= .18:
            runs[-1]['end'] = row['end']
            runs[-1]['support'] += support
        else:
            runs.append({**row, 'support': support})
    stable = [row for row in runs if row['support'] >= .65]
    return [(left['end'] + right['start']) / 2 for left, right in zip(stable, stable[1:])
            if left['label'] != right['label'] and right['start'] - left['end'] <= .55
            and .45 <= (left['end'] + right['start']) / 2 <= duration - .45]


def split_at_local_boundaries(start, end, boundaries):
    """Break clean VAD regions at provisionally located speaker changes."""
    clusters = []
    for point in sorted(point for point in boundaries if start + .7 <= point <= end - .7):
        if clusters and point - clusters[-1][0] <= .28:
            clusters[-1].append(point)
        else:
            clusters.append([point])
    selected = [start]
    # Prefer changes seen by more than one local window when two proposed
    # boundaries would leave too little speech for a useful embedding.
    proposals = [(sum(points) / len(points), len(points)) for points in clusters]
    cuts = []
    for point, _ in sorted(proposals, key=lambda value: -value[1]):
        if all(abs(point - previous) >= .7 for previous in cuts):
            cuts.append(point)
    selected.extend(sorted(cuts))
    selected.append(end)
    return list(zip(selected, selected[1:]))


def evidence_from_logits(logits, metadata, sample_count, *, source_sha256=None):
    """Decode one window's powerset classes; this alone never proves purity.

    The official segmentation-3.0 class order is empty, S1, S2, S3, S1S2,
    S1S3, S2S3. Local labels cannot be compared between separate windows.
    """
    import numpy as np
    if isinstance(sample_count, bool) or not isinstance(sample_count, (int, np.integer)) or not 0 < sample_count <= RATE * 30:
        raise ValueError('Reference speaker checks require a bounded sample count.')
    duration = sample_count / RATE
    result = {'version': VERSION, 'status': 'uncertain', 'available': True,
        'source_sha256': source_sha256, 'sample_count': int(sample_count),
        'sample_rate': RATE, 'duration': duration, 'turns': [],
        'transition_points': [], 'transition_hints': [], 'single_speaker_regions': [],
        'qualification': QUALIFICATION, 'identity_verified': False,
        'similarity_is_calibrated': False, 'reasons': []}
    window = int(metadata.get('window_size', 160000))
    if sample_count > window:
        result['reasons'].append('Choose a reference of at most ten seconds for a local single-speaker check.')
        return result
    _, starts, ends, labels, _, resolution = segmentation_frames(logits, metadata, sample_count)
    widths = ends - starts
    runs = _runs(labels, starts, ends)
    result['turns'] = [{'start': round(row['start'], 5), 'end': round(row['end'], 5),
                        'local_speaker': f'local-{row["label"]}'}
                       for row in runs if row['label'] in (1, 2, 3)]
    supported = {label for label in (1, 2, 3)
                 if sum(row['end'] - row['start'] for row in runs if row['label'] == label) >= .4
                 and any(row['end'] - row['start'] >= .28 for row in runs if row['label'] == label)}
    simultaneous = [row for row in runs if row['label'] == 4 and row['end'] - row['start'] >= .12]
    speech_seconds = float(widths[labels != 0].sum())
    known = float(widths[np.isin(labels, (1, 2, 3))].sum())
    uncertain = float(widths[labels == -1].sum())
    overlap_seconds = float(widths[labels == 4].sum())
    result['segmentation'] = {'local_speaker_count': len(supported), 'speech_seconds': round(speech_seconds, 5),
        'single_label_seconds': round(known, 5), 'uncertain_seconds': round(uncertain, 5),
        'overlap_seconds': round(overlap_seconds, 5), 'resolution_seconds': resolution,
        'observed_speech_ratio': round(speech_seconds / max(duration, 1e-9), 5),
        'measured_frame_coverage': round(float(widths.sum()) / duration, 5)}
    known_runs = [row for row in runs if row['label'] in (1, 2, 3)]
    for previous, following in zip(known_runs, known_runs[1:]):
        if previous['label'] != following['label']:
            at = (previous['end'] + following['start']) / 2
            result['transition_hints'].append({'time': round(at, 5), 'source': 'local-segmentation',
                'left_end': round(previous['end'], 5), 'right_start': round(following['start'], 5)})
    result['transition_points'] = [row['time'] for row in result['transition_hints']]
    result['single_speaker_regions'] = [{'start': round(row['start'], 5), 'end': round(row['end'], 5),
        'local_speaker': f'local-{row["label"]}'} for row in known_runs if row['end'] - row['start'] >= .7]
    result['_speech_intervals'] = [(row['start'], row['end']) for row in runs if row['label'] != 0]
    # A segmentation model can merge real people or split one expressive
    # voice. Retain its disagreement, but require independent corroboration
    # before the combined checker asserts either multiple or single speakers.
    if len(supported) >= 2 or simultaneous:
        result['_segmentation_multiple'] = True
        result['segmentation']['multiple_speaker_evidence'] = True
        result['reasons'].append('Local segmentation found possible sustained speaker changes or simultaneous voices; independent evidence is required.')
    elif (len(supported) == 1 and known >= .8 and uncertain <= max(.12, speech_seconds * .08)
          and overlap_seconds <= .05 and float(widths.sum()) / duration >= .9):
        other = sum(row['end'] - row['start'] for row in runs if row['label'] in (1, 2, 3) and row['label'] not in supported)
        result['_segmentation_consistent'] = other <= .06
        if other > .06:
            result['reasons'].append('A short possible second voice needs review.')
    else:
        result['reasons'].append('The local speaker evidence is too short or ambiguous to verify consistency.')
    return result


def _regions(speech, duration):
    import numpy as np
    result = []
    for start, end in speech:
        if .7 <= end - start <= 2.5:
            result.append({'start': start, 'end': end, 'kind': 'speech-island'})
    # Longer windows stabilize expressive speech. A second, shorter scale can
    # expose rapid exchanges that a blended two-second vector would miss.
    for seconds, kind in ((2., 'window-2s'), (1.5, 'window-1.5s')):
        if duration < seconds:
            continue
        count = max(1, math.ceil((duration - seconds) / (seconds / 2)) + 1)
        for start in np.linspace(0, duration - seconds, count):
            end = float(start + seconds)
            covered = sum(max(0., min(end, right) - max(float(start), left)) for left, right in speech)
            if covered >= seconds * .6:
                result.append({'start': float(start), 'end': end, 'kind': kind})
    return result


def profile_embedding(extractor, audio, speech):
    """Use at most 12 seconds of measured speech for an across-take listening hint."""
    import numpy as np
    from .voice_import_models import MODELS
    if sum(end-start for start, end in speech) < .8:
        return {}
    voiced = np.concatenate([audio[round(start*16000):round(end*16000)] for start, end in speech])[:192000]
    stream = extractor.create_stream()
    stream.accept_waveform(sample_rate=16000, waveform=np.ascontiguousarray(voiced))
    stream.input_finished()
    if not extractor.is_ready(stream):
        return {}
    vector = np.asarray(extractor.compute(stream), dtype='float64')
    norm = np.linalg.norm(vector)
    if not np.isfinite(vector).all() or norm <= 1e-8:
        return {}
    model = next(a['sha256'] for a in MODELS['sherpa-diarization']['assets'] if a['name'] == 'embedding.onnx')
    return {'_speaker_vector': (vector / norm).round(7).tolist(), 'embedding_model': model}


def _embedding_checks(audio, extractor, speech, check):
    import numpy as np
    vectors, regions, failed = [], [], 0
    unchecked_short_speech = sum(end - start for start, end in speech if end - start < .7)
    for region in _regions(speech, len(audio) / RATE):
        check()
        signal = np.ascontiguousarray(audio[round(region['start'] * RATE):round(region['end'] * RATE)])
        stream = extractor.create_stream()
        stream.accept_waveform(sample_rate=RATE, waveform=signal)
        stream.input_finished()
        if not extractor.is_ready(stream):
            failed += 1
            continue
        vector = np.asarray(extractor.compute(stream), dtype=np.float64)
        norm = float(np.linalg.norm(vector))
        if vector.ndim != 1 or not len(vector) or not np.isfinite(vector).all() or norm < 1e-8:
            failed += 1
            continue
        vectors.append(vector / norm)
        regions.append(region)
    scales, all_pairs, hints = {}, [], []
    for kind in ('speech-island', 'window-2s', 'window-1.5s'):
        selected = [(index, row) for index, row in enumerate(regions) if row['kind'] == kind]
        pairs, adjacent = [], []
        for position, (index, left) in enumerate(selected):
            for other, right in selected[position + 1:]:
                cosine = float(np.clip(np.dot(vectors[index], vectors[other]), -1, 1))
                if left['end'] <= right['start'] + .005:
                    pair = {'left': index, 'right': other, 'cosine': round(cosine, 6)}
                    pairs.append(cosine)
                    all_pairs.append(pair)
            if position + 1 < len(selected):
                other, right = selected[position + 1]
                cosine = float(np.clip(np.dot(vectors[index], vectors[other]), -1, 1))
                adjacent.append(cosine)
                if cosine < .4:
                    point = (left['end'] + right['start']) / 2 if left['end'] <= right['start'] else ((left['start'] + left['end']) / 2 + (right['start'] + right['end']) / 2) / 2
                    hints.append({'time': round(point, 5), 'source': 'embedding-change', 'cosine': round(cosine, 6),
                        'left_end': round(left['end'], 5), 'right_start': round(right['start'], 5)})
        scales[kind] = {'regions': len(selected), 'independent_pairs': len(pairs),
            'minimum_cosine': min(pairs) if pairs else None,
            'median_cosine': float(np.median(pairs)) if pairs else None,
            'low_pair_count': sum(value < .3 for value in pairs),
            'minimum_adjacent_cosine': min(adjacent) if adjacent else None}
    islands, short, long = scales['speech-island'], scales['window-1.5s'], scales['window-2s']
    multiple = (islands['independent_pairs'] >= 3 and islands['low_pair_count'] >= 2
                and islands['median_cosine'] < .4 and islands['minimum_adjacent_cosine'] < .3)
    multiple = multiple or (short['independent_pairs'] >= 3 and short['median_cosine'] < .35
                            and short['minimum_adjacent_cosine'] is not None and short['minimum_adjacent_cosine'] < .35)
    # Never reject an expressive single voice from one extreme pair alone.
    # Independent median support and temporal disagreement must agree.
    consistent = False
    for scale in (long, short, islands):
        if (scale['independent_pairs'] and scale['median_cosine'] >= .48
                and scale['minimum_cosine'] >= .3
                and (scale['minimum_adjacent_cosine'] is None or scale['minimum_adjacent_cosine'] >= .42)):
            consistent = True
    conflicting = any(scale['independent_pairs'] and scale['median_cosine'] < .4 for scale in scales.values())
    return {'available': bool(regions),
        'consistent': bool(consistent and not conflicting and not failed and unchecked_short_speech <= .15),
        'conflicting': bool(conflicting and all_pairs),
        'multiple_speakers': bool(multiple), 'failed_regions': failed, 'scales': scales,
        'unchecked_short_speech_seconds': round(unchecked_short_speech, 5),
        'regions': regions, 'comparisons': all_pairs, 'transition_hints': hints,
        'similarity_is_calibrated': False}


def verify_reference_speaker(audio, session, *, embedding_extractor=None, speech_intervals=None,
                             sample_rate=RATE, check=lambda: None):
    """Check one bounded clip with reused segmentation and embedding models."""
    import numpy as np
    if sample_rate != RATE or isinstance(sample_rate, bool):
        raise ValueError('Reference speaker checks require 16 kHz audio.')
    source = np.asarray(audio)
    if source.ndim != 1 or source.dtype.kind not in 'fiu' or not source.size or source.size > RATE * 30:
        raise ValueError('Reference speaker checks need a bounded mono waveform.')
    source = np.ascontiguousarray(source, dtype='<f4')
    if not np.isfinite(source).all():
        raise ValueError('Reference speaker checks need finite audio.')
    check()
    metadata = session.get_modelmeta().custom_metadata_map
    window = int(metadata.get('window_size', 160000))
    if not 0 < window <= RATE * 30:
        raise ValueError('The local speaker model has an invalid window size.')
    digest = sha256(source.tobytes()).hexdigest()
    if len(source) > window:
        # Separate windows have unrelated local labels; concatenating their
        # apparent single speakers would incorrectly claim global identity.
        return {'version': VERSION, 'status': 'uncertain', 'available': True,
            'source_sha256': digest, 'sample_count': len(source), 'sample_rate': RATE,
            'duration': len(source) / RATE, 'turns': [], 'transition_points': [], 'transition_hints': [],
            'single_speaker_regions': [], 'identity_verified': False, 'similarity_is_calibrated': False,
            'reasons': ['Choose a reference of at most ten seconds for a local single-speaker check.'],
            'qualification': QUALIFICATION}
    padded = np.pad(source, (0, window - len(source)))
    logits = session.run([session.get_outputs()[0].name],
                         {session.get_inputs()[0].name: padded.reshape(1, 1, -1)})[0]
    check()
    result = evidence_from_logits(logits, metadata, len(source), source_sha256=digest)
    derived_intervals = result.pop('_speech_intervals', [])
    segmentation_consistent = result.pop('_segmentation_consistent', False)
    segmentation_multiple = result.pop('_segmentation_multiple', False)
    speech = _intervals(derived_intervals if speech_intervals is None else speech_intervals, len(source) / RATE)
    if embedding_extractor is None:
        result['embedding'] = {'available': False, 'consistent': False}
        result['reasons'].append('Independent within-recording voice comparisons were unavailable; review or analyse again.')
        return result
    embedding = _embedding_checks(source, embedding_extractor, speech, check)
    result['embedding'] = embedding
    result['transition_hints'].extend(embedding.pop('transition_hints'))
    result['transition_points'] = sorted({row['time'] for row in result['transition_hints']})
    if embedding['multiple_speakers'] or (segmentation_multiple and embedding['conflicting']):
        result['status'] = 'multiple_speakers'
        result['reasons'].append('Independent speech-region comparisons disagree across sustained speaking turns.')
    elif segmentation_multiple:
        result['reasons'].append('Local speaker-turn evidence and independent voice comparisons do not agree. Listen to or split this reference before using it.')
    elif segmentation_consistent and embedding['consistent']:
        result['status'] = 'single_speaker'
    else:
        result['reasons'].append('Within-recording voice consistency is uncertain; choose a longer uninterrupted single-person phrase.')
    check()
    return result

"""Offline worker for word timings and anonymous speaker turns."""
from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
from difflib import SequenceMatcher
import json
from math import isfinite
import os
from pathlib import Path
import re
import sys


def overlap(start, end, row):
    return max(0., min(end, row['end']) - max(start, row['start']))


def assign_words(words, turns, overlaps, *, one_speaker=False):
    confirmed = [turn for turn in turns if turn.get('speaker_id') and (turn.get('confidence', 1.) or 0.) >= .55]
    for word in words:
        start, end = word['start'], word['end']
        ranked = sorted((overlap(start, end, turn), turn['speaker_id']) for turn in confirmed)
        inside_overlap = any(overlap(start, end, other) >= .07 for other in overlaps)
        if inside_overlap:
            speaker = 'unassigned'
        elif ranked and ranked[-1][0] > .5 * (end - start):
            speaker = ranked[-1][1]
        else:
            speaker = 'persona-1' if one_speaker else 'unassigned'
        yield {**word, 'speaker': speaker}


def build_cues(words, turns, overlaps, *, one_speaker=False):
    cues, group = [], []

    def finish():
        if group:
            cues.append({'id': f'cue-{len(cues)+1}', 'start': round(group[0]['start'], 3),
                         'end': round(group[-1]['end'], 3), 'speaker': group[0]['speaker'],
                         'source_text': ''.join(word['word'] for word in group).strip(), 'target_text': '',
                         'words': group.copy(),
                         'confidence': round(sum(word['probability'] for word in group) / len(group), 3)})
            group.clear()

    for word in assign_words(words, turns, overlaps, one_speaker=one_speaker):
        if not word['word'].strip():
            continue
        if group and (word['speaker'] != group[0]['speaker'] or word['start'] - group[-1]['end'] >= .65
                or word['end'] - group[0]['start'] >= 8
                or group[-1]['word'].rstrip().endswith('?')
                or len(group) >= 4 and group[-1]['word'].rstrip().endswith(('.', '!', '…'))):
            finish()
        if not group and cues and word['start'] < cues[-1]['end']:
            word = {**word, 'start': cues[-1]['end']}
            if word['start'] >= word['end']:
                continue
        group.append(word)
    finish()
    for first, following in zip(cues, cues[1:]):
        if (not one_speaker and 1 <= len(first['words']) <= 2 and first['source_text'].endswith('?')
                and following['start'] - first['end'] <= .85 and first['speaker'] == following['speaker']
                and re.findall(r'\w+', first['source_text'].casefold()) ==
                re.findall(r'\w+', following['source_text'].casefold())[:len(first['words'])]):
            first.update(speaker='unassigned', assignment_note='Possible short interjection. Listen before assigning this cue.')
    return cues


def translation_schema(messages):
    rows = json.loads(messages[-1]['content'])
    if not isinstance(rows, list) or not 1 <= len(rows) <= 6:
        raise ValueError('Translate between one and six cues per request.')
    identifiers = [row['id'] for row in rows]
    if len(set(identifiers)) != len(identifiers) or any(not re.fullmatch(r'cue-[1-9][0-9]{0,2}', key) for key in identifiers):
        raise ValueError('Translation requires unique cue IDs.')
    return {'type': 'object', 'properties': {key: {'type': 'string', 'minLength': 1, 'maxLength': 1000}
                                            for key in identifiers},
            'required': identifiers, 'additionalProperties': False}


def caption_review(cues, events, source_offset):
    """Suggest corroborated spelling updates without changing the transcript."""
    tokens = []
    for event in events:
        if 'tStartMs' not in event:
            continue
        for entry in event.get('segs', []):
            text = entry.get('utf8', '').replace('>>', '').strip()
            if match := re.fullmatch(r'([^\W\d_]+)[.,!?]?', text, re.UNICODE):
                stamp = (event['tStartMs'] + entry.get('tOffsetMs', 0)) / 1000 - source_offset
                tokens.append((stamp, match[1]))
    tokens.sort()
    times = [time for time, _ in tokens]
    words = []
    for cue in cues:
        for word in cue.get('words', []):
            first = bisect_left(times, word['start'] - .42)
            last = bisect_right(times, word['start'] + .42)
            text = re.sub(r'[^\w]', '', word['word']).casefold()
            words.append((cue['id'], word, text, tokens[first:last]))
    # Confirm the caption source and relative offset against independently
    # recognized words. A caption from another chapter should never qualify.
    agreed = {index for index, (_, word, text, candidates) in enumerate(words)
              if word['probability'] >= .75 and len(text) >= 3 and any(value.casefold() == text for _, value in candidates)}
    proposals = []
    for index, (identifier, word, text, candidates) in enumerate(words):
        if word['probability'] >= .75 or len(text) < 5 or index in agreed:
            continue
        if sum(other in agreed for other in range(index - 4, index + 5)) < 2:
            continue
        scores = sorted(((SequenceMatcher(None, text, value.casefold(), autojunk=False).ratio(), time, value)
                         for time, value in candidates), reverse=True)
        if not scores:
            continue
        similarity, _, candidate = scores[0]
        if .74 <= similarity < 1 and not any(value.casefold() != candidate.casefold() and similarity - score < .12
                                               for score, _, value in scores[1:]):
            proposals.append({'cue_id': identifier, 'start': word['start'], 'end': word['end'],
                              'recognized': word['word'].strip(), 'caption': candidate,
                              'similarity': round(similarity, 3), 'status': 'review'})
    return proposals


def match_speakers(clusters, references):
    """Report stable identity suggestions without changing excerpt-local speaker IDs."""
    import numpy as np

    matches = {}
    for speaker, samples in clusters.items():
        # A median across independent passages requires the same match to
        # survive changes in delivery. Multiple takes of the same reference
        # can cover quiet and energetic speech without adding fake identities.
        scores = []
        for identity, anchors in references.items():
            cosine = np.asarray(samples) @ np.asarray(anchors).T
            scores.append((float(np.median(cosine.max(axis=1))), identity))
        scores.sort(reverse=True)
        if not scores:
            continue
        best, identity = scores[0]
        margin = best - scores[1][0] if len(scores) > 1 else None
        threshold = .76 if len(samples) == 1 or margin is None else .65
        suggested = best >= threshold and (margin is None or margin >= .12)
        matches[speaker] = {'speaker_id': identity if suggested else None,
                            'candidate_speaker_id': identity,
                            'status': 'suggested' if suggested else 'review',
                            'similarity': round(best, 4), 'margin': round(margin, 4) if margin is not None else None,
                            'sample_count': len(samples), 'similarity_is_calibrated': False}
    return matches


def speaker_matches(models, audio, measurements, references):
    import soundfile as sf
    from .voice_import_analysis import RATE, mono_audio, resample
    from .voice_import_speaker_purity import profile_embedding

    _, extractor = models.speaker_tools()
    anchors, clusters = defaultdict(list), defaultdict(list)
    issues = []
    for row in references:
        models.check()
        try:
            with sf.SoundFile(row['path']) as reference:
                rate = reference.samplerate
                signal = reference.read(frames=rate * 30, dtype='float32', always_2d=True)
            signal = resample(mono_audio(signal, rate)[0], rate, RATE)
            voiced = models.speech(signal)['intervals']
            vector = profile_embedding(extractor, signal, voiced).get('_speaker_vector')
        except (OSError, ValueError, RuntimeError):
            vector = None
        if vector is not None:
            anchors[row['speaker_id']].append(vector)
        else:
            issues.append({'speaker_id': row['speaker_id'], 'status': 'insufficient_reference_audio'})
    if anchors:
        for speaker in dict.fromkeys(region['speaker_id'] for region in measurements):
            passages = [region for region in measurements if region['speaker_id'] == speaker and
                        region['end'] - region['start'] >= 1.6 and region['cosine_to_centroid'] >= .75]
            passages.sort(key=lambda region: (region['end'] - region['start'], region['cosine_to_centroid']), reverse=True)
            selected = []
            for region in passages:
                start, end = float(region['start']), float(region['end'])
                if any(min(end, right) - max(start, left) > .05 for left, right in selected):
                    continue
                models.check()
                vector = profile_embedding(extractor, audio, [(start, end)]).get('_speaker_vector')
                if vector is not None:
                    selected.append((start, end))
                    clusters[speaker].append(vector)
                if len(selected) == 5:
                    break
    return match_speakers(clusters, anchors), issues


def detailed_diarization(raw, duration, min_turn=.15):
    turns, labels, edges = [], {}, defaultdict(Counter)
    for start, end, label in sorted(raw):
        if not isfinite(start) or not isfinite(end):
            continue
        start, end = max(0., start), min(duration, end)
        if not end > start or end - start < min_turn:
            continue
        speaker = labels.setdefault(label, f'persona-{len(labels) + 1}')
        turns.append({'start': start, 'end': end, 'speaker_id': speaker})
        edges[start][speaker] += 1
        edges[end][speaker] -= 1
    active, overlaps, evidence, cursor = Counter(), [], [], 0.
    for edge, changes in sorted(edges.items()):
        if edge > cursor and active:
            if len(active) > 1:
                if overlaps and overlaps[-1]['end'] == cursor:
                    overlaps[-1]['end'] = edge
                else:
                    overlaps.append({'start': cursor, 'end': edge})
            else:
                speaker = next(iter(active))
                if evidence and evidence[-1]['speaker_id'] == speaker and evidence[-1]['end'] == cursor:
                    evidence[-1]['end'] = edge
                else:
                    evidence.append({'start': cursor, 'end': edge, 'speaker_id': speaker, 'cosine_to_centroid': 1.})
        active.update(changes)
        active = +active
        cursor = edge
    return turns, overlaps, evidence


def _local_intervals(intervals, start, end):
    return [(max(start, left) - start, min(end, right) - start) for left, right in intervals
            if min(end, right) > max(start, left)]


def _same_boundary_word(first, second):
    if abs((first['start'] + first['end']) - (second['start'] + second['end'])) > .26:
        return False
    shorter = min(first['end'] - first['start'], second['end'] - second['start'])
    if overlap(first['start'], first['end'], second) < .5 * shorter:
        return False
    tokens = re.findall(r'\w+', first['word'].casefold())
    return bool(tokens) and tokens == re.findall(r'\w+', second['word'].casefold())


def analyze(spec):
    import numpy as np
    import soundfile as sf
    from .voice_import_analysis import AcousticModels, RATE, mono_audio, resample
    from .voice_import_models import DEFAULT_OPTIONS

    root = Path(spec['root'])
    data, rate = sf.read(spec['audio'], dtype='float32', always_2d=True)
    audio = resample(mono_audio(data, rate)[0], rate, RATE)
    del data
    progress, stage = -1, ''

    def show(name, percent):
        nonlocal progress, stage
        percent = max(progress, round(percent))
        if (percent, name) != (progress, stage):
            progress, stage = percent, name
            print('MYMIO_PROGRESS ' + json.dumps({'stage': stage, 'percent': progress}), flush=True)

    def report(kind, values):
        completed, total = values.get('completed'), values.get('total')
        if not isinstance(completed, int) or not total:
            return
        fraction = completed / total
        if kind == 'speech' and progress < 12:
            show('Finding speech', 12 * fraction)
        elif kind == 'overlap':
            show('Finding overlapping voices', 15 + 18 * fraction)
        elif kind == 'speakers':
            show('Matching speaker turns', 33 + 14 * fraction)

    models = AcousticModels(root, {**DEFAULT_OPTIONS, 'asr_model': spec['asr_model'],
                                    'cpu_threads': spec['threads'], 'quality_mode': 'balanced'}, report)
    intervals = models.speech(audio)['intervals'] if spec['vad'] else []
    matches, reference_issues = {}, []
    turns, overlaps, measurements = [], [], []
    scan = 'unavailable'
    detailed = spec.get('detailed_turns')
    if spec['diarize'] or detailed is not None:
        show('Finding speaker turns', 13)
        # Restoration can change the timbre seen by a speaker encoder. When
        # available, use a time-aligned isolated vocal for speaker evidence
        # and keep the cleaned audio for reading words.
        speaker_audio = audio
        if spec.get('speaker_audio') and spec['speaker_audio'] != spec['audio']:
            signal, speaker_rate = sf.read(spec['speaker_audio'], dtype='float32', always_2d=True)
            measured = resample(mono_audio(signal, speaker_rate)[0], speaker_rate, RATE)
            del signal
            if abs(len(measured) - len(audio)) <= .06 * RATE:
                speaker_audio = measured
        if detailed:
            turns, overlaps, measurements = detailed_diarization(
                detailed, len(speaker_audio) / RATE, spec.get('minimum_turn', .15))
            if turns:
                scan = 'detailed'
        has_speaker_evidence = not spec['vad'] or bool(intervals) or speaker_audio is not audio
        if not turns and spec['diarize'] and has_speaker_evidence:
            if spec['vad'] and speaker_audio is audio:
                evidence = models.speakers(speaker_audio, speech_intervals=intervals)
            else:
                evidence = models.speakers(speaker_audio)
            turns, overlaps, measurements = evidence['turns'], evidence['overlaps'], evidence['measurements']
            if turns:
                scan = 'standard'
        if measurements and spec['diarize'] and spec.get('speaker_references'):
            matches, reference_issues = speaker_matches(models, speaker_audio, measurements, spec['speaker_references'])
    words, language_votes = [], {}
    chunk = 24 * RATE
    padding = round(.65 * RATE)
    source_language = spec['language'] if spec['language'] != 'auto' else None
    begin = 0
    previous_cut = False
    show('Transcribing speech with timestamps', 48)
    while begin < len(audio):
        end = min(len(audio), begin + chunk)
        # Where possible finish in a genuine pause instead of splitting a
        # speaker or sentence at exactly 24 seconds.
        breaks = [round((left + right) / 2 * RATE) for (_, left), (right, _) in zip(intervals, intervals[1:])
                  if right-left >= .18 and begin+18*RATE <= (left + right)/2*RATE <= end]
        if breaks and end < len(audio):
            end = breaks[-1]
        start_sec, end_sec = begin / RATE, end / RATE
        cuts_speech = end < len(audio) and not breaks and (
            not spec['vad'] or any(left < end_sec < right for left, right in intervals))
        first = max(0, begin - padding) if previous_cut else begin
        last = min(len(audio), end + padding) if cuts_speech else end
        if last - first >= .3 * RATE and (not spec['vad'] or _local_intervals(intervals, start_sec, end_sec)):
            origin, limit = first / RATE, last / RATE
            reviewed = _local_intervals(intervals, origin, limit)
            packet = models.transcribe(np.ascontiguousarray(audio[first:last]), source_language,
                                       speech_intervals=reviewed or None, allow_missing_word_recovery=True,
                                       detect_language_spans=False)
            window_words = []
            for item in packet['words']:
                if item['end'] > item['start'] and all(np.isfinite(item[key]) for key in ('start', 'end', 'probability')):
                    left, right = max(origin, origin + item['start']), min(limit, origin + item['end'])
                    if right > left and start_sec <= (left + right) / 2 < end_sec:
                        window_words.append({**item, 'start': left, 'end': right})
            if previous_cut and words and window_words and _same_boundary_word(words[-1], window_words[0]):
                # Two decodes can place the same word on opposite sides of the
                # core boundary. Keep the better observation of that word.
                if words[-1]['probability'] < window_words[0]['probability']:
                    words.pop()
                else:
                    window_words.pop(0)
            words.extend(window_words)
            measured = packet['recognition_language']
            if window_words:
                language_votes[measured] = language_votes.get(measured, 0) + len(window_words)
        show('Transcribing speech with timestamps', 48 + 52 * end / len(audio))
        begin = end
        previous_cut = cuts_speech
    words.sort(key=lambda item: item['start'])
    one_speaker = spec['expected_speakers'] == 1
    cues = build_cues(words, turns, overlaps, one_speaker=one_speaker)
    if not turns and one_speaker:
        scan = 'single'
        turns = [{'start': cue['start'], 'end': cue['end'], 'speaker_id': 'persona-1'}
                 for cue in cues if cue['speaker'] == 'persona-1']
    packet = {'cues': cues,
            'overlaps': overlaps, 'turns': turns, 'speech_intervals': intervals, 'vad_checked': spec['vad'],
            'speaker_matches': matches, 'speaker_reference_issues': reference_issues, 'speaker_analysis': scan,
            'language': max(language_votes, key=language_votes.get) if language_votes else source_language}
    if spec.get('caption_json'):
        try:
            with Path(spec['caption_json']).open(encoding='utf-8') as source:
                events = json.load(source)['events']
            packet['caption_review'] = caption_review(cues, events, spec.get('source_offset', 0))
        except (OSError, ValueError, TypeError, KeyError):
            packet['caption_review_note'] = 'The optional reference captions could not be checked.'
    return packet


def main():
    from .audio_hardware import worker_environment
    from .voice_import_files import atomic_json

    request, output = map(Path, sys.argv[1:])
    spec = json.loads(request.read_text('utf-8'))
    os.environ.update(worker_environment(spec['threads']), HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1',
                      HF_HUB_DISABLE_TELEMETRY='1', CUDA_VISIBLE_DEVICES='')
    atomic_json(output, analyze(spec), indent=None)


if __name__ == '__main__':
    main()

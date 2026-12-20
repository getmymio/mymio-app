"""Measured extraction receipts, never an automatic claim of transcript accuracy.

Parent and child ASR are correlated estimates. Their agreement is useful for
finding dropped phrases, but listening is still required for an exact transcript.
No model confidence is converted into a human review or identity guarantee.
"""
from __future__ import annotations

from collections import defaultdict
from difflib import SequenceMatcher
import math
import re
import unicodedata

from .voice_import_models import VOCAL_REFERENCE_MAX_SECONDS, VOCAL_REFERENCE_MIN_SECONDS


def _merge(intervals):
    merged = []
    for start, end in sorted((float(start), float(end)) for start, end in intervals
                             if math.isfinite(float(start)) and math.isfinite(float(end)) and end > start):
        if merged and start <= merged[-1][1]:
            merged[-1][1] = max(end, merged[-1][1])
        else:
            merged.append([start, end])
    return merged


def _seconds(intervals):
    return sum(end - start for start, end in _merge(intervals))


def _within(intervals, bounds):
    return [(max(start, left), min(end, right)) for start, end in intervals for left, right in bounds
            if min(end, right) > max(start, left)]


def _ratio(numerator, denominator):
    return round(numerator / denominator, 4) if denominator > 0 else 0.


def _tokens(text):
    return re.findall(r"\w+(?:['’]\w+)*", unicodedata.normalize('NFKC', str(text)).casefold())


def without_reaction_tags(text, *, fish=False):
    """Remove only approved nonspoken reactions before measuring word coverage."""
    from .native_controls import FISH_POINT_TAGS, NONVERBAL_TAGS

    for tag in NONVERBAL_TAGS:
        text = text.replace(tag, ' ')
    if fish:
        for tag in FISH_POINT_TAGS:
            text = text.replace(f'[{tag}]', ' ')
    return text.strip()


def _word_text(words):
    return ' '.join(str(word.get('word', '')).strip() for word in words)


def _measured(value):
    return type(value) in (int, float) and math.isfinite(value)


def reference_rank(candidate):
    """Rank already eligible references for cloning. This never approves a clip."""
    base = next((candidate[key] for key in ('rank_score', 'rank', 'score') if _measured(candidate.get(key))), 0.)
    # An edited transcript can be correct even when the old ASR disagrees.
    if candidate.get('_automated_evidence_stale'):
        return base
    words = candidate.get('words') or []
    evidence = [(word['word'], word['probability']) for word in words if isinstance(word, dict)
                and isinstance(word.get('word'), str) and word['word'].strip()
                and _measured(word.get('probability')) and 0 <= word['probability'] <= 1
                and _measured(word.get('start')) and _measured(word.get('end')) and word['end'] > word['start']]
    if not evidence:
        return base
    # Shrink the adjustment for short or partially timed excerpts. An uncertain
    # numeric token can represent several spoken words (e.g. a range of years).
    weight = max(6, len(words))
    confidence = sum(probability - .75 for _, probability in evidence) / weight
    ambiguous_numbers = sum(max(0., .8 - probability) for text, probability in evidence
                            if any(char.isdecimal() for char in text)) / weight
    score = base + 10 * confidence - 12 * ambiguous_numbers
    # The word-rate heuristic applies only to our seven space-delimited
    # languages. Keep the full range eligible, including fast streamers.
    start, end = candidate.get('start'), candidate.get('end')
    if (candidate.get('language_id') in ('en', 'pl', 'sv', 'fr', 'it', 'es', 'de')
            and len(evidence) >= max(6, .8 * len(words))
            and _measured(start) and _measured(end) and end > start):
        words_per_second = len(evidence) / (end - start)
        score -= min(4., 3 * max(0., words_per_second - 3.5, 1.25 - words_per_second))
    return round(score, 4)


def reference_preference(candidate):
    return candidate.get('reviewed') is True, reference_rank(candidate)


def reference_classification(candidate):
    """Read the selected variant without assigning its evidence to the other take."""
    classification = candidate.get('classification', 'needs_review')
    if classification == 'mixed' or candidate.get('mixed'):
        return 'mixed'
    if classification != 'enhanced' or candidate.get('variant') == 'enhanced':
        return classification
    original = candidate.get('_original_classification')
    if original and original != 'enhanced':
        return original
    states = {row.get('status') for row in candidate.get('event_evidence', [])}
    if 'mixed' in states:
        return 'mixed'
    return 'contaminated' if 'contaminated' in states else 'needs_review'


def cleanup_timing_uncertain(candidate):
    return candidate.get('variant') == 'enhanced' and (candidate.get('enhancement') or {}).get('timestamp_mapping_verified') is False


def transcript_errors(expected_text, recognized_text):
    """Measured ASR error rates against requested text, retaining diacritics.

    This compares a recognizer's estimate with the request. Even zero errors
    cannot replace listening to the audio or verify speaker identity.
    """
    expected, recognized = _tokens(expected_text), _tokens(recognized_text)
    if not expected:
        raise ValueError('A spoken-text comparison needs nonempty expected words.')
    if len(expected) > 1000 or len(recognized) > 2000:
        raise ValueError('Compare one short generated speech excerpt at a time.')
    previous = [(index, 0, 0, index) for index in range(len(recognized) + 1)]
    for left, word in enumerate(expected, 1):
        current = [(left, 0, left, 0)]
        for right, other in enumerate(recognized, 1):
            if word == other:
                current.append(previous[right - 1])
            else:
                cost, substitutions, deletions, insertions = min(
                    (previous[right - 1][0] + 1, previous[right - 1][1] + 1, previous[right - 1][2], previous[right - 1][3]),
                    (previous[right][0] + 1, previous[right][1], previous[right][2] + 1, previous[right][3]),
                    (current[-1][0] + 1, current[-1][1], current[-1][2], current[-1][3] + 1))
                current.append((cost, substitutions, deletions, insertions))
        previous = current
    distance, substitutions, deletions, insertions = previous[-1]
    expected_chars, recognized_chars = ' '.join(expected), ' '.join(recognized)
    # Bounded row-wise Levenshtein uses linear memory even for long Polish text.
    if len(expected_chars) > 5000 or len(recognized_chars) > 10000:
        raise ValueError('Compare one short generated speech excerpt at a time.')
    row = list(range(len(recognized_chars) + 1))
    for left, char in enumerate(expected_chars, 1):
        following = [left]
        for right, other in enumerate(recognized_chars, 1):
            following.append(min(row[right] + 1, following[-1] + 1, row[right - 1] + (char != other)))
        row = following
    matches = [match for match in SequenceMatcher(a=expected, b=recognized, autojunk=False).get_matching_blocks() if match.size]
    prefix = matches[0].a if matches else len(expected)
    suffix = len(expected) - matches[-1].a - matches[-1].size if matches else len(expected)
    return {'expected_word_count': len(expected), 'recognized_word_count': len(recognized),
        'word_error_rate': _ratio(distance, len(expected)),
        'character_error_rate': _ratio(row[-1], len(expected_chars)),
        'substitutions': substitutions, 'deletions': deletions, 'insertions': insertions,
        'missing_expected_head_words': prefix, 'missing_expected_tail_words': suffix,
        'exact_normalized_match': expected == recognized,
        'qualification': 'WER/CER use automatic recognition, not a human transcript; punctuation and case are ignored, diacritics are preserved.'}


def speaker_support(speakers, speech, *, exclusive_speech=None):
    """Describe support for provisional groups without treating cohesion as ID confidence."""
    spoken = _merge([(row['start'], row['end']) if isinstance(row, dict) else row for row in speech])
    exclusive = spoken if exclusive_speech is None else _merge(exclusive_speech)
    total_speech = _seconds(spoken)
    identifiers = {row['speaker_id'] for row in speakers['turns'] if row.get('speaker_id')}
    measurements = speakers.get('measurements')
    result = {}
    for identifier in identifiers:
        regions = _merge(_within(exclusive, [(row['start'], row['end']) for row in speakers['turns']
                                        if row.get('speaker_id') == identifier]))
        seconds = _seconds(regions)
        phrase_count = sum(end - start >= 1.5 for start, end in regions)
        sole_short_source = len(identifiers) == 1 and seconds >= 2.5 and seconds >= .8 * total_speech
        adequate = seconds >= 6 or phrase_count >= 2 or sole_short_source
        result[identifier] = {'support_seconds': round(seconds, 4), 'nonoverlapping_phrase_count': phrase_count,
            'window_count': sum(row['speaker_id'] == identifier for row in measurements) if measurements is not None else None,
            'source_speech_ratio': _ratio(seconds, total_speech), 'adequate_support': bool(adequate),
            'sole_voice_short_source_exception': bool(sole_short_source), 'provisional': True,
            'similarity_is_calibrated': False,
            'qualification': 'Support is time/measurement bookkeeping. Cluster cohesion is not a probability of speaker identity; performed voices may need merge/split review.'}
    return result


_SENTENCE_END = re.compile(r'''[.!?…][\s"'”’»)]*$''')


def strong_language_disagreement(requested, detected, confidence):
    """Compare primary language codes, keeping dialect choices compatible."""
    return bool(isinstance(requested, str) and requested and requested != 'auto' and isinstance(detected, str) and detected
                and requested.lower().split('-')[0] != detected.lower().split('-')[0]
                and type(confidence) in (int, float) and .90 <= confidence <= 1.)


def word_boundary(before, after):
    if before is None or after is None:
        return 'passage_edge'
    if _SENTENCE_END.search(before['word']):
        return 'punctuation'
    if after['start'] - before['end'] >= .28:
        return 'word_pause'
    return 'duration_cut'


def candidate_boundary_complete(candidate, parent_words=None):
    """Reject an explicit interrupted word/phrase, without guessing grammar.

    A trailing dash is a concrete ASR/source cue of an interrupted phrase.
    Missing sentence punctuation and intentional ellipses alone are not such
    evidence. Other checks independently handle an absent transcript.
    """
    boundaries = candidate.get('phrase_boundaries')
    if not boundaries and parent_words and all(isinstance(word, dict) and isinstance(word.get('word'), str)
            and isinstance(word.get('start'), (int, float)) and isinstance(word.get('end'), (int, float)) for word in parent_words):
        # Pre-provenance imports retain their parent word timings. Reconstruct
        # cuts when enough evidence survives, even if a later ASR added a stop.
        selected = [i for i, word in enumerate(parent_words)
                    if candidate['start'] <= (word['start'] + word['end']) / 2 <= candidate['end']]
        if selected:
            first, last = selected[0], selected[-1]
            boundaries = {'start': word_boundary(parent_words[first-1] if first else None, parent_words[first]),
                          'end': word_boundary(parent_words[last], parent_words[last+1] if last+1 < len(parent_words) else None)}
    if isinstance(boundaries, dict) and 'duration_cut' in boundaries.values():
        return False
    text = str(candidate.get('transcript', candidate.get('text')) or '').rstrip()
    text = re.sub(r'''[\s"'\u201d\u2019\u00bb)\]}>]+$''', '', text)
    return not bool(re.search(r'[-\u2010-\u2015]$', text))


def unfinished_range_end(candidate, speech, duration, source_offset, source_duration):
    """A hard user-selected cut with active speech and an unfinished final word."""
    if not duration or not source_duration or source_duration <= (source_offset or 0.) + duration + .12:
        return False
    words = candidate.get('words') or []
    if not words or abs(duration-candidate.get('end', 0.)) > .10:
        return False
    last = words[-1]
    if type(last.get('end')) not in (int, float) or abs(duration-last['end']) > .12:
        return False
    ending = str(last.get('word') or '').rstrip().rstrip('”"’»)]').rstrip()
    uncertain_word = type(last.get('probability')) in (int, float) and last['probability'] < .8
    if not (ending.endswith(('...', '…')) and uncertain_word):
        return False
    return any(abs(duration-(interval.get('end', 0.) if isinstance(interval, dict) else interval[1])) <= .10 for interval in speech)


def check_repeated_recordings(candidates, audio, rate, cancelled=lambda: False):
    """Compare repeated source waveforms with conflicting internal words, within one import."""
    import numpy as np
    from scipy.signal import correlate
    hop = round(rate * .02)
    seen = defaultdict(list)
    for row in candidates:
        if cancelled():
            raise InterruptedError('The import was cancelled.')
        tokens = _tokens(row['text'])
        if not row.get('speaker_id') or len(tokens) < 4 or row['end'] - row['start'] < 3:
            continue
        clip = audio[round(row['start']*rate):round(row['end']*rate)]
        frames = clip[:len(clip)//hop*hop].reshape(-1, hop)
        envelope = np.sqrt(np.mean(frames*frames, axis=1))
        if envelope.std() < .18 * envelope.mean():
            continue
        envelope = np.convolve(envelope, [0.25, 0.5, 0.25], mode='same')
        key = row['speaker_id'], row.get('detected_language')
        for peer, other_tokens, other, other_env in seen[key]:
            if abs(len(clip)-len(other)) > rate or tokens == other_tokens:
                continue
            matches = SequenceMatcher(a=tokens, b=other_tokens, autojunk=False).get_matching_blocks()
            if max(match.size for match in matches) == min(len(tokens), len(other_tokens)):
                continue  # A longer trim can legitimately contain extra leading or trailing words.
            # The RMS envelope locates the repeated excerpt despite AAC loss or different trims.
            half = len(envelope)//2
            mid = envelope[half-50:half+50]
            if mid.std() < 1e-5:
                continue
            windows = np.lib.stride_tricks.sliding_window_view(other_env, len(mid))
            centered = mid-mid.mean()
            scores = np.correlate(other_env, centered, mode='valid') / (
                np.maximum(windows.std(axis=1), 1e-6) * np.linalg.norm(centered) * np.sqrt(len(mid)))
            best = int(scores.argmax())
            if scores[best] < .85:
                continue
            offset = (best - (half-50))*hop
            left, right = max(0, -offset), min(len(clip), len(other)-offset)
            if right-left < .89*min(len(clip),len(other)):
                continue
            # Confirm a continuous waveform match. A similar rhythm or a repeated word is insufficient.
            center = (left+right)//2
            needle = clip[center-rate//2:center+rate//2]
            mapped = center+offset-rate//2
            haystack = other[mapped-hop:mapped+len(needle)+hop]
            if len(haystack) < len(needle):
                continue
            refined = offset + int(correlate(haystack, needle, mode='valid', method='fft').argmax())-hop
            left, right = max(0, -refined), min(len(clip), len(other)-refined)
            a, b = clip[left:right], other[left+refined:right+refined]
            pieces = (right-left)//(rate//2)
            sub = (rate//2)*pieces
            a, b = a[:sub].reshape(pieces,-1), b[:sub].reshape(pieces,-1)
            norms = np.linalg.norm(a, axis=1)*np.linalg.norm(b, axis=1)
            audible = norms > .001
            if audible.sum() < 4 or np.min(np.sum(a*b, axis=1)[audible] / norms[audible]) < .94:
                continue
            # Differently trimmed copies may have genuine extra words outside their shared audio.
            if row.get('words') and peer.get('words'):
                def overlapping_words(candidate, low, high):
                    return _tokens(' '.join(w['word'] for w in candidate['words']
                        if low <= ((w['start'] + w['end'])/2 - candidate['start'])*rate <= high))
                shared = overlapping_words(row, left, right)
                peer_shared = overlapping_words(peer, left+refined, right+refined)
                if not shared or not peer_shared or shared == peer_shared:
                    continue
            message = 'Repeated copies of this recording have different recognised words. Listen and correct the transcript.'
            for original, sibling in ((row, peer), (peer, row)):
                original.setdefault('conflicting_repeat_ids', []).append(sibling['id'])
                if message in original['reasons']:
                    continue
                original['reasons'].append(message)
                if original['status'] == 'suggested_clean':
                    original['status'] = 'needs_review'
                ev = original['analysis_evidence']
                ev['requires_review'], ev['only_voice_effects_review'] = True, False
                ev['checks']['repeat_transcript_consistent'] = False
                ev['flags'].append({'code':'repeat_transcript_consistent', 'reason':message})
        seen[key].append((row, tokens, clip, envelope))


def candidate_evidence(candidate, parent_words, speech):
    """Account for actual clip frames and two ASR receipts without rewriting text."""
    start, end = float(candidate['start']), float(candidate['end'])
    duration = end - start
    speech_regions = [(float(row['start']), float(row['end'])) if isinstance(row, dict) else row for row in speech]
    active = _within(speech_regions, [(start, end)])
    speech_seconds = _seconds(active)
    words = candidate.get('words', [])
    valid_words = [word for word in words
                   if isinstance(word.get('start'), (int, float)) and isinstance(word.get('end'), (int, float))
                   and math.isfinite(word['start']) and math.isfinite(word['end'])
                   and start - .02 <= word['start'] < word['end'] <= end + .02]
    valid_timing = len(valid_words) == len(words) and all(
        following['start'] >= previous['start'] and following['end'] >= previous['end']
        for previous, following in zip(valid_words, valid_words[1:]))
    # Padding allows for imprecise ASR word boundaries and consonant tails.
    # The result describes VAD coverage, not a forced-alignment accuracy score.
    timed = _merge([(max(start, word['start'] - .18), min(end, word['end'] + .18)) for word in valid_words])
    covered = _seconds(_within(active, timed))
    uncovered = max(0., speech_seconds - covered)
    expected, observed = _tokens(_word_text(parent_words)), _tokens(candidate.get('text', ''))
    aligned = _tokens(_word_text(words))
    matches = [block for block in SequenceMatcher(a=expected, b=observed, autojunk=False).get_matching_blocks() if block.size]
    matched = sum(block.size for block in matches)
    head_missing = matches[0].a if matches else len(expected)
    tail_missing = len(expected) - matches[-1].a - matches[-1].size if matches else len(expected)
    recall, precision = _ratio(matched, len(expected)), _ratio(matched, len(observed))
    if 1 <= len(expected) <= 3:
        # A dropped or substituted word can change the whole meaning of a
        # short reply. Tokenization already ignores casing and punctuation.
        disagreement = expected != observed
    else:
        disagreement = (len(expected) >= 4 and (recall < .6 or precision < .5
                                              or head_missing >= 3 or tail_missing >= 3))
    enough_coverage = bool(valid_words) and _ratio(covered, speech_seconds) >= .65
    speech_ratio = _ratio(speech_seconds, duration)
    minimum, maximum = (VOCAL_REFERENCE_MIN_SECONDS, VOCAL_REFERENCE_MAX_SECONDS) if candidate.get('vocal_reference') else (3, 10)
    checks = {
        'duration_in_reference_range': minimum - 1 / 16000 <= duration <= maximum + 1 / 16000,
        'has_speech': adequate_reference_speech(speech_seconds, speech_ratio),
        'valid_word_timing': valid_timing,
        'has_timed_words': bool(valid_words),
        'text_matches_timed_words': bool(observed) and observed == aligned,
        'transcript_agreement': not disagreement,
        'word_coverage_sufficient': enough_coverage,
        'known_persona': bool(candidate.get('speaker_id')),
        'speaker_support_sufficient': bool((candidate.get('speaker_support') or {}).get('adequate_support', True)),
        'known_language': bool(candidate.get('language_id')),
        'single_language': not candidate.get('language_mixed', False),
        'phrase_boundary': candidate_boundary_complete(candidate),
    }
    descriptions = {
        'phrase_boundary': 'This excerpt cuts through a phrase. Choose a complete utterance or natural pause from the retained passage.',
        'duration_in_reference_range': f'This excerpt is outside the recommended {minimum}–{maximum} second reference range.',
        'has_speech': 'Very little measured speech is present in this excerpt.',
        'valid_word_timing': 'Some recognized word timestamps fall outside this excerpt.',
        'has_timed_words': 'No measured word timestamps were produced for this excerpt.',
        'text_matches_timed_words': 'The recognized text does not fully match its timed words; check for missing or repeated words.',
        'transcript_agreement': 'The passage and excerpt recognition disagree materially; listen for dropped or changed phrases.',
        'word_coverage_sufficient': 'Some detected speech has no nearby recognized words; check for an omitted phrase.',
        'known_persona': 'Speaker identity still needs assignment.',
        'speaker_support_sufficient': 'This provisional speaker group has limited source-wide support. Compare and merge matching voices before creating an automatic profile.',
        'known_language': 'The sample language still needs confirmation.',
        'single_language': 'This excerpt may contain more than one language.',
    }
    return {'version': 2, 'checks': checks, 'speech_seconds': round(speech_seconds, 4),
        'recognition_comparison': ('same_audio' if candidate.get('transcript_source') == 'same passage audio'
                                   else 'parent_aligned' if duration < 3. else 'separate_excerpt'),
        'speech_ratio': speech_ratio, 'timed_speech_coverage': _ratio(covered, speech_seconds),
        'untranscribed_speech_seconds': round(uncovered, 4), 'parent_token_count': len(expected),
        'final_token_count': len(observed), 'parent_token_recall': recall, 'final_token_precision': precision,
        'missing_parent_head_tokens': head_missing, 'missing_parent_tail_tokens': tail_missing,
        'possible_truncated_start': bool(len(expected) >= 4 and head_missing >= 3),
        'possible_truncated_end': bool(len(expected) >= 4 and tail_missing >= 3),
        'flags': [{'code': code, 'reason': descriptions[code]} for code, passed in checks.items() if not passed],
        'speaker_support': candidate.get('speaker_support'),
        'requires_review': not all(checks.values()), 'exact_transcript_verified': False,
        'qualification': 'ASR agreement and VAD coverage are diagnostic evidence, not proof of exact words or voice identity.'}


def adequate_reference_speech(seconds, ratio):
    return seconds >= 1. and ratio >= .35


def extraction_summary(duration, speech, passages, candidates, events, overlaps, unreferenced_fragments=None):
    """Count union-of-time coverage so overlapping decisions cannot inflate totals."""
    spoken = _merge([(row['start'], row['end']) if isinstance(row, dict) else row for row in speech])
    spoken_seconds = _seconds(spoken)
    blocked = _merge([(row['start'], row['end']) for row in events if row['status'] in ('mixed', 'contaminated')]
                     + [(row['start'], row['end']) for row in overlaps])
    excluded_seconds = _seconds(_within(spoken, blocked))
    kept = [(row['start'], row['end']) for row in passages]
    kept_seconds = _seconds(_within(spoken, kept))
    assigned_seconds = _seconds(_within(spoken, [(row['start'], row['end']) for row in passages if row.get('speaker_id')]))
    unknown_seconds = _seconds(_within(spoken, [(row['start'], row['end']) for row in passages if not row.get('speaker_id')]))
    candidate_regions = [(row['start'], row['end']) for row in candidates]
    candidate_seconds = _seconds(_within(spoken, candidate_regions))
    ready = [row for row in candidates if not row.get('analysis_evidence', {}).get('requires_review', True)
             and (row.get('status') == 'suggested_clean' or row.get('analysis_evidence', {}).get('only_voice_effects_review'))]
    ready_seconds = _seconds(_within(spoken, [(row['start'], row['end']) for row in ready]))
    parent_words = [word for passage in passages for word in passage.get('words', [])]
    word_uses, fragment_uses = [], []
    fragments = unreferenced_fragments or []
    for word in parent_words:
        middle = (word['start'] + word['end']) / 2
        word_uses.append(sum(row['start'] <= middle < row['end'] for row in candidates))
        fragment_uses.append(any(row['start'] <= middle < row['end'] for row in fragments))
    groups = defaultdict(list)
    for row in candidates:
        groups[(row.get('speaker_id'), row.get('language_id'))].append(row)
    grouped = [{'speaker_id': persona, 'language_id': language, 'candidate_count': len(rows),
                'technically_ready_count': sum(row in ready for row in rows),
                'recommended_ids': [row['id'] for row in rows if row.get('recommended')],
                'speech_seconds': round(_seconds(_within(spoken, [(row['start'], row['end']) for row in rows])), 4)}
               for (persona, language), rows in groups.items()]
    exclusion_kinds = defaultdict(list)
    for row in events:
        if row['status'] in ('mixed', 'contaminated'):
            exclusion_kinds[row.get('kind', 'background')].append((row['start'], row['end']))
    exclusion_kinds['overlapping_speakers'].extend((row['start'], row['end']) for row in overlaps)
    return {'version': 1, 'source_seconds': round(duration, 4), 'detected_speech_seconds': round(spoken_seconds, 4),
        'retained_passage_speech_seconds': round(kept_seconds, 4), 'candidate_speech_seconds': round(candidate_seconds, 4),
        'technically_ready_speech_seconds': round(ready_seconds, 4), 'excluded_speech_seconds': round(excluded_seconds, 4),
        'unassigned_persona_speech_seconds': round(unknown_seconds, 4),
        'unretained_speech_seconds': round(max(0., spoken_seconds - excluded_seconds - kept_seconds), 4),
        'unassigned_or_unretained_speech_seconds': round(max(0., spoken_seconds - excluded_seconds - assigned_seconds), 4),
        'speech_without_reference_seconds': round(max(0., spoken_seconds - candidate_seconds), 4),
        'retained_speech_ratio': _ratio(kept_seconds, spoken_seconds),
        'reference_speech_ratio': _ratio(candidate_seconds, spoken_seconds),
        'parent_word_count': len(parent_words), 'parent_words_without_reference': sum(count == 0 for count in word_uses),
        'parent_words_in_multiple_references': sum(count > 1 for count in word_uses),
        'unreferenced_fragment_count': len(fragments),
        'unreferenced_fragment_speech_seconds': round(_seconds(_within(spoken, [(row['start'], row['end']) for row in fragments])), 4),
        'parent_words_preserved_as_fragments': sum(count == 0 and kept for count, kept in zip(word_uses, fragment_uses)),
        'parent_words_without_reference_or_fragment': sum(count == 0 and not kept for count, kept in zip(word_uses, fragment_uses)),
        'candidate_count': len(candidates), 'technically_ready_count': len(ready),
        'review_count': len(candidates) - len(ready), 'groups': grouped,
        'exclusions': [{'kind': kind, 'speech_seconds': round(_seconds(_within(spoken, bounds)), 4)}
                       for kind, bounds in exclusion_kinds.items() if bounds],
        'complete_source_preserved': True, 'human_review_required': True,
        'qualification': 'Coverage accounts for detected speech only. ASR can omit or hallucinate words; these measurements do not prove exact transcription, identity or perceptual quality.'}

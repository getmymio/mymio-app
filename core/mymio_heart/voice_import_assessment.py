"""Read-only technical readiness, distinct from a person's listening approval."""
from __future__ import annotations

from pathlib import Path
import hashlib
import math
import re

from .training_data import inspect_wav
from .training_checks import training_language
from .voice_import_delivery import delivery_suggestions, everyday_preference, source_delivery_scenes
from .voice_import_models import VOCAL_REFERENCE_MAX_SECONDS, VOCAL_REFERENCE_MIN_SECONDS
from .voice_import_quality import (adequate_reference_speech, candidate_boundary_complete, cleanup_timing_uncertain,
                                   reference_classification, reference_rank, strong_language_disagreement, unfinished_range_end)

EVIDENCE_CHECKS = ('duration_in_reference_range', 'has_speech', 'valid_word_timing', 'has_timed_words',
    'text_matches_timed_words', 'transcript_agreement', 'word_coverage_sufficient', 'known_persona',
    'known_language', 'single_language', 'speaker_support_sufficient')


def _measured_checks(evidence):
    checks = dict(evidence.get('checks') or {})
    # Apply current rules to older receipts where the underlying observations
    # were recorded. Legacy candidates remain available for listening review.
    seconds, ratio = evidence.get('speech_seconds'), evidence.get('speech_ratio')
    if (checks.get('has_speech') is True and isinstance(seconds, (int, float))
            and isinstance(ratio, (int, float)) and not adequate_reference_speech(seconds, ratio)):
        checks['has_speech'] = False
    parent_count = evidence.get('parent_token_count')
    recall, precision = evidence.get('parent_token_recall'), evidence.get('final_token_precision')
    if (checks.get('transcript_agreement') is True and type(parent_count) is int and 1 <= parent_count <= 3
            and all(isinstance(value, (int, float)) for value in (recall, precision)) and (recall < 1 or precision < 1)):
        checks['transcript_agreement'] = False
    return checks


def _speaker_purity(record, candidate, path=None):
    """Separate a provisional persona label from evidence about this clip.

    Legacy analyses retain their existing listening-review workflow. New
    evidence is bound to the actual reference bytes; reassigning a persona or
    accepting a transcript cannot turn a measured dialogue into one voice.
    """
    evidence = candidate.get('speaker_purity')
    capabilities = record.get('capabilities')
    required = (isinstance(capabilities, dict) and capabilities.get('speaker_purity') is True) or 'speaker_purity' in candidate
    if not required:
        return {'required': False, 'status': 'not_checked', 'current': False, 'passed': None,
                'allowed': True, 'automatic': True}
    evidence = evidence if isinstance(evidence, dict) else {}
    status = evidence.get('status')
    status = status if status in ('single_speaker', 'multiple_speakers', 'uncertain') else 'not_checked'
    digest = evidence.get('verified_file_sha256') or evidence.get('analysis_excerpt_sha256')
    current = False
    if (path is not None and type(evidence.get('version')) is int and evidence['version'] == 1 and isinstance(digest, str)
            and re.fullmatch('[a-f0-9]{64}', digest) and not candidate.get('_speaker_evidence_stale')):
        try:
            measured = hashlib.sha256()
            with path.open('rb') as source:
                for chunk in iter(lambda: source.read(131072), b''):
                    measured.update(chunk)
            current = measured.hexdigest() == digest
        except OSError:
            pass
    single = current and status == 'single_speaker'
    reviewed_uncertain = current and status == 'uncertain' and candidate.get('reviewed') is True
    return {'required': True, 'status': status, 'current': current,
            'scope': 'excerpt_analysis' if evidence.get('analysis_excerpt_sha256') else 'reference_file' if digest else None,
            'passed': True if single else False if current and status == 'multiple_speakers' else None,
            'allowed': status != 'multiple_speakers' and (single or reviewed_uncertain),
            'automatic': single}


def _technical_assessment(store, record):
    root = (store.root / 'voice-import' / 'imports' / str(record['id'])).resolve()
    ready, testable, review, rejected, candidate_checks = [], [], [], [], []
    source_ok = False
    try:
        master = Path(record.get('master_path') or '').resolve()
        source_ok = master.is_relative_to(root) and master.is_file() and inspect_wav(master)['duration'] <= 360.05
    except (ValueError, OSError):
        pass
    people = {row['id'] for row in record.get('personas', [])}
    passages = {row['id']: row.get('words') for row in record.get('passages', []) if row.get('id')}
    from .voice_import_source import unverified_youtube_range
    source_range_uncertain = unverified_youtube_range(record)
    for candidate in record.get('candidates', []):
        identifier = candidate['id']
        reasons = []
        variant = candidate.get('variant', 'original')
        path = Path(candidate.get('enhanced_path') if variant == 'enhanced' else candidate.get('path') or '').resolve()
        metrics = None
        try:
            if not path.is_relative_to(root) or not path.is_file():
                raise ValueError('The candidate audio file is missing from this import.')
            metrics = inspect_wav(path, include_quality=True)
        except (ValueError, OSError):
            reasons.append('The candidate file is missing, silent or cannot be decoded completely.')
        vocal_reference = candidate.get('vocal_reference') is True
        length_ok = bool(metrics and 3 <= metrics['duration'] <= 10.05 and not vocal_reference)
        if not length_ok:
            reasons.append('Listen and approve the longer vocal take before saving.' if vocal_reference
                           else 'Choose a complete 3–10 second reference.')
        transcript = candidate.get('transcript')
        text_ok = isinstance(transcript, str) and bool(transcript.strip())
        if not text_ok:
            reasons.append('An exact spoken transcript is missing.')
        language = candidate.get('language_id')
        try:
            language_ok = bool(training_language(language)) and not candidate.get('language_mixed')
        except ValueError:
            language_ok = False
        if not language_ok:
            reasons.append('Assign a single known language after listening.')
        persona_ok = candidate.get('persona_id') in people
        if not persona_ok:
            reasons.append('Assign a known single persona.')
        classification = reference_classification(candidate)
        purity = _speaker_purity(record, candidate, path if metrics is not None else None)
        prepared_issue = candidate.get('_prepared_reference_issue')
        hard_reject = classification in ('mixed', 'contaminated') or purity['status'] == 'multiple_speakers' or bool(prepared_issue and prepared_issue['hard'])
        if prepared_issue:
            reasons.append(prepared_issue['message'])
        if hard_reject:
            reasons.append('Mixed voices or original contamination cannot be accepted automatically.')
        if purity['status'] == 'multiple_speakers':
            reasons.append('More than one voice was detected in this excerpt. Split at the speaker change or choose a complete single-speaker phrase, then analyse it again.')
        elif purity['required'] and not purity['current']:
            reasons.append('The speaker check is missing or no longer matches this recording. Analyse the current excerpt again before creating a voice.')
        elif purity['status'] == 'uncertain':
            reasons.append('Speaker check uncertain; accepted after listening.' if candidate.get('reviewed') is True
                           else 'The speaker check is uncertain. Listen for changing voices and explicitly accept the excerpt, or choose a clearer single-speaker phrase.')
        if metrics and metrics['quality']['clipped_fraction'] >= .005:
            reasons.append('The reference contains significant clipping.')
        unstable_timing = cleanup_timing_uncertain(candidate)
        if unstable_timing:
            reasons.append('The cleaned copy could not keep the source timing. Use the original or try cleanup on a clearer, shorter excerpt.')
        basic = source_ok and metrics is not None and length_ok and text_ok and language_ok and persona_ok and not hard_reject and purity['allowed'] and not unstable_timing
        if basic:
            testable.append(identifier)
        evidence = candidate.get('analysis_evidence') or {}
        checks = _measured_checks(evidence)
        strict_evidence = all(checks.get(key) is True for key in EVIDENCE_CHECKS) and all(value is True for value in checks.values())
        if not strict_evidence:
            reasons.append('Some speech, transcription or word-boundary checks still need review.')
        if evidence.get('requires_review'):
            reasons.extend(flag.get('reason', 'An acoustic check needs review.') for flag in evidence.get('flags', []))
        if variant == 'enhanced':
            # Enhancement quality estimates cannot replace the requested A/B
            # listening review or repair an uncertain original transcript.
            reasons.append('Listen to the original and enhanced versions before accepting this derivative.')
        allowed_fx = evidence.get('only_voice_effects_review') is True and evidence.get('allow_voice_effects') is True and record.get('options', {}).get('allow_voice_effects') is True
        stale = candidate.get('_automated_evidence_stale') is True
        if stale:
            reasons.append('The sample transcript, language, persona, boundaries or audio version changed. Listen and confirm the edited sample, or analyse it again before automated acceptance.')
        requested = candidate.get('requested_language') or record.get('options', {}).get('language')
        language_conflict = bool(candidate.get('requested_language_conflict') and candidate.get('detected_language')) or strong_language_disagreement(
            requested, candidate.get('detected_language'), candidate.get('language_confidence'))
        if language_conflict:
            reasons.append('The detected language differs from the selected language. Confirm the spoken language and exact words.')
        if source_range_uncertain:
            reasons.append('This older YouTube import could not verify the selected source timestamps. Check the recording or import the range again.')
        boundary_complete = candidate_boundary_complete(candidate, passages.get(candidate.get('passage_id')))
        source = record.get('source') or {}
        source_cut = unfinished_range_end(candidate, record.get('speech_intervals', []), record.get('duration'),
                                          record.get('source_offset'), source.get('audio_end') or source.get('duration'))
        if source_cut:
            reasons.append('The selected range ends during an uncertain final word. Extend the range or choose an earlier complete phrase.')
        if not boundary_complete:
            reasons.append('This excerpt cuts through a phrase. Listen and choose a complete phrase boundary.')
        strict = basic and (classification == 'suggested_clean' or (classification == 'needs_review' and allowed_fx)) and strict_evidence and (not evidence.get('requires_review') or allowed_fx) and not stale
        strict = strict and boundary_complete and not source_cut and not language_conflict and not source_range_uncertain and variant == 'original' and metrics['quality']['clipped_fraction'] < .005 and not metrics['quality']['warnings'] and purity['automatic'] and not prepared_issue
        if strict:
            ready.append(identifier)
        elif hard_reject or metrics is None:
            rejected.append(identifier)
        else:
            review.append(identifier)
        candidate_checks.append({'id': identifier, 'ready_to_test': bool(basic), 'ready': bool(strict),
                                 'phrase_complete': boundary_complete, 'requested_language_conflict': language_conflict,
                                 'unverified_source_range': source_range_uncertain,
                                 'uncertain_word_at_range_end': source_cut,
                                 'reasons': list(dict.fromkeys(reasons)),
                                 'file_decoded': metrics is not None, 'duration': metrics['duration'] if metrics else None,
                                 'quality': metrics['quality'] if metrics else None,
                                 'speaker_purity_required': purity['required'], 'speaker_purity_status': purity['status'],
                                 'speaker_purity_current': purity['current'], 'speaker_purity_passed': purity['passed'],
                                 'speaker_purity_scope': purity.get('scope'),
                                 'speaker_purity_allowed': purity['allowed'],
                                 'human_reviewed': bool(candidate.get('reviewed')), 'exact_transcript_verified': bool(candidate.get('reviewed'))})
    suggestions = delivery_suggestions(record, candidate_checks)
    groups = {}
    for candidate, row in zip(record.get('candidates', []), candidate_checks):
        identifier = candidate['id']
        suggestion = suggestions[identifier]
        row.update(delivery_suggestion=suggestion, technically_ready=row['ready'])
        rank = everyday_preference(candidate, suggestion)
        if suggestion['status'] == 'excluded':
            row.update(ready=False, ready_to_test=False)
            if identifier in testable:
                testable.remove(identifier)
            if identifier in review:
                review.remove(identifier)
            if identifier not in rejected:
                rejected.append(identifier)
        if rank is None and identifier in ready:
            row['ready'] = False
            ready.remove(identifier)
            if identifier not in rejected:
                review.append(identifier)
        if not row['ready']:
            continue
        key = (candidate['persona_id'], candidate['language_id'])
        old = groups.get(key)
        if old is None or rank > old[0]:
            groups[key] = rank, candidate['id']
    selected = [row[1] for row in groups.values()]
    technical = source_ok and bool(record.get('_analysis_complete') or record.get('status') == 'complete')
    if record.get('status') in ('failed', 'cancelled'):
        status, summary = 'failed', 'Processing did not finish. The source, completed files and stage log remain available.'
    elif selected:
        status, summary = 'ready_for_review', f'{len(selected)} recommended reference(s) passed automated checks. Listening review is still available; no human approval was inferred.'
    elif testable or review:
        status, summary = 'needs_review', 'Samples were extracted, but they need transcript, language, speaker or quality review before automatic voice creation.'
    else:
        status, summary = 'no_usable_samples', 'No usable single-person cloning references were found. Export the source and analysis log, choose another range, or upload a clearer recording.'
    return {'version': 1, 'technical_complete': bool(technical), 'status': status,
            'ready_ids': ready, 'selected_ready_ids': selected, 'ready_to_test_ids': testable,
            'review_ids': review, 'rejected_ids': rejected, 'summary': summary,
            'reasons': [] if source_ok else ['The selected source audio did not pass a complete decode check.'],
            'checks': [{'id': 'source_decoded', 'passed': bool(source_ok), 'message': 'Source audio is present, bounded and decodable.' if source_ok else 'The source audio needs attention.'},
                       {'id': 'analysis_completed', 'passed': bool(technical), 'message': 'Acoustic extraction finished.' if technical else 'Acoustic extraction did not finish.'}],
            'candidates': candidate_checks, 'human_reviewed': False, 'exact_transcript_verified': False}


_ACTIONS = {
    'edit_transcript': ('Check the words', 'Play the excerpt and correct the transcript to match every spoken word.'),
    'confirm_language': ('Confirm language', 'Listen to the excerpt and choose the language actually spoken.'),
    'assign_speaker': ('Choose a speaker', 'Listen to this excerpt and assign it to the matching persona.'),
    'trim_reference': ('Adjust the excerpt', 'Use the parent recording to select a complete 3–10 second phrase.'),
    'compare_audio': ('Listen and compare', 'Listen to the excerpt and its original before accepting it.'),
    'review_group': ('Check speaker group', 'Compare this persona’s recordings and merge or split groups only when their voices match.'),
    'use_other_source': ('Choose another excerpt', 'Choose a longer, clearer single-person passage or another recording.'),
    'confirm_review': ('Accept reviewed excerpt', 'Check the edited excerpt, then explicitly mark it reviewed to save it manually.'),
    'choose_everyday': ('Choose an Everyday take', 'Choose a recording of your ordinary speaking voice as the Everyday take. You can keep this delivery as an additional sample.'),
}
_CHECKS = {
    'duration_in_reference_range': ('reference_duration', 'Choose a complete 3–10 second reference.', 'trim_reference'),
    'has_speech': ('speech_missing', 'Too little speech was detected here.', 'use_other_source'),
    'valid_word_timing': ('word_timing', 'Some word timestamps do not fit inside this excerpt.', 'edit_transcript'),
    'has_timed_words': ('timed_words_missing', 'Recognized words could not be placed in this excerpt.', 'edit_transcript'),
    'text_matches_timed_words': ('transcript_word_mismatch', 'The transcript does not match its recognized words.', 'edit_transcript'),
    'transcript_agreement': ('transcript_disagreement', 'Recognition of this excerpt differs from its parent recording; words may be missing or changed.', 'edit_transcript'),
    'independent_transcript_agreement': ('independent_transcript_disagreement', 'Two local recognizers heard different words in this excerpt.', 'edit_transcript'),
    'word_coverage_sufficient': ('speech_without_words', 'Some detected speech has no nearby recognized words.', 'edit_transcript'),
    'known_persona': ('speaker_unassigned', 'Assign this excerpt to a single persona after listening.', 'assign_speaker'),
    'known_language': ('language_unknown', 'Confirm the language actually spoken in this excerpt.', 'confirm_language'),
    'single_language': ('language_mixed', 'This excerpt may contain more than one language.', 'trim_reference'),
    'speaker_support_sufficient': ('speaker_support', 'There is too little supporting speech to group this voice automatically.', 'review_group'),
    'phrase_boundary': ('phrase_boundary', 'This excerpt cuts through a phrase. Choose a complete sentence or natural pause.', 'trim_reference'),
    'repeat_transcript_consistent': ('repeat_transcript_conflict', 'Repeated copies of this recording have different recognised words. Listen and correct the transcript.', 'edit_transcript'),
    'range_end_complete': ('word_at_range_end', 'The selected range ends during an uncertain final word. Extend the range or choose an earlier complete phrase.', 'trim_reference'),
}


def _finite(value, default=0):
    return float(value) if type(value) in (int, float) and math.isfinite(value) else default


def _saved(store, record):
    receipt = list(dict.fromkeys((record.get('publication') or {}).get('profile_ids', [])))
    data = getattr(store, 'data', None)
    if not isinstance(data, dict):
        return receipt, {}, set()
    refs = {row['id']: row for row in data.get('references', [])
            if (row.get('provenance') or {}).get('import_id') == record['id']}
    people = {row['id']: row.get('persona_id') for row in record.get('candidates', [])}
    saved, per_persona, candidates = [], {}, set()
    for profile in data.get('profiles', []):
        used = {profile.get('reference_id'), *(item.get('reference_id') for item in profile.get('samples', []))}
        imported = used & refs.keys()
        if profile['id'] not in receipt and not imported:
            continue
        saved.append(profile['id'])
        for reference in imported:
            candidate = refs[reference].get('provenance', {}).get('candidate_id')
            candidates.add(candidate)
            persona = refs[reference].get('provenance', {}).get('persona_id') or people.get(candidate)
            if persona:
                per_persona.setdefault(persona, set()).add(profile['id'])
    return saved, per_persona, candidates


def _priority(row):
    blocks = [issue for issue in row['issues'] if issue['blocking_for_auto']]
    return (not row.get('everyday_anchor', False), not row['ready_to_test'], len({issue['action'] for issue in blocks}), len(blocks),
            not (row.get('delivery_suggestion', {}).get('kind') == 'everyday' and row['ready']),
            not row['human_reviewed'], -row['rank'], -row['speaker_support_seconds'], row['id'])


def _next(row):
    if row['ready'] or row.get('manual_ready'):
        return {'code': 'create_voice', 'message': 'Save this reviewed reference as a voice.' if row.get('manual_ready') else 'Save this reference as a voice, or test it privately first.',
                'candidate_id': row['id'], 'persona_id': row['persona_id'],
                'acceptance': 'manual' if row.get('manual_ready') else 'automated'}
    block = next((issue for issue in row['issues'] if issue['blocking_for_auto']), None)
    action = block['action'] if block else 'compare_audio'
    return {'code': action, 'message': _ACTIONS[action][1], 'candidate_id': row['id'], 'persona_id': row['persona_id']}


def assess_import(store, record):
    """Explain the existing acceptance result without changing that policy."""
    result = _technical_assessment(store, record)
    scenes = record.get('delivery_scenes')
    result['delivery_scenes'] = list(scenes) if isinstance(scenes, list) else source_delivery_scenes(
        record.get('events', []), record.get('overlaps', []), _finite(record.get('source_offset')))
    source_ok = result['checks'][0]['passed']
    originals = {row['id']: row for row in record.get('candidates', [])}
    saved_ids, saved_people, saved_candidates = _saved(store, record)
    people = {row['id']: row for row in record.get('personas', [])}
    for row in result['candidates']:
        candidate, issues = originals[row['id']], []
        evidence = candidate.get('analysis_evidence') or {}
        checks = _measured_checks(evidence)
        support = candidate.get('speaker_support') or evidence.get('speaker_support') or {}
        allowed_fx = evidence.get('only_voice_effects_review') is True and evidence.get('allow_voice_effects') is True and record.get('options', {}).get('allow_voice_effects') is True
        def add(code, message, action, detail=None, *, blocking=True):
            old = next((issue for issue in issues if issue['code'] == code), None)
            if old:
                old['evidence'].update(detail or {})
                return
            issues.append({'code': code, 'message': message, 'action': action, 'action_label': _ACTIONS[action][0],
                           'blocking_for_auto': bool(blocking), 'evidence': detail or {}})
        if not source_ok:
            add('source_unavailable', 'The original source could not be decoded completely.', 'use_other_source')
        if row['unverified_source_range']:
            add('source_range_unverified', 'The selected timestamps in this older YouTube import could not be verified. Check the recording or import the range again.', 'compare_audio')
        if row['uncertain_word_at_range_end']:
            add(*_CHECKS['range_end_complete'], {'final_word_probability': candidate['words'][-1].get('probability')})
        if row['requested_language_conflict']:
            add('requested_language_conflict', 'The selected and detected languages differ. Listen and confirm the language and spoken words.', 'confirm_language',
                {'selected': candidate.get('requested_language') or record.get('options', {}).get('language'), 'detected': candidate.get('detected_language'), 'confidence': candidate.get('language_confidence')})
        if not row['file_decoded']:
            add('audio_unavailable', 'This excerpt is missing, silent or could not be decoded completely.', 'use_other_source')
        prepared_issue = candidate.get('_prepared_reference_issue')
        if prepared_issue:
            add('prepared_audio_review', prepared_issue['message'], 'trim_reference' if prepared_issue['hard'] else 'compare_audio')
        duration = row.get('duration')
        vocal_reference = candidate.get('vocal_reference') is True
        if vocal_reference and not candidate.get('reviewed'):
            add('vocal_reference_review', 'Listen to the full vocal take and confirm that it contains one speaker.', 'compare_audio')
        if vocal_reference and duration is not None and not VOCAL_REFERENCE_MIN_SECONDS <= duration <= VOCAL_REFERENCE_MAX_SECONDS:
            add('reference_duration', f'Choose {VOCAL_REFERENCE_MIN_SECONDS}–{VOCAL_REFERENCE_MAX_SECONDS} seconds for a vocal take.', 'trim_reference', {'duration_seconds': duration})
        if not vocal_reference and duration is not None and not 3 <= duration <= 10.05:
            add(*_CHECKS['duration_in_reference_range'], {'duration_seconds': duration})
        if not str(candidate.get('transcript') or '').strip():
            add('transcript_missing', 'The spoken transcript is missing.', 'edit_transcript')
        try:
            known_language = bool(training_language(candidate.get('language_id'))) and not candidate.get('language_mixed')
        except ValueError:
            known_language = False
        if not known_language:
            mixed = candidate.get('language_mixed') or candidate.get('language_id') == 'mixed'
            add(*_CHECKS['single_language' if mixed else 'known_language'])
        if candidate.get('persona_id') not in people:
            add(*_CHECKS['known_persona'])
        purity_status = row['speaker_purity_status']
        if purity_status == 'multiple_speakers':
            add('multiple_speakers', 'More than one voice was detected in this excerpt. Split at the speaker change or choose a complete single-speaker phrase, then analyse it again.',
                'trim_reference', {'status': purity_status, 'current': row['speaker_purity_current']})
        elif row['speaker_purity_required'] and not row['speaker_purity_current']:
            add('speaker_check_stale', 'The speaker check is missing or no longer matches this recording. Analyse the current excerpt again before creating a voice.',
                'compare_audio', {'status': purity_status, 'current': False})
        elif purity_status == 'uncertain':
            accepted = candidate.get('reviewed') is True
            add('speaker_check_uncertain', 'Speaker check uncertain; accepted after listening.' if accepted
                else 'The speaker check is uncertain. Listen for changing voices and explicitly accept the excerpt, or choose a clearer single-speaker phrase.',
                'compare_audio', {'status': purity_status, 'human_reviewed': accepted}, blocking=True)
        classification = reference_classification(candidate)
        if candidate.get('source_cleanup'):
            add('source_cleanup_review', 'Compare the original and cleaned audio and check the exact spoken words.', 'compare_audio')
        if classification in ('mixed', 'contaminated'):
            add('mixed_voices' if classification == 'mixed' else 'contaminated_audio',
                'Simultaneous voices cannot become one reference.' if classification == 'mixed'
                else 'Background contamination prevents automatic acceptance.', 'use_other_source')
        quality = row.get('quality') or {}
        measured = {key: quality.get(key) for key in ('rms_dbfs', 'peak_dbfs', 'clipped_fraction')}
        if _finite(quality.get('clipped_fraction')) >= .005:
            add('audio_clipping', 'Many clipped samples may make this excerpt sound distorted.', 'compare_audio', measured)
        for warning in quality.get('warnings', []):
            if 'quiet' in warning.lower():
                add('audio_quiet', 'This excerpt is very quiet; check that the voice can be heard clearly.', 'compare_audio', measured)
            elif 'dc offset' in warning.lower():
                add('audio_dc_offset', 'A large signal offset may reduce this recording’s quality.', 'compare_audio', measured)
            elif 'full-scale' not in warning.lower():
                add('audio_quality', 'A recording-quality check needs listening review.', 'compare_audio', measured)
        missing = [key for key in EVIDENCE_CHECKS if key not in checks]
        if missing:
            add('analysis_evidence_missing', 'This saved analysis does not contain every check needed for automatic acceptance.',
                'compare_audio', {'missing_checks': missing})
        for key, passed in checks.items():
            if passed is True:
                continue
            detail = {'check': key, 'passed': False}
            for name in ('speech_seconds', 'timed_speech_coverage', 'untranscribed_speech_seconds', 'parent_token_recall',
                         'final_token_precision', 'missing_parent_head_tokens', 'missing_parent_tail_tokens'):
                if _finite(evidence.get(name), None) is not None:
                    detail[name] = evidence[name]
            if key == 'speaker_support_sufficient':
                detail.update({name: support.get(name) for name in ('support_seconds', 'nonoverlapping_phrase_count', 'window_count', 'adequate_support')})
            add(*_CHECKS.get(key, ('analysis_check', 'An additional analysis check needs review.', 'compare_audio')), detail)
        # Recognition certainty and event warnings are separate from word
        # timing checks. Previously these classification blockers disappeared.
        if classification != 'suggested_clean':
            probabilities = [_finite(word.get('probability'), None) for word in candidate.get('words', [])]
            probabilities = [value for value in probabilities if value is not None]
            for reason in candidate.get('reasons', []):
                lower = str(reason).lower()
                if 'recognized words are uncertain' in lower:
                    add('transcript_uncertain', 'Some recognized words are uncertain even though their timing may be valid.', 'edit_transcript',
                        {'mean_word_probability': sum(probabilities)/len(probabilities) if probabilities else None,
                         'measured_word_count': len(probabilities)})
                elif 'repeated transcription' in lower:
                    add('transcript_repetition', 'Repeated words may be a recognition error.', 'edit_transcript')
                elif 'speaker assignment is uncertain' in lower:
                    add('speaker_uncertain', 'This speaker assignment needs comparison with the other recordings.', 'review_group')
                elif 'language recognition conflicts' in lower:
                    add('language_conflict', 'This excerpt’s detected language differs from its surrounding passage.', 'confirm_language')
                elif 'overlapping voices could not be checked' in lower:
                    add('overlap_not_checked', 'The analyser could not check whether voices overlap here.', 'compare_audio')
                elif 'music or instruments' in lower:
                    add('background_music', 'There may be music or instruments underneath the voice.', 'compare_audio')
                elif 'background sound or noise' in lower:
                    add('background_noise', 'There may be background noise or sound effects underneath the voice.', 'compare_audio')
                elif 'crowd' in lower:
                    add('background_crowd', 'Crowd sounds may be present alongside the voice.', 'compare_audio')
                elif 'performed or processed vocal' in lower:
                    add('voice_effects', 'This recording may use performed or processed vocal delivery.', 'compare_audio', blocking=not allowed_fx)
                elif 'quiet' in lower:
                    add('audio_quiet', 'This excerpt is very quiet; check that the voice can be heard clearly.', 'compare_audio')
                elif 'dc offset' in lower:
                    add('audio_dc_offset', 'This recording has a large signal offset.', 'compare_audio')
                elif 'clipp' in lower:
                    add('audio_clipping', 'The recording may contain clipping or distortion.', 'compare_audio')
            event_descriptions = {'music': ('background_music', 'There may be music or instruments underneath the voice.'),
                'effects': ('background_noise', 'There may be background noise or sound effects underneath the voice.'),
                'crowd': ('background_crowd', 'Crowd sounds may be present alongside the voice.'),
                'voice_effects': ('voice_effects', 'This recording may use performed or processed vocal delivery.')}
            for event in candidate.get('event_evidence', []):
                if event.get('kind') in event_descriptions:
                    code, message = event_descriptions[event['kind']]
                    add(code, message, 'compare_audio', {key: event.get(key) for key in ('kind', 'status', 'score', 'start', 'end')},
                        blocking=not (event['kind'] == 'voice_effects' and allowed_fx))
        if candidate.get('variant') == 'enhanced':
            if cleanup_timing_uncertain(candidate):
                add('cleanup_timing_uncertain', 'The cleaned copy could not keep the source timing. Use the original or try cleanup on a clearer, shorter excerpt.', 'compare_audio')
            else:
                add('enhanced_comparison', 'An enhanced copy needs A/B listening against the original.', 'compare_audio')
        if candidate.get('_automated_evidence_stale') is True:
            add('edited_sample', 'The words, language, speaker, boundaries or audio version changed after analysis; earlier checks describe the original.',
                'confirm_review', {'human_reviewed': bool(candidate.get('reviewed'))})
        if not row['phrase_complete']:
            add('phrase_boundary', 'This excerpt cuts through a phrase. Choose a complete sentence or natural pause.',
                'trim_reference', {'boundary_complete': False})
        if row['delivery_suggestion']['status'] == 'excluded' and not any(issue['code'] in ('mixed_voices', 'multiple_speakers') for issue in issues):
            add('group_delivery', 'Group vocals or overlapping voices cannot serve as one speaker’s cloning reference.', 'use_other_source')
        elif row['technically_ready'] and not row['ready']:
            add('everyday_anchor', _ACTIONS['choose_everyday'][1], 'choose_everyday')
        if not row['ready'] and not any(issue['blocking_for_auto'] for issue in issues):
            add('listening_review', 'This excerpt was flagged for listening review before automatic acceptance.', 'compare_audio')
        first = _finite(candidate.get('parent_start'), _finite(candidate.get('start')))
        last = _finite(candidate.get('parent_end'), _finite(candidate.get('end'), first))
        can_extend = last-first >= 3 and source_ok
        too_short = duration is not None and duration < 3
        bucket = 'ready' if row['ready'] else 'unused' if candidate['id'] in result['rejected_ids'] or too_short else 'needs_review'
        if too_short:
            item = next((issue for issue in issues if issue['code'] == 'reference_duration'), None)
            if item:
                action = 'trim_reference' if can_extend else 'use_other_source'
                item.update(message='This brief excerpt is kept as unused speech. You can optionally extend it using its parent recording.' if can_extend
                            else 'This brief excerpt cannot extend to a complete 3-second phrase inside its analysed parent. It remains in the original recording.',
                            action=action, action_label=_ACTIONS[action][0],
                            evidence={**item['evidence'], 'parent_duration_seconds': last-first, 'can_extend': bool(can_extend)})
        row.update(persona_id=candidate.get('persona_id'), language_id=candidate.get('language_id'),
            saved=row['id'] in saved_candidates, issues=issues, automatic_reviewability=bucket,
            can_extend_to_reference=bool(can_extend), blocking_issue_count=sum(issue['blocking_for_auto'] for issue in issues),
            rank=reference_rank(candidate),
            speaker_support_seconds=_finite(support.get('support_seconds')),
            reasons=list(dict.fromkeys(issue['message'] for issue in issues if issue['blocking_for_auto'])))
        row['manual_ready'] = bool(candidate.get('reviewed') and row['file_decoded'] and duration is not None and .3 <= duration <= 30
            and candidate.get('persona_id') and known_language and 1 <= len(str(candidate.get('transcript') or '').strip()) <= 5000
            and classification not in ('mixed', 'contaminated') and not cleanup_timing_uncertain(candidate) and row['speaker_purity_allowed']
            and row['delivery_suggestion']['status'] != 'excluded'
            and (not vocal_reference or (VOCAL_REFERENCE_MIN_SECONDS <= duration <= VOCAL_REFERENCE_MAX_SECONDS
                                         and row['speaker_purity_passed'] is True)))
        row['ready_to_save_manually'] = row['manual_ready']
        if row['manual_ready']:
            row['automatic_reviewability'] = 'ready'
        row['next_action'] = _next(row)
    rows = result['candidates']
    # A reviewed alternate can accompany a primary in the same language.
    # When alone it must lead to choosing an Everyday take, not "Create".
    for row in rows:
        row['everyday_anchor'] = row['ready'] or (row['manual_ready'] and everyday_preference(
            originals[row['id']], row['delivery_suggestion'], allow_reviewed=True) is not None)
    anchors = {(row['persona_id'], row['language_id']) for row in rows if row['everyday_anchor']}
    for row in rows:
        if row['manual_ready'] and not saved_people.get(row['persona_id']) and (row['persona_id'], row['language_id']) not in anchors:
            row.update(manual_ready=False, ready_to_save_manually=False, automatic_reviewability='needs_review')
            row['next_action'] = {'code': 'choose_everyday', 'message': _ACTIONS['choose_everyday'][1],
                                  'candidate_id': row['id'], 'persona_id': row['persona_id']}
    manual_ready_ids = [row['id'] for row in rows if row['manual_ready']]
    saveable = [row for row in rows if not row['saved'] and (row['ready'] or row['manual_ready'])]
    actionable = [row for row in rows if not row['saved'] and row['automatic_reviewability'] == 'needs_review']
    unused = [row['id'] for row in rows if row['automatic_reviewability'] == 'unused']
    recommendations = sorted(saveable, key=_priority) or sorted(actionable, key=_priority)
    best = recommendations[0] if recommendations else None
    counts = {'saved': len(saved_ids), 'ready': len(saveable), 'automatic_ready': len(result['ready_ids']),
              'manual_ready': len(manual_ready_ids), 'listening_checked': sum(row['human_reviewed'] for row in rows), 'needs_review': len(actionable),
              'unused': len(unused)+len(record.get('unreferenced_fragments', [])), 'testable': len(result['ready_to_test_ids']),
              'candidates': len(rows), 'personas': len(people), 'unused_candidates': len(unused),
              'short_fragments': len(record.get('unreferenced_fragments', []))}
    state = record.get('status')
    if state in ('failed', 'cancelled'):
        outcome, next_action = 'failed', {'code': 'retry_import', 'message': 'Open the failed stage in the log, then retry this saved import.'}
    elif state in ('queued', 'running', 'cancelling'):
        outcome, next_action = 'processing', {'code': 'wait', 'message': 'Wait for the current processing stage to finish.'}
    elif saved_ids:
        outcome = 'saved'
        next_action = best['next_action'] if best else {'code': 'open_saved_voices',
            'message': 'Open your saved voices to test them.', 'profile_ids': saved_ids}
        result['summary'] = f'{len(saved_ids)} voice(s) saved. {len(saveable)} remaining sample(s) ready to save and {len(actionable)} to review.'
    elif saveable:
        outcome, next_action = 'ready', best['next_action']
        if not result['selected_ready_ids']:
            result['summary'] = f'{len(manual_ready_ids)} explicitly reviewed sample(s) can be saved manually. No automatic approval was inferred.'
    elif actionable:
        outcome, next_action = 'needs_review', best['next_action']
        result['summary'] = f'{len(actionable)} sample(s) can be reviewed. Start with the recommended excerpt; {counts["unused"]} unused excerpt(s) remain in the source.'
    else:
        outcome, next_action = 'no_usable_samples', {'code': 'use_other_source', 'message': _ACTIONS['use_other_source'][1]}
        result['summary'] = 'No recommended single-person reference was found. Short or unusable excerpts remain in the source and export.'
    per_persona = []
    for persona in dict.fromkeys([*people, *(row['persona_id'] for row in rows if row['persona_id'])]):
        members = [row for row in rows if row['persona_id'] == persona]
        choices = sorted([row for row in members if row['ready'] or row['manual_ready']], key=_priority) or sorted([row for row in members if row['automatic_reviewability'] == 'needs_review'], key=_priority)
        per_persona.append({'persona_id': persona, 'name': people.get(persona, {}).get('name', persona),
            'saved': len(saved_people.get(persona, set())), 'candidates': len(members),
            'ready': sum(row['ready'] or row['manual_ready'] for row in members),
            'automatic_ready': sum(row['ready'] for row in members), 'manual_ready': sum(row['manual_ready'] for row in members),
            'testable': sum(row['ready_to_test'] for row in members),
            'needs_review': sum(row['automatic_reviewability'] == 'needs_review' for row in members),
            'unused': sum(row['automatic_reviewability'] == 'unused' for row in members),
            'language_ids': sorted({row['language_id'] for row in members if row['language_id']}),
            'recommended_candidate_id': choices[0]['id'] if choices else None,
            'next_action': choices[0]['next_action'] if choices else {'code': 'use_other_source', 'message': _ACTIONS['use_other_source'][1]}})
    extraction = record.get('extraction_summary') or {}
    source_summary = {key: extraction.get(key) for key in ('detected_speech_seconds', 'retained_passage_speech_seconds',
        'candidate_speech_seconds', 'excluded_speech_seconds', 'unassigned_persona_speech_seconds',
        'unretained_speech_seconds', 'unreferenced_fragment_speech_seconds', 'parent_words_without_reference_or_fragment')}
    source_summary.update(source_seconds=record.get('duration'), original_preserved=bool(source_ok), **counts)
    result.update(version=2, outcome=outcome, counts=counts, next_action=next_action,
        recommended_candidate_id=best['id'] if best else None, saved_profile_ids=saved_ids,
        actionable_review_ids=[row['id'] for row in actionable], unused_ids=unused,
        manual_ready_ids=manual_ready_ids, ready_to_save_ids=[row['id'] for row in saveable],
        per_persona=per_persona, source_summary=source_summary,
        qualification='Recommendations describe recording and analysis checks. They do not prove exact words, speaker identity or cloned-speech quality.')
    from .voice_import_completion import add_completion
    return add_completion(store, record, result)

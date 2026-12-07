"""Transparent technical check scores and explicit human-review states.

Scores summarize passed required checks, not identity, naturalness or a
probability that a clone will sound good. They never authorize publication.
"""
from __future__ import annotations

from copy import deepcopy
import hashlib
import json
from pathlib import Path

from fastapi import HTTPException
from .request_receipts import fingerprint
from .storage import safe_id
from .training_checks import training_language
from .training_data import inspect_wav
from .voice_import_models import VOCAL_REFERENCE_MAX_SECONDS, VOCAL_REFERENCE_MIN_SECONDS
from .voice_import_quality import candidate_boundary_complete


LABELS = {
    'processing': 'Processing voice',
    'failed': 'Voice processing did not finish',
    'needs_attention': 'Voice needs attention',
    'no_usable_voice': 'No usable voice found',
    'completed_pending_review': 'Voice completed — pending review',
    'ready_to_use': 'Reference checked',
}
QUALIFICATION = ('Technical readiness is the percentage of required checks that passed. '
    'Unknown checks remain visible and do not count as passes. This is not a voice identity, '
    'naturalness, emotion or cloned-speech quality score. A score never grants listening approval.')


def _state(value):
    return 'passed' if value is True else 'failed' if value is False else 'unknown'


def _score(record, candidate, row, assessment):
    evidence = candidate.get('analysis_evidence') or {}
    measured = evidence.get('checks') or {}
    stale = candidate.get('_automated_evidence_stale') is True
    source_ok = assessment['checks'][0]['passed']
    quality = row.get('quality')
    issues = {issue['code'] for issue in row['issues']}

    def observed(key):
        return None if stale else measured.get(key) if type(measured.get(key)) is bool else None

    def consistent(key, actual):
        return False if not actual else observed(key)

    background_issues = {'contaminated_audio', 'background_music', 'background_noise', 'background_crowd', 'overlap_not_checked'}
    background = False if issues & background_issues else True if row['ready'] else None
    duration_bounds = (VOCAL_REFERENCE_MIN_SECONDS, VOCAL_REFERENCE_MAX_SECONDS) if candidate.get('vocal_reference') else (3, 10.05)
    duration_label = ('Complete vocal take is 12–25 seconds' if candidate.get('vocal_reference')
                      else 'Complete reference is 3–10 seconds')
    groups = [
        ('audio', 'Recording', [
            ('source_decoded', 'Original source decodes completely', source_ok),
            ('sample_decoded', 'Reference audio decodes completely', row['file_decoded']),
            ('reference_duration', duration_label, None if row.get('duration') is None else duration_bounds[0] <= row['duration'] <= duration_bounds[1]),
            ('signal_quality', 'Signal has no clipping or level warnings', None if quality is None else not quality.get('warnings') and quality.get('clipped_fraction', 1) < .005),
        ]),
        ('words', 'Transcript and boundaries', [
            ('transcript_present', 'Spoken transcript is present', bool(str(candidate.get('transcript') or '').strip())),
            ('has_timed_words', 'Recognized words have timestamps', observed('has_timed_words')),
            ('valid_word_timing', 'Word timestamps fit the excerpt', observed('valid_word_timing')),
            ('text_matches_timed_words', 'Transcript matches timed words', observed('text_matches_timed_words')),
            ('transcript_agreement', 'Excerpt and parent recognition agree', None if (candidate.get('analysis_evidence') or {}).get('recognition_comparison') in ('same_audio', 'parent_aligned') else observed('transcript_agreement')),
            ('word_coverage_sufficient', 'Detected speech is covered by words', observed('word_coverage_sufficient')),
            ('phrase_boundary', 'Reference has complete phrase boundaries', row.get('phrase_complete', candidate_boundary_complete(candidate)) and not row.get('uncertain_word_at_range_end')),
        ]),
        ('speaker', 'Single-speaker evidence', [
            ('has_speech', 'Speech was detected', observed('has_speech')),
            ('known_persona', 'Provisional speaker group is assigned', consistent('known_persona', candidate.get('persona_id') in {person['id'] for person in record.get('personas', [])})),
            ('speaker_support_sufficient', 'Enough supporting speech for this group', observed('speaker_support_sufficient')),
            ('unmixed_recording', 'No simultaneous mixed speakers', not candidate.get('mixed') and candidate.get('classification') != 'mixed'),
        ]),
        ('language', 'Language evidence', [
            ('known_language', 'Assigned language passed recognition checks', consistent('known_language', bool(row.get('language_id')) and not issues.intersection({'language_unknown','requested_language_conflict'}))),
            ('single_language', 'One language is used in this reference', consistent('single_language', not candidate.get('language_mixed') and candidate.get('language_id') not in (None, '', 'auto', 'mixed'))),
        ]),
        ('analysis', 'Current analysis', [
            ('analysis_completed', 'Extraction finished successfully', assessment['technical_complete'] and record.get('status') == 'complete'),
            ('evidence_current', 'Analysis still describes this excerpt', False if stale else True if measured else None),
            ('background_screening', 'Background checks passed', background),
        ]),
    ]
    if 'repeat_transcript_conflict' in issues:
        groups[1][2].append(('repeat_transcript_consistent', 'Repeated copies have matching words', False))
    if 'source_range_unverified' in issues:
        groups[0][2].append(('selected_source_clock', 'Selected source timestamps verified', False))
    if row.get('speaker_purity_required'):
        speaker_checks = next(checks for identifier, _label, checks in groups if identifier == 'speaker')
        speaker_checks.append(('single_speaker_reference', 'Acoustic check supports one voice throughout this exact recording',
                               row.get('speaker_purity_passed')))
    if 'prepared_audio_review' in issues:
        groups[2][2].append(('prepared_audio_review', 'Prepared clone reference passed its final check', False))
    components = []
    for identifier, label, checks in groups:
        checks = [{'id': key, 'label': text, 'status': _state(value)} for key, text, value in checks]
        components.append({'id': identifier, 'label': label, 'checks': checks, 'total_checks': len(checks),
            **{name+'_checks': sum(check['status'] == name for check in checks) for name in ('passed', 'failed', 'unknown')}})
    counts = {name: sum(component[name] for component in components)
              for name in ('passed_checks', 'failed_checks', 'unknown_checks', 'total_checks')}
    reason = None
    if record.get('status') != 'complete' or not assessment['technical_complete']:
        reason = 'Extraction must finish and its original source must remain available before this reference can be scored.'
    elif not row['file_decoded']:
        reason = 'Reference audio is missing, silent or undecodable; no current score is available.'
    return {'version': 1, 'kind': 'technical_readiness', 'value': None if reason else round(100*counts['passed_checks']/counts['total_checks']),
        'max': 100, **counts, 'components': components, 'not_scored_reason': reason, 'qualification': QUALIFICATION,
        'basis_candidate_id': row['id'], 'basis_language_id': row.get('language_id')}


def _completion(record, assessment, rows, next_action):
    source_ok = assessment['checks'][0]['passed']
    active = record.get('status') in ('queued', 'running', 'cancelling')
    valid = [row for row in rows if source_ok and row['file_decoded']]
    reviewed = [row for row in valid if row.get('manual_ready')]
    automatic = [row for row in valid if row['ready']]
    if active:
        status, message = 'processing', 'Wait for the current extraction stage to finish.'
    elif record.get('status') in ('failed', 'cancelled'):
        status, message = 'failed', 'Processing did not finish. Open its saved log and retry; existing files are kept.'
    elif not assessment['technical_complete']:
        status, message = 'needs_attention', 'The source or completed extraction checks are unavailable. Check the retained files before using this voice.'
    elif reviewed:
        status, message = 'ready_to_use', 'A current, decodable reference has been explicitly checked by you. Test cloned speech before using it live.'
    elif automatic:
        status, message = 'completed_pending_review', 'Extraction passed the technical checks. Listen to the recording and a cloned preview; no human approval was inferred.'
    elif any(row.get('ready_to_test') or row.get('automatic_reviewability') == 'needs_review' for row in rows):
        status, message = 'needs_attention', 'Speech was extracted, but the listed checks need attention before this voice is complete.'
    else:
        status, message = 'no_usable_voice', 'No usable single-person reference was found for this voice. Choose another passage or recording.'
    return {'status': status, 'label': LABELS[status], 'technical_complete': status in ('completed_pending_review', 'ready_to_use'),
        'human_reviewed': status == 'ready_to_use', 'summary': message, 'next_action': deepcopy(next_action)}


def _choose(rows):
    return min(rows, key=lambda row: (not row.get('everyday_anchor'), not row.get('manual_ready'), not row['ready'], not row['ready_to_test'],
        row['blocking_issue_count'], not (row['ready'] and row.get('delivery_suggestion', {}).get('kind') == 'everyday'),
        -row['rank'], row['id'])) if rows else None


def _blank_score(reason):
    return {'version': 1, 'kind': 'technical_readiness', 'value': None, 'max': 100,
        'passed_checks': 0, 'failed_checks': 0, 'unknown_checks': 0, 'total_checks': 0,
        'components': [], 'not_scored_reason': reason, 'qualification': QUALIFICATION}


def _sha(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        while packet := stream.read(131072):
            digest.update(packet)
    return digest.hexdigest()


def _saved_digest(store, reference):
    path = Path(reference.get('path') or '').resolve()
    if not path.is_relative_to(store.root.resolve()) or not path.is_file():
        raise ValueError('The saved reference audio is unavailable.')
    if not .3 <= inspect_wav(path)['duration'] <= 30:
        raise ValueError('The saved reference duration needs review.')
    expected = reference['provenance'].get('content_sha256')
    original = Path(reference.get('original_path') or path).resolve()
    if not expected or not original.is_relative_to(store.root.resolve()) or not original.is_file() or _sha(original) != expected:
        raise ValueError('The saved audio has changed or has no verified creation checksum.')
    if original != path and _sha(path) != (reference.get('normalization') or {}).get('prepared_sha256'):
        raise ValueError('The prepared playback file has changed. Prepare the recording again before approving this voice.')
    return expected


def _binding(profile, reference, digest, candidate):
    return fingerprint({'profile_id': profile['id'], 'primary_reference': profile.get('reference_id'),
        'samples': profile.get('samples', []), 'checkpoint_id': profile.get('checkpoint_id'),
        'reference_audio_sha256': digest, 'transcript': reference.get('transcript'), 'language_id': reference.get('language_id'),
        'candidate_id': candidate['id'], 'persona_id': candidate.get('persona_id'), 'variant': candidate.get('variant', 'original'),
        'classification': candidate.get('classification'), 'source_start': candidate.get('source_start'), 'source_end': candidate.get('source_end')})


def _clone_binding(profile, reference, review_token):
    if not review_token:
        return None
    return fingerprint({'reference_review': review_token, 'prepared_audio': (reference.get('normalization') or {}).get('prepared_sha256'),
        'generation': profile.get('generation'), 'speed': profile.get('speed', 1), 'speech_traits': profile.get('speech_traits')})


def _clone_review(profile, reference, review_token, decision):
    audition = decision.get('clone_audition') or {}
    binding = _clone_binding(profile, reference, review_token)
    valid = bool(binding and audition.get('binding') == binding)
    return {'auditioned': valid, 'confirmed_at': audition.get('confirmed_at') if valid else None}


def _receipt_path(store, profile_id):
    return store.root/'references'/'reviews'/(safe_id(profile_id)+'.json')


def preserve_saved_reviews(store, record, items=None):
    """Store the exact listening decision independently of disposable source media."""
    from .voice_import_assessment import assess_import
    from .voice_import_source import atomic_json
    if items is None:
        if not any((ref.get('provenance') or {}).get('import_id') == record['id'] for ref in store.data['references']):
            return
        items = assess_import(store, record)['profile_completions']
    candidates = {c['id']: c for c in record.get('candidates', [])}
    for profile_id, item in items.items():
        candidate = candidates.get(item.get('primary_candidate_id')) or {}
        review = (record.get('voice_reviews') or {}).get(profile_id) or {}
        if not review and item.get('review_token') and item['completion'].get('human_reviewed') and candidate.get('reviewed'):
            review = {'binding': item['review_token'], 'reviewed': True, 'source': 'explicit_import_review'}
        atomic_json(_receipt_path(store, profile_id), {'import_id': record['id'], 'revision': record.get('revision', 0),
            'reference_id': next(p['reference_id'] for p in store.data['profiles'] if p['id'] == profile_id),
            'candidate_id': candidate.get('id'), 'persona_id': candidate.get('persona_id'), 'classification': candidate.get('classification'),
            'technically_complete': (item['completion']['status'] == 'completed_pending_review'
                or candidate.get('id') in (record.get('assessment') or {}).get('ready_ids', [])),
            'blocked': not bool(item.get('review_token')), 'decision': review})


def _detached(store, profile, ref):
    p = ref['provenance']
    path = _receipt_path(store, profile['id'])
    try:
        receipt = json.loads(path.read_text('utf-8')) if path.is_file() else {}
        if not isinstance(receipt, dict):
            raise ValueError('Invalid saved review')
    except (OSError, ValueError):
        receipt = {'import_id': p['import_id'], 'reference_id': ref['id'], 'blocked': True}
    if receipt.get('import_id') != p['import_id'] or receipt.get('reference_id') != ref['id']:
        receipt = {}
    token = None
    try:
        digest = _saved_digest(store, ref)
        candidate = {**p, 'id': p.get('candidate_id'), 'persona_id': p.get('persona_id') or receipt.get('persona_id'),
                     'classification': p.get('classification') or receipt.get('classification')}
        if (receipt.get('blocked') or not ref.get('transcript', '').strip() or not training_language(ref.get('language_id'))
                or not candidate['id'] or not candidate['persona_id'] or candidate['classification'] in (None, 'mixed', 'contaminated')):
            raise ValueError('The saved recording has incomplete speaker, language or transcript evidence. Choose another reference in My Voices.')
        token = _binding(profile, ref, digest, candidate)
        reason = 'Listen to the saved recording and confirm its words and language.'
    except (ValueError, OSError, RuntimeError) as error:
        reason = str(error)
    decision = receipt.get('decision') or {}
    valid = bool(token and decision.get('binding') == token)
    approved = valid and decision.get('reviewed') is True
    technically_complete = bool(token and receipt.get('technically_complete'))
    status = 'ready_to_use' if approved else 'completed_pending_review' if technically_complete else 'needs_attention'
    action = {'code': 'open_saved_voices', 'message': 'Open the saved recording in My Voices.', 'profile_ids': [profile['id']]}
    return {'import_id': p['import_id'], 'source_available': False, 'profile_ids': [profile['id']], 'persona_id': p.get('persona_id') or receipt.get('persona_id'),
        'primary_candidate_id': p.get('candidate_id'), 'language_id': ref.get('language_id'), 'next_action': action, 'blockers': [],
        'completion': {'status': status, 'label': LABELS[status], 'technical_complete': approved or technically_complete, 'human_reviewed': approved,
            'summary': 'You confirmed the saved recording, its words and language.' if approved else reason, 'next_action': action},
        'readiness_score': _blank_score('The original extraction workspace was removed.'),
        'review_token': token, 'review_revision': receipt.get('revision', 0),
        'review': {'valid': valid, 'reviewed': approved, 'confirmed_at': decision.get('confirmed_at') if valid else None},
        'clone_review': _clone_review(profile, ref, token, decision)}, receipt


def add_completion(store, record, assessment):
    """Enrich an existing assessment; never change its acceptance lists."""
    originals = {row['id']: row for row in record.get('candidates', [])}
    rows = assessment['candidates']
    for row in rows:
        row['readiness_score'] = _score(record, originals[row['id']], row, assessment)
        row['completion'] = _completion(record, assessment, [row], row['next_action'])
    data = getattr(store, 'data', {})
    refs = {ref['id']: ref for ref in data.get('references', []) if (ref.get('provenance') or {}).get('import_id') == record['id']}
    profiles = data.get('profiles', [])
    voices = []
    group_keys = dict.fromkeys((row['persona_id'], row['language_id']) for row in rows if row.get('persona_id'))
    for persona, language in group_keys:
        members = [row for row in rows if row['persona_id'] == persona and row['language_id'] == language]
        best = _choose(members)
        ids = {row['id'] for row in members}
        profile_ids = [profile['id'] for profile in profiles if any(
            refs[ref_id].get('provenance', {}).get('candidate_id') in ids
            for ref_id in {profile.get('reference_id'), *(item.get('reference_id') for item in profile.get('samples', []))} & refs.keys())]
        action = best['next_action']
        if profile_ids:
            action = {'code': 'open_saved_voices', 'message': 'Open the saved voice to listen and test it.', 'profile_ids': profile_ids}
        voices.append({'persona_id': persona,
            'name': next((person.get('name', persona) for person in record.get('personas', []) if person['id'] == persona), persona),
            'language_id': language, 'candidate_ids': [row['id'] for row in members], 'profile_ids': profile_ids,
            'recommended_candidate_id': best['id'], 'completion': _completion(record, assessment, members, action),
            'readiness_score': deepcopy(best['readiness_score']), 'blockers': deepcopy(best['issues']), 'next_action': deepcopy(action)})
    for persona in assessment['per_persona']:
        members = [row for row in rows if row['persona_id'] == persona['persona_id']]
        best = _choose(members)
        persona.update(voices=[deepcopy(voice) for voice in voices if voice['persona_id'] == persona['persona_id']],
            completion=_completion(record, assessment, members, persona['next_action']),
            readiness_score=deepcopy(best['readiness_score']) if best else _blank_score('No reference was extracted for this speaker group.'))
    assessment.update(version=3, per_voice=voices,
        completion=_completion(record, assessment, rows, assessment['next_action']))
    profile_completions = {}
    for profile in profiles:
        reference = refs.get(profile.get('reference_id'))
        if reference is None:
            continue
        provenance = reference.get('provenance') or {}
        candidate = originals.get(provenance.get('candidate_id'))
        row = next((row for row in rows if candidate and row['id'] == candidate['id']), None)
        item = {'import_id': record['id'], 'persona_id': candidate.get('persona_id') if candidate else None,
            'primary_candidate_id': provenance.get('candidate_id'),
            'sample_candidate_ids': list(dict.fromkeys(refs[rid]['provenance']['candidate_id']
                for rid in (profile.get('reference_id'), *(sample.get('reference_id') for sample in profile.get('samples', [])))
                if rid in refs and refs[rid].get('provenance', {}).get('candidate_id'))),
            'language_id': reference.get('language_id'), 'profile_ids': [profile['id']],
            'next_action': {'code': 'open_saved_voices', 'message': 'Listen and test this saved voice.', 'profile_ids': [profile['id']]},
            'blockers': deepcopy(row['issues']) if row else []}
        invalid, token = None, None
        try:
            expected = _saved_digest(store, reference)
            variant = candidate.get('variant', 'original') if candidate else None
            candidate_path = Path((candidate.get('enhanced_path') if variant == 'enhanced' else candidate.get('path')) or '').resolve() if candidate else None
            same = bool(candidate and candidate_path.is_relative_to((store.root/'voice-import/imports'/record['id']).resolve())
                and candidate_path.is_file() and _sha(candidate_path) == expected
                and reference.get('transcript') == str(candidate.get('transcript') or '').strip()
                and reference.get('language_id') == candidate.get('language_id')
                and provenance.get('variant', 'original') == variant
                and all(provenance.get(key) == candidate.get(key) for key in ('source_start', 'source_end')))
            if not same:
                raise ValueError('This saved voice differs from the current import analysis. Review its own recording and transcript.')
            if not assessment['technical_complete'] or record.get('status') != 'complete':
                raise ValueError('The original extraction must finish before this saved voice can be reviewed.')
            known_language = training_language(candidate.get('language_id')) if candidate else None
            if not row or not row['file_decoded'] or candidate.get('persona_id') not in {person['id'] for person in record.get('personas', [])} or not known_language or candidate.get('language_mixed') or candidate.get('classification') in ('mixed', 'contaminated') or candidate.get('mixed'):
                raise ValueError('The saved reference needs a valid single-speaker assignment before it can be reviewed.')
            token = _binding(profile, reference, expected, candidate)
        except (ValueError, OSError, RuntimeError) as error:
            invalid = str(error)
        if row is not None and invalid is None:
            item.update(completion=deepcopy(row['completion']), readiness_score=deepcopy(row['readiness_score']))
        else:
            message = invalid or 'The source reference is no longer present in this import analysis.'
            item.update(completion={'status': 'needs_attention', 'label': LABELS['needs_attention'],
                'technical_complete': False, 'human_reviewed': False, 'summary': message,
                'next_action': {'code': 'compare_audio', 'message': message}}, readiness_score=_blank_score(message))
        review = (record.get('voice_reviews') or {}).get(profile['id']) or {}
        valid_review = bool(token and review.get('binding') == token)
        approved = valid_review and review.get('reviewed') is True
        withdrawn = valid_review and review.get('reviewed') is False
        if approved:
            item['completion'] = {'status': 'ready_to_use', 'label': LABELS['ready_to_use'],
                'technical_complete': True, 'human_reviewed': True,
                'summary': 'You confirmed this exact saved recording, its words and language. Your listening decision is recorded separately from automated checks.',
                'next_action': deepcopy(item['next_action'])}
        elif withdrawn and item['completion']['status'] == 'ready_to_use':
            status = 'completed_pending_review' if row and row['ready'] else 'needs_attention'
            item['completion'].update(status=status, label=LABELS[status], human_reviewed=False,
                technical_complete=bool(row and row['ready']), summary='Your listening approval was withdrawn. Review this saved voice again before using it live.')
        item.update(review_token=token, review_revision=record.get('revision', 0),
            review={'reviewed': approved, 'valid': valid_review,
                'confirmed_at': review.get('confirmed_at') if valid_review else None},
            clone_review=_clone_review(profile, reference, token, review))
        profile_completions[profile['id']] = item
    assessment['profile_completions'] = profile_completions
    for voice in voices:
        approved = next((item for identifier, item in profile_completions.items()
            if identifier in voice['profile_ids'] and item.get('persona_id') == voice['persona_id']
            and item.get('language_id') == voice['language_id'] and item['completion']['status'] == 'ready_to_use'), None)
        if approved:
            voice['completion'] = deepcopy(approved['completion'])
    for persona in assessment['per_persona']:
        persona['voices'] = [deepcopy(voice) for voice in voices if voice['persona_id'] == persona['persona_id']]
        reviewed_voices = [voice for voice in persona['voices'] if voice['completion']['status'] == 'ready_to_use']
        if reviewed_voices and len(reviewed_voices) == len(persona['voices']):
            persona['completion'] = deepcopy(reviewed_voices[0]['completion'])
        elif persona['completion']['status'] == 'ready_to_use' and persona['voices']:
            persona['completion'].update(status='completed_pending_review', label=LABELS['completed_pending_review'],
                human_reviewed=False, summary='At least one reference is checked; other extracted voice/language groups still need review.')
    if voices and all(voice['completion']['status'] == 'ready_to_use' for voice in voices):
        assessment['completion'] = deepcopy(voices[0]['completion'])
    elif assessment['completion']['status'] == 'ready_to_use' and voices:
        assessment['completion'].update(status='completed_pending_review', label=LABELS['completed_pending_review'],
            human_reviewed=False, summary='Some voice references are checked; review the remaining voice/language groups separately.')
    return assessment


def profiles_with_completion(manager):
    """Owned-thread GET projection, only loading imports used by primary refs."""
    with manager.store.lock:
        profiles = deepcopy(manager.store.data.get('profiles', []))
        refs = {ref['id']: deepcopy(ref) for ref in manager.store.data.get('references', [])}
    # A library card explains its actual primary reference, not every rejected
    # or alternative excerpt retained in that video's review workspace. Group
    # all primary IDs first, so multiple profiles from one import share one
    # cache computation and do not invalidate each other's partial views.
    primary_ids = {}
    for profile in profiles:
        reference = refs.get(profile.get('reference_id'))
        provenance = (reference or {}).get('provenance') or {}
        if provenance.get('kind') == 'voice-import' and provenance.get('import_id'):
            primary_ids.setdefault(provenance['import_id'], set()).add(provenance.get('candidate_id'))
    imports, removed = {}, set()
    # Multiple cards usually refer to different videos, but share the same
    # library. Copy metadata and inspect each shared path once per GET.
    assess = None
    for profile in profiles:
        reference = refs.get(profile.get('reference_id'))
        provenance = (reference or {}).get('provenance') or {}
        identifier = provenance.get('import_id') if provenance.get('kind') == 'voice-import' else None
        if not identifier:
            continue
        if identifier not in imports:
            try:
                original = manager.record(identifier)
                fields = ('id', 'status', 'master_path', '_directory', 'options', '_analysis_complete',
                    'duration', 'start', 'end', 'source_offset', 'acquisition', 'revision', 'personas', 'source', 'voice_reviews', 'publication', 'extraction_summary',
                    'delivery_scenes', 'speech_intervals', 'capabilities')
                thin = {key: original[key] for key in fields if key in original}
                thin['candidates'] = [row for row in original.get('candidates', []) if row['id'] in primary_ids[identifier]]
                passages = {c.get('passage_id') for c in thin['candidates']}
                thin['passages'] = [{'id': p['id'], 'words': p.get('words', [])}
                    for p in original.get('passages', []) if p.get('id') in passages and p.get('id')]
                thin['_profile_projection'] = True
                if assess is None:
                    assess = manager.detail_assessments.batch_reader()
                imports[identifier] = assess(thin).get('profile_completions', {})
            except HTTPException as error:
                if error.status_code == 404:
                    removed.add(identifier)
                imports[identifier] = {}
            except Exception:
                imports[identifier] = {}
        value = imports[identifier].get(profile['id'])
        if value is None and identifier in removed:
            value = manager.detail_assessments.detached_profile(profile, reference)
        if value is None:
            reason = 'The original import assessment is unavailable. The saved voice is kept; listen and check its recording.'
            value = {'import_id': identifier, 'persona_id': None, 'language_id': reference.get('language_id'),
                'profile_ids': [profile['id']], 'completion': {'status': 'needs_attention', 'label': LABELS['needs_attention'],
                    'technical_complete': False, 'human_reviewed': False, 'summary': reason,
                    'next_action': {'code': 'compare_audio', 'message': reason}}, 'readiness_score': _blank_score(reason),
                'blockers': [], 'next_action': {'code': 'compare_audio', 'message': reason},
                'review_token': None, 'review_revision': 0, 'review': {'reviewed': False, 'valid': False, 'confirmed_at': None}}
        profile['import_completion'] = deepcopy(value)
    return profiles


def _saved_review_context(manager, identifier, profile_id):
    from .voice_import_assessment import assess_import
    profile = manager.store.find('profiles', profile_id)
    if profile is None:
        raise HTTPException(404, 'This saved voice no longer exists.')
    reference = manager.store.find('references', profile['reference_id']) if profile.get('reference_id') else None
    provenance = (reference or {}).get('provenance') or {}
    if provenance.get('kind') != 'voice-import' or provenance.get('import_id') != identifier:
        raise HTTPException(404, 'This saved voice does not use a primary reference from this import.')
    try:
        record = manager.record(identifier)
    except HTTPException as error:
        if error.status_code != 404:
            raise
        record = None
    if record and (record.get('status') != 'complete' or identifier in manager.publishing):
        raise HTTPException(409, 'Wait for extraction or voice creation to finish before reviewing this voice.')
    receipt = {}
    if record:
        item = assess_import(manager.store, record)['profile_completions'].get(profile_id)
    else:
        item, receipt = _detached(manager.store, profile, reference)
    if item is None:
        raise HTTPException(404, 'This saved voice does not use a primary reference from this import.')
    return profile, reference, record, item, receipt


def saved_preview_request(manager, identifier, payload):
    from .schemas import SynthesisRequest
    with manager.lock, manager.store.lock:
        profile, reference, _, item, _ = _saved_review_context(manager, identifier, payload.profile_id)
        token = item.get('review_token')
        if not token or token != payload.review_token:
            raise HTTPException(409, 'The recording changed. Refresh the voice before generating a new audition.')
        generation = deepcopy(profile.get('generation')) or {}
        if generation.get('language_id') in (None, 'auto'):
            generation['language_id'] = item['language_id']
        request = SynthesisRequest(text=payload.text, reference_id=reference['id'], profile_id=profile['id'],
            checkpoint_id=profile['checkpoint_id'], speed=profile.get('speed', 1), generation=generation, align_words=False)
        return request, _clone_binding(profile, reference, token)


def register_saved_preview(manager, identifier, payload, binding, audio_id):
    from .storage import new_id
    with manager.lock, manager.store.lock:
        profile, reference, _, item, _ = _saved_review_context(manager, identifier, payload.profile_id)
        if _clone_binding(profile, reference, item.get('review_token')) != binding:
            raise HTTPException(409, 'This voice changed during generation. Generate a fresh audition with the current settings.')
        key = new_id()
        manager.clone_previews[key] = (identifier, profile['id'], binding, audio_id)
        while len(manager.clone_previews) > 64:
            manager.clone_previews.pop(next(iter(manager.clone_previews)))
        return key


def confirm_saved_review(manager, identifier, payload):
    """Record independent confirmation of a reference and of a generated audition."""
    from .voice_import_assessment import assess_import
    from .voice_import_source import atomic_json, now
    with manager.lock, manager.store.lock:
        profile, reference, record, item, receipt = _saved_review_context(manager, identifier, payload.profile_id)
        token = item.get('review_token')
        if payload.review_token != token or payload.reviewed and not token:
            raise HTTPException(409, 'The saved recording or its details changed. Refresh, listen and check the current voice before confirming.')
        if payload.reviewed and not all((payload.listened_reference, payload.checked_transcript, payload.checked_language)):
            raise HTTPException(422, 'Listen to this voice, check every spoken word and confirm its language before accepting it.')
        assertions = {'listened_reference': payload.listened_reference,
            'checked_transcript': payload.checked_transcript, 'checked_language': payload.checked_language}
        previous = ((record.get('voice_reviews') or {}).get(payload.profile_id) if record else receipt.get('decision')) or {}
        audition = previous.get('clone_audition') if payload.reviewed else None
        if payload.clone_preview_id:
            binding = _clone_binding(profile, reference, token)
            prior_matches = audition and audition.get('preview_id') == payload.clone_preview_id and audition.get('binding') == binding
            if not prior_matches:
                preview = manager.clone_previews.get(payload.clone_preview_id)
                if not preview or preview[:3] != (identifier, profile['id'], binding) or not manager.store.file('audio', preview[3], 'wav').is_file():
                    raise HTTPException(409, 'This audition is unavailable or uses earlier settings. Generate and listen to a fresh test.')
                audition = {'binding': binding, 'preview_id': payload.clone_preview_id, 'confirmed_at': now()}
        same = (previous.get('binding') == token and previous.get('reviewed') is payload.reviewed
            and previous.get('requested_revision') == payload.revision and previous.get('assertions') == assertions
            and previous.get('clone_audition') == audition)
        if not same:
            if payload.revision != item.get('review_revision'):
                raise HTTPException(409, 'This import changed in another tab. Refresh before confirming; no approval was saved.')
            decision = {'binding': token, 'reviewed': payload.reviewed,
                'confirmed_at': now(), 'requested_revision': payload.revision, 'assertions': assertions,
                'source': 'explicit_user_confirmation'}
            if audition:
                decision['clone_audition'] = audition
            if record is None:
                atomic_json(_receipt_path(manager.store, profile['id']), {**receipt, 'decision': decision,
                    'revision': payload.revision+1, 'reference_id': reference['id'], 'import_id': identifier})
                item, _ = _detached(manager.store, profile, reference)
                return {**deepcopy(profile), 'import_completion': item}
            record.setdefault('voice_reviews', {})[payload.profile_id] = decision
            record['revision'] += 1
            manager.save(record)
            manager.detail_assessments.invalidate(identifier)
            manager.log(identifier, 'saved_voice_review_confirmed' if payload.reviewed else 'saved_voice_review_withdrawn',
                'Voice review', 'A listening decision was saved for the exact current voice reference.',
                details={'profile_id': payload.profile_id, 'reviewed': payload.reviewed})
        if record is None:
            return {**deepcopy(profile), 'import_completion': item}
        projected = assess_import(manager.store, record)['profile_completions'][payload.profile_id] if not same else item
        preserve_saved_reviews(manager.store, record, {profile['id']: projected})
        return {**deepcopy(profile), 'import_completion': projected}

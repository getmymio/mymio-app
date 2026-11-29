"""Preflight the recordings and local files that saved Live routes can select."""
from pathlib import Path

from .omnivoice_runtime import validate_checkpoint_assets
from .reference_comparison import reference_speech_problem
from .voice_samples import profile_with_reference_languages, select_reference


def recording_problem(reference):
    if reference:
        try:
            path = Path(reference.get('path') or '')
            if path.is_file() and path.stat().st_size > 0:
                if reference_speech_problem(reference):
                    return 'needs_single_speaker'
                transcript = reference.get('transcript')
                if not isinstance(transcript, str) or not transcript.strip():
                    return 'missing_transcript'
                return None
        except (TypeError, ValueError, OSError):
            pass
    return 'missing_recording'


def _recording_issue(store, identifier):
    problem = recording_problem(store.find('references', identifier))
    return {
        'needs_single_speaker': 'needs a replacement recording with one person speaking.',
        'missing_transcript': 'needs the exact words spoken in the recording.',
        'missing_recording': 'is missing its audio file. Record or upload the take again.',
    }.get(problem)


def _model_available(store, identifier):
    checkpoint = store.find('checkpoints', identifier) if identifier else None
    if not checkpoint:
        return False
    try:
        validate_checkpoint_assets(store, checkpoint)
        return True
    except (TypeError, ValueError, OSError):
        return False


def inspect_routes(store, *, filters, profile_id=None, routing=True, language='auto', mode='natural', cache=None):
    default = profile_id or filters.get('default_profile_id')
    mapped = [rule['profile_id'] for rule in filters.get('rules', []) if rule.get('profile_id')] if routing and not profile_id else []
    identifiers = list(dict.fromkeys(identifier for identifier in [default, *mapped] if identifier))
    cache = {} if cache is None else cache
    issues = []
    for identifier in identifiers:
        profile = store.find('profiles', identifier)
        if not profile:
            issues.append({'code': 'missing_voice', 'message': f'The saved voice {identifier} is unavailable. Choose a current voice in Streamer voice rules.'})
            continue
        name = profile.get('name') or identifier
        model = profile.get('checkpoint_id')
        if ('model', model) not in cache:
            cache['model', model] = _model_available(store, model)
        if not cache['model', model]:
            issues.append({'code': 'missing_voice_model', 'message': f'{name} needs its local OmniVoice model. Install or repair the model in Mymio Setup, or select another voice.'})
        primary = profile.get('reference_id')
        references = [primary]
        if primary:
            enriched = profile_with_reference_languages(store, profile)
            if mode == 'natural':
                from .alignment import voice_language_context
                from .language_codes import primary_language
                target = (voice_language_context(store, profile)['language'] or primary_language(store)) if language == 'auto' else language
                references.append(select_reference(enriched, language_id=target, natural=True)['reference_id'])
            else:
                pending = set(profile.get('pending_speaker_references') or [])
                references.extend(take['reference_id'] for take in enriched['samples'] if take['reference_id'] not in pending)
        for ref_id in dict.fromkeys(references):
            if ('take', ref_id) not in cache:
                cache['take', ref_id] = _recording_issue(store, ref_id) if ref_id else 'needs an Everyday recording.'
            problem = cache['take', ref_id]
            if problem:
                ref = store.find('references', ref_id) if ref_id else None
                take = (ref or {}).get('name') or ('Everyday recording' if primary == ref_id else 'style recording')
                issues.append({'code': 'unavailable_recording', 'message': f'{name} ({take}) {problem} Open My Voices to update it.'})
    return {'default_profile_id': default, 'profile_ids': identifiers, 'issues': issues}

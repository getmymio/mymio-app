"""Preflight the recordings and local files that saved Live routes can select."""
from pathlib import Path

from .omnivoice_runtime import validate_checkpoint_assets
from .reference_comparison import reference_speech_problem
from .voice_samples import EMOTIONS, SPEECH_TYPES, profile_with_reference_languages, select_reference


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
    from .fish_assets import CHECKPOINT_ID, status as fish_status
    if identifier == CHECKPOINT_ID:
        return fish_status(store)['available']
    checkpoint = store.find('checkpoints', identifier) if identifier else None
    if not checkpoint:
        return False
    try:
        validate_checkpoint_assets(store, checkpoint)
        return True
    except (TypeError, ValueError, OSError):
        return False


def inspect_routes(store, *, filters, profile_id=None, routing=True, language='auto', mode='natural',
                   generation=None, cache=None, engine=None, include_runtime=True):
    from .alignment import voice_language_context
    from .engine import engine_available
    from .fish_assets import CHECKPOINT_ID
    from .fish_readiness import runtime_readiness
    from .language_codes import primary_language, speech_language_id
    default = profile_id or filters.get('default_profile_id')
    mapped = [rule['profile_id'] for rule in filters.get('rules', []) if rule.get('profile_id')] if routing and not profile_id else []
    identifiers = list(dict.fromkeys(identifier for identifier in [default, *mapped] if identifier))
    cache = {} if cache is None else cache
    issues, warnings = [], []
    for identifier in identifiers:
        profile = store.find('profiles', identifier)
        if not profile:
            issues.append({'code': 'missing_voice', 'message': f'The saved voice {identifier} is unavailable. Choose a current voice in Streamer voice rules.'})
            continue
        name = profile.get('name') or identifier
        model = profile.get('checkpoint_id')
        if model == CHECKPOINT_ID and include_runtime and ('runtime', model) not in cache:
            cache['runtime', model] = runtime_readiness(store, engine)
        fish = cache.get(('runtime', model)) if include_runtime else None
        if fish is not None:
            cache['model', model] = fish['available']
        elif ('model', model) not in cache:
            cache['model', model] = _model_available(store, model)
        if not cache['model', model]:
            label = 'Fish Audio Drama 3' if model == CHECKPOINT_ID else 'OmniVoice'
            issues.append({'code': 'missing_voice_model', 'message': f'{name} needs its local {label} model. Install or repair the model in Mymio Setup, or select another voice.'})
        elif include_runtime and model != CHECKPOINT_ID:
            if 'omnivoice_runtime' not in cache:
                cache['omnivoice_runtime'] = engine_available()
            if not cache['omnivoice_runtime']:
                issues.append({'code': 'missing_voice_runtime', 'message':
                    f'{name} has its model files but needs the OmniVoice speech runtime. Install it in Yap! Setup, or select another voice.'})
        if fish and fish['memory_message']:
            target = issues if fish['can_start'] is False else warnings
            target.append({'code': 'insufficient_voice_memory' if fish['can_start'] is False else 'voice_memory_recheck',
                           'message': f'For {name}, {fish["memory_message"]}'})
        controls = (profile.get('generation') or {}) if generation is None else generation
        if model == CHECKPOINT_ID and controls.get('duration') is not None:
            settings = 'the processing preset' if generation is not None else 'this voice’s generation settings'
            issues.append({'code': 'unsupported_voice_duration', 'message':
                f'{name} uses Fish Audio Drama 3. Turn off fixed duration in {settings} or choose an OmniVoice profile.'})
        primary = profile.get('reference_id')
        references = [None]
        if primary:
            enriched = profile_with_reference_languages(store, profile)
            target = speech_language_id(language) or voice_language_context(store, enriched)['language'] or primary_language(store)
            references = [select_reference(enriched, language_id=target, natural=True)['reference_id']]
            if mode != 'natural':
                references.extend(select_reference(enriched, emotion, speech_type, target)['reference_id']
                                  for emotion in EMOTIONS for speech_type in SPEECH_TYPES)
        for ref_id in dict.fromkeys(references):
            if ('take', ref_id) not in cache:
                cache['take', ref_id] = _recording_issue(store, ref_id) if ref_id else 'needs an Everyday recording.'
            problem = cache['take', ref_id]
            if problem:
                ref = store.find('references', ref_id) if ref_id else None
                take = (ref or {}).get('name') or ('Everyday recording' if primary == ref_id else 'style recording')
                issues.append({'code': 'unavailable_recording', 'message': f'{name} ({take}) {problem} Open My Voices to update it.'})
    return {'default_profile_id': default, 'profile_ids': identifiers, 'issues': issues, 'warnings': warnings}

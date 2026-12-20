"""Reviewed or explicitly machine-checked imports and request-local previews."""
from __future__ import annotations

import asyncio
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
from pathlib import Path
import shutil
import threading

from fastapi import HTTPException

from .catalog import checkpoint_known, preferred_ready_checkpoint
from .fish_assets import CHECKPOINT_ID as FISH_CHECKPOINT_ID
from .request_receipts import RequestReceipt, fingerprint, owned_thread
from .reference_details import public_reference
from .schemas import VoiceProfile, GenerationOptions
from .storage import new_id, safe_id
from .training_checks import training_language
from .training_data import inspect_wav
from .reference_preparation import prepare_reference_clip
from .voice_import_delivery import delivery_suggestions, everyday_preference
from .voice_import_models import VOCAL_REFERENCE_MAX_SECONDS, VOCAL_REFERENCE_MIN_SECONDS
from .voice_import_pcm import channel_policy
from .voice_import_quality import cleanup_timing_uncertain, reference_classification
from .voice_samples import MAX_SAMPLES, profile_samples


def _now():
    return datetime.now(timezone.utc).isoformat()


def publication_history(store, record, batch=None, *, assessment=None):
    """Recover older partial receipts using library provenance and retain each new batch."""
    from .voice_import_assessment import _saved
    previous = record.get('publication') or {}
    if assessment is not None and 'saved_profile_ids' in assessment:
        profiles = assessment['saved_profile_ids']
        candidates = {row['id'] for row in assessment.get('candidates', []) if row.get('saved')}
    else:
        with store.lock:
            profiles, _, candidates = _saved(store, record)
    if previous and not batch and not profiles and not candidates:
        return previous
    profile_ids = list(dict.fromkeys([*previous.get('profile_ids', []), *profiles]))
    if not profile_ids and not batch:
        return None
    batches = list(previous.get('batches', []))
    if not batches and previous.get('request_id'):
        batches.append({k: previous[k] for k in ('request_id', 'profile_ids', 'created_at', 'verification_source') if k in previous})
    if batch and not any(item['request_id'] == batch['request_id'] for item in batches):
        batches.append(batch)
    latest = batches[-1] if batches else {}
    return {**previous, **latest, 'request_id': latest.get('request_id', ''), 'batches': batches,
            'profile_ids': list(dict.fromkeys([*profile_ids, *latest.get('profile_ids', [])])),
            'candidate_ids': sorted({cid for cid in candidates if cid} |
                                    {cid for item in batches for cid in item.get('candidate_ids', [])})}


def _speaker_profile(store, record, persona, profile_ids):
    """Only append to a voice whose primary recording belongs to this source speaker."""
    candidates = {row['id']: row.get('persona_id') for row in record['candidates']}
    matches = []
    for profile_id in profile_ids:
        profile = store.find('profiles', profile_id)
        if not profile:
            continue
        origin = (store.find('references', profile['reference_id']) or {}).get('provenance') or {}
        if origin.get('import_id') == record['id'] and (origin.get('persona_id') or candidates.get(origin.get('candidate_id'))) == persona:
            matches.append(profile)
    if len(matches) > 1:
        receipts = (record.get('publication') or {}).get('profile_ids', [])
        matches = [row for row in matches if row['id'] in receipts] or matches
    if len(matches) > 1:
        raise HTTPException(409, 'Several saved voices have the same source speaker. Choose the intended voice in My Voices.')
    return matches[0] if matches else None


def _directory(store, record):
    identifier = safe_id(record['id'])
    expected = (store.root / 'voice-import' / 'imports' / identifier).resolve()
    supplied = Path(record.get('_directory') or expected).resolve()
    if supplied != expected:
        raise HTTPException(422, 'This import does not belong to the current workspace.')
    return expected


def _candidate(store, record, identifier, *, suggestions=None, publication=False, automated_ids=(), cancelled=None):
    safe_id(identifier)
    value = next((row for row in record.get('candidates', []) if row['id'] == identifier), None)
    if value is None:
        raise HTTPException(404, 'This sample no longer exists. Refresh the import before continuing.')
    classification = reference_classification(value)
    if classification == 'mixed' or not value.get('persona_id'):
        raise HTTPException(422, 'Mixed or unassigned voices cannot become a single-person cloning reference.')
    if cleanup_timing_uncertain(value):
        raise HTTPException(422, 'The cleaned copy could not keep the source timing. Use the original or try cleanup on a clearer, shorter excerpt.')
    if publication and not value.get('reviewed') and identifier not in automated_ids:
        raise HTTPException(422, 'Listen to and accept every selected sample before creating a voice.')
    if publication and classification == 'contaminated':
        raise HTTPException(422, 'Choose a clean passage or review a separately enhanced sample before creating this voice.')
    transcript = value.get('transcript')
    if not isinstance(transcript, str) or not 1 <= len(transcript.strip()) <= 5000:
        raise HTTPException(422, 'Give every selected recording its exact spoken transcript.')
    if value.get('language_id') in (None, '', 'mixed', 'auto'):
        raise HTTPException(422, 'Choose a single language for each selected sample before creating a voice.')
    try:
        language = training_language(value.get('language_id'))
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    if language is None:
        raise HTTPException(422, 'Choose a language for each selected sample. Unknown or mixed-language samples need review.')
    raw = value.get('enhanced_path') if value.get('variant') == 'enhanced' else value.get('path')
    path = Path(raw or '').resolve()
    folder = _directory(store, record)
    if not path.is_relative_to(folder) or not path.is_file():
        raise HTTPException(422, 'The selected sample file is unavailable inside this import. Analyse or trim it again.')
    info = inspect_wav(path, include_quality=True)
    if not .3 <= info['duration'] <= 30:
        raise HTTPException(422, 'A saved voice recording must be 0.3–30 seconds. Select a 3–10 second reference for best results.')
    if value.get('vocal_reference') and not VOCAL_REFERENCE_MIN_SECONDS <= info['duration'] <= VOCAL_REFERENCE_MAX_SECONDS:
        raise HTTPException(422, f'Choose {VOCAL_REFERENCE_MIN_SECONDS}–{VOCAL_REFERENCE_MAX_SECONDS} seconds for a vocal take.')
    # Intake verification also covers older imports and edited audio. A persona
    # label, listening checkbox or global cluster cannot override known mixing.
    purity = value.get('speaker_purity') or {}
    prior_status = purity.get('status')
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    evidence_digest = purity.get('verified_file_sha256') or purity.get('analysis_excerpt_sha256')
    current = (purity.get('version') == 1 and evidence_digest == digest
               and not value.get('_speaker_evidence_stale'))
    pinned_channel = channel_policy(value.get('channel_analysis')) if value.get('variant') != 'enhanced' else None
    if (value.get('variant') != 'enhanced' and not value.get('_speaker_evidence_stale')
            and purity.get('analysis_excerpt_sha256') and evidence_digest != digest):
        raise HTTPException(409, 'This recording changed after analysis. Analyse the current excerpt again before using it.')
    if not current:
        from .reference_speaker_check import check_reference_speakers
        required = bool((record.get('capabilities') or {}).get('speaker_purity') or 'speaker_purity' in value)
        purity = check_reference_speakers(store, path, required=required, cancelled=cancelled,
            **({'channel_policy': pinned_channel} if pinned_channel else {}))
        if purity.get('status') != 'unavailable':
            value['speaker_purity'] = purity
            value['_speaker_evidence_stale'] = False
    if purity.get('status') == 'multiple_speakers':
        raise HTTPException(422, 'Different voices were detected inside this recording. Choose or trim one uninterrupted speaker phrase; assigning a persona cannot separate their voices.')
    if value.get('vocal_reference') and purity.get('status') != 'single_speaker':
        raise HTTPException(422, 'The longer take did not pass its single-speaker check. Choose a clearer passage or shorten it to one spoken phrase.')
    if purity.get('status') == 'uncertain' and not value.get('reviewed'):
        raise HTTPException(422, 'The single-speaker check is uncertain. Listen to the entire reference and mark it reviewed, or choose a clearer single-person passage.')
    # A source-level crowd/overlap remains disqualifying. A verdict about the
    # previous audio bytes must first be refreshed against the actual excerpt.
    if suggestions is None:
        suggestions = delivery_suggestions(record)
    elif not current and (value.get('speaker_purity') or {}).get('status') != prior_status:
        suggestions[identifier] = delivery_suggestions(record)[identifier]
    if (suggestions.get(identifier) or {}).get('kind') == 'group':
        raise HTTPException(422, 'Several voices share this passage. Choose a clean phrase spoken by one person.')
    candidate = deepcopy(value)
    candidate['_source_file_sha256'] = digest
    candidate['_speaker_check_required'] = bool((record.get('capabilities') or {}).get('speaker_purity') or 'speaker_purity' in value)
    return candidate, path, language, info


def _prepare_take(store, candidate, source, cancelled):
    options = {'audition_louder': True} if candidate.get('louder_reference') else {}
    policy = channel_policy(candidate.get('channel_analysis')) if candidate.get('variant') != 'enhanced' else None
    prepared = prepare_reference_clip(store, source, cancelled=cancelled, **({'channel_policy': policy} if policy else {}), **options)
    if options and not prepared['normalization'].get('audition_gain_db'):
        raise HTTPException(422, 'This sample has no suitable louder version. Keep its original level in the sample review and save again.')
    receipt = prepared['normalization']
    if candidate.get('_source_file_sha256') and receipt['source_sha256'] != candidate['_source_file_sha256']:
        raise HTTPException(409, 'This recording changed during preparation. Refresh the import and listen again.')
    purity = candidate.get('speaker_purity') or {}
    exact_hash = receipt['prepared_sha256']
    if candidate.get('_speaker_check_required') and purity.get('verified_file_sha256') != exact_hash:
        from .reference_speaker_check import check_reference_speakers
        try:
            purity = check_reference_speakers(store, prepared['path'], required=True, cancelled=cancelled)
        except ValueError as error:
            raise HTTPException(422, str(error)) from error
        if purity.get('verified_file_sha256') != exact_hash:
            raise HTTPException(409, 'The prepared recording changed during its speaker check. Please try preparing it again.')
    if purity.get('verified_file_sha256') == exact_hash:
        from .reference_comparison import speech_absent
        if purity.get('status') == 'multiple_speakers' or speech_absent(purity):
            raise PreparedVoiceNeedsReview('The prepared recording does not contain one clear speaker. Choose a clearer uninterrupted passage.', hard=True)
        if purity.get('status') != 'single_speaker' and candidate.get('vocal_reference'):
            raise PreparedVoiceNeedsReview('The prepared vocal take did not pass the single-speaker check. Choose a clearer passage.', hard=False)
        if purity.get('status') == 'uncertain' and not candidate.get('reviewed'):
            raise PreparedVoiceNeedsReview('The prepared recording needs a listening check. Listen closely for changing voices before accepting it.', hard=False)
        prepared['speaker_check'] = purity
    return prepared


class PreparedVoiceNeedsReview(HTTPException):
    def __init__(self, message, *, hard):
        super().__init__(422, message)
        self.hard = hard


def choose_prepared_automatic_takes(store, record, cancelled):
    """Check the final prompt and try one eligible alternative per speaker/language."""
    assessment = record['assessment']
    rows = {row['id']: row for row in record['candidates']}
    ready = set(assessment['ready_ids'])
    suggestions = {row['id']: row['delivery_suggestion'] for row in assessment['candidates']}
    chosen, held = [], []
    for identifier in assessment['selected_ready_ids']:
        primary = rows[identifier]
        alternatives = [row for key, row in rows.items() if key != identifier and key in ready
                        and (row['persona_id'], row['language_id']) == (primary['persona_id'], primary['language_id'])]
        alternatives.sort(key=lambda row: everyday_preference(row, suggestions[row['id']]), reverse=True)
        for row in [primary, *alternatives[:1]]:
            candidate, source, _, _ = _candidate(store, record, row['id'], suggestions=suggestions,
                                                 publication=True, automated_ids=ready, cancelled=cancelled)
            try:
                _prepare_take(store, candidate, source, cancelled)
            except PreparedVoiceNeedsReview as error:
                row['_prepared_reference_issue'] = {'hard': error.hard, 'message': error.detail}
                row['selected'] = False
                held.append(row['id'])
            else:
                chosen.append(row['id'])
                row['selected'] = True
                break
    return chosen, held


def _comparison_evidence(store, reference, cancelled=None):
    """Older source imports may only have within-clip speaker evidence."""
    from .reference_comparison import speech_absent
    from .voice_import_models import model_ready
    check = reference.get('speaker_check') or {}
    if not check.get('_speaker_vector') and not check.get('speech_activity') and model_ready(store.root, 'sherpa-diarization'):
        from .reference_speaker_check import check_reference_speakers
        check = check_reference_speakers(store, reference['path'], cancelled=cancelled)
        expected = (reference.get('normalization') or {}).get('prepared_sha256')
        if expected and check.get('verified_file_sha256') != expected:
            raise HTTPException(409, 'A recording changed after its speaker check. Refresh the import and listen again.')
    if check.get('status') == 'multiple_speakers' or speech_absent(check):
        raise HTTPException(422, 'Choose a recording with one person speaking before adding it to this voice.')
    if check.get('status') != 'unavailable' and check:
        return {**reference, 'speaker_check': check}
    return reference


def _review_new_takes(store, profile, new_takes, cancelled=None):
    from .reference_comparison import compare_pair
    primary_id = profile['reference_id']
    others = [row for row in new_takes if row['id'] != primary_id]
    if not others:
        return profile
    for row in new_takes:
        row.update(_comparison_evidence(store, row, cancelled))
    primary = next((row for row in new_takes if row['id'] == primary_id), None)
    if primary is None:
        saved = store.find('references', primary_id)
        if saved is None:
            raise HTTPException(409, 'The Everyday recording was removed. Refresh the saved voice before adding a take.')
        primary = _comparison_evidence(store, saved, cancelled)
    pending = list(profile.get('pending_speaker_references') or [])
    for row in others:
        pair = compare_pair(primary, row)
        if pair['status'] == 'needs_listening' and pair['binding'] not in (profile.get('speaker_confirmations') or []):
            pending.append(row['id'])
    return {**profile, 'pending_speaker_references': pending} if pending else profile


def _save_take_file(store, record, candidate, source, language, info, name, created, cancelled=None):
    identifier = new_id()
    destination = store.file('references', identifier, 'wav')
    partial = destination.with_suffix('.wav.part')
    created.extend([partial, destination])
    shutil.copyfile(source, partial)
    # Verify the actual published bytes rather than trusting an old
    # candidate duration or a client-side quality classification.
    copied = inspect_wav(partial)
    if copied != {key: info[key] for key in copied}:
        raise HTTPException(409, 'A sample changed while being saved. Refresh and review it again.')
    content_hash = hashlib.sha256(partial.read_bytes()).hexdigest()
    partial.replace(destination)
    prepared = _prepare_take(store, candidate, destination, cancelled)
    cleanup = record.get('source_cleanup') or {}
    reference = {'id': identifier, 'name': f'{name} · {language}'[:80],
        'transcript': candidate['transcript'].strip(), 'duration': info['duration'], **prepared,
        'url': f'/api/references/{identifier}/audio', 'language_id': language,
        'original_audio_url': f'/api/references/{identifier}/original',
        'emotion': candidate.get('emotion', 'neutral'), 'speech_type': candidate.get('speech_type', 'normal'),
        'created_at': _now(), 'provenance': {'kind': 'voice-import', 'import_id': record['id'],
            'source_id': record.get('source_id'), 'candidate_id': candidate['id'], 'persona_id': candidate['persona_id'],
            'source_start': candidate.get('source_start'), 'source_end': candidate.get('source_end'),
            'variant': candidate.get('variant', 'original'), 'content_sha256': content_hash,
            'source_sha256': cleanup.get('parent_master_sha256') or record.get('sha256') or record.get('source_sha256') or record.get('checksum'),
            **({'source_cleanup': {'model_id': cleanup['model_id'], 'parent_import_id': cleanup['parent_import_id'],
                                  'original_range_sha256': cleanup['original_sha256'], 'cleaned_range_sha256': record['sha256']}}
               if cleanup else {}),
            **({'recovered_from_candidate_id': candidate['recovered_from_candidate_id']}
               if candidate.get('recovered_from_candidate_id') else {}),
            'source_url': (record.get('source') or {}).get('url'),
            'video_id': (record.get('source') or {}).get('video_id'),
            'voice_effects': bool(candidate.get('voice_effects')), 'reviewed': bool(candidate.get('reviewed')),
            'verification_source': 'human_review' if candidate.get('reviewed') else 'automated_checks',
            'human_reviewed': bool(candidate.get('reviewed')),
            'exact_transcript_verified': bool(candidate.get('reviewed')),
            'classification': candidate.get('classification'),
            'analysis_signature': fingerprint({'models': record.get('models'), 'options': record.get('options')})}}
    return reference


def _default_checkpoint(store, language):
    from .fish_assets import CODES, status as fish_status

    base = preferred_ready_checkpoint(store, language)
    if language not in CODES or not fish_status(store)['available']:
        return base or 'omnivoice'
    if base:
        from .engine import runtime_capabilities
        from .openvino_backend import requested

        backend = requested(store)
        if backend == 'vulkan':
            from .vulkan_backend import status as native_status
        elif backend == 'openvino':
            from .openvino_backend import status as native_status
        else:
            native_status = None
        if native_status and native_status(store)['available']:
            return base
        if runtime_capabilities('cpu' if native_status else store.processing_device)['engine_available']:
            return base
    return FISH_CHECKPOINT_ID


def _check_selected_checkpoint(store, checkpoint_id):
    if checkpoint_id is not None and not checkpoint_known(store, checkpoint_id):
        raise HTTPException(422, 'Choose a speech model from Models and try again.')


def publish_import(store, record, selected_ids, profile_names, default_languages, request_id, *,
                   automated_acceptance=False, cancelled=None, checkpoint_id=None):
    if request_id is None:
        raise HTTPException(422, 'A creation request ID is required for safe retry.')
    selected_ids = list(dict.fromkeys(selected_ids))
    if not selected_ids or len(selected_ids) > 120:
        raise HTTPException(422, 'Select between one and 120 reviewed samples.')
    _directory(store, record)
    digest = fingerprint({'import_id': record['id'], 'revision': record.get('revision'),
                          'selected_ids': selected_ids, 'names': profile_names, 'languages': default_languages,
                          **({'checkpoint_id': checkpoint_id} if checkpoint_id is not None else {}),
                          **({'automated_acceptance': True} if automated_acceptance else {})})
    receipt_key = 'voice_import:' + str(request_id)
    with RequestReceipt(store, 'voice_import', request_id):
        with store.lock:
            existing = store.data.get('_request_receipts', {}).get(receipt_key)
            if existing is not None:
                if existing.get('fingerprint') != digest:
                    raise HTTPException(409, 'This creation request was already used for different samples. Start a new request.')
                result = existing.get('voice_import_result') or {}
                profiles = [store.find('profiles', identifier) for identifier in result.get('profile_ids', [])]
                references = [store.find('references', identifier) for identifier in result.get('reference_ids', [])]
                if not profiles or any(value is None for value in [*profiles, *references]):
                    raise HTTPException(409, 'A previously created voice or recording was removed. Refresh My Voices before retrying.')
                return {'profiles': deepcopy(profiles), 'references': [public_reference(row) for row in references],
                        'request_id': request_id, 'reused': True}
            from .voice_import_assessment import _saved
            _, saved_people, saved_candidates = _saved(store, record)
            if saved_candidates.intersection(selected_ids):
                raise HTTPException(409, 'Some selected recordings already belong to a saved voice. Refresh this import and select the remaining recordings.')
            existing_profiles = {}
            for persona in {row.get('persona_id') for row in record['candidates'] if row['id'] in selected_ids}:
                profile = _speaker_profile(store, record, persona, saved_people.get(persona, ()))
                if profile:
                    existing_profiles[persona] = deepcopy(profile)
        _check_selected_checkpoint(store, checkpoint_id)
        automated_ids = set()
        if automated_acceptance:
            # Reopen the real files and recompute qualification at the mutation
            # boundary; a saved/client assessment is never permission to publish.
            from .voice_import_assessment import assess_import
            automated_ids = set(assess_import(store, record).get('ready_ids', []))
            if any(identifier not in automated_ids for identifier in selected_ids):
                raise HTTPException(422, 'Automatic creation requires every selected sample to pass the current technical checks. Review the remaining samples first.')
        suggestions = delivery_suggestions(record)
        groups = {}
        checked = []
        for identifier in selected_ids:
            candidate, source, language, info = _candidate(store, record, identifier, suggestions=suggestions,
                publication=True, automated_ids=automated_ids, cancelled=cancelled)
            checked.append((candidate, source, language, info))
            groups.setdefault(candidate['persona_id'], []).append(len(checked) - 1)
        if any(len(indices) > 12 for indices in groups.values()):
            raise HTTPException(422, 'A voice can hold up to 12 recordings. Choose the best samples for each persona.')
        if len(groups) > 20:
            raise HTTPException(422, 'Create up to 20 persona voices in one request.')
        names, languages, primary_indices = {}, {}, {}
        personas = {row['id']: row.get('name', row['id']) for row in record.get('personas', [])}
        for persona, indices in groups.items():
            if persona in existing_profiles:
                profile = existing_profiles[persona]
                if len(profile_samples(profile)) + len(indices) > MAX_SAMPLES:
                    raise HTTPException(422, f'{profile["name"]} would exceed twelve recordings. Choose fewer takes or remove one in My Voices.')
                names[persona] = profile['name']
                continue
            name = (profile_names.get(persona) or personas.get(persona) or persona).strip()
            if not 1 <= len(name) <= 80 or any(ord(char) < 32 for char in name):
                raise HTTPException(422, 'Give each persona a readable voice name of up to 80 characters.')
            available = {checked[index][2] for index in indices}
            ranked = {}
            for index in indices:
                candidate = checked[index][0]
                priority = everyday_preference(candidate, suggestions[candidate['id']], allow_reviewed=not automated_acceptance)
                if priority is not None:
                    ranked[index] = priority
            default = training_language(default_languages.get(persona)) or checked[next(iter(ranked), indices[0])][2]
            if default not in available:
                raise HTTPException(422, 'Choose the default voice language from that persona’s selected recordings.')
            anchors = [index for index in ranked if checked[index][2] == default]
            if not anchors:
                raise HTTPException(422, f'Choose an Everyday recording in {default} for {name}. Listen to an ordinary speaking sample and confirm Neutral and Normal, or choose another range.')
            has_vocal = any(checked[index][0].get('vocal_reference') for index in indices)
            primary_indices[persona] = max(anchors, key=lambda index: (
                has_vocal and 3 <= checked[index][3]['duration'] <= 10.05, ranked[index]))
            names[persona], languages[persona] = name, default
        checkpoints = {code: checkpoint_id or _default_checkpoint(store, code)
                       for code in dict.fromkeys(languages.values())}
        created, references, profiles = [], [], []
        try:
            for candidate, source, language, info in checked:
                references.append(_save_take_file(store, record, candidate, source, language, info,
                                                  names[candidate['persona_id']], created, cancelled))
            for persona, indices in groups.items():
                has_vocal = any(checked[index][0].get('vocal_reference') for index in indices)
                if has_vocal:
                    # Directed speech chooses the first recording for each
                    # language/style, so put new vocal takes after short takes.
                    indices = sorted(indices, key=lambda index: bool(checked[index][0].get('vocal_reference')))
                samples = [{'reference_id': references[index]['id'], 'emotion': references[index]['emotion'],
                    'speech_type': references[index]['speech_type'], 'language_id': references[index]['language_id'],
                    'label': (f'Vocal swap · {checked[index][3]["duration"]:.1f}s' if checked[index][0].get('vocal_reference')
                              else f'{references[index]["language_id"]} · sample {position + 1}')}
                    for position, index in enumerate(indices)]
                if persona in existing_profiles:
                    profile = existing_profiles[persona]
                    updated = {**profile, 'samples': [*profile_samples(profile), *samples]}
                    profiles.append(_review_new_takes(store, updated, [references[i] for i in indices], cancelled))
                    continue
                primary_index = primary_indices[persona]
                fields = {'name': names[persona], 'reference_id': references[primary_index]['id'], 'checkpoint_id': checkpoints[languages[persona]],
                    'samples': samples, 'generation': {'language_id': languages[persona]}}
                if automated_acceptance or has_vocal:
                    # Style matching uses the first eligible recording in the
                    # saved order, so the speech anchor precedes a vocal take.
                    samples = fields['samples']
                    samples.insert(0, samples.pop(indices.index(primary_index)))
                validated = VoiceProfile.model_validate(fields).model_dump(exclude={'request_id'})
                profiles.append(_review_new_takes(store, {'id': new_id(), **validated}, [references[i] for i in indices], cancelled))
            # File preparation precedes the single metadata transaction. An
            # unrelated library write that finishes meanwhile is retained.
            with store.lock:
                previous_refs, previous_profiles = store.data['references'], store.data['profiles']
                if any(store.find('profiles', profile['id']) != profile for profile in existing_profiles.values()):
                    raise HTTPException(409, 'A saved voice changed while these recordings were prepared. Refresh and try again.')
                had_receipts = '_request_receipts' in store.data
                previous_receipts = store.data.get('_request_receipts', {})
                result = {'profile_ids': [row['id'] for row in profiles], 'reference_ids': [row['id'] for row in references]}
                try:
                    store.data['references'] = [*previous_refs, *references]
                    updates = {row['id']: row for row in profiles}
                    existing_ids = {row['id'] for row in previous_profiles}
                    store.data['profiles'] = [updates.get(row['id'], row) for row in previous_profiles] + [
                        row for row in profiles if row['id'] not in existing_ids]
                    store.data['_request_receipts'] = {**previous_receipts, receipt_key: {'fingerprint': digest,
                        'collection': 'profiles', 'resource_id': profiles[0]['id'], 'voice_import_result': result}}
                    store.save()
                except BaseException:
                    store.data['references'], store.data['profiles'] = previous_refs, previous_profiles
                    if had_receipts:
                        store.data['_request_receipts'] = previous_receipts
                    else:
                        store.data.pop('_request_receipts', None)
                    raise
            created.clear()
        except BaseException as error:
            for path in created:
                path.unlink(missing_ok=True)
            if isinstance(error, HTTPException):
                raise
            raise HTTPException(503, 'The voices could not be saved. Your previous recordings are kept; check free space and retry.') from error
    return {'profiles': deepcopy(profiles), 'references': [public_reference(row) for row in references],
            'request_id': request_id, 'reused': False}


def attach_style_take(store, record, payload):
    """Attach one explicitly heard performance to its own speaker's existing voice."""
    if not payload.reviewed or (payload.emotion, payload.speech_type) == ('neutral', 'normal'):
        raise HTTPException(422, 'Listen to the excerpt and confirm its alternate emotion or speech type.')
    candidate = next((row for row in record.get('candidates', []) if row['id'] == payload.candidate_id), None)
    if candidate is None:
        raise HTTPException(404, 'The chosen excerpt is no longer in this import.')
    reviewed = {**candidate, 'reviewed': True, 'emotion': payload.emotion, 'speech_type': payload.speech_type,
                'transcript': payload.transcript.strip(), 'language_id': payload.language_id}
    # Keep the original source and other candidates in the delivery comparison.
    # The confirmation applies only to this profile take, never the source review.
    suggestions = delivery_suggestions(record)
    candidate, source, language, info = _candidate(store, {**record, 'candidates': [reviewed]},
        payload.candidate_id, publication=True, suggestions=suggestions)
    if info['quality']['clipped_fraction'] >= .005:
        raise HTTPException(422, 'This recording clips. Choose a clearer take for this speaking style.')
    content_hash = hashlib.sha256(source.read_bytes()).hexdigest()
    def target():
        profile = store.find('profiles', payload.profile_id)
        if not profile:
            raise HTTPException(404, 'This saved voice was removed. Choose an existing voice from this speaker.')
        primary = store.find('references', profile['reference_id']) or {}
        provenance = primary.get('provenance') or {}
        primary_candidate = provenance.get('candidate_id')
        persona = provenance.get('persona_id') or next((row.get('persona_id') for row in record['candidates']
                                                        if row['id'] == primary_candidate), None)
        if (provenance.get('kind') != 'voice-import' or provenance.get('import_id') != record['id']
                or not persona or persona != candidate['persona_id']):
            raise HTTPException(422, 'Choose a saved voice from this speaker in this import.')
        if primary_candidate == candidate['id'] or provenance.get('content_sha256') == content_hash:
            raise HTTPException(422, 'That recording is already the default. Choose a different performance.')
        from .voice_samples import profile_samples, MAX_SAMPLES
        samples = profile_samples(profile)
        for sample in samples:
            reference = store.find('references', sample['reference_id']) or {}
            origin = reference.get('provenance') or {}
            if origin.get('import_id') == record['id'] and origin.get('candidate_id') == candidate['id'] and origin.get('content_sha256') == content_hash:
                if ((sample.get('emotion'), sample.get('speech_type'), reference.get('transcript'), sample.get('language_id'))
                        == (payload.emotion, payload.speech_type, reviewed['transcript'], language)):
                    return profile, samples, reference['id']
                raise HTTPException(409, 'This take already belongs to the profile. Edit its labels in My Voices.')
        if len(samples) >= MAX_SAMPLES:
            raise HTTPException(422, 'This voice already has twelve takes. Remove one in My Voices before adding another.')
        return profile, samples, None

    created = []
    try:
        with store.lock:
            profile, _, existing = target()
        if existing:
            return {'profile_id': profile['id'], 'reference_id': existing, 'reused': True}
        reference = _save_take_file(store, record, candidate, source, language, info, profile['name'], created)
        if reference['provenance']['content_sha256'] != content_hash:
            raise HTTPException(409, 'This recording changed while saving. Listen to the current take and try again.')
        measured = _review_new_takes(store, profile, [reference])
        with store.lock:
            profile, samples, existing = target()
            if existing:
                return {'profile_id': profile['id'], 'reference_id': existing, 'reused': True}
            if profile['reference_id'] != measured['reference_id']:
                raise HTTPException(409, 'The Everyday recording changed while checking this take. Refresh and try again.')
            from .voice_samples import EMOTIONS, SPEECH_TYPES
            label = f'{EMOTIONS[payload.emotion]} · {SPEECH_TYPES[payload.speech_type]}'
            sample = {'reference_id': reference['id'], 'emotion': payload.emotion, 'speech_type': payload.speech_type,
                      'language_id': language, 'label': label}
            profiles, references = store.data['profiles'], store.data['references']
            updated = {**profile, 'samples': [*samples, sample]}
            if reference['id'] in measured.get('pending_speaker_references', []):
                updated['pending_speaker_references'] = [*(profile.get('pending_speaker_references') or []), reference['id']]
            store.data['profiles'] = [updated if item['id'] == profile['id'] else item for item in profiles]
            store.data['references'] = [*references, reference]
            try:
                store.save()
            except BaseException:
                store.data['profiles'], store.data['references'] = profiles, references
                raise
        created.clear()
        return {'profile_id': profile['id'], 'reference_id': reference['id'], 'reused': False}
    except OSError as error:
        raise HTTPException(503, 'The take could not be saved. Check free space and try again.') from error
    finally:
        for path in created:
            path.unlink(missing_ok=True)


def _preview_controls(checkpoint_id, controls):
    if checkpoint_id == FISH_CHECKPOINT_ID:
        source = controls or {}
        return {**{key: source[key] for key in ('seed', 'language_id') if source.get(key) is not None},
                **({'normalize_text': True} if source.get('normalize_text') else {})}
    return controls


def _preview_settings(store, record, candidate, language, quality, default_language, checkpoint_id=None):
    _check_selected_checkpoint(store, checkpoint_id)
    if quality == 'quick':
        checkpoint = checkpoint_id or _default_checkpoint(store, language)
        controls = GenerationOptions(num_step=16, language_id=language).model_dump()
        return checkpoint, 1, _preview_controls(checkpoint, controls), None, None
    if quality != 'voice':
        raise HTTPException(422, 'Choose a quick test or voice generation settings.')
    from .voice_import_assessment import _saved
    with store.lock:
        _, people, _ = _saved(store, record)
        profile = _speaker_profile(store, record, candidate['persona_id'], people.get(candidate['persona_id'], ()))
        if profile:
            controls = deepcopy(profile.get('generation'))
            samples = {profile.get('reference_id'), *(s['reference_id'] for s in profile.get('samples', []))}
            known = next((r['id'] for r in store.data['references'] if r['id'] in samples
                          and (r.get('provenance') or {}).get('import_id') == record['id']
                          and r['provenance'].get('candidate_id') == candidate['id']), None)
            checkpoint = checkpoint_id or profile['checkpoint_id']
            return checkpoint, profile.get('speed', 1), _preview_controls(checkpoint, controls), profile['id'], known
    target = training_language(default_language) or language
    controls = GenerationOptions(language_id=target).model_dump()
    checkpoint = checkpoint_id or _default_checkpoint(store, target)
    return checkpoint, 1, _preview_controls(checkpoint, controls), None, None


async def preview_import(application, record, candidate_id, text, *, quality='quick', default_language=None,
                         seed=None, measure=False, checkpoint_id=None):
    cancelled = threading.Event()
    render = asyncio.create_task(_render_preview(application, record, candidate_id, text, quality, default_language,
                                                cancelled, seed, measure, checkpoint_id))
    try:
        return await asyncio.shield(render)
    except asyncio.CancelledError:
        cancelled.set()
        render.cancel()
        await asyncio.gather(render, return_exceptions=True)
        raise


async def _render_preview(application, record, candidate_id, text, quality, default_language, cancelled,
                          seed=None, measure=False, checkpoint_id=None):
    from .engine import private_reference_scope
    from .live_audio import discard_unpublished
    from .observability import operation
    from .speech_scheduler import require_training_idle, speech_admission
    store = application.state.store
    if not isinstance(text, str) or not 1 <= len(text.strip()) <= 500:
        raise HTTPException(422, 'Enter 1–500 characters for this private preview.')
    require_training_idle(store)
    candidate, source, language, info = await owned_thread(_candidate, store, record, candidate_id, cancelled=cancelled)
    checkpoint, speed, generation, profile_id, saved_reference = await owned_thread(
        _preview_settings, store, record, candidate, language, quality, default_language, checkpoint_id)
    if checkpoint == FISH_CHECKPOINT_ID:
        from .fish_readiness import runtime_readiness
        fish = await owned_thread(runtime_readiness, store, application.state.engine)
        if fish['readiness_state'] == 'low_memory':
            raise HTTPException(503, fish['memory_message'])
    if seed is not None:
        generation = {**(generation or {}), 'seed': seed}
    folder = _directory(store, record) / 'previews'
    folder.mkdir(parents=True, exist_ok=True)
    identifier = new_id()
    path = folder / (identifier + '.wav')
    result = None
    try:
        prepared = await owned_thread(_prepare_take, store, candidate, source, cancelled)
        # Keep the existing immutable, request-owned snapshot until native work
        # has joined, including cancellation. The cached prepared clip survives.
        shutil.copyfile(prepared['path'], path)
        if hashlib.sha256(path.read_bytes()).hexdigest() != prepared['normalization']['prepared_sha256']:
            raise HTTPException(409, 'The prepared sample changed before the voice test. Prepare it again and retry.')
        reference = {'id': saved_reference or identifier, **prepared, 'path': str(path), 'transcript': candidate['transcript'],
                     'language_id': language, 'duration': info['duration']}
        async with speech_admission(application.state):
            with operation(store, 'speech', 'Private imported voice preview'), private_reference_scope(reference):
                render_options = {'profile_id': profile_id} if saved_reference else {}
                native = asyncio.create_task(asyncio.to_thread(application.state.engine.synthesize,
                    text.strip(), reference['id'], checkpoint, speed, generation, cancelled=cancelled, align_words=False, **render_options))
                interrupted = False
                while True:
                    try:
                        result = await asyncio.shield(native)
                        break
                    except asyncio.CancelledError:
                        interrupted = True
                        cancelled.set()
                        if native.done():
                            try:
                                result = native.result()
                            except BaseException as error:
                                raise asyncio.CancelledError from error
                            break
                    except Exception:
                        if interrupted:
                            raise asyncio.CancelledError
                        raise
                if interrupted:
                    raise asyncio.CancelledError
        response = {**result, 'private': True, 'candidate_id': candidate_id, 'quality': quality, 'checkpoint_id': checkpoint,
                    'generation_steps': None if checkpoint == FISH_CHECKPOINT_ID else (generation or {}).get('num_step', GenerationOptions().num_step),
                    'reference_speaker_check': {key: value for key, value in prepared['speaker_check'].items()
                        if not key.startswith('_')} if prepared.get('speaker_check') else None,
                    'reference_normalization': prepared['normalization']}
        if measure:
            from .voice_import_preview_measurement import measure_import_preview
            response['measurement'] = await measure_import_preview(application.state.voice_import, folder,
                response, path, text.strip(), language, cancelled)
        return response
    except asyncio.CancelledError:
        discard_unpublished(store, result)
        raise
    finally:
        cancelled.set()
        path.unlink(missing_ok=True)

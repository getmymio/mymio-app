"""Multi-reference voice profiles and deterministic emotional-sample selection.

Labels describe the supplied recording, not an engine capability or a guarantee
that an emotion can be generated from a neutral reference.
"""
from copy import deepcopy
from pathlib import Path

from fastapi import HTTPException

from .schemas import GenerationOptions, SpeechTraits, VoiceProfile
from .storage import Store, new_id
from .request_receipts import RequestReceipt, fingerprint

EMOTIONS = {"neutral": "Neutral", "happy": "Happy", "sad": "Sad", "angry": "Angry",
            "excited": "Excited", "calm": "Calm", "tender": "Tender"}
SPEECH_TYPES = {"normal": "Normal", "whisper": "Whisper", "shout": "Shout",
                "narration": "Narration", "conversation": "Conversation", "chant": "Spoken chant"}
MAX_SAMPLES = 12


def options() -> dict:
    return {"emotions": [{"id": key, "name": name} for key, name in EMOTIONS.items()],
            "speech_types": [{"id": key, "name": name} for key, name in SPEECH_TYPES.items()],
            "max_samples": MAX_SAMPLES,
            "generation_defaults": GenerationOptions().model_dump(),
            "guidance": "Use recordings of the same speaker with exact transcripts. When no delivery or emotion matches, Mymio uses an Everyday take in the selected language if available, then the voice’s primary recording."}


def profile_samples(profile: dict) -> list[dict]:
    """Return explicit mappings plus the legacy primary neutral fallback."""
    samples = deepcopy(profile.get("samples", []))
    if not any(sample["reference_id"] == profile["reference_id"] for sample in samples):
        samples.append({"reference_id": profile["reference_id"], "emotion": "neutral", "speech_type": "normal", "label": "Primary recording"})
    return samples


def profile_with_reference_languages(store, profile):
    """Older saved profiles can carry their language only on the recording."""
    from .language_codes import speech_language_id
    samples = profile_samples(profile)
    missing = {sample['reference_id'] for sample in samples if not speech_language_id(sample.get('language_id'))}
    if missing:
        with store.lock:
            labels = {ref['id']: speech_language_id(ref.get('language_id') or ref.get('language'))
                      for ref in store.data.get('references', []) if ref.get('id') in missing}
        for sample in samples:
            if sample['reference_id'] in missing and labels.get(sample['reference_id']):
                sample['language_id'] = labels[sample['reference_id']]
    return {**profile, 'samples': samples}


def select_reference(profile: dict, emotion: str = "neutral", speech_type: str = "normal", language_id: str | None = None,
                     *, natural: bool = False) -> dict:
    if emotion not in EMOTIONS or speech_type not in SPEECH_TYPES:
        raise ValueError("Choose a supported emotion and speech type.")
    samples = profile_samples(profile)
    primary = profile['reference_id']
    pending = set(profile.get('pending_speaker_references') or [])
    samples = [take for take in samples if take['reference_id'] == primary or take['reference_id'] not in pending]
    everyday = next(sample for sample in samples if sample['reference_id'] == primary)
    if natural and everyday.get('emotion', 'neutral') == 'neutral' and everyday.get('speech_type', 'normal') == 'normal':
        # Natural uses the chosen default. Directed style matches keep the
        # operator's Earlier/Later order among matching takes.
        samples = [everyday, *(sample for sample in samples if sample is not everyday)]
    if language_id:
        from .alignment import profile_language
        target = profile_language({'language_id': language_id})
        matching = [sample for sample in samples if target and profile_language({'language_id': sample.get('language_id')}) == target]
        if natural and not matching:
            return {"reference_id": primary, "matched": False, "fallback": True, "match": "primary"}
        if matching:
            samples = matching
            # A language with only a chant, shout or sad take has no local
            # Everyday fallback. Keep the profile default for unmatched styles.
            primary = next((sample['reference_id'] for sample in samples
                            if sample.get('emotion', 'neutral') == 'neutral'
                            and sample.get('speech_type', 'normal') == 'normal'), primary)
    elif natural:
        return {"reference_id": primary, "matched": False, "fallback": True, "match": "primary"}
    exact = next((sample for sample in samples if sample.get("emotion", "neutral") == emotion and sample.get("speech_type", "normal") == speech_type), None)
    if exact:
        return {"reference_id": exact["reference_id"], "matched": True, "fallback": False, "match": "exact"}
    if emotion == 'neutral' and speech_type == 'normal':
        return {"reference_id": primary, "matched": False, "fallback": True, "match": "primary"}
    ordinary = {"normal", "conversation", "narration"}
    if speech_type in ordinary:
        emotional = next((sample for sample in samples if sample.get("emotion", "neutral") == emotion
                          and sample.get("speech_type", "normal") in ordinary), None)
        if emotional:
            return {"reference_id": emotional["reference_id"], "matched": False, "fallback": True, "match": "emotion"}
    # A neutral whisper/shout retains its intended delivery rather than silently
    # replacing it with an unrelated expressive recording.
    delivery = next((sample for sample in samples if sample.get("emotion", "neutral") == "neutral" and sample.get("speech_type", "normal") == speech_type), None)
    if delivery:
        return {"reference_id": delivery["reference_id"], "matched": False, "fallback": True, "match": "speech_type"}
    if speech_type == 'chant':
        performed = next((sample for sample in samples if sample.get('speech_type') == 'chant'), None)
        if performed:
            return {"reference_id": performed["reference_id"], "matched": False, "fallback": True, "match": "speech_type"}
    mood = next((sample for sample in samples if sample.get("emotion", "neutral") == emotion and sample.get("speech_type", "normal") == "normal"), None)
    if mood:
        return {"reference_id": mood["reference_id"], "matched": False, "fallback": True, "match": "emotion"}
    return {"reference_id": primary, "matched": False, "fallback": True, "match": "primary"}


def validate_profile(store: Store, payload: VoiceProfile, *, allow_pending=False) -> dict:
    from .reference_comparison import compare_takes, speech_absent
    value = payload.model_dump(exclude={'request_id'})
    if not payload.speech_traits or not payload.speech_traits.rules:
        value.pop('speech_traits', None)
    for sample in value['samples']:
        reference = store.find('references', sample['reference_id'])
        declared = sample.get('language_id')
        recorded = reference.get('language_id') if reference else None
        if declared and recorded and declared != recorded:
            raise HTTPException(422, 'A voice sample language must match its saved recording language.')
        if declared or recorded:
            from .training_checks import training_language
            sample['language_id'] = training_language(declared or recorded)
        else:
            sample.pop('language_id', None)
    identifiers = list(dict.fromkeys([payload.reference_id, *(sample.reference_id for sample in payload.samples)]))
    for identifier in identifiers:
        reference = store.find("references", identifier)
        if reference is None:
            raise HTTPException(422, "Choose an uploaded or recorded reference for every voice sample.")
        if not Path(reference.get("path", "")).is_file():
            raise HTTPException(422, "One of these voice recordings is missing. Record or upload it again before saving the profile.")
        if (reference.get('speaker_check') or {}).get('status') == 'multiple_speakers':
            raise HTTPException(422, 'This recording contains different voices. Choose one uninterrupted person speaking before saving this voice profile.')
        if speech_absent(reference.get('speaker_check') or {}):
            raise HTTPException(422, 'No speech was detected in one of these recordings. Choose a spoken take before saving this voice.')
        if len(identifiers) > 1 and not reference.get("transcript", "").strip():
            raise HTTPException(422, "Every recording in a multi-sample voice, including the primary, needs an exact transcript. Add it when recording or uploading the sample.")
    flagged = [row for row in compare_takes(store, payload.reference_id, identifiers) if row['status'] == 'needs_listening']
    approved = set(value.pop('speaker_confirmations', []))
    pending = [row['reference_id'] for row in flagged if row['binding'] not in approved]
    if pending and not allow_pending:
        raise HTTPException(422, 'These takes may contain different speakers. Compare them with the Everyday recording and confirm the same person, or remove the other take.')
    if pending:
        value['pending_speaker_references'] = pending
    confirmed = [row['binding'] for row in flagged if row['binding'] in approved]
    if confirmed:
        value['speaker_confirmations'] = confirmed
    return value


def save_reference(store: Store, value: dict) -> dict:
    """A failed upload metadata write cannot leave a missing-file library row."""
    with store.lock:
        previous = store.data["references"]
        try:
            store.data["references"] = [*previous, value]
            store.save()
        except Exception as error:
            store.data["references"] = previous
            raise HTTPException(503, "The recording could not be saved. Your earlier recordings are kept; check free space and try again.") from error
    return value


def profile_fingerprint(payload: VoiceProfile, identifier: str | None = None):
    if payload.request_id is None:
        return None
    return fingerprint({'method': 'PUT' if identifier is not None else 'POST', 'profile_id': identifier,
                        'fields': payload.model_dump(exclude={'request_id'}, exclude_unset=True)})


def save_profile(store: Store, payload: VoiceProfile, identifier: str | None = None, *, receipt=None, content_fingerprint=None) -> dict:
    """Preserve old clients' mapped samples and publish one atomic profile write."""
    if receipt is None:
        with RequestReceipt(store, 'profile', payload.request_id) as owned:
            digest = profile_fingerprint(payload, identifier)
            previous = owned.replay(digest)
            if previous is not None:
                return previous
            return save_profile(store, payload, identifier, receipt=owned, content_fingerprint=digest)
    with store.lock:
        current = store.find("profiles", identifier) if identifier else None
        if identifier and current is None:
            raise HTTPException(404, "Voice profile not found.")
        if current:
            preserved = {key: current.get(key, [] if key == "samples" else None)
                         for key in ("samples", "generation") if key not in payload.model_fields_set}
            if 'speaker_confirmations' not in payload.model_fields_set and current.get('speaker_confirmations'):
                preserved['speaker_confirmations'] = current['speaker_confirmations']
            if 'speech_traits' not in payload.model_fields_set and current.get('speech_traits'):
                samples = preserved.get('samples', [sample.model_dump() for sample in payload.samples])
                identifiers = {payload.reference_id, *(sample['reference_id'] for sample in samples)}
                traits = SpeechTraits.model_validate(current['speech_traits'])
                rules = []
                for rule in traits.rules:
                    if rule.reference_id is None or rule.reference_id in identifiers:
                        rules.append(rule)
                    elif rule.replacement or rule.kind in ('dysarthria', 'apraxia'):
                        rules.append(rule.model_copy(update={'reference_id': None}))
                preserved['speech_traits'] = traits.model_copy(update={'rules': rules})
            if preserved:
                payload = VoiceProfile.model_validate({**payload.model_dump(), **preserved})
        value = {"id": identifier or new_id(), **validate_profile(store, payload)}
        if current is None:
            primary = next((sample for sample in value['samples'] if sample['reference_id'] == payload.reference_id),
                           store.find('references', payload.reference_id))
            if primary.get('emotion', 'neutral') != 'neutral' or primary.get('speech_type', 'normal') != 'normal':
                raise HTTPException(422, 'Choose a Neutral, Normal recording for the Everyday default. Add other deliveries as extra takes.')
        return receipt.append('profiles', value, content_fingerprint, 'The voice profile could not be saved. Your previous profile and recordings are kept; check free space and retry.', replace_id=identifier if identifier else None)


def reference_in_use(store: Store, reference_id: str) -> bool:
    return any(profile.get("reference_id") == reference_id or any(sample.get("reference_id") == reference_id for sample in profile.get("samples", []))
               for profile in store.data["profiles"])

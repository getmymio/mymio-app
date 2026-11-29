"""Model-free dataset checks shared by the guided page and LoRA job admission.

Language labels use the pinned upstream language index. Recommendations here
are practical recording guidance, not an upstream quality guarantee.
"""
from __future__ import annotations

from collections import Counter, defaultdict
from pathlib import Path
import re
import unicodedata

from .catalog import CATALOG
from .language_codes import speech_language_id

LANGUAGE_CODES = frozenset(code for model in CATALOG for code in model.get("language_codes", []))


def training_language(value: str | None) -> str | None:
    if value is None or value == "":
        return None
    code = speech_language_id(value)
    if code is None:
        raise ValueError("Choose a supported OmniVoice language code, such as pl, en, de, fr, it, sv, or es.")
    return code


def transcript_key(text: str) -> tuple[str, ...]:
    return tuple(re.findall(r"\w+", unicodedata.normalize("NFC", text).casefold()))


def selected_training_samples(store, reference_ids: list[str], dataset_ids: list[str], language_id: str | None = None) -> list[dict]:
    from .alignment import profile_language
    from .storage import safe_id
    from .training_data import get_training_samples

    language_id = training_language(language_id)
    saved = {row['id']: row for row in store.data['references']}
    references = []
    for identifier in dict.fromkeys(reference_ids):
        safe_id(identifier)
        reference = saved.get(identifier)
        if reference is None:
            raise ValueError("One of the selected recordings no longer exists. Refresh the recording list.")
        references.append(reference)
    references.extend(get_training_samples(store, dataset_ids))
    references = list({reference["id"]: reference for reference in references}.values())
    unresolved = {row['id'] for row in references if not (row.get('language_id') or row.get('language'))}
    mappings, defaults = defaultdict(set), defaultdict(set)
    if unresolved:
        for profile in store.data['profiles']:
            used = {profile.get('reference_id')}
            for sample in profile.get('samples', []):
                key = sample['reference_id']
                used.add(key)
                if key in unresolved and sample.get('language_id'):
                    mappings[key].add(training_language(sample['language_id']))
            matching_ids = used & unresolved
            if matching_ids:
                hint = profile_language(profile)
                if hint:
                    for key in matching_ids:
                        defaults[key].add(hint)
    root = store.root.resolve()
    enriched = []
    for reference in references:
        path = Path(reference.get("path") or "").resolve()
        if not path.is_relative_to(root) or not path.is_file():
            raise ValueError("A selected recording is missing from this workspace. Import it again.")
        if reference.get('original_path'):
            original = Path(reference['original_path']).resolve()
            if not original.is_relative_to(root) or not original.is_file():
                raise ValueError('The original recording is missing from this workspace. Import it again.')
        label = reference.get("language_id") or reference.get('language')
        source = 'recording'
        conflict = []
        if not label:
            key = reference['id']
            hints = mappings.get(key) or defaults.get(key) or set()
            source = 'voice take' if mappings.get(key) else 'voice default'
            if len(hints) == 1:
                label = next(iter(hints))
            elif len(hints) > 1:
                source, conflict = 'conflicting voice labels', sorted(hints)
            else:
                label, source = language_id, 'session selection' if language_id else 'unspecified'
        enriched.append({**reference, "language_id": training_language(label), 'language_source': source,
                         **({'language_conflict': conflict} if conflict else {})})
    return enriched


def reserve_evaluation(samples, enabled):
    """Reserve every take of one sentence so duplicate readings cannot leak into training."""
    if not enabled:
        return samples, []
    groups = {}
    for sample in samples:
        words = transcript_key(sample.get("transcript") or "")
        if words:
            groups.setdefault(words, []).append(sample)
    if len(groups) < 4:
        raise ValueError("To reserve a test sentence, select four different transcribed sentences or turn off the reservation.")
    # Preserve as many training takes as possible. Make the choice stable if
    # the operator reorders their input between preflight and training.
    coverage = Counter(sample.get("language_id") for sample in samples)
    candidates = [key for key, takes in groups.items() if all(count < coverage[language]
                  for language, count in Counter(row.get("language_id") for row in takes).items())]
    if not candidates:
        raise ValueError("Add another sentence in a training language so it is still represented after reserving a test sentence.")
    key = min(candidates, key=lambda words: (len(groups[words]), words))
    test_ids = {sample["id"] for sample in groups[key]}
    return [sample for sample in samples if sample["id"] not in test_ids], groups[key]


def dataset_readiness(samples: list[dict], language_id: str | None = None, *, held=()) -> dict:
    from .training_data import inspect_wav, training_mono, original_quality
    from .reference_comparison import reference_speech_problem

    issues = []
    public = []
    texts = []
    duration = 0.0
    quality_warnings = 0
    for sample in samples:
        name = sample.get('name', 'A recording')
        speech_problem = reference_speech_problem(sample)
        if speech_problem == 'no_speech':
            issues.append({'severity': 'error', 'code': 'no_speech',
                           'message': f'{name} has no detected speech. Remove it or choose a spoken recording.'})
        elif speech_problem == 'multiple_speakers':
            issues.append({'severity': 'error', 'code': 'multiple_speakers',
                           'message': f'{name} contains more than one speaker. Replace it with a clean take of one voice.'})
        if sample.get('language_conflict'):
            issues.append({'severity':'error', 'code':'conflicting_language',
                'message':f"{sample.get('name', 'A recording')} has conflicting voice labels ({', '.join(sample['language_conflict'])}). Set its spoken language in My Voices, then check again."})
        transcript = sample.get("transcript") or ""
        key = transcript_key(transcript)
        if key:
            texts.append(key)
        else:
            issues.append({"severity": "error", "code": "missing_transcript", "message": f'{sample.get("name", "A recording")} needs its exact spoken transcript.'})
        actual_duration = 0.0
        quality = sample.get("quality")
        try:
            metadata = inspect_wav(Path(sample["path"]), include_quality=True)
            if metadata['duration'] > 30:
                raise ValueError("Long recordings need aligned clips of 0.3–30 seconds.")
            channel = None
            if metadata['channels'] == 2:
                _, _, channel = training_mono(Path(sample['path']))
            quality = metadata['quality']
            if sample.get('original_path') and Path(sample['original_path']).resolve() != Path(sample['path']).resolve():
                # Level correction cannot repair source distortion. Keep its
                # original clipping/noise warnings visible in training checks.
                quality = original_quality(Path(sample['original_path']))
            actual_duration = metadata["duration"]
            if channel and channel['method'] == 'single-channel':
                issues.append({'severity':'warning', 'code':'recovered_channel',
                    'message':f"{sample.get('name', 'A recording')} has opposing stereo channels. Training will use the {('left', 'right')[channel['channel']]} channel to preserve the voice."})
            duration += actual_duration
        except OSError:
            issues.append({"severity": "error", "code": "invalid_audio", "message": f'{sample.get("name", "A recording")}: This recording could not be read. Import it again or check its file permissions.'})
        except ValueError as error:
            issues.append({"severity": "error", "code": "invalid_audio", "message": f'{sample.get("name", "A recording")}: {error}'})
        if quality and quality.get("warnings"):
            quality_warnings += 1
        public.append({"id": sample["id"], "name": sample.get("name", "Recording"), "transcript": transcript,
                       "duration": actual_duration, "language_id": sample.get("language_id"),
                       "language_source": sample.get("language_source"),
                       **({"quality": quality} if quality else {})})
    counts = Counter(texts)
    distinct = len(counts)
    duplicates = sum(count - 1 for count in counts.values())
    if len(samples) < 3:
        issues.append({"severity": "error", "code": "too_few_clips", "message": "Select at least three transcribed recordings before starting a test run."})
    if len(samples) > 1000:
        issues.append({"severity": "error", "code": "too_many_clips", "message": "Select at most 1,000 recordings and dataset clips for one session."})
    if distinct < 3:
        issues.append({"severity": "error", "code": "too_few_distinct_transcripts", "message": "Training needs at least three different transcripts. Repeated takes of one sentence suit reference cloning; record varied sentences for fine-tuning."})
    if duplicates:
        issues.append({"severity": "warning", "code": "repeated_transcripts", "message": f"{duplicates} repeated transcript take(s) add little text variety. Include different words, sounds and sentence patterns."})
    if duration < 600:
        issues.append({"severity": "warning", "code": "short_dataset", "message": "Aim for 10–30 minutes of clean, varied speech as a practical starting point. A tiny set can test the workflow, but can overfit and is not a quality guarantee."})
    if quality_warnings:
        issues.append({"severity": "warning", "code": "audio_quality", "message": f"Review audio-quality warnings on {quality_warnings} clip(s), especially clipping or very quiet speech."})
    languages = sorted({sample["language_id"] for sample in samples if sample.get("language_id")})
    unknown = sum(not sample.get("language_id") for sample in samples)
    if unknown:
        issues.append({"severity": "warning", "code": "unlabelled_language", "message": f"{unknown} recording(s) have no language label. Choose the language you recorded; this labels the audio rather than translating it."})
    if language_id and any(code != language_id for code in languages):
        issues.append({"severity": "warning", "code": "mixed_languages", "message": "Some clips already carry a different language label. Their explicit labels are preserved; the chosen language only fills missing labels."})
    if held:
        checks = dataset_readiness(held, language_id)
        for issue in checks['issues']:
            if issue['code'] in ('invalid_audio', 'missing_transcript', 'conflicting_language', 'no_speech', 'multiple_speakers'):
                issues.append({**issue, 'message': 'Reserved evaluation recording — ' + issue['message']})
    return {"ready": not any(issue["severity"] == "error" for issue in issues), "clip_count": len(samples),
            "distinct_transcripts": distinct, "duration_seconds": round(duration, 3), "duplicate_transcripts": duplicates,
            "language_ids": languages, "unknown_language_count": unknown, "issues": issues, "samples": public}

"""Recover a bounded cloning take from an already retained speaker passage."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import tempfile

from fastapi import HTTPException

from .audio_hardware import threads_for
from .reference_speaker_check import check_reference_speakers
from .storage import new_id
from .voice_import_assessment import assess_import
from .voice_import_pcm import channel_policy
from .voice_import_source import atomic_json, cut_wav, pcm_quality, run_process


def recover_excerpt(manager, identifier, passage_id, payload, cancel):
    signature = hashlib.sha256(json.dumps(payload.model_dump(exclude={'revision', 'request_id'}), sort_keys=True).encode()).hexdigest()
    with manager.lock:
        record = manager.record(identifier)
        for row in record.get('candidates', []):
            if row.get('_excerpt_request_id') == payload.request_id:
                if row.get('passage_id') != passage_id or row.get('_excerpt_signature') != signature:
                    raise HTTPException(409, 'This excerpt request was already used with different choices.')
                return record
        if record.get('status') != 'complete' or identifier in manager.publishing or payload.revision != record['revision']:
            raise HTTPException(409, 'Refresh the completed import before choosing an excerpt.')
        from .voice_import import MAX_CANDIDATES
        if len(record.get('candidates', [])) >= MAX_CANDIDATES:
            raise HTTPException(409, 'This import already has the maximum number of excerpts.')
        passage = next((p for p in record['passages'] if p['id'] == passage_id), None)
        if not passage or not (.3 <= payload.end - payload.start <= 30 and
                passage['start'] <= payload.start < payload.end <= passage['end']+.000001):
            raise HTTPException(422, 'Choose 0.3 to 30 seconds inside this retained passage.')
        blocked = [*record.get('overlaps', []), *(e for e in record.get('events', []) if e.get('status') in ('mixed','contaminated'))]
        if any(payload.start < e['end'] and e['start'] < payload.end for e in blocked):
            raise HTTPException(422, 'Choose one uninterrupted speaker outside background sound and overlapping voices.')
        manager.previewing[identifier] = manager.previewing.get(identifier, 0) + 1
    try:
        folder = manager.folder(identifier)
        with tempfile.TemporaryDirectory(dir=folder, prefix='excerpt-') as tmp:
            staging = Path(tmp)
            clip = staging / 'excerpt.wav'
            channels = record.get('channel_analysis') or {}
            selected = channels.get('channel') if channels.get('method') == 'single-channel' else None
            policy = channel_policy(channels)
            source_options = {'channel_policy': policy} if policy else {}
            start, end = cut_wav(record['master_path'], clip, payload.start, payload.end, channel=selected)
            transcript = payload.transcript.strip()
            language = payload.language_id
            receipt = None
            language_conflict = False
            if payload.retry_transcription:
                request_file, result_file = staging / 'request.json', staging / 'result.json'
                options = {**record['options'], 'cpu_threads': threads_for(manager.store, import_limit=record['options'].get('cpu_threads', 2))}
                atomic_json(request_file, {'action':'transcribe_excerpt', 'options':options, 'store_root':str(manager.store.root),
                    'source_path':str(clip), 'language':language, **source_options})
                run_process([str(manager.python()), '-X', 'utf8', '-m', 'mymio_heart.voice_import_worker',
                    '--request', str(request_file), '--output', str(result_file)], timeout=120, cancel=cancel,
                    cwd=Path(__file__).resolve().parents[2])
                receipt = json.loads(result_file.read_text('utf-8'))
                transcript = receipt['text']
                from .voice_import_analysis import _recognized_language_conflict
                language_conflict = _recognized_language_conflict(language, receipt)
                if language_conflict or receipt.get('language_mixed') or receipt.get('language_possible_switch'):
                    language = None
                elif not language and receipt.get('language_confidence', 0) >= record['options'].get('language_confidence', .65):
                    language = receipt.get('detected_language')
            purity = check_reference_speakers(manager.store, clip, required=True, cancelled=cancel, **source_options)
            candidate_id = new_id()
            destination = folder / 'clips' / (candidate_id + '.wav')
            person = passage.get('persona_id') or passage.get('speaker_id')
            candidate = {'id':candidate_id, 'passage_id':passage_id, 'recovered_from_passage':True, 'start':start, 'end':end, 'duration':end-start,
                'source_start':record['source_offset']+start, 'source_end':record['source_offset']+end,
                'parent_start':passage['start'], 'parent_end':passage['end'], 'persona_id':person, 'speaker_id':person,
                'transcript':transcript, 'language_id':language, 'speaker_purity':purity,
                'transcript_source':'excerpt recognition' if payload.retry_transcription else 'manual entry',
                'reasons':['Listen to this excerpt and confirm its speaker, words and language.'],
                'classification':'needs_review', '_original_classification':'needs_review', 'variant':'original',
                'emotion':'neutral','speech_type':'normal','quality':pcm_quality(clip), 'selected':False, 'reviewed':False,
                '_automated_evidence_stale':True, '_excerpt_request_id':payload.request_id, '_excerpt_signature':signature,
                'path':str(destination), 'channel_analysis':channels,
                'audio_url':f'/api/voice-import/imports/{identifier}/audio?kind=candidate&id={candidate_id}'}
            if receipt is not None:
                candidate.update(recognition_model='whisper-' + record['options'].get('asr_model','base'),
                                 requested_language=payload.language_id or 'auto', requested_language_conflict=language_conflict,
                                 detected_language=receipt.get('detected_language'), recognition_language=receipt.get('recognition_language'),
                                 language_confidence=receipt.get('language_confidence'),
                                 language_mixed=bool(receipt.get('language_mixed')),
                                 language_possible_switch=bool(receipt.get('language_possible_switch')),
                                 language_probabilities=receipt.get('language_probabilities', []),
                                 language_spans=[{**span, 'start':start+span['start'], 'end':start+span['end']}
                                                 for span in receipt.get('language_spans', [])],
                                 words=[{**word,'start':start+word['start'],'end':start+word['end']}
                                        for word in receipt['words']])
                if receipt.get('transcription_recovery'):
                    candidate['transcription_recovery'] = receipt['transcription_recovery']
            with manager.lock:
                current = manager.record(identifier)
                if cancel.is_set() or current['revision'] != payload.revision or identifier in manager.publishing or current['status'] != 'complete':
                    raise HTTPException(409, 'The import changed before this excerpt was saved. Refresh and try again.')
                if person and not any(p['id']==person for p in current['personas']):
                    current['personas'].append({'id':person,'name':f'Persona {len(current["personas"])+1}'})
                destination.parent.mkdir(parents=True, exist_ok=True)
                clip.replace(destination)
                try:
                    current['candidates'].append(candidate)
                    current['revision'] += 1
                    current['assessment'] = assess_import(manager.store, current)
                    manager.save(current)
                except BaseException:
                    destination.unlink(missing_ok=True)
                    raise
                manager.log(identifier, 'passage_excerpt_added', 'Review recovered excerpt',
                            'A retained passage excerpt was added for listening review.',
                            details={'passage_id':passage_id, 'candidate_id':candidate_id, 'start':start, 'end':end,
                                     'transcript_source':candidate['transcript_source']})
                return current
    finally:
        with manager.lock:
            manager.previewing[identifier] -= 1

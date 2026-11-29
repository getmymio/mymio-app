"""Optional noise reduction on a short, retained source range."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import shutil
import wave

from fastapi import HTTPException

from .observability import get_observer
from .storage import new_id
from .voice_import_source import contained, cut_wav, now, reusable_master, unverified_youtube_range


def queue_cleanup(manager, identifier, payload):
    from .voice_import import ACTIVE, MAX_IMPORTS
    if manager.closed:
        raise HTTPException(503, 'Mymio is stopping. Try this cleanup after restarting.')
    signature = hashlib.sha256(json.dumps(
        {'cleanup_parent': identifier, **payload.model_dump(exclude={'request_id'})}, sort_keys=True,
    ).encode('utf-8')).hexdigest()
    with manager.lock:
        records = manager.listing()
        previous = next((row for row in records if row.get('request_id') == payload.request_id), None)
        if previous is not None:
            if previous.get('_signature') != signature:
                raise HTTPException(409, 'This cleanup request was already used for a different source range.')
            return previous
        parent = manager.record(identifier)
        if parent['revision'] != payload.revision:
            raise HTTPException(409, 'The saved analysis has changed. Refresh it and try again.')
        if (parent['status'] != 'complete' or parent.get('candidates') or parent.get('source_cleanup')
                or not parent.get('master_path') or not parent.get('sha256') or unverified_youtube_range(parent)):
            raise HTTPException(409, 'Use noise cleanup on a completed original import with no samples and verified source audio.')
        offset = parent['source_offset']
        start, end = payload.start - offset, payload.end - offset
        if start < -1e-9 or end > parent['duration'] + 1e-9:
            raise HTTPException(422, 'Choose a range inside this saved recording.')
        hard_regions = [*parent.get('overlaps', []), *(row for row in parent.get('events', [])
                        if row.get('kind') == 'crowd' and row.get('status') == 'mixed' and row.get('score', .55) >= .55)]
        if any(max(start, row['start']) < min(end, row['end']) - .001 for row in hard_regions):
            raise HTTPException(422, 'This range includes overlapping voices or a crowd. Choose a range with one speaker; noise cleanup cannot separate people.')
        manager._ready(parent['options'], enhancement=True)
        source = parent['source']
        space = manager.working_set({**source, 'kind': 'upload'}, end - start)
        if shutil.disk_usage(manager.store.root).free < space:
            raise HTTPException(507, 'Free some working space before running cleanup. The saved recording is kept.')
        if sum(row['status'] in ACTIVE for row in records) >= 4 or len(records) >= MAX_IMPORTS:
            raise HTTPException(409, 'Finish a queued job or remove an unused import before starting this cleanup.')
        child = new_id()
        record = {
            'id': child, 'job_id': new_id(), 'source_id': parent['source_id'], 'source': source,
            'request_id': payload.request_id, '_signature': signature, 'options': parent['options'],
            'start': payload.start, 'end': payload.end, 'source_offset': payload.start,
            'status': 'queued', 'stage': 'Waiting', 'progress': None, 'eta_seconds': None,
            'message': 'Waiting to clean up and check the selected range.', 'created_at': now(), 'revision': 0,
            'personas': [], 'passages': [], 'gaps': [], 'candidates': [], 'events': [], 'overlaps': [], 'waveform': [], 'warnings': [],
            'source_cleanup': {'parent_import_id': identifier, 'parent_master_sha256': parent['sha256'], 'model_id': 'dpdfnet'},
            '_directory': str(manager.folder(child).resolve()),
        }
        observer = get_observer(manager.store)
        record['operation_id'] = observer.start('import', 'Source range noise cleanup', status='queued', stage='Waiting')
        try:
            manager.save(record)
            manager._job(record, create=True)
        except OSError as error:
            (manager.folder(child) / 'import.json').unlink(missing_ok=True)
            observer.finish(record['operation_id'], 'failed', details={'reason_code': 'import_not_saved'})
            raise HTTPException(503, 'The cleanup job could not be saved. The original import is kept.') from error
        manager._launch(child, action='recover_cleanup')
        return record


def prepare_input(manager, record, cancelled):
    receipt = record['source_cleanup']
    destination = manager.folder(record['id']) / 'original.wav'
    if receipt.get('original_sha256') and destination.is_file():
        if hashlib.sha256(destination.read_bytes()).hexdigest() != receipt['original_sha256']:
            raise ValueError('The saved original audio for this cleanup has changed. Start again from the source import.')
        return destination
    parent = manager.record(receipt['parent_import_id'])
    if (parent.get('sha256') != receipt['parent_master_sha256']
            or not reusable_master(parent, manager.folder(parent['id']), cancelled)):
        raise ValueError('The saved source audio could not be verified. Import the original range again before trying cleanup.')
    source = contained(manager.folder(parent['id']), parent['master_path'])
    offset = parent['source_offset']
    first, last = cut_wav(source, destination, max(0., record['start'] - offset), record['end'] - offset)
    record.update(start=offset + first, end=offset + last, source_offset=offset + first, duration=last - first,
                  original_path=str(destination.resolve()))
    receipt['original_sha256'] = hashlib.sha256(destination.read_bytes()).hexdigest()
    receipt['original_url'] = f'/api/voice-import/imports/{record["id"]}/audio?kind=original'
    return destination


def apply_result(record, result, destination):
    from .voice_import import public

    cleaned = result['source_cleanup']
    if cleaned.get('timestamp_mapping_verified') is not True:
        raise ValueError('Cleanup could not verify the original timing. Try a clearer recording.')
    with wave.open(str(destination), 'rb') as stream:
        duration = stream.getnframes() / stream.getframerate()
    if abs(duration - (record['end'] - record['start'])) > .002:
        raise ValueError('Cleanup changed the duration of the selected source. Try a clearer recording.')
    digest = hashlib.sha256(Path(destination).read_bytes()).hexdigest()
    record.update(master_path=str(destination.resolve()), duration=duration, sha256=digest,
                  acquisition={'strategy': 'local-source-cleanup', 'range_origin': 'source-pts',
                               'audio_range': [record['start'], record['end']]})
    record['source_cleanup']['cleanup'] = public(cleaned)
    note = 'Recovered from a cleaned copy. Compare it with the original and check the spoken words before creating a voice.'
    record['warnings'].extend(cleaned['warnings'])
    for row in result['candidates']:
        if row['status'] not in ('mixed', 'contaminated'):
            row['status'] = 'needs_review'
        row.update(recommended=False, selected=False, source_cleanup=True)
        evidence = row['analysis_evidence']
        evidence.update(requires_review=True, only_voice_effects_review=False)
        evidence['flags'].append({'code': 'source_cleanup_review', 'reason': note})
        row['reasons'].append(note)

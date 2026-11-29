"""Build a small support report from technical fields of a media import."""
from __future__ import annotations

import io
import json
import math
import re
from zipfile import ZipFile, ZIP_DEFLATED


def diagnostic_archive(manager, identifier):
    with manager.lock:
        record = manager.record(identifier)
        events = manager.logs(identifier, limit=300)
        folder = manager.folder(identifier) / 'diagnostics'
        statuses = {}
        for path in sorted(folder.glob('*.txt'))[:12]:
            if path.is_symlink() or not re.fullmatch(r'(last-failure|download-attempt-\d+)\.txt', path.name):
                continue
            with path.open('rb') as source:
                source.seek(max(0, path.stat().st_size-32768))
                tail = source.read(32768).decode('utf-8', 'replace')
            codes = sorted(set(re.findall(r'(?i)\bHTTP(?:/\d(?:\.\d)?)?\s+(?:Error\s+)?([1-5]\d\d)\b', tail)))
            statuses[path.name] = '\n'.join(f'HTTP {code}' for code in codes) or 'No HTTP status recorded.'
    def numbers(row, fields):
        return {k: row[k] for k in fields if type(row.get(k)) in (float, int) and math.isfinite(row[k])}
    def code(value):
        return value if isinstance(value, str) and re.fullmatch(r'[a-z][a-z0-9_-]{0,63}', value) else None
    options = record.get('options') or {}
    processing = record.get('processing') or {}
    report = {'version': 1, 'status': code(record.get('status')),
              'source_kind': code((record.get('source') or {}).get('kind')),
              'failure_code': code((record.get('failure') or {}).get('reason_code')),
              'asr_model': code(options.get('asr_model')),
              'cpu_threads': numbers(options, ['cpu_threads']).get('cpu_threads'),
              'processing': {'device': code(processing.get('device')), **numbers(processing, ('cpu_thread_limit',))},
              'counts': {k: len(record.get(k) or []) for k in ('candidates', 'passages', 'personas', 'overlaps')},
              'timings_seconds': numbers(record.get('timings') or {},
                  ('total', 'speech', 'speakers', 'events', 'transcription', 'speaker_purity', 'finalist_transcription', 'delivery', 'cleanup')),
              **numbers(record, ('duration','eta_seconds','progress'))}
    history = [{'timestamp': str(row.get('timestamp', ''))[:32], 'event': code(row.get('event')),
                **numbers(row.get('details') or {}, ('progress','eta_seconds','duration','ready_count'))}
               for row in events]
    stream = io.BytesIO()
    with ZipFile(stream, 'w', compression=ZIP_DEFLATED) as archive:
        archive.writestr('diagnostics.json', json.dumps(report, indent=2))
        archive.writestr('stage-log.json', json.dumps(history, indent=2))
        for name, summary in statuses.items():
            archive.writestr('diagnostics/'+name, summary)
    return stream.getvalue()

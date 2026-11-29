"""Retention of recomputable recognizer receipts. Source audio lives elsewhere."""
from pathlib import Path
import re
import shutil
import time

CACHE_BYTES = 256 * 1024 * 1024
CACHE_MAX_AGE = 30 * 24 * 3600


def trim_analysis_cache(import_root, records, *, removed=None, clear_unused=False, budget=CACHE_BYTES, max_age=CACHE_MAX_AGE):
    root = Path(import_root).resolve()
    cache = root / 'cache'
    if not cache.is_dir() or cache.resolve() != cache:
        return 0

    def digests(record):
        return {record.get('sha256'), record.get('source_sha256')} - {None}

    owners, active = set(), set()
    for rec in records:
        owners.update(digests(rec))
        if rec.get('status') in ('running','queued','cancelling'):
            active.update(digests(rec))
    released = digests(removed) - owners if removed else set()
    entries = []
    count = 0
    for folder in cache.iterdir():
        if not re.fullmatch('[0-9a-f]{64}', folder.name) or folder.resolve() != folder or not folder.is_dir():
            continue
        if folder.name in released or (clear_unused and folder.name not in owners):
            shutil.rmtree(folder)
            count += 1
        elif not clear_unused and folder.name not in active:
            files = [p.stat() for p in folder.iterdir() if p.is_file() and not p.is_symlink()]
            entries.append((max((s.st_mtime for s in files), default=folder.stat().st_mtime),
                            sum(s.st_size for s in files), folder))
    total = sum(size for _, size, _ in entries)
    cutoff = time.time() - max_age
    for modified, size, folder in sorted(entries):
        if total <= budget and modified >= cutoff:
            break
        shutil.rmtree(folder)
        count += 1
        total -= size
    return count

"""Read finished Studio videos without drafting them. Keep selected files in the archive."""
from datetime import datetime, timezone
from functools import lru_cache
import hashlib
from pathlib import Path
import re
import shutil
import tempfile

from fastapi import HTTPException

from . import studio_clip_archive as archive, studio_video as video
from .studio_episode_exports import IDENTIFIER, VIDEO_FILES, completed_export
from .voice_import_files import atomic_json


def _filename(value):
    return (value or '').replace('\\', '/').split('/')[-1]


def _properties(path):
    try:
        info = video.inspect_source(path)
    except (ValueError, TimeoutError, OSError):
        raise HTTPException(400, 'Choose a readable MP4 with a video track, up to four hours and 8K.') from None
    width, height = info['width'], info['height']
    layout = 'square' if width == height else 'vertical' if height > width else 'landscape'
    return info['duration'], layout


@lru_cache(maxsize=512)
def _voiceover_properties(path, modified, size):
    # Older voiceover jobs only saved a URL. Probe once per file version.
    return _properties(path)


def _edit(store, job, variant):
    identifier = job['id']
    key = hashlib.sha256(f'edit/{identifier}/{variant}'.encode()).hexdigest()[:32]
    info = dict(id=key, edit_id=identifier, variant=variant, srt_url=None)
    captions = None
    if job.get('kind') == 'video_export':
        root = store.root/'video'
        path = root/identifier/'export.mp4'
        if variant != 'video' or job.get('status') != 'complete' or not archive._regular(path, root):
            raise HTTPException(404, 'This voiceover export is unavailable.')
        stat = path.stat()
        duration, layout = _voiceover_properties(path, stat.st_mtime_ns, stat.st_size)
        info.update(kind='voiceover', title='Studio voiceover', source_name='Studio voiceover',
                    mp4_url=f'/api/studio/exports/{identifier}')
    else:
        saved, path, duration = completed_export(store, identifier, variant)
        spec = saved['result']
        layout = spec.get('format') or 'source'
        if variant == 'vertical':
            layout = 'vertical'
        elif layout == 'channel_pair':
            layout = 'landscape'
        base = f'{video.BASE}/exports/{identifier}/'
        info.update(kind='edit', title='Studio edit', source_name=_filename(spec.get('source_name')) or 'Studio edit',
                    source_id=saved.get('source_id'), mp4_url=base+variant)
        if archive._regular(path.parent/'captions.srt', path.parent):
            info['srt_url'] = base+'captions'
            captions = path.parent/'captions.srt'
    created = job.get('created_at') or datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat()
    info.update(duration=duration, format=layout, created_at=created)
    return info, path, captions


def _edits(store):
    with store.lock:
        jobs = [job for job in store.data['jobs'] if job.get('status') == 'complete'
                and job.get('kind') in ('studio_video_export', 'video_export')]
    for job in jobs:
        if not IDENTIFIER.fullmatch(job.get('id') or ''):
            continue
        for variant in (VIDEO_FILES if job['kind'] == 'studio_video_export' else ('video',)):
            try:
                yield _edit(store, job, variant)
            except (HTTPException, OSError):
                continue  # A missing variant must not hide the rest of the library.


def catalog(store, rows):
    archive.recover_legacy(store)
    pinned = {item['id']: item for item in archive._entries(store)}
    duplicates = {key: row['id'] for row in rows for key in row.get('duplicate_ids', ())}
    result = {}
    for row in rows:
        key = row['id']
        saved = pinned.get(key)
        result[key] = dict(row, kind=row.get('kind', 'clip'), missing=saved is None,
                           srt_url=saved['srt_url'] if saved else None)
    for key, item in pinned.items():
        if key not in result and key not in duplicates and item.get('kind', 'clip') == 'clip':
            result[key] = dict(item, kind='clip', status='available', missing=False)
    for item, _, _ in _edits(store):
        key = item['id']
        if key in duplicates:
            pinned.setdefault(key, item)
        elif key not in result:
            result[key] = dict(item, status='available', missing=False)
    # Editor handoffs use the original job and variant, even after its MP4 was deduplicated.
    aliases = []
    for key, canonical in duplicates.items():
        source = pinned.get(key)
        if source and source.get('edit_id') and key not in result:
            aliases.append(dict(edit_id=source['edit_id'], variant=source['variant'], id=canonical))
    items = sorted(result.values(), key=lambda row: (row['created_at'], row['id']), reverse=True)
    return dict(items=items, aliases=aliases)


def preserve_edit(store, identifier, variant):
    job = store.find('jobs', identifier)
    if not job:
        raise HTTPException(404, 'Choose a finished Studio export.')
    info, path, captions = _edit(store, job, variant)
    archive.preserve(archive._root(store)/info['id'], path, info, captions)
    return info['id']


def _matches(path, size, digest):
    try:
        if path.stat().st_size == size:
            with path.open('rb') as file:
                return hashlib.file_digest(file, 'sha256').hexdigest() == digest
    except OSError:
        pass
    return False


def _existing(store, size, digest):
    # Only compare same-sized files during explicit import, never during a refresh.
    archive.recover_legacy(store)
    root = archive._root(store)
    for item in archive._entries(store):
        if _matches(root/item['id']/'clip.mp4', size, digest):
            return item['id']
    for item, path, captions in _edits(store):
        if _matches(path, size, digest):
            archive.preserve(root/item['id'], path, item, captions)
            return item['id']
    return None


def _install_missing(source, target):
    try:
        target.hardlink_to(source)
        return
    except FileExistsError:
        raise
    except OSError:
        pass
    # Exclusive creation also protects against simultaneous restores on volumes without links.
    destination = target.open('xb')
    try:
        with destination, source.open('rb') as media:
            shutil.copyfileobj(media, destination, 1024 * 1024)
    except OSError:
        target.unlink(missing_ok=True)
        raise


def _restore(store, ready, row, size):
    """Restore verified bytes to their original ID without changing a review or receipt."""
    root = archive._root(store)
    target = video.directory(store, 'clip-exports', row['id'])
    conflict = HTTPException(409, 'The saved video conflicts with this file. No files were replaced.')
    if target.resolve() != target:
        raise conflict
    fields = ('title', 'source_name', 'created_at', 'duration', 'format', 'kind', 'source_id', 'edit_id', 'variant')
    if not target.exists():
        atomic_json(ready/'export.json', {field: row[field] for field in fields if field in row})
        archive.install(ready, target)
        if not ready.exists():
            return
    info = archive._read(target/'export.json', root)
    if any(info.get(field) != row.get(field) for field in ('source_name', 'created_at', 'duration', 'format')):
        raise conflict
    path = target/'clip.mp4'
    if not path.exists() and not path.is_symlink():
        try:
            _install_missing(ready/'clip.mp4', path)
            return
        except FileExistsError:
            pass
        except OSError:
            raise HTTPException(507, 'Studio could not restore this video. Check free space and retry.') from None
    if not archive._regular(path, root) or not _matches(path, size, row['digest']):
        raise conflict


def preserve_import(store, upload, rows):
    name = _filename(upload.filename)
    if Path(name).suffix.lower() != '.mp4' or len(name) > 250 or any(ord(c) < 32 for c in name):
        raise HTTPException(400, 'Choose an MP4 file.')
    if (upload.size or 0) > video.MAX_BYTES:
        raise HTTPException(413, 'Choose an MP4 up to 2 GB.')
    root = archive._root(store)
    root.mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(root).free < (upload.size or 0) + 32 * 1024 ** 2:
        raise HTTPException(507, 'Studio needs more space to keep this video.')
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        ready = Path(tmp)/'ready'
        ready.mkdir()
        path = ready/'clip.mp4'
        total, fingerprint = 0, hashlib.sha256()
        with path.open('wb') as output:
            while chunk := upload.file.read(1024 * 1024):
                total += len(chunk)
                if total > video.MAX_BYTES:
                    raise HTTPException(413, 'Choose an MP4 up to 2 GB.')
                fingerprint.update(chunk)
                output.write(chunk)
        # The general Studio probe also accepts QuickTime, Matroska and WebM.
        with path.open('rb') as file:
            if not re.match(rb'(?s)^.{4}ftyp(?:iso.|mp4.|avc1|M4V |dash|MSNV|cmf.)', file.read(12)):
                raise HTTPException(400, 'Choose a finished MP4 video.')
        duration, layout = _properties(path)
        digest = fingerprint.hexdigest()
        for row in rows:
            if row['digest'] == digest:
                _restore(store, ready, row, total)
                return row['id'], digest
        key = _existing(store, total, digest)
        if not key:
            key = digest[:32]
            info = dict(kind='local', title='Local video', source_name=name, duration=duration, format=layout,
                        created_at=datetime.now(timezone.utc).isoformat())
            atomic_json(ready/'export.json', info)
            archive.install(ready, root/key)
        return key, digest

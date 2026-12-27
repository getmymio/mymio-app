"""Immutable Clip Farm exports, independent of the original recording and review."""
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import shutil
import tempfile
import threading
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse

from . import studio_video as video
from .studio_clip_render import ClipRender
from .studio_video_media import inspect_source
from .voice_import_files import atomic_json


BASE = video.BASE + '/clip-exports'
router = APIRouter(prefix=BASE, tags=['Studio Clip Farm'])
_ID = re.compile('[a-f0-9]{32}')
_RECOVERY = threading.Lock()


def _root(store):
    return store.root/'studio-video'/'clip-exports'


def _regular(path: Path, root: Path):
    return path.is_file() and not path.is_symlink() and path.resolve().is_relative_to(root)


def _read(path: Path, root: Path):
    try:
        if _regular(path, root):
            value = json.loads(path.read_text('utf-8'))
            if isinstance(value, dict):
                return value
    except (OSError, ValueError):
        pass
    return {}


def _target(store, media):
    # A job never rewrites its output. Re-indexing an old job must not fork a new version.
    key = hashlib.sha256(f'{media.parent.name}/{media.stem}'.encode()).hexdigest()[:32]
    return video.directory(store, 'clip-exports', key)


def save_export(store, media, source, title, layout, duration, *, interval=None):
    target = _target(store, media)
    if target.is_dir():
        return
    folder = media.parents[3]
    if not _regular(media, store.root/'studio-video'/'sources'):
        raise OSError('Missing Clip Farm export')
    twitch = source.get('twitch_clip')
    info = dict(source_id=folder.name, source_name=Path(source['name']).name, title=title,
                twitch_clip_id=twitch.get('id') if isinstance(twitch, dict) else None,
                created_at=datetime.fromtimestamp(media.stat().st_mtime, timezone.utc).isoformat(),
                format=layout, duration=round(duration, 3))
    if interval:
        info['moment'] = location(source, *interval)
    srt = media.with_suffix('.srt')
    preserve(target, media, info, srt if _regular(srt, folder) else None)


def preserve(target, media, info, srt=None):
    """Publish a complete, immutable MP4 and optional sidecar as one directory."""
    if target.is_dir():
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        ready = Path(tmp)/'ready'
        ready.mkdir()
        for path in ([media, srt] if srt else [media]):
            destination = ready/('clip'+path.suffix)
            try:
                destination.hardlink_to(path)
            except OSError:
                shutil.copyfile(path, destination)
        atomic_json(ready/'export.json', info)
        install(ready, target)


def install(ready, target):
    try:
        ready.rename(target)
    except OSError:
        if not target.is_dir():
            raise  # A simultaneous request may already have preserved this video.


def location(source, start, end):
    """Keep repeated downloads of one moment on the same absolute timeline."""
    twitch, youtube = source.get('twitch') or {}, source.get('youtube') or {}
    offset = twitch.get('start', 0) or youtube.get('start', 0)
    origin = ('twitch:'+str(twitch['vod_id']) if twitch.get('vod_id') else
              'youtube:'+youtube['video_id'] if youtube.get('video_id') else 'local:'+source['id'])
    return dict(origin=origin, start=round(start+offset, 3), end=round(end+offset, 3))


def recover_legacy(store, source_id=None):
    """Adopt completed jobs from before the archive, including superseded versions."""
    root = store.root/'studio-video'/'sources'
    with _RECOVERY:
        if source_id is None and getattr(store, '_clip_exports_checked', False):
            return
        with store.lock:
            busy = {j['id'] for j in store.data['jobs'] if j['status'] in ('queued', 'running')}
        reviews = (video.directory(store, 'sources', source_id).glob('clip-farm/*/review.json')
                   if source_id else root.glob('*/clip-farm/*/review.json'))
        for review in reviews:
            source = review.parents[2]
            if not _ID.fullmatch(source.name) or not _ID.fullmatch(review.parent.name):
                continue
            data = _read(source/'source.json', root)
            if not data.get('name'):
                continue
            items = _read(review, root).get('clips')
            if not isinstance(items, list):
                continue
            clips = {c['id']: c for c in items if isinstance(c, dict) and isinstance(c.get('id'), str)}
            for media in review.parent.glob('*/*.mp4'):
                job = media.parent.name
                if job in busy or not _ID.fullmatch(job) or not _ID.fullmatch(media.stem):
                    continue
                if media.stem not in clips or _target(store, media).is_dir() or not _regular(media, root):
                    continue
                item = clips[media.stem]
                try:
                    files = item.get('files')
                    spec = None
                    if isinstance(files, dict) and files.get('job') == job and item.get('spec'):
                        try:
                            spec = ClipRender.model_validate(item['spec'])
                        except ValueError:
                            pass  # Older layouts can still be read from the rendered video.
                    if spec:
                        layout, duration = spec.format, spec.total_duration
                    else:
                        # Edits overwrite the review. Read the old export's own dimensions.
                        info = inspect_source(media)
                        w, h = info['width'], info['height']
                        layout = 'square' if w == h else 'vertical' if h > w else 'landscape'
                        duration = info['duration']
                    save_export(store, media, data, item.get('title') or 'Moment', layout, duration)
                except OSError:
                    if source_id:
                        raise  # Do not discard a recording if an export could not be saved.
                except (ValueError, RuntimeError, TimeoutError, KeyError, TypeError):
                    continue  # A missing or unreadable older clip must not hide other exports.
        if source_id is None:
            store._clip_exports_checked = True


def _entry(folder, root):
    if not _ID.fullmatch(folder.name) or not _regular(folder/'clip.mp4', root):
        return None
    info = _read(folder/'export.json', root)
    if not all(isinstance(info.get(key), str) for key in ('title', 'source_name', 'created_at', 'format')):
        return None
    link = f'{BASE}/{folder.name}/'
    return dict(info, id=folder.name, mp4_url=link+'mp4',
                srt_url=link+'srt' if _regular(folder/'clip.srt', root) else None)


def _entries(store):
    root = _root(store)
    for folder in root.glob('*'):
        if entry := _entry(folder, root):
            yield entry


def archived_twitch_ids(store) -> set[str]:
    return {e['twitch_clip_id'] for e in _entries(store) if isinstance(e.get('twitch_clip_id'), str)}


@router.get('')
def list_exports(request: Request, q: str = Query('', max_length=200),
                 offset: int = Query(0, ge=0), limit: int = Query(30, ge=1, le=100)):
    store = request.app.state.store
    recover_legacy(store)
    term = q.strip().casefold()
    matches = [entry for entry in _entries(store) if entry.get('kind', 'clip') == 'clip'
               and (term in entry['title'].casefold() or term in entry['source_name'].casefold())]
    matches.sort(key=lambda row: (row['created_at'], row['id']), reverse=True)
    return {'exports': matches[offset:offset+limit], 'total': len(matches)}


@router.get('/{identifier}/{ext}')
def download(identifier: str, ext: Literal['mp4', 'srt'], request: Request):
    store = request.app.state.store
    folder = video.directory(store, 'clip-exports', identifier)
    item = _entry(folder, _root(store))
    if not item or not item[ext+'_url']:
        raise HTTPException(404, 'This export is no longer available.')
    if item.get('kind', 'clip') != 'clip':
        from .studio_youtube_publisher import require_desktop
        require_desktop(request, changing=False)
    title = re.sub(r'[^\w. -]+', '-', item['title']).strip(' .-')[:80] or 'Moment'
    return FileResponse(folder/('clip.'+ext), filename=f'{title}-{identifier[:8]}.{ext}',
                        media_type='video/mp4' if ext == 'mp4' else 'application/x-subrip',
                        headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})

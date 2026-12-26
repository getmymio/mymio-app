"""Download a Twitch channel's public clips into independently editable recordings."""
from datetime import datetime, timezone
from pathlib import Path
import re
import shutil
import tempfile

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator

from . import studio_clip_farm as farm, studio_video as video
from .storage import new_id
from .studio_clip_archive import archived_twitch_ids
from .studio_clip_render import ClipError
from .studio_twitch_clips import download_clip, iter_clips, parse_channel
from .studio_twitch_runtime import ensure_cli
from .studio_video_media import inspect_source
from .voice_import_files import atomic_json
from .voice_import_source import ImportCancelled

BASE = video.BASE + '/clip-twitch/clips'
router = APIRouter(prefix=BASE, tags=['Studio Clip Farm'])


class ChannelImport(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, str_strip_whitespace=True)
    url: str = Field(max_length=2048)
    token: SecretStr | None = Field(default=None, exclude=True, repr=False)

    @field_validator('url')
    @classmethod
    def channel(cls, value):
        return parse_channel(value)


def _recordings(store):
    root = store.root / 'studio-video' / 'sources'
    for path in root.glob('*/source.json'):
        key = path.parent.name
        if not re.fullmatch('[0-9a-f]{32}', key):
            continue
        try:
            folder, source = video.get_source(store, key)
            clip = source.get('twitch_clip')
            if clip and not folder.is_symlink() and not (folder / 'source.media').is_symlink():
                yield dict(clip, source_id=key, saved_at=source['created_at'],
                           download_url=f'{BASE}/{key}/mp4', size_bytes=source['size_bytes'])
        except (HTTPException, OSError, ValueError, KeyError):
            continue


@router.get('')
def clips(request: Request, q: str = Query('', max_length=200),
          offset: int = Query(0, ge=0), limit: int = Query(30, ge=1, le=100)):
    store = request.app.state.store
    term = q.strip().casefold()
    matches = [clip for clip in _recordings(store)
               if any(term in clip[field].casefold() for field in ('channel', 'creator', 'title'))]
    matches.sort(key=lambda c: (c['saved_at'], c['id']), reverse=True)
    exported = archived_twitch_ids(store)
    return {'clips': [dict(c, exported=c['id'] in exported) for c in matches[offset:offset+limit]],
            'total': len(matches)}


@router.get('/{identifier}/mp4')
def original(identifier: str, request: Request):
    folder, source = video.get_source(request.app.state.store, identifier)
    media = folder / 'source.media'
    if not source.get('twitch_clip') or folder.is_symlink() or media.is_symlink():
        raise HTTPException(404, 'This Twitch clip is no longer available.')
    return FileResponse(media, media_type='video/mp4', filename=source['name'],
                        headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})


def _save_review(stage, meta, clip):
    """A Twitch clip already has boundaries. Open it in Review without scanning it again."""
    end = meta['duration']
    if not 1 <= end <= 300:
        raise ClipError('This recording is outside the supported clip length.')
    ratio = 'landscape' if meta['width'] > meta['height'] else 'vertical' if meta['height'] > meta['width'] else 'square'
    settings = farm.Discover(categories=list(farm.brain.CATEGORY_LABELS), layout='fit', format=ratio,
                             min_seconds=1, max_seconds=min(300, int(end)+1))
    title = re.sub(r'[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]', '', ' '.join(clip['title'].split()))
    title = title[:farm.TITLE_LIMIT].strip() or clip['id'][:farm.TITLE_LIMIT]
    candidate = dict(id=new_id(), title=title, suggested_title=title, status='pending', revision=0,
                     start=0, end=end, category='twitch', peak=0, score=0, ai=False,
                     reason='Twitch selected the original timing. Trim the clip or keep the full recording.',
                     signals=[clip['channel'], f"{clip['views']:,} views"], warnings=[], files=None, spec=None,
                     scenes=[dict(start=0, end=end, regions={})])
    batch = new_id()
    path = farm.batch_path(stage, batch)
    review = dict(id=batch, clips=[candidate], settings=settings.model_dump(exclude={'captions','reuse_captions'}),
                  methods=['Twitch clip'], language='auto', warnings=[], cue_count=0, total_windows=0,
                  ai_windows=0, created_at=meta['created_at'])
    atomic_json(path, review, indent=None)
    atomic_json(path.with_name('summary.json'), dict(id=batch, created_at=meta['created_at'], count=1))


def _download_one(store, cli, channel, item, stop, report):
    key = new_id()
    dest = video.directory(store, 'sources', key)
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.clip-', dir=dest.parent) as work:
        target = Path(work) / 'clip.mp4'
        download_clip(cli, item['id'], target, stop, report)
        info = inspect_source(target)
        if abs(info['duration']-item['duration']) > max(2, item['duration'] * .1):
            raise ClipError('Twitch returned an incomplete recording.')
        safe = re.sub(r'[^\w. -]+', '-', item['title']).strip(' .-')[:80] or 'Clip'
        meta = dict(info, id=key, name=f"{channel} - {safe} [{item['id']}].mp4",
                    size_bytes=target.stat().st_size, twitch_clip=dict(item, channel=channel),
                    created_at=datetime.now(timezone.utc).isoformat(), media_url=f'{video.BASE}/sources/{key}/media')
        stage = Path(work) / 'ready'
        stage.mkdir()
        target.rename(stage / 'source.media')
        _save_review(stage, meta, meta['twitch_clip'])
        atomic_json(stage / 'source.json', meta)
        if stop.is_set():
            raise ImportCancelled()
        stage.rename(dest)


def import_channel(store, channel, stop, report, **credentials):
    report(1, f'Checking saved clips from {channel}.')
    saved = archived_twitch_ids(store)
    saved.update(c['id'] for c in _recordings(store))
    found, missing = set(), []
    warning = ''
    try:
        for clip in iter_clips(channel, stop, **credentials):
            if clip['id'] in found:
                continue
            found.add(clip['id'])
            if clip['id'] not in saved:
                missing.append(clip)
            if len(found) % 100 == 0:
                report(3, f"Checking {channel} · {len(found):,} clips found.")
    except ClipError as error:
        if not found:
            raise
        warning = str(error)
    count = len(missing)
    skipped = len(found) - count
    downloaded = failed = 0
    first_error = ''
    if count:
        try:
            cli = ensure_cli(stop, farm.span(report, 4, 5, 'Preparing TwitchDownloader'))
        except RuntimeError as error:
            raise ClipError(str(error)) from error
    for i, item in enumerate(missing):
        if stop.is_set():
            raise ImportCancelled()
        if shutil.disk_usage(store.root).free < 256 * 1024**2:
            raise ClipError('Free some disk space, then paste the same link again. Saved clips will be skipped.')
        label = f"{channel} · Clip {i+1:,} of {count:,} · {downloaded:,} saved"
        progress = farm.span(report, 9+90*i/count, 90/count, label)
        progress(0, 'Checking recording.')
        try:
            _download_one(store, cli, channel, item, stop, progress)
            downloaded += 1
        except (ValueError, TimeoutError) as error:
            failed += 1
            if not first_error:
                first_error = str(error) if isinstance(error, ClipError) else 'Studio could not read the downloaded video.'
    if failed and not downloaded:
        raise ClipError(f'{failed:,} downloads failed. {first_error} Saved clips are safe. Retry the same link.')
    message = f"{channel} · {downloaded:,} downloaded · {skipped:,} already saved"
    if not found:
        message = f'No public clips found for {channel}.'
    if failed:
        warning = f"{failed:,} downloads failed. {first_error} {warning}".strip()
    return dict(channel=channel, downloaded=downloaded, skipped=skipped, failed=failed,
                message=message + ('. Partial import.' if warning else ''), warning=warning)


@router.post('', status_code=202)
async def start(cfg: ChannelImport, request: Request, receipt=Depends(video.reserve_submission)):
    signature = video.submission_fingerprint(receipt, cfg.url, 'twitch-clips', cfg)
    if previous := receipt.replay(signature):
        return previous
    state = request.app.state
    twitch = getattr(getattr(state, 'launchpad', None), 'twitch', None)
    session = twitch._current() if twitch else None
    token = cfg.token.get_secret_value().strip().removeprefix('oauth:') if cfg.token else ''
    auth = {'token': token} if token else {'token': session.token, 'client_id': session.client_id} if session else {}
    return video.submit(state, new_id(), 'studio_video_twitch',
                        lambda job, stop, report: import_channel(state.store, cfg.url, stop, report, **auth),
                        receipt, signature)

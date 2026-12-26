"""Prepare local Shorts, retaining editable review sessions and each successful export."""
from __future__ import annotations

import re

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import Field

from . import studio_clip_archive as archive, studio_clip_farm as farm, studio_clip_outbox as outbox
from . import studio_video as video
from .storage import new_id
from .studio_clip_render import ClipError, ClipRender
from .voice_import_files import atomic_json
from .voice_import_source import ImportCancelled

router = APIRouter(prefix=video.BASE+'/clip-week', tags=['Clip Farm preparation'])


class Prepare(farm.Schema):
    source_id: str = Field(pattern=outbox.ID)


def captions(cues, start, end):
    """Use the actual word timings where available. Split line-only captions evenly."""
    lines, cursor = [], start
    for cue in cues:
        if cue['start'] >= end or cue['end'] <= cursor:
            continue
        tokens = cue.get('words')
        if not tokens:
            parts = cue.get('text', '').split()
            step = (cue['end']-cue['start']) / max(1, len(parts))
            tokens = [dict(text=part, start=cue['start']+i*step, end=cue['start']+(i+1)*step)
                      for i, part in enumerate(parts)]
        words = []
        for token in tokens:
            a, b = max(token['start'], cursor), min(token['end'], end)
            text = re.sub(r'[\s\x00-\x1f\x7f]+', ' ', token.get('text', '')).strip()[:100]
            if b <= a or not text:
                continue
            words.append(dict(text=text, start=a, end=b))
            cursor = b
            if len(words) == 5 or text.endswith(('.', '?', '!')):
                lines.append(dict(words=words))
                words = []
        if words:
            lines.append(dict(words=words))
    return dict(enabled=True, lines=lines, effect='highlight', background='outline') if lines else None


def layout(clip, cues):
    camera = all(scene.get('regions', {}).get('camera') for scene in clip['scenes'])
    panels = [dict(source='screen', x=0., y=.3 if camera else 0., w=1., h=.7 if camera else 1.)]
    if camera:
        panels.append(dict(source='camera', x=0., y=0., w=1., h=.3, follow=True))
    return ClipRender(start=clip['start'], end=clip['end'], format='vertical', scenes=clip['scenes'],
                      panels=panels, subtitles=captions(cues, clip['start'], clip['end']))


def prepare_source(store, source_id, stop, report):
    try:
        folder, meta = video.get_source(store, source_id, include_tracks=True)
    except HTTPException as exc:
        raise ClipError('Recording missing. Choose a saved recording or import it again.') from exc
    duration = meta['duration']
    if duration < 1:
        raise ClipError('Choose a recording longer than one second.')
    model = None
    if meta.get('has_audio'):
        try:
            model = video.recognize_model(store)
        except HTTPException:
            pass  # Picture, sound and chat can still identify highlights.
    entries = scan = None
    version = (meta.get('twitch') or {}).get('chat_version')
    if version:
        try:
            scan = farm.twitch.ChatScan(version=version, mode='combined')
            entries = farm.twitch_messages(folder, scan, duration)
        except (HTTPException, ValueError):
            scan = None
    cfg = farm.Discover(categories=list(farm.brain.CATEGORY_LABELS), chat_scan=scan, limit=15,
                        triggers=['hey chat', 'listen', 'ej czat', 'słuchajcie'],
                        transcribe=bool(model), min_seconds=min(duration, 15.), max_seconds=45.)
    batch = new_id()
    result = farm.create_batch(store, folder, meta, cfg, model, batch, stop,
                               farm.span(report, 0, 45, 'Finding highlights'), entries)
    result.update(prepared=0, source_id=source_id)
    lack = ' Set up speech analysis for automatic subtitles.' if not model and meta.get('has_audio') else ''
    if not result['count']:
        result['message'] += lack
        return result
    path = farm.batch_path(folder, batch)
    cues = farm.load(path.with_name('transcript.json'), [])
    record = farm.read_batch(folder, batch)
    history = outbox.rows(store)
    selections = []
    for clip in record['clips']:
        where = archive.location(meta, clip['start'], clip['end'])
        if any(outbox.overlaps(row, where) for row in history):
            continue
        spec = layout(clip, cues)
        clip['spec'] = spec.model_dump(exclude_none=True)
        selections.append((clip, spec, where))
        history.append(where)
    atomic_json(path, record, indent=None)
    for i, (clip, spec, where) in enumerate(selections):
        if stop.is_set():
            raise ImportCancelled()
        job = new_id()
        width = 55 / len(selections)
        step = farm.span(report, 45+i*width, width, f'Preparing Short {i+1} of {len(selections)}')
        farm.encode(store, folder, meta, batch, [(clip['id'], clip['revision'], spec)], job, stop, step)
        key = archive._target(store, path.parent/job/(clip['id']+'.mp4')).name
        notes = list(clip.get('warnings', []))
        if not spec.subtitles:
            notes.append('No subtitles. Check the audio before approving.')
        else:
            text = ' '.join(word.text for line in spec.subtitles.lines for word in line.words)
            if re.search(r'\S+@\S+\.\S+|(?:\d[\s.-]*){9,}', text):
                notes.append('Possible personal information in the subtitles. Check before sharing.')
        _, added = outbox.add_draft(store, key, automatic=True, where=where, notes=notes,
                                    score=clip.get('score'), reason=clip.get('reason',''))
        result['prepared'] += int(added)
    result['message'] = (f"{result['prepared']} new clips ready for review." if result['prepared']
                         else 'All matching moments are already in your review history.') + lack
    return result


@router.post('/prepare', status_code=202)
async def prepare(body: Prepare, request: Request, receipt=Depends(video.reserve_submission)):
    signature = video.submission_fingerprint(receipt, body.source_id, 'week', body)
    if previous := receipt.replay(signature):
        return previous
    state = request.app.state
    video.get_source(state.store, body.source_id)
    return video.submit(state, body.source_id, 'studio_video_week',
                        lambda job, stop, report: prepare_source(state.store, body.source_id, stop, report),
                        receipt, signature)


@router.get('/active')
def active(request: Request):
    state = request.app.state
    for job_id in tuple(video.controls(state)):
        job = state.store.find('jobs', job_id)
        if job and job['kind'] in ('studio_video_week','studio_video_watch'):
            return job
    return None

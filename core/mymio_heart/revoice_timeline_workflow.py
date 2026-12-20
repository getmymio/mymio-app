"""Review a timeline, approve its script and render new Fish dialogue tracks."""
from __future__ import annotations

from typing import Annotated
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field

from . import revoice_media as media
from .request_receipts import owned_thread
from .revoice_extension import Strict, _check_stop, captions, host


router = APIRouter(prefix='/api/revoice/projects/{identifier}/timeline', tags=['Revoice'])


class Revision(Strict):
    revision: Annotated[int, Field(strict=True, ge=0)]


class PrepareScript(Revision):
    auto_accept: Annotated[bool, Field(strict=True)] = False


class RenderTimeline(Revision):
    auto_lipsync: Annotated[bool, Field(strict=True)] = False


def current_timeline(service, row, revision):
    from .revoice_timeline import load_timeline, unresolved_regions

    document = load_timeline(service, row)
    if document.revision != revision:
        raise HTTPException(409, 'The timeline has changed. Reload its latest version before continuing.')
    if not document.reviewed or unresolved_regions(document):
        raise HTTPException(409, 'Assign, mute or remove unassigned speech, then confirm the timeline review.')
    return document


def pending(cues):
    return [cue['id'] for cue in cues if not cue.get('keep_original') and not cue['target_text'].strip()]


def too_short(cues):
    # Decimal editor times can land a fraction of a float below the boundary.
    return any(cue['end'] - cue['start'] + 1e-8 < .05 for cue in cues if not cue.get('keep_original'))


def approved_script(service, row, revision):
    from .revoice_timeline import timeline_cues

    document = current_timeline(service, row, revision)
    speakers, cues = timeline_cues(document)
    if too_short(cues):
        raise HTTPException(422, 'Give each line at least 0.05 seconds on the timeline before approving the script.')
    if missing := pending(cues):
        raise HTTPException(422, f'{len(missing)} lines need translated dialogue before you can approve the script.')
    return document, speakers, cues


def idle_project(service, identifier):
    if identifier in service.tasks:
        raise HTTPException(409, 'Wait for the current Revoice job to finish or stop it before continuing.')
    return service.project(identifier)


@router.post('/script', status_code=202)
async def request_script(identifier: str, payload: PrepareScript, request: Request):
    service = host(request, changing=True)
    row = idle_project(service, identifier)
    current_timeline(service, row, payload.revision)
    return service.queue(row, 'prepare_timeline_script', payload.revision, payload.auto_accept)


@router.post('/approve')
async def approve(identifier: str, payload: Revision, request: Request):
    service = host(request, changing=True)
    row = idle_project(service, identifier)
    approved_script(service, row, payload.revision)
    workflow = row.get('timeline_workflow') or {}
    if workflow.get('revision') != payload.revision:
        workflow = {'revision': payload.revision}
    service.write(row, timeline_workflow={**workflow, 'stage': 'approved'},
                  timeline_script_checkpoint=None, message='Script approved. Generate the dub when ready.')
    return service.public(row)


def selected_profiles(service, speakers, cues):
    from .revoice_timeline_speech import validate_profile

    choices = {speaker['id']: speaker for speaker in speakers}
    profiles = {}
    for cue in cues:
        speaker = cue['speaker']
        if cue.get('keep_original') or speaker in profiles:
            continue
        entry = choices.get(speaker, {})
        profile_id = entry.get('profile_id')
        profile = service.store.find('profiles', profile_id) if profile_id else None
        if not profile:
            raise HTTPException(422, f'Choose a saved My Voices profile for {entry.get("label", "this dialogue track")}.')
        try:
            validate_profile(service, profile)
        except ValueError as error:
            raise HTTPException(422, str(error)) from error
        profiles[speaker] = profile
    return profiles


@router.post('/render', status_code=202)
async def request_render(identifier: str, payload: RenderTimeline, request: Request):
    service = host(request, changing=True)
    row = idle_project(service, identifier)
    _, speakers, cues = render_inputs(service, row, payload.revision)
    if any(not cue.get('keep_original') for cue in cues):
        from .revoice_timeline_speech import readiness

        status = await owned_thread(readiness, service)
        if not status['available']:
            raise HTTPException(409, 'Set up Fish Audio Drama 3 in Models before generating the approved script.')
        if status['can_start'] is False:
            raise HTTPException(409, status['memory_message'] or status['message'])
        await owned_thread(selected_profiles, service, speakers, cues)
        row = idle_project(service, identifier)
        render_inputs(service, row, payload.revision)
    return service.queue(row, 'render_timeline', payload.revision, payload.auto_lipsync)


def render_inputs(service, row, revision):
    result = approved_script(service, row, revision)
    workflow = row.get('timeline_workflow') or {}
    if workflow.get('revision') != revision or workflow.get('stage') not in ('approved', 'rendered'):
        raise HTTPException(409, 'Approve the latest script before generating the dub.')
    return result


async def prepare_script(service, row, stop, revision, auto_accept):
    from .revoice_timeline import replace_script_targets, timeline_cues

    document = current_timeline(service, row, revision)
    _, cues = timeline_cues(document)
    checkpoint = row.get('timeline_script_checkpoint') or {}
    saved = checkpoint.get('targets', {}) if checkpoint.get('revision') == revision else {}
    for cue in cues:
        if not cue['target_text']:
            cue['target_text'] = saved.get(cue['id'], '')
    service.stage(row, 'Preparing dialogue for script review', 30)
    result = {'cues': cues, 'translation': 'ready'}

    def checkpoint_translation(**changes):
        _check_stop(stop)
        result.update(changes)
        targets = {cue['id']: cue['target_text'] for cue in result['cues'] if cue['target_text']}
        service.write(row, timeline_script_checkpoint={'revision': revision, 'targets': targets})

    if pending(cues):
        await service.translate_cues(row, stop, cues, checkpoint_translation, retry_missing=True)
    _check_stop(stop)
    translations = {cue['id']: cue['target_text'] for cue in result['cues'] if cue['target_text']}
    document = replace_script_targets(service, row, document, translations)
    cues = timeline_cues(document)[1]
    missing = pending(cues)
    short_lines = too_short(cues)
    stage = 'approved' if auto_accept and not missing and not short_lines else 'draft'
    message = ('Script approved automatically. Generate the dub when ready.' if stage == 'approved' else
               f'{len(missing)} lines need translation or a script correction.' if missing else
               'Give each dubbed line at least 0.05 seconds on the timeline before approving the script.' if short_lines else
               'Review and approve the translated script.')
    if missing and result['translation'] == 'manual':
        message = f'{message} {result["message"]}'
    service.write(row, status='ready', stage='Script ready for review' if stage == 'draft' else 'Script approved',
                  progress=100, timeline_script_checkpoint=None, message=message,
                  timeline_workflow={'revision': document.revision, 'stage': stage,
                                     'translation': result['translation'], 'translation_model': result.get('translation_model')})


def lip_sync_candidates(cues):
    """Let automatic masking select from lines with only one active speaker."""
    ordered = sorted(cues, key=lambda cue: (cue['start'], cue['end']))
    left_end = 0.
    for index, cue in enumerate(ordered):
        next_start = ordered[index + 1]['start'] if index + 1 < len(ordered) else float('inf')
        if not cue.get('keep_original') and cue['start'] >= left_end and cue['end'] <= next_start:
            yield {'id': cue['id'], 'start': cue['start'], 'end': cue['end']}
        left_end = max(left_end, cue['end'])


def timeline_subtitles(speakers, cues):
    labels = {speaker['id']: speaker['label'] for speaker in speakers}
    lines = []
    for cue in cues:
        text = cue['target_text'].strip()
        if not text and cue.get('keep_original'):
            text = cue['source_text'].strip()
        if text:
            lines.append((cue, text))
    lines.sort(key=lambda line: (line[0]['start'], line[0]['end']))
    edges = sorted({point for cue, _ in lines for point in (cue['start'], cue['end'])})
    subtitles = []
    for start, end in zip(edges, edges[1:]):
        active = [(cue, text) for cue, text in lines if cue['start'] <= start and cue['end'] >= end]
        if not active:
            continue
        if len(active) == 1:
            text = active[0][1]
        else:
            text = '\n'.join(f'{labels[cue["speaker"]]}: {line}' for cue, line in active)
        if subtitles and subtitles[-1]['end'] == start and subtitles[-1]['text'] == text:
            subtitles[-1]['end'] = end
        else:
            subtitles.append({'start': start, 'end': end, 'text': text})
    return captions(subtitles, 'text')


async def render_timeline(service, row, stop, revision, auto_lipsync):
    from .revoice_timeline import render_timeline_media
    from .revoice_timeline_speech import direct_line, direction_context, direction_signature, synthesize_line

    document, speakers, cues = render_inputs(service, row, revision)
    workflow = row['timeline_workflow']
    profiles = await owned_thread(selected_profiles, service, speakers, cues)
    serial = uuid4().hex
    folder = service.folder(row['id']) / f'render-{serial}'
    folder.mkdir()
    parts = {}
    spoken = [cue for cue in cues if not cue.get('keep_original')]
    context = await owned_thread(direction_context, service, row) if spoken else {}
    previous = workflow.get('styled_lines') or {}
    receipt = {cue['id']: previous[cue['id']] for cue in spoken if cue['id'] in previous}
    count = len(spoken)
    for index, cue in enumerate(spoken, 1):
        _check_stop(stop)
        key = cue['id']
        profile = profiles[cue['speaker']]
        signature = direction_signature(context, cue, profile)
        saved = receipt.get(key, {})
        if (saved.get('input_signature') != signature or
                context.get('model') and saved.get('source') not in ('llm', 'off')):
            service.stage(row, f'Directing line {index} of {count}', 5 + (index - 1) * 33 / count)
            receipt[key] = {**await direct_line(service, row, cue, profile, stop), 'input_signature': signature}
            workflow = {**workflow, 'styled_lines': receipt}
            service.write(row, timeline_workflow=workflow)

    for index, cue in enumerate(spoken, 1):
        _check_stop(stop)
        key = cue['id']
        service.stage(row, f'Generating dialogue {index} of {count}', 39 + (index - 1) * 45 / count)
        parts[key] = await synthesize_line(service, row, cue, profiles[cue['speaker']], receipt[key], folder, stop)

    _check_stop(stop)
    service.stage(row, 'Mixing the edited stems and new dialogue', 87)
    speech, mixed, tracks = await owned_thread(render_timeline_media, service, row, document, parts, folder, stop)
    serial = serial[:12]
    subtitle = folder / 'translated.srt'
    subtitle.write_text(timeline_subtitles(speakers, cues), 'utf-8', newline='\n')
    video = None
    if picture := service.asset(row, 'picture'):
        service.stage(row, 'Adding the new mix to the original video', 94)
        video = folder / 'dub.mp4'
        await owned_thread(media.mux, picture, mixed, video, stop)
    _check_stop(stop)
    current_timeline(service, row, revision)
    service.artifact(row, speech, f'dub-{serial}', 'Timeline dialogue', 'audio', 'Dub')
    service.artifact(row, mixed, f'mix-{serial}', 'Timeline mix', 'audio', 'Mix')
    service.artifact(row, subtitle, f'subtitles-{serial}', 'Translated subtitles', 'subtitles', 'Dub')
    if video:
        service.artifact(row, video, f'video-{serial}', 'Timeline video', 'video', 'Dub')
    labels = {track.id: track.name for track in document.tracks}
    for index, (key, path) in enumerate(tracks.items(), 1):
        service.artifact(row, path, f'timeline-stem-{serial}-{index}', labels[key], 'audio', 'Timeline stems', track_id=key)
    candidates = list(lip_sync_candidates(cues))
    run_lipsync = bool(video and auto_lipsync and candidates)
    sources = sorted({direction['source'] for direction in receipt.values()})
    service.write(row, latest_render=serial, latest_audio_mode='mix', draft_review_required=False,
                  draft_warnings=[], dubbed_cues=list(parts), unresolved_cues=0,
                  timeline_workflow={**workflow, 'stage': 'rendered', 'styled_lines': receipt, 'emotion_source': sources},
                  timeline_revision=revision,
                  timeline_rendered={'revision': revision, 'render': serial, 'lipsync_cues': candidates},
                  automatic_lipsync_status=None, approved_at=None, message=None,
                  status='running' if run_lipsync else 'complete', progress=97 if run_lipsync else 100,
                  stage='Finding speaking close-ups' if run_lipsync else 'Timeline dub ready')
    if run_lipsync:
        await service.auto_lipsync(row, stop)

"""Local show markers tied to completed OBS media when the recording is known."""
import asyncio
from datetime import datetime, timezone
from math import isfinite
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import Field

from .launchpad_network import desktop_request
from .storage import new_id
from .stream_intelligence import Strict, commit

router = APIRouter(prefix='/api/studio/show-highlights', tags=['Show highlights'])
DATA_KEY = 'studio_show_highlights'
MAX_MARKERS = 500
MAX_SHOWS = 40
MarkerKind = Literal['manual', 'voice', 'launchpad', 'comment', 'replay']


class StartShow(Strict):
    title: str = Field(default='', max_length=100)


class Mark(Strict):
    title: str = Field(default='', max_length=160)


def _now():
    return datetime.now(timezone.utc).isoformat()


def _timeline(store):
    return store.data.get(DATA_KEY) or {'active': None, 'shows': [], 'markers': []}


def _save(store, data):
    commit(store, **{DATA_KEY: data})


def _public(store):
    data = _timeline(store)
    return {**data, 'markers': [{key: value for key, value in item.items() if key != 'recording_key'}
                                for item in data['markers']]}


def _save_marker(store, *, title, kind, created_at, source_id=None, recording_key=None,
                 recording_seconds=None, full_replay=False):
    with store.lock:
        data = _timeline(store)
        if kind == 'comment' and data['active'] is None:
            return None
        marker = {'id': new_id(), 'title': ' '.join(title.split())[:160] or 'Highlight',
                  'kind': kind, 'created_at': created_at, 'show_id': data['active'],
                  'source_id': source_id, 'recording_key': recording_key,
                  'recording_seconds': recording_seconds, 'full_replay': full_replay}
        _save(store, {**data, 'markers': [marker, *data['markers']][:MAX_MARKERS]})
    return {key: value for key, value in marker.items() if key != 'recording_key'}


async def mark_show_highlight(state, *, title='', kind: MarkerKind='manual', recognition_delay=0.):
    """Save a marker even when OBS is off, paused, or unable to report a clock."""
    created_at = _now()
    if kind == 'comment' and _timeline(state.store)['active'] is None:
        return None
    seconds = None
    recording_key = None
    obs = getattr(state, 'obs', None)
    if obs and obs.status == 'connected' and obs.socket is not None and obs.studio_recordings is not None:
        socket = obs.socket
        records = obs.studio_recordings
        key = records.marker_key(socket)
        try:
            status = await obs._request(socket, 'GetRecordStatus', {}, 'Could not read the current OBS recording time.')
        except (HTTPException, OSError, RuntimeError):
            status = {}
        duration = status.get('outputDuration')
        if (status.get('outputActive') is True and status.get('outputPaused') is False and
                type(duration) in (int, float) and isfinite(duration) and 0 <= duration <= 15_000_000):
            seconds = round(max(0., duration / 1000 - min(5., max(0., recognition_delay))), 3)
            if obs.socket is socket and records.marker_key(socket) == key:
                recording_key = key
    return _save_marker(state.store, title=title, kind=kind, created_at=created_at,
                        recording_seconds=seconds, recording_key=recording_key)


def save_replay_highlight(store, source, title='OBS replay'):
    return _save_marker(store, title=title, kind='replay', created_at=_now(), source_id=source['id'], full_replay=True)


def bind_show_recording(store, recording_key, source):
    """Associate only a recording whose start and finish were seen on the same connection."""
    if not recording_key:
        return
    with store.lock:
        data = _timeline(store)
        markers = [({**item, 'source_id': source['id'], 'recording_key': None}
                    if item['recording_key'] == recording_key and item['recording_seconds'] <= source['duration'] + .5
                    else item) for item in data['markers']]
        if markers != data['markers']:
            _save(store, {**data, 'markers': markers})


def suggest_portrait_focus(store, folder, source, cues, stop, audio_track):
    """Pick a fixed crop that holds the tracked speaking face in the sampled turns."""
    if not cues or audio_track != 0 or source['width'] <= source['height'] * 9 / 16:
        return None
    from .revoice_lipsync import propose_masks

    result = propose_masks(store, folder / 'source.media', cues, stop, max_masks=3)
    faces = result['masks']
    if not faces:
        return None
    width = (source['height'] * 9 / 16) / source['width']
    left = min(face['x'] for face in faces)
    right = max(face['x'] + face['width'] for face in faces)
    options = [('left', 0.), ('center', (1-width)/2), ('right', 1-width)]
    candidates = [(label, start) for label, start in options if start <= left and right <= start + width]
    if not candidates:
        return None
    return min(candidates, key=lambda value: abs(value[1] + width/2 - (left+right)/2))[0]


@router.get('')
def timeline(request: Request):
    desktop_request(request)
    store = request.app.state.store
    with store.lock:
        return JSONResponse(_public(store), headers={'Cache-Control': 'no-store'})


@router.post('/shows')
def start_show(payload: StartShow, request: Request):
    desktop_request(request, changing=True)
    store = request.app.state.store
    with store.lock:
        data = _timeline(store)
        if data['active']:
            raise HTTPException(409, 'Finish the current show timeline before starting another one.')
        show = {'id': new_id(), 'title': ' '.join(payload.title.split()) or 'Untitled show',
                'started_at': _now(), 'ended_at': None}
        _save(store, {**data, 'active': show['id'], 'shows': [show, *data['shows']][:MAX_SHOWS]})
        if recap := getattr(request.app.state, 'show_recap', None):
            recap.wake()
        return _public(store)


@router.post('/shows/{identifier}/end')
def end_show(identifier: str, request: Request):
    desktop_request(request, changing=True)
    store = request.app.state.store
    with store.lock:
        data = _timeline(store)
        if data['active'] != identifier:
            raise HTTPException(409, 'That timeline is no longer active. Refresh to check the active show.')
        shows = [{**item, 'ended_at': _now()} if item['id'] == identifier else item for item in data['shows']]
        _save(store, {**data, 'active': None, 'shows': shows})
        if recap := getattr(request.app.state, 'show_recap', None):
            recap.wake()
        return _public(store)


@router.post('/markers')
async def create_marker(payload: Mark, request: Request):
    desktop_request(request, changing=True)
    await mark_show_highlight(request.app.state, title=payload.title)
    return _public(request.app.state.store)


@router.post('/replay')
async def save_replay(payload: Mark, request: Request):
    from .studio_obs import start_voice_replay

    desktop_request(request, changing=True)
    state = request.app.state
    capture = start_voice_replay(state)

    async def finish():
        source = await asyncio.shield(capture)
        save_replay_highlight(state.store, source, payload.title or 'OBS replay')

    task = asyncio.create_task(finish())
    state.tasks.add(task)

    def release(completed):
        state.tasks.discard(completed)
        if not completed.cancelled():
            completed.exception()

    task.add_done_callback(release)
    await asyncio.shield(task)
    return _public(state.store)

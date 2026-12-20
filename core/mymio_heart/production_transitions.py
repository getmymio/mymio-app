"""Inspect and edit native OBS scene transitions without taking a scene live."""
from __future__ import annotations

import asyncio
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field

from .obs import OBSRequestRejected
from .production_readiness import workstation
from .production_sources import Name, Revision, collection_and_scenes, open_obs, output_flags, probe, requests_for
from .request_receipts import fingerprint
from .stream_intelligence import Strict


router = APIRouter(prefix='/api/production/transitions', tags=['OBS transitions'])
READ_OVERRIDE = 'GetSceneSceneTransitionOverride'
WRITE_OVERRIDE = 'SetSceneSceneTransitionOverride'


class Selection(Strict):
    scene: Name
    revision: Revision


class Override(Selection):
    name: Name | None = None
    duration_ms: int | None = Field(default=None, ge=50, le=20_000, strict=True)


class TransitionTake(Override):
    program: Name
    confirmed: Literal[True]


def validate_choice(current, body):
    matches = [row for row in current['transitions'] if row['name'] == body.name]
    if body.name and len(matches) != 1:
        raise HTTPException(422, 'Choose a uniquely named transition from the connected OBS collection.')
    if body.duration_ms is not None and (not matches or matches[0]['fixed']):
        raise HTTPException(422, 'Choose an adjustable transition to set its duration.')


async def snapshot(state, scene):
    if state.obs.status != 'connected':
        return {'connected':False, 'message':'Connect OBS in Streamer to see scene transitions.'}
    call = open_obs(state)
    scope, choices, version, mode, outputs = await asyncio.gather(
        collection_and_scenes(call), probe(call, 'GetSceneTransitionList'), probe(call, 'GetVersion'),
        probe(call, 'GetStudioModeEnabled'), output_flags(call))
    collection, program, preview, scenes = scope
    scene = scene or preview or program
    if scene not in scenes:
        raise HTTPException(409, 'That scene is no longer available. Refresh the OBS scene list.')
    supported = requests_for(version)
    override_supported = supported is None or {READ_OVERRIDE, WRITE_OVERRIDE} <= supported
    result = None
    if override_supported:
        try:
            result = await call(READ_OVERRIDE, {'sceneName':scene})
        except OBSRequestRejected:
            override_supported = False
    settings = choices.get('transitions')
    transitions = [{'name':row['transitionName'], 'fixed':row.get('transitionFixed') is True}
                   for row in settings[:100] if isinstance(row,dict) and isinstance(row.get('transitionName'),str)] if isinstance(settings,list) else []
    name = result.get('transitionName') if result else None
    duration = result.get('transitionDuration') if result else None
    duration = duration if type(duration) is int and 50 <= duration <= 20_000 else None
    off_air = outputs[0] is False and outputs[1] is False and not outputs[2] and outputs[3] is not True
    return {'connected':True, 'collection':collection, 'program':program, 'preview':preview, 'scene':scene,
            'scenes':scenes, 'transitions':transitions, 'default_name':choices.get('currentSceneTransitionName'),
            'name':name if isinstance(name,str) and name else None, 'duration_ms':duration,
            'revision':fingerprint([collection,scene,name,duration,transitions])[:32], 'off_air':off_air,
            'editable':override_supported and isinstance(settings,list), 'studio_mode':mode.get('studioModeEnabled') is True,
            'message':None if override_supported and isinstance(settings,list) else
            'OBS does not expose transition overrides for this scene. Set its Transition Override from the Scenes context menu in OBS.'}


@router.get('')
async def read_transitions(request: Request, scene: Name | None = None):
    return await snapshot(workstation(request), scene)


@router.put('')
async def update_override(body: Override, request: Request):
    state = workstation(request, True)
    async with state.obs.commands:
        current = await snapshot(state, body.scene)
        if not current.get('connected') or current.get('revision') != body.revision:
            raise HTTPException(409, 'The scene or transitions changed in OBS. Refresh before saving.')
        if not current['editable'] or not current['off_air']:
            raise HTTPException(409, 'Stop active OBS outputs before editing scene transitions.')
        validate_choice(current,body)
        call = open_obs(state)
        await call(WRITE_OVERRIDE, {'sceneName':body.scene,'transitionName':body.name,'transitionDuration':body.duration_ms})
        updated = await snapshot(state, body.scene)
        if updated.get('name') != body.name or updated.get('duration_ms') != body.duration_ms:
            raise HTTPException(409, 'OBS did not confirm the saved transition. Check the scene in OBS before retrying.')
        return updated


@router.post('/preview')
async def prepare_preview(body: Selection, request: Request):
    state = workstation(request, True)
    async with state.obs.commands:
        current = await snapshot(state, body.scene)
        if not current.get('connected') or current.get('revision') != body.revision or not current['studio_mode']:
            raise HTTPException(409, 'Enable Studio Mode in OBS and refresh the scene before preparing it.')
        await open_obs(state)('SetCurrentPreviewScene', {'sceneName':body.scene})
        return await snapshot(state, body.scene)


@router.post('/take')
async def take_once(body: TransitionTake, request: Request):
    state = workstation(request, True)
    obs = state.obs
    async with obs.commands, obs._action_lock:
        current = await snapshot(state,body.scene)
        if (not current.get('editable') or current['revision'] != body.revision or not current['studio_mode'] or
                current['program'] != body.program or current['preview'] != body.scene or body.program == body.scene):
            raise HTTPException(409, 'The OBS program or preview changed. Refresh both scenes before taking a transition.')
        if not body.name:
            raise HTTPException(422, 'Choose a transition for this take.')
        validate_choice(current,body)
        call = open_obs(state)
        scope = {'sceneName':body.scene}
        before = {'transitionName':current['name'],'transitionDuration':current['duration_ms']}
        temporary = {'transitionName':body.name,'transitionDuration':body.duration_ms}
        modified = temporary != before
        restore_message = None
        take_sent = False
        try:
            if modified:
                await call(WRITE_OVERRIDE, {**scope,**temporary})
            collection, program, preview, _ = await collection_and_scenes(call)
            if collection != current['collection'] or program != body.program or preview != body.scene:
                raise HTTPException(409, 'The OBS program or preview changed before the take. Check both scenes again.')
            await call('TriggerStudioModeTransition')
            take_sent = True
        finally:
            if modified:
                try:
                    collection, _, _, _ = await collection_and_scenes(call)
                    if collection != current['collection']:
                        raise HTTPException(409, 'The OBS scene collection changed during the take.')
                    override = await call(READ_OVERRIDE, scope)
                    if all(override.get(key) == value for key,value in temporary.items()):
                        await call(WRITE_OVERRIDE,{**scope,**before})
                    elif any(override.get(key) != value for key,value in before.items()):
                        restore_message = 'The transition override also changed in OBS. Check the scene’s Transition Override menu.'
                except HTTPException:
                    restore_message = 'OBS could not confirm restoration of the scene’s transition. Check its Transition Override menu.'
                if restore_message and not take_sent:
                    raise HTTPException(409, restore_message)
        return {'snapshot':await snapshot(state,body.scene),'message':restore_message}

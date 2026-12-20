"""Saved production settings and explicit actions for Cue Cards."""

from __future__ import annotations

from typing import Annotated, Literal

from fastapi import HTTPException
from pydantic import Field, StringConstraints, ValidationError, model_validator

from .launchpad import QuickPoll
from .stream_intelligence import Strict

Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)]
Board = Annotated[str, Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')]
ChecklistItem = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=140)]


class ShowSource(Strict):
    scene: Name
    source: Name


class ShowSetup(Strict):
    intro: ShowSource | None = None
    outro: ShowSource | None = None
    intro_next_scene: Name | None = None
    outro_next_scene: Name | None = None
    name_graphic: ShowSource | None = None
    board_id: Board | None = None
    polls: list[QuickPoll] = Field(default_factory=list, max_length=8)
    checklist: list[ChecklistItem] = Field(default_factory=list, max_length=10)
    switch_scenes: bool = False


class ShowAction(Strict):
    revision: Annotated[int, Field(ge=0)]
    action: Literal['intro', 'outro', 'show_graphic', 'hide_graphic', 'poll']
    poll_index: Annotated[int, Field(ge=0, lt=8)] | None = None

    @model_validator(mode='after')
    def poll_reference(self):
        if (self.action == 'poll') != (self.poll_index is not None):
            raise ValueError('Choose a saved poll to start.')
        return self


def show_boards(app):
    pad = getattr(app.state, 'launchpad', None)
    return [{'id': row['id'], 'name': row['name']} for row in pad._boards()] if pad is not None else []


def _get_setup(plan):
    try:
        return ShowSetup.model_validate(plan.get('setup') or {})
    except ValidationError:
        raise HTTPException(409, 'Open this show plan and save its setup before using it.') from None


async def inspect_show(app, plan):
    setup = _get_setup(plan)
    obs = app.state.obs
    connected = obs.status == 'connected'
    scenes = set(obs.scenes) if connected else set()
    required = {cue['scene'] for cue in plan['cues'] if cue.get('scene')}
    references = [('Intro', setup.intro, 'media'), ('Outro', setup.outro, 'media'),
                  ('Name graphic', setup.name_graphic, 'items')]
    required.update(target.scene for _, target, _ in references if target)
    required.update(scene for source, scene in ((setup.intro, setup.intro_next_scene), (setup.outro, setup.outro_next_scene)) if source and scene)
    messages = []
    if required and not connected:
        messages.append('Connect OBS to check the saved scenes and sources.')
    elif connected:
        messages.extend(f'OBS scene “{scene}” is missing.' for scene in sorted(required - scenes))
        targets = {}
        for title, target, kind in references:
            if not target or target.scene not in scenes:
                continue
            if target.scene not in targets:
                try:
                    targets[target.scene] = await obs.targets(target.scene)
                except HTTPException:
                    targets[target.scene] = None
            scene_items = targets[target.scene]
            if scene_items is None:
                messages.append(f'Could not check “{target.scene}” in OBS.')
            elif target.source not in scene_items['items'] or target.source not in scene_items[kind]:
                messages.append(f'{title} source “{target.source}” is missing from “{target.scene}”.')
    if setup.board_id and not any(row['id'] == setup.board_id for row in show_boards(app)):
        messages.append('The saved Launchpad board is unavailable.')
    return {'messages': list(dict.fromkeys(messages)), 'checklist': setup.checklist, 'connected': connected}


async def run_show_action(app, plan, payload):
    setup = _get_setup(plan)
    if payload.action == 'poll':
        if payload.poll_index is None or payload.poll_index >= len(setup.polls):
            raise HTTPException(404, 'That saved poll was removed.')
        pad = getattr(app.state, 'launchpad', None)
        if pad is None:
            raise HTTPException(503, 'Launchpad is unavailable. Reopen Mymio and check the chat connection.')
        return (await pad.command('chatbot_poll_start', setup.polls[payload.poll_index].model_dump()))['message']
    media = payload.action in ('intro', 'outro')
    target = getattr(setup, payload.action) if media else setup.name_graphic
    if target is None:
        raise HTTPException(409, 'Choose a source in Edit plan → Show setup first.')
    obs = app.state.obs
    if obs.scene != target.scene:
        raise HTTPException(409, f'Switch to “{target.scene}” in OBS before using this source.')
    next_scene = getattr(setup, f'{payload.action}_next_scene', None) if media else None
    if next_scene:
        from .obs_production import MediaCue

        production = getattr(app.state, 'obs_production', None)
        if production is None:
            raise HTTPException(503, 'OBS production is unavailable. Reopen Mymio and try again.')
        await production.play_then(MediaCue(program=target.scene, source=target.source, next_scene=next_scene))
        return f'Playing “{target.source}”. OBS will switch to “{next_scene}” when the clip ends.'
    return await obs.perform('obs_media' if media else 'obs_visibility', scene=target.scene, source=target.source,
                             show=media, value=None if media else payload.action == 'show_graphic')

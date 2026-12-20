"""Portable show plans, referenced media and safe Launchpad templates."""
from __future__ import annotations

import asyncio
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory, TemporaryFile
from zipfile import BadZipFile, ZIP_STORED, ZipFile

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import FileResponse
from pydantic import Field, ValidationError, field_validator
from starlette.datastructures import UploadFile

from .cue_cards import DATA_KEY, MAX_PLANS, PlanInput
from .launchpad import MAX_BOARDS, Tile
from .launchpad_network import desktop
from .schemas import LiveAppearance, MAX_APPEARANCE_PRESETS
from .storage import new_id
from .stream_intelligence import Strict, commit


router = APIRouter(prefix='/api/production/packs', tags=['Show packs'])
MAX_ARCHIVE = 64 * 1024 * 1024
MAX_FILES = 10
MAX_MANIFEST = 256 * 1024
STYLE_KEYS = {'accent', 'background_color', 'background_opacity', 'font_family', 'font_size', 'align',
              'width', 'height', 'block_layout', 'block_order', 'block_gap', 'panel_padding',
              'enter_animation', 'exit_animation', 'text_animation', 'typography'}
FILE_EXTENSIONS = {'.png', '.webp', '.jpg', '.jpeg', '.gif', '.wav', '.mp3', '.ogg', '.mp4', '.webm', '.mov'}
# Do not transfer arbitrary connection settings, account identifiers, or personal voice/profile IDs.
PORTABLE_ACTIONS = {'obs_scene','obs_replay_capture','obs_mute','obs_mute_temporary','obs_visibility',
                    'obs_media','cue_step','clear_featured_question','show_highlight','wait',
                    'queue_pause','queue_mute','countdown_control','chatbot_poll_prompt'}
ASSET_REGISTRY = 'production_imported_packs'
NAME_OBS_BINDINGS = ('intro', 'outro', 'name_graphic')
SCENE_NEXT_FIELDS = ('intro_next_scene','outro_next_scene')


class Manifest(Strict):
    version: int = Field(ge=1, le=1)
    plan: dict
    board: list[Tile] = Field(default_factory=list, max_length=12)
    style: dict = Field(default_factory=dict)
    files: list[dict] = Field(default_factory=list, max_length=MAX_FILES)
    skipped_buttons: list[str] = Field(default_factory=list, max_length=12)


class ImportChoices(Strict):
    title: str = Field(min_length=1, max_length=90)
    mapping: dict[str, str | None] = Field(default_factory=dict, max_length=80)
    use_board: bool = True
    use_style: bool = True

    @field_validator('title')
    @classmethod
    def title_is_visible(cls, value):
        value = value.strip()
        if not value:
            raise ValueError('Give the imported copy a name.')
        return value


def admin(request, change=False):
    if not desktop(request) or change and request.headers.get('x-mymio-production-tools') != '1':
        raise HTTPException(403, 'Open show packs on the Mymio computer.')
    return request.app.state


def file_name(name):
    if not isinstance(name, str) or Path(name).suffix.lower() not in FILE_EXTENSIONS:
        raise ValueError
    if not name or len(name) > 120 or any(c in name for c in '/\\:') or any(ord(c) < 32 for c in name):
        raise ValueError
    # Save originals only under a generated folder, with portable Windows-safe names.
    if name.strip(' .') != name or any(c in name for c in '<>"|?*') or re.match(r'(?i)^(?:con|aux|nul|prn|com[0-9]|lpt[0-9])\.', name):
        raise ValueError
    return name


def iter_steps(tile):
    for sequence in (tile.steps, tile.alternate_steps or [], *(row.steps for row in tile.toggle_options)):
        yield from sequence


def portable(tile):
    return all(step.action in PORTABLE_ACTIONS for step in iter_steps(tile))


def plan_bindings(plan, board):
    setup = plan.get('setup') or {}
    pairs = set()
    for cue in plan['cues']:
        if cue.get('scene'):
            pairs.add(cue['scene'])
    for kind in NAME_OBS_BINDINGS:
        if setup.get(kind):
            pairs.add(setup[kind]['scene'])
    for kind in SCENE_NEXT_FIELDS:
        if setup.get(kind):
            pairs.add(setup[kind])
    for tile in board:
        for step in iter_steps(tile):
            if getattr(step, 'scene', None):
                pairs.add(step.scene)
    return sorted(pairs)


def appearance(payload):
    return LiveAppearance.model_validate({k:v for k,v in payload.items() if k in STYLE_KEYS}).model_dump()


def source_plan(state, identifier, style_id):
    plan = state.cue_cards._plan(identifier)
    output = deepcopy(plan)
    output.pop('id', None)
    for cue in output['cues']:
        cue.pop('id', None)
    board_id = (output.get('setup') or {}).pop('board_id', None)
    board = next((row for row in state.launchpad._boards() if row['id'] == board_id), None)
    tiles = [Tile.model_validate(row) for row in board['tiles']] if board else []
    settings = state.store.data.get('live_settings') or {}
    raw = next((row['appearance'] for row in settings.get('appearances', []) if row['id'] == style_id), {})
    if style_id and not raw:
        raise HTTPException(404, 'The selected overlay style is missing.')
    return Manifest(version=1,plan=output,board=[row for row in tiles if portable(row)],
                    style={key:value for key,value in raw.items() if key in STYLE_KEYS},
                    skipped_buttons=[row.label for row in tiles if not portable(row)])


def pack_bytes(model, files):
    descriptions = []
    with TemporaryFile() as target:
        with ZipFile(target, 'w', compression=ZIP_STORED) as zip_out:
            seen = set()
            for file in files:
                name = file_name(file.filename)
                if name.casefold() in seen:
                    raise ValueError
                seen.add(name.casefold())
                data = file.file.read(MAX_ARCHIVE + 1)
                if not data or sum(row['bytes'] for row in descriptions) + len(data) > MAX_ARCHIVE:
                    raise ValueError
                descriptions.append({'name':name,'bytes':len(data),'sha256':hashlib.sha256(data).hexdigest()})
                zip_out.writestr('media/' + name, data)
            payload = model.model_copy(update={'files':descriptions}).model_dump(mode='json')
            zip_out.writestr('show.json', json.dumps(payload, ensure_ascii=False, separators=(',',':')))
        target.seek(0)
        return target.read()


def review_bytes(stream, extract=None):
    with ZipFile(stream) as packaged:
        entries = packaged.infolist()
        if len(entries) > MAX_FILES + 1 or len(entries) != len({row.filename.casefold() for row in entries}):
            raise ValueError
        if any(row.is_dir() or (row.external_attr >> 16) & 0o170000 == 0o120000 or row.flag_bits & 1 for row in entries):
            raise ValueError
        manifest = packaged.getinfo('show.json')
        if manifest.file_size > MAX_MANIFEST or sum(row.file_size for row in entries) > MAX_ARCHIVE + MAX_MANIFEST:
            raise ValueError
        payload = Manifest.model_validate_json(packaged.read(manifest))
        names = ['show.json']
        for record in payload.files:
            name = file_name(record.get('name'))
            key = 'media/' + name
            names.append(key)
            if type(record.get('bytes')) is not int or packaged.getinfo(key).file_size != record['bytes']:
                raise ValueError
            content = packaged.read(key)
            if hashlib.sha256(content).hexdigest() != record.get('sha256'):
                raise ValueError
            if extract:
                (extract / name).write_bytes(content)
        if sorted(names) != sorted(row.filename for row in entries):
            raise ValueError
        validated = PlanInput.model_validate({**payload.plan, 'id':None, 'revision':0})
        payload.plan = validated.model_dump(exclude={'revision','id'})
        if any(not portable(tile) for tile in payload.board) or len({tile.id for tile in payload.board}) != len(payload.board):
            raise ValueError
        if payload.style:
            appearance(payload.style)
        return payload


def mapping_plan(payload, choices, selected, obs_scenes):
    plan = deepcopy(payload.plan)
    setup = plan.get('setup')
    def match(scene):
        if not scene:
            return None
        return choices.mapping.get(scene, scene if scene in obs_scenes else None)
    for cue in plan['cues']:
        cue['id'] = new_id()
        cue['scene'] = match(cue.get('scene'))
    if setup:
        setup['board_id'] = selected
        for key in NAME_OBS_BINDINGS:
            bound = setup.get(key)
            if bound:
                scene = match(bound['scene'])
                setup[key] = {**bound,'scene':scene} if scene else None
        for key in SCENE_NEXT_FIELDS:
            if key in setup:
                setup[key] = match(setup[key])
    return {**plan, 'title':choices.title.strip(), 'id':new_id()}


async def import_pack(state, pack, choices, folder):
    cue = state.cue_cards
    live_scenes = set(state.obs.scenes) if state.obs.status == 'connected' else set()
    if any(value and value not in live_scenes for value in choices.mapping.values()):
        raise HTTPException(409, 'An OBS scene changed. Reopen the pack preview and check the assignments.')
    async with cue.lock:
        cue._check(None)
        if len(cue.data['plans']) >= MAX_PLANS:
            raise HTTPException(409, 'Remove a saved show plan before adding more.')
        with state.store.lock:
            changes = {}
            launchpad_boards = list(state.launchpad._boards())
            board = None
            if pack.board and choices.use_board:
                if len(launchpad_boards) >= MAX_BOARDS:
                    raise HTTPException(409, 'Launchpad has no board slots available. Import without the board or free a slot.')
                tiles = []
                for tile in pack.board:
                    valid = True
                    for step in iter_steps(tile):
                        prior = getattr(step, 'scene', None)
                        if prior:
                            scene = choices.mapping.get(prior, prior if prior in live_scenes else None)
                            if not scene:
                                valid = False
                                break
                            step.scene = scene
                    if valid:
                        tile.id = new_id()
                        tile.shortcut = None
                        tile.sticky = False
                        tiles.append(tile.board_data())
                names = {row['name'].casefold() for row in launchpad_boards}
                base = choices.title.strip()[:38]
                name = base if base.casefold() not in names else next(f'{base} {n}' for n in range(2, MAX_BOARDS+2)
                                                                    if f'{base} {n}'.casefold() not in names)
                board = {'id':new_id(),'name':name,'revision':0,'tiles':tiles}
                state.launchpad._check_sticky([*launchpad_boards, board])
                changes['launchpad_boards'] = [*launchpad_boards, board]
            plan = mapping_plan(pack, choices, board['id'] if board else None, live_scenes)
            validated = PlanInput.model_validate({**plan,'revision':cue.data['revision']})
            plan = validated.model_dump(exclude={'revision'})
            updated = {**cue.data, 'plans':[*cue.data['plans'],plan], 'revision':cue.data['revision']+1}
            changes[DATA_KEY] = updated
            if pack.style and choices.use_style:
                saved = state.store.data.get('live_settings') or {}
                styles = saved.get('appearances', [])
                if len(styles) >= MAX_APPEARANCE_PRESETS:
                    raise HTTPException(409, 'There are no overlay style slots available. Import without the style or free a slot.')
                new_style = {'id':new_id(),'name':choices.title.strip()[:80],'appearance':appearance(pack.style)}
                changes['live_settings'] = {**saved,'appearances':[*styles,new_style]}
            current_packs = state.store.data.get(ASSET_REGISTRY) or {}
            if pack.files:
                changes[ASSET_REGISTRY] = {**current_packs,plan['id']:pack.files}
            destination = folder.parent.parent / plan['id']
            if pack.files:
                folder.replace(destination)
            try:
                commit(state.store, **changes)
            except OSError:
                if pack.files:
                    destination.replace(folder)
                raise HTTPException(503, 'Mymio could not save the show pack. Check available storage.') from None
            cue.data = updated
    transport = getattr(state, 'launchpad_connection', None)
    if board and transport:
        transport.notify()
    return {'id':plan['id'],'title':plan['title'],'board_id':board['id'] if board else None,
            'files':pack.files,'skipped_buttons':len(pack.skipped_buttons)+(len(pack.board)-len(board['tiles']) if board else 0)}


def check_size(request):
    value = request.headers.get('content-length', '')
    if not re.fullmatch(r'[0-9]{1,10}', value) or int(value) > MAX_ARCHIVE + MAX_MANIFEST + 65536:
        raise HTTPException(413, 'Choose a show pack with no more than 64 MB of media.')


@router.get('/options')
async def options(request: Request):
    state = admin(request)
    styles = state.store.data.get('live_settings', {}).get('appearances', [])
    return {'plans':[{'id':row['id'],'title':row['title']} for row in state.cue_cards.data['plans']],
            'styles':[{'id':row['id'],'name':row['name']} for row in styles],
            'scenes':list(state.obs.scenes) if state.obs.status == 'connected' else [],
            'imports':state.store.data.get(ASSET_REGISTRY, {})}


@router.post('/export/{identifier}')
async def export_pack(identifier: str, request: Request):
    state = admin(request, True)
    check_size(request)
    async with request.form(max_files=MAX_FILES, max_fields=1) as form:
        selected = form.get('style_id')
        try:
            model = source_plan(state, identifier, selected)
            items = form.getlist('media')
            if any(not isinstance(file, UploadFile) for file in items):
                raise ValueError
            content = await asyncio.to_thread(pack_bytes, model, items)
        except (ValueError, ValidationError, OSError):
            raise HTTPException(422, 'Choose unique image, audio or video filenames under the pack size limit.') from None
    return Response(content, media_type='application/zip', headers={'Content-Disposition':'attachment; filename=mymio-show-pack.zip'})


@router.post('/review')
@router.post('/import')
async def incoming_pack(request: Request):
    state = admin(request, True)
    check_size(request)
    apply = request.url.path.endswith('/import')
    async with request.form(max_files=1, max_fields=1) as form:
        file = form.get('pack')
        if not isinstance(file, UploadFile):
            raise HTTPException(422, 'Choose a Mymio show pack ZIP.')
        root = state.store.root / 'show-packs'
        root.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(dir=root, prefix='.import-') as temporary:
            folder = Path(temporary) / 'media'
            folder.mkdir()
            try:
                payload = await asyncio.to_thread(review_bytes, file.file, folder if apply else None)
                if apply:
                    choices = ImportChoices.model_validate_json(form.get('choices') or '')
                    return await import_pack(state, payload, choices, folder)
            except (BadZipFile, KeyError, ValueError, TypeError, OSError, NotImplementedError):
                raise HTTPException(422, 'This show pack is damaged or uses unsupported content.') from None
    return {'title':payload.plan['title'],'scenes':plan_bindings(payload.plan,payload.board),
            'style':bool(payload.style),'buttons':len(payload.board),'skipped_buttons':payload.skipped_buttons,'files':payload.files}


@router.get('/media/{identifier}/{name}')
async def read_pack_media(identifier: str, name: str, request: Request):
    state = admin(request)
    saved = (state.store.data.get(ASSET_REGISTRY,{}) or {}).get(identifier,[])
    if not re.fullmatch(r'[a-f0-9]{32}', identifier) or not any(row.get('name') == name for row in saved):
        raise HTTPException(404, 'This show pack asset is missing.')
    path = state.store.root / 'show-packs' / identifier / file_name(name)
    if not path.is_file() or path.is_symlink():
        raise HTTPException(404, 'This show pack asset is missing.')
    return FileResponse(path, filename=name, headers={'X-Content-Type-Options':'nosniff'})

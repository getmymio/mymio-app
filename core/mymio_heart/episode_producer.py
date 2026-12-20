"""Scoped backstage production on the isolated Guest Room listener."""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import re
import secrets
from time import monotonic, time
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import Field

from .launchpad_network import desktop
from .live_captions import tokens
from .stream_intelligence import Strict, commit


router = APIRouter(prefix='/api/production/episode-producer', tags=['Backstage producer'])
ASSETS = Path(__file__).with_name('guest_assets')
KEY = 'episode_producer'
NO_CACHE = {'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer'}
ACCESS = re.compile(r'[A-Za-z0-9_-]{32}')
Identifier = Annotated[str, Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')]
Guest = Annotated[str, Field(pattern=r'^[A-Za-z0-9_-]{32}$')]


class InviteInput(Strict):
    plan: Identifier
    name: str = Field(min_length=1, max_length=70)
    scope: Literal['read', 'operate'] = 'read'
    hours: Literal[1, 4, 8] = 4


class GuestPrompt(Strict):
    plan: Identifier
    guest: Guest
    share: bool
    general_script: bool = False


class Script(Strict):
    plan: Identifier
    cue: Identifier
    guest: Guest
    text: str = Field(max_length=5000)


class BoardItem(Strict):
    plan: Identifier
    label: str = Field(min_length=1, max_length=70)
    scene: str = Field(min_length=1, max_length=256)
    source: str = Field(min_length=1, max_length=256)
    kind: Literal['play', 'show', 'hide']


class CueStep(Strict):
    action: Literal['previous', 'next']
    revision: int = Field(ge=0)


class SendMedia(Strict):
    item: Identifier


class RemoteLine(Strict):
    cue: Identifier
    index: int = Field(ge=0, le=1000)


class Address(Strict):
    public_address: str | None = Field(default=None, max_length=512)


@dataclass(slots=True)
class Invitation:
    id: str
    plan: str
    name: str
    scope: str
    expires: float
    code: str
    ticket: str | None = None
    last_seen: float = 0.
    recent_write: float = 0.


def readable_lines(script):
    """Line IDs stay stable across displays, including scripts with no newlines."""
    lines = []
    for text in script.splitlines():
        words = text.split()
        for start in range(0, len(words), 18):
            part = ' '.join(words[start:start + 18])
            if part:
                lines.append(part)
    return lines


def match_spoken_line(lines, at, speech):
    """Find a nearby line from distinctive words, with no auto-scroll on ambiguity."""
    words = set(tokens(speech))
    if len(words) < 3:
        return None
    scores = []
    for index in range(at, min(len(lines), at + 4)):
        target = set(tokens(lines[index]))
        overlap = len(target & words)
        if overlap >= 3 and overlap / len(words) >= .72 and overlap / len(target) >= .5:
            scores.append((overlap / len(words | target), index))
    scores.sort(reverse=True)
    if not scores or len(scores) > 1 and scores[0][0] - scores[1][0] < .1:
        return None
    return scores[0][1]


class EpisodeProducer:
    def __init__(self, state):
        self.state = state
        self.links: dict[str, Invitation] = {}
        self.shares: dict[str, GuestPrompt] = {}
        self.pending = []
        self.marks: dict[str, tuple[str, str, int]] = {}

    @property
    def room(self):
        return self.state.guest_room

    @property
    def cards(self):
        return self.state.cue_cards

    def has_active_links(self):
        now = time()
        plans = {row['id'] for row in self.cards.data['plans']}
        self.links = {key: row for key, row in self.links.items() if row.expires > now and row.plan in plans}
        self.pending = [row for row in self.pending if row['expires'] > now and row['link'] in self.links]
        return bool(self.links)

    def clear_guest_shares(self):
        self.shares.clear()

    def plan(self, key):
        return self.cards._plan(key)

    def current(self, plan):
        run = self.cards.data['run']
        if run and run['plan_id'] == plan['id']:
            for index, cue in enumerate(plan['cues']):
                if cue['id'] == run['cue_id']:
                    return cue, index, run
        return plan['cues'][0], 0, None

    def scripts_for(self, plan):
        return self.state.store.data.get(KEY, {}).get(plan, {}).get('scripts', {})

    def board_for(self, plan):
        return self.state.store.data.get(KEY, {}).get(plan, {}).get('board', [])

    def save(self, plan, **values):
        store = self.state.store
        with store.lock:
            remaining = {row['id'] for row in self.cards.data['plans']}
            old = {key: value for key, value in store.data.get(KEY, {}).items() if key in remaining}
            old[plan] = {**old.get(plan, {}), **values}
            commit(store, **{KEY: old})

    def guest_lines(self, guest):
        share = self.shares.get(guest.id)
        if not share or not share.share:
            raise HTTPException(404, 'The host has not shared a script with you.')
        plan = self.plan(share.plan)
        cue, index, run = self.current(plan)
        text = self.scripts_for(share.plan).get(cue['id'], {}).get(guest.id, '')
        if not text and share.general_script:
            text = cue.get('script') or ''
        return {'title': cue['title'], 'cue': cue['id'], 'number': index + 1, 'active': run is not None,
                'lines': readable_lines(text)}

    def health(self):
        capture = self.room.iso.snapshot()
        return [{'name': guest.name, 'connected':guest.connected, 'ready':guest.connected and guest.ready,
                 'recording':capture['guests'].get(guest.id, {}).get('state')} for guest in self.room.guests()]

    def desk(self, key):
        plan = self.plan(key)
        cue, _, run = self.current(plan)
        self.has_active_links()
        base = self.room.public_address or f'http://127.0.0.1:{self.room.port}'
        obs = self.state.obs
        return {'plan':key,'name':plan['title'],'cue':cue['id'],'active':run is not None,
                'running_with_scenes':bool(run and run['scene_switching']),
                'guests':[{'id':guest.id,'name':guest.name,'scripts':{cue_id:entries[guest.id] for cue_id,entries in self.scripts_for(key).items() if guest.id in entries},
                           'shared': bool((share := self.shares.get(guest.id)) and share.plan==key and share.share),
                           'general_script':bool(share and share.plan==key and share.general_script)}
                          for guest in self.room.guests()],
                'tunnel':self.room.tunnel_state, 'public_address':self.room.public_address,
                'connection_note':self.room.message, 'guest_port':self.room.port,
                'links':[{'id':row.id,'name':row.name,'scope':row.scope,'expires':row.expires,
                          'connected':0 < monotonic()-row.last_seen < 12 if row.last_seen else False,
                          'joined':row.ticket is not None,
                          'url':None if row.ticket else f'{base}/producer/#{row.code}'}
                         for row in self.links.values() if row.plan==key],
                'media':self.board_for(key),
                'requests':[{field:row[field] for field in ('id', 'item', 'producer')}
                            for row in self.pending if row['plan']==key],
                'program':obs.scene if obs.status=='connected' else None,
                'scenes':list(obs.scenes) if obs.status=='connected' else []}

    async def invite(self, body):
        name = ' '.join(body.name.split())
        if not name:
            raise HTTPException(422, 'Enter the producer’s display name.')
        self.plan(body.plan)
        await self.room.ensure_capture_receiver()
        if self.has_active_links() and len(self.links)>=12:
            raise HTTPException(409, 'Revoke an older producer invitation before creating another.')
        key = secrets.token_hex(12)
        self.links[key] = Invitation(key,body.plan,name,body.scope,time()+body.hours*3600,secrets.token_urlsafe(24))
        return self.desk(body.plan)

    def invitation(self, request, join=False):
        code = request.headers.get('x-producer-ticket','')
        if request.headers.get('sec-fetch-site') not in (None,'same-origin'):
            raise HTTPException(403, 'Open the producer invitation in its own browser tab.')
        if ACCESS.fullmatch(code):
            self.has_active_links()
            for row in self.links.values():
                expected = row.code if join else row.ticket
                if expected and secrets.compare_digest(code,expected):
                    self.plan(row.plan)
                    return row
        raise HTTPException(404, 'This producer link has expired or was revoked.')

    def require_operator(self, invite):
        if self.links.get(invite.id) is not invite or invite.expires<=time() or invite.scope!='operate':
            raise HTTPException(403, 'This invitation has view-only access or has expired.')

    def producer_view(self, invite):
        invite.last_seen = monotonic()
        plan = self.plan(invite.plan)
        cue,index,run = self.current(plan)
        return {'producer':invite.name,'show':plan['title'],'can_operate':invite.scope=='operate',
                'can_move':bool(run and not run['scene_switching'] and not self.cards.scene_pending),
                'revision':self.cards.data['revision'],'cue':cue['id'],'title':cue['title'],
                'active':run is not None,'number':index+1,'total':len(plan['cues']),'started_at':run and run['started_at'],
                'lines':readable_lines(cue.get('script') or ''),'guests':self.health(),
                'media':[{'id':row['id'],'label':row['label'],'kind':row['kind']} for row in self.board_for(invite.plan)]}

    async def move(self, invite, change):
        async with self.cards.lock:
            self.require_operator(invite)
            self.cards._check(change.revision)
            _, _, run = self.current(self.plan(invite.plan))
            if not run or run['scene_switching'] or self.cards.scene_pending:
                raise HTTPException(409, 'Start this show with automatic OBS scene switching off before moving cues remotely.')
            await self.cards._move(change.action,run)
        return self.producer_view(invite)

    def queue_media(self, invite, body):
        self.require_operator(invite)
        self.media_item(invite.plan, body.item)
        if not self.current(self.plan(invite.plan))[2]:
            raise HTTPException(409, 'Start this show in Cue Cards before queuing a media cue.')
        if monotonic() - invite.recent_write < .5:
            raise HTTPException(429, 'Give the previous media request a moment.')
        invite.recent_write = monotonic()
        self.has_active_links()
        if any(row['plan']==invite.plan and row['item']==body.item for row in self.pending):
            return
        if len(self.pending)>=24:
            raise HTTPException(409, 'The host needs to clear the media request list.')
        self.pending.append({'id':secrets.token_hex(12),'item':body.item,'producer':invite.name,'link':invite.id,
                             'plan':invite.plan,'expires':time()+180})

    def media_item(self, plan, identifier):
        row = next((row for row in self.board_for(plan) if row['id']==identifier),None)
        if row is None:
            raise HTTPException(404, 'This media cue is no longer on the board.')
        return row

    def read_line(self, plan):
        cue, _, run = self.current(self.plan(plan))
        active = run and (cue['id'], run['started_at'])
        selected, started, index = self.marks.get(plan, (None, None, 0))
        return {'cue':cue['id'] if run else None, 'line':index if active==(selected, started) else 0}

    def heard(self, text):
        run = self.cards.data['run']
        if run:
            key = run['plan_id']
            cue, _, _ = self.current(self.plan(key))
            lines = readable_lines(cue.get('script') or cue.get('notes') or '')
            active = (cue['id'], run['started_at'])
            selected, started, at = self.marks.get(key,(None, None, 0))
            index = match_spoken_line(lines,at if active==(selected, started) else 0,text)
            if index is not None:
                self.marks[key] = (*active,index)


def local(request, change=False):
    if not desktop(request) or change and request.headers.get('x-mymio-production-tools')!='1':
        raise HTTPException(403, 'Use Cue Cards on the Mymio computer to manage producer access.')
    return request.app.state.episode_producer


def private(data):
    return JSONResponse(data, headers=NO_CACHE)


@router.get('/plan/{plan}')
async def status(plan: Identifier, request: Request):
    return private(local(request).desk(plan))


@router.post('/invites')
async def invite(body: InviteInput, request: Request):
    return private(await local(request, True).invite(body))


@router.delete('/invites/{identifier}')
async def revoke(identifier: Identifier, request: Request):
    service = local(request, True)
    service.links.pop(identifier,None)
    service.has_active_links()
    return private({'revoked':True})


@router.put('/sharing')
async def sharing(body: GuestPrompt, request: Request):
    service = local(request, True)
    service.plan(body.plan)
    service.room.guest_required(body.guest)
    if body.share:
        service.shares[body.guest] = body
    else:
        service.shares.pop(body.guest,None)
    return private(service.desk(body.plan))


@router.put('/script')
async def script(body: Script, request: Request):
    service = local(request, True)
    plan = service.plan(body.plan)
    service.room.guest_required(body.guest)
    if not any(cue['id']==body.cue for cue in plan['cues']):
        raise HTTPException(409, 'Select a saved cue first.')
    scripts = dict(service.scripts_for(body.plan))
    row = dict(scripts.get(body.cue, {}))
    active_guests = {guest.id for guest in service.room.guests()}
    row = {key:value for key,value in row.items() if key in active_guests}
    if body.text.strip():
        row[body.guest] = body.text.strip()
    else:
        row.pop(body.guest,None)
    scripts[body.cue] = row
    service.save(body.plan, scripts=scripts)
    return private(service.desk(body.plan))


@router.post('/connection')
async def make_connection(request: Request):
    service = local(request, True)
    await service.room.ensure_capture_receiver()
    snapshot = await service.room.quick(allow_empty=True)
    return private({'tunnel':snapshot['tunnel']})


@router.put('/connection')
async def named_connection(body: Address, request: Request):
    service = local(request, True)
    await service.room.ensure_capture_receiver()
    snapshot = await service.room.set_address(body.public_address,allow_empty=True)
    return private({'public_address':snapshot['public_address']})


@router.post('/media')
async def add_media(body: BoardItem, request: Request):
    service = local(request, True)
    service.plan(body.plan)
    targets = await request.app.state.obs.targets(body.scene)
    if body.source not in targets['items'] or body.kind=='play' and body.source not in targets['media']:
        raise HTTPException(409, 'Choose an existing OBS source in this scene.')
    board = service.board_for(body.plan)
    if len(board)>=20:
        raise HTTPException(409, 'Remove a media cue before adding more to this show.')
    row = {**body.model_dump(exclude={'plan'}),'id':secrets.token_hex(12)}
    service.save(body.plan,board=[*board,row])
    return private(service.desk(body.plan))


@router.delete('/plan/{plan}/media/{identifier}')
async def remove_media(plan: Identifier, identifier: Identifier, request: Request):
    service = local(request, True)
    service.plan(plan)
    service.save(plan,board=[row for row in service.board_for(plan) if row['id']!=identifier])
    service.pending = [row for row in service.pending if row['item']!=identifier]
    return private(service.desk(plan))


@router.post('/plan/{plan}/media/{identifier}/take')
async def take_media(plan: Identifier, identifier: Identifier, request: Request):
    service = local(request, True)
    board = service.media_item(plan,identifier)
    if not service.current(service.plan(plan))[2]:
        raise HTTPException(409, 'Start this show before taking media live.')
    obs = request.app.state.obs
    async with obs._action_lock:
        socket = obs._connected_socket()
        scene = await obs._program_scene(socket)
        if scene!=board['scene']:
            raise HTTPException(409, f'Switch to {board["scene"]} in OBS before taking this media cue.')
        if board['kind']=='play':
            await obs._media(socket,board['source'],scene,True)
        else:
            item_id, enabled = await obs._scene_source(socket,scene,board['source'])
            show = board['kind']=='show'
            if show!=enabled:
                await obs._set_visible(socket,scene,item_id,show)
    service.pending = [row for row in service.pending if row['item']!=identifier]
    return private(service.desk(plan))


@router.delete('/requests/{identifier}')
async def dismiss_request(identifier: Identifier, request: Request):
    service = local(request, True)
    service.pending = [row for row in service.pending if row['id']!=identifier]
    return private({'dismissed':True})


@router.get('/plan/{plan}/follow')
async def read_line(plan: Identifier, request: Request):
    return private(local(request).read_line(plan))


@router.put('/plan/{plan}/follow')
async def set_line(plan: Identifier, body: RemoteLine, request: Request):
    service = local(request, True)
    cue, _, run = service.current(service.plan(plan))
    if not run or cue['id']!=body.cue:
        raise HTTPException(409,'The cue changed. Reopen the current script.')
    lines = readable_lines(cue.get('script') or cue.get('notes') or '')
    if body.index >= max(1, len(lines)):
        raise HTTPException(422, 'Choose a line in the current script.')
    service.marks[plan] = (cue['id'],run['started_at'],body.index)
    return private(service.read_line(plan))


def add_guest_routes(app, room):
    def available():
        service = getattr(room.state,'episode_producer',None)
        if not service:
            raise HTTPException(404, 'Backstage producer is unavailable.')
        return service

    @app.get('/producer/')
    async def producer_page():
        return FileResponse(ASSETS / 'episode-producer.html',headers=NO_CACHE)

    @app.get('/producer/{asset}')
    async def producer_asset(asset: Literal['episode-producer.js','episode-producer.css','episode-guest-prompt.js']):
        return FileResponse(ASSETS / asset,headers=NO_CACHE)

    @app.post('/producer-api/join')
    async def join(request: Request):
        service = available()
        invitation = service.invitation(request, join=True)
        if invitation.ticket:
            raise HTTPException(409, 'This invitation is already in use. Ask the host for a fresh link.')
        invitation.ticket = secrets.token_urlsafe(24)
        return private({'ticket':invitation.ticket,**service.producer_view(invitation)})

    @app.get('/producer-api/desk')
    async def remote_status(request: Request):
        service = available()
        return private(service.producer_view(service.invitation(request)))

    @app.post('/producer-api/cue')
    async def remote_cue(body: CueStep, request: Request):
        service = available()
        invitation = service.invitation(request)
        return private(await service.cards._own(service.move,invitation,body))

    @app.post('/producer-api/media')
    async def remote_media(body: SendMedia, request: Request):
        service = available()
        service.queue_media(service.invitation(request),body)
        return private({'queued':True})

    @app.get('/guest-api/episode-script')
    async def shared_script(request: Request):
        return private(available().guest_lines(room.authorize(request)))

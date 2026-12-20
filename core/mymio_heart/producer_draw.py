"""Bounded, invitation-scoped collaboration on a transparent OBS canvas."""
from __future__ import annotations

import math
import secrets
from pathlib import Path
from time import monotonic
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import Field

from .launchpad_network import desktop
from .stream_intelligence import Strict

router = APIRouter(prefix='/api/production/draw', tags=['Screen drawing'])
OUTPUT = '/api/production/draw/output'
ASSETS = Path(__file__).with_name('guest_assets')
NO_CACHE = {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}
SAFE_PAGE = {**NO_CACHE, 'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'"}
COLOR = Literal['yellow', 'red', 'blue', 'green', 'white', 'black']
RATIO = Literal['landscape', 'portrait']
UNIT = Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]
ASSET = Literal['producer-draw.js', 'producer-draw.css', 'producer-draw-host.js', 'producer-draw-output.js']
MAX_STROKES = 120
PERMANENT = 0


class Point(Strict):
    x: UNIT
    y: UNIT


class Stroke(Strict):
    tool: Literal['pen', 'highlighter', 'arrow']
    color: COLOR
    width: int = Field(ge=2, le=40)
    points: list[Point] = Field(min_length=2, max_length=96)


class Board(Strict):
    ratio: RATIO
    publish: bool
    lifetime_seconds: Literal[0, 10, 30, 60, 180]


class Grant(Strict):
    guest_id: str = Field(min_length=1, max_length=64)
    duration_seconds: Literal[0, 60, 300, 900]


class GuestConsent(Strict):
    enabled: bool


class ProducerDraw:
    def __init__(self, state):
        self.state = state
        self.board = Board(ratio='landscape', publish=False, lifetime_seconds=60)
        self.grants: dict[str, float] = {}
        self.consented: set[str] = set()
        self.strokes: list[dict] = []
        self.next_write: dict[str, float] = {}

    def guest_access(self, guest):
        return int(math.ceil(max(0., self.grants.get(guest.id, 0.) - monotonic()))) if guest.connected else 0

    def private(self):
        return bool(getattr(getattr(self.state, 'obs_audio_mixer', None), 'privacy_active', False))

    def is_drawing(self, guest):
        return self.guest_access(guest) > 0 and guest.id in self.consented

    def guest_info(self, guest):
        return {'seconds': self.guest_access(guest), 'enabled': self.is_drawing(guest), 'ratio': self.board.ratio}

    def status(self, *, output=False):
        now = monotonic()
        self.strokes = [stroke for stroke in self.strokes if not stroke['expires'] or stroke['expires'] > now]
        reveal = self.board.publish and not self.private()
        rows = [] if output and not reveal else self.strokes
        return {'ratio': self.board.ratio, 'publish': reveal, 'strokes': [self.serialize(row) for row in rows]}

    @staticmethod
    def serialize(row):
        return {key: row[key] for key in ('id', 'tool', 'color', 'width', 'points')}

    def host_state(self):
        guests = getattr(self.state, 'guest_room', None)
        return {**self.status(), 'board': self.board.model_dump(), 'output': OUTPUT,
                'guests': [{'id': guest.id, 'name': guest.name, 'connected': guest.connected,
                            **self.guest_info(guest)} for guest in guests.guests()] if guests else []}

    def configure(self, board):
        if self.private() and board.publish:
            raise HTTPException(409, 'End Privacy Shield before publishing the drawing.')
        if board.ratio != self.board.ratio:
            if self.board.publish or board.publish:
                raise HTTPException(409, 'Hide the drawing from OBS before changing its format.')
            self.strokes.clear()
        self.board = board

    def change_grant(self, body):
        guest = self.state.guest_room.guest_required(body.guest_id)
        if body.duration_seconds:
            self.grants[guest.id] = monotonic() + body.duration_seconds
        else:
            self.revoke(guest.id, remove_marks=True)

    def revoke(self, guest_id, *, remove_marks=False):
        self.grants.pop(guest_id, None)
        self.consented.discard(guest_id)
        self.next_write.pop(guest_id, None)
        if remove_marks:
            self.strokes = [row for row in self.strokes if row['actor'] != guest_id]

    def agree(self, guest, enabled):
        if enabled:
            if not self.guest_access(guest):
                raise HTTPException(403, 'Ask the host for access before joining the drawing.')
            self.consented.add(guest.id)
        else:
            self.consented.discard(guest.id)

    def add(self, body, guest=None):
        if self.private():
            raise HTTPException(409, 'Drawing is paused while Privacy Shield is active.')
        if guest is not None and not self.is_drawing(guest):
            raise HTTPException(403, 'The host must allow drawing. Then choose Join drawing.')
        now = monotonic()
        actor = guest.id if guest else 'host'
        if now < self.next_write.get(actor, 0.):
            raise HTTPException(429, 'Give the canvas a moment between strokes.')
        self.next_write[actor] = now + (.09 if guest is None else .18)
        lifetime = self.board.lifetime_seconds
        # Guest annotations always clear after a short period, even on a board with permanent host marks.
        if guest is not None:
            lifetime = min(lifetime or 60, 60, self.guest_access(guest))
        self.strokes.append({**body.model_dump(), 'id': secrets.token_hex(8), 'actor': actor,
                             'expires': now + lifetime if lifetime else PERMANENT})
        self.strokes = self.strokes[-MAX_STROKES:]

    def undo(self, guest=None):
        if guest is not None and not self.is_drawing(guest):
            raise HTTPException(403, 'Drawing permission has expired.')
        if guest is None:
            if self.strokes:
                self.strokes.pop()
            return
        for index in range(len(self.strokes)-1, -1, -1):
            if self.strokes[index]['actor'] == guest.id:
                self.strokes.pop(index)
                return

    def reset_guests(self):
        self.grants.clear()
        self.consented.clear()
        self.next_write = {key: value for key, value in self.next_write.items() if key == 'host'}
        self.strokes = [row for row in self.strokes if row['actor'] == 'host']


def service(request, write=False):
    if not desktop(request) or write and request.headers.get('x-mymio-production-tools') != '1':
        raise HTTPException(403, 'Open the Live production workspace on this computer.')
    return request.app.state.producer_draw


def render(data):
    return JSONResponse(data, headers=NO_CACHE)


@router.get('')
async def get_host(request: Request):
    return render(service(request).host_state())


@router.put('')
async def set_board(body: Board, request: Request):
    draw = service(request, True)
    draw.configure(body)
    return render(draw.host_state())


@router.post('/access')
async def set_access(body: Grant, request: Request):
    draw = service(request, True)
    draw.change_grant(body)
    return render(draw.host_state())


@router.post('/stroke')
async def add_stroke(body: Stroke, request: Request):
    draw = service(request, True)
    draw.add(body)
    return render(draw.host_state())


@router.post('/undo')
async def undo(request: Request):
    draw = service(request, True)
    draw.undo()
    return render(draw.host_state())


@router.post('/clear')
async def clear(request: Request):
    draw = service(request, True)
    draw.strokes.clear()
    return render(draw.host_state())


@router.get('/host')
async def host(request: Request):
    service(request)
    return FileResponse(ASSETS / 'producer-draw-host.html', headers=SAFE_PAGE)


@router.get('/output')
async def output(request: Request):
    service(request)
    return FileResponse(ASSETS / 'producer-draw-output.html', headers=SAFE_PAGE)


@router.get('/output/state')
async def output_state(request: Request):
    return render(service(request).status(output=True))


@router.get('/assets/{filename}')
async def asset(filename: ASSET, request: Request):
    service(request)
    return FileResponse(ASSETS / filename, headers=NO_CACHE)


def add_guest_routes(app, room):
    def guest_access(request):
        person = room.authorize(request)
        draw = getattr(room.state, 'producer_draw', None)
        if draw is None:
            raise HTTPException(404, 'Drawing is unavailable for this room.')
        return draw, person

    @app.get('/guest-api/draw')
    async def get_guest_draw(request: Request):
        draw, person = guest_access(request)
        if not draw.is_drawing(person):
            raise HTTPException(403, 'Join the drawing first.')
        return render(draw.status())

    @app.post('/guest-api/draw/access')
    async def guest_agrees(body: GuestConsent, request: Request):
        draw, person = guest_access(request)
        draw.agree(person, body.enabled)
        return render({'access': draw.guest_info(person), **draw.status()})

    @app.post('/guest-api/draw/stroke')
    async def guest_stroke(body: Stroke, request: Request):
        draw, person = guest_access(request)
        draw.add(body, guest=person)
        return render(draw.status())

    @app.post('/guest-api/draw/undo')
    async def guest_undo(request: Request):
        draw, person = guest_access(request)
        draw.undo(guest=person)
        return render(draw.status())

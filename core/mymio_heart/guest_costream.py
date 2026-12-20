"""One-show Restream Pairs invitations shared privately through Guest Room."""
from __future__ import annotations

import secrets
from typing import Literal
from urllib.parse import urlsplit

from fastapi import HTTPException, Request
from pydantic import Field, field_validator

from .observability import observe
from .stream_intelligence import Strict


class Pairing(Strict):
    event: str = Field(min_length=1, max_length=96)
    url: str = Field(max_length=1024)

    @field_validator('event')
    @classmethod
    def title(cls, value):
        result = ' '.join(value.split())
        if not result:
            raise ValueError('Name the broadcast this invitation applies to.')
        return result

    @field_validator('url')
    @classmethod
    def invitation(cls, value):
        value = value.strip()
        address = urlsplit(value)
        host = address.hostname or ''
        if (address.scheme != 'https' or not (host == 'restream.io' or host.endswith('.restream.io'))
                or address.username or address.password or address.port is not None
                or not (address.path.strip('/') or address.query or address.fragment)
                or any(char.isspace() or ord(char) < 32 or char == '\\' for char in value)):
            raise ValueError('Paste the HTTPS invitation copied from Restream’s Paired Channels menu.')
        return value


class Choice(Strict):
    id: str = Field(pattern=r'^[a-f0-9]{24}$')
    state: Literal['connected', 'declined']


def project(room, *, guest=False):
    invitation = room.costream
    if invitation is None:
        return None
    return {**{key: invitation[key] for key in ('id', 'event', 'status')},
            'url': invitation['url'] if guest and invitation['status'] != 'declined' else None}


def mount_host(router, authorize):
    @router.put('/guests/{identifier}/costream')
    async def publish(identifier: str, value: Pairing, request: Request):
        authorize(request, True)
        room = request.app.state.guest_room
        guest = room.active(identifier)
        if guest is None:
            raise HTTPException(404, 'This guest invitation expired. Create a new Guest Room invitation.')
        guest.costream = {'id': secrets.token_hex(12), 'event': value.event, 'url': value.url, 'status': 'shared'}
        observe(room.state.store, category='stream', event='guest_costream_shared',
                message='Shared a co-stream invitation privately with a Guest Room participant.')
        return room.snapshot()

    @router.delete('/guests/{identifier}/costream')
    async def withdraw(identifier: str, request: Request):
        authorize(request, True)
        room = request.app.state.guest_room
        guest = room.active(identifier)
        if guest is None:
            raise HTTPException(404, 'This guest invitation expired.')
        guest.costream = None
        return room.snapshot()


def mount_guest(app, service):
    @app.post('/guest-api/costream')
    async def choose(value: Choice, request: Request):
        room = service.authorize(request)
        invitation = room.costream
        if not invitation or invitation['id'] != value.id:
            raise HTTPException(409, 'This co-stream invitation changed. Ask the host for the current link.')
        invitation['status'] = value.state
        return service.guest_state(room)

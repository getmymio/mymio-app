"""Optional local Meld Studio controls using its documented Qt WebChannel API."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
import re
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field
from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException

from .production_readiness import workstation
from .stream_intelligence import Strict


router = APIRouter(prefix='/api/production/meld',tags=['Meld Studio controls'])
ENDPOINT = 'ws://127.0.0.1:13376'
SUPPORTED = {'setStagedScene','showStagedScene','showScene','toggleMute','toggleMonitor','toggleLayer','toggleRecord'}
IDENTIFIER = re.compile(r'[A-Fa-f0-9]{32}')


class MeldCommand(Strict):
    action: Literal['stage','take','mute','monitor','layer','record']
    target: str | None = Field(default=None,pattern=r'^[A-Fa-f0-9]{32}$')
    program: str | None = Field(default=None,pattern=r'^[A-Fa-f0-9]{32}$')
    expected: bool | None = None


class Channel:
    def __init__(self,socket):
        self.socket = socket
        self.methods = {}
        self.properties = {}

    async def send(self,message):
        await self.socket.send(json.dumps(message,separators=(',',':')))

    async def result(self,identifier):
        async with asyncio.timeout(2):
            for _ in range(40):
                reply = json.loads(await self.socket.recv())
                if isinstance(reply,dict) and reply.get('type')==10 and reply.get('id')==identifier:
                    return reply.get('data')
        raise HTTPException(502,'Meld did not confirm this request.')

    async def start(self):
        await self.send({'type':3,'id':1})
        reply = await self.result(1)
        root = reply.get('meld') if isinstance(reply,dict) else None
        if not isinstance(root,dict):
            raise HTTPException(502,'Meld did not expose its producer controls.')
        self.methods = {row[0]:row[1] for row in root.get('methods',[])
                        if isinstance(row,list) and len(row)==2 and isinstance(row[0],str)
                        and row[0] in SUPPORTED and type(row[1]) is int}
        self.properties = {row[1]:row[3] for row in root.get('properties',[])
                           if isinstance(row,list) and len(row)==4 and isinstance(row[1],str)}
        await self.send({'type':4})

    async def invoke(self,name,*arguments):
        if name not in self.methods:
            raise HTTPException(409,'This version of Meld does not offer that control.')
        await self.send({'type':6,'object':'meld','method':self.methods[name],'args':arguments,'id':2})
        await self.result(2)

    def snapshot(self):
        session = self.properties.get('session')
        rows = session.get('items') if isinstance(session,dict) else {}
        if not isinstance(rows,dict):
            rows = {}
        output = {'scenes':[],'audio':[],'layers':[],'program':None,'preview':None,
                  'recording':None,'streaming':None,'controls':sorted(self.methods),'connected':True}
        for key,value in rows.items():
            if not IDENTIFIER.fullmatch(key) or not isinstance(value,dict) or not isinstance(value.get('name'),str):
                continue
            row = {'id':key,'name':value['name'][:120]}
            kind = value.get('type')
            if kind=='scene':
                if value.get('current') is True:
                    output['program'] = key
                if value.get('staged') is True:
                    output['preview'] = key
                output['scenes'].append(row)
            elif kind=='track':
                output['audio'].append({**row,'muted':value.get('muted') is True,'monitoring':value.get('monitoring') is True})
            elif kind=='layer' and isinstance(value.get('parent'),str) and IDENTIFIER.fullmatch(value['parent']):
                output['layers'].append({**row,'scene':value['parent'],'visible':value.get('visible') is True})
        for key,prop in (('recording','isRecording'),('streaming','isStreaming')):
            value = self.properties.get(prop)
            if type(value) is bool:
                output[key]=value
        return output


@asynccontextmanager
async def local_channel():
    try:
        async with connect(ENDPOINT,open_timeout=1,close_timeout=.4,max_size=2**20,proxy=None) as socket:
            channel = Channel(socket)
            await channel.start()
            yield channel
    except (OSError,WebSocketException,TimeoutError,ValueError):
        raise HTTPException(503,'Open Meld Studio on this computer and check that its WebChannel is available.') from None


async def meld_snapshot():
    async with local_channel() as channel:
        return channel.snapshot()


def target(snapshot,collection,identifier):
    return next((row for row in snapshot[collection] if row['id']==identifier),None)


def stale():
    return HTTPException(409,'Meld changed outside Mymio. Refresh the controls before trying again.')


async def command(channel,value):
    info = channel.snapshot()
    action = value.action
    if action in {'stage','take'}:
        if not target(info,'scenes',value.target) or (action=='take' and (info['program']!=value.program or info['preview']!=value.target)):
            raise stale()
        if action=='take':
            await channel.invoke('showScene',value.target)
        else:
            await channel.invoke('setStagedScene',value.target)
        return
    if action=='record':
        if info['recording'] is not value.expected or value.expected is None:
            raise stale()
        await channel.invoke('toggleRecord')
        return
    if action=='layer':
        row = target(info,'layers',value.target)
        if not row or row['scene']!=value.program or row['visible'] is not value.expected:
            raise stale()
        await channel.invoke('toggleLayer',row['scene'],row['id'])
        return
    row = target(info,'audio',value.target)
    prop = 'muted' if action=='mute' else 'monitoring'
    if not row or row[prop] is not value.expected:
        raise stale()
    await channel.invoke('toggleMute' if action=='mute' else 'toggleMonitor',row['id'])


def observed(info,value):
    if value.action in {'stage','take'}:
        return info['preview' if value.action=='stage' else 'program']==value.target
    if value.action=='record':
        return info['recording'] is (not value.expected)
    group,key = {'mute':('audio','muted'),'monitor':('audio','monitoring'),'layer':('layers','visible')}[value.action]
    row = target(info,group,value.target)
    return row is not None and row[key] is (not value.expected)


@router.get('')
async def read_meld(request: Request):
    workstation(request)
    try:
        return await meld_snapshot()
    except HTTPException as error:
        return {'connected':False,'message':error.detail}


@router.post('')
async def control_meld(value: MeldCommand,request: Request):
    state = workstation(request,True)
    async with state.meld_commands:
        async with local_channel() as channel:
            await command(channel,value)
        for _ in range(5):
            status = await meld_snapshot()
            if observed(status,value):
                return status
            await asyncio.sleep(.2)
    raise HTTPException(504,'Meld did not confirm the change. Refresh before retrying.')

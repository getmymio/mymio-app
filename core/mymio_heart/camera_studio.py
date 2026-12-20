"""On-computer camera previews and signaling for processed OBS camera feeds."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import json
from pathlib import Path
import secrets
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from pydantic import Field

from .launchpad_network import desktop
from .production_readiness import workstation
from .stream_intelligence import Strict


router = APIRouter(prefix='/api/production/camera', tags=['Camera studio'])
DIRECTORY = Path(__file__).with_name('camera_assets')
PREFIX = '/api/production/camera'
SOURCE_NAME = 'Mymio Camera'
SOURCE_URL = 'http://127.0.0.1:8765' + PREFIX + '/output/'
CLIENTS = 4
SIGNAL_LIMIT = 32 * 1024


class Placement(Strict):
    scene: str = Field(min_length=1, max_length=256)


@dataclass(eq=False)
class Peer:
    socket: WebSocket
    key: str = field(default_factory=lambda:secrets.token_hex(8))
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    async def send(self, message):
        try:
            async with asyncio.timeout(2):
                async with self.lock:
                    await self.socket.send_json(message)
        except (TimeoutError, RuntimeError, WebSocketDisconnect, OSError):
            return


class CameraRelay:
    def __init__(self):
        self.sender = None
        self.views = {}

    async def close(self):
        for peer in [*self.views.values(), self.sender]:
            if peer:
                try:
                    await peer.socket.close(code=1001)
                except (RuntimeError, WebSocketDisconnect, OSError):
                    pass

    async def serve(self, socket, role):
        peer = Peer(socket)
        publishing = role == 'publish'
        if publishing and self.sender or not publishing and len(self.views) >= CLIENTS:
            await socket.accept()
            await socket.send_json({'type':'unavailable','message': 'Stop sharing from the other window first.' if publishing else 'Close another camera preview first.'})
            await socket.close(code=1008)
            return
        if publishing:
            self.sender = peer
        else:
            self.views[peer.key] = peer
        try:
            await socket.accept()
            await peer.send({'type':'ready','publishing':bool(self.sender)})
            if publishing:
                for view in tuple(self.views.values()):
                    await view.send({'type':'publisher','active':True})
                    await peer.send({'type':'viewer','peer':view.key})
            elif self.sender:
                await self.sender.send({'type':'viewer','peer':peer.key})
            times = 0
            interval = asyncio.get_running_loop().time()
            while True:
                raw = await asyncio.wait_for(socket.receive_text(),35)
                now = asyncio.get_running_loop().time()
                if now-interval >= 1:
                    interval, times = now, 0
                times += 1
                if len(raw.encode('utf-8')) > SIGNAL_LIMIT or times > 100:
                    await socket.close(code=1009)
                    return
                message = json.loads(raw)
                if not isinstance(message,dict):
                    await socket.close(code=1008)
                    return
                if message.get('type') == 'ping':
                    await peer.send({'type':'pong'})
                else:
                    await self.forward(peer, publishing, message)
        except (WebSocketDisconnect, TimeoutError, ValueError, KeyError):
            pass
        finally:
            if publishing and self.sender is peer:
                self.sender = None
                await asyncio.gather(*(view.send({'type':'publisher','active':False}) for view in tuple(self.views.values())))
            elif not publishing:
                self.views.pop(peer.key,None)
                if self.sender:
                    await self.sender.send({'type':'left','peer':peer.key})

    async def forward(self, peer, publishing, message):
        if publishing:
            identifier = message.get('peer')
            destination = self.views.get(identifier) if isinstance(identifier,str) else None
        else:
            destination = self.sender
        if destination is None:
            return
        kind = message.get('type')
        if kind in ('offer','answer') and kind == ('offer' if publishing else 'answer') and isinstance(message.get('sdp'),str):
            await destination.send({'type':kind,'sdp':message['sdp'],'peer':peer.key})
        elif kind == 'candidate':
            candidate = message.get('candidate')
            if (isinstance(candidate,dict) and isinstance(candidate.get('candidate'),str)
                    and len(candidate['candidate']) <= 2000 and (candidate.get('sdpMid') is None or isinstance(candidate['sdpMid'],str))
                    and (candidate.get('sdpMLineIndex') is None or type(candidate['sdpMLineIndex']) is int)):
                await destination.send({'type':kind,'peer':peer.key,'candidate':{
                    key:candidate.get(key) for key in ('candidate','sdpMid','sdpMLineIndex')}})


def browser_asset(request, name):
    if not desktop(request):
        raise HTTPException(403, 'Open Camera studio on the Mymio computer.')
    scheme = 'wss' if request.url.scheme == 'https' else 'ws'
    policy = (f"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' {scheme}://{request.url.netloc}; "
              "img-src 'self' blob: data:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'")
    media = 'application/javascript' if name.endswith(('.mjs','.js')) else None
    return FileResponse(DIRECTORY/name, media_type=media, headers={
        'Content-Security-Policy':policy, 'Referrer-Policy':'no-referrer', 'Cache-Control':'private, no-cache',
        'X-Content-Type-Options':'nosniff'})


@router.get('/{mode}/', include_in_schema=False)
async def page(mode: Literal['preview','output'], request: Request):
    return browser_asset(request, mode+'.html')


@router.get('/assets/{name}', include_in_schema=False)
async def asset(name: Literal['camera.css','camera.js','output.js','camera-link.js','vision_bundle.mjs',
                              'vision_wasm_internal.js','vision_wasm_internal.wasm','selfie_segmenter.tflite'], request: Request):
    return browser_asset(request, name)


@router.websocket('/signal/{role}')
async def signal(socket: WebSocket, role: Literal['publish','view']):
    scheme = 'https' if socket.url.scheme == 'wss' else 'http'
    if not desktop(socket) or socket.headers.get('origin') not in (None, f'{scheme}://{socket.url.netloc}'):
        await socket.close(code=1008)
        return
    await socket.app.state.camera_relay.serve(socket,role)


@router.get('/status')
async def status(request: Request):
    state = workstation(request)
    return {'publishing':bool(state.camera_relay.sender),'views':len(state.camera_relay.views),
            'scenes':list(state.obs.scenes) if state.obs.status=='connected' else [],'source_url':SOURCE_URL}


@router.post('/placement')
async def add_placement(value: Placement, request: Request):
    state = workstation(request, True)
    obs = state.obs
    async with obs.commands:
        socket = obs._connected_socket()
        scenes = await obs._request(socket,'GetSceneList',{},'OBS could not list your scenes.')
        if value.scene not in {row.get('sceneName') for row in scenes.get('scenes',[]) if isinstance(row,dict)}:
            raise HTTPException(409, 'The selected scene is no longer available in OBS.')
        listed = await obs._request(socket,'GetInputList',{},'OBS could not list your camera sources.')
        if any(row.get('inputName')==SOURCE_NAME for row in listed.get('inputs',[]) if isinstance(row,dict)):
            current = await obs._request(socket,'GetInputSettings',{'inputName':SOURCE_NAME},'OBS could not read the existing camera source.')
            if current.get('inputKind')!='browser_source' or (current.get('inputSettings') or {}).get('url')!=SOURCE_URL:
                raise HTTPException(409,'Another source uses the name Mymio Camera. Rename it, or add the copied Browser Source URL manually.')
            items = await obs._request(socket,'GetSceneItemList',{'sceneName':value.scene},'OBS could not read your selected scene.')
            if any(row.get('sourceName')==SOURCE_NAME for row in items.get('sceneItems',[]) if isinstance(row,dict)):
                return {'message':'The selected scene already has the camera source.'}
            await obs._request(socket,'CreateSceneItem',{'sceneName':value.scene,'sourceName':SOURCE_NAME,'sceneItemEnabled':False},
                               'OBS did not confirm the camera placement.')
        else:
            await obs._request(socket,'CreateInput',{'sceneName':value.scene,'inputName':SOURCE_NAME,'inputKind':'browser_source',
                               'inputSettings':{'url':SOURCE_URL,'width':1280,'height':720,'shutdown':True},'sceneItemEnabled':False},
                               'OBS did not confirm the new browser source.')
    return {'message':'Camera added as a hidden source. Preview it in OBS before showing it.'}

"""Opt-in desktop microphone commands for OBS. Audio stays in bounded memory."""
import asyncio
import math
from statistics import median
import sys
from array import array
from collections import deque
from contextlib import suppress
from pathlib import Path

import anyio
from fastapi import APIRouter, HTTPException, Request, WebSocket, WebSocketDisconnect
from starlette.responses import FileResponse, JSONResponse

from .launchpad_network import desktop, desktop_request
from .observability import observe
from .studio_obs import start_voice_replay, start_voice_recording
from .studio_voice_detector import VoiceDetector, detector_status, MAX_PCM_BYTES


router = APIRouter(tags=['Studio OBS voice commands'])
PHRASE = 'record video'
FRAME_BYTES = 3200  # 100 ms at 16 kHz, signed little-endian mono PCM
COOLDOWN = 8.


class VoiceInputError(Exception):
    """An actionable message safe to show on the desktop."""


class Utterances:
    """Keep onset context, cut on silence, and discard overlong sentences whole."""
    def __init__(self):
        self.before = deque(maxlen=3)
        self.frames = []
        self.quiet = 0
        self.voiced = 0
        self.discard = False
        self.floor = 48.
        self.ambient = deque(maxlen=12)

    def feed(self, frame):
        samples = array('h', frame)
        if sys.byteorder != 'little':
            samples.byteswap()
        energy = math.sqrt(sum(x*x for x in samples)/len(samples))
        self.ambient.append(energy)
        # A steady fan may be audible from the first frame. Estimate its level
        # even before the gate first closes, without treating changing speech as silence.
        if len(self.ambient)==self.ambient.maxlen and max(self.ambient)<1.35*max(1.,min(self.ambient)):
            self.floor = .75*self.floor + .25*min(900.,median(self.ambient))
            if self.voiced >= 10 and len(self.frames) <= self.ambient.maxlen:
                self.frames.clear()
                self.voiced = self.quiet = 0
                self.discard = True
        audible = energy >= max(92., self.floor * (1.9 if self.frames else 2.6))
        if not audible and not self.frames and not self.discard:
            self.floor = .94*self.floor + .06*min(440., energy)
        if self.discard:
            self.quiet = 0 if audible else self.quiet+1
            if self.quiet >= 5:
                self.discard = False
                self.quiet = 0
            return None
        if not self.frames:
            if not audible:
                self.before.append(frame)
                return None
            self.frames = list(self.before)
            self.before.clear()
        self.frames.append(frame)
        self.voiced += int(audible)
        self.quiet = 0 if audible else self.quiet+1
        if self.quiet >= 5:
            # Keep a small tail without spending the decoder's budget on silence.
            clip = b''.join(self.frames[:-3]) if self.voiced >= 2 else b''
            self.before.extend(self.frames[-3:])
            self.frames.clear()
            self.quiet = self.voiced = 0
            return clip if 3*FRAME_BYTES <= len(clip) <= MAX_PCM_BYTES else None
        if len(self.frames)*FRAME_BYTES > MAX_PCM_BYTES and not self.quiet:
            self.frames.clear()
            self.voiced = 0
            self.discard = True
        return None


@router.get('/api/studio/obs/voice-command')
async def readiness(request: Request):
    desktop_request(request)
    state = request.app.state
    info = await asyncio.to_thread(detector_status, state.store)
    return JSONResponse({**info, 'armed': getattr(state, 'studio_voice_owner', None) is not None, 'phrase': PHRASE},
                        headers={'Cache-Control':'no-store'})


@router.get('/api/studio/obs/voice-command/cue')
async def confirmation_cue():
    path = Path(__file__).with_name('assets') / 'record-video.wav'
    return FileResponse(path, media_type='audio/wav', headers={'Cache-Control': 'public, max-age=3600'})


async def check_obs(state, mode):
    if state.obs.status != 'connected':
        raise VoiceInputError('Open OBS and connect it in Streamer → Connections, then arm the microphone again.')
    if mode == 'replay':
        status = await state.obs.replay.status()
        if status['active'] is not True:
            raise VoiceInputError(status['message'])


class CommandSession:
    def __init__(self, ws, mode):
        self.ws = ws
        self.state = ws.app.state
        self.mode = mode
        self.ready = False
        self.latest = asyncio.Queue(maxsize=1)
        self.last_frame = 0.
        self.detector = VoiceDetector(self.state.store)

    async def receive(self):
        gate = Utterances()
        clock = asyncio.get_running_loop().time
        budget, last = 20., clock()
        while True:
            event = await self.ws.receive()
            if event['type'] == 'websocket.disconnect':
                return
            frame = event.get('bytes')
            if not self.ready or not isinstance(frame, bytes) or len(frame) != FRAME_BYTES:
                raise VoiceInputError('The microphone sent an unsupported audio format. Reopen voice capture and try again.')
            now = clock()
            budget = min(20., budget+(now-last)*10.3) - 1
            if budget < 0:
                raise VoiceInputError('Microphone audio arrived too quickly. Re-arm the microphone to reconnect.')
            # Join only adjacent microphone audio; a suspended tab can resume much later.
            if now-last > .85:
                gate = Utterances()
            self.last_frame = last = now
            pcm = gate.feed(frame)
            if pcm:
                if self.latest.full():
                    self.latest.get_nowait()
                self.latest.put_nowait((now, pcm))

    async def health(self):
        while True:
            await asyncio.sleep(5)
            if self.ready:
                if asyncio.get_running_loop().time()-self.last_frame > 12:
                    raise VoiceInputError('The microphone stopped sending audio. Check the device, then arm it again.')
                await check_obs(self.state, self.mode)

    async def listen(self):
        clock = asyncio.get_running_loop().time
        await check_obs(self.state, self.mode)
        info = await asyncio.to_thread(detector_status, self.state.store)
        if not info['ready']:
            raise VoiceInputError('Set up the local speech recognizer, then arm the microphone again.')
        await self.detector.start()
        await check_obs(self.state, self.mode)
        self.last_frame = clock()
        self.ready = True
        await self.ws.send_json({'type':'ready', 'model_id':info['model_id'], 'phrase':PHRASE})
        observe(self.state.store, category='studio', event='voice_command_armed', message='Studio microphone command armed.', details={'mode':self.mode})
        while True:
            heard, pcm = await self.latest.get()
            if clock()-heard > 2.5 or self.mode=='replay' and clock()<getattr(self.state,'studio_voice_cooldown',0):
                del pcm
                continue
            matched = await self.detector.detect(pcm)
            del pcm
            if not matched:
                continue
            if clock()-heard > 5.:
                await self.ws.send_json({'type':'error','fatal':False,'message':'Recognition fell behind. Say the command again or use the manual OBS control for this moment.'})
                continue
            if self.mode == 'record':
                started = await start_voice_recording(self.state)
                message = 'Recording started in OBS. Stop it in OBS when you finish.' if started else 'OBS is already recording. Stop it in OBS when you finish.'
                await self.ws.send_json({'type':'recording','started':started,'message':message})
                return
            self.state.studio_voice_cooldown = clock()+COOLDOWN
            try:
                task = start_voice_replay(self.state)
                await self.ws.send_json({'type':'saving','message':'Saving the buffered replay to Studio…'})
                source = await asyncio.shield(task)
                await self.ws.send_json({'type':'saved','message':'Replay saved to Studio. Listening for the next command.','source':source})
            except HTTPException as failure:
                await check_obs(self.state, self.mode)
                await self.ws.send_json({'type':'error','fatal':False,'message':str(failure.detail)})

    async def run(self):
        tasks = [asyncio.create_task(fn()) for fn in (self.receive, self.listen, self.health)]
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        finally:
            for task in tasks:
                task.cancel()
            # ASGI can cancel the WebSocket while recognition is in flight.
            # Join those tasks and release the recognizer under that cancellation.
            with anyio.CancelScope(shield=True):
                await asyncio.gather(*tasks, return_exceptions=True)
                await self.detector.close()
            if self.ready:
                observe(self.state.store, category='studio', event='voice_command_disarmed', message='Studio microphone command disarmed.')


@router.websocket('/ws/studio/obs/voice-command')
async def commands(ws: WebSocket):
    state = ws.app.state
    if not desktop(ws) or ws.headers.get('origin') not in state.allowed_origins:
        await ws.close(code=1008)
        return
    await ws.accept()
    mode = ws.query_params.get('mode', 'replay')
    owner = object()
    try:
        if mode not in ('record','replay'):
            raise VoiceInputError('Choose a supported recording mode and arm again.')
        if getattr(state, 'studio_voice_owner', None) is not None:
            raise VoiceInputError('Voice capture is armed in another Mymio tab. Disarm it there first.')
        state.studio_voice_owner = owner
        await CommandSession(ws, mode).run()
    except WebSocketDisconnect:
        pass
    except (VoiceInputError, HTTPException, RuntimeError, ValueError, OSError) as failure:
        if isinstance(failure, HTTPException):
            message = str(failure.detail)
        elif isinstance(failure, VoiceInputError):
            message = str(failure)
        else:
            message = 'The local voice recognizer stopped. Check the microphone and local speech tools, then arm again.'
        with suppress(RuntimeError, OSError):
            await ws.send_json({'type':'error','fatal':True,'message':message})
    finally:
        if getattr(state, 'studio_voice_owner', None) is owner:
            state.studio_voice_owner = None
        with suppress(RuntimeError, OSError):
            await ws.close()

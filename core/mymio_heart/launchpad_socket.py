"""Demand-owned state feed and bounded commands shared by the two pad listeners."""
import asyncio
from collections import OrderedDict
import hashlib
import json
import logging
import re
import time

from fastapi import HTTPException
import anyio
from starlette.websockets import WebSocket, WebSocketDisconnect


# A board can contain 12 buttons with six sequences of ten actions each.
# Allow for validated alert text containing four-byte Unicode characters.
MAX_MESSAGE = 4 * 1024 * 1024
SMALL_COMMAND = 16 * 1024
POLL_SECONDS = 1.5
MAX_CLIENTS = 16
COMMAND_ID = re.compile(r"[A-Za-z0-9._:-]{1,96}")
OPERATION = re.compile(r"[a-z][a-z0-9_]{0,60}")
logger = logging.getLogger(__name__)


class PadSockets:
    def __init__(self, service):
        self.service = service
        self.subscribers = set()
        self.changed = asyncio.Event()
        self.task = None
        self.last_packet = None
        self.closed = False
        self.receipts = OrderedDict()

    def notify(self):
        self.changed.set()

    async def feed(self):
        try:
            while self.subscribers:
                self.changed.clear()
                try:
                    state = await self.service.snapshot()
                    packet = json.dumps({'type': 'state', 'state': state}, ensure_ascii=False,
                                        separators=(',', ':'), allow_nan=False)
                except Exception:
                    logger.exception('Could not refresh the Launchpad state.')
                    packet = '{"type":"error","error":"Live status could not refresh. Mymio will try again."}'
                if self.last_packet != packet:
                    self.last_packet = packet
                    for queue in self.subscribers:
                        if queue.full():
                            queue.get_nowait()
                        queue.put_nowait(packet)
                try:
                    await asyncio.wait_for(self.changed.wait(), timeout=POLL_SECONDS)
                except TimeoutError:
                    pass
        finally:
            self.last_packet = None

    async def execute(self, identifier, op, data, role='operator', owner=None):
        try:
            if op == 'run_tile' and 'activation_id' in data:
                result = await self.service.command(op, data, role=role, owner=owner)
            else:
                result = await self.service.command(op, data, role=role) if role!='operator' else await self.service.command(op, data)
            reply = {'type': 'reply', 'id': identifier, 'ok': True, 'result': result}
        except (HTTPException, ValueError) as exc:
            reason = exc.detail if isinstance(exc, HTTPException) else str(exc)
            reply = {'type': 'reply', 'id': identifier, 'ok': False,
                     'error': reason if isinstance(reason, str) else 'Check the values and try again.'}
        except Exception:
            logger.exception('A Launchpad command could not finish.')
            reply = {'type': 'reply', 'id': identifier, 'ok': False,
                     'error': 'Mymio could not complete that action. Check Live and try again.'}
        self.notify()
        return json.dumps(reply, ensure_ascii=False, separators=(',', ':'))

    async def receipt(self, actor, identifier, op, data, role='operator', owner=None):
        key = (actor, identifier)
        try:
            digest = hashlib.sha256(json.dumps([op, data], sort_keys=True, ensure_ascii=True, allow_nan=False).encode()).digest()
        except (ValueError, RecursionError):
            return json.dumps({'type':'reply', 'id':identifier, 'ok':False, 'error':'Use ordinary finite values and a valid command structure.'})
        now = time.monotonic()
        saved_bytes = sum(len(task.result()) for _, _, task in self.receipts.values() if task.done() and not task.cancelled())
        for old, (_, deadline, task) in list(self.receipts.items()):
            crowded = len(self.receipts) >= 128 or saved_bytes > MAX_MESSAGE * 2
            if task.done() and (deadline < now or crowded and key not in self.receipts):
                if not task.cancelled():
                    saved_bytes -= len(task.result())
                del self.receipts[old]
        existing = self.receipts.get(key)
        if existing:
            original, _, task = existing
            if original != digest:
                return json.dumps({'type':'reply', 'id':identifier, 'ok':False, 'error':'Use a new request ID for a different command.'})
        elif len(self.receipts) >= 128:
            return json.dumps({'type':'reply', 'id':identifier, 'ok':False, 'error':'Mymio is busy. Wait for the current actions to finish.'})
        else:
            task = asyncio.create_task(self.execute(identifier, op, data, role, owner))
            self.receipts[key] = (digest, now + 180, task)
        # A socket handoff or phone going to sleep must not cancel an admitted macro.
        return await asyncio.shield(task)

    async def connect(self, ws: WebSocket, authorised, actor, role='operator'):
        await ws.accept()
        if not authorised():
            await ws.send_json({'type': 'pair_required'})
            await ws.close(code=4401)
            return
        if self.closed or len(self.subscribers) >= MAX_CLIENTS:
            await ws.close(code=1013, reason='Too many Launchpad connections. Try again shortly.')
            return
        owner = object()
        queue = asyncio.Queue(maxsize=1)
        self.subscribers.add(queue)
        if self.last_packet:
            queue.put_nowait(self.last_packet)
        if self.task is None:
            self.task = asyncio.create_task(self.feed())
        lock = asyncio.Lock()

        async def send(message):
            async with lock:
                if not authorised():
                    await ws.send_json({'type': 'pair_required'})
                    await ws.close(code=4401)
                    raise WebSocketDisconnect(code=4401)
                await asyncio.wait_for(ws.send_text(message), timeout=5)

        async def expire():
            async with lock:
                await ws.send_json({'type': 'pair_required'})
                await ws.close(code=4401)

        async def states():
            while not self.closed:
                if not authorised():
                    await expire()
                    return
                try:
                    packet = await asyncio.wait_for(queue.get(), timeout=POLL_SECONDS)
                except TimeoutError:
                    continue
                if packet is None:
                    async with lock:
                        await ws.close(code=1001)
                    return
                if not authorised():
                    await expire()
                    return
                await send(packet)

        async def commands():
            while not self.closed:
                frame = await ws.receive()
                if frame['type'] == 'websocket.disconnect':
                    return
                if not authorised():
                    await expire()
                    return
                raw = frame.get('text')
                size = 0 if raw is None else len(raw.encode('utf-8'))
                if raw is None or size > MAX_MESSAGE:
                    async with lock:
                        await ws.close(code=1003 if raw is None else 1009)
                    return
                try:
                    message = json.loads(raw)
                    if not isinstance(message, dict) or message.get('type') != 'command':
                        raise ValueError()
                    identifier, op, data = message.get('id'), message.get('op'), message.get('data')
                    if not isinstance(identifier, str) or not COMMAND_ID.fullmatch(identifier):
                        raise ValueError()
                    if not isinstance(op, str) or not OPERATION.fullmatch(op) or not isinstance(data, dict):
                        raise ValueError()
                    if op != 'save_board' and size > SMALL_COMMAND:
                        raise ValueError()
                except (ValueError, RecursionError):
                    async with lock:
                        await ws.close(code=1008, reason='Invalid Launchpad command.')
                    return
                packet = await self.receipt(actor, identifier, op, data, role, owner)
                await send(packet)

        tasks = [asyncio.create_task(states()), asyncio.create_task(commands())]
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for finished in done:
                finished.result()
        except (TimeoutError, OSError, RuntimeError, WebSocketDisconnect):
            pass
        finally:
            # An ASGI server may cancel the connection as it sends a close.
            # Detach live work even while that request's cancel scope is active.
            with anyio.CancelScope(shield=True):
                for task in tasks:
                    task.cancel()
                self.subscribers.discard(queue)
                cleanup = list(tasks)
                if not self.subscribers and self.task is not None:
                    task, self.task = self.task, None
                    task.cancel()
                    cleanup.append(task)
                await asyncio.gather(*cleanup, return_exceptions=True)
                self.service.release_owner(owner)

    async def close(self):
        self.closed = True
        for queue in self.subscribers:
            if queue.full():
                queue.get_nowait()
            queue.put_nowait(None)
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        pending = [task for _, _, task in self.receipts.values() if not task.done()]
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        self.receipts.clear()

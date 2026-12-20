"""Live-first speech turns inside the exclusive training/device reservation."""
import asyncio
import threading
from concurrent.futures import CancelledError as FutureCancelledError
from contextlib import asynccontextmanager, contextmanager, nullcontext
from contextvars import ContextVar

from fastapi import HTTPException


_live_request = ContextVar('mymio_live_speech_request', default=None)
fish_passage_boundary = ContextVar('mymio_fish_passage_boundary', default=None)
_MAX_OVERTAKES = 3
FISH_PRIVATE_RENDER_SECONDS = 600
FISH_PRIVATE_TIMEOUT = 'This Fish Audio preview reached the 10-minute time limit. Try a shorter passage or test the script in sections.'


class SpeechTrainingBusy(HTTPException):
    def __init__(self):
        super().__init__(409, "Voice training is using the speech engine. Try generation again when training finishes.")


def require_training_idle(store):
    if any(job.get('kind') == 'training' and job.get('status') in ('queued', 'running')
           for job in store.data.get('jobs', [])):
        raise SpeechTrainingBusy()


@contextmanager
def live_speech_request(delivering):
    """Identify owned delivery/lookahead without accepting a client priority."""
    token = _live_request.set(delivering)
    try:
        yield
    finally:
        _live_request.reset(token)


@asynccontextmanager
async def speech_admission(state):
    require_training_idle(state.store)
    # Live owns at most one delivery and one lookahead. Neither can get
    # stuck outside the scheduler behind every interactive admission slot.
    slots = state.synthesis_slots if _live_request.get() is None else nullcontext()
    async with slots, state.speech_scheduler.rendering() as turn:
        require_training_idle(state.store)
        yield turn


@asynccontextmanager
async def private_fish_turn(turn, cancelled, *, enabled):
    """Bound an interactive render and hand approved alerts the next safe passage."""
    if not enabled or turn.delivering is not None:
        yield None
        return
    loop = asyncio.get_running_loop()
    expired = threading.Event()

    def stop_at_deadline():
        expired.set()
        cancelled.set()
        turn.stop()

    def between_passages(report_wait):
        if cancelled.is_set():
            return False
        future = asyncio.run_coroutine_threadsafe(turn.yield_to_delivery(report_wait), loop)
        while not cancelled.is_set():
            try:
                return future.result(timeout=.1)
            except TimeoutError:
                continue
            except FutureCancelledError:
                return False
        future.cancel()
        return False

    timer = loop.call_later(FISH_PRIVATE_RENDER_SECONDS, stop_at_deadline)
    token = fish_passage_boundary.set(between_passages)
    try:
        yield expired
    finally:
        timer.cancel()
        fish_passage_boundary.reset(token)


async def while_connected(request, work, stopped_message):
    """Cancel an owned render when its waiting browser leaves or presses Stop."""
    async def wait_for_disconnect():
        while (await request.receive())["type"] != "http.disconnect":
            pass

    render = asyncio.create_task(work)
    disconnect = asyncio.create_task(wait_for_disconnect())
    try:
        done, _ = await asyncio.wait((render, disconnect), return_when=asyncio.FIRST_COMPLETED)
        if render in done:
            return render.result()
        raise HTTPException(499, stopped_message)
    finally:
        disconnect.cancel()
        if not render.done():
            render.cancel()
        await asyncio.gather(render, disconnect, return_exceptions=True)


class SpeechScheduler:
    def __init__(self, engine_access):
        self.members = 0
        self.turn = _TurnQueue(engine_access)
        # Park at most one native timeline worker. The other admission slots
        # remain available to interactive and approved Live speech.
        self.timeline = asyncio.Lock()

    @asynccontextmanager
    async def rendering(self):
        turn = SpeechTurn(self.turn, _live_request.get())
        self.members += 1
        try:
            await turn.acquire()
            yield turn
        finally:
            turn.release()
            self.members -= 1
            if self.members == 0:
                self.turn.idle()


class _TurnQueue:
    def __init__(self, engine_access):
        self.engine_access = engine_access
        self.waiting = {}
        self.owner = None
        self.reservation = None
        self.reserved = False
        self.overtakes = 0

    def locked(self):
        return self.owner is not None

    async def _reserve_engine(self):
        await self.engine_access.acquire()
        self.reservation = None
        self.reserved = True
        self._advance()

    def _advance(self):
        if self.owner is not None:
            return
        waiting = [turn for turn, ready in self.waiting.items() if not ready.done()]
        if not waiting:
            return
        if not self.reserved:
            if self.reservation is None:
                self.reservation = asyncio.create_task(self._reserve_engine())
            return
        oldest = waiting[0]
        preferred = min(waiting, key=SpeechTurn.priority)
        next_turn = preferred if self.overtakes < _MAX_OVERTAKES else oldest
        self.overtakes = 0 if next_turn is oldest else self.overtakes + 1
        self.owner = next_turn
        self.waiting.pop(next_turn).set_result(None)

    async def acquire(self, turn):
        ready = asyncio.get_running_loop().create_future()
        self.waiting[turn] = ready
        self._advance()
        try:
            await ready
        except asyncio.CancelledError:
            self.waiting.pop(turn, None)
            self.release(turn)
            raise

    def release(self, turn):
        if self.owner is turn:
            self.owner = None
            self._advance()

    def idle(self):
        self.overtakes = 0
        if self.reservation is not None:
            self.reservation.cancel()
            self.reservation = None
        if self.reserved:
            self.reserved = False
            self.engine_access.release()


class SpeechTurn:
    def __init__(self, queue, delivering):
        self.queue = queue
        self.delivering = delivering
        self.stopped = False
        self.waiter = None

    def priority(self):
        if self.delivering is None:
            return 1
        # A waiting lookahead becomes an approved turn when the alert enters
        # delivery. Keep its original queue position and prepared inputs.
        return 0 if self.delivering() else 2

    async def acquire(self):
        await self.queue.acquire(self)

    def release(self):
        self.queue.release(self)

    def stop(self):
        self.stopped = True
        if self.waiter:
            self.waiter.cancel()

    async def between_cues(self):
        # Rejoin at the tail between cues. Priority can bypass the oldest
        # waiting turn only a bounded number of times.
        self.release()
        if self.stopped:
            return False
        self.waiter = asyncio.current_task()
        try:
            await self.acquire()
            return True
        except asyncio.CancelledError:
            return False
        finally:
            self.waiter = None

    async def yield_to_delivery(self, report_wait):
        if self.stopped:
            return False
        if any(other.priority() == 0 and not ready.done() for other, ready in self.queue.waiting.items()):
            report_wait()
            return await self.between_cues()
        return True

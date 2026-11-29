"""Deadline-aware admission to the single native chat worker."""
from __future__ import annotations

import asyncio
from collections import deque
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
import threading
import time
import weakref


# Queue limits are per lane so private tests cannot fill the Live slots.
# The rest of each request's original timeout stays available to inference.
LANES = {
    'live_review': (8, 6.0),
    'live_reply': (8, 8.0),
    'live_preparation': (4, 2.0),
    'preview': (4, 5.0),
    'background': (4, 10.0),
}
MODE_LANES = {
    'classify': 'live_review',
    'reply': 'live_reply',
    'persona-facts': 'live_reply',
    'donation-repair': 'live_preparation',
    'expression': 'live_preparation',
}
_scope = ContextVar('mymio_chat_priority', default=None)
_registry = weakref.WeakKeyDictionary()
_registry_lock = threading.Lock()
_POLL_SECONDS = .04


@contextmanager
def inference_priority(priority):
    """Give private previews and explicitly queued tasks their own lane."""
    if priority not in LANES:
        raise ValueError('Unknown local AI priority.')
    token = _scope.set(priority)
    try:
        yield
    finally:
        _scope.reset(token)


class InferenceQueueError(RuntimeError):
    def __init__(self, reason, priority, depth, wait_seconds):
        message = {
            'queue_full': 'The local AI queue is full. Keep this item for review or retry shortly.',
            'queue_deadline': 'The local AI worker did not become available in time. Keep this item for review or retry.',
            'workspace_lock': 'The workspace is still busy with model or voice maintenance. Retry after it finishes.',
        }[reason]
        super().__init__(message)
        self.reason = reason
        self.details = {'queue_priority': priority, 'queue_depth': depth, 'queue_wait_seconds': wait_seconds}


class _WorkspaceQueue:
    def __init__(self):
        self.guard = threading.Lock()
        self.waiting = {lane: deque() for lane in LANES}
        self.active = False


def has_active_inference(store):
    """Distinguish scheduled work from another owner of the workspace lock."""
    owner = getattr(store, 'runtime_owner', store)
    with _registry_lock:
        state = _registry.get(owner)
    if state is None:
        return False
    with state.guard:
        return state.active


@asynccontextmanager
async def inference_slot(store, mutex, mode, timeout, cancelled=None):
    """Reserve the existing workspace mutex fairly and keep it until work exits."""
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not 0 < timeout <= 300:
        raise RuntimeError('The local AI timeout is invalid.')
    if cancelled is not None and cancelled.is_set():
        raise asyncio.CancelledError
    owner = getattr(store, 'runtime_owner', store)
    with _registry_lock:
        state = _registry.get(owner)
        if state is None:
            state = _registry[owner] = _WorkspaceQueue()
    priority = _scope.get() or MODE_LANES.get(mode, 'background')
    limit, max_wait = LANES[priority]
    started = time.monotonic()
    deadline = started + min(timeout, max_wait)
    waiting = state.waiting[priority]
    ticket, acquired = object(), False
    with state.guard:
        depth = sum(map(len, state.waiting.values()))
        if len(waiting) >= limit:
            raise InferenceQueueError('queue_full', priority, depth, 0.0)
        waiting.append(ticket)
    try:
        while True:
            if cancelled is not None and cancelled.is_set():
                raise asyncio.CancelledError
            with state.guard:
                now = time.monotonic()
                if now >= deadline:
                    reason = 'workspace_lock' if mutex.locked() and not state.active else 'queue_deadline'
                    raise InferenceQueueError(reason, priority, depth, now - started)
                first = next(queue[0] for queue in state.waiting.values() if queue)
                if first is ticket and mutex.acquire(blocking=False):
                    acquired = state.active = True
                    waiting.popleft()
                    break
            # Other workspace owners, such as model maintenance, use the same
            # threading mutex. They can release it outside this event loop.
            await asyncio.sleep(min(_POLL_SECONDS, deadline - now))
        elapsed = time.monotonic() - started
        if elapsed >= timeout:
            raise InferenceQueueError('queue_deadline', priority, depth, elapsed)
        yield timeout - elapsed, {'queue_priority': priority, 'queue_depth': depth, 'queue_wait_seconds': elapsed}
    finally:
        with state.guard:
            if acquired:
                state.active = False
                mutex.release()
            else:
                waiting.remove(ticket)

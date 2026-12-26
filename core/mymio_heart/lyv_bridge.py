"""Loopback controls for the optional Lyv! desktop connection to Yap!."""
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from . import chat
from .chat_scheduler import InferenceQueueError
from .launchpad_network import desktop
from .live_queue import ground_control, manager, update_settings


PREFIX = '/api/lyv'
router = APIRouter(prefix=PREFIX)


def desktop_bridge(request: Request) -> bool:
    # The marker identifies the local protocol. It is not a password.
    headers = request.headers
    return (
        desktop(request)
        and headers.getlist('host') == ['127.0.0.1:8765']
        and headers.getlist('x-lyv-bridge') == ['alerts-v1']
        and not any(name in headers for name in ('origin', 'referer', 'forwarded'))
        and not any(name.startswith(('sec-fetch-', 'x-forwarded-')) for name in headers)
    )


class AlertCommand(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    operation: Literal['pause', 'resume', 'mute', 'unmute']


@router.get('/alerts')
def status(request: Request, response: Response):
    response.headers['Cache-Control'] = 'no-store'
    queue = manager(request)
    return {'product': 'Yap!', 'paused': queue.settings.paused, 'muted': queue.muted}


@router.post('/alerts')
async def control(payload: AlertCommand, request: Request, response: Response):
    if payload.operation in ('mute', 'unmute'):
        await ground_control(request, 'mute', muted=payload.operation == 'mute')
    else:
        settings = manager(request).settings
        paused = payload.operation == 'pause'
        if settings.paused != paused:
            await update_settings(settings.model_copy(update={'paused': paused}), request)
    return status(request, response)


class DraftRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    prompt: str = Field(min_length=1, max_length=600, pattern=r'\S')


@router.post('/assist')
async def assist(payload: DraftRequest, request: Request, response: Response):
    """Use only the installed GGUF worker. Do not create a chat turn or speech job."""
    store = request.app.state.store
    busy = 'Local AI is busy. Try again shortly.'
    unavailable = 'Choose an installed local chat model and runtime in Yap!.'
    if chat._lock(store).locked() or chat._voice_training_active(store):
        raise HTTPException(409, busy)
    messages = [
        {'role': 'system', 'content': (
            'Write one short stream announcement or cue in the language of the request. '
            'Return only the draft in plain text, at most 280 characters. No commentary or commands.'
        )},
        {'role': 'user', 'content': payload.prompt.strip()},
    ]
    try:
        result = await chat._infer(store, messages, 'reply', 112, 0.5, 25)
    except InferenceQueueError:
        raise HTTPException(409, busy) from None
    except (RuntimeError, OSError, ValueError, MemoryError):
        raise HTTPException(503, unavailable) from None
    text = result.get('text') if isinstance(result, dict) else None
    if not isinstance(text, str) or not text.strip() or '<think>' in text:
        raise HTTPException(503, 'The local model did not return a usable draft.')
    draft = ' '.join(text.split())
    if len(draft) > 280:
        draft = (draft[:280].rpartition(' ')[0] or draft[:279]).rstrip() + '…'
    response.headers['Cache-Control'] = 'no-store'
    return {'product': 'Yap!', 'draft': draft}

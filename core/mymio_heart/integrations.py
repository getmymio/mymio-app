"""Optional provider subscriptions and durable dispatch of webhook donations.

StreamElements uses the current Astro protocol; Streamlabs uses Socket.IO/EIO4.
Only validated tip fields enter the existing local moderation/voice pipeline.
"""
import asyncio
import importlib.util
import json
import logging
import math
from collections import OrderedDict
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Awaitable, Callable, Literal
from urllib.parse import quote
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field, SecretStr, ValidationError

from .launchpad_activity import ACTIVITY_TOPIC, CHAT_TOPIC, LaunchpadFeed
from .payment_providers import PAYMENT_PROVIDERS, SOCKET_PROVIDERS, WEBHOOK_PROVIDERS
from .schemas import DonationRequest
from .storage import Store

Provider = Literal["streamelements", "streamlabs"]
PROVIDERS = SOCKET_PROVIDERS
MAX_SEEN = 1024
MAX_PENDING = 100
_WEBHOOK_INBOX = "integration_webhook_inbox"
_TIP_TOPIC = 'channel.tips'
_LAUNCHPAD_TOPICS = {ACTIVITY_TOPIC: 'activity_status', CHAT_TOPIC: 'chat_status'}


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


class ConnectRequest(BaseModel):
    token: SecretStr = Field(min_length=1, max_length=8192, repr=False)
    channel_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_-]{1,100}$")
    token_type: Literal["jwt", "apikey", "oauth2"] = "jwt"


class AuthenticationFailure(RuntimeError):
    pass


def dependencies_available(provider: str) -> bool:
    names = ("websockets",) if provider == "streamelements" else ("socketio", "aiohttp")
    return all(importlib.util.find_spec(name) is not None for name in names)


def normalized_tip(user, amount, text, currency) -> dict:
    if not isinstance(user, str) or not isinstance(text, str):
        raise ValueError("Invalid donation text.")
    if isinstance(amount, bool):
        raise ValueError("Invalid donation amount.")
    amount = float(amount)
    if not math.isfinite(amount):
        raise ValueError("Invalid donation amount.")
    user = user.strip()[:80] or "Anonymous"
    # A completed tip can have no donor message. This explicit acknowledgment
    # provides an alert without pretending the donor wrote a message.
    text = text.strip() or f"Thank you for your support, {user}!"
    return DonationRequest(user=user, amount=amount, text=text, currency=str(currency or "USD").upper()).model_dump()


def normalize_streamelements(payload: dict) -> list[tuple[str, dict]]:
    if not isinstance(payload, dict) or payload.get("type") != "message" or payload.get("topic") != "channel.tips":
        return []
    data = payload.get("data")
    if not isinstance(data, dict) or data.get("status") != "success" or data.get("approved") != "allowed":
        return []
    donation = data.get("donation")
    if not isinstance(donation, dict):
        raise ValueError("Invalid tip payload.")
    user = donation.get("user")
    if not isinstance(user, dict):
        raise ValueError("Invalid donor.")
    identifier = data.get("_id") or payload.get("id")
    if not isinstance(identifier, str) or not 1 <= len(identifier) <= 160:
        raise ValueError("This tip has no stable identifier.")
    tip = normalized_tip(user.get("username", "Anonymous"), donation.get("amount"), donation.get("message", ""), donation.get("currency"))
    account = user.get('id') or user.get('_id')
    if isinstance(account, str) and 0 < len(account.strip()) <= 160:
        from .stream_intelligence import identity
        tip['_viewer_identity'] = identity('streamelements', tip['user'], account)
    return [(identifier, tip)]


def normalize_streamlabs(payload: dict, *, on_invalid: Callable[[], None] | None = None) -> list[tuple[str, dict]]:
    if not isinstance(payload, dict) or payload.get("type") != "donation" or payload.get("for") not in (None, "", "streamlabs"):
        return []
    messages = payload.get("message")
    if not isinstance(messages, list) or len(messages) > 100:
        raise ValueError("Invalid donation batch.")
    result = []
    for message in messages:
        try:
            if not isinstance(message, dict):
                raise ValueError("Invalid donation.")
            identifier = message.get("id") or message.get("_id")
            if type(identifier) not in (str, int) or not 1 <= len(str(identifier)) <= 160:
                raise ValueError("This tip has no stable identifier.")
            tip = normalized_tip(message.get("name") or message.get("from") or "Anonymous",
                                 message.get("amount"), message.get("message", ""), message.get("currency"))
        except (ValueError, TypeError, OverflowError):
            if on_invalid:
                on_invalid()
            continue
        result.append((str(identifier), tip))
    return result


@dataclass
class ProviderState:
    provider: str
    status: str = "disconnected"
    message: str = "Not connected. Enter your provider token to receive donations."
    connected_at: str | None = None
    last_event_at: str | None = None
    accepted: int = 0
    blocked: int = 0
    duplicates: int = 0
    dropped: int = 0
    invalid: int = 0
    activity_status: str = 'disconnected'
    chat_status: str = 'disconnected'
    credentials: ConnectRequest | None = field(default=None, repr=False)
    task: asyncio.Task | None = field(default=None, repr=False)

    def count_invalid(self):
        self.invalid += 1

    def public(self) -> dict:
        return {"provider": self.provider, "status": self.status, "message": self.message,
                "connected_at": self.connected_at, "last_event_at": self.last_event_at,
                "accepted": self.accepted, "blocked": self.blocked, "duplicates": self.duplicates,
                "dropped": self.dropped, "invalid": self.invalid,
                "token_configured": self.credentials is not None,
                "dependencies_available": dependencies_available(self.provider),
                "credentials_persisted": False}

    def launchpad_status(self) -> dict:
        if self.provider == 'streamlabs':
            activity, chat = self.status, 'unavailable'
        else:
            activity, chat = self.activity_status, self.chat_status
        return {'provider': self.provider, 'status': self.status, 'message': self.message,
                'activity_status': activity, 'chat_status': chat}


class IntegrationManager:
    def __init__(self, store: Store, deliver: Callable[[DonationRequest, str, str], Awaitable[dict]], *,
                 recover: Callable[[DonationRequest, str, str], Awaitable[dict]] | None = None):
        self.store = store
        self.deliver = deliver
        self.recover = recover
        self.states = {provider: ProviderState(provider) for provider in PROVIDERS}
        self.webhook_states = {provider: ProviderState(provider) for provider in WEBHOOK_PROVIDERS}
        self.launchpad_feed = LaunchpadFeed(store)
        self.chat_handler = None
        persisted = store.data.get("integration_seen", {})
        self.seen = {provider: OrderedDict((identifier, None) for identifier in persisted.get(provider, [])[-MAX_SEEN:]) for provider in PAYMENT_PROVIDERS}
        self.pending: asyncio.Queue = asyncio.Queue(maxsize=MAX_PENDING)
        self.inflight = {provider: set() for provider in PAYMENT_PROVIDERS}
        self.worker: asyncio.Task | None = None
        self.closing = False
        self.dispatch_status = "ready"
        self.dispatch_message: str | None = None
        self.dispatch_retries = 0
        self.locks = {provider: asyncio.Lock() for provider in PROVIDERS}
        self.recovery = None
        self._restore_reserved_tip()
        self._restore_webhook_inbox()

    def _restore_reserved_tip(self):
        # The single dispatcher can have one durably reserved tip. Populate it
        # ahead of new socket messages. The recovery callback requires review.
        reserved = self.store.data.get('integration_pending')
        if self.recover is not None and isinstance(reserved, dict):
            provider, identifier, tip = (reserved.get(key) for key in ('provider', 'identifier', 'tip'))
            if provider in PAYMENT_PROVIDERS and isinstance(identifier, str) and identifier in self.seen[provider] and isinstance(tip, dict):
                self.recovery = (provider, identifier, tip)
                self.inflight[provider].add(identifier)

    def _restore_webhook_inbox(self):
        self._inbox_waits_for_space = False
        for row in self.store.data.get(_WEBHOOK_INBOX, ()):
            provider, identifier, tip = row['provider'], row['identifier'], row['tip']
            if identifier in self.seen[provider] or identifier in self.inflight[provider]:
                continue
            try:
                self.pending.put_nowait((provider, identifier, tip))
            except asyncio.QueueFull:
                self._inbox_waits_for_space = True
                break
            self.inflight[provider].add(identifier)

    async def accept_webhook(self, provider: str, identifier: str, tip: dict) -> str:
        """Acknowledge a validated webhook only after saving its normalized tip."""
        from .stream_intelligence import commit

        if self.closing:
            raise HTTPException(503, "Mymio is closing. Please retry this delivery.")
        state = self.webhook_states[provider]
        with self.store.lock:
            if identifier in self.seen[provider] or identifier in self.inflight[provider]:
                state.duplicates += 1
                return "duplicate"
            inbox = self.store.data.get(_WEBHOOK_INBOX, [])
            if len(inbox) >= MAX_PENDING or self.pending.full():
                raise HTTPException(503, "Mymio's donation inbox is full. Please retry this delivery.")
            normalized = DonationRequest.model_validate(tip).model_dump()
            row = {'provider': provider, 'identifier': identifier, 'tip': normalized}
            try:
                commit(self.store, **{_WEBHOOK_INBOX: [*inbox, row]})
            except OSError:
                raise HTTPException(503, "Mymio could not save this donation. Please retry this delivery.") from None
            self.pending.put_nowait((provider, identifier, normalized))
            self.inflight[provider].add(identifier)
            state.last_event_at = utc_now()
        self.start()
        return "accepted"

    def public_status(self, provider: str) -> dict:
        # Connection/authentication and local delivery health are independent.
        # A temporary disk failure must not pretend an authenticated socket lost
        # its connection, nor hide that connected alerts are waiting to dispatch.
        return {**self.states[provider].public(), "dispatch_status": self.dispatch_status,
                "dispatch_message": self.dispatch_message, "dispatch_retries": self.dispatch_retries}

    def statuses(self) -> list[dict]:
        return [self.public_status(provider) for provider in PROVIDERS]

    def start(self):
        if self.closing or (self.worker is not None and not self.worker.done()):
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            # Pure normalizer/queue consumers may run outside an event loop.
            # The application and live provider callbacks always have one.
            return
        if self.worker is not None:
            if not self.worker.cancelled():
                self.worker.exception()
            self._restore_reserved_tip()
        self.worker = loop.create_task(self._dispatch())
        self.worker.add_done_callback(self._worker_finished)

    def _worker_finished(self, task: asyncio.Task):
        if not task.cancelled():
            task.exception()  # Consume failures without logging private payloads.
        if self.worker is not task:
            return
        self.worker = None
        if self.closing:
            return
        self.dispatch_status = "degraded"
        self.dispatch_message = "Donation processing was interrupted. Mymio will restart it automatically when alerts are waiting."
        self._restore_reserved_tip()
        self._restore_webhook_inbox()
        if self.recovery is not None or not self.pending.empty():
            self.start()

    async def connect(self, provider: str, credentials: ConnectRequest) -> dict:
        if self.closing:
            raise HTTPException(503, "Mymio is closing. Open it again before connecting your provider.")
        if not dependencies_available(provider):
            raise HTTPException(503, "Provider connections are not installed. Re-run Mymio Setup to install the integrations component.")
        if provider == "streamelements" and not credentials.channel_id:
            raise HTTPException(400, "StreamElements needs the channel ID shown in your provider account.")
        if not credentials.token.get_secret_value().strip():
            raise HTTPException(400, "Enter your provider token.")
        async with self.locks[provider]:
            await self._disconnect(provider)
            state = self.states[provider]
            state.credentials = credentials
            state.status = "connecting"
            state.activity_status = state.chat_status = 'connecting'
            state.message = "Connecting to your provider and checking the token."
            state.task = asyncio.create_task(self._run(provider))
            return self.public_status(provider)

    async def disconnect(self, provider: str) -> dict:
        async with self.locks[provider]:
            await self._disconnect(provider)
            return self.public_status(provider)

    async def _disconnect(self, provider: str):
        state = self.states[provider]
        if state.task:
            state.task.cancel()
            await asyncio.gather(state.task, return_exceptions=True)
        state.task = None
        state.credentials = None
        state.status = "disconnected"
        state.activity_status = state.chat_status = 'disconnected'
        state.message = "Disconnected. The provider token has been cleared from memory."
        state.connected_at = None
        if provider == 'streamelements':
            self.launchpad_feed.clear_chat(source='streamelements')

    async def close(self):
        self.closing = True
        await asyncio.gather(*(self.disconnect(provider) for provider in PROVIDERS))
        if self.worker:
            self.worker.cancel()
            await asyncio.gather(self.worker, return_exceptions=True)
            self.worker = None
        while not self.pending.empty():
            self.pending.get_nowait()
            self.pending.task_done()
        for identifiers in self.inflight.values():
            identifiers.clear()
        await self.launchpad_feed.close()

    def receive(self, provider: str, payload: dict):
        if self.closing:
            return
        if provider == 'streamelements' and isinstance(payload, dict) and payload.get('type') == 'message':
            if payload.get('topic') == ACTIVITY_TOPIC:
                self.launchpad_feed.receive_activity(payload)
                return
            if payload.get('topic') == CHAT_TOPIC:
                self.launchpad_feed.receive_chat(payload)
                if self.chat_handler:
                    self.chat_handler(payload)
                return
        self.start()
        state = self.states[provider]
        try:
            if provider == "streamelements":
                tips = normalize_streamelements(payload)
            else:
                tips = normalize_streamlabs(payload, on_invalid=state.count_invalid)
            for identifier, tip in tips:
                state.last_event_at = utc_now()
                if identifier in self.seen[provider] or identifier in self.inflight[provider]:
                    state.duplicates += 1
                    continue
                try:
                    self.pending.put_nowait((provider, identifier, tip))
                    self.inflight[provider].add(identifier)
                except asyncio.QueueFull:
                    state.dropped += 1
        except (ValueError, TypeError, OverflowError):
            state.count_invalid()

    async def _pause_retry(self, seconds: float):
        await asyncio.sleep(seconds)

    async def _retry_storage(self, delay):
        self.dispatch_status = "retrying"
        self.dispatch_message = "Donation storage is temporarily unavailable. Mymio will retry this waiting alert automatically."
        self.dispatch_retries += 1
        await self._pause_retry(delay)
        return min(5, delay * 2)

    async def _persist_dispatch(self, changes, *, receipt=None):
        from .stream_intelligence import commit

        delay = 0.25
        while True:
            try:
                with self.store.lock:
                    updates = changes
                    if receipt is not None:
                        # Read the inbox on each retry. New webhooks may have
                        # arrived while a reservation waited for storage.
                        rows = self.store.data.get(_WEBHOOK_INBOX, [])
                        updates = {**changes, _WEBHOOK_INBOX: [
                            row for row in rows if (row['provider'], row['identifier']) != receipt
                        ]}
                    commit(self.store, **updates)
                return
            except OSError:
                delay = await self._retry_storage(delay)

    async def _deliver_tip(self, payload, provider, identifier, *, recovering, **kwargs):
        deliver = self.recover if recovering else self.deliver
        delay = 0.25
        while True:
            try:
                return await deliver(payload, provider, identifier, **kwargs)
            except OSError:
                if provider not in WEBHOOK_PROVIDERS or self.recover is None:
                    raise
                # Webhooks have already been acknowledged. Keep the durable
                # reservation and use Live's deduplicated, review-only recovery.
                deliver = self.recover
                delay = await self._retry_storage(delay)

    def _dispatch_ready(self):
        self.dispatch_status = "ready"
        self.dispatch_message = None

    async def _dispatch(self):
        while True:
            recovering = self.recovery is not None
            if recovering:
                provider, identifier, tip = self.recovery
                self.recovery = None
            else:
                provider, identifier, tip = await self.pending.get()
                if self._inbox_waits_for_space:
                    self._restore_webhook_inbox()
            state = self.states.get(provider) or self.webhook_states[provider]
            try:
                if not recovering:
                    if identifier in self.seen[provider]:
                        state.duplicates += 1
                        continue
                    seen = self.seen[provider].copy()
                    seen[identifier] = None
                    if len(seen) > MAX_SEEN:
                        seen.popitem(last=False)
                    changes = {"integration_seen": {**{name: list(ids) for name, ids in self.seen.items()}, provider: list(seen)}}
                    if self.recover is not None:
                        # Persist only the normalized active tip, with the ID
                        # in the same write. Provider credentials never enter it.
                        changes['integration_pending'] = {'provider': provider, 'identifier': identifier, 'tip': tip}
                    try:
                        if provider in WEBHOOK_PROVIDERS:
                            await self._persist_dispatch(changes, receipt=(provider, identifier))
                        else:
                            await self._persist_dispatch(changes)
                    except Exception:
                        state.dropped += 1
                        self.dispatch_status = "degraded"
                        self.dispatch_message = "A donation could not be saved. Later alerts will keep trying. Check the workspace storage."
                        continue
                    self.seen[provider] = seen
                failure = None
                try:
                    clean = {key: value for key, value in tip.items() if not key.startswith('_')}
                    kwargs = {'viewer_identity': tip['_viewer_identity']} if tip.get('_viewer_identity') else {}
                    result = await self._deliver_tip(DonationRequest(**clean), provider, identifier,
                                                     recovering=recovering, **kwargs)
                    if result and result.get("duplicate"):
                        state.duplicates += 1
                    else:
                        state.accepted += 1
                except (ValueError, HTTPException):
                    state.blocked += 1
                except Exception:
                    state.dropped += 1
                    failure = "An alert could not finish. Later alerts will keep trying. This alert will not be replayed automatically."
                if self.recover is not None:
                    try:
                        await self._persist_dispatch({'integration_pending': None})
                    except Exception:
                        failure = "An alert's final state could not be saved. Check the workspace storage."
                if failure:
                    self.dispatch_status = "degraded"
                    self.dispatch_message = failure
                else:
                    self._dispatch_ready()
            finally:
                self.inflight[provider].discard(identifier)
                if not recovering:
                    self.pending.task_done()

    async def _run(self, provider: str):
        state = self.states[provider]
        attempt = 0
        try:
            while state.credentials is not None:
                try:
                    if provider == "streamelements":
                        await self._streamelements(state)
                    else:
                        await self._streamlabs(state)
                except AuthenticationFailure:
                    state.status = "error"
                    state.activity_status = state.chat_status = 'disconnected'
                    state.message = "The provider refused this token or channel. Check the token, account and required permissions, then reconnect."
                    state.credentials = None
                    return
                except asyncio.CancelledError:
                    raise
                except Exception:
                    pass
                attempt = 0 if state.status == "connected" else min(attempt + 1, 5)
                state.status = "reconnecting"
                state.activity_status = state.chat_status = 'reconnecting'
                state.message = "The connection was interrupted. Mymio will retry automatically."
                await asyncio.sleep(min(30, 2 ** attempt))
        except asyncio.CancelledError:
            raise

    async def _streamelements(self, state: ProviderState):
        from websockets.asyncio.client import connect
        credentials = state.credentials
        quiet_logger = logging.Logger("mymio.streamelements.private")
        quiet_logger.disabled = True
        async with connect("wss://astro.streamelements.com/", open_timeout=15, close_timeout=3, ping_interval=20, ping_timeout=20, max_size=256 * 1024, logger=quiet_logger) as connection:
            pending = {}
            channels = {}
            deadline = asyncio.get_running_loop().time() + 20
            subscribed = False
            state.activity_status = state.chat_status = 'connecting'
            while True:
                timeout = max(0, deadline - asyncio.get_running_loop().time()) if not subscribed or pending else None
                try:
                    raw = await asyncio.wait_for(connection.recv(), timeout=timeout)
                except TimeoutError:
                    if _TIP_TOPIC not in channels:
                        raise
                    for topic in pending.values():
                        setattr(state, _LAUNCHPAD_TOPICS[topic], 'unavailable')
                    pending.clear()
                    continue
                if not isinstance(raw, str):
                    continue
                try:
                    message = json.loads(raw)
                except (ValueError, RecursionError):
                    continue
                if not isinstance(message, dict):
                    continue
                if message.get('type') == 'welcome' and not subscribed:
                    for index, topic in enumerate((_TIP_TOPIC, *_LAUNCHPAD_TOPICS)):
                        if index:
                            await asyncio.sleep(.12)  # Astro documents a 100ms command interval.
                        nonce = uuid4().hex
                        pending[nonce] = topic
                        await connection.send(json.dumps({'type': 'subscribe', 'nonce': nonce,
                            'data': {'topic': topic, 'room': credentials.channel_id,
                                     'token': credentials.token.get_secret_value().strip(), 'token_type': credentials.token_type}}))
                    subscribed = True
                    deadline = asyncio.get_running_loop().time() + 20
                elif message.get('type') == 'response' and isinstance(message.get('nonce'), str):
                    topic = pending.pop(message['nonce'], None)
                    if topic is None:
                        continue
                    if message.get('error'):
                        if topic == _TIP_TOPIC:
                            raise AuthenticationFailure()
                        setattr(state, _LAUNCHPAD_TOPICS[topic], 'permission_required'
                                if message['error'] == 'err_unauthorized' else 'unavailable')
                        continue
                    reply = message.get('data')
                    canonical = reply.get('room') if isinstance(reply, dict) else None
                    channels[topic] = canonical if isinstance(canonical, str) and canonical else credentials.channel_id
                    if topic == _TIP_TOPIC:
                        state.status = 'connected'
                        state.connected_at = utc_now()
                        state.message = 'Connected to StreamElements tips. Donations pass through your filters and voice rules.'
                    else:
                        setattr(state, _LAUNCHPAD_TOPICS[topic], 'connected')
                elif message.get('type') == 'message':
                    topic = message.get('topic')
                    if isinstance(topic, str) and topic in channels and message.get('room') in (None, channels[topic]):
                        self.receive('streamelements', message)
                elif message.get("type") == "reconnect":
                    # A fresh authenticated subscription is safe; persisted tip
                    # IDs prevent a replay from creating repeated alerts.
                    return

    async def _streamlabs(self, state: ProviderState):
        import socketio
        # The provider token is carried in the documented connection URL. A
        # disabled per-client logger prevents third-party transport errors from
        # writing that URL to application diagnostics.
        quiet_logger = logging.Logger("mymio.streamlabs.private")
        quiet_logger.disabled = True
        client = socketio.AsyncClient(reconnection=False, logger=quiet_logger, engineio_logger=quiet_logger, request_timeout=15)

        @client.event
        async def connect():
            state.status = "connected"
            state.connected_at = utc_now()
            state.message = "Connected to Streamlabs donations. Donations pass through your filters and voice rules."

        @client.on("event")
        async def event(payload):
            self.receive("streamlabs", payload)

        @client.on("unauthorized")
        async def unauthorized(*_):
            state.status = "error"
            state.message = "Streamlabs refused this socket token. Check the token and reconnect."
            await client.disconnect()

        try:
            token = quote(state.credentials.token.get_secret_value().strip(), safe="")
            await client.connect(f"https://sockets.streamlabs.com?token={token}", transports=["websocket"], wait_timeout=20)
            await client.wait()
            if state.status == "error":
                raise AuthenticationFailure()
        except socketio.exceptions.ConnectionError:
            if getattr(client, "failed_namespaces", None):
                raise AuthenticationFailure() from None
            raise
        finally:
            try:
                await asyncio.wait_for(client.disconnect(), timeout=5)
            except (Exception, asyncio.CancelledError):
                pass
            if hasattr(client, "shutdown"):
                try:
                    await asyncio.wait_for(client.shutdown(), timeout=5)
                except (Exception, asyncio.CancelledError):
                    pass


router = APIRouter(prefix="/api/integrations", tags=["Provider connections"])


@router.get("")
async def get_integrations(request: Request):
    return request.app.state.integrations.statuses()


@router.post("/{provider}/connect", status_code=202)
async def connect_provider(provider: Provider, request: Request):
    # Manual bounded validation prevents FastAPI/Pydantic error responses from
    # reflecting a malformed secret back to the browser or diagnostic logs.
    raw = bytearray()
    async for chunk in request.stream():
        raw.extend(chunk)
        if len(raw) > 16384:
            raise HTTPException(413, "Connection settings are too large.")
    try:
        credentials = ConnectRequest.model_validate_json(raw)
    except (ValidationError, ValueError):
        raise HTTPException(400, "Enter a valid provider token and, for StreamElements, a channel ID.") from None
    return await request.app.state.integrations.connect(provider, credentials)


@router.post("/{provider}/disconnect")
async def disconnect_provider(provider: Provider, request: Request):
    return await request.app.state.integrations.disconnect(provider)

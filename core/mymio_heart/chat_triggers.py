"""One owned worker for persona speech on reviewed contributions.

The source alert owns a durable private action snapshot. A deterministic reply
ledger key prevents provider retries or restart recovery from publishing twice.
Generated replies enter the ordinary Live review/delivery queue.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
from datetime import datetime, timezone
from types import SimpleNamespace

from fastapi import APIRouter, HTTPException, Request
from starlette.datastructures import State
from .persona_donations import ROUTE_NAMES, STYLED_ROUTES, donation_route
from .stream_intelligence import alert_identity

router = APIRouter(prefix='/api/chat/actions', tags=['Live tagged replies'])
ELIGIBLE = {'queued', 'delivering', 'delivered'}


def _now():
    return datetime.now(timezone.utc).isoformat()


def action_marker_and_body(item, text):
    """Split only the literal marker pinned on this particular donation."""
    trigger = item.get('_chat_trigger')
    if not trigger or item.get('kind') != 'donation':
        return '', text
    from .chat_actions import split_action_marker
    action = (trigger.get('resolution') or {}).get('action') or {}
    return split_action_marker(text, action.get('matched_tag') if action.get('source') == 'tag' else None)


def speech_wording(item):
    text = item.get('spoken_text', item['text'])
    if not item.get('_chat_trigger') or item.get('_spoken_action_removed'):
        return text
    # Pending alerts retained by an older Heart may still include a literal tag.
    return action_marker_and_body(item, text)[1]


def prepare_trigger(store, text: str, kind: str, *, profile_id=None) -> dict | None:
    """Pin the selected persona route and the resolved task at admission."""
    settings = store.data.get('chat_settings') or {}
    possible_tag = text.lstrip().startswith(('[', '#', '!'))
    if kind != 'donation' or not settings.get('enabled') or not (possible_tag or settings.get('donation_mode')):
        return None
    try:
        from .chat_actions import ActionResolution, resolve_action
        language = settings.get('language', 'en')
        resolution = (resolve_action(store, text, language=language) if possible_tag
                      else ActionResolution(message=text, language=language).model_dump())
        route = donation_route(settings, resolution)
        if route == 'read' or route in STYLED_ROUTES and not resolution['message'].strip():
            return None
        if route == 'impersonator':
            from .donation_analysis import resolve_language
            resolution['language'] = resolve_language(store, profile_id=profile_id)
        name = ROUTE_NAMES[route] if route in STYLED_ROUTES else resolution['action']['name']
        return {'status': 'pending', 'resolution': resolution, 'action_name': name, 'donation_route': route,
                'reason': 'Waiting for the source alert to pass its configured review.', 'created_at': _now(), 'reply_id': None}
    except Exception:
        # A chat configuration/storage error must not discard a financial event.
        return {'status': 'failed', 'action_name': 'Donation persona', 'resolution': None,
                'reason': 'The persona mode could not be resolved. The original message is available for speech.',
                'created_at': _now(), 'reply_id': None}


class ChatTriggers:
    def __init__(self, app):
        self.app, self.store, self.queue = app, app.state.store, app.state.live_queue
        self.event = asyncio.Event()
        self.task = None
        self.closing = False
        self.last_error = None
        self.generate = self._generate
        # An interrupted model call may already have produced a queued reply.
        # Recover from its ledger, or require an explicit retry; never guess.
        for item in list(self.store.data.get('live_alerts', [])):
            trigger = item.get('_chat_trigger')
            if trigger and trigger.get('status') == 'running':
                child = self._child(item['id'])
                self._set(item['id'], 'complete' if child else 'failed',
                          'The generated reply was recovered from its queue record.' if child else 'Mymio stopped during action generation. Retry this action if it is still wanted.',
                          reply_id=child)

    def start(self):
        self.task = asyncio.create_task(self._worker())
        self.wake()

    def wake(self):
        self.event.set()

    async def close(self):
        self.closing = True
        self.wake()
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)

    def _child(self, source_id):
        return self.store.data.get('streamer_tip_ledger', {}).get('assistant:action:' + source_id)

    def _set(self, source_id, status, reason, *, alert_fields=None, **fields):
        item = self.queue.find(source_id)
        if not item or not item.get('_chat_trigger'):
            return None
        value = {**item['_chat_trigger'], 'status': status, 'reason': str(reason)[:500], 'updated_at': _now(), **fields}
        return self.queue.transition(source_id, **(alert_fields or {}), _chat_trigger=value)

    def snapshot(self):
        counts = {status: 0 for status in ('pending', 'running', 'complete', 'failed', 'cancelled')}
        items = []
        for item in self.store.data.get('live_alerts', []):
            trigger = item.get('_chat_trigger')
            if not trigger:
                continue
            status = trigger.get('status', 'failed')
            counts[status] = counts.get(status, 0) + 1
            items.append(self._public(item))
        return {'counts': counts, 'items': list(reversed(items))[:10], 'message': self.last_error}

    def _public(self, item):
        trigger = item['_chat_trigger']
        route = trigger.get('donation_route', 'action')
        from .chat_actions import DEFAULT_CONFIGURATION
        actions = self.store.data.get('chat_actions', DEFAULT_CONFIGURATION)
        resolution = trigger.get('resolution')
        action_id = (resolution.get('action') or {}).get('id') if isinstance(resolution, dict) else None
        enabled = self.store.data.get('chat_settings', {}).get('enabled') and (
            route in STYLED_ROUTES or isinstance(actions, dict) and actions.get('enabled') and
            any(action.get('id') == action_id and action.get('enabled') for action in actions.get('actions', []) if isinstance(action, dict)))
        return {'source_id': item['id'], 'action_name': trigger['action_name'], 'status': trigger['status'],
                'reason': trigger.get('reason'), 'reply_id': trigger.get('reply_id'), 'donation_route': route,
                'can_retry': trigger['status'] in ('failed', 'cancelled') and item['status'] in ELIGIBLE
                and (route != 'impersonator' or item['status'] == 'queued')
                and not trigger.get('input_blocked') and not self._child(item['id']) and bool(enabled)}

    def retry(self, source_id):
        item = self.queue.find(source_id)
        trigger = item.get('_chat_trigger') if item else None
        if not trigger:
            raise HTTPException(404, 'This retained alert has no persona task.')
        if trigger['status'] not in ('failed', 'cancelled') or item['status'] not in ELIGIBLE:
            raise HTTPException(409, 'Only a stopped action whose source passed review can be retried.')
        if trigger.get('input_blocked'):
            raise HTTPException(409, 'The saved text filters blocked this action. Use a new message to trigger it again.')
        if self._child(source_id):
            raise HTTPException(409, 'This action already produced a queued reply. Review that reply instead of generating it again.')
        if trigger.get('donation_route') == 'impersonator' and item['status'] != 'queued':
            raise HTTPException(409, 'This donation already started delivery. Its spoken wording cannot be replaced.')
        from .chat_actions import validate_snapshot
        if not self.store.data.get('chat_settings', {}).get('enabled'):
            raise HTTPException(409, 'Turn on the AI companion before retrying this action.')
        validate_snapshot(self.store, trigger.get('resolution'))
        item = self._set(source_id, 'pending', 'Waiting to generate the persona speech for this approved donation.')
        self.wake()
        return self._public(item)

    async def _generate(self, item, resolution):
        from .chat import ReplyInput, generate_reply
        route = item['_chat_trigger'].get('donation_route', 'action')

        async def publish(payload, **kwargs):
            current = self.queue.find(item['id'])
            if not self.store.data.get('chat_settings', {}).get('enabled') or not current or current['status'] not in ELIGIBLE:
                raise HTTPException(409, 'The source alert or companion was turned off before the reply could be queued.')
            from .chat_actions import validate_snapshot
            validate_snapshot(self.store, resolution)
            # A generated reply is never parsed as another incoming action.
            # All original review kwargs are preserved, including exact receipts.
            kwargs.update(source='assistant', provider_event_id='action:' + item['id'])
            return await self.app.state.publish_donation(payload, **kwargs)

        proxy = SimpleNamespace(state=State({**self.app.state._state, 'publish_donation': publish}))
        request = Request({'type': 'http', 'app': proxy})
        return await generate_reply(ReplyInput(message=item['text'], action_id=(resolution['action'] or {}).get('id'), speak=route != 'impersonator',
                                               language=resolution.get('language') or self.store.data.get('chat_settings', {}).get('language', 'en'),
                                               profile_id=item.get('profile_id')), request, action_resolution=resolution,
                                    reply_context={'viewer': alert_identity(item), 'source_alert_id': item['id'], 'donation_route': route})

    async def process_once(self):
        for original in list(self.store.data.get('live_alerts', [])):
            trigger = original.get('_chat_trigger')
            if not trigger:
                continue
            identifier = original['id']
            child = self._child(identifier)
            if trigger.get('status') == 'running':
                # No generation runs concurrently with this worker iteration.
                # A retained running state here means its final save failed.
                self._set(identifier, 'complete' if child else 'failed',
                          'The generated reply was recovered from its queue record.' if child else 'The action could not save its final state. Retry it if still wanted.', reply_id=child)
                return True
            if trigger.get('status') != 'pending':
                continue
            if child:
                self._set(identifier, 'complete', 'This action already has a queued reply.', reply_id=child)
                return True
            if original['status'] in ('rejected', 'failed'):
                self._set(identifier, 'cancelled', 'The source alert was rejected or could not be delivered.')
                return True
            if not self.store.data.get('chat_settings', {}).get('enabled'):
                self._set(identifier, 'cancelled', 'The AI companion was turned off before generation.')
                return True
            from .chat_actions import validate_snapshot
            try:
                resolution = validate_snapshot(self.store, trigger['resolution'])
            except HTTPException as error:
                self._set(identifier, 'cancelled', error.detail)
                return True
            if original['status'] not in ELIGIBLE:
                continue
            route = trigger.get('donation_route', 'action')
            if route == 'impersonator' and original['status'] != 'queued':
                self._set(identifier, 'cancelled', 'Original speech already started. Persona wording was skipped.')
                return True
            # Receipts from earlier releases may contain an unchecked body:
            # the leading marker hid anchored matches from display filtering.
            if resolution['message']:
                from .moderation import filtered_text
                from .processing_presets import alert_store
                from .schemas import ModerationSettings
                try:
                    rules = ModerationSettings.model_validate(alert_store(self.store, original).data.get('live_settings') or {})
                    message = filtered_text(resolution['message'], rules, native_speech=True).strip()
                except ValueError:
                    self._set(identifier, 'cancelled', 'The action message was blocked by the saved text filters.', input_blocked=True)
                    return True
                resolution = {**resolution, 'message': message}
            from .chat import _inference_selection, _lock, _resolution, chat_runtime_status
            from .chat_scheduler import has_active_inference

            if _lock(self.store).locked() and not has_active_inference(self.store):
                continue
            language = resolution.get('language') or self.store.data.get('chat_settings', {}).get('language', 'en')
            context = _inference_selection.set(_resolution(self.store, language))
            try:
                readiness = chat_runtime_status(self.store)
            finally:
                _inference_selection.reset(context)
            if not readiness['available']:
                self._set(identifier, 'failed', readiness.get('message') or 'The local companion is not ready. Check its model and saved persona, then retry.')
                return True
            claimed = self._set(identifier, 'running', f'Preparing {trigger["action_name"]} speech for this approved donation.')
            if not claimed:
                continue
            try:
                result = await self.generate(deepcopy(claimed), resolution)
                if route == 'impersonator':
                    from .donation_flow import prepare_impersonation
                    current = self.queue.find(identifier)
                    if not current or current['status'] != 'queued' or not self.store.data.get('chat_settings', {}).get('enabled'):
                        self._set(identifier, 'cancelled', 'Original speech was kept because this donation or the persona changed.')
                        return True
                    alert_fields = prepare_impersonation(self.store, current, result)
                    held = alert_fields.get('status') == 'held'
                    self._set(identifier, 'complete', 'Persona wording is ready for review.' if held else 'Persona reading prepared.',
                              alert_fields=alert_fields, applied=True)
                else:
                    child = result.get('queue_item', {}).get('id') or self._child(identifier)
                    self._set(identifier, 'complete', 'Reply generated; its independent Live review and queue settings apply.', reply_id=child)
                self.last_error = None
            except asyncio.CancelledError:
                child = self._child(identifier)
                self._set(identifier, 'complete' if child else 'failed',
                          'The generated reply is in the queue.' if child else 'Action generation was interrupted. Retry it if still wanted.', reply_id=child)
                raise
            except Exception as error:
                child = self._child(identifier)
                reason = error.detail if isinstance(error, HTTPException) and isinstance(error.detail, str) else (
                    'The persona could not prepare speech. The original donation remains available for reading.'
                    if route in STYLED_ROUTES else 'The tagged reply could not finish. Check the companion setup and retry.')
                self._set(identifier, 'complete' if child else 'failed',
                          'The generated reply is already in the queue.' if child else reason, reply_id=child)
            return True
        return False

    async def _worker(self):
        while not self.closing:
            self.event.clear()
            try:
                progressed = await self.process_once()
            except asyncio.CancelledError:
                raise
            except Exception:
                self.last_error = 'Automatic replies are waiting for workspace storage. Restore storage to continue.'
                progressed = False
            if not progressed:
                try:
                    await asyncio.wait_for(self.event.wait(), timeout=0.5)
                except asyncio.TimeoutError:
                    pass


@router.get('/status')
async def trigger_status(request: Request):
    return request.app.state.chat_triggers.snapshot()


@router.post('/triggers/{source_id}/retry')
async def retry_trigger(source_id: str, request: Request):
    try:
        return request.app.state.chat_triggers.retry(source_id)
    except OSError as error:
        raise HTTPException(503, 'The action state could not be saved. Restore workspace storage and retry.') from error

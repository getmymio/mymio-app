"""Persistent review policy and one server-timed Live alert delivery worker."""
import asyncio
import hashlib
import json
import re
from time import perf_counter
from copy import deepcopy
from collections import Counter
from datetime import datetime, timedelta, timezone
from functools import partial
from dataclasses import dataclass
from pathlib import Path
import sqlite3
from .overlay_soundtrack import BACKGROUND_LIBRARY, resolve_soundtrack
from typing import Literal
from unicodedata import normalize

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .moderation import filtered_text
from .chat_triggers import speech_wording
from .live_review_policy import review_fields as review_text
from .playback_receipts import operator_receipts, source_config
from .live_history_art import history_sizes
from .live_supporter import historical_supporter, public_supporter
from .schemas import DonationRequest, ModerationSettings, SynthesisRequest
from .storage import new_id, safe_id
from .live_audio import discard_unpublished, expire_clips, owned_render_id, register_render
from .speech_scheduler import SpeechTrainingBusy

router = APIRouter(prefix="/api/live/queue", tags=["Live review and delivery"])
PENDING = {"reviewing", "held", "queued", "delivering"}
MAX_PENDING_BYTES = 16 * 1024 * 1024
MAX_TERMINAL_BYTES = 8 * 1024 * 1024
PAUSED_AUDIO_WATERMARK_BYTES = 64 * 1024 * 1024
OFF_REVIEW_REASON = "Live review is off; this alert was not reviewed."
PUBLIC_AUDIO_ERROR = "Speech could not be prepared for this approved alert. Its visual message is still available."
ALERT_STATUS_MESSAGES = {
    'reviewing': 'Checking the live alert before playback.',
    'held': 'The live alert is waiting for your review.',
    'queued': 'The live alert is queued for playback.',
    'delivered': 'The live alert finished.',
    'rejected': 'The live alert was rejected.',
    'skipped': 'The live alert was skipped.',
    'failed': 'The live alert could not finish. Check the Live queue for details.',
}
ALERT_PHASE_MESSAGES = {
    'waiting_generation': 'The live alert is waiting for speech generation to resume.',
    'waiting_training': 'The live alert is waiting for voice training to release the speech engine.',
    'waiting_scene': 'The live alert is waiting for a scene that allows playback.',
    'preparing': 'Preparing live alert audio and overlay.',
    'displaying': 'Sending the live alert to the overlay.',
    'cooldown': 'Waiting for the delay before the next live alert.',
}


def timestamp():
    return datetime.now(timezone.utc).isoformat()


class QueueSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    paused: bool = False
    generation_paused: bool = False
    generate_while_paused: bool = False
    display_seconds: float = Field(default=8, ge=2, le=120, allow_inf_nan=False)
    cooldown_seconds: float = Field(default=2, ge=0, le=60, allow_inf_nan=False)
    review_mode: Literal["llm", "manual", "off"] = "llm"
    review_model_id: str | None = Field(default=None, max_length=80, pattern=r"^[a-zA-Z0-9_.-]+$")
    max_pending: int = Field(default=100, ge=1, le=200)
    prepare_next: bool = False
    caption_timing: Literal["precise", "fast"] = "precise"
    audio_retention_days: Literal[0, 1, 7, 30] = 0


@dataclass
class PreparedReading:
    result: dict | None = None
    plan: dict | None = None
    mapped: dict | None = None
    timing: dict | None = None
    error: str | None = None
    waiting_training: bool = False
    waiting_generation: bool = False


class ReviewAction(BaseModel):
    reason: str = Field(default="Rejected by you.", min_length=1, max_length=500)


class GenerationSettings(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    generation_paused: bool | None = None
    generate_while_paused: bool | None = None


class AlertMute(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    muted: bool


def retained_alerts(items):
    pending = [item for item in items if item["status"] in PENDING]
    terminal = []
    size = 0
    for item, length in history_sizes(item for item in reversed(items) if item["status"] not in PENDING):
        if terminal and (len(terminal) >= 200 or size + length > MAX_TERMINAL_BYTES):
            break
        terminal.append(item)
        size += length
    return sorted([*pending, *terminal], key=lambda item: item["created_at"])


def operator_item(item, playback):
    fields = ("id", "kind", "user", "is_test", "amount", "currency", "created_at",
              "text", "original_text", "spoken_text", "analysis",
              "status", "delivery_phase", "audio_status", "review_reason", "reviewed_by",
              "_received_text", "_analysis_pending")
    row = {key: item[key] for key in fields if key in item}
    for key in ('audio_error', 'preparation_started_at', 'audio_timing'):
        if item.get('_'+key):
            row[key] = item['_'+key]
    if item.get("_playback_source") and item.get("audio_status") == "ready":
        row["playback"] = playback.get((item["id"], item.get("delivered_at")), {"state": "unconfirmed"})
    return row


def _persona_source_id(item):
    if item.get('source') != 'assistant' or item.get('kind') != 'reply':
        return None
    match = re.fullmatch(r'action:([a-f0-9]{32})', item.get('provider_event_id') or '')
    return match[1] if match else None


def _persona_reading_pending(item):
    trigger = item.get('_chat_trigger') or {}
    return trigger.get('donation_route') == 'impersonator' and trigger.get('status') in ('pending', 'running')


def review_digest(user: str, text: str, kind: str) -> str:
    content = json.dumps([kind, user, text], ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


def permits_prepared_speech(rules: ModerationSettings, text: str) -> bool:
    """Keep the approved wording if a pronunciation or repetition would change a filter result."""
    try:
        return filtered_text(text, rules, native_speech=True) == normalize('NFC', text)
    except ValueError:
        return False


def _audio_error_message(error):
    from .engine import EngineUnavailable
    if isinstance(error, HTTPException) and isinstance(error.detail, str):
        return error.detail[:500]
    if isinstance(error, (ValueError, EngineUnavailable)) and not isinstance(error, ValidationError):
        detail = ' '.join(str(error).split())[:500]
        if detail:
            return detail
    return 'Check the selected voice and its generation settings in Greenroom. See Observability for the speech operation.'


def uses_word_reveal(appearance):
    design = appearance or {}
    return design.get('text_animation') != 'none' and 'message' in design.get('block_order', ('message',))


def _captured_fish_mood(store, item):
    from .schemas import DEFAULT_MOOD_INTENSITY
    from .speech_mood import fish_mood_settings

    saved = item.get('_fish_mood') or (item.get('_processing_settings') or {}).get('expression') or {}
    return fish_mood_settings(store, saved.get('mood', 'balanced'), saved.get('mood_intensity', DEFAULT_MOOD_INTENSITY))


async def _prepare_speech(workspace, item):
    """Resolve one approved alert to the exact language, take and native request it will play."""
    from .alignment import voice_language_context
    from .donation_analysis import reaction_hints
    from .donation_flow import refresh_saved_reactions, reply_speech_language
    from .expressive_speech import _native_segments, map_render_plan
    from .fish_assets import CHECKPOINT_ID
    from .language_codes import primary_language
    from .omnivoice_runtime import _report_stage
    from .processing_presets import alert_policy
    from .speech_expression import ALL_LANGUAGES, plan_text

    processing = alert_policy(item)
    profile = workspace.find('profiles', item['profile_id']) if item.get('profile_id') else None
    if item.get('profile_id') and profile is None:
        raise ValueError('The selected voice is no longer in My Voices. Choose a saved voice in Live settings.')
    fish = (profile or {}).get('checkpoint_id') == CHECKPOINT_ID
    mood = _captured_fish_mood(workspace, item) if fish else {}
    # A persona's answer already has a known language, even when the operator
    # skips donation cleanup or uses a different default for incoming tips.
    reply_language = reply_speech_language(item) if item.get('source') == 'assistant' else None
    language = reply_language or item.get('_speech_language', item.get('_analysis_language'))
    if not language and '_speech_language' not in item and processing:
        language = processing.get('speech_language', processing['language'])
    if language in (None, 'auto') and profile:
        configured = (workspace.data.get('speech_expression_settings') or {}).get('donation_language')
        language = configured if configured in ALL_LANGUAGES else voice_language_context(workspace, profile)['language'] or primary_language(workspace)
    spoken = speech_wording(item)
    original_spoken = spoken
    analysed = item.get('_donation_analysis') or {}
    if spoken and not (item.get('_native_reactions_prepared') or analysed.get('native_reactions_prepared')):
        spoken = refresh_saved_reactions(workspace, item, spoken)
    if spoken and (spoken != original_spoken or item.get('_chat_trigger') and not item.get('_spoken_action_removed')):
        spoken = filtered_text(spoken, ModerationSettings.model_validate(workspace.data.get('live_settings') or {}), native_speech=True)
    if not spoken:
        plan = {'source': 'off', 'available': False, 'segments': [], 'render_segments': [], 'language': language,
                'reason': 'Donation reading rules omitted speech.', 'timings': {'analysis_seconds': 0}}
        return plan, plan, None
    supplied = item.get('_speech_plan') or {}
    hints = analysed.get('delivery_context')
    if hints is None and item.get('source') != 'assistant':
        hints = reaction_hints(item['text'])
    context = {**(supplied.get('context') or {}), **(hints or {})}
    _report_stage(workspace, 'Planning live alert delivery')
    performance = {'checkpoint_id': CHECKPOINT_ID, **mood} if fish else {}
    plan = await plan_text(workspace, spoken, language, supplied or None, allow_inference=profile is not None,
                            **performance, **({'context': context} if context else {}))
    if profile is None:
        return plan, plan, None

    speech = processing['speech'] if processing else {}
    mapped = map_render_plan(workspace, plan, profile, speed=speech.get('speed'),
                             generation=speech.get('generation'), quality=speech.get('quality', 'profile'))
    generation = mapped.pop('generation')
    segments = _native_segments(mapped['render_segments'])
    first = segments[0]
    needs_segments = (len(segments) > 1 or first.get('pause_after_ms', 0) > 0 or
                      (fish and
                       (first.get('emotion', 'neutral') != 'neutral' or first.get('speech_type', 'normal') != 'normal'
                        or first.get('intonation', 'statement') != 'statement' or first.get('acting_cue'))))
    request = SynthesisRequest(text=spoken, profile_id=profile['id'], speech_traits=item.get('_voice_speech_traits'),
                               reference_id=first['reference_id'], checkpoint_id=profile['checkpoint_id'],
                               speed=mapped['speed'] if needs_segments else first['speed'], generation=generation,
                               segments=segments if needs_segments else None,
                                **mood,
                               align_words=spoken == item['text'] and uses_word_reveal(item.get('appearance'))
                               and (workspace.data.get('live_queue_settings') or {}).get('caption_timing') != 'fast')
    return plan, mapped, request


def review_context_for(store, item):
    """Honor an incoming receipt, otherwise route a known voice language.

    No language is guessed from donation text. A missing compatible assignment
    produces an unavailable context, which the normal classifier holds safely.
    """
    policy = item.get('_processing_settings')
    prior = item.get('_review_context')
    trigger = item.get('_chat_trigger') or {}
    if trigger.get('donation_route') == 'impersonator' and trigger.get('applied') and isinstance(prior, dict):
        return prior
    reply_language = None
    if item.get('source') == 'assistant' and item.get('kind') == 'reply' and isinstance(prior, dict):
        reply_language = prior.get('language')
        if reply_language in ('en', 'pl', 'de', 'fr', 'it', 'sv', 'es'):
            # Older replies pinned the chat default for review even when their
            # trusted speech plan already knew the custom reply language.
            from .donation_flow import reply_speech_language
            reply_language = reply_speech_language(item) or reply_language
    if isinstance(policy, dict):
        # A locally generated answer's language is known even when the
        # reusable reading preset or recorded voice uses another language.
        return {'language': reply_language or policy['language'], 'model_id': policy['review']['model_id']}
    if "_review_context" in item:
        if reply_language and reply_language != prior.get('language'):
            return {**prior, 'language': reply_language}
        return prior if isinstance(prior, dict) else {"language": None, "model_id": None}
    from .alignment import voice_language_context
    from .language_codes import primary_language
    language = item.get("_analysis_language")
    if language is None:
        profile = store.find("profiles", item["profile_id"]) if item.get("profile_id") else None
        checkpoint = store.find("checkpoints", profile.get("checkpoint_id")) if profile else None
        language = voice_language_context(store, profile, checkpoint)['language'] or primary_language(store)
    if language is None:
        # Without reliable voice metadata, retain the explicitly configured
        # stream language and legacy classifier calling convention.
        return None
    from .chat import _settings, review_resolution
    if language not in {"en", "pl", "de", "fr", "it", "sv", "es"}:
        return {"language": language, "model_id": None}
    settings = _settings(store)
    if not primary_language(store) and language == settings["language"]:
        return None
    try:
        selected = review_resolution(store, language)
    except (HTTPException, ValueError):
        return {"language": language, "model_id": None}
    return {"language": language, "model_id": selected["selected_model_id"] or selected["requested_model_id"]}


async def classify_text(store, text, kind, review_context=None):
    try:
        from .chat import classify_live_text
        if review_context is None:
            return await classify_live_text(store, text, kind)
        return await classify_live_text(store, text, kind, review_context)
    except (ImportError, AttributeError):
        return {"decision": "hold", "available": False, "reason": "Local language review is not available. Review this alert before approving it."}


def classifier_status(store):
    try:
        from .chat import _inference_selection, chat_runtime_status, review_resolution
        selection = review_resolution(store)
        token = _inference_selection.set(selection)
        try:
            status = chat_runtime_status(store)
        finally:
            _inference_selection.reset(token)
        return {"available": bool(status.get("available")), "message": status.get("message"),
                "model_id": selection["selected_model_id"] or selection["requested_model_id"], "language": selection["language"]}
    except Exception:
        return {"available": False, "message": "Set up the local language model, or approve held alerts manually."}


class LiveQueue:
    def __init__(self, store, events, speak):
        self.on_delivered = None
        self.facecast_game = None
        self.store, self.events, self.speak = store, events, speak
        self.review_wake, self.delivery_wake = asyncio.Event(), asyncio.Event()
        self.ahead_wake, self.retention_wake = asyncio.Event(), asyncio.Event()
        self.display_wake = asyncio.Event()
        self.ahead_id = self.ahead_task = self.ahead_signature = None
        self.ahead_for_pause = False
        self.parked_reading = None
        self.prepared_readings = {}
        self.deferred_preparations = {}
        self.rendering_id = self.ready_delivery_id = None
        self.tasks = []
        self.closing = False
        self.classifier = classify_text
        self.last_error = None
        self.sleep = asyncio.sleep
        self.scene_policy = lambda: {'paused': False, 'appearance': None, 'message': None}
        self.store.data.setdefault("live_alerts", [])
        if 'live_latest_supporter' not in self.store.data:
            self.store.data['live_latest_supporter'] = historical_supporter(self.store.data)
        settings = self.store.data.setdefault("live_queue_settings", {})
        settings.setdefault("review_model_id", (self.store.data.get("live_processing_settings") or {}).get("review_model_id"))
        self.store.data["live_queue_settings"] = QueueSettings.model_validate(settings).model_dump()
        # An interrupted display may already have reached OBS. Never replay it
        # automatically; explicit approval can send it again without recounting money.
        interrupted = {}
        for item in self.store.data["live_alerts"]:
            if item["status"] == "delivering":
                changes = {'status': 'held', 'delivery_phase': 'interrupted', 'updated_at': timestamp(),
                           'review_reason': 'Mymio stopped during delivery. Review before sending this alert again.', 'reviewed_by': None}
                item.update(changes)
                interrupted[item['id']] = changes
        if interrupted:
            self.store.data['donations'] = [{**row, **interrupted[row['id']]} if row.get('id') in interrupted else row
                                            for row in self.store.data['donations']]
        self.store.save()

    @property
    def settings(self):
        return QueueSettings(**self.store.data["live_queue_settings"])

    @property
    def muted(self) -> bool:
        return self.store.data.get('live_queue_muted') is True

    def set_muted(self, value: bool) -> bool:
        with self.store.lock:
            if value == self.muted:
                return False
            previous = self.store.data.get('live_queue_muted')
            self.store.data['live_queue_muted'] = value
            try:
                self.store.save()
            except BaseException:
                if previous is None:
                    self.store.data.pop('live_queue_muted', None)
                else:
                    self.store.data['live_queue_muted'] = previous
                raise
            return True

    def review_mode(self, item):
        current = self.find(item['id']) or item
        policy = current.get('_processing_settings')
        mode = policy['review']['mode'] if isinstance(policy, dict) else self.settings.review_mode
        if mode == 'off' and current.get('_avatar_interaction'):
            from .avatar_interactions import needs_note_review
            if needs_note_review(current):
                return 'manual'
        return mode

    def start(self):
        self.tasks = [asyncio.create_task(work()) for work in
                      (self._review_worker, self._delivery_worker, self._ahead_worker, self._retention_worker)]
        self.wake()

    def voice_changed(self, profile_id):
        """Dispose speculative work only when the updated voice changes its sound."""
        if self.ahead_task is not None:
            candidate = self.find(self.ahead_id)
            if candidate and candidate.get('profile_id') == profile_id and self._reading_signature(candidate) != self.ahead_signature:
                self.ahead_signature = None
                self.ahead_task.cancel()
        if self.parked_reading is not None:
            identifier, signature, reading = self.parked_reading
            candidate = self.find(identifier)
            if candidate and candidate.get('profile_id') == profile_id and self._reading_signature(candidate) != signature:
                self.parked_reading = None
                self._discard_reading(reading)
        for identifier, (signature, reading) in list(self.prepared_readings.items()):
            candidate = self.find(identifier)
            if candidate and candidate.get('profile_id') == profile_id and self._reading_signature(candidate) != signature:
                self.prepared_readings.pop(identifier)
                self._discard_reading(reading)
        self.wake()

    def wake(self):
        settings = self.settings
        if self.ahead_task is not None:
            candidate = self.find(self.ahead_id)
            pending = candidate and candidate['status'] in ('queued', 'delivering') and not self.closing
            eligible = settings.prepare_next and pending
            paused = settings.paused or self.scene_policy()['paused']
            if eligible and settings.paused and settings.generate_while_paused:
                self.ahead_for_pause = True
            if self.ahead_for_pause:
                if not pending:
                    self.ahead_signature = None
                    self.ahead_task.cancel()
            elif (paused and eligible and self.ahead_signature is not None and self.ahead_task.done()
                    and not self.ahead_task.cancelled() and self.ahead_task.exception() is None):
                self.parked_reading = (self.ahead_id, self.ahead_signature, self.ahead_task.result())
                self.ahead_id = self.ahead_task = self.ahead_signature = None
            elif not eligible or paused:
                self.ahead_signature = None
                self.ahead_task.cancel()
        if self.parked_reading is not None:
            candidate = self.find(self.parked_reading[0])
            if self.closing or not self.settings.prepare_next or not candidate or candidate['status'] not in ('queued', 'delivering'):
                self._discard_reading(self.parked_reading[2])
                self.parked_reading = None
        if self.prepared_readings or self.deferred_preparations:
            waiting = {item['id'] for item in self.store.data['live_alerts']
                       if item['status'] in ('queued', 'delivering') and not self.closing}
            for identifier in self.prepared_readings.keys() - waiting:
                self._discard_reading(self.prepared_readings.pop(identifier)[1])
            for identifier in self.deferred_preparations.keys() - waiting:
                self.deferred_preparations.pop(identifier)
        self.review_wake.set()
        self.delivery_wake.set()
        self.ahead_wake.set()

    async def close(self):
        self.closing = True
        self.wake()
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        await self._drop_ahead()

    def capacity(self, item):
        pending = [alert for alert in self.store.data["live_alerts"] if alert["status"] in PENDING]
        return len(pending) < self.settings.max_pending and sum(n for _, n in history_sizes([*pending, item])) <= MAX_PENDING_BYTES

    def freeze_speech_traits(self, item):
        if (item['status'] not in ('queued', 'delivering') or not item.get('profile_id')
                or '_voice_speech_traits' in item):
            return item
        profile = self.store.find('profiles', item['profile_id'])
        if profile is None:
            return item
        traits = deepcopy(profile.get('speech_traits') or {'version': 1, 'rules': []})
        return {**item, '_voice_speech_traits': traits}

    def find(self, identifier):
        safe_id(identifier)
        return next((item for item in self.store.data["live_alerts"] if item["id"] == identifier), None)

    def link_persona_source(self, item):
        """Retain a delivery receipt once a generated follow-up has a source."""
        parent_id = _persona_source_id(item)
        if not parent_id:
            return item
        parent = self.find(parent_id)
        if not parent or parent['status'] in ('rejected', 'failed', 'skipped'):
            analysis = item.get('analysis')
            return {**item, 'status': 'rejected', '_analysis_pending': False,
                    **({'analysis': {**analysis, 'pending': False}} if analysis else {}),
                    'review_reason': 'The original donation did not finish playing.'}
        return {**item, '_persona_source_delivered': parent['status'] == 'delivered'}

    @staticmethod
    def _persona_followups(source, alerts):
        if source.get('kind', 'donation') != 'donation' or source['status'] not in ('delivered', 'failed', 'rejected', 'skipped'):
            return {}
        played = source['status'] == 'delivered'
        changes = {}
        for followup in alerts:
            if followup['status'] not in ('reviewing', 'held', 'queued') or _persona_source_id(followup) != source['id']:
                continue
            change = {**followup, '_persona_source_delivered': played}
            if not played:
                change.update(status='rejected', _analysis_pending=False,
                              review_reason='The original donation was skipped or could not be delivered.',
                              reviewed_by=None, updated_at=timestamp())
                if change.get('analysis'):
                    change['analysis'] = {**change['analysis'], 'pending': False}
            changes[followup['id']] = change
        return changes

    def transition(self, identifier, *, expected=None, **changes):
        with self.store.lock:
            current = self.find(identifier)
            if current is None:
                raise HTTPException(404, "Live alert not found in retained queue history.")
            if expected is not None and current["status"] not in expected:
                return None
            item = self.freeze_speech_traits({**current, **changes, "updated_at": timestamp()})
            previous_alerts, previous_history = self.store.data["live_alerts"], self.store.data["donations"]
            previous_memories = self.store.data.get('viewer_memories')
            previous_supporter = self.store.data['live_latest_supporter']
            try:
                if item['status'] == 'delivering' and changes.get('delivery_phase') == 'displaying' and changes.get('delivered_at'):
                    supporter = public_supporter(item)
                    if supporter is not None:
                        self.store.data['live_latest_supporter'] = supporter
                if item['status'] == 'delivered' and current['status'] != 'delivered':
                    from .stream_intelligence import remember_delivery
                    item, memories = remember_delivery(self.store, item)
                    if memories is not None:
                        self.store.data['viewer_memories'] = memories
                updated = self._persona_followups(item, previous_alerts) if item['status'] != current['status'] else {}
                updated[identifier] = item
                self.store.data["live_alerts"] = retained_alerts([updated.get(old["id"], old) for old in previous_alerts])
                self.store.data["donations"] = [updated.get(old["id"], old) for old in previous_history]
                self.store.save()
            except BaseException:
                self.store.data["live_alerts"], self.store.data["donations"] = previous_alerts, previous_history
                self.store.data['live_latest_supporter'] = previous_supporter
                if previous_memories is None:
                    self.store.data.pop('viewer_memories', None)
                else:
                    self.store.data['viewer_memories'] = previous_memories
                raise
        self.last_error = None
        self.wake()
        from .observability import observe
        status = item['status']
        phase = item.get('delivery_phase')
        message = ALERT_PHASE_MESSAGES.get(phase) if status in ('queued', 'delivering') else None
        observe(self.store, category='stream', event='alert_state',
                level='error' if status == 'failed' else 'warning' if status == 'held' else 'info',
                message=message or ALERT_STATUS_MESSAGES.get(status, 'Live alert state changed.'), details={'status': status,
                    'stage': phase if status in ('queued', 'delivering') and phase else status, 'human_reviewed': item.get('reviewed_by') == 'human',
                    **(changes.get('_audio_timing') or {})})
        return item

    def clear_pending(self):
        with self.store.lock:
            previous_alerts, previous_history = self.store.data["live_alerts"], self.store.data["donations"]
            changed = {item["id"]: {**item, "status": "rejected", "review_reason": "Cleared from the pending queue by you.", "reviewed_by": "human", "updated_at": timestamp()}
                       for item in previous_alerts if item["status"] in ("reviewing", "held", "queued")}
            if not changed:
                return
            try:
                self.store.data["live_alerts"] = retained_alerts([changed.get(item["id"], item) for item in previous_alerts])
                self.store.data["donations"] = [changed.get(item["id"], item) for item in previous_history]
                self.store.save()
            except BaseException:
                self.store.data["live_alerts"], self.store.data["donations"] = previous_alerts, previous_history
                raise
        self.wake()
        from .observability import observe
        observe(self.store, category='stream', event='pending_alerts_cleared', message='Pending alerts were cleared.',
                details={'count': len(changed)})

    async def persist(self, identifier, **changes):
        while not self.closing:
            try:
                return self.transition(identifier, **changes)
            except OSError:
                self.last_error = "Live storage is unavailable. Delivery is waiting safely; restore workspace storage to continue."
                await self.sleep(0.5)
        return None

    @staticmethod
    def _needs_speech(item):
        return bool(item.get('profile_id') and speech_wording(item))

    def _reading_bytes(self, reading):
        identifier = owned_render_id(reading.result)
        if not identifier or reading.error:
            return 0
        try:
            return self.store.file('audio', identifier, 'wav').stat().st_size
        except OSError:
            return 0

    def _ready_result(self, reading):
        return self._reading_bytes(reading) > 0

    def _paused_buffer_full(self):
        return sum(self._reading_bytes(reading) for _, reading in self.prepared_readings.values()) >= PAUSED_AUDIO_WATERMARK_BYTES

    def _generation_state(self, items):
        active = self.rendering_id
        ready = {identifier for identifier, (_, reading) in self.prepared_readings.items()
                 if self._ready_result(reading)}
        if self.ready_delivery_id:
            ready.add(self.ready_delivery_id)
        if self.parked_reading and self._ready_result(self.parked_reading[2]):
            ready.add(self.parked_reading[0])
        if self.ahead_task is not None:
            if not self.ahead_task.done():
                active = active or self.ahead_id
            elif (self.ahead_signature is not None and not self.ahead_task.cancelled()
                  and self.ahead_task.exception() is None and self._ready_result(self.ahead_task.result())):
                ready.add(self.ahead_id)
        pending = [item['id'] for item in items if item['status'] in ('queued', 'delivering')
                   and not item.get('_analysis_pending') and self._needs_speech(item)]
        ready_ids = [identifier for identifier in pending if identifier in ready]
        waiting = [item['id'] for item in items if item['status'] == 'queued' and not item.get('_analysis_pending')
                   and self._needs_speech(item) and item['id'] != active and item['id'] not in ready]
        return {'active_id': active if active in pending else None, 'ready_ids': ready_ids,
                'waiting_ids': waiting, 'waiting_count': len(waiting),
                'buffer_full': self._paused_buffer_full(),
                'deferred_ids': [identifier for identifier in waiting if identifier in self.deferred_preparations]}

    def snapshot(self, view="full"):
        items = self.store.data["live_alerts"]
        statuses = ("reviewing", "held", "queued", "delivering", "rejected", "delivered", "failed")
        counts = Counter(item["status"] for item in items)
        active = next((item for item in items if item["status"] == "delivering"), None)
        scene = self.scene_policy()
        generation = self._generation_state(items)
        common = {"counts": {status: counts[status] for status in statuses}, "message": self.last_error}
        if not self.last_error and any(row['status'] == 'queued' and row.get('delivery_phase') == 'waiting_training' for row in items):
            common['message'] = 'An approved voice alert is waiting for training to finish. It will play automatically when the engine is available.'
        if view != "full":
            scene = {key: scene.get(key) for key in ("paused", "message")}
        if view == "summary":
            phase = {key: active.get(key) for key in ("delivery_phase", "audio_status")} if active else None
            if active and active.get("_preparation_started_at"):
                phase["preparation_started_at"] = active["_preparation_started_at"]
            return {**common, "settings": {"paused": self.settings.paused}, "scene": scene,
                    "voice_failure_count": sum(item.get("audio_status") == "failed" for item in items),
                    "active": phase, "generation": {"active": generation['active_id'] is not None,
                        "ready_count": len(generation['ready_ids']), "waiting_count": generation['waiting_count']}}
        if view == "operator":
            playback = operator_receipts(self.store, items)
            # Heavy render plans, overlay assets and frozen model settings belong
            # to the worker. Review keeps the received, displayed and spoken text.
            rows = [operator_item(item, playback) for item in reversed(items)]
            active = operator_item(active, playback) if active else None
        else:
            rows = list(reversed(items))
        settings = self.settings
        classifier = classifier_status(self.store) if settings.review_mode == "llm" else None
        if view == "full" and classifier is None:
            classifier = {"available": False, "message": "Automatic queue review is turned off."}
        return {**common, "settings": settings.model_dump(), "active": active, "items": rows, "muted": self.muted,
                "classifier": classifier, "scene": scene, "generation": generation,
                "retention": "Pending alerts plus up to 200 recent terminal alerts; pending content is bounded to 16 MB."}

    async def _review_worker(self):
        while not self.closing:
            self.review_wake.clear()
            item = next((item for item in self.store.data["live_alerts"] if item["status"] == "reviewing" or
                         (item["status"] == "held" and item.get("_operator_review_hold") and item.get("_analysis_pending"))), None)
            if item is None:
                await self.review_wake.wait()
                continue
            if item.get("_analysis_pending"):
                from .donation_flow import prepare_alert
                try:
                    changes = await prepare_alert(self.store, item)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    reason = "Donation analysis could not finish. Review the received message before approving it."
                    changes = {"_analysis_pending": False, "status": "held", "reviewed_by": None, "review_reason": reason,
                               "analysis": {"version": 1, "pending": False, "changed": False, "warnings": [reason],
                                            "change_count": 0, "emote_count": 0}}
                current = self.find(item["id"])
                operator_held = current and current["status"] == "held" and current.get("_operator_review_hold")
                if operator_held:
                    changes.update(status="held", reviewed_by=None, _operator_review_hold=False)
                    changes.setdefault("review_reason", current["review_reason"])
                item = await self.persist(item["id"], expected={"held"} if operator_held else {"reviewing"}, **changes)
                if item is None or item["status"] != "reviewing":
                    continue
            if self.review_mode(item) == "manual":
                await self.persist(item["id"], expected={"reviewing"}, status="held", review_reason="Manual review is enabled. Approve or reject this alert before it appears.", reviewed_by=None)
                continue
            if self.review_mode(item) == "off":
                await self.persist(item["id"], expected={"reviewing"}, status="queued", review_reason=OFF_REVIEW_REASON, reviewed_by=None)
                continue
            try:
                # Only Heart's internal companion can attest authorship. A
                # webhook may submit a display kind or sender name of its own.
                review_kind = "reply" if item.get("kind") == "reply" and item.get("source") == "assistant" else "donation"
                arguments = (self.store, review_text(item["user"], item["text"], original_text=item.get("original_text"),
                                                     spoken_text=item.get("spoken_text")), review_kind)
                context = review_context_for(self.store, item)
                if context is not None and "_review_context" not in item:
                    item = await self.persist(item["id"], expected={"reviewing"}, _review_context=context)
                    if item is None:
                        continue
                check = self.classifier(*arguments, context) if context is not None else self.classifier(*arguments)
                result = await asyncio.wait_for(check, timeout=45)
                valid = isinstance(result, dict) and result.get("available") is True and result.get("decision") in ("allow", "hold", "block") and isinstance(result.get("reason"), str)
                allowed = valid and result["decision"] == "allow"
                reason = str(result.get("reason") or "This alert needs your review.")[:500] if isinstance(result, dict) else "The local review response could not be verified. Review this alert before approving it."
                if not valid:
                    reason = reason if isinstance(result, dict) and result.get("available") is False else "The local review response could not be verified. Review this alert before approving it."
            except asyncio.CancelledError:
                raise
            except Exception:
                allowed, reason = False, "Local language review could not finish. Review this alert before approving it."
            if self.review_mode(item) == "manual":
                allowed, reason = False, "Manual review is enabled. Approve or reject this alert before it appears."
            await self.persist(item["id"], expected={"reviewing"}, status="queued" if allowed else "held", review_reason=reason,
                               reviewed_by="llm" if allowed else None, reviewed_at=timestamp())

    async def _retention_worker(self):
        while not self.closing:
            self.retention_wake.clear()
            try:
                days = self.settings.audio_retention_days
                await asyncio.to_thread(expire_clips, self.store, days,
                    still_active=lambda: not self.closing and self.settings.audio_retention_days == days)
            except (OSError, sqlite3.Error):
                from .observability import observe
                observe(self.store, category='stream', event='live_audio_expiry_deferred', level='warning',
                        message='Could not clean up expired Live audio. Mymio will try again later.')
            try:
                await asyncio.wait_for(self.retention_wake.wait(), 3600)
            except TimeoutError:
                pass

    def _queued_for_delivery(self):
        alerts = self.store.data['live_alerts']
        parents = {item['id']: item['status'] for item in alerts}
        first, ordinary = [], []
        for item in alerts:
            if item['status'] != 'queued' or item.get('_analysis_pending') or _persona_reading_pending(item):
                continue
            parent_id = _persona_source_id(item)
            if parent_id:
                parent_status = parents.get(parent_id)
                if item.get('_persona_source_delivered') or parent_status == 'delivered':
                    first.append(item)
                    continue
                if parent_status is not None or '_persona_source_delivered' in item:
                    continue
            ordinary.append(item)
        return first + ordinary

    def _next_queued(self):
        return next(iter(self._queued_for_delivery()), None)

    def _reading_signature(self, item):
        from .fish_assets import CHECKPOINT_ID
        from .reference_comparison import reference_speech_problem

        profile = self.store.find('profiles', item['profile_id']) if item.get('profile_id') else None
        keys = ('text','spoken_text','_speech_plan','_voice_speech_traits','_analysis_language','_speech_language','_review_context','reviewed_by')
        voice_refs = {s.get('reference_id') for s in (profile or {}).get('samples', [])}
        voice_refs.add((profile or {}).get('reference_id'))
        traits = item.get('_voice_speech_traits') or (profile or {}).get('speech_traits') or {}
        voice_refs.update(rule.get('reference_id') for rule in traits.get('rules', []))
        refs = []
        for ref in self.store.data['references']:
            if ref['id'] not in voice_refs:
                continue
            path = ref.get('path')
            try:
                stat = Path(path).stat() if path else None
            except OSError:
                stat = None
            refs.append([ref['id'], path, ref.get('transcript'), ref.get('language_id'), ref.get('language'),
                         (stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_ino) if stat else None,
                         ref.get('preserve_performance') is True, reference_speech_problem(ref)])
        checkpoint_id = (profile or {}).get('checkpoint_id')
        checkpoint = self.store.find('checkpoints', checkpoint_id) if checkpoint_id else None
        policy = item.get('_processing_settings') or {}
        data = self.store.data
        moderation = policy.get('filters', data.get('live_settings')) or {}
        analysis = item.get('_donation_analysis') or {}
        pending_reactions = None
        if not (item.get('_native_reactions_prepared') or analysis.get('native_reactions_prepared')):
            pending_reactions = [item.get('_analysis_settings') or policy.get('analysis', data.get('donation_analysis_settings')),
                                 item.get('_analysis_emotes') or item.get('emotes'), analysis.get('changes')]
        memory = data.get('model_memory_settings') or {}
        # A library rename does not change its approved voice. In-place weight
        # replacement and switching a prepared OpenVINO variant do change it.
        voice = {k: v for k, v in (profile or {}).items() if k != 'name'}
        from .omnivoice_runtime import checkpoint_fingerprint
        try:
            weights = checkpoint_fingerprint(checkpoint, store=self.store) if checkpoint else None
        except (OSError, ValueError, KeyError, TypeError):
            weights = None
        uses_omnivoice = checkpoint_id != CHECKPOINT_ID
        variant = None
        if uses_omnivoice and memory.get('speech_backend') == 'openvino':
            from .openvino_assets import selected_render_stamp
            variant = selected_render_stamp(self.store)
        vulkan_device = memory.get('speech_vulkan_device') if uses_omnivoice and memory.get('speech_backend') == 'vulkan' else None
        runtime_settings = ([memory.get(k) for k in ('speech_backend', 'speech_cpu_mode', 'speech_cpu_threads')]
                            if uses_omnivoice else [memory.get('speech_cpu_threads'), _captured_fish_mood(self.store, item)])
        expression = policy.get('expression', data.get('speech_expression_settings')) or {}
        expression = {key: value for key, value in expression.items() if key not in ('mood', 'mood_intensity')}
        inputs = [voice, checkpoint, weights, variant, vulkan_device, refs, [item.get(k) for k in keys],
                  not uses_word_reveal(self.scene_policy().get('appearance') or item.get('appearance')),
                  analysis.get('delivery_context'), pending_reactions,
                  data.get('alignment_enabled'), data.get('alignment_backend'), self.settings.caption_timing, data.get('processing_settings'),
                  runtime_settings,
                   policy.get('language'), policy.get('speech'), expression,
                  {key: moderation[key] for key in ModerationSettings.model_fields if key in moderation}]
        return hashlib.sha256(json.dumps(inputs, sort_keys=True, ensure_ascii=False).encode()).digest()

    def _discard_reading(self, reading):
        if not isinstance(reading, PreparedReading) or not reading.result:
            return
        try:
            discard_unpublished(self.store, reading.result)
        except OSError:
            # A locked file can be collected later. Two storage failures must
            # not stop the queue from rendering or dispatching subsequent alerts.
            try:
                register_render(self.store, 'interrupted', reading.result)
            except (OSError, sqlite3.Error):
                from .observability import observe
                observe(self.store, category='stream', event='live_audio_cleanup_deferred', level='warning',
                        message='An unpublished Live recording could not be removed or indexed for cleanup.')

    async def _drop_ahead(self):
        task = self.ahead_task
        self.ahead_id = self.ahead_task = self.ahead_signature = None
        self.ahead_for_pause = False
        if task is not None:
            def dispose(done):
                if not done.cancelled() and done.exception() is None:
                    self._discard_reading(done.result())
            task.add_done_callback(dispose)
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    def _paused_generation_candidate(self):
        if self._paused_buffer_full():
            return None
        for item in self._queued_for_delivery():
            if not self._needs_speech(item):
                continue
            if item.get('reviewed_by') not in ('human', 'llm') and self.review_mode(item) != 'off':
                continue
            identifier = item['id']
            signature = self._reading_signature(item)
            if self.parked_reading and self.parked_reading[0] == identifier:
                _, parked_signature, parked = self.parked_reading
                if parked_signature == signature and self._ready_result(parked):
                    continue
                self.parked_reading = None
                self._discard_reading(parked)
            stored = self.prepared_readings.get(identifier)
            if stored:
                if stored[0] == signature and self._ready_result(stored[1]):
                    continue
                self._discard_reading(self.prepared_readings.pop(identifier)[1])
            if self.deferred_preparations.get(identifier) != signature:
                return item, signature
        return None

    def _start_ahead(self, item, signature, *, for_pause=False):
        self.ahead_id, self.ahead_signature = item['id'], signature
        self.ahead_for_pause = for_pause
        self.ahead_task = asyncio.create_task(self._render_reading(item, ahead=True))
        def prepared(_):
            self.ahead_wake.set()
            self.delivery_wake.set()
        self.ahead_task.add_done_callback(prepared)

    def _finish_paused_reading(self, item):
        task, signature = self.ahead_task, self.ahead_signature
        self.ahead_id = self.ahead_task = self.ahead_signature = None
        self.ahead_for_pause = False
        identifier = item['id']
        if task.cancelled():
            return
        if task.exception() is not None:
            self.deferred_preparations[identifier] = signature
            return
        reading = task.result()
        if signature == self._reading_signature(item) and self._ready_result(reading):
            self.prepared_readings[identifier] = (signature, reading)
            self.deferred_preparations.pop(identifier, None)
        else:
            self._discard_reading(reading)
            if signature is not None and not reading.waiting_training:
                self.deferred_preparations[identifier] = signature
        self.delivery_wake.set()

    async def _ahead_worker(self):
        while not self.closing:
            self.ahead_wake.clear()
            settings = self.settings
            enabled = settings.prepare_next and not settings.paused and not self.scene_policy()['paused']
            head = self._next_queued() if enabled else None
            # Revalidate all audio inputs on adoption. Other alerts and status
            # updates wake this worker frequently while the same head is queued.
            candidate = self.find(self.ahead_id) if self.ahead_id else None
            handing_off = candidate and candidate['status'] == 'delivering'
            if self.ahead_task and not handing_off:
                if self.ahead_for_pause and candidate and candidate['status'] == 'queued' and self.ahead_signature is not None:
                    if self.ahead_task.done():
                        self._finish_paused_reading(candidate)
                        continue
                elif self.ahead_for_pause or not head or head['id'] != self.ahead_id or self.ahead_signature is None:
                    await self._drop_ahead()
                    continue
            if not self.ahead_task and not settings.generation_paused and not self._training_active():
                if settings.paused and settings.generate_while_paused:
                    paused_head = self._paused_generation_candidate()
                    if paused_head:
                        self._start_ahead(*paused_head, for_pause=True)
                elif (head and not self.parked_reading and head['id'] not in self.prepared_readings
                      and self._needs_speech(head) and head.get('reviewed_by') in ('human', 'llm')
                      and any(i['status'] == 'delivering' and i.get('delivery_phase') in ('displaying', 'cooldown')
                              for i in self.store.data['live_alerts'])):
                    self._start_ahead(head, self._reading_signature(head))
            await self.ahead_wake.wait()

    async def _render_reading(self, item, *, ahead=False):
        from .observability import get_observer, operation

        observer = get_observer(self.store)
        label = 'Preparing the next live alert' if ahead else 'Preparing live alert speech'
        if not ahead and self._needs_speech(item):
            self.rendering_id = item['id']
        try:
            with operation(self.store, 'speech', label, new_id()) as identifier:
                observer.update(identifier, stage='Checking the approved text and voice')
                reading = await self._prepare_reading(item, ahead=ahead)
                if reading.waiting_training:
                    observer.finish(identifier, 'cancelled', message='The live alert will wait for voice training to finish.')
                elif reading.error:
                    message = 'Advance preparation stopped. The alert can render in its delivery slot.' if ahead else 'Approved alert speech could not be prepared.'
                    observer.finish(identifier, 'cancelled' if ahead else 'failed', message=message)
                elif reading.result:
                    observer.update(identifier, stage='Live alert audio ready')
                else:
                    observer.update(identifier, stage='Preparation ended without audio')
                return reading
        finally:
            if not ahead:
                self.rendering_id = None

    async def _prepare_reading(self, item, *, ahead):
        from .fish_assets import CHECKPOINT_ID
        from .processing_presets import alert_store
        from .speech_scheduler import live_speech_request
        from .speech_traits import allow_trait_text
        reading = PreparedReading()
        started = perf_counter()
        try:
            workspace = alert_store(self.store, item)
            scene_appearance = self.scene_policy().get('appearance')
            source = {**item, 'appearance': scene_appearance} if scene_appearance else item
            reading.plan, reading.mapped, request = await _prepare_speech(workspace, source)
            current = self.find(item['id'])
            if not current or current['status'] not in (('queued','delivering') if ahead else ('delivering',)):
                return reading
            if current.get('_processing_settings') is not item.get('_processing_settings'):
                workspace = alert_store(self.store, current)
            if not ahead and reading.plan['source'] == 'llm':
                if await self.persist(item['id'], expected={'delivering'}, _speech_plan=reading.plan) is None:
                    return reading
            if request is not None:
                rules = ModerationSettings.model_validate(workspace.data.get('live_settings') or {})
                render_started = perf_counter()
                def delivering():
                    return not ahead or (self.find(item['id']) or {}).get('status') == 'delivering'

                with live_speech_request(delivering), allow_trait_text(partial(permits_prepared_speech, rules)):
                    reading.result = await self.speak(request)
                reading.timing = {'preparation_seconds': round(render_started-started,4),
                                  'render_service_seconds': round(perf_counter()-render_started,4),
                                  'audio_seconds': reading.result.get('duration',0),
                                  'checkpoint_id': request.checkpoint_id,
                                  'render_group_count': len(reading.mapped['render_segments']),
                                  'word_alignment_requested': request.align_words}
                for field in ('backend_requested', 'backend_used', 'backend_fallback_reason', 'backend_variant',
                              'word_timing', 'fish_runtime', 'fish_mood'):
                    if reading.result.get(field) is not None:
                        reading.timing[field] = reading.result[field]
                if reading.result.get('backend_spans'):
                    reading.timing['native_passages'] = sum(span.get('passage_count', 1) for span in reading.result['backend_spans'])
                if request.checkpoint_id != CHECKPOINT_ID:
                    reading.timing['num_step'] = request.generation.num_step if request.generation else 32
                native = reading.result.get('render_timings') or {}
                if native.get('total_seconds') is not None:
                    reading.timing['render_timings'] = native
                    reading.timing['engine_admission_seconds'] = max(0, round(reading.timing['render_service_seconds'] - native['total_seconds'], 4))
        except SpeechTrainingBusy as failure:
            reading.waiting_training = True
            reading.error = failure.detail
        except Exception as failure:
            reading.error = _audio_error_message(failure)
            from .observability import observe
            observe(self.store, category='stream', event='live_audio_preparation_deferred' if ahead else 'live_audio_failed',
                    level='info' if ahead else 'warning',
                    message='Advance speech preparation stopped. The alert can render in its delivery slot.' if ahead
                            else 'Approved alert speech could not be prepared.',
                    details={'stage':'synthesis' if reading.plan is not None else 'preparation',
                             'error_type':type(failure).__name__})
        return reading

    async def _reading_for_delivery(self, item):
        prepared = self.prepared_readings.pop(item['id'], None)
        if prepared is not None:
            signature, reading = prepared
            if self._ready_result(reading) and signature == self._reading_signature(item):
                if reading.timing:
                    reading.timing['prepared_ahead'] = True
                return reading
            self._discard_reading(reading)
        if self.parked_reading is not None:
            identifier, signature, completed = self.parked_reading
            self.parked_reading = None
            if (identifier == item['id'] and self.settings.prepare_next and not completed.error
                    and signature == self._reading_signature(item)):
                if completed.timing:
                    completed.timing['prepared_ahead'] = True
                return completed
            self._discard_reading(completed)
        if self.ahead_task and self.ahead_id == item['id']:
            if (self.ahead_for_pause or self.settings.prepare_next) and self._reading_signature(item) == self.ahead_signature:
                task = self.ahead_task
                signature = self.ahead_signature
                self.ahead_id = self.ahead_task = self.ahead_signature = None
                self.ahead_for_pause = False
                self.rendering_id = item['id']
                try:
                    reading = await task
                finally:
                    self.rendering_id = None
                current = self.find(item['id'])
                if not current or current['status'] != 'delivering':
                    self._discard_reading(reading)
                    return PreparedReading()
                if not reading.error and self._reading_signature(current) == signature:
                    if reading.timing:
                        reading.timing['prepared_ahead'] = True
                    return reading
                # A temporary failure or changed voice during background work
                # still gets the ordinary, fresh render in its delivery slot.
                self._discard_reading(reading)
                item = current
            else:
                await self._drop_ahead()
        if self.settings.generation_paused and self._needs_speech(item):
            return PreparedReading(waiting_generation=True)
        return await self._render_reading(item)

    def _training_active(self):
        return any(job.get('kind') == 'training' and job.get('status') in ('queued', 'running')
                   for job in self.store.data.get('jobs', []))

    def _has_finished_reading(self, item):
        """Playback of a valid, already-owned WAV requires no model access."""
        if item['id'] in self.prepared_readings:
            signature, reading = self.prepared_readings[item['id']]
        elif self.settings.prepare_next and self.parked_reading is not None and self.parked_reading[0] == item['id']:
            _, signature, reading = self.parked_reading
        elif ((self.ahead_for_pause or self.settings.prepare_next) and self.ahead_id == item['id']
              and self.ahead_task is not None and self.ahead_task.done()
              and not self.ahead_task.cancelled() and self.ahead_task.exception() is None):
            signature, reading = self.ahead_signature, self.ahead_task.result()
        else:
            return False
        return self._ready_result(reading) and signature == self._reading_signature(item)

    async def _wait_for_display(self, alert_id, seconds):
        self.display_wake.clear()
        if (self.find(alert_id) or {}).get('status') != 'delivering':
            return False
        duration = asyncio.ensure_future(self.sleep(seconds))
        skip = asyncio.create_task(self.display_wake.wait())
        try:
            done, _ = await asyncio.wait((duration, skip), return_when=asyncio.FIRST_COMPLETED)
            if duration in done:
                duration.result()
        finally:
            duration.cancel()
            skip.cancel()
            await asyncio.gather(duration, skip, return_exceptions=True)
        return (self.find(alert_id) or {}).get('status') == 'delivering'

    async def _delivery_worker(self):
        from .avatar_interactions import QUEUE_KIND, public_interaction
        from .facecast_game import SCOREABLE_EFFECTS
        from .observability import observe

        while not self.closing:
            self.delivery_wake.clear()
            item = None if self.settings.paused or self.scene_policy()['paused'] else self._next_queued()
            if item is None:
                await self.delivery_wake.wait()
                continue
            if self.settings.generation_paused and self._needs_speech(item) and not self._has_finished_reading(item):
                if item.get('delivery_phase') == 'waiting_generation':
                    await self.delivery_wake.wait()
                else:
                    await self.persist(item['id'], expected={'queued'}, delivery_phase='waiting_generation')
                continue
            if (self._needs_speech(item) and self._training_active()
                    and not self._has_finished_reading(item)):
                if item.get('delivery_phase') != 'waiting_training':
                    await self.persist(item['id'], expected={'queued'}, delivery_phase='waiting_training')
                else:
                    try:
                        await asyncio.wait_for(self.delivery_wake.wait(), timeout=2)
                    except asyncio.TimeoutError:
                        pass
                continue
            item = await self.persist(item["id"], expected={"queued"}, status="delivering", delivery_phase="preparing",
                                      _preparation_started_at=timestamp())
            if item is None:
                continue
            unpublished = None
            try:
                from .speech_expression import public_plan
                interaction_only = item.get('kind') == QUEUE_KIND
                spoken = speech_wording(item)
                slot_started = perf_counter()
                reading = PreparedReading() if interaction_only else await self._reading_for_delivery(item)
                unpublished = reading
                if reading.waiting_generation:
                    await self.persist(item['id'], expected={'delivering'}, status='queued', delivery_phase='waiting_generation')
                    continue
                if reading.waiting_training:
                    await self.persist(item['id'], expected={'delivering'}, status='queued', delivery_phase='waiting_training')
                    continue
                result, error, plan, mapped = reading.result, reading.error, reading.plan, reading.mapped
                current_item = self.find(item['id'])
                audio_signature = self._reading_signature(current_item) if result and current_item else None
                self.ready_delivery_id = item['id'] if result else None
                audio_timing = reading.timing
                if audio_timing:
                    audio_timing['slot_preparation_seconds'] = round(perf_counter() - slot_started, 4)
                    queued_at = item.get('approved_at') or item.get('reviewed_at') or item.get('created_at')
                    if queued_at:
                        try:
                            wait = datetime.fromisoformat(item['_preparation_started_at']) - datetime.fromisoformat(queued_at)
                            audio_timing['queue_wait_seconds'] = round(max(0, wait.total_seconds()), 4)
                        except (ValueError, TypeError):
                            pass  # Older rows may not have comparable UTC clocks.
                # Retain prepared audio while a cutscene or manual pause is active.
                # No model lock is held and resuming never regenerates this clip.
                while not self.closing:
                    self.delivery_wake.clear()
                    if (self.find(item['id']) or {}).get('status') != 'delivering':
                        item = None
                        break
                    if not self.settings.paused and not self.scene_policy()['paused']:
                        break
                    if item.get('delivery_phase') != 'waiting_scene':
                        item = await self.persist(item['id'], expected={'delivering'}, delivery_phase='waiting_scene')
                        if item is None:
                            break
                    self.delivery_wake.clear()
                    if not self.settings.paused and not self.scene_policy()['paused']:
                        break
                    await self.delivery_wake.wait()
                if self.closing:
                    return
                if item is None:
                    continue
                if result and audio_signature != self._reading_signature(self.find(item['id']) or item):
                    await self.persist(item['id'], expected={'delivering'}, status='queued', delivery_phase='preparing')
                    continue
                policy = self.scene_policy()
                if policy.get('appearance') and not interaction_only:
                    item = {**item, 'appearance': policy['appearance'], 'appearance_id': policy.get('appearance_id')}
                    if '_explicit_intro' in item:
                        intro, background = resolve_soundtrack(self.store.data, item['appearance'], item.get('kind', 'donation'),
                                                              item.get('_routed_intro'), item['_explicit_intro'])
                        item.update(alert_sound=intro, background_sound=background)
                current = datetime.now(timezone.utc)
                audio_duration = float(result.get("duration", 0)) if result else 0
                sound = item.get('alert_sound') or {}
                sound_id = sound.get('id')
                sound_ready = (isinstance(sound_id, str) and sound.get('volume', 1.0) > 0
                               and any(value.get('id') == sound_id for value in self.store.data.get('alert_sounds', []))
                               and (self.store.root / 'alert_sounds' / f'{safe_id(sound_id)}.wav').is_file())
                sound_duration = min(10.0, max(0.0, float(sound.get('duration', 0)))) if sound_ready else 0.0
                background = item.get('background_sound')
                if background and not (self.store.root / BACKGROUND_LIBRARY / f"{safe_id(background['id'])}.wav").is_file():
                    background = None
                appearance = item.get("appearance") or {}
                exit_seconds = 0 if appearance.get("exit_animation") == "none" else appearance.get("exit_ms", 400) / 1000
                display = max(item["display_seconds"], sound_duration + audio_duration) + exit_seconds
                timing = {"delivered_at": current.isoformat(), "expires_at": (current + timedelta(seconds=display)).isoformat(),
                          "next_at": (current + timedelta(seconds=display + item["cooldown_seconds"])).isoformat()}
                prepared = {'_speech_plan': plan} if plan is not None else {}
                interaction = public_interaction(self.store, item)
                if interaction_only and interaction is None:
                    await self.persist(item['id'], expected={'delivering'}, status='rejected',
                                       review_reason='This Facecast interaction is no longer enabled or eligible for playback.')
                    continue
                if interaction:
                    # Record dispatch before sending. An interrupted delivery
                    # can be approved again without repeating its interaction.
                    prepared['_avatar_interaction_sent'] = True
                if plan is not None:
                    prepared_spoken = ''.join(segment['text'] for segment in plan['segments'])
                    if prepared_spoken != spoken:
                        spoken = prepared['spoken_text'] = prepared_spoken
                paired_source = source_config(self.store)
                if result and paired_source:
                    prepared['_playback_source'] = paired_source['version']
                elif '_playback_source' in item:
                    prepared['_playback_source'] = None
                if audio_timing:
                    prepared['_audio_timing'] = audio_timing
                if error or '_audio_error' in item:
                    prepared['_audio_error'] = error
                item = await self.persist(item["id"], expected={"delivering"}, delivery_phase="displaying", appearance=item.get('appearance'), appearance_id=item.get('appearance_id'), alert_sound=sound if sound_ready else None, background_sound=background, audio_status="ready" if result else "failed" if error else "visual_only", **prepared, **timing)
                if item is None:
                    continue
                self.ready_delivery_id = None
                public = {key: value for key, value in item.items() if not key.startswith("_") and key not in ("review_reason", "reviewed_at", "approved_at", "updated_at")}
                fields = {**timing, "display_seconds": item["display_seconds"], "cooldown_seconds": item["cooldown_seconds"]}
                if result:
                    audio = {key: result[key] for key in ("audio_url", "duration", "sample_rate", "words", "word_timing", "segments") if key in result}
                    if item.get('_playback_source'):
                        audio['playback_confirmation'] = True
                    if spoken != item['text']:
                        audio.update(words=[], segments=[], word_timing="approximate", word_timing_warning="Reading rules use different spoken text; display reveal timing is approximate.")
                    elif (result.get('speech_traits') or {}).get('rewritten'):
                        audio.update(words=[], segments=[], word_timing="approximate", word_timing_warning="Voice pronunciation or repetitions changed spoken wording. Display reveal timing is approximate.")
                    outcome = {"type": "donation_audio", "id": item["id"], **audio, "delivery_plan": public_plan(mapped), **fields}
                elif sound_ready or background:
                    outcome = {"type": "donation_audio", "id": item["id"], "audio_url": None, "duration": 0, **fields}
                else:
                    outcome = {"type": "donation_error", "id": item["id"], "message": PUBLIC_AUDIO_ERROR if error else ("Visual alert delivered. Donation reading rules omitted speech." if not spoken else "Visual alert delivered. Select a saved voice profile to enable speech."), **fields}
                if not interaction_only:
                    await self.events.publish_delivery(public, outcome)
                if interaction:
                    if self.facecast_game is not None and interaction['effect'] in SCOREABLE_EFFECTS:
                        try:
                            score = await asyncio.to_thread(self.facecast_game.register, interaction, item)
                            if score is not None:
                                interaction['score'] = score
                        except (OSError, sqlite3.Error):
                            observe(self.store, category='stream', event='facecast_game_unavailable', level='warning',
                                    message='The Facecast effect can play, but its score could not be saved.')
                    await self.events.publish({'type': 'avatar_interaction', 'interaction': interaction})
                if result:
                    unpublished = None
                    try:
                        await asyncio.to_thread(register_render, self.store, item['id'], result, item.get('user', ''))
                    except (OSError, sqlite3.Error):
                        observe(self.store, category='stream', event='live_audio_library_unavailable', level='warning',
                                message='The alert can play, but its recording could not be added to the audio library.')
                if not await self._wait_for_display(item['id'], display):
                    continue
                if item["cooldown_seconds"]:
                    await self.persist(item["id"], expected={"delivering"}, delivery_phase="cooldown")
                    await self.sleep(item["cooldown_seconds"])
                completed = await self.persist(item["id"], expected={"delivering"}, status="delivered", delivery_phase="finished")
                if completed is not None and self.on_delivered and not interaction_only:
                    try:
                        self.on_delivered(completed)
                    except Exception:
                        observe(self.store, category='stream', level='warning', event='alert_followup_failed',
                                message='The alert delivered. A connected Stream tools action could not start.')
            except asyncio.CancelledError:
                try:
                    self.transition(item["id"], expected={"delivering"}, status="held", review_reason="Delivery was interrupted. Review before sending this alert again.", reviewed_by=None)
                except OSError:
                    pass
                raise
            except Exception:
                await self.persist(item["id"], expected={"delivering"}, status="failed", review_reason="This approved alert could not be delivered. Check Live and workspace storage.")
            finally:
                self.ready_delivery_id = None
                self._discard_reading(unpublished)


def manager(request):
    return request.app.state.live_queue


def storage_unavailable(queue, error):
    queue.last_error = "Workspace storage is unavailable. Alerts are kept in their previous state; restore storage and try again."
    raise HTTPException(503, queue.last_error) from error


@router.get("")
async def queue_state(request: Request, view: Literal["full", "operator", "summary"] = "full"):
    return manager(request).snapshot(view)


@router.get("/settings")
async def queue_settings(request: Request):
    return manager(request).settings


@router.put("/settings")
async def update_settings(payload: QueueSettings, request: Request):
    queue = manager(request)
    with queue.store.lock:
        previous = queue.store.data["live_queue_settings"]
        retained = {key: previous[key] for key in ('paused', 'prepare_next', 'audio_retention_days', 'review_model_id', 'caption_timing',
                    'generation_paused', 'generate_while_paused')
                    if key in previous and key not in payload.model_fields_set}
        if payload.review_model_id and payload.review_model_id != previous.get('review_model_id'):
            from .chat import _entry, _audio_adviser
            if _audio_adviser(_entry(payload.review_model_id, queue.store)):
                raise HTTPException(422, "The speech settings adviser is reserved for Audio review. Choose a general language model.")
        if retained:
            payload = payload.model_copy(update=retained)
        try:
            queue.store.data["live_queue_settings"] = payload.model_dump()
            queue.store.save()
        except OSError as error:
            queue.store.data["live_queue_settings"] = previous
            storage_unavailable(queue, error)
    try:
        if bool(previous.get('paused')) != payload.paused:
            await queue.events.publish({'type': 'queue_status', 'paused': payload.paused})
    finally:
        if previous.get('audio_retention_days', 0) != payload.audio_retention_days:
            queue.retention_wake.set()
        if previous.get('caption_timing', 'precise') != payload.caption_timing and queue.ahead_task is not None:
            queue.ahead_signature = None
        if ((previous.get('generation_paused') and not payload.generation_paused)
                or (payload.generate_while_paused and not previous.get('generate_while_paused'))):
            queue.deferred_preparations.clear()
        queue.wake()
    return payload


@router.post("/pause")
async def pause(request: Request, view: Literal["full", "operator"] = "full"):
    queue = manager(request)
    await update_settings(queue.settings.model_copy(update={"paused": True}), request)
    return queue.snapshot(view)


@router.post("/resume")
async def resume(request: Request, view: Literal["full", "operator"] = "full"):
    queue = manager(request)
    await update_settings(queue.settings.model_copy(update={"paused": False}), request)
    return queue.snapshot(view)


@router.put("/generation")
async def generation_settings(payload: GenerationSettings, request: Request, view: Literal["full", "operator"] = "full"):
    queue = manager(request)
    changes = payload.model_dump(exclude_none=True)
    if any(getattr(queue.settings, key) != value for key, value in changes.items()):
        await update_settings(queue.settings.model_copy(update=changes), request)
    return queue.snapshot(view)


@router.post("/clear")
async def clear(request: Request, view: Literal["full", "operator"] = "full"):
    queue = manager(request)
    try:
        queue.clear_pending()
    except OSError as error:
        storage_unavailable(queue, error)
    return queue.snapshot(view)


def action_result(store, item, view):
    return operator_item(item, operator_receipts(store, [item])) if view == 'operator' else item


def preparing_for_playback(item):
    return item["status"] == "delivering" and item.get("delivery_phase") in ("preparing", "waiting_scene")


async def ground_control(request: Request, action: Literal['mute', 'skip', 'replay'], *,
                         muted: bool | None = None, alert_id: str | None = None):
    """Operate Yap!'s own alert output from its operator controls."""
    queue = manager(request)
    if action == 'mute':
        if muted is None:
            raise HTTPException(422, 'Choose whether to mute the alerts.')
        try:
            changed = queue.set_muted(muted)
        except OSError as error:
            storage_unavailable(queue, error)
        if changed:
            await queue.events.publish({'type': 'queue_status', 'paused': queue.settings.paused, 'muted': muted})
        return {'message': 'Alerts muted.' if muted else 'Alerts unmuted.', 'muted': muted}

    if action == 'skip':
        item = next((value for value in queue.store.data['live_alerts']
                     if value['status'] == 'delivering' and value.get('delivery_phase') == 'displaying'), None)
        if not item or (alert_id and item['id'] != alert_id):
            raise HTTPException(409, 'That alert is no longer on screen.')
        if item.get('kind') == 'avatar_interaction':
            raise HTTPException(409, 'This Facecast effect has already started and cannot be skipped.')
        try:
            skipped = queue.transition(item['id'], expected={'delivering'}, status='rejected',
                                       delivery_phase='skipped', review_reason='Skipped during playback by you.')
        except OSError as error:
            storage_unavailable(queue, error)
        try:
            await queue.events.publish({'type': 'alert_skipped', 'id': item['id'], 'delivered_at': item.get('delivered_at')})
        finally:
            queue.display_wake.set()
        return {'message': 'Alert skipped.', 'alert': action_result(queue.store, skipped, 'operator')}

    if action != 'replay' or not alert_id:
        raise HTTPException(422, 'Choose a finished alert to replay.')
    item = queue.find(alert_id)
    if not item:
        raise HTTPException(404, 'Live alert not found in retained queue history.')
    if item['status'] != 'delivered' and item.get('delivery_phase') != 'skipped':
        raise HTTPException(409, 'Only finished or skipped alerts can be replayed.')
    if item.get('kind') == 'avatar_interaction':
        raise HTTPException(409, 'Channel-point interactions play once per redemption. Use the Facecast test to preview one again.')
    profile_id = item.get('profile_id')
    if profile_id and not queue.store.find('profiles', profile_id):
        profile_id = None
    payload = DonationRequest(kind=item.get('kind', 'donation'), user=item['user'], text=item['text'],
                              currency=item.get('currency', 'USD'), amount=item.get('amount', 0), tier=item.get('tier'),
                              profile_id=profile_id, is_test=True)
    try:
        replay = await request.app.state.publish_donation(payload, launchpad_replay=True)
    except OSError as error:
        storage_unavailable(queue, error)
    if replay['status'] == 'rejected':
        raise HTTPException(409, replay['review_reason'])
    return {'message': 'Replay sent to the alert queue.', 'alert': action_result(queue.store, replay, 'operator')}


@router.put('/mute')
async def mute_alert_audio(payload: AlertMute, request: Request, view: Literal['full', 'operator'] = 'full'):
    await ground_control(request, 'mute', muted=payload.muted)
    return manager(request).snapshot(view)


@router.post('/{identifier}/skip')
async def skip_live_alert(identifier: str, request: Request, view: Literal['full', 'operator'] = 'full'):
    await ground_control(request, 'skip', alert_id=identifier)
    return manager(request).snapshot(view)


@router.post('/{identifier}/replay')
async def replay_live_alert(identifier: str, request: Request, view: Literal['full', 'operator'] = 'full'):
    await ground_control(request, 'replay', alert_id=identifier)
    return manager(request).snapshot(view)


@router.post("/{identifier}/approve")
async def approve(identifier: str, request: Request, view: Literal["full", "operator"] = "full"):
    queue = manager(request)
    with queue.store.lock:
        item = queue.find(identifier)
        if item is None:
            raise HTTPException(404, "Live alert not found in retained queue history.")
        if item["status"] in ("queued", "delivering", "delivered"):
            return action_result(queue.store, item, view)
        if item["status"] not in ("held", "reviewing"):
            raise HTTPException(409, "This alert is already rejected or failed. It cannot be approved again.")
        if item.get("_analysis_pending"):
            raise HTTPException(409, "Donation text is still being prepared. Wait for its before-and-after result before approving it.")
        try:
            updated = queue.transition(identifier, status="queued", delivery_phase=None, reviewed_by="human", approved_at=timestamp())
            return action_result(queue.store, updated, view)
        except OSError as error:
            storage_unavailable(queue, error)


@router.post("/{identifier}/hold")
async def hold(identifier: str, request: Request, view: Literal["full", "operator"] = "full"):
    queue = manager(request)
    with queue.store.lock:
        item = queue.find(identifier)
        if item is None:
            raise HTTPException(404, "Live alert not found in retained queue history.")
        if item["status"] == "held":
            return action_result(queue.store, item, view)
        if item["status"] not in ("queued", "reviewing") and not preparing_for_playback(item):
            raise HTTPException(409, "Only pending alerts can be held for review.")
        try:
            held = queue.transition(identifier, status="held", delivery_phase=None, approved_at=None,
                                    reviewed_by=None, review_reason="Held for review by you.",
                                    _operator_review_hold=bool(item.get("_analysis_pending")))
            return action_result(queue.store, held, view)
        except OSError as error:
            storage_unavailable(queue, error)


@router.post("/{identifier}/reject")
async def reject(identifier: str, request: Request, payload: ReviewAction | None = None, view: Literal["full", "operator"] = "full"):
    queue = manager(request)
    with queue.store.lock:
        item = queue.find(identifier)
        if item is None:
            raise HTTPException(404, "Live alert not found in retained queue history.")
        if item["status"] == "rejected":
            return action_result(queue.store, item, view)
        if item["status"] == "delivered" or (item["status"] == "delivering" and not preparing_for_playback(item)):
            raise HTTPException(409, "This alert has already started delivery. Pause the queue to stop upcoming alerts.")
        try:
            updated = queue.transition(identifier, status="rejected", review_reason=(payload or ReviewAction()).reason, reviewed_by="human")
            return action_result(queue.store, updated, view)
        except OSError as error:
            storage_unavailable(queue, error)

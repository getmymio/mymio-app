"""Loopback API shared by Mymio Studio and Mymio Live."""
import asyncio
from copy import deepcopy
import errno
import importlib.util
import json
import logging
import os
import subprocess
import sys
import tempfile
import threading
import time
import wave
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Annotated, Literal

import anyio
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .catalog import CATALOG, catalog_index, checkpoint_known, download_checkpoint, download_manifest, get_catalog, valid_manifest
from .catalog_verification import router as catalog_verification_router
from .model_links import router as model_links_router
from .donation_analysis import router as donation_analysis_router
from .seven_tv import router as seven_tv_router
from .discovery import refresh_catalog
from .engine import EngineUnavailable, SpeechEngine, engine_available, runtime_capabilities
from .runtime_io import configure_unicode_output
from .integrations import IntegrationManager, router as integrations_router
from .donation_webhook_service import DonationWebhookService, router as donation_webhooks_router
from .stream_intelligence import router as stream_intelligence_router
from .obs import router as obs_router
from .launchpad_obs import LaunchpadOBSConnection
from .playback_receipts import router as playback_router
from .training_data import router as training_data_router
from .training_evaluation import router as training_evaluation_router
from .alignment import router as alignment_router
from .streaming import send_native_stream
from .speech_scheduler import (FISH_PRIVATE_TIMEOUT, SpeechScheduler, SpeechTrainingBusy, private_fish_turn,
                               require_training_idle, speech_admission, while_connected)
from .moderation import filtered_text
from .streamer import WidgetFeed, commit_donation, public_donation, router as streamer_router, widget_key
from .processing import router as processing_router
from .model_memory import router as model_memory_router
from .speech_optimizations import router as speech_optimizations_router
from .live_queue import LiveQueue, OFF_REVIEW_REASON, router as live_queue_router
from . import lyv_bridge
from .live_audio import discard_unpublished, router as live_audio_router
from .alert_sounds import router as alert_sounds_router, background_router
from .overlay_soundtrack import INTRO_LIBRARY, check_soundtrack, find_sound, resolve_soundtrack
from .chat import router as chat_router
from .channel_knowledge import router as channel_knowledge_router
from .persona_assistance import router as persona_assistance_router
from .chat_imports import router as chat_imports_router
from .chat_actions import router as chat_actions_router
from .chat_triggers import ChatTriggers, prepare_trigger, router as chat_triggers_router
from .speech_expression import router as speech_expression_router
from .expressive_speech import router as expressive_speech_router
from .reference_details import router as reference_details_router
from .response_compression import CatalogCompressionMiddleware
from .extensions import Extensions, router as extensions_router
from .akustia_extension import AkustiaExtension, router as akustia_router
from .revoice_batch import RevoiceBatches, router as revoice_batch_router
from .revoice_extension import Revoice, router as revoice_router
from .revoice_timeline import router as revoice_timeline_router
from .revoice_timeline_audio_tools import router as revoice_timeline_audio_tools_router
from .revoice_timeline_exchange import router as revoice_timeline_exchange_router
from .revoice_timeline_workflow import router as revoice_timeline_workflow_router
from .desktop_address import LOCAL_HOST, LOCAL_ORIGIN, TLS_ORIGIN, desktop_https
from .launchpad_discovery import HOSTNAME as MYMIO_LOCAL_HOST
from .sandbox import router as sandbox_router
from .cue_cards import CueCards
from .processing_presets import capture_alert, live_options, router as processing_presets_router
from .voice_import import VoiceImportManager, router as voice_import_router
from .voice_import_source import ffmpeg_tool
from .voice_package_api import VoicePackageManager, router as voice_package_router
from .audio_review import AudioReviewManager, router as audio_review_router
from .request_receipts import RequestReceipt, fingerprint, owned_thread, upload_digest
from .schemas import DonationRequest, Emotion, FishInstallRequest, GenerationOptions, LiveAppearance, LiveSettings, ModerationPreview, SpeechTraits, SpeechType, SynthesisRequest, TimelineRequest, TrainingRequest, VoiceGenerationSettingsPatch, VoiceProfile
from .storage import Store, new_id, safe_id
from .observability import Observer, current_operation_id, get_observer, observe, observer_scope, operation, router as observability_router
from .observability_integration import ProjectLogHandler, WorkspaceActivity, router as diagnostics_router

APP_VERSION = "0.2.2"
MAX_UPLOAD = 25 * 1024 * 1024
DEFAULT_ORIGINS = {
    "http://localhost:3000", "http://127.0.0.1:3000",
    "http://localhost:3001", "http://127.0.0.1:3001",
    "http://localhost:3002", "http://127.0.0.1:3002",
    "http://localhost:8765", "http://127.0.0.1:8765",
    "http://mymio.localhost", "tauri://localhost", LOCAL_ORIGIN,
}


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


async def terminate_training(process: asyncio.subprocess.Process) -> None:
    """Reap the owned training child before another job can use the engine."""
    if process.returncode is not None:
        return
    try:
        process.terminate()
    except ProcessLookupError:
        pass
    try:
        await asyncio.wait_for(process.wait(), timeout=8)
    except asyncio.TimeoutError:
        try:
            process.kill()
        except ProcessLookupError:
            pass
        await process.wait()


def public_reference(item: dict) -> dict:
    from .reference_details import public_reference as details
    return details(item)


def inspect_pcm_reference(path: Path) -> float:
    with wave.open(str(path), "rb") as source:
        duration = source.getnframes() / source.getframerate()
        if source.getsampwidth() not in (1, 2, 3, 4) or source.getnchannels() not in (1, 2):
            raise ValueError("Use a mono or stereo PCM WAV file.")
        if not 0.3 <= duration <= 30:
            raise ValueError("Reference audio must be between 0.3 and 30 seconds. For OmniVoice, use a clear, complete 3–10 second recording with an exact transcript.")
        width = source.getsampwidth()
        expected_bytes = source.getnframes() * source.getnchannels() * width
        # Validate header-declared data against actual bytes before asking the
        # WAV reader to allocate its buffer; malformed RIFF sizes can be huge.
        if expected_bytes > path.stat().st_size:
            raise ValueError("This WAV file is truncated. Export or record it again.")
        actual_bytes, has_sound = 0, False
        while packet := source.readframes(32768):
            actual_bytes += len(packet)
            if not has_sound:
                # PCM8 is unsigned with silence at128; wider integer PCM is
                # signed with silence at0. Reject only exact digital silence,
                # without a loudness threshold that could discard whispers.
                has_sound = any(value != 128 for value in packet) if width == 1 else any(packet)
        if actual_bytes != expected_bytes:
            raise ValueError("This WAV file is truncated. Export or record it again.")
        if not has_sound:
            raise ValueError("This recording is silent. Check your microphone or input level and record speech again, or upload a WAV containing recorded sound.")
        return duration


class Events:
    def __init__(self, store=None):
        self.queues: set[asyncio.Queue] = set()
        self.atomic_queues: set[asyncio.Queue] = set()
        self.current_delivery = None
        self.store = store
        self.widgets = WidgetFeed(store)

    def active_delivery(self):
        from datetime import datetime, timezone
        item = self.current_delivery
        if item:
            donation = item['donation']
            if datetime.fromisoformat(donation['expires_at']) > datetime.now(timezone.utc):
                if self.store is None:
                    return item
                current = self.store.find('live_alerts', donation['id'])
                if current and current.get('delivered_at') == donation['delivered_at'] and current.get('delivery_phase') == 'displaying' and current.get('status') == 'delivering':
                    return item
        self.current_delivery = None
        return None

    @staticmethod
    def offer(queue, event):
        if queue.full():
            queue.get_nowait()
        queue.put_nowait(event)

    async def publish_delivery(self, donation, outcome):
        frame = {'type': 'live_delivery', 'donation': donation, 'outcome': outcome}
        self.current_delivery = frame
        self.widgets.refresh('recent')
        for queue in self.atomic_queues:
            self.offer(queue, frame)
        # Existing dashboards, custom widgets and older Browser Sources still
        # receive their original event shapes and ordering.
        await self.publish({'type': 'donation', 'donation': donation})
        if self.store is not None:
            status = donation.get('audio_status')
            if status == 'failed':
                observe(self.store, category='stream', event='donation_error', level='warning',
                        message='An alert could not produce speech.')
            elif status == 'ready':
                observe(self.store, category='stream', event='donation_audio',
                        message='Alert audio is ready for playback.')
            elif status == 'visual_only':
                observe(self.store, category='stream', event='donation_without_speech',
                        message='An alert reached the overlay without spoken audio.')
        await self.publish(outcome)

    async def publish(self, event: dict) -> None:
        labels = {'donation': 'An approved alert reached the overlay.',
                  'goals': 'Stream goals changed.'}
        kind = event.get('type')
        if kind == 'goals':
            self.widgets.refresh('goal')
        if self.store is not None and kind in labels:
            observe(self.store, category='stream', event=kind, message=labels[kind])
        # Slow consumers cannot block or grow the server's memory indefinitely.
        version_two_only = kind in ('avatar_interaction_settings', 'avatar_interaction_preview', 'facecast_output_changed',
                                    'facecast_game_changed', 'facecast_effect_style_changed', 'facecast_effect_assets_changed')
        subscribers = self.atomic_queues if version_two_only else self.queues
        for queue in list(subscribers):
            if queue not in self.atomic_queues or kind not in ('donation', 'donation_audio', 'donation_error'):
                self.offer(queue, event)


def create_app(data_dir: Path | None = None) -> FastAPI:
    origins = DEFAULT_ORIGINS | {value for value in os.getenv("MYMIO_ORIGINS", "").split(",") if value}

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        configure_unicode_output()
        application.state.store = Store(data_dir)
        observer = await asyncio.to_thread(Observer, application.state.store, background_history=True)
        application.state.store._observability = observer
        application.state.observability = observer
        handler = ProjectLogHandler(observer)
        project_logger = logging.getLogger('mymio_heart')
        project_logger.addHandler(handler)
        with observer_scope(observer):
            try:
                await initialize(application)
                async with desktop_https(application):
                    observer.emit(category='system', event='app_started', message='Mymio Heart is ready.')
                    yield
            finally:
                try:
                    await shutdown(application)
                    observer.emit(category='system', event='app_stopped', message='Mymio Heart stopped.')
                finally:
                    project_logger.removeHandler(handler)
                    handler.close()
                    await asyncio.to_thread(observer.close)

    async def initialize(application):
        application.state.extensions = Extensions(application.state.store.root / 'extensions')
        await asyncio.to_thread(application.state.extensions.load)
        if application.state.store.data.get('seven_tv_cache'):
            from .seven_tv import warm_reading_index
            await asyncio.to_thread(warm_reading_index, application.state.store)
        application.state.engine = SpeechEngine(application.state.store)
        application.state.events = Events(application.state.store)
        application.state.tasks = set()
        application.state.processes = set()
        application.state.synthesis_slots = asyncio.Semaphore(4)
        application.state.engine_access = asyncio.Lock()
        application.state.speech_scheduler = SpeechScheduler(application.state.engine_access)
        application.state.processing_change = False
        application.state.render_speech = speech
        application.state.submit_timeline = timeline
        application.state.stream_connections = 0
        application.state.pending_donations = 0
        application.state.training_controls = {}
        application.state.fish_install_controls = {}
        application.state.voice_import = VoiceImportManager(application.state.store, application)
        application.state.voice_packages = VoicePackageManager(application.state.store, application)
        application.state.audio_review = AudioReviewManager(application.state.store, application)
        application.state.live_queue = LiveQueue(application.state.store, application.state.events, speech)
        application.state.facecast_game = FacecastGame(application.state.store.root / 'facecast' / 'game.sqlite3')
        application.state.live_queue.facecast_game = application.state.facecast_game
        application.state.obs = LaunchpadOBSConnection(application.state.store, application.state.events, application.state.live_queue.wake)
        from .obs_audio_mixer import OBSAudioMixer
        from .live_captions import LiveCaptions
        from .producer_draw import ProducerDraw
        from .production_replay import ReplayDesk
        from .production_source_record import SourceRecords
        from .viewer_highlights import ViewerHighlights
        application.state.obs_audio_mixer = OBSAudioMixer(application.state)
        application.state.obs.audio_mixer = application.state.obs_audio_mixer
        application.state.production_replay = ReplayDesk(application.state)
        application.state.obs.production_replay = application.state.production_replay
        from .studio_obs import StudioOBSRecordings
        application.state.obs.studio_recordings = StudioOBSRecordings(application.state)
        application.state.source_records = SourceRecords(application.state)
        application.state.viewer_highlights = ViewerHighlights(application.state)
        from .guest_room import GuestRoom
        from .camera_studio import CameraRelay
        from .phone_camera import PhoneCamera
        from .episode_capture import EpisodeCapture
        from .episode_producer import EpisodeProducer
        from .studio_episode_review import EpisodeReview
        application.state.guest_room = GuestRoom(application.state)
        application.state.camera_relay = CameraRelay()
        application.state.phone_camera = PhoneCamera(application.state)
        application.state.episode_capture = EpisodeCapture(application.state)
        application.state.episode_producer = EpisodeProducer(application.state)
        application.state.studio_episode_review = EpisodeReview(application.state)
        application.state.live_captions = LiveCaptions(application.state, production_shortcuts=False)
        application.state.producer_draw = ProducerDraw(application.state)
        # Saved Cue Cards scripts remain available to video guest integrations.
        # Yap! does not run the production board, broadcaster, or interaction queues.
        application.state.cue_cards = CueCards(application)
        application.state.live_queue.scene_policy = application.state.obs.policy
        application.state.live_queue.start()
        application.state.chat_triggers = ChatTriggers(application)
        application.state.chat_triggers.start()
        async def recover_provider_tip(payload, provider, identifier, **context):
            return await publish_donation(payload, provider, identifier, review_result={
                "decision": "hold",
                "reason": "Mymio could not finish this provider alert. Review it before it appears on stream.",
            }, **context)

        application.state.integrations = IntegrationManager(application.state.store, publish_donation, recover=recover_provider_tip)
        # Only completed deliveries and committed provider events can update the OBS activity list.
        def refresh_activity(_donation=None):
            application.state.events.widgets.refresh('activity')

        application.state.integrations.launchpad_feed.activity_changed = refresh_activity
        application.state.live_queue.on_delivered = refresh_activity
        application.state.donation_webhooks = DonationWebhookService(application.state.integrations)
        application.state.activity = WorkspaceActivity(application.state.store, get_observer(application.state.store), application.state.integrations)
        application.state.store._activity = application.state.activity
        application.state.activity.start()
        from .launchpad import LaunchpadService
        from .launchpad_network import LaunchpadTransport
        from .chatbot_live import LiveChatbot
        application.state.launchpad = LaunchpadService(application)
        application.state.launchpad_connection = LaunchpadTransport(application, application.state.launchpad)
        application.state.chatbot_live = LiveChatbot(application, production_tools=False)
        application.state.akustia = AkustiaExtension(application)
        application.state.revoice = Revoice(application)
        application.state.revoice_batches = RevoiceBatches(application.state.revoice)
        application.state.integrations.chat_handler = application.state.chatbot_live.receive_astro
        await application.state.chatbot_live.start()
        application.state.integrations.start()
        await application.state.revoice_batches.recover()
        await application.state.revoice.recover()
        await application.state.episode_capture.resume_receiver()
        await application.state.studio_episode_review.resume_receiver()
        from .studio_clip_outbox import Outbox
        from .studio_clip_watch import ClipWatch
        application.state.clip_outbox = Outbox(application.state.store)
        application.state.clip_watch = ClipWatch(application.state)
        application.state.clip_outbox.start()
        application.state.clip_watch.start()

    async def shutdown(application):
        # Initialization can fail after one worker starts but before the next
        # manager exists. Close each resource that was actually constructed.
        async def release(name, function, *args, threaded=False):
            try:
                if threaded:
                    await asyncio.to_thread(function, *args)
                else:
                    await function(*args)
            except Exception as error:
                observe(application.state.store, level='error', category='system', event='component_close_failed',
                        message='A background component could not close normally.',
                        details={'module': name, 'error_type': type(error).__name__})

        for name in ('clip_watch', 'clip_outbox', 'revoice_batches', 'revoice', 'extensions', 'akustia', 'launchpad_connection', 'launchpad',
                     'cue_cards', 'chatbot_live', 'donation_webhooks', 'integrations', 'chat_triggers', 'episode_capture',
                     'phone_camera', 'camera_relay', 'guest_room', 'production_replay', 'obs_audio_mixer', 'obs',
                     'live_queue', 'voice_import', 'voice_packages', 'audio_review'):
            component = getattr(application.state, name, None)
            if component is not None:
                await release(name, component.close)
        from .voice_import_runtime import close_installs
        await release('voice_import_runtime', close_installs, application)
        from .openvino_trial import close_trials
        await release('openvino_trials', close_trials, application)
        tasks = list(getattr(application.state, 'tasks', set()))
        for task in tasks:
            if not task.cancelling():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        from .chat_runtime import close_runtime
        await release('chat_runtime', close_runtime, application.state.store, threaded=True)
        for process in list(getattr(application.state, 'processes', set())):
            await release('training_process', terminate_training, process)
        if hasattr(application.state, 'engine'):
            await release('speech_engine', application.state.engine.close, threaded=True)
        from .speech_normalization import close_normalization_worker
        await release('speech_normalization', close_normalization_worker, threaded=True)
        if hasattr(application.state, 'activity'):
            await release('activity_monitor', application.state.activity.close)

    application = FastAPI(title="Yap! by Mymio", version=APP_VERSION, lifespan=lifespan)
    # WebSocket routes do not pass through the HTTP Origin middleware.
    application.state.allowed_origins = frozenset(origins)
    application.add_middleware(CatalogCompressionMiddleware)
    application.add_middleware(CORSMiddleware, allow_origins=sorted(origins | {TLS_ORIGIN}), allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"], allow_headers=["Content-Type", "X-Mymio-Webhook-Key", "Authorization", "X-Mymio-Launchpad", "X-Mymio-Request-Id", "X-Mymio-Greenroom", "X-Mymio-Cue-Cards", "X-Mymio-Chat-Lens", "X-Mymio-Revoice", "X-Mymio-Guest-Room", "X-Mymio-Broadcast-Outputs", "X-Mymio-Broadcast-Schedule", "X-Mymio-Obs-Production", "X-Mymio-Production-Tools", "X-Mymio-Audio-Mixer", "X-Mymio-Phone-Camera", "X-Mymio-YouTube"])
    application.add_middleware(TrustedHostMiddleware, allowed_hosts=[
        "localhost", "127.0.0.1", "[::1]", "testserver", LOCAL_HOST, MYMIO_LOCAL_HOST,
    ])

    @application.middleware("http")
    async def local_browser_only(request: Request, call_next):
        # Block browser requests, including preflight, before the general Yap! CORS policy.
        if request.scope['path'].startswith(lyv_bridge.PREFIX + '/') and not lyv_bridge.desktop_bridge(request):
            return JSONResponse({"detail": "Use the local Lyv! desktop connection."}, status_code=403)
        if request.url.hostname == MYMIO_LOCAL_HOST and request.url.scheme != 'https':
            return JSONResponse({"detail": "Open Yap! at https://mymio.local or http://mymio.localhost:8765."}, status_code=400)
        if request.headers.get("origin") and request.headers["origin"] not in request.app.state.allowed_origins:
            return JSONResponse({"detail": "Yap! does not accept requests from this browser origin."}, status_code=403)
        observer = getattr(request.app.state, 'observability', None)
        started = time.monotonic()
        # Requests run in a separate ASGI context from lifespan/background work.
        # Only route templates are recorded: never URL queries, IDs or bodies.
        with observer_scope(observer):
            try:
                response = await call_next(request)
            except BaseException as error:
                if observer is not None:
                    observer.emit(level='warning' if isinstance(error, asyncio.CancelledError) else 'error',
                        category='api', event='request_interrupted', message='An API operation could not finish.',
                        details={'error_type': type(error).__name__, 'elapsed_seconds': round(time.monotonic() - started, 3)})
                raise
            route = getattr(request.scope.get('route'), 'path', '')
            read_only = request.method in ('GET', 'HEAD', 'OPTIONS') or route == '/api/sandbox/render/status'
            if (observer is not None and route.startswith('/api/') and not route.startswith('/api/observability/')
                    and (not read_only or response.status_code >= 400)):
                observer.emit(level='error' if response.status_code >= 500 else 'warning' if response.status_code >= 400 else 'info',
                    category='api', event='request_finished', message=f'{request.method} {route}',
                    details={'status_code': response.status_code, 'elapsed_seconds': round(time.monotonic() - started, 3)})
            return response

    @application.exception_handler(ValueError)
    async def invalid_input(request: Request, error: ValueError):
        return JSONResponse({"detail": str(error)}, status_code=400)

    @application.exception_handler(EngineUnavailable)
    async def engine_missing(request: Request, error: EngineUnavailable):
        return JSONResponse({"detail": str(error)}, status_code=503)

    from .speech_normalization import NormalizationUnavailable

    @application.exception_handler(NormalizationUnavailable)
    async def recording_preparation_unavailable(request: Request, error: NormalizationUnavailable):
        observe(request.app.state.store, category='voice', event='reference_volume_failed', level='error',
                message='The recording volume worker could not finish safely; earlier recordings are kept.')
        return JSONResponse({'detail': str(error)}, status_code=503)

    def store() -> Store:
        return application.state.store

    def spawn(coroutine):
        task = asyncio.create_task(coroutine)
        application.state.tasks.add(task)
        task.add_done_callback(application.state.tasks.discard)
        def completed(finished):
            if not finished.cancelled() and (error := finished.exception()) is not None:
                observe(store(), level='error', category='system', event='background_task_failed',
                        message='A background operation stopped unexpectedly.', details={'error_type': type(error).__name__})
        task.add_done_callback(completed)
        return task

    def job(kind: str, message: str) -> dict:
        item = store().add("jobs", {"id": new_id(), "kind": kind, "status": "queued", "progress": None, "message": message, "eta_seconds": None, "result": None, "created_at": now()})
        application.state.activity.record_job(item)
        return item

    def update_job(item: dict, **changes):
        with store().lock:
            item.update(changes)
            store().save()
        application.state.activity.record_job(item)
        if item.get('kind') == 'training' and changes.get('status') in ('complete', 'cancelled', 'failed'):
            application.state.live_queue.wake()

    def with_saved_checkpoint(payload):
        if 'checkpoint_id' not in payload.model_fields_set and payload.profile_id:
            profile = store().find('profiles', payload.profile_id)
            if profile and profile.get('checkpoint_id'):
                return payload.model_copy(update={'checkpoint_id': profile['checkpoint_id']})
        return payload

    async def speech(payload: SynthesisRequest) -> dict:
        with operation(store(), 'speech', 'Speech generation') as identifier:
            get_observer(store()).update(identifier, status='queued', stage='Waiting for the speech engine', progress=None)
            return await run_speech(with_saved_checkpoint(payload))

    async def run_speech(payload: SynthesisRequest) -> dict:
        from .fish_assets import CHECKPOINT_ID

        is_fish = payload.checkpoint_id == CHECKPOINT_ID
        cancelled = threading.Event()
        async with speech_admission(application.state) as turn, private_fish_turn(turn, cancelled, enabled=is_fish) as expired:
            try:
                timing_options = {} if payload.align_words else {"align_words": False}
                if payload.segments is not None:
                    native = asyncio.create_task(asyncio.to_thread(application.state.engine.synthesize_segments,
                        [segment.model_dump(exclude_none=True) for segment in payload.segments],
                        payload.checkpoint_id, payload.speed,
                        cancelled=cancelled,
                        **timing_options,
                        **payload.model_dump(include={'profile_id', 'speech_traits', 'mood', 'mood_intensity'}, exclude_none=True),
                        **({'generation': payload.generation.model_dump()} if payload.generation is not None else {})))
                else:
                    native = asyncio.create_task(asyncio.to_thread(application.state.engine.synthesize,
                        **payload.model_dump(exclude_none=True, exclude={"align_words"}),
                        cancelled=cancelled, **timing_options))
                interrupted = False
                while not native.done():
                    try:
                        await asyncio.shield(native)
                    except asyncio.CancelledError:
                        interrupted = True
                        cancelled.set()
                        turn.stop()
                    except Exception:
                        break  # Consume the native outcome below, even after a late cancellation.
                timed_out = expired is not None and expired.is_set()
                if interrupted or timed_out:
                    if not native.cancelled() and native.exception() is None:
                        # The native thread can finish its last cancellation
                        # check and rename its WAV just before cancellation
                        # reaches this task. No caller will receive that ID.
                        try:
                            discard_unpublished(store(), native.result())
                        except OSError:
                            logging.getLogger(__name__).warning('Could not remove an unpublished speech file.', exc_info=True)
                    if interrupted:
                        raise asyncio.CancelledError()
                    raise HTTPException(504, FISH_PRIVATE_TIMEOUT)
                return native.result()
            except (EngineUnavailable, ValueError, HTTPException):
                raise
            except Exception as error:
                if is_fish:
                    raise HTTPException(500, 'Fish Audio Drama 3 could not finish this request. Check Models and Logs, then try a shorter message.') from error
                raise HTTPException(500, "Speech generation failed. Check that the complete OmniVoice package is installed and enough memory is available.") from error

    @application.get("/api/health")
    async def health():
        capabilities = await asyncio.to_thread(runtime_capabilities, store().processing_device)
        from .model_memory import memory_settings
        backend = memory_settings(store())['speech_backend']
        if backend == 'vulkan':
            from .vulkan_backend import status as vulkan_status
            native = await asyncio.to_thread(vulkan_status, store(), application.state.engine)
            if native['available'] and native.get('state') != 'cpu_fallback':
                capabilities = {**capabilities, 'engine_available': True, 'device':'vulkan', 'message':native['message']}
            else:
                fallback = await asyncio.to_thread(runtime_capabilities, 'cpu')
                capabilities = {**capabilities, 'engine_available':fallback['engine_available'], 'device':fallback['device'],
                    'message':(native['message'] if native.get('state') in ('cpu_fallback', 'device_unavailable') and fallback['engine_available'] else
                               'Vulkan is unavailable. Speech will use the PyTorch CPU fallback.' if fallback['engine_available']
                               else 'Vulkan and its CPU fallback are unavailable. Open Yap! Setup to repair speech.')}
        elif backend == 'openvino':
            # The explicit CPU backend must not be hidden behind an unrelated
            # unavailable CUDA preference. Training/hardware flags still come
            # from that preference; only effective speech readiness changes.
            cpu = await asyncio.to_thread(runtime_capabilities, 'cpu')
            if cpu['engine_available']:
                from .openvino_backend import status as optimized_status
                optimized = await asyncio.to_thread(optimized_status, store(), application.state.engine)
                message = ('OpenVINO CPU speech is ready.' if optimized.get('available') else
                    'OpenVINO is unavailable; speech will use the PyTorch CPU fallback. '+optimized.get('message', ''))
                capabilities = {**capabilities, 'engine_available': True, 'device': 'cpu', 'message': message}
        elif reason := application.state.engine.pytorch_fallback(capabilities['device']):
            capabilities = {**capabilities, 'device': 'cpu', 'message': 'Speech is temporarily using CPU. '+reason}
        from .fish_assets import status as fish_status
        fish = await asyncio.to_thread(fish_status, store())
        omnivoice_available = capabilities['engine_available']
        if not omnivoice_available and fish['available']:
            capabilities.update(engine_available=True, device=fish['backend'], message=fish['message'])
        return {"status": "ok", **capabilities, "speech_backend_requested": backend,
                "omnivoice_available": omnivoice_available, "fish_drama3_available": fish['available'],
                "version": APP_VERSION, "ffmpeg_available": bool(await asyncio.to_thread(ffmpeg_tool, "ffmpeg", required=False)),
                "desktop_browser_origin": application.state.desktop_browser_origin}

    @application.get("/api/checkpoints")
    async def checkpoints():
        from .fish_assets import public_checkpoint

        def available_models():
            models = get_catalog(store())
            if fish := public_checkpoint(store()):
                models.append(fish)
            return models

        return await asyncio.to_thread(available_models)

    @application.get('/api/fish-drama3/status')
    async def fish_drama_status():
        from .fish_readiness import runtime_readiness

        return await asyncio.to_thread(runtime_readiness, store(), application.state.engine)

    @application.post('/api/fish-drama3/install', status_code=202)
    async def install_fish_drama(payload: FishInstallRequest):
        from .fish_assets import CHECKPOINT_ID, install, supported_platform

        if not supported_platform():
            raise HTTPException(409, 'Fish Audio Drama 3 currently installs on Windows x64.')
        kind = f'download:{CHECKPOINT_ID}'
        for existing in store().data['jobs']:
            if existing['kind'] == kind and existing['status'] in ('queued', 'running'):
                return existing
        item = job(kind, 'Waiting to set up Fish Audio Drama 3.')
        cancelled = threading.Event()
        application.state.fish_install_controls[item['id']] = cancelled

        async def run():
            worker = None
            def progress(stage, message, percent):
                with store().lock:
                    if not cancelled.is_set():
                        update_job(item, stage=stage, message=message, progress=percent)
            try:
                if cancelled.is_set():
                    raise InterruptedError
                update_job(item, status='running', stage='check_local', setup_source='existing' if payload.model_path else 'download',
                           message='Checking the local Fish Audio Drama 3 installation.')
                worker = asyncio.create_task(asyncio.to_thread(install, store(), payload.model_path, progress, cancelled=cancelled))
                await asyncio.shield(worker)
                update_job(item, status='complete', stage='ready', progress=100, message='Fish Audio Drama 3 is ready in My Voices.',
                           result={'checkpoint_id': CHECKPOINT_ID})
            except asyncio.CancelledError:
                cancelled.set()
                if worker is not None:
                    await asyncio.gather(worker, return_exceptions=True)
                update_job(item, status='cancelled', progress=None, message='Fish Audio setup was interrupted. Try again to resume.')
                raise
            except InterruptedError:
                update_job(item, status='cancelled', stage='stopped', progress=None,
                           message='Fish Audio setup stopped. Start setup again to resume the download.')
            except ValueError as error:
                update_job(item, status='failed', progress=None, message=str(error))
            except Exception as error:
                observe(store(), category='model', event='fish_setup_failed', level='error',
                        message='Fish Audio Drama 3 installation could not finish.', details={'error_type': type(error).__name__})
                update_job(item, status='failed', progress=None,
                           message='Fish Audio setup could not finish. Check your connection and storage, then try again to resume.')
            finally:
                application.state.fish_install_controls.pop(item['id'], None)

        spawn(run())
        return item

    @application.get("/api/catalog")
    async def model_catalog():
        return await asyncio.to_thread(catalog_index, store())

    @application.post("/api/catalog/refresh", status_code=202)
    async def refresh_model_catalog():
        for existing in store().data["jobs"]:
            if existing["kind"] == "catalog:refresh" and existing["status"] in ("queued", "running"):
                return existing
        item = job("catalog:refresh", "Waiting to refresh public model metadata. No weights will be downloaded.")

        async def run():
            cancelled = threading.Event()
            worker = None
            try:
                update_job(item, status="running", message="Reading public model and language metadata. No weights are downloaded.")
                worker = asyncio.create_task(asyncio.to_thread(refresh_catalog, store(), lambda message: update_job(item, message=message), cancelled))
                result = await asyncio.shield(worker)
                details = result["discovery"]
                message = ("Public metadata is unavailable. Cached and installed models are kept; retry to continue." if details["status"] == "error" else
                           "This metadata pass finished. Continue discovery to read the next indexed pages." if details["truncated"] else
                           "Public index metadata refreshed. Cached model availability is ready to browse.")
                update_job(item, status="complete" if details["status"] != "error" else "failed", progress=100 if details["status"] != "error" else None,
                           message=message, result=details)
            except asyncio.CancelledError:
                cancelled.set()
                if worker:
                    await worker
                update_job(item, status="failed", message="Metadata refresh was interrupted. Cached models are kept; refresh to continue.")
                raise
            except Exception:
                update_job(item, status="failed", message="Metadata refresh failed. Cached and installed models are kept; try again later.")
        spawn(run())
        return item

    @application.post("/api/checkpoints/{checkpoint_id}/download", status_code=202)
    async def download(checkpoint_id: str):
        from .fish_assets import CHECKPOINT_ID

        safe_id(checkpoint_id)
        if checkpoint_id == CHECKPOINT_ID:
            return await install_fish_drama(FishInstallRequest())
        entry = download_manifest(store(), checkpoint_id)
        if entry is None:
            raise HTTPException(404, "This model has no verified download manifest. Open its source or import a trusted compatible checkpoint.")
        if not valid_manifest(entry):
            raise HTTPException(409, "This manifest is not verified against an immutable source revision. Refresh the catalog before downloading.")
        current = next(item for item in await asyncio.to_thread(get_catalog, store()) if item["id"] == checkpoint_id)
        if not current["downloadable"]:
            raise HTTPException(409, current.get("reason") or "This source is not available for automatic download.")
        for existing in store().data["jobs"]:
            if existing["kind"] == f"download:{checkpoint_id}" and existing["status"] in ("queued", "running"):
                return existing
        item = job(f"download:{checkpoint_id}", "Waiting to download model files.")

        async def run():
            update_job(item, status="running", stage="check_local", message="Preparing the complete OmniVoice package. Large models can take several minutes.")
            try:
                await asyncio.to_thread(download_checkpoint, store(), checkpoint_id,
                    lambda message, percent: update_job(item, message=message, progress=percent),
                    on_stage=lambda stage: update_job(item, stage=stage, progress=None))
                update_job(item, status="complete", stage="ready", progress=100, message="Model is ready to use.", result={"checkpoint_id": checkpoint_id})
            except ValueError as error:
                update_job(item, status="failed", message=str(error))
            except Exception:
                update_job(item, status="failed", message="Download failed. Check your connection and retry; cached data will be reused.")
        spawn(run())
        return item

    async def save_upload(file: UploadFile, destination: Path, maximum: int = MAX_UPLOAD):
        total = 0
        try:
            with destination.open("wb") as output:
                while chunk := await file.read(1024 * 1024):
                    total += len(chunk)
                    if total > maximum:
                        raise HTTPException(413, f"File exceeds the {maximum // 1024 // 1024} MB limit.")
                    output.write(chunk)
            if not total:
                raise ValueError("The uploaded file is empty.")
        except BaseException:
            destination.unlink(missing_ok=True)
            raise
        finally:
            await file.close()

    @application.post("/api/checkpoints/import", status_code=409)
    async def import_checkpoint():
        raise HTTPException(409, "OmniVoice needs its complete model package, including configuration, text tokenizer and audio codec. Paste a compatible Hugging Face model link in Models instead of uploading a standalone F5 weight and vocabulary.")

    @application.get("/api/references")
    async def references():
        return [public_reference(item) for item in store().data["references"]]

    async def decode_reference(path):
        try:
            duration = await owned_thread(inspect_pcm_reference, path)
        except (wave.Error, EOFError):
            from .reference_wav import alternate_wav_info
            wav = await owned_thread(alternate_wav_info, path)
            if wav is not None:
                return wav['duration']
            ffmpeg = await asyncio.to_thread(ffmpeg_tool, "ffmpeg", required=False)
            if not ffmpeg:
                raise ValueError("Use a PCM WAV file, or install FFmpeg through Yap! Setup to import this format.")
            temporary = path.with_suffix(".source")
            path.replace(temporary)
            try:
                try:
                    await owned_thread(subprocess.run, [ffmpeg, "-v", "error", "-y", "-i", str(temporary), "-t", "31", "-ac", "1", "-ar", "24000", str(path)], check=True, capture_output=True, timeout=45, creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0)
                except (subprocess.SubprocessError, OSError) as error:
                    raise ValueError("This audio file could not be decoded. Try exporting a PCM WAV file.") from error
                duration = await owned_thread(inspect_pcm_reference, path)
            finally:
                temporary.unlink(missing_ok=True)
        if not 0.3 <= duration <= 30:
            raise ValueError("Reference audio must be between 0.3 and 30 seconds. For best results use 3–10 seconds.")
        return duration

    @application.post("/api/references/loudness-audition")
    async def audition_reference(file: Annotated[UploadFile, File()]):
        from .reference_preparation import loudness_preview
        with tempfile.TemporaryDirectory(prefix="mymio-reference-audition-") as temporary:
            folder = Path(temporary)
            path = folder / "source.wav"
            await save_upload(file, path)
            await decode_reference(path)
            return await owned_thread(loudness_preview, store(), path, cache_folder=folder)

    @application.post("/api/references", status_code=201)
    async def upload_reference(request: Request, file: Annotated[UploadFile, File()], name: Annotated[str, Form()] = "My voice", transcript: Annotated[str, Form()] = "", emotion: Annotated[Emotion, Form()] = "neutral", speech_type: Annotated[SpeechType, Form()] = "normal", request_id: Annotated[str | None, Form(pattern=r"^[a-f0-9]{32}$")] = None, language_id: Annotated[str | None, Form()] = None, louder_reference: Annotated[bool, Form()] = False):
        raw_id = request_id if request_id is not None else (await request.form()).get('request_id')
        try:
            from .training_checks import training_language
            language_id = training_language(language_id)
            with RequestReceipt(store(), 'reference', raw_id) as receipt:
                digest = fingerprint({'name': name, 'transcript': transcript, 'emotion': emotion,
                                      'speech_type': speech_type, 'file': await upload_digest(file, MAX_UPLOAD, 'Reference audio'),
                                      **({'louder_reference': True} if louder_reference else {}),
                                      **({'language_id': language_id} if language_id else {})}) if raw_id is not None else None
                previous = receipt.replay(digest)
                if previous is not None:
                    return public_reference(previous)
                return await save_reference_upload(file, name, transcript, emotion, speech_type, receipt, digest, language_id, louder_reference)
        finally:
            await file.close()

    async def save_reference_upload(file, name, transcript, emotion, speech_type, receipt, content_fingerprint, language_id=None, louder_reference=False):
        if len(name) > 80 or len(transcript) > 5000:
            raise ValueError("Voice name or transcript is too long.")
        identifier = new_id()
        path = store().file("references", identifier, "wav")
        await save_upload(file, path)
        try:
            duration = await decode_reference(path)
            from .reference_speaker_check import check_reference_speakers
            speaker_check = await owned_thread(check_reference_speakers, store(), path)
            from .reference_comparison import speech_absent
            if speech_absent(speaker_check):
                raise ValueError('No speech was detected in this recording. Listen to the file or check the selected microphone, then choose a spoken take.')
            if speaker_check.get('status') == 'multiple_speakers':
                raise ValueError('Different voices were detected in this recording. Use a take with one uninterrupted speaker, or split this clip in My Voices → Add a voice → YouTube / media.')
            from .reference_preparation import prepare_reference_clip
            options = {'audition_louder': True} if louder_reference else {}
            prepared = await owned_thread(prepare_reference_clip, store(), path, **options)
            if louder_reference and not prepared['normalization'].get('audition_gain_db'):
                raise ValueError('This recording has no suitable louder version. Keep its original level and save again.')
            item = receipt.append('references', {"id": identifier, "name": name.strip() or "My voice", "transcript": transcript.strip(), "duration": duration, "url": f"/api/references/{identifier}/audio", "original_audio_url": f"/api/references/{identifier}/original", **prepared, 'speaker_check': speaker_check, "emotion": emotion, "speech_type": speech_type, "created_at": now(), **({'language_id': language_id} if language_id else {})}, content_fingerprint, 'The recording could not be saved. Your earlier recordings are kept; check free space and try again.')
            return public_reference(item)
        except BaseException:
            path.unlink(missing_ok=True)
            raise

    @application.get("/api/references/{reference_id}/audio")
    async def reference_audio(reference_id: str):
        item = store().find("references", reference_id)
        if not item:
            raise HTTPException(404, "Voice reference not found.")
        path = Path(item['path'])
        if not path.is_file():
            raise HTTPException(404, 'This reference recording file is missing. Add the recording again in My Voices.')
        return FileResponse(path, media_type="audio/wav")

    @application.get("/api/references/{reference_id}/original")
    async def reference_original_audio(reference_id: str):
        item = store().find("references", reference_id)
        if not item:
            raise HTTPException(404, "Voice reference not found.")
        path = Path(item.get('original_path') or item['path'])
        if not path.is_file():
            raise HTTPException(404, 'The original recording file is missing. Your saved voice information is kept.')
        return FileResponse(path, media_type='audio/wav')

    @application.get("/api/audio/{filename}")
    async def audio(filename: str):
        identifier, separator, extension = filename.rpartition(".")
        if not separator or extension not in ("wav", "srt", "vtt"):
            raise HTTPException(404, "Audio or subtitles not found.")
        path = store().file("audio", identifier, extension)
        if not path.is_file():
            raise HTTPException(404, "Audio or subtitles not found.")
        return FileResponse(path, media_type={"wav": "audio/wav", "srt": "application/x-subrip", "vtt": "text/vtt"}[extension], filename=filename)

    @application.post("/api/synthesize")
    async def synthesize(payload: SynthesisRequest, request: Request, cancel_on_disconnect: bool = False):
        from .fish_assets import CHECKPOINT_ID
        from .native_controls import fish_director_scope

        payload = with_saved_checkpoint(payload)
        with fish_director_scope(payload.checkpoint_id == CHECKPOINT_ID and payload.fish_director_cues):
            if not cancel_on_disconnect:
                return await speech(payload)
            return await while_connected(request, speech(payload), "The private preview was stopped.")

    @application.post("/api/timeline")
    @application.post("/api/timeline/compile", include_in_schema=False)
    async def compile_studio_timeline(payload: TimelineRequest, request: Request):
        return await while_connected(request, timeline(payload), "Timeline export was stopped.")

    async def timeline(payload: TimelineRequest):
        with operation(store(), 'speech', 'Timeline voiceover') as identifier:
            get_observer(store()).update(identifier, status='queued', stage='Waiting for the speech engine', progress=None)
            return await run_timeline(with_saved_checkpoint(payload))

    async def run_timeline(payload: TimelineRequest):
        require_training_idle(store())
        scheduler = application.state.speech_scheduler
        async with scheduler.timeline, speech_admission(application.state) as turn:
            try:
                loop = asyncio.get_running_loop()
                cancelled = threading.Event()
                def between_cues():
                    if not asyncio.run_coroutine_threadsafe(turn.between_cues(), loop).result():
                        from .engine import SpeechCancelled
                        raise SpeechCancelled("Timeline export was stopped while waiting for the next cue.")

                native = asyncio.create_task(asyncio.to_thread(application.state.engine.compile_timeline,
                    blocks=[block.model_dump(exclude_none=True) for block in payload.blocks], reference_id=payload.reference_id,
                    checkpoint_id=payload.checkpoint_id, speed=payload.speed, cancelled=cancelled, between_cues=between_cues,
                    **payload.model_dump(include={'profile_id', 'speech_traits', 'mood', 'mood_intensity'}, exclude_none=True),
                    **({'reuse_cues': False} if not payload.reuse_cues else {}),
                    **({'force_regenerate': True} if payload.force_regenerate else {}),
                    **({'generation': payload.generation.model_dump()} if payload.generation is not None else {})))
                interrupted = False
                while not native.done():
                    try:
                        await asyncio.shield(native)
                    except asyncio.CancelledError:
                        interrupted = True
                        cancelled.set()
                        turn.stop()
                    except Exception:
                        break
                if interrupted:
                    if not native.cancelled() and native.exception() is None:
                        from .live_audio import owned_render_id
                        identifier = owned_render_id(native.result())
                        if identifier:
                            for ext in ("wav", "srt", "vtt"):
                                store().file("audio", identifier, ext).unlink(missing_ok=True)
                    raise asyncio.CancelledError
                return native.result()
            except (EngineUnavailable, ValueError):
                raise
            except OSError as error:
                if error.errno == errno.ENOSPC or getattr(error, "winerror", None) in (39, 112):
                    raise HTTPException(507, "Studio ran out of disk space. Free space on the workspace drive and export again. Completed reusable cues can be used on retry.") from error
                raise HTTPException(500, "Studio could not save the export. Check free space and workspace folder access, then try again.") from error
            except Exception as error:
                raise HTTPException(500, "Timeline generation failed. Check model compatibility and available memory.") from error

    @application.get("/api/profiles")
    async def profiles():
        from .voice_import_completion import profiles_with_completion
        from .request_receipts import owned_thread
        return await owned_thread(profiles_with_completion, application.state.voice_import)

    @application.post("/api/profiles", status_code=201)
    async def create_profile(payload: VoiceProfile):
        from .voice_samples import profile_fingerprint, save_profile
        digest = profile_fingerprint(payload)
        with RequestReceipt(store(), 'profile', payload.request_id) as receipt:
            previous = receipt.replay(digest)
            if previous is not None:
                return previous
            if not checkpoint_known(store(), payload.checkpoint_id):
                raise ValueError("Choose an available checkpoint.")
            from .reference_details import prepare_take_comparison
            await owned_thread(prepare_take_comparison, store(), [payload.reference_id, *(s.reference_id for s in payload.samples)])
            return save_profile(store(), payload, receipt=receipt, content_fingerprint=digest)

    @application.put("/api/profiles/{profile_id}")
    async def update_profile(profile_id: str, payload: VoiceProfile):
        from .voice_samples import profile_fingerprint, save_profile
        digest = profile_fingerprint(payload, profile_id)
        with RequestReceipt(store(), 'profile', payload.request_id) as receipt:
            previous = receipt.replay(digest)
            if previous is not None:
                return previous
            if not checkpoint_known(store(), payload.checkpoint_id):
                raise ValueError("Choose an available checkpoint.")
            from .reference_details import prepare_take_comparison
            prior = store().find('profiles', profile_id) or {}
            takes = ([s.reference_id for s in payload.samples] if 'samples' in payload.model_fields_set
                     else [s['reference_id'] for s in prior.get('samples', [])])
            await owned_thread(prepare_take_comparison, store(), [payload.reference_id, *takes])
            saved = save_profile(store(), payload, profile_id, receipt=receipt, content_fingerprint=digest)
            application.state.live_queue.voice_changed(profile_id)
            return saved

    def profile_generation_snapshot(profile: dict) -> dict:
        generation = profile.get('generation')
        traits = profile.get('speech_traits') or {}
        return {'profile_id': profile['id'], 'name': profile['name'],
                'generation': GenerationOptions.model_validate(generation).model_dump() if generation is not None else None,
                'speed': profile.get('speed', 1),
                **({'speech_traits': SpeechTraits.model_validate(traits).model_dump()} if traits.get('rules') else {})}

    @application.get('/api/profiles/{profile_id}/generation')
    async def profile_generation_settings(profile_id: str):
        # This view neither prepares a model nor materializes default controls
        # into the saved profile. The settings modal is a plain metadata editor.
        with store().lock:
            current = store().find('profiles', profile_id)
            if current is None:
                raise HTTPException(404, 'This saved voice was not found. Refresh My Voices and choose it again.')
            return profile_generation_snapshot(current)

    @application.patch('/api/profiles/{profile_id}/generation')
    async def save_profile_generation_settings(profile_id: str, payload: VoiceGenerationSettingsPatch):
        with store().lock:
            current = store().find('profiles', profile_id)
            if current is None:
                raise HTTPException(404, 'This saved voice was not found. Refresh My Voices and choose it again.')
            before = profile_generation_snapshot(current)
            if payload.expected_settings is not None:
                expected = payload.expected_settings.model_dump(include=payload.expected_settings.model_fields_set)
                if 'speech_traits' in expected and not (expected['speech_traits'] or {}).get('rules'):
                    expected['speech_traits'] = None
                if any(before.get(key) != value for key, value in expected.items()):
                    raise HTTPException(409, 'This voice\'s settings changed in another window. Reload its saved settings before replacing them; your edited draft is kept.')
            changes = payload.model_dump(include=payload.model_fields_set & {'generation', 'speed', 'speech_traits'})
            if 'speech_traits' in changes:
                traits = payload.speech_traits
                if traits and traits.rules:
                    try:
                        traits.check_references({current['reference_id'], *(sample['reference_id'] for sample in current.get('samples', []))})
                    except ValueError as error:
                        raise HTTPException(422, str(error)) from error
                else:
                    changes['speech_traits'] = None
            if all(before.get(key) == value for key, value in changes.items()):
                return before
            updated = {**current, **changes}
            if updated.get('speech_traits') is None:
                updated.pop('speech_traits', None)
            previous = store().data['profiles']
            store().data['profiles'] = [updated if row is current else row for row in previous]
            try:
                store().save()
            except Exception as error:
                store().data['profiles'] = previous
                raise HTTPException(503, 'The voice settings could not be saved. Your previous settings and recordings are kept. Check free space and retry.') from error
            result = profile_generation_snapshot(updated)
        observe(store(), category='voice', event='voice_generation_settings_updated',
                message='Saved generation settings for one voice.',
                details={'profile_id': profile_id, 'fields': sorted(changes)})
        application.state.live_queue.voice_changed(profile_id)
        return result

    @application.get("/api/voice-samples/options")
    async def voice_sample_options():
        from .voice_samples import options
        return options()

    # Settings are validated on write and on first use after a restart.
    # Reuse the validated snapshot until its contents change, so another
    # donation does not decode every saved avatar or background again.
    live_config_cache = {}
    def validated_live_setting(key, model):
        raw = store().data.get(key) or {}
        cached = live_config_cache.get(key)
        if cached is None or cached[0] != raw:
            cached = (deepcopy(raw), model.model_validate(raw))
            live_config_cache[key] = cached
        return cached[1]

    def save_live_setting(key, payload):
        workspace = store()
        saved = payload.model_dump()
        with workspace.lock:
            if key == 'live_appearance':
                check_soundtrack(workspace.data, saved)
            elif key == 'live_settings':
                for preset in saved.get('appearances', []):
                    check_soundtrack(workspace.data, preset['appearance'])
            old = workspace.data.get(key)
            workspace.data[key] = saved
            try:
                workspace.save()
            except OSError as error:
                if old is None:
                    workspace.data.pop(key, None)
                else:
                    workspace.data[key] = old
                raise HTTPException(503, 'Live settings could not be saved. Check workspace storage and try again.') from error
        live_config_cache[key] = (deepcopy(saved), payload)
        return saved

    @application.get("/api/live/settings")
    async def live_settings():
        return validated_live_setting('live_settings', LiveSettings)

    @application.get("/api/live/voice-readiness")
    async def live_voice_readiness():
        from .live_voice_readiness import inspect_routes
        workspace = store()
        options = workspace.data.get('live_processing_settings') or {}
        expression = workspace.data.get('speech_expression_settings') or {}
        language = options.get('language', 'auto') if options else expression.get('donation_language', 'auto')
        return await asyncio.to_thread(inspect_routes, workspace, filters=workspace.data['live_settings'],
            profile_id=options.get('profile_id'), routing=options.get('routing', True),
            language=language,
            generation=(options.get('speech') or {}).get('generation'),
            mode=(options.get('speech') or {}).get('mode', 'automatic' if expression.get('enabled') else 'natural'),
            engine=application.state.engine)

    @application.get("/api/live/appearance")
    async def live_appearance():
        return validated_live_setting('live_appearance', LiveAppearance)

    @application.put("/api/live/appearance")
    async def update_appearance(payload: LiveAppearance):
        saved = save_live_setting('live_appearance', payload)
        await application.state.events.publish({"type": "appearance", "appearance": saved})
        return payload

    @application.put("/api/live/settings")
    async def update_settings(payload: LiveSettings):
        from .moderation import validate_patterns
        validate_patterns(payload.patterns)
        identifiers = {item["id"] for item in store().data["profiles"]}
        if payload.default_profile_id and payload.default_profile_id not in identifiers:
            raise ValueError("Default voice profile not found.")
        if any(rule.profile_id and rule.profile_id not in identifiers for rule in payload.rules):
            raise ValueError("One of your voice rules references a missing profile.")
        sounds = {item['id'] for item in store().data.get('alert_sounds', [])}
        if payload.alert_sound_id and payload.alert_sound_id not in sounds or any(rule.sound_id and rule.sound_id not in sounds for rule in payload.rules):
            raise ValueError('An alert sound is unavailable. Choose another sound before saving.')
        save_live_setting('live_settings', payload)
        return payload

    application.state.update_live_settings = update_settings

    @application.get("/api/donations")
    async def donations(view: Literal['full','summary'] = 'full'):
        return [public_donation(item, summary=view=='summary') for item in store().data["donations"][-100:]]

    @application.post("/api/moderation/preview")
    async def moderation_preview(payload: ModerationPreview):
        settings = payload.settings or validated_live_setting('live_settings', LiveSettings)
        try:
            text = filtered_text(payload.text, settings)
            return {"text": text, "changed": text != payload.text, "blocked": False, "message": None}
        except ValueError as error:
            return {"text": payload.text, "changed": False, "blocked": True, "message": str(error)}

    async def publish_donation(payload: DonationRequest, source: str = "local", provider_event_id: str | None = None, *, review_result: dict | None = None, review_context: dict | None = None, speech_plan: dict | None = None, viewer_identity: dict | None = None, launchpad_overrides: dict | None = None, launchpad_replay: bool = False):
        from .donation_flow import matching_voice_rule, routed_profile_id

        if source != "local":
            # Upstream financial events are real; a provider payload cannot opt
            # itself into or out of the simulator's test classification.
            payload = payload.model_copy(update={"is_test": False})
        if provider_event_id is not None:
            accepted = store().data.get("streamer_tip_ledger", {}).get(f"{source}:{provider_event_id}")
            if accepted:
                return {"id": accepted, "duplicate": True}
        settings = validated_live_setting('live_settings', LiveSettings)
        options = live_options(store())
        from .avatar_interactions import EFFECT_NAMES, donation_action, needs_note_review
        avatar_action = donation_action(store(), payload, settings)
        message = avatar_action[1] if avatar_action else payload.text
        text = (filtered_text(message, settings, native_sounds=source == 'assistant' and payload.kind == 'reply')
                if message or not avatar_action else EFFECT_NAMES[avatar_action[0]['effect']])
        rule = matching_voice_rule(settings, options, amount=payload.amount, text=payload.text, tier=payload.tier)
        profile_id = routed_profile_id(settings, options, payload.profile_id, rule)
        appearance_id = settings.default_appearance_id if options['mapped_appearance'] else None
        sound_id = settings.alert_sound_id if payload.kind == 'donation' else None
        explicit_intro = False
        display_override = cooldown_override = None
        if rule:
            appearance_id = rule.appearance_id or appearance_id
            if payload.kind == 'donation':
                sound_id = None if rule.sound_mode == 'none' else rule.sound_id or sound_id
                explicit_intro = rule.sound_mode == 'none' or bool(rule.sound_id)
            display_override, cooldown_override = rule.display_seconds, rule.cooldown_seconds
        if not options['mapped_appearance']:
            appearance_id = None
        if source == 'local' and payload.is_test and launchpad_overrides:
            if launchpad_overrides.get('style_id'):
                appearance_id = launchpad_overrides['style_id']
            if launchpad_overrides.get('sound_id'):
                sound_id = launchpad_overrides['sound_id']
                explicit_intro = True
        if payload.profile_id and not store().find("profiles", profile_id):
            raise ValueError("The selected voice profile no longer exists.")
        preset = next((preset for preset in settings.appearances if preset.id == appearance_id), None)
        appearance = preset.appearance if preset else validated_live_setting('live_appearance', LiveAppearance)
        routed_intro = find_sound(store().data, INTRO_LIBRARY, sound_id)
        design = appearance.model_dump()
        sound, background = resolve_soundtrack(store().data, design, payload.kind, routed_intro, explicit_intro)
        queue = application.state.live_queue
        review_mode = queue.settings.review_mode
        item = {"id": new_id(), **payload.model_dump(), "text": text, "profile_id": profile_id, "created_at": now(), "source": source, "provider_event_id": provider_event_id,
                "appearance_id": appearance_id, "appearance": design, "alert_sound": sound, "background_sound": background,
                "_routed_intro": routed_intro, "_explicit_intro": explicit_intro, "status": {"llm": "reviewing", "manual": "held", "off": "queued"}[review_mode],
                "review_reason": {"llm": "Waiting for local language review.", "manual": "Manual review is enabled. Approve or reject this alert before it appears.", "off": OFF_REVIEW_REASON}[review_mode],
                "reviewed_by": None, "display_seconds": display_override if display_override is not None else queue.settings.display_seconds, "cooldown_seconds": cooldown_override if cooldown_override is not None else queue.settings.cooldown_seconds}
        if avatar_action:
            item['_avatar_interaction'] = avatar_action[0]
            item['cooldown_seconds'] = max(item['cooldown_seconds'], avatar_action[2])
            if not message:
                item['spoken_text'] = ''
        if viewer_identity and source != 'local':
            item['_viewer_identity'] = viewer_identity
        if review_result is not None:
            unreviewed = (isinstance(review_result, dict) and review_result.get("decision") == "unreviewed"
                          and isinstance(review_result.get("reason"), str) and 0 < len(review_result["reason"].strip()) <= 500)
            verified_allow = (isinstance(review_result, dict) and review_result.get("available") is True and review_result.get("decision") == "allow"
                              and isinstance(review_result.get("reason"), str) and 0 < len(review_result["reason"].strip()) <= 500)
            if not verified_allow and not unreviewed:
                reason = review_result.get("reason") if isinstance(review_result, dict) else None
                item.update(status="held", review_reason=reason[:500] if isinstance(reason, str) and reason.strip() else "An earlier language review could not approve this alert. Human approval is required before delivery.")
            elif verified_allow and review_mode == "llm":
                from .live_queue import review_digest
                # Only a trusted internal receipt for the exact public sender,
                # post-filter text and event kind can avoid a redundant review.
                expected = review_digest(item["user"], item["text"], item["kind"])
                assigned = queue.settings.review_model_id
                matching_reviewer = not assigned or (isinstance(review_context, dict) and review_context.get("model_id") == assigned)
                if matching_reviewer and review_result.get("content_sha256") == expected:
                    item.update(status="queued", reviewed_by="llm", review_reason=review_result["reason"], reviewed_at=now())
        if review_context is not None:
            # Not accepted by DonationRequest and never sent to the public feed.
            # The classifier validates the language/model again on restart.
            item["_review_context"] = {key: review_context.get(key) for key in ("language", "model_id")} if isinstance(review_context, dict) else {}
            if queue.settings.review_model_id:
                item["_review_context"]["model_id"] = queue.settings.review_model_id
        if speech_plan is not None:
            item["_speech_plan"] = speech_plan
        if launchpad_replay and source == 'local' and payload.is_test:
            item['_launchpad_replay'] = True
        elif avatar_action is None:
            action = prepare_trigger(store(), text, payload.kind, profile_id=item.get('profile_id'))
            if action is not None:
                item["_chat_trigger"] = action
        item = capture_alert(store(), item)
        note_needs_approval = needs_note_review(item) and queue.review_mode(item) == 'manual'
        if note_needs_approval:
            item.update(status='held', reviewed_by=None, review_reason='Approve this Facecast note before it appears.')
        from .donation_flow import begin_analysis
        if message or not avatar_action:
            item = begin_analysis(store(), item, payload.text,
                                  preserve_hold=note_needs_approval or review_result is not None and item["status"] == "held")
        item = queue.freeze_speech_traits(item)
        item = queue.link_persona_source(item)
        if not queue.capacity(item):
            item.update(status="rejected", review_reason="The Live queue is full. This contribution was recorded, but no alert was queued.", appearance=None)
            if item.get("_analysis_pending"):
                item.update(_analysis_pending=False, analysis={**item["analysis"], "pending": False})
        item, goals_changed = commit_donation(store(), item, enqueue=True)
        if item.get("duplicate"):
            return item
        application.state.events.widgets.refresh('total')
        if goals_changed:
            await application.state.events.publish({"type": "goals", "goals": store().data.get("streamer_goals", [])})
        queue.wake()
        application.state.chat_triggers.wake()
        return item

    application.state.publish_donation = publish_donation

    @application.post("/api/donations", status_code=202)
    async def donation(payload: DonationRequest, request: Request):
        webhook_key = os.getenv("MYMIO_WEBHOOK_KEY")
        if webhook_key and not request.headers.get("origin"):
            import secrets
            if not secrets.compare_digest(request.headers.get("x-mymio-webhook-key", ""), webhook_key):
                raise HTTPException(401, "A valid Mymio webhook key is required.")
        return await publish_donation(payload)

    @application.get("/api/jobs")
    async def jobs():
        return store().data["jobs"][-100:]

    @application.get("/api/jobs/{job_id}")
    async def get_job(job_id: str):
        item = store().find("jobs", job_id)
        if not item:
            raise HTTPException(404, "Task not found.")
        return item

    @application.post("/api/jobs/{job_id}/cancel")
    async def cancel_job(job_id: str):
        item = store().find("jobs", job_id)
        if not item:
            raise HTTPException(404, "Task not found.")
        if item["status"] not in ("queued", "running"):
            return item
        if item['kind'] == 'download:fish-drama3':
            cancelled = application.state.fish_install_controls.get(job_id)
            if cancelled is None:
                raise HTTPException(409, 'This Fish Audio setup is no longer active. Start setup again to resume.')
            if not cancelled.is_set():
                cancelled.set()
                update_job(item, stage='stopping', message='Stopping Fish Audio setup and saving download progress.')
            return item
        if item["kind"] != "training":
            raise HTTPException(409, "This download cannot be stopped safely. Let it finish, or close Mymio and retry later.")
        control = application.state.training_controls.get(job_id)
        if not control:
            raise HTTPException(409, "This training session is no longer managed by this Heart process. Restart Yap! to recover it.")
        task = control["task"]
        if not control["requested"]:
            control["requested"] = True
            task.cancel()
            try:
                update_job(item, message="Stopping training and releasing the speech engine. Please wait.", eta_seconds=None)
            except OSError:
                observe(store(), category="training", level="warning", event="training_stop_progress_unsaved",
                        message="Training is stopping. The stop message could not be saved to task history.")
        # A disconnected browser cannot interrupt process cleanup or release
        # the engine while its training child is still alive.
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            if not task.done():
                raise
        except Exception:
            # A launch failure racing a cancellation is recorded by the
            # worker's completion callback and still has a final Job response.
            if not task.done():
                raise
        return item

    @application.post("/api/training", status_code=202)
    async def training(payload: TrainingRequest):
        # A pending request created before the guided LoRA options existed must
        # keep its original fingerprint when retried without those new fields.
        additions = {'language_id', 'lora_r', 'lora_alpha', 'lora_dropout', 'learning_rate'}
        excluded = {'request_id'} | (additions - payload.model_fields_set)
        if not payload.reserve_evaluation_sentence:
            excluded.add('reserve_evaluation_sentence')
        content_fingerprint = fingerprint(payload.model_dump(exclude=excluded)) if payload.request_id is not None else None
        with RequestReceipt(store(), 'training', payload.request_id) as receipt:
            previous = receipt.replay(content_fingerprint)
            if previous is not None:
                return previous
            return await start_training(payload, receipt, content_fingerprint)

    @application.post("/api/training/preflight")
    async def training_preflight(payload: TrainingRequest):
        from .training_checks import dataset_readiness, selected_training_samples, reserve_evaluation
        references = await asyncio.to_thread(selected_training_samples, store(), payload.reference_ids, payload.dataset_ids, payload.language_id)
        try:
            training, held = reserve_evaluation(references, payload.reserve_evaluation_sentence)
        except ValueError as error:
            result = await asyncio.to_thread(dataset_readiness, references, payload.language_id)
            result["ready"] = False
            result["issues"].append({"severity": "error", "code": "evaluation_sentence", "message": str(error)})
            return result
        result = await asyncio.to_thread(dataset_readiness, training, payload.language_id, held=held)
        if held:
            result["evaluation_sentence"] = held[0]["transcript"]
            result["reserved_count"] = len(held)
        return result

    async def start_training(payload, receipt, content_fingerprint):
        if application.state.processing_change:
            raise HTTPException(409, "Processing settings are changing. Try training again after the device change finishes.")
        from .chat import _lock as chat_lock
        from .chat_runtime import unload_runtime
        chat_mutex = chat_lock(store())
        if not chat_mutex.acquire(blocking=False):
            raise HTTPException(409, "Local chat is busy. Wait for its current response before starting voice training.")
        created_folder = False
        try:
            if not engine_available():
                raise EngineUnavailable("Install the speech engine through Yap! Setup before training.")
            selected_device = store().processing_device
            capabilities = await asyncio.to_thread(runtime_capabilities, selected_device)
            if application.state.processing_change or store().processing_device != selected_device:
                raise HTTPException(409, "Processing settings changed. Review them in Settings before starting training again.")
            if not capabilities["training_available"]:
                raise EngineUnavailable(capabilities.get("training_message") or "Voice fine-tuning needs NVIDIA CUDA and the LoRA training runtime. You can create a voice from a recording without training.")
            if any(item["kind"] == "training" and item["status"] in ("queued", "running") for item in store().data["jobs"]):
                raise HTTPException(409, "Another training session is already running.")
            checkpoint = store().find("checkpoints", payload.checkpoint_id)
            if not checkpoint or checkpoint["model"] != "OmniVoice":
                raise ValueError("Install a supported OmniVoice base model before training.")
            if checkpoint.get("adapter_path"):
                raise ValueError("Choose the OmniVoice base model to start a new voice adapter. Existing adapters are kept.")
            from .training_checks import dataset_readiness, selected_training_samples, reserve_evaluation
            references = await asyncio.to_thread(selected_training_samples, store(), payload.reference_ids, payload.dataset_ids, payload.language_id)
            references, held = reserve_evaluation(references, payload.reserve_evaluation_sentence)
            readiness = await asyncio.to_thread(dataset_readiness, references, payload.language_id, held=held)
            if not readiness['ready']:
                raise ValueError(" ".join(issue['message'] for issue in readiness['issues'] if issue['severity'] == 'error'))
            item = {"id": new_id(), "kind": "training", "status": "queued", "progress": None, "message": "Preparing your voice dataset.", "eta_seconds": None, "result": None, "created_at": now()}
            folder = store().root / "training" / item["id"]
            config_path = folder / "config.json"
            folder.mkdir()
            created_folder = True
            config = {**payload.model_dump(exclude={'request_id'}), "references": references, "checkpoint": checkpoint, "output": str(folder)}
            if held:
                config["evaluation_sentence"] = held[0]["transcript"]
                config["evaluation_language"] = held[0].get("language_id") or payload.language_id
                config["reserved_ids"] = [sample["id"] for sample in held]
            config_path.write_text(json.dumps(config), encoding="utf-8")
            unload = asyncio.create_task(asyncio.to_thread(unload_runtime, store()))
            interrupted = False
            while True:
                try:
                    released = await asyncio.shield(unload)
                    break
                except asyncio.CancelledError:
                    interrupted = True
                    if unload.done():
                        released = unload.result()
                        break
            if interrupted:
                raise asyncio.CancelledError
            if not released:
                raise HTTPException(409, "Local chat is busy. Wait for its current response before starting voice training.")
            item = receipt.append('jobs', item, content_fingerprint, 'The training request could not be saved. Your recordings and previous jobs are kept; check free space and retry.', translate_errors=receipt.request_id is not None)
        except BaseException:
            if created_folder:
                config_path.unlink(missing_ok=True)
                try:
                    folder.rmdir()
                except OSError:
                    pass
            raise
        finally:
            chat_mutex.release()
        control = {"requested": False, "task": None}
        application.state.training_controls[item["id"]] = control

        async def run():
            from .train_worker import HARDWARE_FAILURE_MESSAGE, HARDWARE_FAILURE_PREFIX
            process = None
            launch = None
            acquired = False
            hardware_failure = None
            hardware_prefix = HARDWARE_FAILURE_PREFIX.encode('ascii')
            try:
                await application.state.engine_access.acquire()
                acquired = True
                update_job(item, status="running", message="Preparing audio and training your voice. Progress appears after completed optimizer updates.")
                await owned_thread(application.state.engine.release)
                # Shield the launch so cancellation cannot lose the OS process
                # handle between creation and assignment to this worker.
                launch = asyncio.create_task(asyncio.create_subprocess_exec(sys.executable, "-u", "-m", "mymio_heart.train_worker", str(config_path), stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0))
                process = await asyncio.shield(launch)
                application.state.processes.add(process)
                deadline = time.monotonic() + 7200
                with (folder / "training.log").open("wb") as log:
                    while True:
                        try:
                            line = await asyncio.wait_for(process.stdout.readline(), timeout=max(0.01, deadline - time.monotonic()))
                        except asyncio.TimeoutError:
                            await terminate_training(process)
                            update_job(item, status="failed", eta_seconds=None, message="Training reached its two-hour budget. Your recordings, base model and previously saved adapters are kept.")
                            return
                        if not line:
                            break
                        log.write(line)
                        if line.startswith(b"MYMIO_PROGRESS "):
                            report = json.loads(line[len(b"MYMIO_PROGRESS "):])
                            update_job(item, **report)
                        elif line.startswith(hardware_prefix):
                            code = line[len(hardware_prefix):].strip().decode('ascii', errors='ignore')
                            hardware_failure = HARDWARE_FAILURE_MESSAGE.get(code)
                if await process.wait():
                    update_job(item, status="failed", eta_seconds=None,
                               message=hardware_failure or "Training stopped. Confirm your GPU has enough memory and your recordings are valid. Diagnostic details are saved in the local training folder.")
                else:
                    from .training_result import checkpoint_from_result
                    identifier = new_id()
                    trained = await owned_thread(checkpoint_from_result, checkpoint, folder, payload.name, identifier)
                    store().add("checkpoints", trained)
                    update_job(item, status="complete", progress=100, eta_seconds=None, message="Your OmniVoice voice adapter is ready in Models.", result={"checkpoint_id": identifier})
            except asyncio.CancelledError:
                if process is None and launch is not None:
                    process = await launch
                if process:
                    await terminate_training(process)
                update_job(item, status="cancelled" if control["requested"] else "failed", progress=None, eta_seconds=None, message="Training stopped. Your recordings and existing models are kept." if control["requested"] else "Training was interrupted when Mymio closed.")
                raise
            except Exception:
                update_job(item, status="failed", eta_seconds=None, message="Training could not finish. See the local training diagnostics.")
            finally:
                if process and process.returncode is None:
                    await terminate_training(process)
                if acquired:
                    application.state.engine_access.release()
                if process:
                    application.state.processes.discard(process)
        task = spawn(run())
        control["task"] = task

        def finished(completed):
            # Cancellation before a coroutine first runs never enters its try/
            # finally block. There is no child or acquired lock in that case.
            if not completed.cancelled():
                completed.exception()  # Consume any unexpected launch/cleanup failure.
            if item["status"] in ("queued", "running"):
                update_job(item, status="cancelled" if control["requested"] else "failed", progress=None, eta_seconds=None, message="Training stopped before it started." if control["requested"] else "Training was interrupted when Mymio closed.")
            application.state.training_controls.pop(item["id"], None)
        task.add_done_callback(finished)
        return item

    def check_ws_origin(websocket: WebSocket) -> bool:
        return websocket.headers.get("origin") in origins or websocket.headers.get("origin") is None

    @application.websocket("/ws/widgets")
    async def widget_stream(websocket: WebSocket):
        feed = application.state.events.widgets
        if not check_ws_origin(websocket) or len(feed.subscribers) >= 32:
            await websocket.close(code=1008)
            return
        query = websocket.query_params
        if query.get('kind') not in {'goal','total','recent','activity'}:
            await websocket.close(code=1008)
            return
        try:
            key = widget_key(query.get('kind'), query.get('id'), query.get('currency'))
        except ValueError:
            await websocket.close(code=1008)
            return
        queue = feed.subscribe(key)
        try:
            await websocket.accept()
            await forward_events(websocket, queue)
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            feed.subscribers.pop(queue, None)

    async def forward_events(websocket, queue, transform=None):
        # OBS may unload a hidden source. Release its slot on disconnect even
        # when no alerts or goals change during the heartbeat interval.
        receiver = asyncio.create_task(websocket.receive())
        message = asyncio.create_task(queue.get())
        try:
            while True:
                ready, _ = await asyncio.wait((receiver, message), timeout=20, return_when=asyncio.FIRST_COMPLETED)
                if receiver in ready:
                    if receiver.result()['type'] == 'websocket.disconnect':
                        return
                    receiver = asyncio.create_task(websocket.receive())
                if message in ready:
                    frame = message.result()
                    await websocket.send_json(transform(frame) if transform else frame)
                    message = asyncio.create_task(queue.get())
                elif not ready:
                    await websocket.send_json({'type': 'ping'})
        finally:
            receiver.cancel()
            message.cancel()
            # The ASGI server can cancel the socket handler during disconnect.
            # Finish both child tasks before releasing its subscription.
            with anyio.CancelScope(shield=True):
                await asyncio.gather(receiver, message, return_exceptions=True)

    @application.websocket("/ws/events")
    async def event_stream(websocket: WebSocket):
        if not check_ws_origin(websocket) or len(application.state.events.queues) >= 32:
            await websocket.close(code=1008)
            return
        queue: asyncio.Queue = asyncio.Queue(maxsize=50)
        application.state.events.queues.add(queue)
        atomic = websocket.query_params.get('delivery') == '2'
        if atomic:
            application.state.events.atomic_queues.add(queue)
        try:
            await websocket.accept()
            from .overlay_artwork import OverlayArtwork
            art = OverlayArtwork().encode if atomic and websocket.query_params.get('art') == '1' else None
            scene = application.state.obs.policy()
            active = application.state.events.active_delivery() if atomic else None
            greeting = {"type": "connected", "version": 2 if atomic else 1,
                                       "queue_paused": application.state.live_queue.settings.paused,
                                       "queue_muted": application.state.live_queue.muted,
                                       "scene_paused": scene["paused"],
                                       **({'avatar_interactions_enabled': avatar_interaction_settings(store()).enabled} if atomic else {}),
                                       **({'active_delivery': active} if active else {})}
            await websocket.send_json(art(greeting) if art else greeting)
            if application.state.obs.settings.enabled:
                await websocket.send_json({'type': 'scene_policy', **scene})
            await forward_events(websocket, queue, art)
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            application.state.events.atomic_queues.discard(queue)
            application.state.events.queues.discard(queue)

    @application.websocket("/ws/stream")
    async def pcm_stream(websocket: WebSocket):
        if not check_ws_origin(websocket) or application.state.stream_connections >= 8:
            await websocket.close(code=1008)
            return
        application.state.stream_connections += 1
        try:
            await websocket.accept()
        except BaseException:
            application.state.stream_connections -= 1
            raise
        disconnected = asyncio.Event()
        requests: asyncio.Queue = asyncio.Queue(maxsize=1)

        async def read_requests():
            try:
                while True:
                    message = await websocket.receive()
                    if message["type"] == "websocket.disconnect":
                        return
                    raw = message.get("text")
                    if raw is None:
                        await websocket.close(code=1003, reason="Speech requests must be JSON text.")
                        return
                    if len(raw.encode("utf-8")) > 16384:
                        await websocket.close(code=1009)
                        return
                    if requests.full():
                        await websocket.close(code=1008, reason="Wait for the current speech request to finish.")
                        return
                    requests.put_nowait(raw)
            except (WebSocketDisconnect, RuntimeError):
                pass
            finally:
                disconnected.set()

        async def forward(payload: SynthesisRequest, cancelled: threading.Event):
            with operation(store(), 'speech', 'Streaming speech') as identifier:
                get_observer(store()).update(identifier, status='queued', stage='Waiting for the speech engine', progress=None)
                return await run_forward(payload, cancelled)

        async def run_forward(payload: SynthesisRequest, cancelled: threading.Event):
            from .fish_assets import CHECKPOINT_ID

            try:
                async with speech_admission(application.state) as turn:
                    if payload.segments is not None:
                        get_observer(store()).finish(current_operation_id(), 'failed', details={'reason_code': 'unsupported_stream_segments'})
                        await websocket.send_json({'type': 'error', 'message': 'The PCM stream supports one reference and one continuous passage per request. Use the speech generation API for multiple speech styles.'})
                        return
                    async with private_fish_turn(turn, cancelled, enabled=payload.checkpoint_id == CHECKPOINT_ID) as expired:
                        succeeded = await send_native_stream(websocket, application.state.engine, payload.model_dump(exclude_none=True), cancelled)
                    if expired is not None and expired.is_set():
                        await websocket.send_json({'type': 'error', 'message': FISH_PRIVATE_TIMEOUT})
                        succeeded = False
                    if succeeded is False:
                        get_observer(store()).finish(current_operation_id(), 'failed')
            except SpeechTrainingBusy:
                get_observer(store()).finish(current_operation_id(), 'failed', details={'reason_code': 'training_busy'})
                await websocket.send_json({"type": "error", "message": "Voice training is using the speech engine. Try streaming again after training."})
            finally:
                cancelled.set()

        reader = asyncio.create_task(read_requests())
        disconnect_wait = asyncio.create_task(disconnected.wait())
        transfer = None
        cancelled = None
        next_request = None
        try:
            while not disconnected.is_set():
                next_request = asyncio.create_task(requests.get())
                done, _ = await asyncio.wait((next_request, disconnect_wait), return_when=asyncio.FIRST_COMPLETED)
                if disconnect_wait in done:
                    next_request.cancel()
                    await asyncio.gather(next_request, return_exceptions=True)
                    break
                try:
                    request_data = json.loads(next_request.result())
                    payload = with_saved_checkpoint(SynthesisRequest.model_validate(request_data))
                except (ValueError, TypeError):
                    await websocket.send_json({"type": "error", "message": "Enter a valid speech request with text, a reference voice, and a checkpoint."})
                    continue
                await websocket.send_json({"type": "status", "status": "generating"})
                cancelled = threading.Event()
                transfer = spawn(forward(payload, cancelled))
                done, _ = await asyncio.wait((transfer, disconnect_wait), return_when=asyncio.FIRST_COMPLETED)
                if disconnect_wait in done:
                    cancelled.set()
                    transfer.cancel()
                    await asyncio.gather(transfer, return_exceptions=True)
                    break
                transfer.result()
                transfer = None
        except (WebSocketDisconnect, RuntimeError, asyncio.CancelledError):
            pass
        finally:
            # ASGI servers/test clients may cancel the surrounding AnyIO scope
            # immediately after a peer closes. Cleanup must outlive that scope
            # so the native worker cannot be abandoned while owning the engine.
            with anyio.CancelScope(shield=True):
                if cancelled:
                    cancelled.set()
                if transfer and not transfer.done():
                    if not transfer.cancelling():
                        transfer.cancel()
                    await asyncio.shield(asyncio.gather(transfer, return_exceptions=True))
                if next_request and not next_request.done():
                    next_request.cancel()
                    await asyncio.gather(next_request, return_exceptions=True)
                reader.cancel()
                disconnect_wait.cancel()
                await asyncio.gather(reader, disconnect_wait, return_exceptions=True)
                application.state.stream_connections -= 1
    application.include_router(observability_router)
    application.include_router(diagnostics_router)
    application.include_router(integrations_router)
    application.include_router(donation_webhooks_router)
    application.include_router(stream_intelligence_router)
    application.include_router(obs_router)
    application.include_router(playback_router)
    application.include_router(training_data_router)
    application.include_router(training_evaluation_router)
    application.include_router(alignment_router)
    application.include_router(streamer_router)
    application.include_router(processing_router)
    application.include_router(model_memory_router)
    application.include_router(speech_optimizations_router)
    from .openvino_trial import router as openvino_trial_router
    application.include_router(openvino_trial_router)
    application.include_router(catalog_verification_router)
    application.include_router(model_links_router)
    application.include_router(donation_analysis_router)
    application.include_router(seven_tv_router)
    application.include_router(live_queue_router)
    application.include_router(lyv_bridge.router)
    application.include_router(live_audio_router)
    application.include_router(alert_sounds_router)
    application.include_router(background_router)
    application.include_router(chat_router)
    from .chat_vulkan_runtime import router as chat_vulkan_router
    application.include_router(chat_vulkan_router)
    application.include_router(channel_knowledge_router)
    application.include_router(persona_assistance_router)
    application.include_router(chat_imports_router)
    application.include_router(chat_actions_router)
    application.include_router(chat_triggers_router)
    application.include_router(speech_expression_router)
    application.include_router(expressive_speech_router)
    application.include_router(reference_details_router)
    application.include_router(sandbox_router)
    from .guest_room import router as guest_room_router
    application.include_router(guest_room_router)
    from .obs_audio_mixer import router as obs_audio_mixer_router
    from .live_captions import router as live_captions_router
    from .producer_draw import router as producer_draw_router
    from .camera_studio import router as camera_studio_router
    from .phone_camera import router as phone_camera_router
    from .production_replay import router as production_replay_router
    from .production_source_record import router as production_source_record_router
    application.include_router(obs_audio_mixer_router)
    application.include_router(live_captions_router)
    application.include_router(producer_draw_router)
    application.include_router(camera_studio_router)
    application.include_router(phone_camera_router)
    from .viewer_highlights import router as viewer_highlights_router
    for route in viewer_highlights_router.routes:
        if 'GET' in route.methods:
            application.router.routes.append(route)
    application.include_router(production_replay_router)
    application.include_router(production_source_record_router)
    application.include_router(processing_presets_router)
    application.include_router(voice_import_router)
    application.include_router(voice_package_router)
    application.include_router(audio_review_router)
    from .studio import router as studio_router
    application.include_router(studio_router)
    from .studio_video import router as studio_video_router
    from .studio_clip_farm import router as studio_clip_farm_router
    from .studio_clip_vod import router as studio_clip_vod_router
    from .studio_clip_archive import router as studio_clip_archive_router
    from .studio_clip_channels import router as studio_clip_channels_router
    from .studio_clip_youtube import router as studio_clip_youtube_router
    from .studio_clip_watch import router as studio_clip_watch_router
    from .studio_clip_outbox import router as studio_clip_outbox_router
    from .studio_clip_week import router as studio_clip_week_router
    from .studio_youtube_publisher import router as studio_youtube_router
    from .studio_clip_preview import router as studio_clip_preview_router
    from .studio_clip_chat import router as studio_clip_chat_router
    from .studio_finish import router as studio_finish_router
    from .studio_scene_plan import router as studio_scene_plan_router
    from .studio_episode_delivery import router as studio_episode_delivery_router
    from .studio_episode_review import router as studio_episode_review_router
    from .episode_capture import router as episode_capture_router
    from .studio_versions import router as studio_versions_router
    from .studio_obs import router as studio_obs_router
    from .studio_voice_command import router as studio_voice_command_router
    from .studio_platforms import router as studio_platform_router
    from .studio_edit_brief import router as studio_edit_brief_router
    application.include_router(studio_video_router)
    application.include_router(studio_clip_farm_router)
    application.include_router(studio_clip_vod_router)
    application.include_router(studio_clip_archive_router)
    application.include_router(studio_clip_channels_router)
    application.include_router(studio_clip_youtube_router)
    application.include_router(studio_clip_watch_router)
    application.include_router(studio_clip_outbox_router)
    application.include_router(studio_clip_week_router)
    application.include_router(studio_youtube_router)
    application.include_router(studio_clip_preview_router)
    application.include_router(studio_clip_chat_router)
    application.include_router(studio_finish_router)
    application.include_router(studio_scene_plan_router)
    application.include_router(studio_episode_delivery_router)
    application.include_router(studio_episode_review_router)
    application.include_router(episode_capture_router)
    application.include_router(studio_versions_router)
    application.include_router(studio_obs_router)
    from .show_highlights import router as show_highlights_router
    application.include_router(show_highlights_router)
    application.include_router(studio_voice_command_router)
    application.include_router(studio_platform_router)
    application.include_router(studio_edit_brief_router)
    from .studio_cue_cache import router as studio_cue_cache_router
    application.include_router(studio_cue_cache_router)
    from .launchpad_twitch import router as launchpad_twitch_router
    application.include_router(launchpad_twitch_router)
    # Existing desktop buttons can capture OBS replays without mounting the LAN remote.
    from .launchpad_network import run_tile as run_desktop_tile
    application.add_api_route("/api/launchpad/run/{tile_id}", run_desktop_tile, methods=["POST"])
    from .kick_chat import router as kick_chat_router
    from .youtube_chat import router as youtube_chat_router
    from .chatbot_live import router as chatbot_live_router
    from .avatar_interactions import router as avatar_interactions_router
    from .avatar_interactions import settings as avatar_interaction_settings
    from .facecast_output import router as facecast_output_router
    from .facecast_tracking import FacecastTrackingRelay, router as facecast_tracking_router
    from .facecast_v2_effect_assets import router as facecast_v2_effect_assets_router
    from .facecast_game import FacecastGame, router as facecast_game_router
    for stream_chat_router in (kick_chat_router, youtube_chat_router, chatbot_live_router, avatar_interactions_router):
        application.include_router(stream_chat_router)
    application.include_router(facecast_output_router)
    application.state.facecast_tracking = FacecastTrackingRelay()
    application.state.facecast_v2_tracking = FacecastTrackingRelay()
    application.include_router(facecast_tracking_router)
    application.include_router(facecast_v2_effect_assets_router)
    application.include_router(facecast_game_router)
    application.include_router(extensions_router)
    application.include_router(akustia_router)
    application.include_router(revoice_router)
    application.include_router(revoice_batch_router)
    application.include_router(revoice_timeline_router)
    application.include_router(revoice_timeline_audio_tools_router)
    application.include_router(revoice_timeline_exchange_router)
    application.include_router(revoice_timeline_workflow_router)
    from .applications import mount_applications
    mount_applications(application)
    return application


app = create_app()

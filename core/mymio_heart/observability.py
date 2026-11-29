"""Workspace-owned, bounded diagnostics. Reading status never loads a model."""
from __future__ import annotations

import asyncio
from collections import OrderedDict, deque
from contextlib import contextmanager
from contextvars import ContextVar
from copy import deepcopy
from datetime import datetime, timezone
from itertools import islice
import json
import math
from pathlib import Path
import re
import threading
import time
from typing import Literal
import uuid

import anyio
from fastapi import APIRouter, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict

from .observability_history import HistoryStore

router = APIRouter(prefix='/api/observability', tags=['Local diagnostics'])
SETTINGS_KEY = 'observability_settings'
DEFAULT_SETTINGS = {'show_live_logs': False, 'record_history': True}
LEVELS = ('debug', 'info', 'warning', 'error')
STATUSES = ('queued', 'running', 'complete', 'failed', 'cancelled')
TERMINAL = frozenset(('complete', 'failed', 'cancelled'))
MAX_EVENTS = 2000
MAX_OPERATIONS = 200
MAX_HISTORY_BYTES = 8 * 1024 * 1024
MAX_EVENT_BYTES = 8192
MAX_PENDING_HISTORY = 256
HISTORY_BATCH_SIZE = 32
HISTORY_RETRY_SECONDS = 3
MAX_SUBSCRIBERS = 64
STREAM_HEARTBEAT_SECONDS = 15
WS_SEND_TIMEOUT_SECONDS = 5
_UNSET = object()
_active_observer: ContextVar[object | None] = ContextVar('mymio_observer', default=None)
_active_operation: ContextVar[str | None] = ContextVar('mymio_operation', default=None)
_operation_owner: ContextVar[object | None] = ContextVar('mymio_operation_owner', default=None)
_SENSITIVE_KEY = re.compile(r'password|secret|credential|authorization|cookie|api.?key|access.?token|refresh.?token|'
    r'prompt|transcript|script|content|message|reply|donation|audio|voice|file.?path|directory|(^|_)path($|_)|(^|_)root($|_)', re.I)
_SAFE_STRING_KEYS = frozenset(('model_id', 'model_ids', 'model_name', 'checkpoint_id', 'operation_id', 'operation_label', 'job_id',
    'request_id', 'trace_id', 'provider', 'engine', 'runtime', 'device', 'mode', 'precision', 'status', 'stage',
    'kind', 'scope', 'progress_basis', 'error_type', 'exception_type', 'code', 'reason_code', 'module', 'version',
    'requested_device', 'effective_device', 'requested_mode', 'selected_mode', 'cpu_mode', 'format', 'source',
    'method', 'http_method', 'route', 'route_name', 'backend', 'provider_state', 'connection_state', 'runtime_version', 'language', 'language_id',
    'queue_priority', 'worker_transition'))
_SAFE_METRIC_KEYS = frozenset(('prompt_tokens', 'completion_tokens', 'prompt_seconds', 'prompt_ms',
    'audio_seconds', 'audio_samples', 'audio_bytes', 'voice_count', 'reference_count'))
_PATH = re.compile(r'(?:[A-Za-z]:[\\/]|\\\\)[^\s\"\'<>]*|(?<![\w:])/[A-Za-z0-9_.-][^\s\"\'<>]*')
_URL = re.compile(r'https?://\S+', re.I)
_CREDENTIAL = re.compile(r'\bbearer\s+\S+|\b(?:password|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization)\s*[:=]\s*(?:(?:bearer|basic)\s+)?(?:"[^"\r\n]*"|\'[^\'\r\n]*\'|\S+)', re.I)


def _utc_now():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def _safe_text(value, limit=240):
    if not isinstance(value, str):
        return ''
    # JSON permits escaped lone surrogates; a malformed legacy record must
    # not prevent UTF-8 history migration or later safe live events.
    value = value[:4096].encode('utf-8', errors='replace').decode('utf-8')
    value = _CREDENTIAL.sub('[redacted]', value)
    value = _URL.sub('[url]', value)
    value = _PATH.sub(lambda match: match.group() if match.group().startswith(('/api/', '/ws/')) else '[path]', value)
    return re.sub(r'\s+', ' ', ''.join(char if ord(char) >= 32 else ' ' for char in value)).strip()[:limit]


def _slug(value, default='system', limit=64):
    if not isinstance(value, str):
        return default
    return re.sub(r'[^a-zA-Z0-9_.:-]', '_', _safe_text(value, 256))[:limit] or default


def sanitize_details(details):
    """Keep bounded metrics/enums, never prompts, credentials or native objects."""
    budget = [96]

    def clean(value, key='', depth=0):
        budget[0] -= 1
        if budget[0] < 0 or depth > 3:
            return _UNSET
        if value is None or isinstance(value, bool):
            return value
        if isinstance(value, int):
            return value if value.bit_length() <= 64 else _UNSET
        if isinstance(value, float):
            return value if math.isfinite(value) else _UNSET
        if isinstance(value, str):
            return _safe_text(value, 160) if key in _SAFE_STRING_KEYS else _UNSET
        if isinstance(value, dict):
            result = {}
            for name, item in islice(value.items(), 24):
                if (not isinstance(name, str) or len(name) > 64
                        or _SENSITIVE_KEY.search(name) and name not in _SAFE_METRIC_KEYS):
                    continue
                if not re.fullmatch(r'[A-Za-z0-9_.-]+', name):
                    continue
                item = clean(item, name, depth + 1)
                if item is not _UNSET:
                    result[name] = item
            return result
        if isinstance(value, (list, tuple)):
            result = [clean(item, key, depth + 1) for item in value[:8]]
            return [item for item in result if item is not _UNSET]
        return _UNSET

    result = clean(details) if isinstance(details, dict) else {}
    while result and len(json.dumps(result, ensure_ascii=False).encode('utf-8')) > 4096:
        result.pop(next(reversed(result)))
    return result


class LogSettings(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    show_live_logs: bool = False
    record_history: bool = True


class _Subscription:
    def __init__(self, loop, capacity, operations_only):
        self.loop, self.signal = loop, asyncio.Event()
        self.queue = deque(maxlen=capacity)
        self.operations_only = operations_only
        self.pending = False
        self.dropped = 0
        self.closed = False


class Observer:
    def __init__(self, store, *, event_capacity=MAX_EVENTS, subscriber_capacity=128,
                 max_history_bytes=MAX_HISTORY_BYTES, background_history=False):
        self.store = store
        self.root = Path(store.root).resolve()
        self.history_path = self.root / 'logs' / 'observability.jsonl'
        self.backup_path = self.root / 'logs' / 'observability.1.jsonl'
        self.database_path = self.root / 'logs' / 'observability.sqlite3'
        self._history = None
        self._history_unavailable = False
        self._max_history_bytes = max(MAX_EVENT_BYTES, min(MAX_HISTORY_BYTES, max_history_bytes))
        self._file_bytes = max(MAX_EVENT_BYTES, min(MAX_HISTORY_BYTES, max_history_bytes) // 2)
        self._lock = threading.RLock()
        self._history_ready = threading.Condition(self._lock) if background_history else None
        self._history_pending = deque()
        self._history_worker = None
        self._history_retry_at = 0.0
        self._history_overflow = False
        self._settings_guard = threading.Lock()
        self._events = deque(maxlen=max(1, min(MAX_EVENTS, event_capacity)))
        self._unsaved_ids = set()
        self._operations = OrderedDict()
        self._subscribers = set()
        self._subscriber_capacity = max(1, min(128, subscriber_capacity))
        self.closed = False
        self._history_failed = False
        with store.lock:
            saved = store.data.get(SETTINGS_KEY)
            self._settings = {key: saved[key] if isinstance(saved, dict) and type(saved.get(key)) is bool else default
                              for key, default in DEFAULT_SETTINGS.items()}
        loaded = {}

        def legacy_rows(*, strict=True):
            # The history store checks its atomic migration marker before
            # consuming this generator, so subsequent boots never parse the
            # legacy files again. Original files stay untouched.
            for path in (self.backup_path, self.history_path):
                for event in self._decode_history(self._read_history_blob(path, strict=strict), tail_only=False):
                    loaded[event['id']] = event
            yield from loaded.values()

        self._last_id = 0
        if any(path.exists() for path in (self.database_path, self.backup_path, self.history_path)):
            try:
                history = self._ensure_history()
                history.import_legacy(legacy_rows())
                loaded = {event['id']: event for event in history.latest(self._events.maxlen)}
                self._last_id = history.bounds()[1] or 0
            except Exception as error:
                self._history_unavailable = True
                if self._history is not None:
                    try:
                        self._history.close()
                    except Exception:
                        pass
                self._history = None
                # A failed database/import still leaves readable legacy rows
                # available in the bounded live ring for this session.
                for _ in legacy_rows(strict=False):
                    pass
                self._last_id = max(loaded, default=0)
                history_error = error
            else:
                history_error = None
        else:
            history_error = None
        self._events.extend(loaded[key] for key in sorted(loaded)[-self._events.maxlen:])
        if history_error is not None:
            self._unsaved_ids.update(event['id'] for event in self._events)
        if history_error is not None:
            self._history_failure(history_error)

    def _inside_workspace(self, path):
        return path.resolve().is_relative_to(self.root)

    def _read_history_blob(self, path, *, strict=False):
        try:
            if not self._inside_workspace(path):
                return b''
            with path.open('rb') as source:
                source.seek(0, 2)
                start = max(0, source.tell() - self._file_bytes)
                source.seek(start)
                if start:
                    source.readline()
                return source.read(self._file_bytes)
        except FileNotFoundError:
            return b''
        except OSError:
            if strict:
                raise
            return b''

    def _decode_history(self, blob, *, tail_only=True):
        events = deque(maxlen=self._events.maxlen if tail_only else None)
        for line in blob.splitlines():
            if len(line) > MAX_EVENT_BYTES:
                continue
            try:
                event = json.loads(line)
                if (not isinstance(event, dict) or type(event.get('id')) is not int or not 0 < event['id'] < 2 ** 53
                        or event.get('level') not in LEVELS or not isinstance(event.get('timestamp'), str)):
                    continue
                timestamp = datetime.fromisoformat(event['timestamp'].replace('Z', '+00:00'))
                timestamp = timestamp.replace(tzinfo=timezone.utc) if timestamp.tzinfo is None else timestamp
                events.append({'id': event['id'], 'timestamp': timestamp.astimezone(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z'),
                    'level': event['level'], 'category': _slug(event.get('category', 'system')), 'event': _slug(event.get('event', 'message')),
                    'message': _safe_text(event.get('message', '')), 'operation_id': self._valid_id(event.get('operation_id')),
                    'details': sanitize_details(event.get('details'))})
            except (ValueError, TypeError, UnicodeError):
                continue
        return events

    def _load_history(self, path):
        return self._decode_history(self._read_history_blob(path))

    @staticmethod
    def _valid_id(value):
        return value if isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_.:-]{1,100}', value) else None

    def settings(self):
        with self._lock:
            return dict(self._settings)

    def set_settings(self, changes):
        # Footer visibility has no effect on collection. record_history only
        # controls disk writes; existing files and the live RAM ring remain.
        # Store-owned workflows can emit while holding their atomic metadata
        # lock. Never hold the observer lock while waiting for that Store lock.
        # A separate guard serializes writers, including partial preference PUTs.
        with self._settings_guard:
            changes = LogSettings.model_validate({**self.settings(), **changes}).model_dump()
            with self.store.lock:
                previous, existed = self.store.data.get(SETTINGS_KEY), SETTINGS_KEY in self.store.data
                try:
                    self.store.data[SETTINGS_KEY] = changes
                    self.store.save()
                except Exception as error:
                    if existed:
                        self.store.data[SETTINGS_KEY] = previous
                    else:
                        self.store.data.pop(SETTINGS_KEY, None)
                    raise HTTPException(503, 'Log preferences could not be saved. Your previous choices are kept.') from error
            with self._lock:
                self._settings = changes
            return dict(changes)

    def _wake(self, subscriber):
        if subscriber.pending:
            return
        subscriber.pending = True
        try:
            subscriber.loop.call_soon_threadsafe(subscriber.signal.set)
        except RuntimeError:
            subscriber.closed = True

    def _publish(self, kind, data):
        for subscriber in tuple(self._subscribers):
            if subscriber.closed or (kind == 'log' and subscriber.operations_only):
                continue
            if len(subscriber.queue) == subscriber.queue.maxlen:
                subscriber.dropped += 1
            subscriber.queue.append({'type': kind, 'data': data})
            self._wake(subscriber)

    def _append(self, level, category, event, message, operation_id, details):
        self._last_id = max(self._last_id + 1, time.time_ns() // 1000)
        value = {'id': self._last_id, 'timestamp': _utc_now(), 'level': level, 'category': _slug(category),
                 'event': _slug(event), 'message': _safe_text(message), 'operation_id': self._valid_id(operation_id),
                 'details': sanitize_details(details)}
        if len(self._events) == self._events.maxlen:
            self._unsaved_ids.discard(self._events[0]['id'])
        self._events.append(value)
        self._unsaved_ids.add(value['id'])
        self._publish('log', value)
        return value

    def _write(self, event):
        self._ensure_history().append(event)

    def _commit_history_batch(self, events):
        with self._lock:
            history = self._ensure_history()
        history.import_events(events)

    def _write_pending_history(self):
        while True:
            with self._history_ready:
                self._history_ready.wait_for(lambda: self.closed or self._history_pending)
                count = min(HISTORY_BATCH_SIZE, len(self._history_pending))
                if not count:
                    return
                batch = [self._history_pending.popleft() for _ in range(count)]
                self._history_overflow = False
            try:
                self._commit_history_batch(batch)
            except Exception as error:
                with self._lock:
                    self._history_retry_at = time.monotonic() + HISTORY_RETRY_SECONDS
                    self._history_pending.clear()
                    if not self.closed:
                        self._history_failure(error)
            else:
                with self._lock:
                    self._unsaved_ids.difference_update(event['id'] for event in batch)
                    self._history_failed = False

    def _queue_history(self, event):
        if time.monotonic() < self._history_retry_at:
            return
        if len(self._history_pending) >= MAX_PENDING_HISTORY:
            if not self._history_overflow:
                self._history_overflow = True
                self._append('warning', 'system', 'history_buffer_full',
                    'The log history buffer is full. Some events are available only in live diagnostics.', None, None)
            return
        if self._history_worker is None:
            worker = threading.Thread(target=self._write_pending_history, name='mymio-log-history', daemon=True)
            try:
                worker.start()
            except RuntimeError as error:
                self._history_retry_at = time.monotonic() + HISTORY_RETRY_SECONDS
                self._history_failure(error)
                return
            self._history_worker = worker
        self._history_pending.append(event)
        self._history_ready.notify()

    def _ensure_history(self):
        if self._history_unavailable:
            raise OSError('History is unavailable until Heart restarts.')
        if not self._inside_workspace(self.database_path):
            raise OSError('The history path is outside the workspace.')
        if self._history is None:
            self._history = HistoryStore(self.root, max_history_bytes=self._max_history_bytes)
        return self._history

    def _history_failure(self, error):
        if not self._history_failed:
            self._history_failed = True
            self._append('warning', 'system', 'history_write_failed',
                'Log history is unavailable. Live diagnostics continue.', None,
                {'error_type': type(error).__name__})

    def emit(self, *, level='info', category='system', event='message', message='', operation_id=None, details=None):
        with self._lock:
            if self.closed:
                return None
            if operation_id is None and _active_observer.get() is self:
                operation_id = current_operation_id()
            operation_id = self._valid_id(operation_id)
            active = self._operations.get(operation_id)
            if active is not None:
                extras = details if isinstance(details, dict) else {}
                details = {'operation_label': active['label'], 'stage': active['stage'], 'status': active['status'], **extras}
                details['operation_label'] = active['label']
                if event.startswith('operation_') or event == 'stage_changed':
                    details['status'] = active['status']
            value = self._append(level if level in LEVELS else 'info', category, event, message, operation_id, details)
            if self._settings['record_history'] and self._history_ready is not None:
                self._queue_history(value)
            elif self._settings['record_history']:
                try:
                    self._write(value)
                    self._unsaved_ids.discard(value['id'])
                    self._history_failed = False
                except Exception as error:
                    self._history_failure(error)
            return deepcopy(value)

    def events(self, *, after_id=None, before_id=None, limit=100, level=None, category=None, search=None):
        limit = max(1, min(200, limit))

        def matching(rows):
            return [event for event in rows if (after_id is None or event['id'] > after_id)
                and (before_id is None or event['id'] < before_id) and (not level or event['level'] == level)
                and (not category or event['category'] == category)
                and (not search or search.casefold() in json.dumps(event, ensure_ascii=False).casefold())]

        with self._lock:
            rows, history = list(self._events), self._history
            pending = [event for event in rows if event['id'] in self._unsaved_ids]
        # Indexed history reads must not hold the observer lock: a filtered
        # history view cannot delay live progress publication or settings.
        saved = {'events': [], 'oldest_id': None, 'latest_id': None, 'has_more': False}
        if history is not None:
            try:
                saved = history.query(after_id=after_id, before_id=before_id, limit=limit,
                                      level=level, category=category, search=search)
                # The live ring can briefly outlive disk retention. Such rows
                # are still available, just like events captured while saving
                # is off, and must agree with the advertised window bounds.
                pending_ids = {event['id'] for event in pending}
                pending.extend(event for event in rows if event['id'] not in pending_ids
                               and (saved['oldest_id'] is None or event['id'] < saved['oldest_id']))
            except Exception as error:
                with self._lock:
                    if not self.closed:
                        self._history_failure(error)
                    rows = list(self._events)
                pending = rows
        else:
            pending = rows
        merged = {event['id']: event for event in saved['events']}
        merged.update((event['id'], event) for event in matching(pending))
        matches = [merged[key] for key in sorted(merged)]
        oldest = min((value for value in (saved['oldest_id'], rows[0]['id'] if rows else None) if value is not None), default=None)
        latest = max((value for value in (saved['latest_id'], rows[-1]['id'] if rows else None) if value is not None), default=None)
        selected = matches[:limit] if after_id is not None else matches[-limit:]
        return {'events': deepcopy(selected), 'oldest_id': oldest, 'latest_id': latest,
                'has_more': saved['has_more'] or len(matches) > limit}

    def _snapshot(self, value):
        result = {key: deepcopy(item) for key, item in value.items() if not key.startswith('_')}
        end = value.get('_finished', time.monotonic())
        result['elapsed_seconds'] = round(max(0.0, end - value['_started']), 3)
        result['remaining_percent'] = None if result['progress'] is None else round(100 - result['progress'], 2)
        return result

    def operations(self):
        with self._lock:
            return [self._snapshot(value) for value in reversed(self._operations.values())]

    def operation_snapshot(self, operation_id):
        with self._lock:
            value = self._operations.get(operation_id)
            return self._snapshot(value) if value is not None else None

    def has_operation(self, operation_id):
        with self._lock:
            return operation_id in self._operations

    def start(self, kind, label, operation_id=None, *, status='running', stage=None, progress=None,
              progress_basis='unknown', details=None):
        identifier = self._valid_id(operation_id) or uuid.uuid4().hex
        with self._lock:
            if self.closed:
                return identifier
            existing = self._operations.get(identifier)
            if existing and existing['status'] not in TERMINAL:
                self.update(identifier, status=status, stage=stage, progress=progress, progress_basis=progress_basis, details=details)
                return identifier
            while len(self._operations) >= MAX_OPERATIONS:
                old = next((key for key, value in self._operations.items() if value['status'] in TERMINAL), next(iter(self._operations)))
                self._operations.pop(old)
            self._operations[identifier] = {'id': identifier, 'kind': _slug(kind), 'label': _safe_text(label, 120),
                'status': status if status in ('queued', 'running') else 'running', 'stage': _safe_text(stage or ('Queued' if status == 'queued' else 'Starting'), 120),
                'progress': None, 'progress_basis': 'unknown', 'eta_seconds': None, 'updated_at': _utc_now(),
                'details': sanitize_details(details), '_started': time.monotonic()}
            self.update(identifier, progress=progress, progress_basis=progress_basis)
            self.emit(category=kind, event='operation_queued' if status == 'queued' else 'operation_started',
                      message=label, operation_id=identifier, details=details)
            return identifier

    def update(self, operation_id, *, stage=None, progress=_UNSET, progress_basis=None, eta_seconds=_UNSET,
               status=None, message=None, details=None):
        with self._lock:
            value = self._operations.get(operation_id)
            if self.closed or value is None or value['status'] in TERMINAL:
                return None
            stage_changed = stage is not None and _safe_text(stage, 120) != value['stage']
            if stage_changed:
                value.update(stage=_safe_text(stage, 120), progress=None, progress_basis='unknown', eta_seconds=None, details={})
            if status in ('queued', 'running'):
                value['status'] = status
            if progress is None or (type(progress) in (int, float) and 0 <= progress <= 100 and math.isfinite(progress)):
                value['progress'] = float(progress) if progress is not None else None
            if progress_basis == 'diffusion_steps':
                progress_basis = 'steps'
            if progress_basis in ('steps', 'items', 'bytes', 'unknown'):
                value['progress_basis'] = progress_basis
            if eta_seconds is None or (type(eta_seconds) in (int, float) and 0 <= eta_seconds <= 2 ** 63 - 1 and math.isfinite(eta_seconds)):
                value['eta_seconds'] = float(eta_seconds) if eta_seconds is not None else None
            if details is not None:
                value['details'] = sanitize_details(details)
            value['updated_at'] = _utc_now()
            snapshot = self._snapshot(value)
            self._publish('operation', snapshot)
            if stage_changed:
                self.emit(level='debug', category=value['kind'], event='stage_changed',
                          message=message or value['stage'], operation_id=operation_id, details=value['details'])
            return snapshot

    def finish(self, operation_id, status='complete', *, message=None, details=None):
        with self._lock:
            value = self._operations.get(operation_id)
            if self.closed or value is None or value['status'] in TERMINAL:
                return None
            status = status if status in TERMINAL else 'complete'
            value.update(status=status, updated_at=_utc_now(), _finished=time.monotonic(), eta_seconds=None)
            if status == 'complete':
                value.update(progress=100.0, eta_seconds=0.0)
            if details is not None:
                value['details'] = sanitize_details({**value['details'], **sanitize_details(details)})
            snapshot = self._snapshot(value)
            self._publish('operation', snapshot)
            event_details = {'elapsed_seconds': snapshot['elapsed_seconds'], **value['details']}
            event_details['elapsed_seconds'] = snapshot['elapsed_seconds']
            self.emit(level='error' if status == 'failed' else 'warning' if status == 'cancelled' else 'info',
                      category=value['kind'], event='operation_' + status, message=message or value['label'],
                      operation_id=operation_id, details=event_details)
            return snapshot

    def _gap(self, reason, after_id, **extra):
        return {'reason': reason, 'requested_after_id': after_id,
                'oldest_available_id': self._events[0]['id'] if self._events else None,
                'latest_id': self._events[-1]['id'] if self._events else None, **extra}

    def subscribe(self, after_id=None, *, operations_only=False):
        with self._lock:
            if self.closed:
                raise HTTPException(503, 'Diagnostics are stopping. Reconnect when Heart is running.')
            if len(self._subscribers) >= MAX_SUBSCRIBERS:
                raise HTTPException(429, 'Too many live log viewers are connected. Close an unused viewer and retry.')
            subscriber = _Subscription(asyncio.get_running_loop(), self._subscriber_capacity, operations_only)
            self._subscribers.add(subscriber)
            if operations_only:
                return subscriber, [], None, self.operations()
            rows, gap = list(self._events), None
            if after_id is None:
                replay = rows[-200:]
            elif rows and after_id > rows[-1]['id']:
                gap, replay = self._gap('cursor_ahead', after_id), rows[-200:]
            else:
                if rows and after_id < rows[0]['id']:
                    gap = self._gap('history_gap', after_id)
                replay = [event for event in rows if event['id'] > after_id]
            return subscriber, deepcopy(replay), gap, self.operations()

    def poll(self, subscriber, after_id=None):
        with self._lock:
            rows = list(subscriber.queue)
            subscriber.queue.clear()
            gap = self._gap('slow_subscriber', after_id, dropped_count=subscriber.dropped) if subscriber.dropped else None
            subscriber.dropped = 0
            subscriber.pending = False
            return rows, gap, subscriber.closed or self.closed

    def unsubscribe(self, subscriber):
        with self._lock:
            self._subscribers.discard(subscriber)
            subscriber.closed = True
            self._wake(subscriber)

    def close(self):
        with self._lock:
            if self.closed:
                return
            self.closed = True
            for subscriber in self._subscribers:
                subscriber.closed = True
                self._wake(subscriber)
            self._subscribers.clear()
            worker = self._history_worker
            if worker is not None:
                self._history_ready.notify_all()
        if worker is not None:
            worker.join()
        with self._lock:
            history, self._history = self._history, None
        if history is not None:
            try:
                history.close()
            except Exception:
                # Shutdown must still release the rest of Heart's resources.
                pass


class _NoopObserver:
    closed = False

    def emit(self, **kwargs):
        return None

    def start(self, kind, label, operation_id=None, **kwargs):
        return Observer._valid_id(operation_id) or uuid.uuid4().hex

    def update(self, operation_id, **kwargs):
        return None

    def finish(self, operation_id, status='complete', **kwargs):
        return None

    def has_operation(self, operation_id):
        return False

    def settings(self):
        return dict(DEFAULT_SETTINGS)

    def operations(self):
        return []

    def operation_snapshot(self, operation_id):
        return None

    def events(self, **kwargs):
        return {'events': [], 'oldest_id': None, 'latest_id': None, 'has_more': False}

    def close(self):
        pass


_NOOP = _NoopObserver()


def _owner(store):
    return getattr(store, 'runtime_owner', store)


def get_observer(store):
    observer = getattr(_owner(store), '_observability', None)
    return observer if isinstance(observer, Observer) else _NOOP


def current_observer():
    return _active_observer.get()


def current_operation_id():
    return _active_operation.get()


@contextmanager
def observer_scope(observer):
    token = _active_observer.set(observer)
    foreign = token.old_value is not observer
    operation_token = _active_operation.set(None) if foreign else None
    owner_token = _operation_owner.set(None) if foreign else None
    try:
        yield observer
    finally:
        if owner_token is not None:
            _operation_owner.reset(owner_token)
        if operation_token is not None:
            _active_operation.reset(operation_token)
        _active_observer.reset(token)


@contextmanager
def operation(store, kind, label, operation_id=None):
    observer, owner = get_observer(store), _owner(store)
    inherited = (operation_id is None and current_observer() is observer and _operation_owner.get() is owner
                 and current_operation_id() is not None)
    identifier = current_operation_id() if inherited else observer.start(kind, label, operation_id)
    with observer_scope(observer):
        operation_token = _active_operation.set(identifier)
        owner_token = _operation_owner.set(owner)
        try:
            yield identifier
        except BaseException as error:
            if not inherited:
                cancelled = isinstance(error, (asyncio.CancelledError, GeneratorExit)) or getattr(error, '_mymio_cancelled', False) is True
                observer.finish(identifier, 'cancelled' if cancelled else 'failed',
                                details={'error_type': type(error).__name__})
            raise
        else:
            if not inherited:
                observer.finish(identifier)
        finally:
            _operation_owner.reset(owner_token)
            _active_operation.reset(operation_token)


def observe(store, **kwargs):
    return get_observer(store).emit(**kwargs)


def _observer(request):
    observer = get_observer(request.app.state.store)
    if not isinstance(observer, Observer):
        raise HTTPException(503, 'Diagnostics are not ready. Restart Heart to reconnect.')
    return observer


@router.get('/events')
async def get_events(request: Request, after_id: int | None = Query(None, ge=0),
                     before_id: int | None = Query(None, ge=0), limit: int = Query(100, ge=1, le=200),
                     level: Literal['debug', 'info', 'warning', 'error'] | None = None,
                     category: str | None = Query(None, max_length=64), search: str | None = Query(None, max_length=120)):
    return await asyncio.to_thread(_observer(request).events, after_id=after_id, before_id=before_id,
                                   limit=limit, level=level, category=category, search=search)


@router.get('/operations')
async def get_operations(request: Request):
    return {'operations': _observer(request).operations()}


@router.get('/settings')
async def get_settings(request: Request):
    return _observer(request).settings()


@router.put('/settings')
async def put_settings(payload: LogSettings, request: Request):
    return await asyncio.to_thread(_observer(request).set_settings, payload.model_dump(include=payload.model_fields_set))


def _sse(kind, data, identifier=None):
    return (f'id: {identifier}\n' if identifier is not None else '') + f'event: {kind}\ndata: ' + json.dumps(data, ensure_ascii=False, separators=(',', ':')) + '\n\n'


@router.get('/stream')
async def stream(request: Request, after_id: int | None = Query(None, ge=0)):
    """Read-only compatibility transport; new clients use /ws."""
    observer = _observer(request)
    header = request.headers.get('last-event-id', '')
    if header.isdecimal() and len(header) <= 20:
        after_id = max(after_id or 0, int(header))
    subscriber, replay, gap, operations = observer.subscribe(after_id)

    async def generate():
        cursor = after_id
        try:
            if gap:
                yield _sse('gap', gap)
            for event in replay:
                cursor = event['id']
                yield _sse('log', event, cursor)
            yield _sse('operations', {'operations': operations})
            while not await request.is_disconnected():
                subscriber.signal.clear()
                records, skipped, closed = observer.poll(subscriber, cursor)
                if skipped:
                    yield _sse('gap', skipped)
                for record in records:
                    identifier = record['data']['id'] if record['type'] == 'log' else None
                    if identifier is not None:
                        cursor = identifier
                    yield _sse(record['type'], record['data'], identifier)
                if closed:
                    break
                if records:
                    continue
                try:
                    await asyncio.wait_for(subscriber.signal.wait(), timeout=STREAM_HEARTBEAT_SECONDS)
                except asyncio.TimeoutError:
                    yield ': heartbeat\n\n'
                    yield _sse('operations', {'operations': observer.operations()})
        finally:
            observer.unsubscribe(subscriber)

    return StreamingResponse(generate(), media_type='text/event-stream',
                             headers={'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no'})


@router.websocket('/ws')
async def websocket_stream(websocket: WebSocket):
    """Read-only log/progress packets, with bounded demand-owned live work.

    Host validation is shared with the application's TrustedHostMiddleware.
    The app supplies the same exact Origin allowlist used by its other routes.
    No viewer can change settings or run work through this socket.
    """
    origin = websocket.headers.get('origin')
    allowed = getattr(websocket.app.state, 'allowed_origins', ())
    if origin is not None and origin not in allowed:
        await websocket.close(code=1008)
        return
    raw_cursor = websocket.query_params.get('after_id')
    if raw_cursor is not None and not re.fullmatch(r'[0-9]{1,20}', raw_cursor):
        await websocket.close(code=1008)
        return
    cursor = int(raw_cursor) if raw_cursor is not None else None
    operations_only = websocket.query_params.get('mode') == 'operations'
    observer = get_observer(websocket.app.state.store)
    if not isinstance(observer, Observer):
        await websocket.close(code=1013)
        return
    subscriber, tasks = None, []

    async def send(kind, data):
        await asyncio.wait_for(websocket.send_json({'type': kind, 'data': data}), timeout=WS_SEND_TIMEOUT_SECONDS)

    async def publish(replay, gap, operations):
        nonlocal cursor
        if gap:
            await send('gap', gap)
        for event in replay:
            cursor = event['id']
            await send('log', event)
        await send('operations', {'operations': operations})
        while True:
            subscriber.signal.clear()
            records, skipped, closed = observer.poll(subscriber, cursor)
            if skipped and operations_only:
                await send('operations', {'operations': observer.operations()})
                records = []
            elif skipped:
                await send('gap', skipped)
            for record in records:
                if record['type'] == 'log':
                    cursor = record['data']['id']
                await send(record['type'], record['data'])
            if closed:
                await websocket.close(code=1001)
                return
            if records:
                continue
            try:
                await asyncio.wait_for(subscriber.signal.wait(), timeout=STREAM_HEARTBEAT_SECONDS)
            except asyncio.TimeoutError:
                # An elapsed-time update is a snapshot, never an invented
                # completion percentage or a persisted heartbeat log event.
                await send('operations', {'operations': observer.operations()})

    async def receive_disconnect():
        message = await websocket.receive()
        if message['type'] != 'websocket.disconnect':
            await websocket.close(code=1008)

    try:
        try:
            subscriber, replay, gap, operations = observer.subscribe(cursor, operations_only=operations_only)
        except HTTPException:
            await websocket.close(code=1013)
            return
        await websocket.accept()
        tasks = [asyncio.create_task(publish(replay, gap, operations), name='mymio-observability-send'),
                 asyncio.create_task(receive_disconnect(), name='mymio-observability-receive')]
        completed, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in completed:
            task.result()
    except (WebSocketDisconnect, RuntimeError, asyncio.CancelledError):
        pass
    except asyncio.TimeoutError:
        try:
            await asyncio.wait_for(websocket.close(code=1013), timeout=1)
        except (RuntimeError, asyncio.TimeoutError):
            pass
    finally:
        # A peer close may cancel the surrounding ASGI scope before our read
        # task observes its disconnect. Still reap both demand-owned tasks.
        with anyio.CancelScope(shield=True):
            if subscriber is not None:
                observer.unsubscribe(subscriber)
            for task in tasks:
                if not task.done():
                    task.cancel()
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)

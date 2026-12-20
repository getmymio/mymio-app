"""Optional, local media-element receipts for one designated OBS Browser Source."""
import asyncio
import logging
import secrets
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, Header, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

router = APIRouter(prefix="/api/live/playback", tags=["OBS playback"])
SETTING = "obs_playback_source"
MAX_RECEIPTS = 200
logger = logging.getLogger(__name__)


class SourceSetting(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool


class Receipt(BaseModel):
    model_config = ConfigDict(extra="forbid")
    alert_id: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,80}$")
    delivery: str = Field(min_length=1, max_length=48)
    instance: str = Field(pattern=r"^[a-f0-9-]{36}$")
    sequence: int = Field(ge=1, le=65535)
    state: Literal["blocked", "playing", "ended", "failed"]
    muted: bool
    reason: Literal['expired','stalled','media_error','interrupted'] | None = None
    intro_skipped: bool = False


class Attempt(BaseModel):
    alert_id: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,80}$")
    delivery: str = Field(min_length=1, max_length=48)


def source_config(store):
    value = store.data.get(SETTING)
    if isinstance(value, dict) and isinstance(value.get("token"), str) and isinstance(value.get("version"), str):
        return value
    return {}


def _settings_result(config, response):
    response.headers["Cache-Control"] = "no-store"
    return {"enabled": bool(config), "source_token": config.get("token")}


@router.get("/source")
def get_source(request: Request, response: Response):
    return _settings_result(source_config(request.app.state.store), response)


@router.put("/source")
def set_source(payload: SourceSetting, request: Request, response: Response):
    store = request.app.state.store
    with store.lock:
        previous = source_config(store)
        if payload.enabled == bool(previous):
            return _settings_result(previous, response)
        config = {"token": secrets.token_hex(24), "version": secrets.token_hex(8)} if payload.enabled else {}
        store.data[SETTING] = config
        try:
            store.save()
        except OSError as error:
            store.data[SETTING] = previous
            raise HTTPException(503, "Playback settings could not be saved. Check workspace storage and try again.") from error
    return _settings_result(config, response)


def receipt_file(store):
    return store.root / "obs-playback.sqlite3"


def operator_receipts(store, items):
    if not any(item.get("_playback_source") for item in items) or not receipt_file(store).is_file():
        return {}
    try:
        with closing(sqlite3.connect(receipt_file(store), timeout=.25)) as connection:
            columns = {row[1] for row in connection.execute('PRAGMA table_info(receipts)')}
            extras = 'reason,intro_skipped' if 'intro_skipped' in columns else 'NULL,0'
            return {(identifier, delivery): {"state": state, "muted": bool(muted), "at": at,
                    **({'reason': reason} if reason else {}), **({'intro_skipped': True} if intro else {})}
                    for identifier, delivery, state, muted, at, reason, intro in connection.execute(
                        f"SELECT alert_id,delivery,state,muted,at,{extras} FROM receipts")}
    except sqlite3.Error:
        # Playback reporting is optional. A busy disk must never stall Live.
        return {}


@router.post("/receipts", status_code=204)
async def record_receipt(payload: Receipt, request: Request, authorization: str = Header(default="")):
    state = request.app.state
    if not hasattr(state, 'playback_receipt_lock'):
        state.playback_receipt_lock = asyncio.Lock()
    # Publish receipt changes in the same order as the persisted state transitions.
    async with state.playback_receipt_lock:
        item = await asyncio.to_thread(_record_receipt, payload, state, authorization)
        if item is not None:
            for name in ('live_captions', 'obs_audio_mixer'):
                observer = getattr(state, name, None)
                if observer is not None:
                    try:
                        observer.observe_playback(payload, item)
                    except Exception:
                        logger.exception('A local OBS playback observer failed: %s', name)
            runner = getattr(state, 'live_interactions', None)
            if runner is not None and payload.state == 'ended' and not payload.muted:
                from .live_supporter import is_test_donation

                if not is_test_donation(item) and not item.get('_launchpad_replay'):
                    runner.offer('speech_end', key=f'speech:{payload.alert_id}:{payload.delivery}',
                                 actor=item.get('user') or 'Viewer', amount=item.get('amount') or 0,
                                 currency=item.get('currency') or '', platform=item.get('source') or '')
    return Response(status_code=204)


def _record_receipt(payload, state, authorization):
    store = state.store
    with store.lock:
        config = source_config(store)
        token = config.get("token")
        if not token or not secrets.compare_digest(authorization.encode(), f"Bearer {token}".encode()):
            raise HTTPException(403, "This Browser Source is not paired for playback confirmations.")
        item = state.live_queue.find(payload.alert_id)
        if (not item or item.get("_playback_source") != config["version"] or item.get("delivered_at") != payload.delivery
                or item.get("audio_status") != "ready" or item.get("status") not in ("delivering", "delivered")):
            raise HTTPException(409, "This playback confirmation does not match a retained voice delivery.")
        item = dict(item)
    # Keep the receipt transaction off the event loop and independent of metadata.json.
    try:
        with closing(sqlite3.connect(receipt_file(store), timeout=1)) as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute("""CREATE TABLE IF NOT EXISTS receipts (
                alert_id TEXT NOT NULL, delivery TEXT NOT NULL, instance TEXT NOT NULL, seq INTEGER NOT NULL,
                state TEXT NOT NULL, muted INTEGER NOT NULL, at TEXT NOT NULL, reason TEXT,
                intro_skipped INTEGER NOT NULL DEFAULT 0, UNIQUE(alert_id,delivery))""")
            if 'intro_skipped' not in {row[1] for row in connection.execute("PRAGMA table_info(receipts)")}:
                connection.execute("ALTER TABLE receipts ADD COLUMN reason TEXT")
                connection.execute("ALTER TABLE receipts ADD COLUMN intro_skipped INTEGER NOT NULL DEFAULT 0")
            result = connection.execute("""INSERT INTO receipts(alert_id,delivery,instance,seq,state,muted,at,reason,intro_skipped)
                VALUES (?,?,?,?,?,?,?,?,?)
                ON CONFLICT(alert_id,delivery) DO UPDATE SET instance=excluded.instance, seq=excluded.seq,
                state=excluded.state, muted=excluded.muted, at=excluded.at, reason=excluded.reason,
                intro_skipped=MAX(receipts.intro_skipped,excluded.intro_skipped)
                WHERE state NOT IN ('ended','failed') AND (
                    (instance=excluded.instance AND seq<excluded.seq)
                    OR (instance<>excluded.instance AND state='blocked' AND excluded.state IN ('playing','failed')))""",
                (payload.alert_id, payload.delivery, payload.instance, payload.sequence, payload.state,
                 int(payload.muted), datetime.now(timezone.utc).isoformat(), payload.reason, int(payload.intro_skipped)))
            connection.execute("DELETE FROM receipts WHERE rowid IN (SELECT rowid FROM receipts ORDER BY rowid DESC LIMIT -1 OFFSET ?)", (MAX_RECEIPTS,))
    except sqlite3.Error as error:
        raise HTTPException(503, "Playback confirmation could not be saved.") from error
    return item if result.rowcount else None


@router.post("/resume")
def may_resume(payload: Attempt, request: Request, authorization: str = Header(default="")):
    """A refreshed paired source can recover only an eligible, unstarted voice."""
    store = request.app.state.store
    with store.lock:
        config = source_config(store)
        if not config or not secrets.compare_digest(authorization.encode(), f"Bearer {config['token']}".encode()):
            raise HTTPException(403, "This Browser Source is not paired.")
        item = request.app.state.live_queue.find(payload.alert_id)
        if (not item or item.get('_playback_source') != config['version'] or item.get('delivered_at') != payload.delivery
                or item.get('status') != 'delivering' or item.get('delivery_phase') != 'displaying'
                or datetime.fromisoformat(item['expires_at']) <= datetime.now(timezone.utc)):
            return {'play': False}
    if receipt_file(store).is_file():
        try:
            with closing(sqlite3.connect(receipt_file(store), timeout=.25)) as db:
                row = db.execute("SELECT state FROM receipts WHERE alert_id=? AND delivery=?",
                                 (payload.alert_id, payload.delivery)).fetchone()
                if row and row[0] != 'blocked':
                    return {'play': False}
        except sqlite3.Error as error:
            raise HTTPException(503, "Playback history could not be checked.") from error
    return {'play': True}

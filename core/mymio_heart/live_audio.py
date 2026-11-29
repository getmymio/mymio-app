"""Ownership and retention for newly generated Live speech in the shared audio directory."""
import re
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from time import time

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel

router = APIRouter(prefix="/api/live/audio-library", tags=["Generated alert audio"])


def _database(store):
    connection = sqlite3.connect(store.root / "live-audio.sqlite3", timeout=2)
    connection.row_factory = sqlite3.Row
    connection.execute("""CREATE TABLE IF NOT EXISTS clips (
        audio_id TEXT PRIMARY KEY, alert_id TEXT NOT NULL, created REAL NOT NULL,
        kept INTEGER NOT NULL DEFAULT 0, sender TEXT NOT NULL)""")
    connection.execute("CREATE INDEX IF NOT EXISTS clips_created ON clips(kept, created)")
    return connection


def owned_render_id(result):
    identifier = result.get("id") if result else None
    if isinstance(identifier, str) and re.fullmatch("[0-9a-f]{32}", identifier) and result.get("audio_url") == f"/api/audio/{identifier}.wav":
        return identifier
    return None


def register_render(store, alert_id, result, sender=""):
    identifier = owned_render_id(result)
    if identifier and store.file("audio", identifier, "wav").is_file():
        with closing(_database(store)) as db, db:
            db.execute("INSERT OR IGNORE INTO clips(audio_id,alert_id,created,sender) VALUES(?,?,?,?)",
                       (identifier, alert_id, time(), sender[:100]))
        return identifier
    return None


def discard_unpublished(store, result):
    identifier = owned_render_id(result)
    if identifier:
        store.file("audio", identifier, "wav").unlink(missing_ok=True)


def expire_clips(store, days, now=None, *, still_active=None):
    if not days or not (store.root / "live-audio.sqlite3").is_file():
        return 0
    expired = 0
    cutoff = (time() if now is None else now) - days * 86400
    after = (float('-inf'), '')
    with closing(_database(store)) as db:
        while still_active is None or still_active():
            # Serialize keep/release and expiry for one page at a time. Advance
            # past locked WAVs so later expired clips can be removed today.
            with db:
                db.execute("BEGIN IMMEDIATE")
                rows = db.execute("""SELECT audio_id, created FROM clips WHERE kept=0 AND created<?
                    AND (created,audio_id)>(?,?) ORDER BY created,audio_id LIMIT 100""", (cutoff, *after)).fetchall()
                if not rows:
                    break
                for row in rows:
                    identifier = row['audio_id']
                    try:
                        store.file("audio", identifier, "wav").unlink(missing_ok=True)
                    except OSError:
                        continue
                    db.execute("DELETE FROM clips WHERE audio_id=?", (identifier,))
                    expired += 1
                after = rows[-1]['created'], rows[-1]['audio_id']
            if len(rows) < 100:
                break
    return expired


def _row(row):
    identifier = row['audio_id']
    return {'id': identifier, 'alert_id': row['alert_id'], 'sender': row['sender'], 'audio_url': f'/api/audio/{identifier}.wav',
            'kept': bool(row['kept']), 'created_at': datetime.fromtimestamp(row['created'], timezone.utc).isoformat()}


class KeepClip(BaseModel):
    kept: bool


@router.get("")
def list_audio(request: Request, offset: int = Query(default=0, ge=0)):
    store = request.app.state.store
    if not (store.root / "live-audio.sqlite3").is_file():
        return {"items": [], "has_more": False}
    with closing(_database(store)) as db:
        rows = db.execute("SELECT * FROM clips ORDER BY created DESC, audio_id LIMIT 21 OFFSET ?", (offset,)).fetchall()
    return {"items": [_row(row) for row in rows[:20]], "has_more": len(rows) > 20}


@router.put("/{identifier}")
def keep_audio(identifier: str, payload: KeepClip, request: Request):
    store = request.app.state.store
    with closing(_database(store)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT * FROM clips WHERE audio_id=?", (identifier,)).fetchone()
        if row is None or not store.file("audio", identifier, "wav").is_file():
            raise HTTPException(404, "This alert recording has expired or its file was removed.")
        db.execute("UPDATE clips SET kept=? WHERE audio_id=?", (int(payload.kept), identifier))
        return {**_row(row), "kept": payload.kept}

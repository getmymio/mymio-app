"""Named, immutable cuts of a Studio recording. Versions reference the original media."""
import json
import re
import sqlite3
from contextlib import closing, contextmanager
from datetime import datetime, timezone

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, JsonValue, field_validator

from .studio_video import get_source

router = APIRouter(prefix="/api/studio/video/sources/{source_id}/versions", tags=["studio"])
MAX_DRAFT_BYTES = 12 * 1024 * 1024


class SaveVersion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=80)
    draft: dict[str, JsonValue]

    @field_validator("name", mode="before")
    @classmethod
    def trim_name(cls, value):
        return value.strip() if isinstance(value, str) else value


def read_saved_draft(raw):
    draft = json.loads(raw)
    # Early versions trimmed every JSON string, including the spaces separating
    # Whisper words. Only restore spacing when the original line matches exactly.
    tracks = draft.get("otherTracks")
    for track in [draft, *(tracks.values() if isinstance(tracks, dict) else ())]:
        cues = track.get("cues") if isinstance(track, dict) else None
        if not isinstance(cues, list):
            continue
        for cue in cues:
            if not isinstance(cue, dict):
                continue
            words = cue.get("words")
            line = cue.get("editedFrom", cue.get("text"))
            if not isinstance(line, str) or not isinstance(words, list) or not words:
                continue
            tokens = [w.get("text") if isinstance(w, dict) else None for w in words]
            if not all(isinstance(t, str) and t and t == t.strip() for t in tokens):
                continue
            line = line.strip()
            if "".join(tokens) == line:
                continue
            cursor, restored = 0, []
            for token in tokens:
                start = cursor
                while cursor < len(line) and line[cursor].isspace():
                    cursor += 1
                if not line.startswith(token, cursor):
                    break
                cursor += len(token)
                restored.append(line[start:cursor])
            if len(restored) == len(words) and cursor == len(line):
                for word, text in zip(words, restored):
                    word["text"] = text
    return draft


def version_db(request, source_id):
    folder, _ = get_source(request.app.state.store, source_id)
    return folder / "versions.sqlite3"


def valid_version(version_id):
    if not re.fullmatch(r"[0-9a-f]{32}", version_id):
        raise HTTPException(404, "This saved version could not be found.")


@contextmanager
def connect_versions(path):
    try:
        with closing(sqlite3.connect(path)) as conn, conn:
            yield conn
    except sqlite3.OperationalError as error:
        code = getattr(error, "sqlite_errorcode", 0) & 0xff
        if code == sqlite3.SQLITE_FULL:
            raise HTTPException(507, "The disk is full. Free some space and save this version again.") from error
        if code in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            raise HTTPException(409, "The version library is busy. Try again in a moment.") from error
        raise HTTPException(503, "Studio could not open this recording’s version library. Check local storage and retry.") from error


def summary(row):
    return dict(zip(("id", "name", "created_at", "cuts", "duration", "format"), row))


META = "id, name, created_at, cuts, duration, format"


@router.get("")
def versions(source_id: str, request: Request):
    path = version_db(request, source_id)
    if not path.exists():
        return {"versions": []}
    with connect_versions(path) as conn:
        # A second request can see the new database before its first table is committed.
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='versions'").fetchone():
            return {"versions": []}
        return {"versions": [summary(row) for row in conn.execute(
            f"SELECT {META} FROM versions ORDER BY created_at DESC, id DESC")]}


@router.put("/{version_id}")
def save_version(source_id: str, version_id: str, body: SaveVersion, request: Request):
    valid_version(version_id)
    path = version_db(request, source_id)
    draft = body.draft
    if draft.get("sourceId") != source_id or draft.get("pending") is not None:
        raise HTTPException(400, "Finish the current task and save a version of the open recording.")
    cuts = draft.get("cuts")
    frame = draft.get("format")
    if not isinstance(cuts, list) or len(cuts) > 180 or frame not in ("source", "square", "vertical", "landscape", "channel_pair"):
        raise HTTPException(400, "Studio could not read this edit. Reopen the recording and try again.")
    duration = 0.
    for cut in cuts:
        if not isinstance(cut, dict) or any(type(cut.get(k)) not in (int, float) for k in ("start", "end")) or not 0 <= cut["start"] < cut["end"]:
            raise HTTPException(400, "A cut has invalid timestamps. Check its in and out points.")
        duration += cut["end"] - cut["start"]
    try:
        data = json.dumps(draft, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    except ValueError:
        raise HTTPException(400, "Studio could not read the times in this edit.")
    if len(data.encode("utf-8")) > MAX_DRAFT_BYTES:
        raise HTTPException(413, "This edit has too much transcript data for one saved version.")
    created = datetime.now(timezone.utc).isoformat()
    with connect_versions(path) as conn:
        conn.execute("""CREATE TABLE IF NOT EXISTS versions (
            id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, created_at TEXT NOT NULL,
            cuts INTEGER NOT NULL, duration REAL NOT NULL, format TEXT NOT NULL, draft TEXT NOT NULL)""")
        conn.execute("BEGIN IMMEDIATE")
        existing = conn.execute(f"SELECT {META},draft FROM versions WHERE id=?", (version_id,)).fetchone()
        if existing:
            if existing[1] != body.name or (json.loads(existing[-1]) != draft and read_saved_draft(existing[-1]) != draft):
                raise HTTPException(409, "This version has already been saved. Save the changes under a new name.")
            return summary(existing[:-1])
        row = (version_id, body.name, created, len(cuts), duration, frame)
        try:
            conn.execute("INSERT INTO versions VALUES (?,?,?,?,?,?,?)", (*row, data))
        except sqlite3.IntegrityError:
            raise HTTPException(409, "That version name is already in use for this recording. Choose another name.")
        return summary(row)


@router.get("/{version_id}")
def read_version(source_id: str, version_id: str, request: Request):
    valid_version(version_id)
    path = version_db(request, source_id)
    if path.is_file():
        with connect_versions(path) as conn:
            row = conn.execute(f"SELECT {META},draft FROM versions WHERE id=?", (version_id,)).fetchone()
            if row:
                return {**summary(row[:-1]), "draft": read_saved_draft(row[-1])}
    raise HTTPException(404, "This version is no longer saved. Refresh the version list.")


@router.delete("/{version_id}")
def delete_version(source_id: str, version_id: str, request: Request):
    valid_version(version_id)
    path = version_db(request, source_id)
    if path.is_file():
        with connect_versions(path) as conn:
            conn.execute("DELETE FROM versions WHERE id=?", (version_id,))
    return {"removed": True}

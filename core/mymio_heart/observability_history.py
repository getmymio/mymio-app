"""Bounded, indexed diagnostics history. No model imports or production migration.

The caller supplies sanitized event dictionaries. JSONL import is explicit and
never removes its source files. A clean store remains file-free until a write.
"""
from __future__ import annotations

from contextlib import contextmanager
from itertools import chain, islice
import json
from pathlib import Path
import sqlite3
import threading

MAX_HISTORY_BYTES = 8 * 1024 * 1024
MAX_ROWS = 50000
MAX_EVENT_BYTES = 8192
MAX_EVENT_ID = 2 ** 53 - 1
MAX_WAL_BYTES = 8 * 1024 * 1024
APPLICATION_ID = 0x4D594D4F
SCHEMA_VERSION = 1
_EMPTY = object()


class HistoryStore:
    def __init__(self, root, max_history_bytes=MAX_HISTORY_BYTES, *, max_rows=MAX_ROWS):
        if type(max_history_bytes) is not int or not 1 <= max_history_bytes <= MAX_HISTORY_BYTES:
            raise ValueError('History payload size must be between one byte and eight MiB.')
        if type(max_rows) is not int or not 1 <= max_rows <= MAX_ROWS:
            raise ValueError('History row count must be between one and 50,000.')
        self.root = Path(root).resolve()
        self.path = self.database_path = self.root / 'logs' / 'observability.sqlite3'
        self.max_history_bytes, self.max_rows = max_history_bytes, max_rows
        self._lock = threading.RLock()
        self._connection = None
        self._closed, self._writes = False, 0
        self._check_paths()

    def _check_paths(self):
        for path in (self.path.parent, self.path, Path(str(self.path) + '-wal'), Path(str(self.path) + '-shm')):
            if not path.resolve().is_relative_to(self.root):
                raise OSError('The diagnostics database path is outside its workspace.')

    @contextmanager
    def _transaction(self, connection):
        connection.execute('BEGIN IMMEDIATE')
        try:
            yield
        except BaseException:
            connection.rollback()
            raise
        else:
            connection.commit()

    def _open(self, *, create=False):
        if self._closed:
            raise sqlite3.ProgrammingError('The diagnostics history is closed.')
        if self._connection is not None:
            return self._connection
        self._check_paths()
        if not create and not self.path.exists():
            return None
        if create:
            self.path.parent.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(self.path, timeout=3, isolation_level=None, check_same_thread=False)
        try:
            connection.execute('PRAGMA busy_timeout=3000')
            application = connection.execute('PRAGMA application_id').fetchone()[0]
            version = connection.execute('PRAGMA user_version').fetchone()[0]
            tables = connection.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall()
            fresh = application == 0 and version == 0 and not tables
            if not fresh and (application != APPLICATION_ID or version != SCHEMA_VERSION):
                raise sqlite3.DatabaseError('The diagnostics database belongs to another schema or version.')
            if fresh:
                connection.execute('PRAGMA auto_vacuum=INCREMENTAL')
            if connection.execute('PRAGMA journal_mode=WAL').fetchone()[0].casefold() != 'wal':
                raise sqlite3.OperationalError('The diagnostics database could not enable WAL.')
            connection.execute('PRAGMA synchronous=NORMAL')
            connection.execute('PRAGMA wal_autocheckpoint=128')
            connection.execute('PRAGMA journal_size_limit=1048576')
            if fresh:
                with self._transaction(connection):
                    connection.execute('CREATE TABLE events (id INTEGER PRIMARY KEY, level TEXT NOT NULL, category TEXT NOT NULL, searchable TEXT NOT NULL, payload TEXT NOT NULL, payload_bytes INTEGER NOT NULL CHECK(payload_bytes >= 0))')
                    connection.execute('CREATE INDEX events_level_id ON events(level,id)')
                    connection.execute('CREATE INDEX events_category_id ON events(category,id)')
                    connection.execute('CREATE TABLE history_state (singleton INTEGER PRIMARY KEY CHECK(singleton=1), payload_bytes INTEGER NOT NULL CHECK(payload_bytes >= 0), row_count INTEGER NOT NULL CHECK(row_count >= 0), discarded_through_id INTEGER NOT NULL)')
                    connection.execute('INSERT INTO history_state VALUES (1,0,0,0)')
                    connection.execute('CREATE TABLE migrations (name TEXT PRIMARY KEY)')
                    connection.execute('CREATE TRIGGER history_insert AFTER INSERT ON events BEGIN UPDATE history_state SET payload_bytes=payload_bytes+NEW.payload_bytes,row_count=row_count+1 WHERE singleton=1; END')
                    connection.execute('CREATE TRIGGER history_delete AFTER DELETE ON events BEGIN UPDATE history_state SET payload_bytes=payload_bytes-OLD.payload_bytes,row_count=row_count-1 WHERE singleton=1; END')
                    connection.execute(f'PRAGMA application_id={APPLICATION_ID}')
                    connection.execute(f'PRAGMA user_version={SCHEMA_VERSION}')
            else:
                # Validate owned structure without rebuilding or deleting an
                # unknown/corrupt database. The observer can fall back to RAM.
                connection.execute('SELECT id,level,category,searchable,payload,payload_bytes FROM events LIMIT 0')
                connection.execute('SELECT name FROM migrations LIMIT 0')
                state = connection.execute('SELECT payload_bytes,row_count,discarded_through_id FROM history_state WHERE singleton=1').fetchone()
                actual = connection.execute('SELECT COALESCE(SUM(payload_bytes),0),COUNT(*) FROM events').fetchone()
                if state is None or tuple(state[:2]) != actual or state[2] < 0:
                    raise sqlite3.DatabaseError('The diagnostics history accounting is inconsistent.')
            self._connection = connection
            size, count = connection.execute('SELECT payload_bytes,row_count FROM history_state WHERE singleton=1').fetchone()
            if size > self.max_history_bytes or count > self.max_rows:
                with self._transaction(connection):
                    self._retain(connection)
                self._maintenance(connection, force=True)
            return connection
        except BaseException:
            self._connection = None
            connection.close()
            raise

    @staticmethod
    def _row(event):
        if not isinstance(event, dict) or type(event.get('id')) is not int or not 0 < event['id'] <= MAX_EVENT_ID:
            raise ValueError('A history event needs a positive, JSON-safe immutable ID.')
        if event.get('level') not in ('debug', 'info', 'warning', 'error') or not isinstance(event.get('category'), str):
            raise ValueError('A history event needs a valid level and category.')
        payload = json.dumps(event, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
        encoded = payload.encode('utf-8')
        if len(encoded) > MAX_EVENT_BYTES:
            raise ValueError('A diagnostics history event is too large.')
        # Preserve the existing literal search semantics, including Unicode
        # casefolding and JSON punctuation. SQL LIKE wildcards are not used.
        searchable = json.dumps(event, ensure_ascii=False, allow_nan=False).casefold()
        return event['id'], event['level'], event['category'], searchable, payload, len(encoded), event['id']

    def _insert(self, connection, rows):
        return connection.executemany('INSERT OR IGNORE INTO events (id,level,category,searchable,payload,payload_bytes) SELECT ?,?,?,?,?,? WHERE ? > (SELECT discarded_through_id FROM history_state WHERE singleton=1)', rows).rowcount

    def _retain(self, connection):
        size, count = connection.execute('SELECT payload_bytes,row_count FROM history_state WHERE singleton=1').fetchone()
        if size <= self.max_history_bytes and count <= self.max_rows:
            return False
        removed_size = removed_count = cutoff = 0
        cursor = connection.execute('SELECT id,payload_bytes FROM events ORDER BY id')
        try:
            while size - removed_size > self.max_history_bytes or count - removed_count > self.max_rows:
                batch = cursor.fetchmany(256)
                if not batch:
                    raise sqlite3.DatabaseError('The diagnostics history retention accounting is inconsistent.')
                for identifier, payload_bytes in batch:
                    cutoff = identifier
                    removed_size += payload_bytes
                    removed_count += 1
                    if size - removed_size <= self.max_history_bytes and count - removed_count <= self.max_rows:
                        break
        finally:
            cursor.close()
        connection.execute('DELETE FROM events WHERE id<=?', (cutoff,))
        connection.execute('UPDATE history_state SET discarded_through_id=MAX(discarded_through_id,?) WHERE singleton=1', (cutoff,))
        return True

    def _wal_size(self):
        try:
            return Path(str(self.path) + '-wal').stat().st_size
        except FileNotFoundError:
            return 0

    def _wal_budget(self, connection):
        if self._wal_size() > MAX_WAL_BYTES:
            connection.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchall()
            if self._wal_size() > MAX_WAL_BYTES:
                raise sqlite3.OperationalError('A diagnostics history reader is preventing its bounded checkpoint.')

    def _maintenance(self, connection, *, force=False):
        self._writes += 1
        if force or self._writes % 64 == 0 or self._wal_size() > 2 * 1024 * 1024:
            # Free pages are also reused by later inserts; incremental vacuum
            # keeps an emptied/reduced budget from retaining a large old file.
            connection.execute('PRAGMA incremental_vacuum' if force else 'PRAGMA incremental_vacuum(128)').fetchall()
            connection.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchall()
            self._wal_budget(connection)

    def append(self, event):
        row = self._row(event)
        with self._lock:
            connection = self._open(create=True)
            self._wal_budget(connection)
            with self._transaction(connection):
                self._insert(connection, [row])
                self._retain(connection)
            self._maintenance(connection)

    def import_events(self, rows):
        """Explicit idempotent import, with bounded committed batches."""
        values, inserted = iter(rows), 0
        while batch := list(islice(values, 256)):
            encoded = [self._row(row) for row in batch]
            with self._lock:
                connection = self._open(create=True)
                self._wal_budget(connection)
                with self._transaction(connection):
                    inserted += self._insert(connection, encoded)
                    self._retain(connection)
                self._maintenance(connection)
        return inserted

    def import_legacy(self, rows, *, migration_key='jsonl-v1'):
        """Import legacy history once, atomically marking even expired rows.

        An existing marker is checked before consuming the iterable, so later
        restarts neither reparse JSONL nor resurrect rows retention removed.
        """
        if not isinstance(migration_key, str) or not 1 <= len(migration_key) <= 100:
            raise ValueError('The history migration key is invalid.')
        with self._lock:
            connection = self._open()
            if connection is not None and connection.execute('SELECT 1 FROM migrations WHERE name=?', (migration_key,)).fetchone():
                return 0
            values = iter(rows)
            first = next(values, _EMPTY)
            if first is _EMPTY and connection is None:
                return 0
            connection = self._open(create=True)
            self._wal_budget(connection)
            inserted = 0
            with self._transaction(connection):
                # A second connection may have completed the migration while
                # this instance waited for SQLite's writer ownership.
                if connection.execute('SELECT 1 FROM migrations WHERE name=?', (migration_key,)).fetchone():
                    return 0
                values = iter(()) if first is _EMPTY else chain((first,), values)
                while batch := list(islice(values, 256)):
                    inserted += self._insert(connection, [self._row(row) for row in batch])
                    self._retain(connection)
                connection.execute('INSERT INTO migrations VALUES (?)', (migration_key,))
            self._maintenance(connection, force=True)
            return inserted

    def bounds(self):
        with self._lock:
            connection = self._open()
            if connection is None:
                return None, None
            oldest = connection.execute('SELECT id FROM events ORDER BY id LIMIT 1').fetchone()
            latest = connection.execute('SELECT id FROM events ORDER BY id DESC LIMIT 1').fetchone()
            return (oldest[0] if oldest else None), (latest[0] if latest else None)

    @staticmethod
    def _limit(value, maximum):
        if type(value) is not int:
            raise ValueError('The history page limit must be an integer.')
        return max(1, min(maximum, value))

    def latest(self, limit=2000):
        limit = self._limit(limit, self.max_rows)
        with self._lock:
            connection = self._open()
            if connection is None:
                return []
            rows = connection.execute('SELECT payload FROM events ORDER BY id DESC LIMIT ?', (limit,)).fetchall()
            return [json.loads(row[0]) for row in reversed(rows)]

    def query(self, *, after_id=None, before_id=None, limit=100, level=None, category=None, search=None):
        limit = self._limit(limit, 200)
        clauses, parameters = [], []
        for cursor, lower in ((after_id, True), (before_id, False)):
            if cursor is None:
                continue
            if type(cursor) is not int:
                raise ValueError('History cursors must be integers.')
            if lower:
                if cursor >= MAX_EVENT_ID:
                    clauses.append('0')
                elif cursor >= 0:
                    clauses.append('id>?'); parameters.append(cursor)
            elif cursor <= 0:
                clauses.append('0')
            elif cursor <= MAX_EVENT_ID:
                clauses.append('id<?'); parameters.append(cursor)
            # Larger upper cursors include every valid event and need no SQL
            # binding, avoiding signed-64 overflow for valid API bigint input.
        if level:
            clauses.append('level=?'); parameters.append(level)
        if category:
            clauses.append('category=?'); parameters.append(category)
        if search:
            if not isinstance(search, str):
                raise ValueError('History search must be text.')
            clauses.append('instr(searchable,?)>0'); parameters.append(search.casefold())
        where = ' WHERE ' + ' AND '.join(clauses) if clauses else ''
        direction = 'ASC' if after_id is not None else 'DESC'
        with self._lock:
            connection = self._open()
            oldest, latest = self.bounds()
            if connection is None:
                return {'events': [], 'oldest_id': oldest, 'latest_id': latest, 'has_more': False}
            rows = connection.execute('SELECT payload FROM events' + where + f' ORDER BY id {direction} LIMIT ?', (*parameters, limit + 1)).fetchall()
            selected = rows[:limit] if after_id is not None else reversed(rows[:limit])
            return {'events': [json.loads(row[0]) for row in selected], 'oldest_id': oldest,
                    'latest_id': latest, 'has_more': len(rows) > limit}

    def close(self):
        with self._lock:
            connection, self._connection = self._connection, None
            self._closed = True
            if connection is not None:
                try:
                    self._maintenance(connection, force=True)
                except sqlite3.Error:
                    pass
                finally:
                    connection.close()

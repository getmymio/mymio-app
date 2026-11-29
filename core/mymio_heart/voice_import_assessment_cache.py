"""Manager-owned caching for GET explanations, never mutation authorization."""
from __future__ import annotations

from collections import OrderedDict
from concurrent.futures import Future
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import threading
from types import SimpleNamespace


class DetailAssessmentCache:
    """Share cold work and bound completed snapshots by count and JSON bytes.

    Call get() from an owned worker thread. Cached reads never wait for an
    unrelated cold computation. Mutation endpoints must call assess_import
    directly, which reopens and checks their actual audio files every time.
    """
    def __init__(self, store, owner, *, max_entries=12, max_bytes=8*1024*1024):
        self.store = store
        self.identity = (id(self), id(owner), id(store), os.path.normcase(str(store.root.resolve())))
        self.max_entries, self.max_bytes = max(0, max_entries), max(0, max_bytes)
        self._guard = threading.Lock()
        self._compute = threading.Semaphore(1)
        self._entries, self._pending = OrderedDict(), {}
        self._bytes = 0
        self.closed = False

    @property
    def entry_count(self):
        with self._guard:
            return len(self._entries)

    @property
    def size_bytes(self):
        with self._guard:
            return self._bytes

    @staticmethod
    def _paths(value):
        if isinstance(value, dict):
            for name, item in value.items():
                if (name == 'path' or name.endswith('_path')) and isinstance(item, str) and item:
                    yield item
                else:
                    yield from DetailAssessmentCache._paths(item)
        elif isinstance(value, list):
            for item in value:
                yield from DetailAssessmentCache._paths(item)

    def _stat(self, value, root=None):
        try:
            path = Path(value).resolve()
            name = os.path.normcase(str(path))
            # Invalid external candidate paths are never inspected. The fresh
            # assessor likewise rejects paths outside its owned import root.
            if not path.is_relative_to(root if root is not None else self.store.root.resolve()):
                return (name, 'outside_workspace')
            info = path.stat()
            return (name, 'present', info.st_dev, info.st_ino, info.st_mode,
                    info.st_size, info.st_mtime_ns, info.st_ctime_ns)
        except (OSError, ValueError, RuntimeError) as error:
            return (value, 'unavailable', type(error).__name__, getattr(error, 'errno', None))

    def _library_context(self):
        with self.store.lock:
            # _saved() needs only these two collections. A stable snapshot
            # avoids reading an in-progress library transaction during PCM work.
            associations = {key: deepcopy(self.store.data.get(key, [])) for key in ('references', 'profiles')}
        root = self.store.root.resolve()
        # One library snapshot per read batch. The memo exists only for this
        # request, so a later request still notices replaced/deleted audio.
        paths = {path: self._stat(path, root) for path in set(self._paths(associations))}
        return associations, root, paths

    def _context(self, record, library=None):
        associations, root, known_paths = library if library is not None else self._library_context()
        # Saved-reference projections are tied to the published bytes as well
        # as the analysis files. Deleting/replacing either invalidates a score.
        record_paths = set(self._paths(record))
        for path in record_paths:
            if path not in known_paths:
                known_paths[path] = self._stat(path, root)
        # Other imports inspected in the same batch do not become dependencies
        # of this one. This keeps the key identical to an individual GET.
        selected = set(self._paths(associations)) | record_paths
        paths = tuple(sorted((known_paths[path] for path in selected), key=lambda item: item[0]))
        encoded = json.dumps((self.identity, record, associations, paths), ensure_ascii=True,
                             sort_keys=True, separators=(',', ':'), allow_nan=False).encode('utf-8')
        return hashlib.sha256(encoded).hexdigest(), SimpleNamespace(root=self.store.root, data=associations)

    def _remember(self, key, import_id, value):
        size = len(json.dumps(value, ensure_ascii=True, separators=(',', ':'), allow_nan=False).encode('utf-8'))
        if not self.max_entries or size > self.max_bytes:
            return
        with self._guard:
            if self.closed:
                return
            old = self._entries.pop(key, None)
            if old:
                self._bytes -= old[2]
            self._entries[key] = (import_id, deepcopy(value), size)
            self._bytes += size
            while len(self._entries) > self.max_entries or self._bytes > self.max_bytes:
                _key, (_identifier, _value, removed) = self._entries.popitem(last=False)
                self._bytes -= removed

    def get(self, record):
        record = deepcopy(record)
        key, snapshot = self._context(record)
        return self._get(record, key, snapshot)

    def batch_reader(self):
        """Request-scoped GET reader sharing library copies and filesystem stats.

        Discard after the request. Cold computations still independently check
        their context again before caching; mutations never use this reader.
        """
        library = self._library_context()

        def read(record):
            record = deepcopy(record)
            key, snapshot = self._context(record, library)
            return self._get(record, key, snapshot)

        return read

    def _get(self, record, key, snapshot):
        from .voice_import_assessment import assess_import
        with self._guard:
            cached = self._entries.get(key)
            if cached is not None and not self.closed:
                self._entries.move_to_end(key)
                return deepcopy(cached[1])
            pending = self._pending.get(key)
            owner = pending is None
            if owner:
                pending = self._pending[key] = Future()
        if not owner:
            return deepcopy(pending.result())
        try:
            with self._compute:
                for attempt in range(2):
                    result = assess_import(snapshot, record)
                    current_key, current_snapshot = self._context(record)
                    if current_key == key:
                        self._remember(key, record['id'], result)
                        break
                    # Do not cache a snapshot whose files or library changed
                    # mid-check. Retry once with their latest state; continuous
                    # changes remain uncached and never authorize a mutation.
                    key, snapshot = current_key, current_snapshot
            pending.set_result(deepcopy(result))
            return deepcopy(result)
        except BaseException as error:
            pending.set_exception(error)
            raise
        finally:
            with self._guard:
                for pending_key, future in list(self._pending.items()):
                    if future is pending:
                        self._pending.pop(pending_key, None)

    def detached_profile(self, profile, reference):
        from .voice_import_completion import _detached, _receipt_path
        receipt = _receipt_path(self.store, profile['id'])
        paths = [reference.get('path'), reference.get('original_path'), str(receipt)]
        def version():
            return tuple(self._stat(p) for p in paths if p)
        before = version()
        key = hashlib.sha256(json.dumps(('detached', profile, reference, before),
            sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        with self._guard:
            cached = self._entries.get(key)
            if cached is not None:
                self._entries.move_to_end(key)
                return deepcopy(cached[1])
        item, _ = _detached(self.store, profile, reference)
        if before == version():
            self._remember(key, reference['provenance']['import_id'], item)
        return item

    def invalidate(self, import_id):
        with self._guard:
            for key, (identifier, _value, size) in list(self._entries.items()):
                if identifier == import_id:
                    self._entries.pop(key)
                    self._bytes -= size

    def close(self):
        with self._guard:
            self.closed = True
            self._entries.clear()
            self._bytes = 0

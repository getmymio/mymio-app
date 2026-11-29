"""Bounded, in-process verification receipts for immutable model assets."""
import hashlib
from collections import OrderedDict
from concurrent.futures import Future
from pathlib import Path
from threading import Lock


def sha256_file(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


class FileVerifier:
    def __init__(self, capacity=256):
        self.lock = Lock()
        self.receipts = OrderedDict()
        self.pending = {}
        self.capacity = capacity

    def matches(self, path, size, digest, hash_file=sha256_file):
        path = Path(path).resolve()
        try:
            before = path.stat()
            if before.st_size != size or not path.is_file():
                return False
            key = (path, size, before.st_ino, before.st_mtime_ns, before.st_ctime_ns, digest)
            with self.lock:
                if key in self.receipts:
                    self.receipts.move_to_end(key)
                    return self.receipts[key]
                pending = self.pending.get(key)
                owner = pending is None
                if owner:
                    self.pending[key] = pending = Future()
            if not owner:
                return pending.result()
            try:
                valid = hash_file(path) == digest
                after = path.stat()
                unchanged = (before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) == (
                    after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns)
                with self.lock:
                    if unchanged:
                        self.receipts[key] = valid
                        if len(self.receipts) > self.capacity:
                            self.receipts.popitem(last=False)
                pending.set_result(unchanged and valid)
                return pending.result()
            except BaseException as error:
                pending.set_exception(error)
                raise
            finally:
                with self.lock:
                    self.pending.pop(key, None)
        except OSError:
            return False

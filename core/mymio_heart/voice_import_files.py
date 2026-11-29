"""Atomic import metadata writes shared by Heart and its offline worker."""
import json
from pathlib import Path
import tempfile
import time


def atomic_json(path, value, *, indent=2):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', prefix=path.stem + '.',
                                        suffix='.tmp', dir=path.parent, delete=False) as stream:
            temporary = Path(stream.name)
            json.dump(value, stream, ensure_ascii=False, allow_nan=False, indent=indent)
        for attempt in range(5):
            try:
                temporary.replace(path)
                break
            except PermissionError as error:
                if getattr(error, 'winerror', None) not in (5, 32, 33) or attempt == 4:
                    raise
                time.sleep(.015*(2**attempt))
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)

"""Atomic metadata persistence. All user paths are generated IDs, never filenames."""
import json
import os
import re
import threading
import uuid
from pathlib import Path
from typing import Any
from .live_history_art import pack_history_images, restore_history_images

DEFAULT_DATA = Path(__file__).resolve().parents[2] / "data"


def new_id() -> str:
    return uuid.uuid4().hex


def safe_id(value: str) -> str:
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", value):
        raise ValueError("Invalid resource identifier.")
    return value


class Store:
    def __init__(self, root: Path | None = None):
        self.root = (root or Path(os.getenv("MYMIO_DATA_DIR") or DEFAULT_DATA)).resolve()
        self.lock = threading.RLock()
        for name in ("references", "audio", "checkpoints", "training"):
            (self.root / name).mkdir(parents=True, exist_ok=True)
        self.path = self.root / "metadata.json"
        if self.path.exists():
            self.data = restore_history_images(json.loads(self.path.read_text(encoding="utf-8")))
        else:
            self.data: dict[str, Any] = {"references": [], "checkpoints": [], "profiles": [], "jobs": [], "donations": [], "live_settings": {"patterns": [], "filter_mode": "scrub", "rules": [], "default_profile_id": None}}
        from .speech_migration import migrate_speech
        migrate_speech(self)
        # Policy 2 restores automatic acceleration after the earlier CPU-only
        # default. A CPU choice made under policy 2 is an intentional override.
        processing = self.data.get("processing_settings")
        devices = ("auto", "cpu", "cuda", "rocm", "xpu", "mps")
        if not isinstance(processing, dict) or processing.get("requested_device") not in devices:
            self.data["processing_settings"] = {"requested_device": "auto", "policy_version": 2}
        elif not isinstance(processing.get("policy_version"), int) or processing["policy_version"] < 2:
            selected = processing["requested_device"]
            self.data["processing_settings"] = {"requested_device": "auto" if selected == "cpu" else selected, "policy_version": 2}
        # A process restart cannot leave a job pretending to run.
        for job in self.data["jobs"]:
            if job["status"] in ("queued", "running"):
                job.update(status="failed", message="Mymio restarted before this task completed. You can retry.", progress=None)
        self.save()

    @property
    def processing_device(self) -> str:
        return self.data["processing_settings"]["requested_device"]

    def save(self) -> None:
        with self.lock:
            temporary = self.path.with_suffix(".tmp")
            temporary.write_text(json.dumps(pack_history_images(self.data), ensure_ascii=False, indent=2), encoding="utf-8")
            temporary.replace(self.path)

    def add(self, collection: str, item: dict) -> dict:
        with self.lock:
            items = self.data[collection]
            items.append(item)
            try:
                self.save()
            except BaseException:
                # An unsuccessful write must not appear committed in GETs or
                # leak into a later successful save of unrelated data.
                items.pop()
                raise
        return item

    def find(self, collection: str, identifier: str) -> dict | None:
        safe_id(identifier)
        if collection == 'checkpoints' and identifier == 'fish-drama3':
            from .fish_assets import checkpoint_entry
            return checkpoint_entry(self)
        return next((item for item in self.data[collection] if item["id"] == identifier), None)

    def file(self, directory: str, identifier: str, extension: str) -> Path:
        return self.root / directory / f"{safe_id(identifier)}.{extension}"

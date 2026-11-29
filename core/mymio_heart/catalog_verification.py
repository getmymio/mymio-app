"""Persisted compatibility evidence and resumable, explicitly requested checks."""
from __future__ import annotations

import asyncio
import copy
import json
import re
import threading
import time
from pathlib import PurePosixPath
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .storage import safe_id, new_id

router = APIRouter(prefix="/api/catalog", tags=["Model compatibility"])
MAX_BATCH_SECONDS = 180
MAX_CACHE_BYTES = 32 * 1024 * 1024
MAX_RECORDS = 4096
STATES = {"verified", "unsupported", "needs_files", "needs_review", "unavailable", "error"}
SHA = re.compile(r"[a-f0-9]{64}", re.I)
REVISION = re.compile(r"[a-f0-9]{40}", re.I)
REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}")


def _path(value):
    return (isinstance(value, str) and 0 < len(value) <= 1024 and not PurePosixPath(value).is_absolute()
            and all(part not in ("", ".", "..") for part in value.split("/"))
            and not any(ord(char) < 32 or char in "\\:" for char in value))


def _manifest_fields_valid(value, identifier=None):
    from .catalog import valid_manifest
    return (isinstance(value,dict) and valid_manifest(value)
            and (identifier is None or value.get("id")==identifier)
            and isinstance(value.get("name"),str) and 0<len(value["name"])<=2048
            and isinstance(value.get("languages"),list) and 0<len(value["languages"])<=1024
            and all(isinstance(language,str) and 0<len(language)<=150 for language in value["languages"]))


def _manifest_valid(value, identifier=None):
    try:
        return bool(_manifest_fields_valid(value, identifier))
    except (TypeError, ValueError, AttributeError):
        return False


def _result_valid(value):
    return (isinstance(value, dict) and isinstance(value.get("status"), str) and value["status"] in STATES
            and isinstance(value.get("reason"), str) and len(value["reason"]) <= 6000
            and isinstance(value.get("checks"), list) and len(value["checks"]) <= 30
            and all(isinstance(item, dict) and isinstance(item.get("name"), str) and len(item["name"]) <= 200
                    and isinstance(item.get("status"), str) and item["status"] in ("passed", "failed", "unknown")
                    and isinstance(item.get("detail"), str) and len(item["detail"]) <= 6000 for item in value["checks"]))


def evidence_snapshot(store):
    with store.lock:
        if hasattr(store, "_catalog_compatibility"):
            return store._catalog_compatibility
        path = store.root / "catalog-verification.json"
        result = {"version": 1, "results": {}}
        try:
            if path.is_file() and path.stat().st_size <= MAX_CACHE_BYTES:
                saved = json.loads(path.read_text(encoding="utf-8"))
                if saved.get("version") == 1 and isinstance(saved.get("results"), dict):
                    result["results"] = {key: value for key, value in list(saved["results"].items())[-MAX_RECORDS:]
                                         if _result_valid(value)}
        except (OSError, ValueError, AttributeError, TypeError):
            pass
        store._catalog_compatibility = result
        return result


def verification_for(store, candidate):
    result = evidence_snapshot(store)["results"].get(candidate.get("id"))
    if not result or result.get("repo") != candidate.get("repo") or result.get("filename") != candidate.get("filename"):
        return None
    revision = candidate.get("revision")
    manifest = result.get("manifest")
    manifest = manifest if isinstance(manifest, dict) else {}
    if revision and revision not in (result.get("source_revision"), manifest.get("revision")):
        return None
    if result.get("status") == "verified" and (manifest.get("repo") != candidate.get("repo")
            or manifest.get("filename") != candidate.get("filename")
            or (revision and manifest.get("revision") != revision)):
        return None
    return result


def verified_manifests(store):
    from .catalog import catalog_candidates
    candidates = {item["id"]: item for item in catalog_candidates(store) if isinstance(item, dict) and "id" in item}
    result = []
    for identifier, evidence in evidence_snapshot(store)["results"].items():
        candidate = candidates.get(identifier)
        manifest = evidence.get("manifest")
        if (candidate and evidence.get("status") == "verified" and verification_for(store, candidate) is evidence
                and _manifest_valid(manifest, identifier)):
            result.append(dict(manifest))
    return result


def public_verification(evidence):
    if not evidence:
        return None
    return {key: copy.deepcopy(evidence[key]) for key in ("status", "reason", "checks", "checked_at", "verification_tier", "architecture_choices", "model_profile") if key in evidence}


def save_verification(store, candidate, result):
    from .discovery import now
    if not _result_valid(result):
        raise ValueError("The compatibility check returned an invalid result.")
    if result["status"] == "verified":
        manifest = result.get("manifest")
        if (not _manifest_valid(manifest, candidate["id"]) or manifest.get("repo") != candidate.get("repo")
                or manifest.get("filename") != candidate.get("filename")
                or (candidate.get("revision") and manifest.get("revision") != candidate["revision"])):
            raise ValueError("The compatibility check did not produce a complete pinned manifest for this exact weight.")
    record = {**copy.deepcopy(result), "repo": candidate.get("repo"), "filename": candidate.get("filename"),
              "source_revision": candidate.get("revision"), "checked_at": now()}
    with store.lock:
        current = evidence_snapshot(store)
        records = dict(current["results"])
        records.pop(candidate["id"], None)
        records[candidate["id"]] = record
        while len(records) > MAX_RECORDS:
            records.pop(next(iter(records)))
        value = {"version": 1, "results": records}
        raw = json.dumps(value, ensure_ascii=False)
        if len(raw.encode("utf-8")) > MAX_CACHE_BYTES:
            raise ValueError("The compatibility cache reached its metadata limit.")
        path = store.root / "catalog-verification.json"
        temporary = path.with_suffix(".tmp")
        temporary.write_text(raw, encoding="utf-8")
        temporary.replace(path)
        store._catalog_compatibility = value
    return record


def can_verify(candidate):
    return (candidate.get("source_availability", candidate.get("availability")) not in ("gated", "unavailable", "unsupported")
            and isinstance(candidate.get("repo"), str) and bool(REPO.fullmatch(candidate["repo"]))
            and candidate.get("engine") == "omnivoice" and candidate.get("filename") == "model.safetensors")


class CompatibilityRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    checkpoint_ids: list[str] = Field(min_length=1, max_length=25)
    architecture: Literal["OmniVoice"] | None = None

    @field_validator("checkpoint_ids")
    @classmethod
    def identifiers(cls, values):
        if len(set(values)) != len(values):
            raise ValueError("Choose each weight only once.")
        for identifier in values:
            safe_id(identifier)
        return values


def _update(store, job, **fields):
    with store.lock:
        previous = dict(job)
        try:
            job.update(fields)
            store.save()
        except BaseException:
            job.clear()
            job.update(previous)
            raise


def verify_batch(store, candidates, job, cancelled, architecture=None):
    from .checkpoint_verification import verify_candidate
    started = time.monotonic()
    counts = {state: 0 for state in sorted(STATES)}
    completed = []
    for candidate in candidates:
        if cancelled.is_set() or (completed and time.monotonic() - started >= MAX_BATCH_SECONDS):
            break
        def progress(message):
            _update(store, job, message=f"Checking {len(completed) + 1}/{len(candidates)}: {str(message)[:400]}")
        progress(candidate.get("name") or candidate["id"])
        try:
            selected = architecture
            previous = verification_for(store, candidate) if selected is None else None
            manifest = previous.get("manifest") if previous and previous.get("status") == "verified" else None
            if (isinstance(manifest, dict) and _manifest_valid(manifest, candidate["id"])
                    and manifest.get("revision") == candidate.get("revision")
                    and manifest.get("configuration_origin") == "user"
                    and manifest.get("user_selected_architecture") == manifest.get("model")):
                # A repeat inspection retains a choice already made for these
                # exact immutable bytes. New revisions still need confirmation.
                selected = manifest["user_selected_architecture"]
            result = (verify_candidate(store, candidate, progress, cancelled, architecture=selected)
                      if selected is not None else verify_candidate(store, candidate, progress, cancelled))
        except Exception:
            result = {"status": "error", "reason": "This source could not be checked. Retry when its files are reachable.", "checks": []}
        if cancelled.is_set():
            break
        record = save_verification(store, candidate, result)
        counts[record["status"]] += 1
        completed.append(candidate["id"])
        _update(store, job, progress=round(100 * len(completed) / len(candidates)),
                message=f"Checked {len(completed)} of {len(candidates)} weights; {counts['verified']} compatible downloads confirmed.")
    return {"checked": len(completed), "requested": len(candidates), "remaining": len(candidates) - len(completed),
            "counts": counts, "checkpoint_ids": completed, "weight_downloads": 0}


@router.post("/verify", status_code=202)
async def check_compatibility(payload: CompatibilityRequest, request: Request):
    from .catalog import get_catalog
    from .discovery import now, snapshot
    app, store = request.app, request.app.state.store
    active = next((job for job in reversed(store.data["jobs"]) if job["kind"] == "catalog:verify" and job["status"] in ("queued", "running")), None)
    if active:
        raise HTTPException(409, "A compatibility check is already running. Wait for its results before starting another batch.")
    models = {model["id"]: model for model in get_catalog(store)}
    discovered = {model["id"]: model for model in snapshot(store)["models"]}
    candidates = []
    for identifier in payload.checkpoint_ids:
        model = models.get(identifier)
        if model is None:
            raise HTTPException(404, "This weight is no longer in the saved catalog. Refresh the list and select it again.")
        if not can_verify(model):
            raise HTTPException(409, model.get("reason") or "This source cannot be checked by the installed OmniVoice runtime.")
        candidates.append(dict(discovered.get(identifier, model)))
    job = store.add("jobs", {"id": new_id(), "kind": "catalog:verify", "status": "queued", "progress": None,
        "message": "Waiting to check model files and compatibility. No model weights will be downloaded.",
        "eta_seconds": None, "result": None, "created_at": now()})

    async def run():
        cancelled = threading.Event()
        worker = None
        try:
            _update(store, job, status="running", message="Inspecting pinned metadata, configuration, text tokenizer and audio tokenizer.")
            worker = asyncio.create_task(asyncio.to_thread(verify_batch, store, candidates, job, cancelled, payload.architecture))
            result = await asyncio.shield(worker)
            errors_only = result["checked"] > 0 and result["counts"]["error"] == result["checked"]
            _update(store, job, status="failed" if errors_only else "complete", progress=100,
                message=(f"Checked {result['checked']} of {result['requested']} weights: {result['counts']['verified']} compatible. "
                         + ("Some checks remain; select the unchecked weights to continue. " if result["remaining"] else "")
                         + "No weight files were downloaded."), result=result)
        except asyncio.CancelledError:
            cancelled.set()
            if worker:
                while not worker.done():
                    try:
                        await asyncio.shield(worker)
                    except asyncio.CancelledError:
                        continue
                try:
                    worker.result()
                except Exception:
                    pass
            _update(store, job, status="failed", message="Compatibility checking stopped. Completed checks are kept; retry the remaining weights.")
            raise
        except Exception:
            _update(store, job, status="failed", message="The compatibility check could not finish. Completed results and installed models are kept; retry the remaining weights.")
    task = asyncio.create_task(run())
    app.state.tasks.add(task)
    task.add_done_callback(app.state.tasks.discard)
    return job

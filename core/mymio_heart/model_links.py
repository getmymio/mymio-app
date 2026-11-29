"""Explicit public Hugging Face link intake; model downloads remain separate.

Only reconstructed metadata URLs reach the bounded checkpoint reader. Its
existing exact-file verifier owns compatibility and permission to download.
"""
from __future__ import annotations

import asyncio
import copy
import re
import threading
from dataclasses import dataclass
from typing import Literal
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qsl, quote, unquote, urlencode, urlsplit

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator

from . import catalog_verification as compatibility
from . import checkpoint_verification as inspection
from . import discovery
from .storage import new_id

router = APIRouter(prefix="/api/catalog", tags=["Model links"])
MAX_CHECKS = 25
_PART = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}")
_REVISION = re.compile(r"[a-f0-9]{40}", re.I)
_REF = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}")


@dataclass(frozen=True)
class ModelLink:
    repo: str
    revision: str = "main"
    kind: str = "repo"
    path: str | None = None

    @property
    def source_key(self) -> str:
        return f"{self.repo.lower()}|{self.revision}|{self.kind}|{self.path or ''}"

    @property
    def url(self) -> str:
        suffix = "" if self.kind == "repo" else f"/{self.kind}/{quote(self.revision, safe='')}"
        if self.path:
            suffix += "/" + quote(self.path, safe="/")
        return f"https://huggingface.co/{self.repo}{suffix}"


def parse_model_link(value: str) -> ModelLink:
    """Accept model pages, folders and files; reject arbitrary network targets."""
    if not isinstance(value, str):
        raise ValueError("Paste a public Hugging Face model link.")
    value = value.strip()
    if not value or len(value) > 2048 or any(char.isspace() or ord(char) < 32 for char in value) or "\\" in value:
        raise ValueError("Paste a complete HTTPS Hugging Face model link without spaces.")
    try:
        parsed = urlsplit(value)
        if (parsed.scheme != "https" or parsed.hostname != "huggingface.co" or parsed.username is not None
                or parsed.password is not None or parsed.port not in (None, 443)):
            raise ValueError
    except ValueError as error:
        raise ValueError("Use an HTTPS link on huggingface.co, without credentials or a custom port.") from error
    if parsed.query and any(key != "download" or item not in ("true", "1")
                            for key, item in parse_qsl(parsed.query, keep_blank_values=True)):
        raise ValueError("Remove private tokens and query parameters from the model link.")
    if re.search(r"%(?![0-9a-fA-F]{2})", parsed.path):
        raise ValueError("The model link contains an invalid encoded path.")
    try:
        parts = [unquote(part, errors="strict") for part in parsed.path.strip("/").split("/")]
    except UnicodeDecodeError as error:
        raise ValueError("The model link contains an invalid encoded path.") from error
    if (len(parts) < 2 or any(not _PART.fullmatch(part) or ".." in part or "--" in part or part.endswith((".", "-"))
                              for part in parts[:2])):
        raise ValueError("Use a model link containing its owner and repository name.")
    repo = "/".join(parts[:2])
    if len(parts) == 2:
        return ModelLink(repo)
    if len(parts) < 4 or parts[2] not in ("tree", "blob", "resolve"):
        raise ValueError("Use a model page, tree folder, blob file or resolve file link.")
    ref = parts[3]
    if not _REF.fullmatch(ref) or any(part in ("", ".", "..") for part in ref.split("/")) or ".." in ref:
        raise ValueError("The model revision in this link is invalid.")
    path = "/".join(parts[4:]) or None
    if path is not None:
        inspection._safe_path(path)
    if parts[2] != "tree" and path is None:
        raise ValueError("A file link must include its checkpoint filename.")
    return ModelLink(repo, ref, "blob" if parts[2] == "resolve" else parts[2], path)


class ModelLinkRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    url: str = Field(min_length=1, max_length=2048)
    architecture: Literal["OmniVoice"] | None = None

    @field_validator("url")
    @classmethod
    def valid_link(cls, value):
        parse_model_link(value)
        return value.strip()


class LinkError(ValueError):
    """A bounded source failure that is safe and useful to show in the GUI."""


def _metadata(store, link: ModelLink, cancelled):
    reader = inspection._Reader(store, cancelled)
    fields = urlencode([("expand[]", field) for field in ("sha", "private", "gated", "disabled")])
    url = f"https://huggingface.co/api/models/{link.repo}/revision/{quote(link.revision, safe='')}?{fields}"
    info = inspection._json(reader.read(url, inspection.MAX_CONFIG))
    if not isinstance(info, dict) or not isinstance(info.get("sha"), str) or not _REVISION.fullmatch(info["sha"]):
        raise LinkError("Hugging Face did not confirm a fixed revision for this model. Check the link or retry.")
    if _REVISION.fullmatch(link.revision) and info["sha"].lower() != link.revision.lower():
        raise LinkError("The source did not confirm the exact revision in this link. Check the link and retry.")
    if str(info.get("id", info.get("modelId", link.repo))).lower() != link.repo.lower():
        raise LinkError("The source returned a different model repository. Check the link and retry.")
    if info.get("gated") or info.get("private") or info.get("disabled"):
        raise LinkError("This model is private, disabled or requires access approval. Open its source page; Mymio does not collect credentials.")
    revision = info["sha"].lower()
    # A synthetic filename lets the reader inventory a selected folder and its
    # ancestors when a dataset-heavy repository exceeds the full metadata cap.
    focus = (link.path + "/.mymio-inventory") if link.kind == "tree" and link.path else link.path
    pinned, files, _ = reader.metadata(link.repo, revision, focus)
    pinned = {**pinned, "id": pinned.get("id", pinned.get("modelId", link.repo)), "sha": revision,
              "siblings": list(files.values())}
    reader.check()
    return pinned


def _merge_candidates(store, models):
    """Merge with the newest local snapshot, retaining discovery's saved cursor."""
    with store.lock:
        current = copy.deepcopy(discovery.snapshot(store))
        saved = {item["id"]: item for item in current["models"]}
        saved.update({item["id"]: item for item in models})
        current["models"] = list(saved.values())
        current["discovery"]["repo_count"] = len({item["repo"] for item in saved.values()})
        current["discovery"]["variant_count"] = len(saved)
        discovery.save_snapshot(store, current)


def inspect_link(store, link: ModelLink, job, cancelled, architecture=None):
    """Persist metadata/evidence only; never execute a source or install weights."""
    compatibility._update(store, job, message="Finding model files and a fixed source revision. No weights are being downloaded.")
    info = _metadata(store, link, cancelled)
    if cancelled.is_set():
        raise inspection._Cancelled
    with store.lock:
        names = dict(discovery.snapshot(store).get("language_names", {}))
    models = [candidate for candidate in discovery.candidates(info, names) if candidate.get("filename")]
    if link.kind == "tree" and link.path:
        models = [candidate for candidate in models if candidate["filename"].startswith(link.path + "/")]
    models.sort(key=lambda candidate: candidate["filename"].casefold())
    focused = [candidate for candidate in models if link.kind != "blob" or candidate["filename"] == link.path]
    if not focused:
        raise LinkError("No complete OmniVoice model was found at this link. Paste its repository or its root model.safetensors link; a codec or arbitrary weight file is not a voice model.")
    for candidate in models:
        candidate["added_via"] = "link"
    _merge_candidates(store, models)
    eligible = [candidate for candidate in focused if compatibility.can_verify(candidate)]
    result = compatibility.verify_batch(store, eligible[:MAX_CHECKS], job, cancelled, architecture=architecture)
    result["requested"] = len(eligible)
    result["remaining"] = len(eligible) - result["checked"]
    from .catalog import get_catalog
    files = {candidate["filename"] for candidate in models}
    focused_files = {candidate["filename"] for candidate in focused}
    visible = [item for item in get_catalog(store)
               if item.get("repo", "").lower() == info["id"].lower() and item.get("filename") in files]
    return {**result, "repo": info["id"], "source_url": f"https://huggingface.co/{info['id']}", "revision": info["sha"],
            "model_ids": [item["id"] for item in visible],
            "focused_ids": [item["id"] for item in visible if item["filename"] in focused_files]}


def _failure_message(error):
    if isinstance(error, LinkError):
        return str(error)
    if isinstance(error, HTTPError):
        if error.code in (401, 403, 404):
            return "This public model or revision could not be opened. Check the Hugging Face link and any source access requirements."
        if error.code == 429:
            return "Hugging Face is limiting requests. Wait a moment, then check this link again."
    if isinstance(error, inspection._Stop):
        return error.reason + " Try an exact checkpoint file link if this repository is large."
    if isinstance(error, (URLError, OSError, TimeoutError)):
        return "The model source could not be reached. Check your connection, then retry this link."
    return "The model source returned incomplete or invalid metadata. Check the link or retry. Existing models are kept."


@router.post("/from-link", status_code=202)
async def add_model_link(payload: ModelLinkRequest, request: Request):
    app, store = request.app, request.app.state.store
    link = parse_model_link(payload.url)
    source_key = f"{link.source_key}|{payload.architecture or ''}"
    with store.lock:
        active = next((item for item in reversed(store.data["jobs"])
                       if item["kind"] == "catalog:link" and item["status"] in ("queued", "running")), None)
        if active:
            if active.get("source_key") == source_key:
                return active
            raise HTTPException(409, "Another model link is being checked. Wait for its results, then retry this link.")
        job = store.add("jobs", {"id": new_id(), "kind": "catalog:link", "status": "queued", "progress": None,
            "message": "Waiting to check this model link. Weight downloads require a separate selection.",
            "eta_seconds": None, "result": None, "created_at": discovery.now(),
            "source_key": source_key, "source_url": link.url, "architecture": payload.architecture})

    async def run():
        cancelled, worker = threading.Event(), None
        try:
            compatibility._update(store, job, status="running")
            worker = asyncio.create_task(asyncio.to_thread(inspect_link, store, link, job, cancelled, payload.architecture))
            result = await asyncio.shield(worker)
            errors_only = result["checked"] > 0 and result["counts"]["error"] == result["checked"]
            compatibility._update(store, job, status="failed" if errors_only else "complete", progress=100,
                message=(f"Found {len(result['model_ids'])} weights; {result['counts']['verified']} compatible downloads confirmed. "
                         + ("Select remaining weights to check them. " if result["remaining"] else "")
                         + ("Choose a compatible weight to download it." if result["counts"]["verified"] else "Review the requirements below; a missing file or exact model configuration may still need your attention.")), result=result)
        except asyncio.CancelledError:
            cancelled.set()
            if worker:
                while not worker.done():
                    try:
                        await asyncio.shield(worker)
                    except asyncio.CancelledError:
                        continue
                    except Exception:
                        break
                try:
                    worker.result()
                except Exception:
                    pass
            compatibility._update(store, job, status="failed", message="Link checking stopped. Completed checks are kept; retry this link to continue.")
            raise
        except Exception as error:
            compatibility._update(store, job, status="failed", message=_failure_message(error))
    task = asyncio.create_task(run())
    app.state.tasks.add(task)
    task.add_done_callback(app.state.tasks.discard)
    return job

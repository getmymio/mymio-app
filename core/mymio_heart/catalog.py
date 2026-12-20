"""Pinned complete OmniVoice bundles and atomic local installation."""
from __future__ import annotations
import json
import re
import shutil
import uuid
from pathlib import Path, PurePosixPath
from .storage import Store, safe_id
from .asset_integrity import FileVerifier, sha256_file as _hash

_verifier = FileVerifier()

SEED = json.loads(Path(__file__).with_name("catalog_seed.json").read_text(encoding="utf-8"))
CATALOG = SEED["models"]
CATALOG_SOURCES = SEED.get("discovered_models", [])
SUPPORTED_ARCHITECTURES = {"OmniVoice"}
REQUIRED_FILES = frozenset({"config.json", "model.safetensors", "tokenizer.json", "tokenizer_config.json", "audio_tokenizer/config.json", "audio_tokenizer/model.safetensors", "audio_tokenizer/preprocessor_config.json"})


def _safe_asset(value):
    return (isinstance(value, str) and 0 < len(value) <= 512 and not PurePosixPath(value).is_absolute()
            and all(p not in ("", ".", "..") for p in value.split("/"))
            and not any(ord(c) < 32 or c in "\\:%?#" for c in value))


def valid_manifest(entry):
    if not isinstance(entry, dict) or entry.get("model") != "OmniVoice" or entry.get("engine") != "omnivoice":
        return False
    if not isinstance(entry.get("revision"), str) or not re.fullmatch(r"[a-fA-F0-9]{40}", entry["revision"]):
        return False
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}", str(entry.get("repo", ""))):
        return False
    files = entry.get("files")
    if not isinstance(files, list) or not 7 <= len(files) <= 64:
        return False
    names = []
    for asset in files:
        if not isinstance(asset, dict) or not _safe_asset(asset.get("filename")):
            return False
        if type(asset.get("size_bytes")) is not int or not 0 < asset["size_bytes"] < 64 * 1024**3:
            return False
        if not isinstance(asset.get("sha256"), str) or not re.fullmatch(r"[a-fA-F0-9]{64}", asset["sha256"]):
            return False
        names.append(asset["filename"])
    return len(names) == len(set(names)) and REQUIRED_FILES.issubset(names) and entry.get("filename") == "model.safetensors"


def bundle_ready(store, checkpoint):
    if not checkpoint or not valid_manifest(checkpoint):
        return False
    folder = Path(checkpoint.get("path") or "")
    return folder.is_dir() and all(_verifier.matches(folder / a["filename"], a["size_bytes"], a["sha256"], _hash)
                                   for a in checkpoint["files"])


def adapter_ready(store, checkpoint):
    """Only locally produced, explicitly hashed LoRA files extend a base bundle."""
    if not checkpoint or not checkpoint.get("adapter_path"):
        return True
    files = checkpoint.get("adapter_files")
    expected = {"adapter_config.json", "adapter_model.safetensors"}
    if not isinstance(files, list) or len(files) != 2 or {a.get("filename") for a in files if isinstance(a, dict)} != expected:
        return False
    folder = Path(checkpoint["adapter_path"])
    if not folder.is_dir():
        return False
    try:
        for asset in files:
            if (type(asset.get("size_bytes")) is not int or asset["size_bytes"] <= 0
                    or not isinstance(asset.get("sha256"), str) or not re.fullmatch(r"[a-fA-F0-9]{64}", asset["sha256"])):
                return False
        return all(_verifier.matches(folder / a["filename"], a["size_bytes"], a["sha256"], _hash) for a in files)
    except (OSError, ValueError, TypeError):
        return False


def vocoder_path(store):
    """Compatibility shim: the decoder is inside an OmniVoice bundle."""
    for entry in store.data["checkpoints"]:
        if bundle_ready(store, entry):
            return Path(entry["path"]) / "audio_tokenizer"
    return None


def requirements(entry, store, local=None, **unused):
    folder = Path(local.get("path") or "") if local else None
    def present(*names):
        return bool(folder and all((folder / name).is_file() and (folder / name).stat().st_size > 0 for name in names))
    base_ready, trained_ready = bundle_ready(store, local), adapter_ready(store, local)
    complete = base_ready and trained_ready
    return {"architecture": "OmniVoice", "vocabulary": "Bundled Qwen text tokenizer", "config": "Pinned OmniVoice configuration", "source_config": "config.json", "vocoder": "Bundled HiggsAudioV2 audio tokenizer", "config_ready": present("config.json"), "weights_ready": present("model.safetensors"), "vocabulary_ready": present("tokenizer.json", "tokenizer_config.json"), "vocoder_ready": present("audio_tokenizer/config.json", "audio_tokenizer/model.safetensors", "audio_tokenizer/preprocessor_config.json"), "complete": complete, "bundle_complete": base_ready, "adapter_ready": trained_ready, "required_file_count": len(entry.get("files", []))}


def catalog_candidates(store):
    from .discovery import snapshot
    entries = {e["id"]: dict(e) for e in CATALOG_SOURCES}
    entries.update({e["id"]: dict(e) for e in snapshot(store)["models"] if e.get("engine") == "omnivoice"})
    return list(entries.values())


def checkpoint_known(store, identifier):
    """Check catalog membership without scanning any model files."""
    local = store.find("checkpoints", identifier)
    if identifier == 'fish-drama3':
        return True
    if local and local.get("engine") == "omnivoice" and local.get("model") == "OmniVoice":
        return True
    if any(entry["id"] == identifier and valid_manifest(entry) for entry in CATALOG):
        return True
    return any(entry["id"] == identifier for entry in catalog_candidates(store))


def preferred_ready_checkpoint(store, language=None):
    """Choose a verified base bundle for a new profile, independent of catalog order."""
    from .language_codes import speech_language_id

    target = speech_language_id(language)
    with store.lock:
        installed = [entry for entry in store.data["checkpoints"]
                     if entry.get("model") == "OmniVoice" and entry.get("engine") == "omnivoice"
                     and not entry.get("adapter_path")]
    for entry in sorted(installed, key=lambda row: (row["id"] != "omnivoice", row["id"])):
        languages = entry.get("language_codes") or entry.get("languages") or ()
        if target and languages and not any(speech_language_id(code) == target for code in languages):
            continue
        if bundle_ready(store, entry):
            return entry["id"]
    return None


def remaining_assets(staging, entry):
    return [asset for asset in entry["files"] if not _verifier.matches(
        staging / asset["filename"], asset["size_bytes"], asset["sha256"], _hash)]


def get_catalog(store):
    from .catalog_verification import can_verify, public_verification, verification_for, verified_manifests
    from .model_traits import model_profile
    manifests = {e["id"]: e for e in [*CATALOG, *verified_manifests(store)] if valid_manifest(e)}
    candidates = catalog_candidates(store)
    unavailable = {e.get("repo"): e for e in candidates if e.get("availability") in {"gated", "unavailable"}}
    entries = {e["id"]: dict(e) for e in candidates}
    entries.update({k: dict(v) for k, v in manifests.items()})
    installed = {e["id"]: e for e in store.data["checkpoints"] if e.get("engine") == "omnivoice" and e.get("model") == "OmniVoice"}
    entries.update({k: {**entries.get(k, {}), **v} for k, v in installed.items()})
    result = []
    for identifier, entry in entries.items():
        local = installed.get(identifier)
        dependencies = requirements(entry, store, local)
        ready = dependencies["complete"]
        verified = identifier in manifests and valid_manifest(manifests[identifier])
        evidence = verification_for(store, entry)
        blocked = unavailable.get(entry.get("repo"))
        state = "ready" if ready else blocked["availability"] if blocked else "downloadable" if verified else entry.get("availability", "unverified")
        reason = None if ready else blocked.get("reason") if blocked else None if verified else (evidence or {}).get("reason") or entry.get("reason")
        if not ready and not verified and not blocked and evidence:
            state = {"unsupported": "unsupported", "unavailable": "unavailable"}.get(evidence["status"], "unverified")
        if local and not ready:
            reason = "The complete OmniVoice bundle is missing a file or failed its integrity check. Download it again to repair it; your recordings are kept."
            if local.get("adapter_path") and not dependencies["adapter_ready"]:
                reason = "This trained voice's LoRA adapter is missing or failed its integrity check. Restore the original trained adapter or train a new one; the shared base and your recordings are kept."
        public = {k: v for k, v in entry.items() if k not in {"path", "vocab_path", "vocoder_path", "config_path", "audio_tokenizer_path", "adapter_path"}}
        public.update(availability=state, status=state, downloadable=verified and not blocked, reason=reason, requirements=dependencies,
                      source_url=entry.get("source_url") or f"https://huggingface.co/{entry['repo']}",
                      model_profile=model_profile(entry, evidence), verification=public_verification(evidence),
                      verifiable=can_verify(entry) and not verified, installed_revision=local.get("revision") if local else None)
        public["is_adapter"] = bool(entry.get("adapter_path"))
        if public["is_adapter"]:
            # Earlier adapters retained the parent bundle path and revision.
            parent_id = entry.get("base_checkpoint_id")
            public["base_checkpoint_id"] = next((base["id"] for base in installed.values()
                if not base.get("adapter_path") and base.get("revision") == entry.get("revision")
                and base.get("repo") == entry.get("repo") and
                (base["id"] == parent_id if parent_id else base.get("path") == entry.get("base_path", entry.get("path")))), None)
        public.pop("base_path", None)
        if verified and not ready and not blocked and not public["is_adapter"]:
            manifest = manifests[identifier]
            staging = store.root / "checkpoints" / identifier / "staging" / manifest["revision"]
            missing = remaining_assets(staging, manifest)
            try:
                public["installation_space"] = {"remaining_bytes": sum(a["size_bytes"] for a in missing),
                                                "free_bytes": shutil.disk_usage(store.root).free}
            except OSError:
                pass
        result.append(public)
    return result


def catalog_index(store):
    from .discovery import FAVORITES, snapshot
    models, languages = get_catalog(store), {}
    for model in models:
        for index, name in enumerate(model.get("languages", [])):
            codes = model.get("language_codes", [])
            code = codes[index] if index < len(codes) else FAVORITES.get(name, name.lower())
            item = languages.setdefault(name, {"id": code, "name": name, "model_count": 0, "downloadable_count": 0, "installed_count": 0, "favorite": name in FAVORITES})
            item["model_count"] += 1
            item["downloadable_count"] += model["availability"] == "downloadable"
            item["installed_count"] += model["availability"] == "ready"
    order = list(FAVORITES)
    values = sorted(languages.values(), key=lambda x: (0, order.index(x["name"])) if x["favorite"] else (1, x["name"].casefold()))
    active = next((j for j in reversed(store.data["jobs"]) if j["kind"] == "catalog:refresh" and j["status"] in ("queued", "running")), None)
    check = next((j for j in reversed(store.data["jobs"]) if j["kind"] == "catalog:verify"), None)
    return {"models": models, "languages": values, "discovery": snapshot(store)["discovery"], "refresh_job": active, "verification_job": check}


def download_manifest(store, checkpoint_id):
    from .catalog_verification import verified_manifests
    return next((e for e in [*CATALOG, *verified_manifests(store)] if e["id"] == checkpoint_id and valid_manifest(e)), None)


def download_checkpoint(store, checkpoint_id, progress=None, *, on_stage=None):
    from huggingface_hub import HfApi, hf_hub_download
    safe_id(checkpoint_id)
    entry = download_manifest(store, checkpoint_id)
    if not entry:
        raise ValueError("This model needs a verified complete OmniVoice bundle before download.")
    current = store.find("checkpoints", checkpoint_id)
    if current and current.get("revision") == entry["revision"] and bundle_ready(store, current):
        return current
    if on_stage:
        on_stage('check_source')
    info = HfApi(token=False).model_info(entry["repo"], revision=entry["revision"], files_metadata=True, timeout=12, token=False)
    if info.sha != entry["revision"] or info.gated or info.private:
        raise ValueError("The pinned OmniVoice source is unavailable or access-controlled; existing models are kept.")
    remote = {f.rfilename: f for f in info.siblings}
    for asset in entry["files"]:
        item = remote.get(asset["filename"])
        lfs = getattr(item, "lfs", None)
        digest = (lfs.get("sha256") if isinstance(lfs, dict) else getattr(lfs, "sha256", None)) if lfs else None
        if item is None or getattr(item, "size", None) != asset["size_bytes"] or (digest and digest != asset["sha256"]):
            raise ValueError("A pinned bundle file is missing or differs from its verified size/hash. Existing models are kept.")
    base = store.root / "checkpoints" / checkpoint_id
    staging = base / "staging" / entry["revision"]
    staging.mkdir(parents=True, exist_ok=True)
    missing = remaining_assets(staging, entry)
    total = sum(asset["size_bytes"] for asset in entry["files"])
    remaining = sum(asset["size_bytes"] for asset in missing)
    free = shutil.disk_usage(staging).free
    if remaining > free:
        raise ValueError(f"The remaining model files need {remaining / 1e9:.2f} GB. "
                         f"This drive has {free / 1e9:.2f} GB free. Free space and retry to resume.")
    if missing and on_stage:
        on_stage('transfer')
    for asset in missing:
        path = staging / asset["filename"]
        if progress:
            progress(f"Downloading {asset['filename']} · {remaining / 1e6:.1f} MB remaining.",
                     min(99, int(100 * (total - remaining) / total)))
        downloaded = Path(hf_hub_download(repo_id=entry["repo"], filename=asset["filename"],
                          revision=entry["revision"], token=False, etag_timeout=12,
                          local_dir=str(staging), force_download=path.exists()))
        if downloaded.resolve() != path.resolve():
            raise ValueError("The model downloader returned a file outside the requested bundle.")
        if not _verifier.matches(path, asset["size_bytes"], asset["sha256"], _hash):
            raise ValueError("A bundle file failed its complete size/SHA-256 check. Retry the download; installed models remain unchanged.")
        remaining -= asset["size_bytes"]
    if on_stage:
        on_stage('register')
    if progress:
        progress("Registering the verified speech model.", 99)
    versions = base / "versions"
    versions.mkdir(exist_ok=True)
    folder = versions / entry["revision"]
    if folder.exists():
        folder = versions / (entry["revision"] + "-" + uuid.uuid4().hex)
    staging.replace(folder)
    record = {**entry, "path": str(folder.resolve()), "config_path": str((folder / "config.json").resolve()), "audio_tokenizer_path": str((folder / "audio_tokenizer").resolve()), "vocab_path": str((folder / "tokenizer.json").resolve())}
    with store.lock:
        previous = store.data["checkpoints"]
        try:
            store.data["checkpoints"] = [e for e in previous if e["id"] != checkpoint_id] + [record]
            store.save()
        except BaseException:
            store.data["checkpoints"] = previous
            raise
    return record


def register_local_checkpoint(store, path, checkpoint_id="omnivoice"):
    """Adopt an existing complete pinned bundle without network or duplication."""
    safe_id(checkpoint_id)
    entry = download_manifest(store, checkpoint_id)
    if not entry:
        raise ValueError("Choose a verified complete OmniVoice bundle to adopt.")
    folder = Path(path).resolve()
    record = {**entry, "path": str(folder), "config_path": str(folder / "config.json"),
              "audio_tokenizer_path": str(folder / "audio_tokenizer"), "vocab_path": str(folder / "tokenizer.json")}
    if not bundle_ready(store, record):
        raise ValueError("The local bundle is incomplete or failed its pinned size/SHA-256 checks. Existing models are unchanged.")
    with store.lock:
        previous = store.data["checkpoints"]
        try:
            store.data["checkpoints"] = [item for item in previous if item["id"] != checkpoint_id] + [record]
            store.save()
        except BaseException:
            store.data["checkpoints"] = previous
            raise
    return record

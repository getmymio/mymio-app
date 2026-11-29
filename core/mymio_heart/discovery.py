"""Resumable public Hugging Face metadata indexing. Never downloads model weights."""
import hashlib
import json
import re
import time
from datetime import datetime, timezone
from pathlib import PurePosixPath
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen

MAX_PAGES = 8
MAX_SECONDS = 90
MAX_RESPONSE = 16 * 1024 * 1024
QUERIES = [("search", "OmniVoice"), ("filter", "omnivoice")]
FAVORITES = {"English": "en", "Polish": "pl", "German": "de", "French": "fr", "Italian": "it", "Swedish": "sv", "Spanish": "es"}


def now():
    return datetime.now(timezone.utc).isoformat()


def empty_snapshot():
    from .catalog import CATALOG
    supported = dict(zip(CATALOG[0]["language_codes"], CATALOG[0]["languages"]))
    return {"version": 2, "engine": "omnivoice", "models": [], "language_names": supported, "cursor": None,
            "discovery": {"status": "never", "updated_at": None, "repo_count": 0, "variant_count": 0, "truncated": False,
                          "coverage": "Official OmniVoice language list and public OmniVoice model metadata. A name match does not establish a compatible complete bundle.", "errors": []}}


def snapshot(store):
    if hasattr(store, "_catalog_snapshot"):
        return store._catalog_snapshot
    path = store.root / "catalog-index.json"
    result = empty_snapshot()
    if path.is_file():
        try:
            if path.stat().st_size > 32 * 1024 * 1024:
                raise ValueError("Catalog snapshot exceeds its metadata limit.")
            loaded = json.loads(path.read_text(encoding="utf-8"))
            if loaded.get("version") != 2 or loaded.get("engine") != "omnivoice" or not isinstance(loaded.get("models"), list):
                raise ValueError("Invalid catalog snapshot.")
            result = loaded
        except (ValueError, OSError):
            result["discovery"].update(status="error", errors=["The saved discovery snapshot could not be read. Refresh metadata to rebuild it; installed models are kept."])
    store._catalog_snapshot = result
    return result


def save_snapshot(store, value):
    path = store.root / "catalog-index.json"
    with store.lock:
        temporary = path.with_suffix(".tmp")
        temporary.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
        temporary.replace(path)
        store._catalog_snapshot = value


def fetch_metadata(url):
    parsed = urlsplit(url)
    if parsed.scheme != "https" or parsed.netloc != "huggingface.co" or not parsed.path.startswith("/api/"):
        raise ValueError("Invalid metadata continuation URL.")
    request = Request(url, headers={"Accept": "application/json", "User-Agent": "Mymio-Heart/0.1 metadata-index"})
    with urlopen(request, timeout=12) as response:
        raw = response.read(MAX_RESPONSE + 1)
        if len(raw) > MAX_RESPONSE:
            raise ValueError("Hugging Face metadata response exceeded the bounded index size.")
        match = re.search(r'<([^>]+)>;\s*rel="next"', response.headers.get("Link", ""))
        return json.loads(raw), match.group(1) if match else None


def query_url(index):
    key, value = QUERIES[index]
    return "https://huggingface.co/api/models?" + urlencode({key: value, "full": "true", "cardData": "true", "limit": 50, "sort": "downloads", "direction": -1})


def candidates(info, language_names):
    from .catalog import CATALOG
    repo=info.get("id") or info.get("modelId")
    if not isinstance(repo,str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}",repo): return []
    card=info.get("cardData") or {}
    if not isinstance(card,dict):card={}
    codes=card.get("language",[])
    if isinstance(codes,str):codes=[codes]
    codes=[code for code in codes if isinstance(code,str) and code in language_names] if isinstance(codes,list) else []
    if repo.lower()=="k2-fsa/omnivoice":codes=CATALOG[0]["language_codes"]
    names=[language_names.get(code,code) for code in dict.fromkeys(codes)] or ["Unspecified"]
    files=[f for f in info.get("siblings",[]) if isinstance(f,dict)]
    filenames={f.get("rfilename") for f in files}
    filename="model.safetensors" if "model.safetensors" in filenames else None
    state="gated" if info.get("gated") else "unavailable" if info.get("disabled") or info.get("private") else "unverified" if filename else "unsupported"
    reason={"gated":"This source needs access approval; Mymio does not collect source credentials.","unavailable":"The public model source is unavailable.","unsupported":"A complete OmniVoice model.safetensors bundle is not listed at this source.","unverified":"Inspect the complete model configuration, text tokenizer and bundled audio tokenizer before downloading."}[state]
    revision=info.get("sha")
    identifier=("omnivoice" if repo.lower()=="k2-fsa/omnivoice" and revision==CATALOG[0]['revision'] else "omnivoice-"+hashlib.sha256((repo+"|"+str(revision)).encode()).hexdigest()[:20])
    return [{"id":identifier,"name":repo.split('/')[-1],"engine":"omnivoice","model":"OmniVoice","repo":repo,"filename":filename,"revision":revision,"languages":names,"language_codes":list(dict.fromkeys(codes)),"license":card.get("license") if isinstance(card.get("license"),str) else "Not declared","source_url":"https://huggingface.co/"+repo,"availability":state,"reason":reason,"source_evidence":"Metadata discovery only; the repository name does not verify architecture or paired tokenizers."}]


def refresh_catalog(store, progress=None, cancelled=None):
    previous = snapshot(store)
    original = {model["id"]: dict(model) for model in previous["models"]}
    models = {model["id"]: model for model in previous["models"]}
    languages = dict(previous.get("language_names", {}))
    cursor = previous.get("cursor") or {"query_index": 0, "next_url": query_url(0)}
    errors = []
    pages = 0
    rate_limited = False
    started = time.monotonic()
    if progress:
        progress("Reading public language tags and model metadata. No model weights are downloaded.")
    try:
        tags, _ = fetch_metadata("https://huggingface.co/api/models-tags-by-type")
        languages.update({tag["id"]: tag["label"] for tag in tags.get("language", []) if isinstance(tag, dict) and isinstance(tag.get("id"), str) and isinstance(tag.get("label"), str)})
    except HTTPError as error:
        rate_limited = error.code == 429
        errors.append(f"Language tag names could not refresh (HTTP {error.code}); previously cached names are used.")
    except (URLError, ValueError, OSError):
        errors.append("Language tag names could not refresh; previously cached names are used.")
    while cursor and not rate_limited and pages < MAX_PAGES and time.monotonic() - started < MAX_SECONDS:
        if cancelled is not None and cancelled.is_set():
            break
        try:
            data, next_url = fetch_metadata(cursor["next_url"])
            if not isinstance(data, list):
                raise ValueError("Unexpected Hugging Face model metadata.")
            for info in data:
                if isinstance(info, dict):
                    for candidate in candidates(info, languages):
                        models[candidate["id"]] = candidate
            pages += 1
            query_index = cursor["query_index"]
            cursor = {"query_index": query_index, "next_url": next_url} if next_url else ({"query_index": query_index + 1, "next_url": query_url(query_index + 1)} if query_index + 1 < len(QUERIES) else None)
            if progress:
                progress(f"Indexed {len(models):,} weight variants across {pages} metadata pages in this pass. Continuing public index discovery.")
        except HTTPError as error:
            errors.append(f"Hugging Face returned HTTP {error.code}. Cached metadata is kept; retry continues this page.")
            break
        except (URLError, OSError, ValueError):
            errors.append("Hugging Face metadata could not be read. Cached results are kept; retry continues this page.")
            break
    discovery = {**empty_snapshot()["discovery"], "status": "error" if pages == 0 and errors else "partial" if cursor or errors else "ready",
                 "updated_at": now() if pages else previous["discovery"].get("updated_at"), "repo_count": len({model["repo"] for model in models.values()}),
                 "variant_count": len(models), "truncated": bool(cursor), "errors": errors[:10]}
    if cursor:
        discovery["coverage"] += " This bounded pass is incomplete; Continue discovery resumes the next saved page."
    result = {"version": 2, "engine": "omnivoice", "models": list(models.values()), "language_names": languages, "cursor": cursor, "discovery": discovery}
    if cancelled is None or not cancelled.is_set():
        with store.lock:
            # Link inspection can add/update a repo while a public index page
            # is in flight. Keep those explicitly inspected source revisions
            # rather than overwriting them with this pass's older snapshot.
            latest = snapshot(store)
            for item in latest["models"]:
                if item != original.get(item["id"]):
                    models[item["id"]] = item
            languages = {**latest.get("language_names", {}), **languages}
            result.update(models=list(models.values()), language_names=languages)
            discovery.update(repo_count=len({model["repo"] for model in models.values()}), variant_count=len(models))
            save_snapshot(store, result)
    return result

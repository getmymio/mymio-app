"""Bounded, read-only OmniVoice bundle verification; no repository code executes."""
from __future__ import annotations
from collections import OrderedDict
import hashlib,json,math,re,struct,threading,time
from pathlib import PurePosixPath
from urllib.error import HTTPError, URLError
from urllib.parse import quote,urlencode,urlsplit
from urllib.request import HTTPRedirectHandler,Request,build_opener
MAX_SECONDS=80
MAX_BYTES=2*1024*1024
MAX_REQUESTS=16
MAX_METADATA=512*1024
MAX_HEADER=256*1024
MAX_CONFIG=64*1024
MAX_SMALL_FILES=4
CACHE_BYTES=4*1024*1024
CACHE_ENTRIES=64
CACHE_SECONDS=300
_CACHE_GUARD=threading.Lock()
_REPO=re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\Z")
_REVISION=re.compile(r"[a-fA-F0-9]{40}\Z")
_SHA=re.compile(r"[a-fA-F0-9]{64}\Z")
class _Stop(Exception):
    def __init__(self, status, reason, **details):
        self.status, self.reason = status, reason
        self.details = details
        super().__init__(reason)


class _Cancelled(Exception):
    pass


def _safe_path(value):
    if (not isinstance(value, str) or not value or len(value) > 512 or "\\" in value
            or any(ord(char) < 32 for char in value) or any(char in value for char in ("?", "#", ":", "%"))):
        raise ValueError("The source file path is invalid.")
    path = PurePosixPath(value)
    if path.is_absolute() or any(part in ("", ".", "..") for part in value.split("/")):
        raise ValueError("The source file path is invalid.")
    return value


def _public_url(url):
    parsed = urlsplit(url)
    hostname = parsed.hostname or ""
    return (parsed.scheme == "https" and not parsed.username and not parsed.password
            and parsed.port in (None, 443)
            and (hostname == "huggingface.co" or hostname.endswith(".huggingface.co") or hostname.endswith(".hf.co")))


class _PublicRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, new_url):
        if not _public_url(new_url):
            raise ValueError("The public model source redirected outside the allowed HTTPS hosts.")
        return super().redirect_request(request, fp, code, message, headers, new_url)


_OPENER = build_opener(_PublicRedirect())


def _open_url(request, timeout):
    """Small seam for deterministic HTTP fixtures; never receives user URLs."""
    return _OPENER.open(request, timeout=timeout)


def _json(raw):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("Duplicate JSON keys are not valid verification evidence.")
            result[key] = value
        return result
    return json.loads(raw, object_pairs_hook=unique, parse_constant=lambda value: (_ for _ in ()).throw(ValueError("Non-finite JSON numbers are invalid.")))


def _cache(store):
    with _CACHE_GUARD:
        value = getattr(store, "_checkpoint_verification_cache", None)
        if value is None:
            value = {"items": OrderedDict(), "bytes": 0, "lock": threading.Lock()}
            store._checkpoint_verification_cache = value
        return value


class _Reader:
    def __init__(self, store, cancelled=None):
        self.started = time.monotonic()
        self.bytes = self.requests = 0
        self.cancelled = cancelled
        self.cache = _cache(store)

    def check(self):
        if self.cancelled is not None and self.cancelled.is_set():
            raise _Cancelled
        if time.monotonic() - self.started >= MAX_SECONDS:
            raise _Stop("error", "Verification reached its time limit. Completed checks are kept; retry this weight.")

    def read(self, url, limit, byte_range=None, total=None):
        self.check()
        if not _public_url(url) or urlsplit(url).hostname != "huggingface.co":
            raise ValueError("Invalid public model source URL.")
        key = (url, byte_range, total)
        with self.cache["lock"]:
            cached = self.cache["items"].get(key)
            if cached and time.monotonic() - cached[0] < CACHE_SECONDS:
                self.cache["items"].move_to_end(key)
                self.check()
                if len(cached[1]) > limit:
                    raise ValueError("Cached metadata exceeds the requested size limit.")
                return cached[1]
        if self.requests >= MAX_REQUESTS:
            raise _Stop("needs_review", "This repository needs more small-file checks than one bounded verification pass allows.")
        remaining = MAX_BYTES - self.bytes
        if remaining <= 0:
            raise _Stop("error", "Verification reached its small-file transfer limit. No checkpoint data was downloaded.")
        limit = min(limit, remaining)
        headers = {"User-Agent": "Mymio-Heart/0.1 checkpoint-verification", "Accept-Encoding": "identity"}
        if byte_range is not None:
            headers["Range"] = f"bytes={byte_range[0]}-{byte_range[1]}"
        self.requests += 1
        timeout = max(0.1, min(10, MAX_SECONDS - (time.monotonic() - self.started)))
        with _open_url(Request(url, headers=headers), timeout) as response:
            self.check()
            if not _public_url(response.geturl()):
                raise ValueError("The model source resolved outside allowed public HTTPS hosts.")
            status = response.status
            if byte_range is not None:
                # Do this BEFORE read(): a server ignoring Range must never
                # cause the multi-gigabyte weight body to be consumed.
                if status != 206:
                    raise _Stop("needs_review", "This weight source did not honor a header-only HTTP range request. Its checkpoint body was not read.")
                expected = f"bytes {byte_range[0]}-{byte_range[1]}/{total}"
                if response.headers.get("Content-Range") != expected:
                    raise ValueError("The model source returned a mismatched Content-Range.")
                if response.headers.get("Content-Encoding", "identity").lower() != "identity":
                    raise ValueError("Compressed HTTP ranges cannot verify checkpoint offsets.")
            elif status != 200:
                raise ValueError("The model source returned an unexpected small-file response.")
            declared = response.headers.get("Content-Length")
            if declared is not None and (not declared.isdigit() or int(declared) > limit):
                raise _Stop("needs_review", "A source metadata or vocabulary file exceeds the bounded verification limit.")
            chunks, length = [], 0
            while True:
                self.check()
                block = response.read(min(65536, limit - length + 1))
                if not block:
                    break
                length += len(block)
                self.bytes += len(block)
                if length > limit or self.bytes > MAX_BYTES:
                    raise _Stop("needs_review", "A source metadata or vocabulary file exceeds the bounded verification limit.")
                chunks.append(block)
            raw = b"".join(chunks)
            if declared is not None and len(raw) != int(declared):
                raise ValueError("The source returned a truncated small file.")
            if byte_range is not None and len(raw) != byte_range[1] - byte_range[0] + 1:
                raise ValueError("The source returned a truncated checkpoint header range.")
        self.check()
        with self.cache["lock"]:
            previous = self.cache["items"].pop(key, None)
            if previous:
                self.cache["bytes"] -= len(previous[1])
            self.cache["items"][key] = (time.monotonic(), raw)
            self.cache["bytes"] += len(raw)
            while len(self.cache["items"]) > CACHE_ENTRIES or self.cache["bytes"] > CACHE_BYTES:
                _, removed = self.cache["items"].popitem(last=False)
                self.cache["bytes"] -= len(removed[1])
        return raw

    def metadata(self, repo, revision, focus=None):
        url = f"https://huggingface.co/api/models/{repo}/revision/{revision}?blobs=true"
        try:
            value = _json(self.read(url, MAX_METADATA))
        except _Stop as error:
            if "exceeds the bounded" not in error.reason or focus is None:
                raise
            # Dataset-heavy repositories can have multi-megabyte sibling lists.
            # Read only model identity/card fields, then the weight's directory
            # and ancestor directories. Never fetch a recursive dataset tree.
            compact = f"https://huggingface.co/api/models/{repo}/revision/{revision}?" + urlencode([("expand[]", field) for field in ("sha", "private", "gated", "disabled", "cardData")])
            value = _json(self.read(compact, MAX_CONFIG))
            if not isinstance(value, dict):
                raise ValueError("The compact model source metadata is invalid.")
            siblings = []
            parent = PurePosixPath(focus).parent
            directories = (parent, *parent.parents)
            if len(directories) > MAX_SMALL_FILES:
                raise _Stop("needs_review", "This deeply nested repository needs a narrower tokenizer/configuration selection.")
            for directory in directories:
                relative = "" if str(directory) == "." else "/" + quote(str(directory), safe="/")
                tree_url = f"https://huggingface.co/api/models/{repo}/tree/{revision}{relative}?recursive=false&expand=false&limit=1000"
                tree = _json(self.read(tree_url, MAX_METADATA))
                if not isinstance(tree, list) or len(tree) >= 1000:
                    raise _Stop("needs_review", "This source directory exceeds the bounded nonrecursive file inventory. Select its exact files manually.")
                for entry in tree:
                    if isinstance(entry, dict) and entry.get("type") == "file":
                        siblings.append({**entry, "rfilename": entry.get("path")})
            value["siblings"] = siblings
        if not isinstance(value, dict) or str(value.get("sha", "")).lower() != revision.lower():
            raise ValueError("The source did not confirm the requested immutable revision.")
        if str(value.get("id", value.get("modelId", repo))).lower() != repo.lower():
            raise ValueError("The source returned a different repository identity.")
        if value.get("gated") or value.get("private") or value.get("disabled"):
            raise _Stop("unavailable", "This pinned source is private, disabled or requires access approval. No credentials are collected.")
        files = {}
        for entry in value.get("siblings", []):
            if not isinstance(entry, dict):
                continue
            try:
                filename = _safe_path(entry.get("rfilename"))
            except ValueError:
                continue
            if filename in files:
                raise ValueError("The pinned source lists duplicate file paths.")
            files[filename] = entry
        return value, files, url

    def file(self, repo, revision, filename, limit):
        return self.read(_resolve(repo, revision, filename), limit)


def _resolve(repo, revision, filename):
    return f"https://huggingface.co/{repo}/resolve/{revision}/{quote(_safe_path(filename), safe='/')}"


def _file_size(entry):
    value = entry.get("size")
    if value is None and isinstance(entry.get("lfs"), dict):
        value = entry["lfs"].get("size")
    return value if type(value) is int and 0 < value < 64 * 1024 ** 3 else None


def _weight_hash(entry):
    lfs = entry.get("lfs")
    value = (lfs.get("sha256") or lfs.get("oid")) if isinstance(lfs, dict) else None
    if isinstance(value, str):
        value = value.removeprefix("sha256:").lower()
    return value if isinstance(value, str) and _SHA.fullmatch(value) else None



_IGNORED_CONFIG_FIELDS={"transformers_version","dtype","torch_dtype","id2label","label2id","return_dict","output_attentions","output_hidden_states","is_local"}


def _normalize_config(value):
    if isinstance(value,dict):
        if "auto_map" in value:
            raise ValueError("Remote code is not an accepted model dependency.")
        return {key:_normalize_config(item) for key,item in value.items() if key not in _IGNORED_CONFIG_FIELDS and not key.startswith("_")}
    if isinstance(value,list): return [_normalize_config(item) for item in value]
    return value


def _digest(value):
    return hashlib.sha256(json.dumps(value,sort_keys=True,separators=(",",":")).encode()).hexdigest()


def _header(reader,repo,revision,filename,size):
    start=reader.read(_resolve(repo,revision,filename),8,(0,7),size)
    length=struct.unpack("<Q",start)[0]
    if not 0<length<=MAX_HEADER or length+8>=size:
        raise ValueError("The safetensors header is missing or too large.")
    header=_json(reader.read(_resolve(repo,revision,filename),length,(8,7+length),size))
    if not isinstance(header,dict) or not 1<=len(header)<=5000: raise ValueError("Invalid safetensors header.")
    dtypes={"F16":2,"BF16":2,"F32":4,"I64":8,"I32":4}
    signature,regions,count={},[],0
    for key,item in header.items():
        if key=="__metadata__":continue
        if not isinstance(item,dict) or item.get("dtype") not in dtypes:raise ValueError("Unsupported tensor descriptor.")
        shape=item.get("shape");offsets=item.get("data_offsets")
        if not isinstance(shape,list) or not shape or not all(type(v) is int and 0<v<=2**24 for v in shape):raise ValueError("Invalid tensor shape.")
        if not isinstance(offsets,list) or len(offsets)!=2 or not all(type(v) is int for v in offsets):raise ValueError("Invalid tensor offsets.")
        elements=math.prod(shape)
        if offsets[0]<0 or offsets[1]-offsets[0]!=elements*dtypes[item['dtype']] or offsets[1]>size-8-length:raise ValueError("Tensor offsets do not match the pinned file size.")
        regions.append(offsets);count+=elements
        signature[key]=[shape,"float" if item['dtype'] in {"F16","BF16","F32"} else item['dtype']]
    position=0
    for begin,end in sorted(regions):
        if begin!=position:raise ValueError("Tensor regions overlap or leave an unexplained gap.")
        position=end
    if position!=size-8-length:raise ValueError("Tensor payload size mismatch.")
    return _digest(signature),count


def verify_candidate(store,candidate,progress=None,cancelled=None,architecture=None):
    from .catalog import CATALOG,REQUIRED_FILES
    reference=CATALOG[0]
    reader=_Reader(store,cancelled)
    checks=[]
    def check(name,detail): checks.append({"name":name,"status":"passed","detail":detail})
    result={"checks":checks,"verification_tier":"pinned_bundle"}
    try:
        repo=candidate.get("repo");revision=candidate.get("revision")
        if not isinstance(repo,str) or not _REPO.fullmatch(repo) or not isinstance(revision,str) or not _REVISION.fullmatch(revision):
            raise ValueError("Choose a public model with a fixed source revision.")
        if architecture not in (None,"OmniVoice") or candidate.get("filename")!="model.safetensors":
            raise _Stop("unsupported","This runtime accepts complete OmniVoice bundles, not individual checkpoints or audio-tokenizer files.")
        if progress:progress("Checking the full OmniVoice model, text tokenizer and audio tokenizer bundle.")
        info,files,_=reader.metadata(repo,revision,"model.safetensors")
        missing=sorted(REQUIRED_FILES-set(files))
        if missing:raise _Stop("needs_files","The OmniVoice bundle is incomplete: "+", ".join(missing))
        check("complete_bundle","All required text-tokenizer, model and audio-tokenizer files are listed at one immutable revision.")
        assets=[]
        for filename in sorted(REQUIRED_FILES):
            size=_file_size(files[filename]);digest=_weight_hash(files[filename])
            if size is None:raise _Stop("needs_files","A required source file has no verified size: "+filename)
            if filename in reference['config_signatures']:
                raw=reader.file(repo,revision,filename,MAX_CONFIG)
                actual=_digest(_normalize_config(_json(raw)))
                if actual!=reference['config_signatures'][filename]:
                    raise _Stop("unsupported","The "+filename+" configuration is not the supported complete OmniVoice architecture/tokenizer pair.")
                digest=hashlib.sha256(raw).hexdigest()
                check(filename,"Built-in OmniVoice / Qwen3 / HiggsAudioV2 configuration matches; remote repository code is not used.")
            if not digest:raise _Stop("needs_review","The source does not publish the full SHA-256 for "+filename)
            assets.append({"filename":filename,"size_bytes":size,"sha256":digest})
        by_name={asset['filename']:asset for asset in assets}
        expected={asset['filename']:asset for asset in reference['files']}
        if by_name['tokenizer.json']['sha256']!=expected['tokenizer.json']['sha256']:
            raise _Stop("unsupported","This text tokenizer is not the verified matching OmniVoice vocabulary. Filename and embedding size alone do not establish compatibility.")
        if by_name['audio_tokenizer/model.safetensors']['sha256']!=expected['audio_tokenizer/model.safetensors']['sha256']:
            raise _Stop("unsupported","The bundled audio tokenizer differs from the trained OmniVoice codec; matching tensor shapes alone do not establish codebook compatibility.")
        counts={}
        for filename in ['model.safetensors','audio_tokenizer/model.safetensors']:
            signature,counts[filename]=_header(reader,repo,revision,filename,by_name[filename]['size_bytes'])
            if signature!=reference['header_signatures'][filename]:raise _Stop("unsupported","The complete tensor shapes do not match the supported OmniVoice architecture: "+filename)
            check(filename,"Complete safetensors tensor names, dimensions, dtypes and byte ranges match the supported architecture; no tensor data loaded.")
        languages=candidate.get('languages') or ['Unspecified']
        codes=candidate.get('language_codes') or ['und']
        if len(codes)!=len(languages):
            languages,codes=['Unspecified'],['und']
        manifest={**{key:value for key,value in candidate.items() if key in ['id','name','repo','revision','source_url','license','languages','language_codes']},'engine':'omnivoice','model':'OmniVoice','filename':'model.safetensors','files':assets,'size_bytes':sum(a['size_bytes'] for a in assets),'bundle_size_bytes':sum(a['size_bytes'] for a in assets),'weight_sha256':by_name['model.safetensors']['sha256'],'languages':languages,'language_codes':codes,'supports_training':True,'training_method':'LoRA','supports_voice_cloning':True,'sample_rate':24000,'parameter_count':counts['model.safetensors'],'codec_parameter_count':counts['audio_tokenizer/model.safetensors'],'config_signatures':reference['config_signatures'],'header_signatures':reference['header_signatures']}
        result.update(status='verified',reason='Complete pinned OmniVoice bundle verified. Download remains a separate action; cloning quality has not been tested for this weight.',manifest=manifest)
    except _Cancelled:raise
    except _Stop as error:result.update(status=error.status,reason=error.reason)
    except HTTPError as error:result.update(status='unavailable' if error.code in (401,403,404) else 'error',reason='The public source could not be inspected (HTTP '+str(error.code)+'). Existing models are kept.')
    except (ValueError,OSError,URLError,TimeoutError,KeyError,TypeError) as error:result.update(status='error',reason=str(error)[:2000] or 'The source metadata could not be verified.')
    return result

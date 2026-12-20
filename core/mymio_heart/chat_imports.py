"""User-selected GGUF models; import metadata never executes repository code.

Language coverage and format are user declarations, not compatibility claims.
Native architecture/template support is established only when inference runs.
"""
from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import math
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import struct
from typing import Literal

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field, field_validator
from .bounded_multipart import bounded_multipart
from .storage import Store, new_id

MAX_LOCAL_BYTES = 2 * 1024 ** 3
MAX_MULTIPART_OVERHEAD = 1024 ** 2
MAX_IMPORTS = 100
RESERVE_BYTES = 64 * 1024 ** 2
LANGUAGE_NAMES = {'en': 'English', 'pl': 'Polish', 'sv': 'Swedish', 'fr': 'French',
                  'it': 'Italian', 'es': 'Spanish', 'de': 'German'}
ChatFormat = Literal['auto', 'gguf-native', 'chatml', 'llama-3', 'qwen-nonthinking']
# GGML on-disk (elements per block, bytes per block), as defined by
# ggml-org/llama.cpp/gguf-py/gguf/constants.py. This validates byte spans;
# native runtime support for a type/architecture is a separate check.
GGML_BLOCKS = {
    0: (1, 4), 1: (1, 2), 2: (32, 18), 3: (32, 20),
    6: (32, 22), 7: (32, 24), 8: (32, 34), 9: (32, 36),
    10: (256, 84), 11: (256, 110), 12: (256, 144), 13: (256, 176),
    14: (256, 210), 15: (256, 292), 16: (256, 66), 17: (256, 74),
    18: (256, 98), 19: (256, 50), 20: (32, 18), 21: (256, 110),
    22: (256, 82), 23: (256, 136), 24: (1, 1), 25: (1, 2),
    26: (1, 4), 27: (1, 8), 28: (1, 8), 29: (256, 56), 30: (1, 2),
    34: (256, 54), 35: (256, 66), 39: (32, 17), 40: (64, 36),
    41: (128, 18), 42: (64, 18), 43: (1, 1),
}


class _BoundedImportRoute(APIRoute):
    """Enforce the body limit before the multipart parser can fill temp disk."""
    def get_route_handler(self):
        original = super().get_route_handler()

        async def limited(request: Request):
            if not request.url.path.endswith('/file'):
                return await original(request)
            maximum = MAX_LOCAL_BYTES + MAX_MULTIPART_OVERHEAD
            detail = 'Local GGUF uploads are limited to 2 GB. Use the Hugging Face import for a larger public model.'
            return await bounded_multipart(request, original, maximum, detail)

        return limited


router = APIRouter(prefix='/api/chat/imports', tags=['Custom local chat models'], route_class=_BoundedImportRoute)


def imported_models(store: Store) -> list[dict]:
    with store.lock:
        return deepcopy(store.data.get('chat_imports', []))


def imported_entry(store: Store, identifier: str) -> dict | None:
    return next((entry for entry in imported_models(store) if entry['id'] == identifier), None)


def _languages(values: list[str]) -> list[str]:
    result = list(dict.fromkeys(value.strip().lower() for value in values))
    if not result or len(result) > 7 or any(code not in LANGUAGE_NAMES for code in result):
        raise ValueError('Choose at least one supported reply language for this model.')
    return result


class HuggingFaceImport(BaseModel):
    model_config = ConfigDict(extra='forbid')
    name: str | None = Field(default=None, max_length=100)
    repo: str = Field(min_length=3, max_length=193, pattern=r'^[A-Za-z0-9_-]+/[A-Za-z0-9_.-]+$')
    filename: str = Field(min_length=6, max_length=220)
    language_codes: list[str] = Field(min_length=1, max_length=7)
    chat_format: ChatFormat = 'auto'

    @field_validator('repo')
    @classmethod
    def valid_repo(cls, value):
        if any(part.startswith(('.', '-')) or '..' in part for part in value.split('/')):
            raise ValueError('Use a public Hugging Face owner/repository name.')
        return value

    @field_validator('filename')
    @classmethod
    def valid_filename(cls, value):
        path = PurePosixPath(value)
        if (not re.fullmatch(r'[A-Za-z0-9_./-]+\.gguf', value, re.IGNORECASE)
                or path.is_absolute() or any(part in ('.', '..', '') for part in value.split('/'))
                or re.search(r'-\d{5}-of-\d{5}\.gguf$', value, re.IGNORECASE)):
            raise ValueError('Choose one complete .gguf file using its repository-relative path. Split models are not supported.')
        return value

    @field_validator('language_codes')
    @classmethod
    def valid_languages(cls, value):
        return _languages(value)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _format(value: str) -> str:
    return 'gguf-native' if value == 'auto' else value


def _base_entry(name: str, languages: list[str], chat_format: str) -> dict:
    return {'id': 'imported-' + new_id(), 'name': name[:100], 'parameters': 'Custom',
            'quantization': 'GGUF', 'language_codes': languages,
            'languages': [LANGUAGE_NAMES[code] for code in languages],
            'language_focus': 'specialist' if len(languages) == 1 else 'multilingual',
            'chat_format': _format(chat_format), 'context_length': 4096,
            'license': 'User supplied; check the source license', 'source_url': '',
            'speed_hint': 'User-declared languages and reply format. Speed and native compatibility are untested until the model runs.',
            'recommended': False, 'experimental': True, 'verification': 'user_import',
            'user_import': True, 'language_coverage': 'user-declared', 'imported_at': _now()}


def _commit(store: Store, entry: dict, record: dict | None = None) -> None:
    with store.lock:
        old_imports = store.data.get('chat_imports')
        old_models = store.data.get('chat_models')
        if len(old_imports or []) >= MAX_IMPORTS:
            raise HTTPException(409, 'This data folder already has 100 custom models.')
        try:
            store.data['chat_imports'] = [*(old_imports or []), deepcopy(entry)]
            if record:
                store.data['chat_models'] = [*(old_models or []), record]
            store.save()
        except Exception as error:
            for key, previous in [('chat_imports', old_imports), ('chat_models', old_models)]:
                if previous is None:
                    store.data.pop(key, None)
                else:
                    store.data[key] = previous
            raise HTTPException(503, 'The custom model could not be saved. Free some space and import it again.') from error


def _public(entry: dict, *, ready: bool) -> dict:
    return {**{key: value for key, value in entry.items() if key != 'sha256'},
            'status': 'ready' if ready else 'available', 'recommended_for': []}


def _public_hf_manifest(repo: str, filename: str) -> dict:
    from huggingface_hub import HfApi
    from huggingface_hub.errors import HfHubHTTPError
    try:
        # No implicit account tokens, private repositories, weight download,
        # Python configuration imports, or trust_remote_code.
        info = HfApi(token=False).model_info(repo, files_metadata=True, timeout=15, token=False)
    except HfHubHTTPError as error:
        status = getattr(error.response, 'status_code', None)
        raise HTTPException(422 if status in (401, 403, 404) else 502,
                            'This public model could not be read. Check the repository name and public access, then retry.') from error
    except Exception as error:
        raise HTTPException(502, 'Hugging Face metadata is unavailable. Check your connection and retry.') from error
    if getattr(info, 'gated', False) or getattr(info, 'disabled', False):
        raise HTTPException(422, 'This repository requires access approval or is disabled. Use a public model, or import a GGUF you have downloaded with permission.')
    revision = info.sha or ''
    candidate = next((item for item in info.siblings or [] if item.rfilename == filename), None)
    if candidate is None:
        raise HTTPException(422, 'That exact GGUF file is not in this repository. Copy its path from the model file list.')
    lfs = candidate.lfs
    digest = (lfs.get('sha256') if isinstance(lfs, dict) else getattr(lfs, 'sha256', None)) if lfs else None
    size = candidate.size
    if not (re.fullmatch(r'[a-fA-F0-9]{40}', revision)
            and re.fullmatch(r'[a-fA-F0-9]{64}', digest or '')
            and isinstance(size, int) and 24 < size <= 64 * 1024 ** 3):
        raise HTTPException(422, 'This file has no complete immutable revision, SHA-256 and size metadata. Import a local GGUF instead.')
    card = info.card_data
    license_name = card.get('license') if card and hasattr(card, 'get') else None
    return {'revision': revision.lower(), 'sha256': digest.lower(), 'size_bytes': size,
            **({'license': license_name[:160]} if isinstance(license_name, str) and license_name else {})}


@router.post('/huggingface', status_code=201)
def add_huggingface(payload: HuggingFaceImport, request: Request):
    store = request.app.state.store
    if len(imported_models(store)) >= MAX_IMPORTS:
        raise HTTPException(409, 'This data folder already has 100 custom models.')
    manifest = _public_hf_manifest(payload.repo, payload.filename)
    entry = _base_entry((payload.name or '').strip() or PurePosixPath(payload.filename).stem,
                        payload.language_codes, payload.chat_format)
    entry.update(manifest, repo=payload.repo, filename=payload.filename, source_kind='huggingface',
                 source_url=f'https://huggingface.co/{payload.repo}/blob/{manifest["revision"]}/{payload.filename}',
                 downloadable=True)
    _commit(store, entry)
    # A separate, explicit Download action is still required.
    return _public(entry, ready=False)


class InvalidGGUF(ValueError):
    pass


class _Header:
    """Bounded GGUF v2/v3 metadata reader. Does not import native libraries."""
    def __init__(self, path: Path):
        self.source = path.open('rb')
        self.size = path.stat().st_size
        self.limit = min(self.size, 32 * 1024 ** 2)

    def read(self, size: int) -> bytes:
        if size < 0 or self.source.tell() + size > self.limit:
            raise InvalidGGUF('The GGUF metadata is truncated or exceeds the 32 MB inspection limit.')
        value = self.source.read(size)
        if len(value) != size:
            raise InvalidGGUF('The GGUF file is truncated.')
        return value

    def unpack(self, fmt: str):
        return struct.unpack('<' + fmt, self.read(struct.calcsize('<' + fmt)))[0]

    def string(self, keep=False, max_size=8 * 1024 ** 2):
        size = self.unpack('Q')
        if size > max_size:
            raise InvalidGGUF('A GGUF metadata string exceeds the inspection limit.')
        value = self.read(size)
        if not keep:
            return None
        try:
            return value.decode('utf-8')
        except UnicodeDecodeError as error:
            raise InvalidGGUF('The GGUF metadata contains invalid text.') from error

    def value(self, kind: int, keep=False):
        formats = {0: 'B', 1: 'b', 2: 'H', 3: 'h', 4: 'I', 5: 'i', 6: 'f', 7: '?', 10: 'Q', 11: 'q', 12: 'd'}
        if kind in formats:
            return self.unpack(formats[kind])
        if kind == 8:
            return self.string(keep)
        if kind == 9:
            element, count = self.unpack('I'), self.unpack('Q')
            if count > 1_000_000 or element not in (*formats, 8):
                raise InvalidGGUF('This GGUF array exceeds the inspection limits or uses an unsupported type.')
            if element in formats:
                self.read(count * struct.calcsize('<' + formats[element]))
            else:
                for _ in range(count):
                    self.string()
            return None
        raise InvalidGGUF('The GGUF metadata contains an unsupported value type.')


def inspect_gguf(path: Path, *, extra_fields=()) -> dict:
    header = _Header(path)
    try:
        if header.read(4) != b'GGUF' or header.unpack('I') not in (2, 3):
            raise InvalidGGUF('Choose a GGUF version 2 or 3 model file.')
        tensors, count = header.unpack('Q'), header.unpack('Q')
        if not 1 <= tensors <= 1_000_000 or not 1 <= count <= 100_000:
            raise InvalidGGUF('This GGUF has invalid tensor or metadata counts.')
        result = {}
        fields = {'general.architecture', 'general.name', 'general.size_label', 'general.file_type', 'general.alignment',
                  'tokenizer.chat_template', 'tokenizer.chat_template.default', 'split.count', *extra_fields}
        for _ in range(count):
            key = header.string(True, 1024)
            kind = header.unpack('I')
            value = header.value(kind, key in fields)
            if key in fields:
                if key in result:
                    raise InvalidGGUF('The GGUF repeats a required metadata field.')
                result[key] = value
        if not isinstance(result.get('general.architecture'), str) or not 1 <= len(result['general.architecture']) <= 128:
            raise InvalidGGUF('This GGUF does not declare a model architecture.')
        if result.get('split.count', 1) != 1:
            raise InvalidGGUF('Split GGUF models are not supported. Choose one complete file.')
        for key in ('tokenizer.chat_template', 'tokenizer.chat_template.default'):
            template = result.get(key)
            if template is not None and (not isinstance(template, str) or '\0' in template or len(template.encode('utf-8')) > 65536):
                raise InvalidGGUF('This GGUF chat template exceeds the 64 KB limit or uses an unsupported shape.')
        # Confirm the tensor-info table exists and its declared byte offsets fit
        # the file. Native architecture support remains an inference-time check.
        alignment = result.get('general.alignment', 32)
        if not isinstance(alignment, int) or not 1 <= alignment <= 4096 or alignment & (alignment - 1):
            raise InvalidGGUF('The GGUF tensor alignment is invalid.')
        tensor_spans = []
        for _ in range(tensors):
            header.string(False, 1024)
            dimensions = header.unpack('I')
            if not 1 <= dimensions <= 4:
                raise InvalidGGUF('The GGUF tensor dimensions are invalid.')
            shape = [header.unpack('Q') for _ in range(dimensions)]
            if any(dimension == 0 for dimension in shape):
                raise InvalidGGUF('The GGUF contains an empty tensor.')
            kind, offset = header.unpack('I'), header.unpack('Q')
            block = GGML_BLOCKS.get(kind)
            if not block:
                raise InvalidGGUF('This GGUF uses an unsupported tensor storage type. Choose a standard quantization such as Q4_K_M, Q8_0 or F16.')
            if shape[0] % block[0] or offset % alignment:
                raise InvalidGGUF('The GGUF tensor block dimensions or data alignment are invalid.')
            length = math.prod(shape) // block[0] * block[1]
            tensor_spans.append((offset, offset + length))
        data_start = (header.source.tell() + alignment - 1) // alignment * alignment
        if any(data_start + end > header.size for _, end in tensor_spans):
            raise InvalidGGUF('The GGUF tensor data is truncated.')
        ordered = sorted(tensor_spans)
        if any(start < previous_end for (_, previous_end), (start, _) in zip(ordered, ordered[1:])):
            raise InvalidGGUF('The GGUF tensor data overlaps.')
        return result
    finally:
        header.source.close()


def _store_local(store: Store, upload: UploadFile, name: str, languages: list[str], chat_format: str) -> dict:
    original = (upload.filename or '').replace('\\', '/').rsplit('/', 1)[-1]
    if not original.lower().endswith('.gguf') or re.search(r'-\d{5}-of-\d{5}\.gguf$', original, re.IGNORECASE):
        raise HTTPException(422, 'Choose one complete .gguf model file.')
    source = upload.file
    source.seek(0, os.SEEK_END)
    size = source.tell()
    source.seek(0)
    if size > MAX_LOCAL_BYTES:
        raise HTTPException(413, 'Local GGUF uploads are limited to 2 GB. Use the Hugging Face import for a larger public model.')
    if size <= 24:
        raise HTTPException(422, 'This GGUF file is empty or truncated.')
    if shutil.disk_usage(store.root).free < size + RESERVE_BYTES:
        raise HTTPException(507, 'There is not enough free space to copy this model. Free space and import it again.')
    entry = _base_entry(name.strip() or Path(original).stem, languages, chat_format)
    destination = store.root / 'chat' / 'models' / entry['id'] / 'model.gguf'
    if not destination.resolve().is_relative_to(store.root):
        raise HTTPException(400, 'The model path must stay inside this data folder.')
    destination.parent.mkdir(parents=True, exist_ok=False)
    committed = False
    try:
        digest = hashlib.sha256()
        amount = 0
        with destination.open('xb') as target:
            for chunk in iter(lambda: source.read(1024 ** 2), b''):
                amount += len(chunk)
                if amount > MAX_LOCAL_BYTES:
                    raise HTTPException(413, 'Local GGUF uploads are limited to 2 GB.')
                digest.update(chunk)
                target.write(chunk)
        metadata = inspect_gguf(destination)
        template = metadata.get('tokenizer.chat_template') or metadata.get('tokenizer.chat_template.default')
        if _format(chat_format) == 'gguf-native' and (not isinstance(template, str) or not template.strip()):
            raise HTTPException(422, 'This file has no embedded chat template. Choose its documented ChatML, Llama 3 or Qwen format and import it again.')
        entry.update(repo=None, revision='local', filename='model.gguf', source_kind='file',
                     downloadable=False, size_bytes=amount, sha256=digest.hexdigest(),
                     architecture=metadata['general.architecture'])
        if isinstance(metadata.get('general.size_label'), str):
            entry['parameters'] = metadata['general.size_label'][:40]
        _commit(store, entry, {'id': entry['id'], 'sha256': entry['sha256'], 'mtime_ns': destination.stat().st_mtime_ns})
        committed = True
        return _public(entry, ready=True)
    except InvalidGGUF as error:
        raise HTTPException(422, str(error)) from error
    except OSError as error:
        raise HTTPException(507, 'The model could not be copied. Check free space and folder access, then retry.') from error
    finally:
        if not committed:
            destination.unlink(missing_ok=True)
            destination.parent.rmdir()


@router.post('/file', status_code=201)
def add_file(request: Request, file: UploadFile = File(...), name: str = Form('', max_length=100),
             language_codes: str = Form(..., max_length=100), chat_format: ChatFormat = Form('auto')):
    try:
        try:
            languages = _languages(language_codes.split(','))
        except ValueError as error:
            raise HTTPException(422, str(error)) from error
        if len(imported_models(request.app.state.store)) >= MAX_IMPORTS:
            raise HTTPException(409, 'This data folder already has 100 custom models.')
        return _store_local(request.app.state.store, file, name, languages, chat_format)
    finally:
        file.file.close()

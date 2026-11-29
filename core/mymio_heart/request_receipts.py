"""Atomic, content-bound receipts for explicitly retried local writes."""
from __future__ import annotations

import asyncio
from copy import deepcopy
import hashlib
import json
import re

from fastapi import HTTPException


def request_identifier(value):
    if value is not None and (type(value) is not str or re.fullmatch(r'[a-f0-9]{32}', value) is None):
        raise HTTPException(422, 'A request ID must contain exactly 32 lowercase hexadecimal characters.')
    return value


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=True, sort_keys=True,
                                     separators=(',', ':'), allow_nan=False).encode()).hexdigest()


async def upload_digest(upload, maximum, label):
    """Hash actual source bytes without allocating the whole upload in memory."""
    digest, total = hashlib.sha256(), 0
    try:
        while packet := await upload.read(1024 * 1024):
            total += len(packet)
            if total > maximum:
                raise HTTPException(413, f'{label} exceeds its upload size limit.')
            digest.update(packet)
    finally:
        await upload.seek(0)
    return digest.hexdigest()


async def owned_thread(function, *args, **kwargs):
    """Join bounded native preparation before cancellation releases its receipt."""
    worker = asyncio.create_task(asyncio.to_thread(function, *args, **kwargs))
    interrupted = False
    while True:
        try:
            result = await asyncio.shield(worker)
            break
        except asyncio.CancelledError:
            interrupted = True
            if worker.done():
                try:
                    worker.result()
                except BaseException:
                    pass
                raise
        except BaseException:
            if interrupted:
                raise asyncio.CancelledError()
            raise
    if interrupted:
        raise asyncio.CancelledError()
    return result


class RequestReceipt:
    """Reserve a key in memory; persist it only with its successful resource."""
    def __init__(self, store, operation, request_id):
        self.store, self.operation = store, operation
        self.request_id = request_identifier(request_id)
        self.key = f'{operation}:{request_id}' if request_id is not None else None

    def __enter__(self):
        if self.key is not None:
            with self.store.lock:
                pending = getattr(self.store, '_pending_request_receipts', None)
                if pending is None:
                    pending = self.store._pending_request_receipts = set()
                if self.key in pending:
                    raise HTTPException(409, 'This request is still being processed. Refresh the saved recordings, profiles, datasets or jobs before retrying.')
                pending.add(self.key)
        return self

    def __exit__(self, *_):
        if self.key is not None:
            with self.store.lock:
                self.store._pending_request_receipts.discard(self.key)

    def replay(self, content_fingerprint, *, compatible_fingerprints=()):
        if self.key is None:
            return None
        with self.store.lock:
            receipts = self.store.data.get('_request_receipts', {})
            if not isinstance(receipts, dict):
                raise HTTPException(503, 'Saved request receipts need attention. Your existing resources are kept.')
            previous = receipts.get(self.key)
            if previous is None:
                return None
            if not isinstance(previous, dict) or previous.get('fingerprint') not in (content_fingerprint, *compatible_fingerprints):
                raise HTTPException(409, 'This request ID was already used for different content. Start a new request for the changed input.')
            collection = previous.get('collection')
            if collection not in ('references', 'profiles', 'training_datasets', 'jobs', 'chat_personas'):
                raise HTTPException(409, 'The saved request cannot be reconciled. Refresh the resource list before starting a new request.')
            resource = next((item for item in self.store.data.get(collection, [])
                             if item.get('id') == previous.get('resource_id')), None)
            if resource is None:
                raise HTTPException(409, 'The resource from this saved request is no longer available. Refresh the resource list before starting a new request.')
            result = deepcopy(resource)
            if collection == 'profiles':
                # A later edit may have a newer token. A replay acknowledges this
                # request without rewriting that newer saved profile or receipt.
                result['request_id'] = self.request_id
            return result

    def append(self, collection, item, content_fingerprint, failure_message, *, translate_errors=True, replace_id=None):
        with self.store.lock:
            existed = collection in self.store.data
            previous = self.store.data.get(collection, [])
            had_receipts = '_request_receipts' in self.store.data
            receipts = self.store.data.get('_request_receipts', {})
            if self.key is not None:
                item = {**item, 'request_id': self.request_id}
            try:
                self.store.data[collection] = [item if existing['id'] == replace_id else existing for existing in previous] if replace_id is not None else [*previous, item]
                if self.key is not None:
                    self.store.data['_request_receipts'] = {**receipts, self.key: {
                        'fingerprint': content_fingerprint, 'collection': collection, 'resource_id': item['id']}}
                self.store.save()
            except BaseException as error:
                if existed:
                    self.store.data[collection] = previous
                else:
                    self.store.data.pop(collection, None)
                if had_receipts:
                    self.store.data['_request_receipts'] = receipts
                else:
                    self.store.data.pop('_request_receipts', None)
                if translate_errors and isinstance(error, Exception):
                    raise HTTPException(503, failure_message) from error
                raise
        return item

"""Bounded retry receipts for explicit private speech auditions in one running Heart."""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
import time

from fastapi import HTTPException

from .observability import operation
from .request_receipts import fingerprint


def voice_signature(store, plan):
    if not plan or not plan.get('render_segments') or not plan.get('profile_id'):
        return None
    traits = (plan.get('speech_traits') or {}).get('rules', [])
    identifiers = dict.fromkeys([*(item['reference_id'] for item in plan['render_segments']),
                                 *(rule['reference_id'] for rule in traits if rule.get('reference_id'))])
    data = {'profile': store.find('profiles', plan['profile_id']), 'checkpoint': store.find('checkpoints', plan['checkpoint_id']),
            'references': [store.find('references', identifier) for identifier in identifiers]}
    from .fish_assets import CHECKPOINT_ID
    if plan['checkpoint_id'] != CHECKPOINT_ID:
        from .speech_cpu import requested_mode
        # A precision change can change the output. Do not reuse an audition
        # from another OmniVoice precision or prepared backend variant.
        data['speech_precision'] = 'int8' if requested_mode(store) == 'int8' else 'fp32'
        data['processing_device'] = store.processing_device
        data['speech_backend'] = (store.data.get('model_memory_settings') or {}).get('speech_backend', 'pytorch')
        if data['speech_backend'] == 'openvino' and data['checkpoint']:
            from .openvino_assets import selected_render_stamp
            from .openvino_backend import compatibility
            if not compatibility(data['checkpoint'], plan.get('generation')):
                data['openvino_variant'] = selected_render_stamp(store)
    from .omnivoice_runtime import checkpoint_fingerprint
    try:
        data['bundle_files'] = checkpoint_fingerprint(data['checkpoint'], store=store) if data['checkpoint'] else None
    except (OSError, ValueError, TypeError):
        data['bundle_files'] = None
    files = []
    for item in [data['checkpoint'], *data['references']]:
        for key in ('path', 'vocab_path'):
            path = item.get(key) if item else None
            try:
                stat = Path(path).stat() if path else None
                files.append((path, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_ino) if stat else None)
            except (OSError, ValueError, TypeError):
                files.append((path, None))
    data['files'] = files
    return fingerprint(data)


def _media_stamp(store, result):
    try:
        stat = store.file('audio', result['id'], 'wav').stat()
        return (stat.st_size, stat.st_mtime_ns, stat.st_ino) if stat.st_size else None
    except (KeyError, ValueError, TypeError, OSError):
        return None


@dataclass
class _Pending:
    signature: str
    task: asyncio.Task
    waiters: int = 0


class PersonaAuditions:
    """Share only explicitly retried takes. All map changes run on the app loop."""

    def __init__(self, *, max_entries=64, lifetime=1800, clock=time.monotonic):
        self.pending: dict[str, _Pending] = {}
        self.completed = OrderedDict()
        self.max_entries = max_entries
        self.lifetime = lifetime
        self.clock = clock

    @staticmethod
    def _check_signature(previous, supplied):
        if previous != supplied:
            raise HTTPException(409, 'The text, voice or delivery settings changed. Start a new private take.')

    async def run(self, state, identifier, signature, speech):
        now = self.clock()
        while self.completed and next(iter(self.completed.values()))[0] <= now:
            self.completed.popitem(last=False)
        previous = self.completed.get(identifier)
        if previous is not None:
            _, saved_signature, stamp, result = previous
            self._check_signature(saved_signature, signature)
            if _media_stamp(state.store, result) == stamp:
                return {**result, 'audition_id': identifier, 'audition_reused': True}
            del self.completed[identifier]

        entry = self.pending.get(identifier)
        joined = entry is not None
        if entry is not None:
            self._check_signature(entry.signature, signature)
            if entry.task.cancelling():
                raise HTTPException(409, 'Your previous preview is stopping. Retry when it has finished.')
        else:
            if len(self.pending) >= self.max_entries:
                raise HTTPException(429, 'Several private previews are already waiting. Try again when one finishes.')
            async def render():
                with operation(state.store, 'speech', 'Private persona voice preview', 'persona-audition:' + identifier):
                    output = await state.render_speech(speech)
                    stamp = _media_stamp(state.store, output)
                    if stamp is not None:
                        self.completed[identifier] = (self.clock() + self.lifetime, signature, stamp, output)
                        while len(self.completed) > self.max_entries:
                            self.completed.popitem(last=False)
                    return output
            entry = _Pending(signature, asyncio.create_task(render()))
            self.pending[identifier] = entry

        entry.waiters += 1
        try:
            result = await asyncio.shield(entry.task)
            return {**result, 'audition_id': identifier, 'audition_reused': joined}
        finally:
            entry.waiters -= 1
            if entry.waiters == 0:
                try:
                    if not entry.task.done():
                        entry.task.cancel()
                        # Native workers join and discard unpublished audio before
                        # another request may take over this ID or speech slot.
                        await asyncio.gather(entry.task, return_exceptions=True)
                finally:
                    if self.pending.get(identifier) is entry:
                        del self.pending[identifier]

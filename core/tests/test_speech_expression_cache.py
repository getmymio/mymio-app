"""Delivery cache ownership and model-identity tests; no native models load."""
import asyncio
from copy import deepcopy
import gc
import json
import os
from types import SimpleNamespace
import weakref

import pytest

from mymio_heart import chat, speech_expression as expression
from mymio_heart.sandbox import PrivateStore
from mymio_heart.storage import Store


@pytest.fixture
def local_model(tmp_path, monkeypatch):
    owner = Store(tmp_path / 'workspace')
    entry = deepcopy(chat._entry('qwen3-0.6b-q8'))
    path = chat._model_path(owner, entry)
    path.parent.mkdir(parents=True)
    path.write_bytes(b'GGUF local expression cache fixture')
    calls = []

    async def infer(store, selected, spans, language, timeout):
        calls.append((selected['id'], language, timeout))
        return {'text': json.dumps({'segments': [
            [span['index'], 'happy', 'normal', 'normal'] for span in spans]})}

    monkeypatch.setattr(expression, '_model', lambda store, settings, language: entry)
    monkeypatch.setattr(expression, 'infer_labels', infer)
    return SimpleNamespace(owner=owner, entry=entry, path=path, calls=calls)


def plan(store, text='Dziękuję za pomoc!', language='pl', **kwargs):
    return asyncio.run(expression.plan_text(store, text, language, **kwargs))


def test_private_snapshots_reuse_the_workspace_analysis_cache(local_model):
    first_view = PrivateStore(local_model.owner)
    second_view = PrivateStore(PrivateStore(local_model.owner))
    first = plan(first_view)
    repeated = plan(second_view)
    assert first['source'] == repeated['source'] == 'llm'
    assert repeated['reused_plan'] is True and len(local_model.calls) == 1
    assert repeated['segments'] == first['segments']
    with expression._cache_lock:
        assert local_model.owner in expression._cache
        assert first_view not in expression._cache and second_view not in expression._cache


@pytest.mark.parametrize('changed', ['settings', 'language', 'context'])
def test_private_settings_language_and_action_keep_separate_cache_entries(local_model, changed):
    first_view, second_view = PrivateStore(local_model.owner), PrivateStore(local_model.owner)
    first = plan(first_view, context={'kind': 'reply', 'action_name': 'Thank'})
    language, context = 'pl', {'kind': 'reply', 'action_name': 'Thank'}
    if changed == 'settings':
        second_view.data['speech_expression_settings'] = {'max_segments': 2, 'timeout_seconds': 6}
    elif changed == 'language':
        language = 'en'
    else:
        context['action_name'] = 'Hype'
    changed_plan = plan(second_view, language=language, supplied=first, context=context)
    assert changed_plan['source'] == 'llm' and not changed_plan.get('reused_plan')
    assert len(local_model.calls) == 2
    assert 'speech_expression_settings' not in local_model.owner.data


@pytest.mark.parametrize('changed', ['edited', 'replaced', 'revision', 'format'])
def test_same_model_id_cannot_reuse_old_file_or_entry_receipts(local_model, changed):
    first = plan(PrivateStore(local_model.owner))
    before = local_model.path.stat()
    if changed == 'edited':
        local_model.path.write_bytes(b'GGUF changed expression cache fixture with a different size')
    elif changed == 'replaced':
        replacement = local_model.path.with_suffix('.replacement')
        replacement.write_bytes(local_model.path.read_bytes())
        os.utime(replacement, ns=(before.st_atime_ns, before.st_mtime_ns))
        replacement.replace(local_model.path)
        after = local_model.path.stat()
        assert (after.st_size, after.st_mtime_ns) == (before.st_size, before.st_mtime_ns)
        assert (after.st_ino, after.st_ctime_ns) != (before.st_ino, before.st_ctime_ns)
    elif changed == 'revision':
        local_model.entry['revision'] = 'different-source-revision'
    else:
        local_model.entry['chat_format'] = 'changed-template'
    second = plan(PrivateStore(local_model.owner), supplied=first)
    assert second['model_id'] == first['model_id']
    assert second['_model_identity'] != first['_model_identity']
    assert not second.get('reused_plan') and len(local_model.calls) == 2


def test_internal_receipt_reuse_requires_current_model_and_readiness(local_model, monkeypatch):
    first = plan(local_model.owner)
    reused = plan(PrivateStore(local_model.owner), supplied=first)
    assert reused['reused_plan'] is True and len(local_model.calls) == 1
    monkeypatch.setattr(expression, '_model', lambda *args: None)
    unavailable = plan(local_model.owner, supplied=first)
    assert unavailable['source'] == 'punctuation' and unavailable['model_id'] is None
    assert not unavailable.get('reused_plan') and len(local_model.calls) == 1


def test_public_receipts_never_authorize_internal_reuse(local_model):
    first = plan(local_model.owner)
    public = expression.public_plan(first)
    assert not any(key.startswith('_') for key in public)
    with expression._cache_lock:
        expression._cache.pop(local_model.owner)
    repeated = plan(local_model.owner, supplied=public)
    assert repeated['source'] == 'llm' and not repeated.get('reused_plan')
    assert len(local_model.calls) == 2


def test_missing_file_identity_disables_receipt_and_cache_reuse(local_model):
    first = plan(local_model.owner)
    local_model.path.unlink()
    # Selection is deliberately stubbed as ready: file identity must still
    # fail closed instead of trusting the old supplied or cached result.
    second = plan(local_model.owner, supplied=first)
    third = plan(local_model.owner, supplied=second)
    assert second['source'] == third['source'] == 'llm'
    assert '_model_identity' not in second and '_model_identity' not in third
    assert not second.get('reused_plan') and not third.get('reused_plan')
    assert len(local_model.calls) == 3


def test_separate_workspaces_never_share_cached_analysis(local_model, tmp_path):
    second_owner = Store(tmp_path / 'other-workspace')
    second_path = chat._model_path(second_owner, local_model.entry)
    second_path.parent.mkdir(parents=True)
    second_path.write_bytes(local_model.path.read_bytes())
    first = plan(PrivateStore(local_model.owner))
    second = plan(PrivateStore(second_owner), supplied=first)
    assert second['source'] == 'llm' and not second.get('reused_plan')
    assert first['_model_identity'] != second['_model_identity']
    assert len(local_model.calls) == 2


def test_cache_is_bounded_per_workspace_and_does_not_keep_owner_alive(local_model, tmp_path):
    for index in range(65):
        plan(PrivateStore(local_model.owner), text=f'Dziękuję za pomoc {index}!')
    with expression._cache_lock:
        assert len(expression._cache[local_model.owner]) == 64
    assert not plan(local_model.owner, text='Dziękuję za pomoc 0!').get('reused_plan')
    assert plan(local_model.owner, text='Dziękuję za pomoc 64!')['reused_plan']
    assert len(local_model.calls) == 66

    def temporary_workspace():
        owner = Store(tmp_path / 'temporary-workspace')
        path = chat._model_path(owner, local_model.entry)
        path.parent.mkdir(parents=True)
        path.write_bytes(b'GGUF temporary fixture')
        plan(PrivateStore(owner))
        return weakref.ref(owner)

    owner_ref = temporary_workspace()
    gc.collect()
    assert owner_ref() is None


def test_cache_and_reused_receipts_are_independent_deep_copies(local_model):
    context = {'kind': 'reply', 'action_name': 'Thank'}
    first = plan(local_model.owner, context=context)
    expected = deepcopy(first['segments'])
    first['segments'][0]['emotion'] = 'angry'
    first['context']['action_name'] = 'Changed'
    second = plan(PrivateStore(local_model.owner), context=context)
    assert second['segments'] == expected and second['context'] == context
    third = plan(local_model.owner, supplied=second, context=context)
    third['segments'][0]['emotion'] = 'sad'
    third['context']['action_name'] = 'Also changed'
    assert second['segments'] == expected and second['context'] == context
    assert plan(local_model.owner, context=context)['segments'] == expected
    assert len(local_model.calls) == 1


@pytest.mark.parametrize('disabled', [False, True])
def test_deferred_and_disabled_paths_do_not_inspect_model_identity(local_model, monkeypatch, disabled):
    def forbidden(*args):
        pytest.fail('Deferred/off delivery must not select or inspect a model')

    monkeypatch.setattr(expression, '_model', forbidden)
    monkeypatch.setattr(expression, '_model_identity', forbidden)
    if disabled:
        local_model.owner.data['speech_expression_settings'] = {'enabled': False}
    result = plan(PrivateStore(local_model.owner), allow_inference=False)
    assert result['source'] == ('off' if disabled else 'punctuation')

"""Native speech RNG options cannot prevent the next delivery-analysis worker."""
import os
import sys

import pytest

from mymio_heart.chat_runtime import LocalChatRuntime, worker_environment


@pytest.mark.parametrize('seed', ['0', '4294967295', '00123', 'random'])
def test_valid_hash_seed_is_preserved_only_in_child_copy(monkeypatch, seed):
    monkeypatch.setenv('PYTHONHASHSEED', seed)
    monkeypatch.setenv('MYMIO_DEVICE', 'cuda')
    result = worker_environment()
    assert result['PYTHONHASHSEED'] == os.environ['PYTHONHASHSEED'] == seed
    assert result['MYMIO_DEVICE'] == os.environ['MYMIO_DEVICE'] == 'cuda'


@pytest.mark.parametrize('seed', ['5306054142890565850', '4294967296', '-1', '', 'not-a-seed', '١'])
def test_invalid_hash_seed_is_dropped_without_mutating_service(monkeypatch, seed):
    monkeypatch.setenv('PYTHONHASHSEED', seed)
    result = worker_environment()
    assert 'PYTHONHASHSEED' not in result
    assert os.environ['PYTHONHASHSEED'] == seed


@pytest.mark.parametrize('seed,expected', [('5306054142890565850', None), ('42', '42'), ('random', 'random')])
def test_real_worker_starts_after_native_seed_and_preserves_unicode(tmp_path, monkeypatch, seed, expected):
    script = tmp_path / 'protocol_worker.py'
    script.write_text('''
import json, os, sys
assert sys.flags.utf8_mode == 1
assert sys.stdout.encoding == 'utf-8'
assert sys.stderr.encoding == 'utf-8'
print(json.dumps({'type':'ready','protocol':1}), flush=True)
for raw in sys.stdin.buffer:
    payload = json.loads(raw)
    print(json.dumps({'id':payload['id'], 'ok':True, 'text':payload['messages'][0]['content'],
                      'seed':os.getenv('PYTHONHASHSEED')}, ensure_ascii=False), flush=True)
''', encoding='utf-8')
    weights = tmp_path / 'fixture.gguf'
    weights.write_bytes(b'Never deserialized; protocol-only subprocess fixture')
    monkeypatch.setenv('PYTHONHASHSEED', seed)
    monkeypatch.setenv('PYTHONUTF8', '0')
    monkeypatch.setenv('PYTHONIOENCODING', 'cp1252:strict')
    text = 'Dziękuję! Ça va? Svenska: hej! 🙂'
    runtime = LocalChatRuntime(tmp_path, command=[sys.executable, '-u', str(script)])
    try:
        result = runtime.run({'id':'fixture'}, {'model_path':str(weights), 'device':'cpu',
            'chat_format':'chatml', 'context_length':4096, 'mode':'expression', 'max_tokens':32,
            'temperature':0, 'messages':[{'role':'user', 'content':text}]}, 5)
        assert result['text'] == text and result['seed'] == expected
        assert runtime.process.poll() is None
        assert os.environ['PYTHONHASHSEED'] == seed
        assert os.environ['PYTHONUTF8'] == '0'
        assert os.environ['PYTHONIOENCODING'] == 'cp1252:strict'
    finally:
        runtime.close()

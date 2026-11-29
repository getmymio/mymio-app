from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app


@pytest.fixture
def timeline_client(tmp_path, monkeypatch):
    calls = []
    with TestClient(create_app(tmp_path)) as client:
        def compile_timeline(**kwargs):
            calls.append(kwargs)
            return {'id': 'validation-fixture'}
        monkeypatch.setattr(client.app.state.engine, 'compile_timeline', compile_timeline)
        yield client, calls


INVALID_BLOCKS = [
    ('no blocks', []),
    ('empty text', [{'id': 'one', 'text': ''}]),
    ('unicode whitespace', [{'id': 'one', 'text': '\u2003\u00a0\t\r\n'}]),
    ('duplicate identifiers', [{'id': 'same', 'text': 'First.'}, {'id': 'same', 'text': 'Second.'}]),
    ('101 blocks', [{'id': f'block-{i}', 'text': 'Hello.'} for i in range(101)]),
    ('1001 code points', [{'id': 'one', 'text': 'ą' * 1001}]),
    ('20001 total code points', [{'id': f'block-{i}', 'text': 'a' * 1000} for i in range(20)] + [{'id': 'overflow', 'text': 'x'}]),
    ('segment text mismatch', [{'id': 'one', 'text': 'Keep every word.', 'segments': [{'text': 'Missing word.', 'reference_id': 'reference'}]}]),
    ('empty segment', [{'id': 'one', 'text': '   ', 'segments': [{'text': '   ', 'reference_id': 'reference'}]}]),
]


@pytest.mark.parametrize('name,blocks', INVALID_BLOCKS, ids=[item[0] for item in INVALID_BLOCKS])
def test_invalid_timeline_never_enters_the_speech_engine(timeline_client, name, blocks):
    client, calls = timeline_client
    response = client.post('/api/timeline', json={'reference_id': 'reference', 'blocks': blocks})
    assert response.status_code == 422, (name, response.text)
    assert calls == []
    assert response.json()['detail']


VALID_BLOCKS = [
    ('1000 code points', [{'id': 'one', 'text': 'ą' * 1000}]),
    ('100 blocks', [{'id': f'block-{i}', 'text': 'Cześć!' } for i in range(100)]),
    ('20000 total code points', [{'id': f'block-{i}', 'text': 'a' * 1000} for i in range(20)]),
    ('exact whitespace and controls', [{'id': 'one', 'text': '  Cześć!\n[laughter]  ', 'segments': [
        {'text': '  Cześć!\n', 'reference_id': 'reference'}, {'text': '[laughter]  ', 'reference_id': 'reference'}]}]),
]


@pytest.mark.parametrize('name,blocks', VALID_BLOCKS, ids=[item[0] for item in VALID_BLOCKS])
def test_valid_boundaries_and_exact_text_reach_the_engine_once(timeline_client, name, blocks):
    client, calls = timeline_client
    response = client.post('/api/timeline', json={'reference_id': 'reference', 'blocks': blocks})
    assert response.status_code == 200, (name, response.text)
    assert len(calls) == 1
    assert [item['text'] for item in calls[0]['blocks']] == [item['text'] for item in blocks]
    if 'segments' in blocks[0]:
        assert ''.join(segment['text'] for segment in calls[0]['blocks'][0]['segments']) == blocks[0]['text']

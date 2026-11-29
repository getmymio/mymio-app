import json
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart.storage import Store


def test_failed_add_cannot_become_a_phantom_record_on_a_later_save(tmp_path, monkeypatch):
    store = Store(tmp_path)
    before = list(store.data['jobs'])
    save = store.save
    def disk_full():
        raise OSError('No space left on device')
    monkeypatch.setattr(store, 'save', disk_full)
    with pytest.raises(OSError, match='No space'):
        store.add('jobs', {'id': 'not-saved', 'status': 'complete'})
    assert store.data['jobs'] == before
    monkeypatch.setattr(store, 'save', save)
    store.save()
    assert json.loads(store.path.read_text(encoding='utf-8'))['jobs'] == before


@pytest.mark.parametrize('suffix', ['audio', 'original'])
def test_missing_reference_audio_is_a_not_found_response(tmp_path, suffix):
    app = create_app(tmp_path)
    with TestClient(app, raise_server_exceptions=False) as client:
        app.state.store.add('references', {'id': 'lost-recording', 'path': str(tmp_path / 'references' / 'lost.wav'),
            'name': 'Missing file', 'transcript': 'Keep my metadata.', 'duration': 1})
        response = client.get(f'/api/references/lost-recording/{suffix}')
    assert response.status_code == 404
    assert 'recording' in response.json()['detail'].lower()
    assert app.state.store.find('references', 'lost-recording')['transcript'] == 'Keep my metadata.'


def test_whitespace_timeline_is_rejected_before_entering_the_speech_engine(tmp_path, monkeypatch):
    calls = []
    with TestClient(create_app(tmp_path), raise_server_exceptions=False) as client:
        def compile_timeline(**kwargs):
            calls.append(kwargs)
            return {'id': 'must-not-render'}
        monkeypatch.setattr(client.app.state.engine, 'compile_timeline', compile_timeline)
        response = client.post('/api/timeline', json={'reference_id': 'unused', 'blocks': [{'id': 'blank', 'text': ' \n\t '}]})
    assert response.status_code == 422
    assert 'text' in str(response.json()['detail'])
    assert calls == []

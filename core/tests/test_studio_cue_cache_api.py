"""Cache controls travel through the public timeline API without extra renders."""
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.studio_cue_cache import StudioCueCache
from test_studio_cue_cache import audio_result


def test_timeline_forwards_only_explicit_nondefault_cache_controls(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        calls = []
        monkeypatch.setattr(client.app.state.engine, 'compile_timeline', lambda **kwargs: calls.append(kwargs) or {'id': 'compiled'})
        body = {'reference_id': 'reference', 'blocks': [{'id': 'one', 'text': 'Cześć wszystkim.'}]}
        assert client.post('/api/timeline', json=body).status_code == 200
        assert 'reuse_cues' not in calls[-1] and 'force_regenerate' not in calls[-1]
        assert client.post('/api/timeline', json={**body, 'reuse_cues': False, 'force_regenerate': True}).status_code == 200
        assert calls[-1]['reuse_cues'] is False and calls[-1]['force_regenerate'] is True
        assert client.post('/api/timeline', json={**body, 'reuse_cues': 'false'}).status_code == 422


def test_cache_status_is_read_only_and_clear_does_not_delete_final_exports(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        before = (tmp_path / 'metadata.json').read_bytes()
        result = client.get('/api/studio/cue-cache')
        assert result.status_code == 200 and result.json()['entries'] == 0
        assert not (tmp_path / 'studio-cue-cache').exists()
        store = client.app.state.store
        final = audio_result(store, 'final')
        final_bytes = store.file('audio', final['id'], 'wav').read_bytes()
        StudioCueCache(store).render('a'*64, lambda: audio_result(store, 'cached'))
        result = client.delete('/api/studio/cue-cache')
        assert result.status_code == 200 and result.json()['removed_entries'] == 1
        assert store.file('audio', final['id'], 'wav').read_bytes() == final_bytes
        assert (tmp_path / 'metadata.json').read_bytes() == before

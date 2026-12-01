from fastapi.testclient import TestClient

from mymio_heart import live_queue
from mymio_heart.app import create_app


def test_dashboard_reads_counts_without_loading_history_or_discovering_models(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        queue = client.app.state.live_queue
        queue.store.data['live_alerts'] = [
            {'id': 'older', 'status': 'delivered', 'text': 'private history'},
            {'id': 'now', 'status': 'delivering', 'delivery_phase': 'displaying', 'audio_status': 'failed',
             'text': 'sender text', 'kind': 'donation', 'user': 'sender', '_audio_error': 'Check your recording.',
             'is_test': True, 'amount': 12.5, 'currency': 'PLN', 'created_at': '2026-11-21T00:00:00+00:00',
             '_preparation_started_at': '2026-11-21T00:00:00+00:00',
             '_received_text': 'raw draft', 'spoken_text': 'approved reading', '_speech_plan': {'private': 'plan'},
             'appearance': {'custom_asset_idle': 'large inline asset'}},
        ]
        queue.scene_policy = lambda: {'paused': False, 'message': None, 'appearance': {'private': 'art'}}
        def fail_if_called(store):
            raise AssertionError('The dashboard does not display classifier setup')
        monkeypatch.setattr(live_queue, 'classifier_status', fail_if_called)
        summary = client.get('/api/live/queue?view=summary').json()
        assert set(summary) == {'settings', 'active', 'counts', 'scene', 'message', 'voice_failure_count', 'generation'}
        assert summary['voice_failure_count'] == 1
        assert summary['generation'] == {'active': False, 'ready_count': 0, 'waiting_count': 0}
        assert summary['active'] == {'delivery_phase': 'displaying', 'audio_status': 'failed',
                                     'preparation_started_at': '2026-11-21T00:00:00+00:00'}
        assert summary['counts']['delivered'] == summary['counts']['delivering'] == 1
        assert summary['scene'] == {'paused': False, 'message': None}
        monkeypatch.setattr(live_queue, 'classifier_status', lambda _: {'available': False})
        operator = client.get('/api/live/queue?view=operator').json()
        item = operator['items'][0]
        assert item == operator['active'] and item['audio_error'] == 'Check your recording.'
        assert item['is_test'] is True and item['amount'] == 12.5 and item['currency'] == 'PLN'
        assert item['created_at'] == '2026-11-21T00:00:00+00:00'
        assert item['_received_text'] == 'raw draft' and item['spoken_text'] == 'approved reading'
        assert not {'appearance', '_speech_plan', '_audio_error'} & item.keys()
        assert client.get('/api/live/queue').json()['active']['_speech_plan'] == {'private': 'plan'}
        assert client.get('/api/live/queue?view=unknown').status_code == 422

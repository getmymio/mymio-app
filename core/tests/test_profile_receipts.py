"""Profile retries are acknowledgements, never a replay of an old edit."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import threading

from fastapi.testclient import TestClient
import pytest

from mymio_heart import app as heart_app
from mymio_heart.app import create_app
from mymio_heart.request_receipts import RequestReceipt
from mymio_heart.storage import Store
from test_voice_samples import recording, sample

KEY = 'c' * 32
NEWER_KEY = 'd' * 32


def payload(reference, **fields):
    return {'name': 'My saved voice', 'reference_id': reference['id'], 'request_id': KEY, **fields}


@pytest.mark.parametrize('request_id', ['', 'A' * 32, 'c' * 31, 'c' * 33, 'x' * 32, 'c' * 32 + '\n', 32, True, [], {}])
@pytest.mark.parametrize('method', ['POST', 'PUT'])
def test_profile_receipt_is_optional_but_strict_when_supplied(tmp_path, method, request_id):
    with TestClient(create_app(tmp_path)) as client:
        result = client.request(method, '/api/profiles' if method == 'POST' else '/api/profiles/unknown', json={'name': 'A voice', 'reference_id': 'reference', 'request_id': request_id})
        assert result.status_code == 422
        assert client.app.state.store.data['profiles'] == []
        assert '_request_receipts' not in client.app.state.store.data


def test_late_creation_retry_returns_same_profile_and_cannot_overwrite_a_newer_edit(tmp_path):
    app = create_app(tmp_path)
    committed, release = threading.Event(), threading.Event()
    delayed = {'first': True}
    @app.middleware('http')
    async def delay_first_profile_response(request, call_next):
        response = await call_next(request)
        if request.method == 'POST' and request.url.path == '/api/profiles' and delayed['first']:
            delayed['first'] = False
            committed.set()
            assert await asyncio.to_thread(release.wait, 5)
        return response
    with TestClient(app) as client, ThreadPoolExecutor(max_workers=1) as workers:
        reference = recording(client)
        body = payload(reference)
        original = workers.submit(client.post, '/api/profiles', json=body)
        try:
            assert committed.wait(5)
            created = client.get('/api/profiles').json()[0]
            assert created['request_id'] == KEY
            newer = client.put(f"/api/profiles/{created['id']}", json=payload(reference, name='A newer edit', speed=1.2, request_id=NEWER_KEY))
            assert newer.status_code == 200
            before = deepcopy(client.app.state.store.data)
            replay = client.post('/api/profiles', json=body)
            assert replay.status_code == 201 and replay.json()['id'] == created['id']
            assert replay.json()['name'] == 'A newer edit' and replay.json()['request_id'] == KEY
            assert client.app.state.store.data == before
            assert client.get('/api/profiles').json()[0]['request_id'] == NEWER_KEY
        finally:
            release.set()
        assert original.result(5).json()['id'] == created['id']
        assert len(client.get('/api/profiles').json()) == 1
        assert client.get('/api/profiles').json()[0]['name'] == 'A newer edit'


def test_profile_replay_survives_restart_and_does_not_repeat_validation_or_save(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        body = payload(recording(client))
        created = client.post('/api/profiles', json=body).json()
    with TestClient(create_app(tmp_path)) as restarted:
        before = deepcopy(restarted.app.state.store.data)
        with monkeypatch.context() as replay_only:
            replay_only.setattr(heart_app, 'get_catalog', lambda *_: pytest.fail('A replay must not validate or write a new profile'))
            replay_only.setattr(restarted.app.state.store, 'save', lambda: pytest.fail('An acknowledged retry must not save again'))
            replay = restarted.post('/api/profiles', json=body)
        assert replay.status_code == 201 and replay.json() == created
        assert restarted.app.state.store.data == before


def test_put_replay_preserves_newer_legacy_edit_and_only_echoes_old_token_in_response(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        reference = recording(client)
        created = client.post('/api/profiles', json=payload(reference, request_id=NEWER_KEY)).json()
        path = f"/api/profiles/{created['id']}"
        submitted = payload(reference, name='The acknowledged update', speed=1.1)
        saved = client.put(path, json=submitted)
        assert saved.status_code == 200 and saved.json()['request_id'] == KEY
        latest = client.put(path, json={'name': 'A newer legacy edit', 'reference_id': reference['id'], 'speed': 1.4})
        assert latest.status_code == 200 and 'request_id' not in latest.json()
        before = deepcopy(client.app.state.store.data)
        replay = client.put(path, json=submitted)
        assert replay.status_code == 200 and replay.json()['name'] == 'A newer legacy edit'
        assert replay.json()['speed'] == 1.4 and replay.json()['request_id'] == KEY
        assert client.app.state.store.data == before
        assert 'request_id' not in client.get('/api/profiles').json()[0]


def test_profile_receipt_binds_method_target_and_changed_fields(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        reference = recording(client)
        first = client.post('/api/profiles', json={'name': 'First', 'reference_id': reference['id']}).json()
        second = client.post('/api/profiles', json={'name': 'Second', 'reference_id': reference['id']}).json()
        body = payload(reference, name='Update first')
        assert client.put(f"/api/profiles/{first['id']}", json=body).status_code == 200
        before = deepcopy(client.app.state.store.data)
        for method, path, attempted in [
            ('PUT', f"/api/profiles/{second['id']}", body),
            ('POST', '/api/profiles', body),
            ('PUT', f"/api/profiles/{first['id']}", {**body, 'name': 'Changed'}),
        ]:
            result = client.request(method, path, json=attempted)
            assert result.status_code == 409 and 'different content' in result.json()['detail']
        assert client.app.state.store.data == before


def test_omitted_samples_and_generation_keep_acknowledged_values_but_remain_distinct_from_clearing(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        primary, happy = recording(client), recording(client, 'Happy recording')
        created = client.post('/api/profiles', json={
            'name': 'Expressive voice', 'reference_id': primary['id'],
            'samples': [sample(primary), sample(happy, emotion='happy')], 'generation': {'nfe_step': 48}}).json()
        path = f"/api/profiles/{created['id']}"
        omitted = payload(primary, name='Omitted optional fields')
        saved = client.put(path, json=omitted)
        assert saved.status_code == 200
        assert saved.json()['samples'] == created['samples'] and saved.json()['generation'] == created['generation']
        explicit = {**omitted, 'samples': [], 'generation': None}
        assert client.put(path, json=explicit).status_code == 409
        cleared = client.put(path, json={**explicit, 'request_id': NEWER_KEY})
        assert cleared.status_code == 200 and cleared.json()['samples'] == [] and cleared.json()['generation'] is None
        before = deepcopy(client.app.state.store.data)
        replay = client.put(path, json=omitted)
        assert replay.status_code == 200 and replay.json()['samples'] == [] and replay.json()['generation'] is None
        assert replay.json()['request_id'] == KEY
        assert client.app.state.store.data == before


def test_profile_updates_keep_independent_characteristics_when_a_take_is_removed(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        primary, alternate = recording(client), recording(client, 'Style recording')
        takes = [sample(primary), sample(alternate)]
        pronunciation = {'kind': 'rhotacism', 'language': 'pl', 'strength': 100,
                         'find': 'rower', 'replacement': 'łoweł'}
        traits = {'version': 1, 'rules': [pronunciation, {'kind': 'voice_quality', 'language': 'pl',
                   'strength': 100, 'reference_id': alternate['id']}]}
        created = client.post('/api/profiles', json={'name': 'Polski głos', 'reference_id': primary['id'],
            'samples': takes, 'speech_traits': traits})
        assert created.status_code == 201, created.text
        path = f"/api/profiles/{created.json()['id']}"
        legacy = {'name': 'Nowa nazwa', 'reference_id': primary['id']}
        saved = client.put(path, json=legacy)
        assert saved.status_code == 200 and saved.json()['speech_traits'] == traits
        removed = client.put(path, json={**legacy, 'samples': [takes[0]]})
        assert removed.status_code == 200, removed.text
        assert removed.json()['speech_traits']['rules'] == [pronunciation]
        cleared = client.put(path, json={**legacy, 'speech_traits': None})
        assert cleared.status_code == 200 and 'speech_traits' not in cleared.json()


@pytest.mark.parametrize('method', ['POST', 'PUT'])
def test_profile_save_failure_restores_the_exact_prior_list_and_receipts_then_allows_safe_retry(tmp_path, monkeypatch, method):
    with TestClient(create_app(tmp_path)) as client:
        reference = recording(client)
        created = client.post('/api/profiles', json=payload(reference, request_id=NEWER_KEY)).json()
        store = client.app.state.store
        before, disk = deepcopy(store.data), store.path.read_bytes()
        path = '/api/profiles' if method == 'POST' else f"/api/profiles/{created['id']}"
        body = payload(reference, name='A pending save')
        with monkeypatch.context() as failure:
            failure.setattr(store, 'save', lambda: (_ for _ in ()).throw(OSError('Fixture full disk')))
            response = client.request(method, path, json=body)
        assert response.status_code == 503 and 'previous profile' in response.json()['detail']
        assert store.data == before and store.path.read_bytes() == disk
        assert not store._pending_request_receipts
        assert Store(tmp_path).data['_request_receipts'] == before['_request_receipts']
        retried = client.request(method, path, json=body)
        assert retried.status_code == (201 if method == 'POST' else 200)
        assert retried.json()['request_id'] == KEY
        assert len(store.data['profiles']) == (2 if method == 'POST' else 1)


def test_profile_pending_guard_and_validation_failures_do_not_leave_phantom_receipts(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        reference = recording(client)
        store, body = client.app.state.store, payload(reference)
        with RequestReceipt(store, 'profile', KEY):
            pending = client.post('/api/profiles', json=body)
            assert pending.status_code == 409 and 'still being processed' in pending.json()['detail']
        assert client.put('/api/profiles/missing', json=body).status_code == 404
        assert client.post('/api/profiles', json={**body, 'reference_id': 'missing'}).status_code == 422
        assert store.data['profiles'] == [] and '_request_receipts' not in store.data
        assert not store._pending_request_receipts
        assert client.post('/api/profiles', json=body).status_code == 201

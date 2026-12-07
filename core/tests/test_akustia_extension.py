"""Exercise the host's private My Voices and job boundary with a fixture runtime."""

from fastapi.testclient import TestClient

from mymio_heart import akustia_extension
from mymio_heart.app import create_app


ORIGIN = 'http://127.0.0.1:8765'
AUTH = {'Origin': ORIGIN, 'X-Mymio-Launchpad': '1'}
STUB = """
from .adapters import label

class Runtime:
    def __init__(self, home, ffmpeg):
        self.home = home
        home.mkdir(parents=True, exist_ok=True)
        self.rows = []
        self.ffmpeg = ffmpeg

    def set_ffmpeg(self, ffmpeg):
        self.ffmpeg = ffmpeg

    def catalog(self):
        return {'engines': {'music': {'ready': True, 'label': label}}, 'ffmpeg': bool(self.ffmpeg)}

    def jobs(self):
        return self.rows

    def import_upload(self, source, name):
        assert source.read_bytes() == b'input recording'
        assert name == 'song.wav'
        return {'id':'source', 'name':name, 'duration':10}

    async def submit(self, request, reference, *, reference_language=None):
        if request.get('voice') == 'profile':
            assert reference.read_bytes() == b'approved take'
        (self.home / 'mix.wav').write_bytes(b'completed asset')
        row = {'id':'job1', 'kind':request['kind'], 'status':'completed',
               'language': request.get('language'), 'reference_language': reference_language,
               'accent_conversion': request.get('accent_conversion', False),
               'vocal_restoration': request.get('vocal_restoration'),
               'vocal_processing': request.get('vocal_processing'),
               'artifacts':[{'name':'mix.wav', 'url':'/api/akustia/jobs/job1/assets/mix.wav'}]}
        self.rows.append(row)
        return row

    async def setup(self, engine, device):
        return {'id':'setup1', 'kind':'setup', 'engine':engine, 'device':device, 'status':'queued'}

    async def cancel(self, identifier):
        return {'id':identifier, 'status':'cancelled'}

    def asset(self, identifier, name):
        if identifier != 'job1' or name != 'mix.wav':
            raise FileNotFoundError(name)
        return self.home / name

    async def close(self):
        pass
"""


def install_fixture(app, root):
    package = root / 'extensions/akustia/package'
    (package / 'site').mkdir(parents=True)
    (package / 'backend').mkdir()
    (package / 'site/index.html').write_text('Akustia fixture', encoding='utf-8')
    (package / 'backend/akustia_runtime.py').write_text(STUB, encoding='utf-8')
    (package / 'backend/adapters.py').write_text('label = "fixture engine"', encoding='utf-8')
    app.state.extensions.active['akustia'] = ('0.1.0', package / 'site')


def test_installed_akustia_uses_only_the_selected_private_recording(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        assert client.get('/api/akustia/catalog').status_code == 404
        install_fixture(app, tmp_path)

        store = app.state.store
        good = store.file('references', 'take', 'wav')
        pending = store.file('references', 'later', 'wav')
        elsewhere = tmp_path / 'outside.wav'
        prepared = tmp_path / 'reference-preparation' / 'balanced.wav'
        prepared.parent.mkdir()
        prepared.write_bytes(b'approved take')
        good.write_bytes(b'original take')
        pending.write_bytes(b'unconfirmed voice')
        elsewhere.write_bytes(b'outside library')
        store.data['references'] = [
            {'id': 'take', 'path': str(prepared), 'original_path': str(good), 'duration': 6, 'language_id': 'pl'},
            {'id': 'later', 'path': str(pending), 'duration': 12},
            {'id': 'elsewhere', 'path': str(elsewhere), 'duration': 10},
        ]
        store.data['profiles'] = [{
            'id': 'voice', 'name': 'My recording', 'reference_id': 'take', 'pending_speaker_references': ['later'],
            'samples': [{'reference_id': 'take', 'label': 'Dry take'}, {'reference_id': 'later'}, {'reference_id': 'elsewhere'}],
        }]

        assert client.get('/live/akustia/').text == 'Akustia fixture'
        catalog = client.get('/api/akustia/catalog').json()
        assert catalog['engines']['music']['label'] == 'fixture engine'
        assert catalog['vocal_languages'] == ['en', 'pl', 'de', 'fr', 'it', 'sv', 'es']
        assert catalog['profiles'] == [{
            'id': 'voice', 'name': 'My recording',
            'samples': [{'id': 'take', 'label': 'Dry take', 'duration': 6, 'language': 'pl'}],
        }]
        uploaded = client.post('/api/akustia/uploads', files={'audio': ('song.wav', b'input recording')}, headers=AUTH)
        assert uploaded.status_code == 201 and uploaded.json()['id'] == 'source'
        request = {'kind': 'vocals', 'voice': 'profile', 'profile_id': 'voice', 'source_id': 'source',
                   'rights_confirmed': True, 'reference_id': 'take'}
        assert client.post('/api/akustia/jobs', json=request).status_code == 403
        assert client.post('/api/akustia/jobs', json={**request, 'reference_id': 'elsewhere'}, headers=AUTH).status_code == 422
        job = client.post('/api/akustia/jobs', json=request, headers=AUTH)
        assert job.status_code == 202
        assert job.json()['vocal_restoration'] == 'apollo'
        assert client.post('/api/akustia/jobs', json={**request, 'vocal_restoration': 'storm'},
                           headers=AUTH).json()['vocal_restoration'] == 'storm'
        assert client.post('/api/akustia/jobs', json={**request, 'vocal_restoration': 'other'},
                           headers=AUTH).status_code == 422
        options = {'auto_gain': True, 'gain_rider': True, 'rider_range_db': 5, 'dynamics': False}
        processed = client.post('/api/akustia/jobs', json={**request, 'vocal_processing': options}, headers=AUTH)
        assert processed.status_code == 202
        assert processed.json()['vocal_processing'] == {**options, 'auto_gain_lufs': -18}
        for invalid in ({'auto_gain': 'true'}, {'rider_range_db': 7}, {'rider_target_dbfs': -50}):
            result = client.post('/api/akustia/jobs', json={**request, 'vocal_processing': invalid}, headers=AUTH)
            assert result.status_code == 422
        assert client.get('/api/akustia/jobs').json()['jobs'][0]['id'] == job.json()['id']
        assert client.get('/api/akustia/jobs/job1/assets/mix.wav').content == b'completed asset'
        assert 'attachment' in client.get('/api/akustia/jobs/job1/assets/mix.wav?download=true').headers['content-disposition']
        assert client.get('/api/akustia/jobs/job1/assets/other.wav').status_code == 404
        assert client.get('/live/akustia/backend/adapters.py').status_code == 404
        assert client.post('/api/akustia/engines/ace-step/setup', json={'device': 'cpu'}, headers=AUTH).status_code == 202
        separation_setup = client.post('/api/akustia/engines/bs-roformer/setup', json={'device': 'auto'}, headers=AUTH)
        assert separation_setup.status_code == 202 and separation_setup.json()['engine'] == 'bs-roformer'
        cleanup_setup = client.post('/api/akustia/engines/frcrn/setup', json={'device': 'cpu'}, headers=AUTH)
        assert cleanup_setup.status_code == 202 and cleanup_setup.json()['engine'] == 'frcrn'
        for engine in ('apollo', 'storm'):
            restored_setup = client.post(f'/api/akustia/engines/{engine}/setup', json={'device': 'cpu'}, headers=AUTH)
            assert restored_setup.status_code == 202 and restored_setup.json()['engine'] == engine
        assert client.post('/api/akustia/engines/demucs/setup', json={'device': 'cpu'}, headers=AUTH).status_code == 422
        assert client.post('/api/akustia/engines/seed-vc-accent/setup', json={'device': 'cpu'}, headers=AUTH).status_code == 202
        replacement = {**request, 'kind': 'replace', 'language': 'pl'}
        ordinary = client.post('/api/akustia/jobs', json=replacement, headers=AUTH).json()
        assert ordinary['language'] is None and ordinary['reference_language'] is None
        accent = {**replacement, 'accent_conversion': True}
        opted_in = client.post('/api/akustia/jobs', json=accent, headers=AUTH)
        assert opted_in.status_code == 202
        assert opted_in.json()['accent_conversion'] is True
        assert opted_in.json()['language'] == opted_in.json()['reference_language'] == 'pl'
        for change in ({'language': 'fr'}, {'accent_conversion': 'true'}, {'kind': 'vocals'},
                       {'reference_language': 'pl'}, {'replacement_id': 'upload'}):
            assert client.post('/api/akustia/jobs', json={**accent, **change}, headers=AUTH).status_code == 422
        assert client.post('/api/akustia/jobs/job1/cancel', headers=AUTH).json()['status'] == 'cancelled'
        assert 'akustia' not in store.data

        prepared.unlink()
        assert akustia_extension._select_reference(store, 'voice', 'take') == (good, 'pl')


def test_vocal_language_reaches_singing_but_not_other_workflows(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        body = {'kind': 'vocals', 'prompt': 'A warm solo singer'}
        for language in ('en', 'pl', 'de', 'fr', 'it', 'sv', 'es'):
            result = client.post('/api/akustia/jobs', json={**body, 'language': language}, headers=AUTH)
            assert result.status_code == 202
            assert result.json()['language'] == language
        assert client.post('/api/akustia/jobs', json={**body, 'language': 'bad'}, headers=AUTH).status_code == 422
        for changes in ({'language': 'auto'}, {'kind': 'music', 'instrumental': True, 'language': 'pl'},
                        {'source_id': 'guide', 'language': 'de'}, {'kind': 'replace', 'language': 'fr'}):
            result = client.post('/api/akustia/jobs', json={**body, **changes}, headers=AUTH)
            assert result.status_code == 202
            assert result.json()['language'] is None


def test_new_ffmpeg_is_applied_to_the_open_workspace(monkeypatch, tmp_path):
    binary = tmp_path / 'ffmpeg'
    monkeypatch.setattr(akustia_extension, 'ffmpeg_tool',
                        lambda *_args, **_kwargs: str(binary) if binary.exists() else None)
    app = create_app(tmp_path)
    with TestClient(app, base_url=ORIGIN, client=('127.0.0.1', 53400)) as client:
        install_fixture(app, tmp_path)
        catalog = client.get('/api/akustia/catalog').json()
        assert catalog['ffmpeg_available'] is catalog['ffmpeg'] is False
        runtime = app.state.akustia.runtime

        binary.touch()
        catalog = client.get('/api/akustia/catalog').json()
        assert catalog['ffmpeg_available'] is catalog['ffmpeg'] is True
        assert app.state.akustia.runtime is runtime
        assert runtime.ffmpeg == str(binary)

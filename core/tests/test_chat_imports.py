"""Real custom-model API validation, with tiny GGUF fixtures and no downloads."""
import asyncio
import hashlib
import io
import struct
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException, UploadFile
from fastapi.testclient import TestClient
import pytest

from mymio_heart import chat, chat_imports as imports
from mymio_heart.storage import Store


def string(value):
    value = value.encode('utf-8')
    return struct.pack('<Q', len(value)) + value


def gguf(*, template=True, alignment=32, extra=(), elements=4, tensor_type=0, tensor_offset=0, data_size=16,
         architecture='llama'):
    fields = [('general.architecture', 8, string(architecture)),
              ('general.name', 8, string('A custom model')),
              ('general.alignment', 4, struct.pack('<I', alignment))]
    if template:
        fields.append(('tokenizer.chat_template', 8, string('{% for message in messages %}{{message.content}}{% endfor %}')))
    fields += list(extra)
    header = b'GGUF' + struct.pack('<IQQ', 3, 1, len(fields))
    header += b''.join(string(key) + struct.pack('<I', kind) + value for key, kind, value in fields)
    header += string('test.weight') + struct.pack('<IQIQ', 1, elements, tensor_type, tensor_offset)
    if alignment > 0:
        header += b'\0' * (-len(header) % alignment)
    return header + b'\0' * data_size


def test_revoice_checks_lip_sync_family_even_for_audio_cpp_models(tmp_path, monkeypatch):
    from mymio_heart import revoice_lipsync

    runtime = tmp_path / 'revoice-runtime'
    runtime.mkdir()
    cli, weights = runtime / 'test-cli', runtime / 'test-weights.gguf'
    cli.touch()
    monkeypatch.setenv('MYMIO_REVOICE_LATENTSYNC_CLI', str(cli))
    monkeypatch.setenv('MYMIO_REVOICE_LATENTSYNC_WEIGHTS', str(weights))
    monkeypatch.setenv('MYMIO_REVOICE_LATENTSYNC_BACKEND', 'cpu')
    monkeypatch.setattr(revoice_lipsync, 'ffmpeg_tool', lambda *_, **__: cli)
    workspace = SimpleNamespace(root=tmp_path)
    for family, ready in [('omnivoice', False), ('latentsync', True), ('vocos', False)]:
        weights.write_bytes(gguf(template=False, architecture='audiocpp',
                                 extra=[('audiocpp.model_spec.family', 8, string(family))]))
        assert revoice_lipsync.available(workspace) is ready


@pytest.fixture
def client(tmp_path):
    app = FastAPI()
    app.state.store = Store(tmp_path)
    app.state.tasks = set()
    app.include_router(chat.router)
    app.include_router(imports.router)
    with TestClient(app) as session:
        yield session


def upload(client, value=None, **fields):
    return client.post('/api/chat/imports/file',
                       data={'name': '', 'language_codes': 'en,pl', 'chat_format': 'auto', **fields},
                       files={'file': ('my.voice.gguf', value if value is not None else gguf(), 'application/octet-stream')})


def test_local_import_checks_file_and_registers_without_inference_or_selection(client, monkeypatch):
    monkeypatch.setattr(chat, '_download', lambda *args: pytest.fail('An import must not download'))
    previous = client.get('/api/chat/settings').json()
    response = upload(client)
    assert response.status_code == 201, response.text
    model = response.json()
    assert model['name'] == 'my.voice' and model['status'] == 'ready'
    assert model['chat_format'] == 'gguf-native' and model['language_codes'] == ['en', 'pl']
    assert model['user_import'] and model['experimental'] and model['verification'] == 'user_import'
    assert model['downloadable'] is False and model['source_kind'] == 'file'
    assert 'sha256' not in model and 'path' not in model
    store = client.app.state.store
    entry = imports.imported_entry(store, model['id'])
    assert entry['sha256'] == hashlib.sha256(gguf()).hexdigest()
    assert chat._ready(store, entry)
    assert client.get('/api/chat/settings').json() == previous
    assert imports.imported_models(Store(store.root)) == [entry]


def test_imported_models_are_selectable_store_scoped_and_missing_local_files_cannot_download(client, tmp_path):
    model = upload(client, language_codes='pl').json()
    listed = client.get('/api/chat/models').json()
    assert next(item for item in listed if item['id'] == model['id'])['status'] == 'ready'
    settings = client.get('/api/chat/settings').json()
    settings['model_by_language']['pl'] = model['id']
    assert client.put('/api/chat/settings', json=settings).status_code == 200
    settings['model_by_language']['fr'] = model['id']
    assert client.put('/api/chat/settings', json=settings).status_code == 422
    other = Store(tmp_path / 'other')
    assert imports.imported_entry(other, model['id']) is None
    entry = imports.imported_entry(client.app.state.store, model['id'])
    chat._model_path(client.app.state.store, entry).unlink()
    response = client.post(f'/api/chat/models/{model["id"]}/download')
    assert response.status_code == 409 and 'import' in response.text.lower()


@pytest.mark.parametrize('value,fields', [
    (b'x' * 80, {}),
    (gguf()[:40], {}),
    (gguf()[:-16], {}),
    (gguf(template=False), {}),
    (gguf(extra=[('split.count', 2, struct.pack('<H', 2))]), {}),
    (gguf(extra=[('tokenizer.chat_template', 8, string('twice'))]), {}),
    (gguf(extra=[('tokenizer.chat_template', 4, struct.pack('<I', 1))], template=False), {}),
    (gguf(alignment=3), {}),
    (gguf(elements=2 ** 63), {}),
    (gguf(tensor_type=999), {}),
    (gguf(elements=33, tensor_type=8), {}),
    (gguf(tensor_offset=1), {}),
    (gguf(elements=4, data_size=1), {}),
    (gguf(), {'language_codes': 'hi'}),
    (gguf(), {'chat_format': 'untrusted-code'}),
])
def test_bad_imports_leave_no_registry_or_model_file(client, value, fields):
    response = upload(client, value, **fields)
    assert response.status_code == 422, response.text
    store = client.app.state.store
    assert imports.imported_models(store) == []
    assert not list((store.root / 'chat').rglob('*.gguf'))


def test_explicit_format_can_import_model_without_embedded_template(client):
    result = upload(client, gguf(template=False), chat_format='chatml')
    assert result.status_code == 201
    assert result.json()['chat_format'] == 'chatml'


def test_default_variant_template_and_nondefault_alignment_are_supported(client):
    result = upload(client, gguf(template=False, alignment=64, extra=[
        ('tokenizer.chat_template.default', 8, string('{{ messages }}'))]))
    assert result.status_code == 201, result.text
    assert result.json()['chat_format'] == 'gguf-native'


@pytest.mark.parametrize('kind,payload', [
    (8, struct.pack('<Q', 2 ** 63)),
    (9, struct.pack('<IQ', 8, 1_000_001)),
    (9, struct.pack('<IQ', 9, 1)),
    (99, b''),
])
def test_gguf_metadata_bounds(client, kind, payload):
    response = upload(client, gguf(extra=[('untrusted', kind, payload)]))
    assert response.status_code == 422


def test_upload_copy_limits_space_and_metadata_rollback(client, monkeypatch):
    monkeypatch.setattr(imports, 'MAX_LOCAL_BYTES', 30)
    assert upload(client).status_code == 413
    monkeypatch.setattr(imports, 'MAX_LOCAL_BYTES', 2 * 1024 ** 3)
    monkeypatch.setattr(imports.shutil, 'disk_usage', lambda path: SimpleNamespace(free=0))
    assert upload(client).status_code == 507
    monkeypatch.setattr(imports.shutil, 'disk_usage', lambda path: SimpleNamespace(free=10 * 1024 ** 3))
    monkeypatch.setattr(client.app.state.store, 'save', lambda: (_ for _ in ()).throw(OSError('full')))
    assert upload(client).status_code == 503
    assert imports.imported_models(client.app.state.store) == []
    assert not client.app.state.store.data.get('chat_models')
    assert not list((client.app.state.store.root / 'chat').rglob('*.gguf'))


def test_upload_handle_is_closed_when_local_import_rejected(client):
    handle = io.BytesIO(b'bad')
    source = UploadFile(filename='bad.gguf', file=handle)
    request = SimpleNamespace(app=client.app)
    with pytest.raises(HTTPException):
        imports.add_file(request, source, '', 'en', 'auto')
    assert handle.closed


def test_body_limit_applies_before_multipart_spooling_including_chunked_requests(client, monkeypatch):
    monkeypatch.setattr(imports, 'MAX_LOCAL_BYTES', 40)
    monkeypatch.setattr(imports, 'MAX_MULTIPART_OVERHEAD', 0)
    response = upload(client)
    assert response.status_code == 413
    assert imports.imported_models(client.app.state.store) == []
    response = client.post('/api/chat/imports/file', content=iter([b'x' * 50, b'y' * 50]),
                           headers={'Content-Type': 'multipart/form-data; boundary=test'})
    assert response.status_code == 413


def test_oversized_chunked_upload_closes_already_spooled_file(client, monkeypatch):
    import starlette.formparsers as parser
    monkeypatch.setattr(imports, 'MAX_LOCAL_BYTES', 256)
    monkeypatch.setattr(imports, 'MAX_MULTIPART_OVERHEAD', 0)
    opened = []
    real_spool = parser.SpooledTemporaryFile
    def tracked(*args, **kwargs):
        handle = real_spool(*args, **kwargs)
        opened.append(handle)
        return handle
    monkeypatch.setattr(parser, 'SpooledTemporaryFile', tracked)
    packets = [b'--test\r\nContent-Disposition: form-data; name="file"; filename="tiny.gguf"\r\nContent-Type: application/octet-stream\r\n\r\n' + b'x' * 60,
               b'x' * 200 + b'\r\n--test--\r\n']
    sent = []
    async def receive():
        body = packets.pop(0)
        return {'type': 'http.request', 'body': body, 'more_body': bool(packets)}
    async def send(message):
        sent.append(message)
    scope = {'type': 'http', 'asgi': {'version': '3.0'}, 'http_version': '1.1',
             'method': 'POST', 'scheme': 'http', 'path': '/api/chat/imports/file',
             'raw_path': b'/api/chat/imports/file', 'query_string': b'',
             'headers': [(b'content-type', b'multipart/form-data; boundary=test')],
             'server': ('testserver', 80), 'client': ('testclient', 1234), 'root_path': ''}
    asyncio.run(client.app(scope, receive, send))
    assert next(message['status'] for message in sent if message['type'] == 'http.response.start') == 413
    assert opened and all(handle.closed for handle in opened)
    assert imports.imported_models(client.app.state.store) == []


def test_public_hf_import_pins_metadata_but_never_downloads(client, monkeypatch):
    import huggingface_hub
    calls = []
    class Api:
        def __init__(self, **kwargs):
            assert kwargs == {'token': False}
        def model_info(self, repo, **kwargs):
            calls.append((repo, kwargs))
            return SimpleNamespace(sha='a' * 40, siblings=[SimpleNamespace(rfilename='folder/custom.gguf',
                                   size=123456, lfs=SimpleNamespace(sha256='b' * 64))], card_data={'license': 'apache-2.0'})
    monkeypatch.setattr(huggingface_hub, 'HfApi', Api)
    monkeypatch.setattr(chat, '_download', lambda *args: pytest.fail('Metadata addition cannot download'))
    response = client.post('/api/chat/imports/huggingface', json={
        'repo': 'owner/model', 'filename': 'folder/custom.gguf', 'language_codes': ['en'], 'chat_format': 'auto'})
    assert response.status_code == 201, response.text
    model = response.json()
    assert model['status'] == 'available' and model['revision'] == 'a' * 40
    assert model['chat_format'] == 'gguf-native' and model['source_kind'] == 'huggingface'
    assert model['license'] == 'apache-2.0' and model['size_bytes'] == 123456
    assert calls == [('owner/model', {'files_metadata': True, 'timeout': 15, 'token': False})]
    assert client.app.state.store.data.get('chat_models', []) == []


@pytest.mark.parametrize('repo,filename', [
    ('https://localhost/internal', 'model.gguf'), ('owner/../evil', 'model.gguf'),
    ('owner/model', '../model.gguf'), ('owner/model', '/model.gguf'),
    ('owner/model', 'folder\\model.gguf'), ('owner/model', 'custom.py'),
    ('owner/model', 'custom-00001-of-00002.gguf'),
])
def test_hf_paths_validate_before_network(client, monkeypatch, repo, filename):
    monkeypatch.setattr(imports, '_public_hf_manifest', lambda *args: pytest.fail('Invalid paths cannot access network'))
    response = client.post('/api/chat/imports/huggingface', json={'repo': repo, 'filename': filename, 'language_codes': ['en']})
    assert response.status_code == 422


@pytest.mark.parametrize('revision,digest,size', [('main', 'b' * 64, 1000), ('a' * 40, None, 1000), ('a' * 40, 'b' * 64, 0)])
def test_hf_requires_revision_sha_and_size(client, monkeypatch, revision, digest, size):
    import huggingface_hub
    monkeypatch.setattr(huggingface_hub, 'HfApi', lambda **kw: SimpleNamespace(model_info=lambda *a, **k: SimpleNamespace(
        sha=revision, siblings=[SimpleNamespace(rfilename='model.gguf', size=size, lfs={'sha256': digest})], card_data=None)))
    response = client.post('/api/chat/imports/huggingface', json={'repo': 'owner/model', 'filename': 'model.gguf', 'language_codes': ['en']})
    assert response.status_code == 422
    assert imports.imported_models(client.app.state.store) == []


@pytest.mark.parametrize('gate', ['auto', 'manual', True])
def test_gated_repository_is_not_advertised_as_public_download(client, monkeypatch, gate):
    import huggingface_hub
    monkeypatch.setattr(huggingface_hub, 'HfApi', lambda **kw: SimpleNamespace(model_info=lambda *a, **k: SimpleNamespace(gated=gate)))
    response = client.post('/api/chat/imports/huggingface', json={'repo': 'owner/model', 'filename': 'model.gguf', 'language_codes': ['en']})
    assert response.status_code == 422 and 'approval' in response.text
    assert imports.imported_models(client.app.state.store) == []

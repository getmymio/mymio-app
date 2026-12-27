"""Publishing only uses local exports. These tests never connect a channel."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import subprocess
from threading import Barrier

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from mymio_heart import studio, studio_video as video, studio_clip_archive as archive, studio_clip_outbox as outbox
from mymio_heart.storage import Store
from mymio_heart.voice_import_source import ffmpeg_tool

BASE = '/api/studio/video/clip-week'
HEAD = {'X-Mymio-YouTube': '1'}
JOB, VOICE = 'e' * 32, 'a' * 32


@pytest.fixture
def client(tmp_path):
    app = FastAPI()
    app.state.store = Store(tmp_path)
    for router in (outbox.router, archive.router, video.router, studio.router):
        app.include_router(router)
    with TestClient(app, client=('127.0.0.1', 5110), headers=HEAD) as client:
        yield client


@pytest.fixture(scope='module')
def mp4(tmp_path_factory):
    ffmpeg = ffmpeg_tool('ffmpeg', required=False)
    if not ffmpeg:
        pytest.skip('FFmpeg required')
    path = tmp_path_factory.mktemp('publish') / 'clip.mp4'
    subprocess.run([ffmpeg, '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=d=1:s=180x320:r=12',
                    '-c:v', 'libx264', '-threads', '1', path], check=True)
    return path.read_bytes()


def add_clip(store, data=b'clip'):
    source = store.root/'studio-video'/'sources'/('1'*32)
    path = source/'clip-farm'/('2'*32)/('3'*32)/('4'*32+'.mp4')
    path.parent.mkdir(parents=True)
    path.write_bytes(data)
    path.with_suffix('.srt').write_text('Clip captions')
    archive.save_export(store, path, {'name': 'Stream.mp4'}, 'Clip', 'vertical', 1.)
    return archive._target(store, path).name


def add_edit(store):
    folder = video.directory(store, 'exports', JOB)
    folder.mkdir(parents=True)
    (folder/'edit.mp4').write_bytes(b'wide')
    (folder/'vertical.mp4').write_bytes(b'tall')
    (folder/'captions.srt').write_text('Edit captions')
    store.add('jobs', dict(id=JOB, kind='studio_video_export', status='complete', source_id='d'*32,
                           created_at='2026-12-20T10:15:12Z',
                           result=dict(format='channel_pair', source_name=r'C:\private\Game.mp4', duration=2.5)))
    return folder


def library(client):
    return client.get(BASE+'/library').raise_for_status().json()['items']


def test_library_never_hashes_or_drafts_when_browsing(client, monkeypatch):
    store = client.app.state.store
    key = add_clip(store)
    add_edit(store)
    monkeypatch.setattr('hashlib.file_digest', lambda *_: pytest.fail('Reading all MP4s when browsing'))
    items = library(client)
    assert len(items) == 3 and items == library(client)
    assert client.get(BASE+'/library').json()['aliases'] == []
    assert all(item['status'] == 'available' and not item['missing'] for item in items)
    assert not outbox.rows(store)
    clip, = [i for i in items if i['kind'] == 'clip']
    assert clip['id'] == key and client.get(clip['srt_url']).text == 'Clip captions'
    edits = {i['variant']: i for i in items if i['kind'] == 'edit'}
    assert edits['video']['format'] == 'landscape' and edits['vertical']['format'] == 'vertical'
    assert edits['video']['id'] != edits['vertical']['id']
    for variant, item in edits.items():
        assert item['edit_id'] == JOB and item['source_name'] == 'Game.mp4' and item['duration'] == 2.5
        assert 'private' not in str(item)
        assert client.get(item['mp4_url']).content == (b'tall' if variant == 'vertical' else b'wide')
        assert client.get(item['srt_url']).text == 'Edit captions'


def test_editor_drafts_keep_both_variants_and_sidecars_after_restart(client, monkeypatch):
    store = client.app.state.store
    folder = add_edit(store)
    available = {i['variant']: i['id'] for i in library(client)}
    for variant in ('vertical', 'video'):
        if variant == 'video':
            def unsupported(*_args, **_kwargs):
                raise OSError('Hard links unavailable')
            monkeypatch.setattr('os.link', unsupported)
        body = dict(id=JOB, variant=variant)
        result = client.post(BASE+'/edit', json=body).raise_for_status().json()
        row = result['item']
        assert result['added'] and row['id'] == available[variant]
        assert row['kind'] == 'edit' and row['edit_id'] == JOB and row['variant'] == variant
        assert row['status'] == 'draft' and row['revision'] == 0
        assert row['description'] == ('#Shorts' if variant == 'vertical' else '')
        assert not client.post(BASE+'/edit', json=body).json()['added']
    for file in folder.iterdir():
        file.unlink()
    client.app.state.store = Store(store.root)
    items = library(client)
    assert len(items) == 2
    for item in items:
        assert not item['missing'] and item['id'] == available[item['variant']]
        assert client.get(item['mp4_url']).content == (b'tall' if item['variant'] == 'vertical' else b'wide')
        assert client.get(item['srt_url']).text == 'Edit captions'
    assert client.get(archive.BASE).json()['total'] == 0


def test_rejected_and_missing_uploads_remain_visible_once(client):
    store = client.app.state.store
    key = add_clip(store)
    client.post(BASE+'/add', json=dict(id=key)).raise_for_status()
    review = dict(id=key, revision=0, title='Keep for later', description='', status='rejected')
    client.post(BASE+'/review', json=review).raise_for_status()
    item, = library(client)
    assert item['kind'] == 'clip' and item['title'] == 'Keep for later'
    assert item['revision'] == 1 and item['status'] == 'rejected' and not item['missing']
    with outbox.transaction(store) as db:
        outbox.put(db, outbox.current(db, key), status='failed', message='Interrupted')
    (archive._root(store)/key/'clip.mp4').unlink()
    item, = library(client)
    assert item['missing'] and item['message'] == 'Interrupted' and item['status'] == 'failed'


def test_import_is_private_deduplicated_and_uses_the_shared_worker(client, mp4, monkeypatch):
    store = client.app.state.store
    result = client.post(BASE+'/import', files={'file': ('private/Secret.MP4', mp4)}).raise_for_status().json()
    row = result['item']
    assert result['added'] and row['kind'] == 'local' and row['source_name'] == 'Secret.MP4'
    assert row['status'] == 'draft' and row['format'] == 'vertical' and row['duration'] == 1.
    assert 'Secret' not in row['title']+row['description']
    again = client.post(BASE+'/import', files={'file': ('renamed.mp4', mp4)}).raise_for_status().json()
    assert not again['added'] and again['item']['id'] == row['id']
    item, = library(client)
    assert client.get(item['mp4_url']).content == mp4 and client.get(archive.BASE).json()['total'] == 0
    review = dict(id=row['id'], revision=0, title='Ready', description='', status='approved')
    client.post(BASE+'/review', json=review).raise_for_status()
    monkeypatch.setattr(outbox.publisher, 'status', lambda _: dict(connected=True, channel_id='channel'))
    monkeypatch.setattr(outbox.publisher, 'upload_video', lambda *_args, **_kwargs:
                        dict(video_id='yt', url='https://youtu.be/yt', privacy='private'))
    outbox.enqueue(store, outbox.Send(items=[dict(id=row['id'], revision=1)], channel_id='channel',
                                     confirmed=True, made_for_kids=False))
    worker = outbox.Outbox(store)
    worker.transfer(worker.take())
    sent, = library(client)
    assert sent['status'] == 'private' and sent['url'] == 'https://youtu.be/yt'
    assert datetime.fromisoformat(sent['uploaded_at']).tzinfo == timezone.utc


def test_local_copy_of_an_available_clip_uses_one_original_draft(client, mp4):
    key = add_clip(client.app.state.store, mp4)
    result = client.post(BASE+'/import', files={'file': ('copy.mp4', mp4)}).raise_for_status().json()
    item, = library(client)
    assert result['added'] and item['id'] == key and item['kind'] == 'clip'
    assert item['status'] == 'draft' and item['srt_url']


def test_identical_edit_keeps_the_existing_rejection_and_does_not_reappear_as_available(client, mp4):
    store = client.app.state.store
    folder = add_edit(store)
    (folder/'edit.mp4').write_bytes(mp4)
    first = client.post(BASE+'/import', files={'file': ('renamed.mp4', mp4)}).raise_for_status().json()['item']
    assert first['kind'] == 'edit' and first['edit_id'] == JOB
    review = dict(id=first['id'], revision=0, title='No', description='', status='rejected')
    client.post(BASE+'/review', json=review).raise_for_status()
    duplicate = 'b' * 32
    second = video.directory(store, 'exports', duplicate)
    second.mkdir(parents=True)
    (second/'edit.mp4').write_bytes(mp4)
    store.add('jobs', dict(id=duplicate, kind='studio_video_export', status='complete',
                           result=dict(format='vertical', duration=1.)))
    response = client.post(BASE+'/edit', json=dict(id=duplicate, variant='video')).raise_for_status().json()
    assert not response['added'] and response['item']['id'] == first['id']
    (second/'edit.mp4').unlink()
    client.app.state.store = Store(store.root)
    items = library(client)
    assert client.get(BASE+'/library').json()['aliases'] == [dict(edit_id=duplicate, variant='video', id=first['id'])]
    assert len(items) == 2  # The original channel pair, with the tall cut still available.
    rejected, = [item for item in items if item['status'] == 'rejected']
    assert rejected['id'] == first['id'] and rejected['revision'] == 1
    assert all(item['edit_id'] == JOB for item in items)


def test_concurrent_edit_add_and_review_preserve_one_current_row_and_editor_handoff(client):
    store = client.app.state.store
    add_edit(store)
    key = add_clip(store, b'tall')
    client.post(BASE+'/add', json=dict(id=key)).raise_for_status()
    review = dict(id=key, revision=0, title='Approved title', description='Original', status='approved')
    barrier = Barrier(3)

    def post(route, body):
        barrier.wait(timeout=5)
        return client.post(BASE+route, json=body).raise_for_status().json()

    with ThreadPoolExecutor(max_workers=3) as pool:
        edit = pool.submit(post, '/edit', dict(id=JOB, variant='vertical'))
        add = pool.submit(post, '/add', dict(id=key))
        save = pool.submit(post, '/review', review)
        assert save.result()['revision'] == 1
        for result in (edit.result(), add.result()):
            assert not result['added'] and result['item']['id'] == key
    assert client.post(BASE+'/review', json=review).status_code == 409
    page = client.get(BASE+'/library').raise_for_status().json()
    assert page['aliases'] == [dict(edit_id=JOB, variant='vertical', id=key)]
    assert len(page['items']) == 2
    current, = [item for item in page['items'] if item['status'] == 'approved']
    assert current['id'] == key and current['title'] == 'Approved title' and current['revision'] == 1


@pytest.mark.parametrize('kind', ['local', 'edit', 'clip'])
def test_reimport_restores_only_the_matching_missing_video_and_keeps_review(client, mp4, kind):
    store = client.app.state.store
    if kind == 'edit':
        folder = add_edit(store)
        (folder/'edit.mp4').write_bytes(mp4)
    elif kind == 'clip':
        add_clip(store, mp4)
    files = {'file': ('first.mp4', mp4)}
    initial = client.post(BASE+'/import', files=files).raise_for_status().json()['item']
    assert initial['kind'] == kind
    key = initial['id']
    review = dict(id=key, revision=0, title='Approved title', description='Keep this', status='approved')
    saved = client.post(BASE+'/review', json=review).raise_for_status().json()
    path = archive._root(store)/key/'clip.mp4'
    path.unlink()
    assert next(i for i in library(client) if i['id'] == key)['missing']
    restored = client.post(BASE+'/import', files={'file': ('new.mp4', mp4)}).raise_for_status().json()
    assert not restored['added'] and restored['item'] == saved
    item = next(i for i in library(client) if i['id'] == key)
    assert not item['missing'] and client.get(item['mp4_url']).content == mp4
    if kind != 'local':
        assert 'captions' in client.get(item['srt_url']).text


def test_restoring_a_missing_archive_directory_keeps_the_upload_receipt(client, mp4):
    store = client.app.state.store
    files = {'file': ('first.mp4', mp4)}
    row = client.post(BASE+'/import', files=files).raise_for_status().json()['item']
    with outbox.transaction(store) as db:
        outbox.put(db, row, status='private', url='https://youtu.be/test', uploaded_at='2026-12-01T00:00:00Z')
    folder = archive._root(store)/row['id']
    (folder/'clip.mp4').unlink()
    (folder/'export.json').unlink()
    folder.rmdir()
    result = client.post(BASE+'/import', files={'file': ('renamed.mp4', mp4)}).raise_for_status().json()
    assert not result['added'] and result['item'] == row
    item, = library(client)
    assert not item['missing'] and item['url'] == 'https://youtu.be/test' and item['revision'] == 1
    assert client.get(item['mp4_url']).content == mp4


def test_reimport_never_replaces_a_conflicting_file(client, mp4):
    store = client.app.state.store
    files = {'file': ('first.mp4', mp4)}
    row = client.post(BASE+'/import', files=files).raise_for_status().json()['item']
    path = archive._root(store)/row['id']/'clip.mp4'
    path.write_bytes(b'unrelated')
    assert client.post(BASE+'/import', files=files).status_code == 409
    assert path.read_bytes() == b'unrelated'
    assert outbox.rows(store) == [row]


def test_restore_without_hard_links_can_retry_after_a_partial_copy(client, mp4, monkeypatch):
    store = client.app.state.store
    files = {'file': ('first.mp4', mp4)}
    row = client.post(BASE+'/import', files=files).raise_for_status().json()['item']
    path = archive._root(store)/row['id']/'clip.mp4'
    path.unlink()

    def unsupported(*_args, **_kwargs):
        raise OSError('No hard links')

    def interrupted(_source, target, _size):
        target.write(b'partial copy')
        raise OSError('No free space')

    monkeypatch.setattr('os.link', unsupported)
    with monkeypatch.context() as broken:
        broken.setattr('shutil.copyfileobj', interrupted)
        with TestClient(client.app, client=('127.0.0.1', 5110), headers=HEAD,
                        raise_server_exceptions=False) as disk_full:
            assert disk_full.post(BASE+'/import', files=files).status_code == 507
    assert not path.exists()
    result = client.post(BASE+'/import', files=files).raise_for_status().json()
    assert not result['added'] and result['item'] == row and path.read_bytes() == mp4


def test_finished_voiceovers_use_the_same_review_workflow(client, mp4):
    store = client.app.state.store
    folder = store.root/'video'/VOICE
    folder.mkdir(parents=True)
    (folder/'export.mp4').write_bytes(mp4)
    store.add('jobs', dict(id=VOICE, kind='video_export', status='complete',
                           result={'video_url': f'/api/studio/exports/{VOICE}'}))
    item, = library(client)
    assert item['kind'] == 'voiceover' and item['variant'] == 'video' and item['edit_id'] == VOICE
    assert item['duration'] == 1 and item['format'] == 'vertical'
    assert client.get(item['mp4_url']).content == mp4
    assert client.post(BASE+'/edit', json=dict(id=VOICE, variant='vertical')).status_code == 404
    result = client.post(BASE+'/edit', json=dict(id=VOICE, variant='video')).raise_for_status().json()
    (folder/'export.mp4').unlink()
    row, = library(client)
    assert result['added'] and row['id'] == item['id'] and row['status'] == 'draft'
    assert client.get(row['mp4_url']).content == mp4


def test_incomplete_or_invalid_edits_cannot_be_drafted(client):
    store = client.app.state.store
    folder = add_edit(store)
    job = store.find('jobs', JOB)
    job['status'] = 'running'
    assert library(client) == []
    assert client.post(BASE+'/edit', json=dict(id=JOB, variant='video')).status_code == 404
    job['status'] = 'complete'
    job['result']['duration'] = -1
    assert library(client) == []
    assert client.post(BASE+'/edit', json=dict(id=JOB, variant='video')).status_code == 409
    job['result']['duration'] = 2.5
    (folder/'vertical.mp4').unlink()
    assert client.post(BASE+'/edit', json=dict(id=JOB, variant='vertical')).status_code == 404
    assert client.post(BASE+'/edit', json=dict(id='../file', variant='video')).status_code == 422
    assert client.post(BASE+'/edit', json=dict(id=JOB, variant='../file')).status_code == 422
    assert not outbox.rows(store)


def test_import_rejects_disguised_invalid_empty_or_oversized_files(client, mp4, monkeypatch):
    for name, content in [('bad.mp4', b''), ('bad.mp4', b'movie'), ('bad.mov', mp4),
                          ('bad.mp4', mp4[:8]+b'qt  '+mp4[12:]), ('fake.mp4', mp4[:32])]:
        assert client.post(BASE+'/import', files={'file': (name, content)}).status_code == 400
    monkeypatch.setattr(video, 'MAX_BYTES', len(mp4)-1)
    assert client.post(BASE+'/import', files={'file': ('large.mp4', mp4)}).status_code == 413
    assert not list(archive._root(client.app.state.store).glob('*'))
    assert library(client) == []


def test_import_bounds_declared_and_streamed_multipart_before_parsing(client, mp4, monkeypatch):
    monkeypatch.setattr(video, 'MAX_BYTES', len(mp4))
    files = {'file': ('video.mp4', mp4)}
    assert client.post(BASE+'/import', files=files, headers={'Content-Length': '9000000'}).status_code == 413
    files['extra'] = ('unrelated', b'x'*70000)
    assert client.post(BASE+'/import', files=files, headers={'Content-Length': '1'}).status_code == 413
    assert library(client) == []


def test_library_and_mutations_are_desktop_only(client):
    with TestClient(client.app, client=('192.0.2.55', 5110), headers=HEAD) as remote:
        assert remote.get(BASE+'/library').status_code == 403
        assert remote.post(BASE+'/import', files={'file': ('bad.mp4', b'')}).status_code == 403
        assert remote.post(BASE+'/edit', json=dict(id=JOB, variant='video')).status_code == 403
    assert client.post(BASE+'/import', headers={'X-Mymio-YouTube': '0'},
                       files={'file': ('bad.mp4', b'')}).status_code == 403

"""Exercise the desktop callback and resumable upload protocol without contacting Google."""
import base64
import hashlib
import http.client
import json
import sys
import threading
from types import SimpleNamespace
from urllib.parse import parse_qs, urlencode, urlsplit

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from mymio_heart import studio_youtube_publisher as yt
from mymio_heart.voice_import_source import ImportCancelled

ROOT = '/api/studio/video/youtube'
HEADERS = {'X-Mymio-YouTube': '1'}
CONFIG = {'installed': {'client_id': '123-test.apps.googleusercontent.com', 'client_secret': 'SECRET_123',
                        'token_uri': 'https://evil.test/steal'}}
SESSION = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=SESSION_TOKEN'
OPTIONS = dict(upload_id='job', channel_id='UC_test', title='My clip')
CHANNEL = (200, {}, {'items': [{'id': 'UC_test', 'snippet': {'title': 'My channel'}}]})


@pytest.fixture
def app(tmp_path, monkeypatch):
    # Never contact the user's keychain when testing from Linux or macOS.
    monkeypatch.setitem(sys.modules, 'keyring', None)
    app = FastAPI()
    app.state.store = SimpleNamespace(root=tmp_path, lock=threading.RLock())
    app.include_router(yt.router)
    app.state.requests = []
    app.state.responses = []

    def fake(method, url, headers, data):
        app.state.requests.append((method, url, headers, data))
        assert url.startswith(('https://www.googleapis.com/', 'https://oauth2.googleapis.com/'))
        return app.state.responses.pop(0)

    monkeypatch.setattr(yt, '_request', fake)
    with TestClient(app, client=('127.0.0.1', 12654), headers=HEADERS) as client:
        app.state.client = client
        yield app.state
    yt.close(app.state.store)


def oauth(app):
    client = app.client
    assert client.post(ROOT + '/config', json=CONFIG).json()['configured']
    result = client.post(ROOT + '/connect').json()
    assert result['pending'] and 'SECRET_123' not in str(result)
    assert result['auth_url'].startswith('https://accounts.google.com/')
    query = parse_qs(urlsplit(result['auth_url']).query)
    assert query['code_challenge_method'] == ['S256']
    assert set(query['scope'][0].split()) == {'https://www.googleapis.com/auth/youtube.' + s for s in ('upload', 'readonly')}
    return query


def callback(query, state=None):
    redirect = urlsplit(query['redirect_uri'][0])
    assert redirect.hostname == '127.0.0.1'
    request = http.client.HTTPConnection(redirect.hostname, redirect.port, timeout=3)
    request.request('GET', redirect.path + '?' + urlencode({'state': state or query['state'][0], 'code': 'AUTH_CODE'}))
    result = request.getresponse()
    assert b'AUTH_CODE' not in result.read()
    request.close()
    return result.status


@pytest.fixture
def connected(app):
    query = oauth(app)
    assert callback(query, 'bad_state') == 400 and not app.requests
    app.responses.extend([(200, {}, {'access_token': 'ACCESS', 'refresh_token': 'REFRESH', 'expires_in': 3600}), CHANNEL])
    assert callback(query) == 200
    token = parse_qs(app.requests[0][3].decode())
    challenge = base64.urlsafe_b64encode(hashlib.sha256(token['code_verifier'][0].encode()).digest()).decode().rstrip('=')
    assert challenge == query['code_challenge'][0]
    app.path = app.store.root / 'test.mp4'
    app.path.write_bytes(b'test video')
    return app


def test_credentials_require_desktop_and_installed_client(app):
    assert app.client.post(ROOT + '/config', headers={'X-Mymio-YouTube': ''}, json=CONFIG).status_code == 403
    assert app.client.post(ROOT + '/config', json={'web': CONFIG['installed']}).status_code == 400
    assert 'SECRET_123' not in app.client.post(ROOT + '/config', json=CONFIG).text
    assert app.client.post(ROOT + '/config', content=b'x' * 65536).status_code == 413
    assert not app.client.get(ROOT + '/status').json()['connected']
    with TestClient(app.client.app, client=('192.168.1.25', 10001), headers=HEADERS) as other:
        assert other.get(ROOT + '/status').status_code == 403


def test_oauth_private_credentials_and_revoke(connected):
    app = connected
    status = app.client.get(ROOT + '/status')
    assert status.json()['channel_title'] == 'My channel' and status.json()['connected']
    assert status.headers['cache-control'] == 'no-store'
    assert 'ACCESS' not in status.text and 'REFRESH' not in status.text and 'SECRET' not in status.text
    for file in app.store.root.rglob('*'):
        if file.is_file():
            assert all(v not in file.read_bytes() for v in (b'ACCESS', b'REFRESH', b'SECRET_123'))
    if sys.platform == 'win32':
        assert status.json()['persistent']
        assert yt.status(SimpleNamespace(root=app.store.root, lock=threading.RLock()))['connected']
    app.responses.append((200, {}, {}))
    assert not app.client.post(ROOT + '/disconnect').json()['connected']
    assert app.requests[-1][1] == 'https://oauth2.googleapis.com/revoke'


def test_missing_upload_scope_ends_callback_without_storing_refresh_token(app):
    query = oauth(app)
    app.responses.append((200, {}, {'access_token': 'ACCESS', 'refresh_token': 'REFRESH',
                                    'scope': 'https://www.googleapis.com/auth/youtube.readonly'}))
    assert callback(query) == 400
    state = yt.status(app.store)
    assert not state['connected'] and not state['pending'] and 'both' in state['message']
    assert len(app.requests) == 1


def test_resumable_upload_preserves_approval_after_network_error(connected, monkeypatch):
    app = connected
    monkeypatch.setattr(yt, '_CHUNK', 5)
    app.responses.extend([(200, {'location': SESSION}, {}), (308, {'range': 'bytes=0-4'}, {}),
                          (503, {}, {'error': 'private details'})])
    with pytest.raises(yt.PublishError) as error:
        yt.upload_video(app.store, app.path, **OPTIONS)
    assert error.value.retryable and 'private details' not in str(error.value)
    assert json.loads(app.requests[2][3])['status'] == {'privacyStatus': 'private'}
    assert app.requests[-1][2]['Content-Range'] == 'bytes 5-9/10'
    app.responses.extend([(308, {'range': 'bytes=0-6'}, {}), (201, {}, {'id': 'video_id', 'status': {'privacyStatus': 'private'}})])
    result = yt.upload_video(app.store, app.path, **OPTIONS)
    assert result['video_id'] == 'video_id' and result['privacy'] == 'private'
    assert app.requests[-2][2]['Content-Range'] == 'bytes */10'
    assert app.requests[-1][2]['Content-Range'] == 'bytes 7-9/10'
    assert app.requests[-1][3] == b'deo'
    assert yt.upload_video(app.store, app.path, **OPTIONS) == result
    with pytest.raises(yt.PublishError):
        yt.upload_video(app.store, app.path, **dict(OPTIONS, title='Different'))
    for file in app.store.root.rglob('*'):
        if file.is_file():
            assert b'SESSION_TOKEN' not in file.read_bytes()


@pytest.mark.parametrize('already_uploaded', [False, True])
def test_reapproved_time_and_audience_require_incomplete_session(connected, already_uploaded):
    app = connected
    app.responses.extend([(200, {'location': SESSION}, {}), (503, {}, {})])
    with pytest.raises(yt.PublishError):
        yt.upload_video(app.store, app.path, **OPTIONS, made_for_kids=False)
    result = (201, {}, {'id': 'clip1', 'status': {'privacyStatus': 'private'}})
    options = dict(OPTIONS, publish_at='2099-01-01T10:00:00Z', made_for_kids=True)
    if already_uploaded:
        app.responses.append(result)
        with pytest.raises(yt.PublishError, match='YouTube Studio'):
            yt.upload_video(app.store, app.path, **options)
        assert yt.upload_video(app.store, app.path, **OPTIONS, made_for_kids=False)['video_id'] == 'clip1'
    else:
        app.responses.extend([(308, {}, {}), (200, {'location': SESSION + '2'}, {}), result])
        assert yt.upload_video(app.store, app.path, **options)['video_id'] == 'clip1'
        assert app.requests[-1][1] == SESSION + '2'
        assert json.loads(app.requests[-2][3])['status']['selfDeclaredMadeForKids'] is True
    assert app.requests[4][2]['Content-Range'] == 'bytes */10'


def test_changed_file_cannot_replace_approved_export(connected):
    app = connected
    app.responses.extend([(200, {'location': SESSION}, {}), (503, {}, {})])
    with pytest.raises(yt.PublishError):
        yt.upload_video(app.store, app.path, **OPTIONS)
    app.path.write_bytes(b'different!')
    with pytest.raises(yt.PublishError):
        yt.upload_video(app.store, app.path, **OPTIONS)
    assert len(app.requests) == 4


def test_scheduled_upload_refreshes_token_and_reports_actual_result(connected):
    app = connected
    app.responses.extend([(401, {}, {}), (200, {}, {'access_token': 'RENEWED'}), CHANNEL,
                          (200, {'location': SESSION}, {}), (200, {}, {'id': 'video_id', 'status': {'privacyStatus': 'private'}})])
    scheduled = '2099-09-04T15:45:00Z'
    result = yt.upload_video(app.store, app.path, **OPTIONS, publish_at=scheduled, made_for_kids=False)
    assert not result['publish_at']
    assert app.requests[-2][2]['Authorization'] == 'Bearer RENEWED'
    assert json.loads(app.requests[-2][3])['status'] == {
        'privacyStatus': 'private', 'publishAt': scheduled, 'selfDeclaredMadeForKids': False}


def test_refresh_rechecks_authorized_channel_before_sending_bytes(connected):
    app = connected
    app.responses.extend([(401, {}, {}), (200, {}, {'access_token': 'RENEWED'}),
                          (200, {}, {'items': [{'id': 'UC_other', 'snippet': {'title': 'Wrong channel'}}]})])
    with pytest.raises(yt.PublishError, match='channel'):
        yt.upload_video(app.store, app.path, **OPTIONS)
    assert '/channels?' in app.requests[-1][1]
    assert all(request[0] != 'PUT' for request in app.requests)


def test_revoked_oauth_grant_requires_new_sign_in_and_preserves_client(connected):
    app = connected
    app.responses.extend([(401, {}, {}), (400, {}, {'error':'invalid_grant'})])
    with pytest.raises(yt.PublishError, match='[Rr]econnect'):
        yt.upload_video(app.store, app.path, **OPTIONS)
    status = app.client.get(ROOT+'/status').json()
    assert status['configured'] and not status['connected']
    assert 'reconnect' in status['message'].lower()
    assert 'REFRESH' not in str(status)
    assert all(request[0]!='PUT' for request in app.requests)
    start = app.client.post(ROOT+'/connect').raise_for_status().json()
    app.responses.extend([(200, {}, {'access_token':'NEW', 'refresh_token':'NEW_REFRESH'}), CHANNEL])
    assert callback(parse_qs(urlsplit(start['auth_url']).query)) == 200
    assert app.client.get(ROOT+'/status').json()['channel_id']=='UC_test'


def management_grant(app, channel=CHANNEL):
    url = app.client.post(ROOT+'/connect?manage=true').raise_for_status().json()['auth_url']
    query = parse_qs(urlsplit(url).query)
    assert 'https://www.googleapis.com/auth/youtube.force-ssl' in query['scope'][0].split()
    app.responses.extend([(200, {}, {'access_token':'NEW', 'refresh_token':'NEW_REFRESH',
                                     'scope':query['scope'][0]}), channel])
    return callback(query)


def test_management_consent_is_optional_and_must_preserve_the_original_channel(connected):
    app = connected
    assert not yt.status(app.store).get('can_schedule_private')
    other = (200, {}, {'items':[{'id':'other', 'snippet':{'title':'Another channel'}}]})
    assert management_grant(app, other)==400
    status = yt.status(app.store)
    assert status['connected'] and status['channel_id']=='UC_test' and not status['can_schedule_private']
    assert management_grant(app)==200 and yt.status(app.store)['can_schedule_private']


AT = '2099-09-04T15:45:00Z'
STATUS = dict(privacyStatus='private', embeddable=True, publicStatsViewable=False,
              selfDeclaredMadeForKids=False, license='creativeCommon', containsSyntheticMedia=True)


def existing_video(**fields):
    return dict(id='example', snippet=dict(channelId='UC_test',title='Do not change'),
                status=dict(STATUS, uploadStatus='processed', madeForKids=False, **fields))


def set_date(app):
    return yt.schedule_video(app.store, video_id='example', channel_id='UC_test', publish_at=AT)


def test_private_schedule_updates_only_writable_status_and_is_safe_to_reconcile(connected):
    app = connected
    assert management_grant(app)==200
    updated = existing_video(publishAt=AT)
    app.responses.extend([(200, {}, {'items':[existing_video()]}), (200, {}, updated)])
    assert set_date(app)['publish_at']==AT
    method, url, _, raw = app.requests[-1]
    assert method=='PUT' and url.endswith('/youtube/v3/videos?part=status')
    assert json.loads(raw)==dict(id='example',status=dict(STATUS,publishAt=AT))
    app.responses.append((200, {}, {'items':[updated]}))
    assert set_date(app)['publish_at']==AT
    assert [req[0] for req in app.requests[-3:]]==['GET','PUT','GET']


def test_wrong_channel_public_and_already_scheduled_video_never_write(connected):
    app = connected
    with pytest.raises(yt.PublishError):
        set_date(app)
    assert management_grant(app)==200
    other = existing_video()
    other['snippet']['channelId']='another'
    public = existing_video()
    public['status']['privacyStatus']='public'
    for obj in (other, public, existing_video(publishAt='2099-11-01T13:00:00Z')):
        app.responses.append((200, {}, {'items':[obj]}))
        with pytest.raises(yt.PublishError):
            set_date(app)
    assert all(r[0]!='PUT' for r in app.requests)


@pytest.mark.skipif(sys.platform != 'win32', reason='Windows account credential storage')
def test_desktop_restart_can_resume_after_last_chunk_acknowledgement_was_lost(connected):
    app = connected
    app.responses.extend([(200, {'location': SESSION}, {}), (503, {}, {})])
    with pytest.raises(yt.PublishError):
        yt.upload_video(app.store, app.path, **OPTIONS)
    after_restart = SimpleNamespace(root=app.store.root, lock=threading.RLock())
    app.responses.extend([(200, {}, {'access_token': 'NEW'}), CHANNEL,
                          (200, {}, {'id': 'test', 'status': {'privacyStatus': 'private'}})])
    assert yt.upload_video(after_restart, app.path, **OPTIONS)['video_id'] == 'test'
    assert app.requests[-1][1] == SESSION and app.requests[-1][2]['Content-Range'] == 'bytes */10'
    assert sum('/videos?' in call[1] and call[0] == 'POST' for call in app.requests) == 1


@pytest.mark.parametrize('visibility', ['unlisted', 'public'])
def test_user_can_choose_visibility_for_immediate_uploads(connected, visibility):
    app = connected
    app.responses.extend([(200, {'location': SESSION}, {}), (201, {}, {
        'id': 'test', 'status': {'privacyStatus': visibility}})])
    assert yt.upload_video(app.store, app.path, **OPTIONS, privacy=visibility)['privacy'] == visibility
    assert json.loads(app.requests[-2][3])['status'] == {'privacyStatus': visibility}


@pytest.mark.parametrize('bad', [dict(channel_id='another'), dict(title=''), dict(title='foo>bar'),
                                 dict(privacy='visible'), dict(privacy='public', publish_at='2099-01-01T10:00:00Z'),
                                 dict(publish_at='2020-01-01T00:00:00Z'), dict(publish_at='2099-01-01T00:00'),
                                 dict(description='ą' * 2600), dict(tags=['tag'] * 150)])
def test_unapproved_changes_and_bad_metadata_fail_before_network(connected, bad):
    with pytest.raises(yt.PublishError):
        yt.upload_video(connected.store, connected.path, **dict(OPTIONS, **bad))
    assert len(connected.requests) == 2


@pytest.mark.parametrize('location', [SESSION.replace('https:', 'http:'), SESSION.replace('.com/', '.com.evil.test/'),
                                      SESSION.replace('www.', 'evil@www.'), SESSION.replace('/upload/', '/other/')])
def test_never_send_credentials_to_redirect_target(connected, location):
    connected.responses.append((200, {'location': location}, {}))
    with pytest.raises(yt.PublishError):
        yt.upload_video(connected.store, connected.path, **OPTIONS)
    assert len(connected.requests) == 3


def test_stopped_upload_does_not_contact_youtube(connected):
    stop = threading.Event()
    stop.set()
    with pytest.raises(ImportCancelled):
        yt.upload_video(connected.store, connected.path, **OPTIONS, stop=stop)
    assert len(connected.requests) == 2

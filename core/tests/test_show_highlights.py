import asyncio
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from mymio_heart import show_highlights
from mymio_heart.studio_obs import StudioOBSRecordings
from mymio_heart.studio_voice_detector_worker import matches_command


def fixture_app(tmp_path):
    from mymio_heart.storage import Store

    app = FastAPI()
    app.include_router(show_highlights.router)
    app.state.store = Store(tmp_path)
    app.state.launchpad_connection = None
    app.state.obs = SimpleNamespace(status='unconfigured', socket=None, studio_recordings=None)
    return app


def test_local_show_keeps_manual_notes_and_rejects_foreign_requests(tmp_path):
    app = fixture_app(tmp_path)
    base = '/api/studio/show-highlights'
    header = {'X-Mymio-Launchpad': '1'}
    with TestClient(app, client=('192.0.2.4', 54000)) as foreign:
        assert foreign.get(base).status_code == 403
        assert foreign.post(base + '/markers', json={'title': 'No'}, headers=header).status_code == 403
    with TestClient(app, client=('127.0.0.1', 54000)) as client:
        assert client.post(base + '/shows', json={'title': 'No'}).status_code == 403
        show = client.post(base + '/shows', json={'title': 'Weekly recap'}, headers=header).raise_for_status().json()
        assert client.post(base + '/shows', json={'title': 'Second'}, headers=header).status_code == 409
        marked = client.post(base + '/markers', json={'title': 'Play of the week'}, headers=header).raise_for_status().json()
        assert marked['markers'][0]['show_id'] == show['active']
        assert marked['markers'][0]['recording_seconds'] is None
        ended = client.post(base + '/shows/' + show['active'] + '/end', headers=header).raise_for_status().json()
        assert ended['active'] is None and ended['shows'][0]['ended_at']
    reopened = fixture_app(tmp_path)
    with TestClient(reopened, client=('127.0.0.1', 54000)) as client:
        assert client.get(base).json()['markers'][0]['title'] == 'Play of the week'


def test_only_matching_unsplit_obs_source_gets_clock_link(tmp_path):
    app = fixture_app(tmp_path)
    obs = app.state.obs
    obs.socket = object()
    obs.status = 'connected'
    obs.studio_recordings = receiver = StudioOBSRecordings(app.state)
    receiver.observe_event(obs.socket, 'RecordStateChanged', {'outputState': 'OBS_WEBSOCKET_OUTPUT_STARTED', 'outputPath': 'recording.mkv'})
    key = receiver.capture_key

    async def request(socket, kind, payload, error):
        assert socket is obs.socket and kind == 'GetRecordStatus'
        return {'outputActive': True, 'outputPaused': False, 'outputDuration': 23400}

    obs._request = request
    marked = asyncio.run(show_highlights.mark_show_highlight(app.state, title='Highlight', kind='voice', recognition_delay=.4))
    assert marked['recording_seconds'] == 23.
    assert marked['source_id'] is None and 'recording_key' not in marked
    show_highlights.bind_show_recording(app.state.store, 'wrong', {'id': 'a'*32, 'duration': 31})
    show_highlights.bind_show_recording(app.state.store, key, {'id': 'b'*32, 'duration': 20})
    assert show_highlights._public(app.state.store)['markers'][0]['source_id'] is None
    show_highlights.bind_show_recording(app.state.store, key, {'id': 'c'*32, 'duration': 31})
    assert show_highlights._public(app.state.store)['markers'][0]['source_id'] == 'c'*32
    receiver.observe_event(obs.socket, 'RecordFileChanged', {'newOutputPath': 'second.mkv'})
    second = asyncio.run(show_highlights.mark_show_highlight(app.state, title='Split moment'))
    show_highlights.bind_show_recording(app.state.store, key, {'id': 'd'*32, 'duration': 31})
    assert second['recording_seconds'] == 23.4
    assert show_highlights._public(app.state.store)['markers'][0]['source_id'] is None


def test_portrait_suggestion_preserves_every_sampled_speaking_face(tmp_path, monkeypatch):
    masks = [{'x': .72, 'width': .11}]
    monkeypatch.setattr('mymio_heart.revoice_lipsync.propose_masks', lambda *args, **kwargs: {'masks': masks})
    source = {'width': 1920, 'height': 1080}
    cues = [{'start': 1, 'end': 3}]
    assert show_highlights.suggest_portrait_focus(None, tmp_path, source, cues, None, 0) == 'right'
    masks.append({'x': .08, 'width': .15})
    assert show_highlights.suggest_portrait_focus(None, tmp_path, source, cues, None, 0) is None
    assert show_highlights.suggest_portrait_focus(None, tmp_path, source, cues, None, 1) is None


def test_spoken_highlight_rejects_embedded_commands():
    def speech(text):
        return [SimpleNamespace(text=text, avg_logprob=-.3, no_speech_prob=.1)]

    assert matches_command(speech('Mark highlight.'), 'mark highlight')
    assert not matches_command(speech('Do not mark highlight.'), 'mark highlight')
    assert not matches_command(speech('Mark highlight.'))

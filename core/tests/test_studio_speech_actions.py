import json
from types import SimpleNamespace
import sys
import wave

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from mymio_heart import chat, studio_edit_brief as editor
from mymio_heart.studio_video_asr import recognize
from mymio_heart.studio_video import Caption


ENDPOINT = '/api/studio/video/retake-advice'
TAKES = [{'start': .25, 'end': 1, 'text': 'Wyślij raport'},
         {'start': 1.25, 'end': 3, 'text': 'Wyślij raport w środę.'}]


@pytest.fixture
def client(monkeypatch):
    app = FastAPI()
    app.state.store = object()
    app.include_router(editor.router)
    monkeypatch.setattr(chat, '_settings', lambda store: {'language': 'pl'})
    monkeypatch.setattr(chat, '_resolution', lambda store, lang: {'selected_model_id': 'test', 'language': lang})
    with TestClient(app) as http:
        yield http


def test_model_is_only_given_two_quotes_and_can_only_pick_one(client, monkeypatch):
    outputs = iter([{'picks': [2]}, {'picks': []}, {'picks': [True]}, {'picks': [0]}, {'picks': [1, 2]},
                    {'picks': [3]}, {'picks': [1], 'apply': True}])

    async def infer(store, messages, mode, *args, **kwargs):
        assert mode == 'studio-edit'
        assert 'Wyślij' not in messages[0]['content']
        data = json.loads(messages[1]['content'])
        assert data['language'] == 'pl'
        assert data['takes'][1]['quote'] == TAKES[1]['text']
        return {'text': json.dumps(next(outputs))}

    monkeypatch.setattr(chat, '_infer', infer)
    assert client.post(ENDPOINT, json={'takes': TAKES, 'language': 'pl-PL'}).json() == {'keep': 2}
    assert client.post(ENDPOINT, json={'takes': TAKES}).json() == {'keep': None}
    for _ in range(5):
        assert client.post(ENDPOINT, json={'takes': TAKES}).status_code == 502


def test_numbers_must_be_confirmed_and_missing_model_is_recoverable(client, monkeypatch):
    async def infer(*args, **kwargs):
        return {'text': '{"picks":[2]}'}

    monkeypatch.setattr(chat, '_infer', infer)
    items = [dict(take, text=take['text']+str(i)) for i, take in enumerate(TAKES)]
    assert client.post(ENDPOINT, json={'takes': items}).json() == {'keep': None}
    monkeypatch.setattr(chat, '_resolution', lambda *a: {})
    assert client.post(ENDPOINT, json={'takes': TAKES}).status_code == 409
    for takes in [TAKES[::-1], TAKES[:1], TAKES * 2, [TAKES[0], dict(TAKES[1], start=.5)]]:
        assert client.post(ENDPOINT, json={'takes': takes}).status_code == 422


def test_speech_analysis_measures_real_audio_edges_without_changing_caption_shape(tmp_path, monkeypatch):
    audio = tmp_path / 'voice.wav'
    with wave.open(str(audio), 'wb') as wav:
        wav.setparams((1, 2, 16000, 0, 'NONE', ''))
        wav.writeframes(b'\0\0' * 16000 + b'\x00\x40' * 1600 + b'\0\0' * 14400)
    words = [SimpleNamespace(start=.2, end=.5, word='Um', probability=.987),
             SimpleNamespace(start=1.5, end=1.8, word=' hi.', probability=.994)]

    class Model:
        def __init__(self, *args, **kwargs):
            pass

        def transcribe(self, *args, **kwargs):
            if not isinstance(args[0], str):
                assert kwargs['vad_filter'] is False and len(args[0]) == 12800
                return [SimpleNamespace(words=[SimpleNamespace(word=' maybe', probability=.93)])], None
            return [SimpleNamespace(start=.2, end=1.8, words=words)], SimpleNamespace(language='en')

    monkeypatch.setitem(sys.modules, 'faster_whisper', SimpleNamespace(WhisperModel=Model))
    a, b = recognize('fake', str(audio), 'en', 1, 500, 2, measure=True)['cues']
    proof = a.pop('speechEvidence')[0]
    assert proof['confidence'] == .987 and proof['before'] < -60
    next_proof = b.pop('speechEvidence')[0]
    assert next_proof['gapStart'] == 500.5 and next_proof['gapPeak'] == -6
    if 'numpy' in sys.modules:
        assert next_proof['possibleSpeech'] == 'maybe'
    assert Caption(**a).words[0].start == 500.2
    assert Caption(**b).words[0].end == 501.8
    lyric = recognize('fake', str(audio), 'en', 1, 500, 2, singing=True, measure=True)['cues'][0]
    assert 'speechEvidence' not in lyric and lyric['words'][0]['probability'] == .987

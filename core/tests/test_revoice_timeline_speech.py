import asyncio
from threading import Event
from types import SimpleNamespace
import wave

import pytest

from mymio_heart import revoice_timeline_speech as speech
from mymio_heart.engine import write_pcm
from mymio_heart.revoice_extension import Revoice
from mymio_heart.storage import Store
from mymio_heart.voice_import_source import ImportCancelled


@pytest.fixture
def dialogue(tmp_path):
    store = Store(tmp_path / 'data')
    service = Revoice(SimpleNamespace(state=SimpleNamespace(store=store)))
    path = store.file('references', 'take', 'wav')
    write_pcm(path, b'\x00\x00' * 24000, 24000)
    store.add('references', {'id': 'take', 'path': str(path), 'transcript': 'The exact original words.'})
    voice = {'id': 'speaker', 'reference_id': 'take', 'checkpoint_id': 'omnivoice', 'generation': {'duration': 4.}}
    row = {'id': 'a' * 32, 'source': {'target_language': 'en'}, 'duration': 4., 'artifacts': []}
    service.folder(row['id']).mkdir(parents=True)
    service.write(row)
    cue = {'id': 'accepted', 'target_text': 'I didn’t expect that!', 'start': .5, 'end': 3.}
    return service, voice, row, cue


def test_fish_timeline_direction_keeps_approved_text_and_uses_supported_tags(dialogue, monkeypatch):
    service, voice, row, cue = dialogue

    async def plan(store, text, language, **options):
        assert (text, language, options['checkpoint_id']) == (cue['target_text'], 'en', 'fish-drama3')
        return {'source': 'llm', 'model_id': 'local', 'language': 'en', 'segments': [
            {'text': text, 'start_char': 0, 'end_char': len(text), 'emotion': 'excited',
             'speech_type': 'conversation', 'pace': 'normal', 'intonation': 'exclamation'},
        ]}

    monkeypatch.setattr(speech.speech_expression, 'plan_text', plan)
    direction = asyncio.run(speech.direct_line(service, row, cue, voice, Event()))
    assert direction['source'] == 'llm'
    assert direction['segments'][0]['reference_id'] == 'take'
    assert direction['segments'][0]['text'] == cue['target_text']
    assert direction['model_text'].startswith('[excited and energetic, natural conversation, with emphatic intonation] ')
    assert direction['model_text'].endswith(cue['target_text'])
    assert voice['checkpoint_id'] == 'omnivoice'
    assert voice['generation']['duration'] == 4.


def test_invalid_direction_reuses_accepted_words_and_cancel_leaves_planner_idle(dialogue, monkeypatch):
    service, voice, row, cue = dialogue
    calls = []

    async def plan(*args, **kwargs):
        calls.append(args[1])
        return {'source': 'llm', 'segments': [
            {'text': 'Rewritten content', 'emotion': 'neutral', 'speech_type': 'normal', 'pace': 'normal'},
        ]}

    monkeypatch.setattr(speech.speech_expression, 'plan_text', plan)
    stop = Event()
    stop.set()
    with pytest.raises(ImportCancelled):
        asyncio.run(speech.direct_line(service, row, cue, voice, stop))
    assert not calls
    stop.clear()
    direction = asyncio.run(speech.direct_line(service, row, cue, voice, stop))
    assert direction['source'] == 'neutral'
    assert direction['reason']
    assert direction['model_text'] == cue['target_text']


def test_fish_synthesizes_and_caches_target_line_without_reapplying_timing(dialogue, monkeypatch):
    service, voice, row, cue = dialogue
    revision = service.folder(row['id']) / 'editor-render'
    revision.mkdir()
    calls = []
    direction = {'text_sha256': speech.speech_expression.text_digest(cue['target_text']), 'segments': [
        {'text': cue['target_text'], 'reference_id': 'take', 'emotion': 'sad'},
    ]}

    async def generate(request, stop):
        calls.append(request)
        audio_id = 'b' * 32
        write_pcm(service.store.file('audio', audio_id, 'wav'), b'\x01\x00' * 24000, 24000)
        return {'id': audio_id, 'audio_url': f'/api/audio/{audio_id}.wav'}

    def fit(source, path, budget, cue_id, stop):
        assert source.is_file() and (budget, cue_id) == (2.5, 'accepted')
        with wave.open(str(path), 'wb') as target:
            target.setparams((2, 2, 48000, 0, 'NONE', ''))
            target.writeframes(b'\x00' * 48000 * 4)

    monkeypatch.setattr(service, 'generate_line', generate)
    monkeypatch.setattr(speech.revoice_media, 'duration_match', fit)
    for _ in range(2):
        result = asyncio.run(speech.synthesize_line(service, row, cue, voice, direction, revision, Event()))
        assert result.is_file()
    assert len(calls) == 1
    assert calls[0].checkpoint_id == 'fish-drama3'
    assert calls[0].generation.duration is None
    assert calls[0].segments[0].emotion == 'sad'
    assert not service.store.file('audio', 'b' * 32, 'wav').exists()

    result.write_bytes(b'truncated audio')
    assert asyncio.run(speech.synthesize_line(service, row, cue, voice, direction, revision, Event())) == result
    assert len(calls) == 2

    with pytest.raises(ValueError, match='Approve the script again'):
        asyncio.run(speech.synthesize_line(service, row, {**cue, 'target_text': 'Different.'}, voice, direction,
                                           revision, Event()))
    assert len(calls) == 2


def test_fish_requires_primary_transcript(dialogue):
    service, voice, _, _ = dialogue
    service.store.find('references', 'take')['transcript'] = ''
    with pytest.raises(ValueError, match='exact transcript'):
        speech.validate_profile(service, voice)

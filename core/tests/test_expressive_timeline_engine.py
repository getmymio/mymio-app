"""Styled timeline blocks retain whole-operation residency and actual bounds."""
import pytest
from test_speech_memory import mode, speech


def test_cold_timeline_keeps_native_model_for_all_styles_and_offsets_real_segments(speech):
    assert mode(speech, 'cold')
    result = speech.engine.compile_timeline([
        {'id': 'one', 'text': 'Hello. Welcome!', 'segments': [
            {'text': 'Hello. ', 'reference_id': 'reference', 'emotion': 'neutral', 'speed': 0.9},
            {'text': 'Welcome!', 'reference_id': 'happy', 'emotion': 'happy', 'speed': 1.1}]},
        {'id': 'two', 'text': 'Great. Bye!', 'segments': [
            {'text': 'Great. ', 'reference_id': 'happy', 'emotion': 'happy'},
            {'text': 'Bye!', 'reference_id': 'reference', 'emotion': 'neutral'}]},
    ], 'reference', 'checkpoint', 1)
    assert len(speech.loads) == 1 and len(speech.calls) == 4
    assert [call['text'] for call in speech.calls] == ['Hello. ', 'Welcome!', 'Great. ', 'Bye!']
    assert [call['ref_audio'] for call in speech.calls] == ['reference.wav', 'happy.wav', 'happy.wav', 'reference.wav']
    assert [call['speed'] for call in speech.calls[:2]] == [0.9, 1.1]
    assert result['duration'] == 0.04
    assert [(segment['start'], segment['end']) for block in result['blocks'] for segment in block['segments']] == [
        (0, 0.01), (0.01, 0.02), (0.02, 0.03), (0.03, 0.04)]
    assert result['blocks'][1]['start'] == 0.02
    assert speech.engine.model is None and speech.releases == ['cpu']
    assert 'Hello. Welcome!' in speech.engine.store.file('audio', result['id'], 'srt').read_text('utf-8')


def test_later_timeline_pauses_use_absolute_project_time(speech):
    result = speech.engine.compile_timeline([
        {'id': 'first', 'text': 'Hello.', 'segments': [{'text': 'Hello.', 'reference_id': 'reference', 'pause_after_ms': 100}]},
        {'id': 'second', 'text': 'Welcome!', 'segments': [{'text': 'Welcome!', 'reference_id': 'happy', 'pause_after_ms': 200}]},
    ], 'reference', 'checkpoint', 1)
    block = result['blocks'][1]
    segment = block['segments'][0]
    assert block['start'] == pytest.approx(.11)
    assert segment['start'] == pytest.approx(block['start'])
    assert segment['pause_end'] == pytest.approx(block['end'])
    assert segment['pause_end'] - segment['end'] == pytest.approx(.2)

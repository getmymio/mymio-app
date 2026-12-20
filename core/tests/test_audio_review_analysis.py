"""Measurements identify review regions without pretending to judge a voice."""
from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
import threading

import numpy as np
import pytest
import soundfile as sf

from mymio_heart import audio_review_analysis as review


RATE = 16000


def voice(seconds, amplitude=.25):
    time = np.arange(round(seconds * RATE)) / RATE
    return (amplitude * (.8 * np.sin(2 * math.pi * 180 * time)
                         + .2 * np.sin(2 * math.pi * 360 * time))).astype(np.float32)


def wav(tmp_path, samples, name='generated.wav'):
    path = tmp_path / name
    sf.write(path, samples, RATE, subtype='PCM_16')
    return path


def analyse(tmp_path, samples, **kwargs):
    path = wav(tmp_path, samples)
    before = hashlib.sha256(path.read_bytes()).hexdigest()
    result = review.analyse_audio(tmp_path, path, **kwargs)
    assert hashlib.sha256(path.read_bytes()).hexdigest() == before
    return result


def flags(result, issue):
    return [row for row in result['flags'] if row['issue_id'] == issue]


def test_issue_cards_are_comprehensive_unique_and_independent_copies():
    first = review.issue_catalog()
    issues = [item for group in first['groups'] for item in group['issues']]
    assert len(issues) >= 90 and len({item['id'] for item in issues}) == len(issues)
    assert {item['measurement'] for item in issues} == {'signal', 'model', 'listening'}
    assert all(item['help'] and item['suggestion'] for item in issues)
    assert {'gap_long', 'clicks_pops', 'wrong_emotion', 'loudness_drop', 'laugh_join',
            'emote_wrong', 'reference_style_mismatch'} <= {item['id'] for item in issues}
    first['groups'][0]['issues'][0]['label'] = 'Changed'
    assert review.issue_catalog()['groups'][0]['issues'][0]['label'] != 'Changed'


def test_clean_original_has_bounded_waveform_no_subjective_quality_claim(tmp_path):
    result = analyse(tmp_path, voice(3))
    assert result['duration'] == 3 and len(result['waveform']['peaks']) <= 1500
    assert result['waveform']['duration'] == 3
    assert result['downloads'] == 0 and result['audio_modified'] is False
    assert not flags(result, 'clicks_pops') and not flags(result, 'clipping')
    assert result['requires_listening'] and not result['emotion_verified'] and not result['identity_verified']
    assert not any(row['issue_id'] in ('flat_tone', 'wrong_emotion', 'wrong_voice') for row in result['flags'])


def test_known_internal_gap_has_measured_timestamps_and_qualified_message(tmp_path):
    result = analyse(tmp_path, np.concatenate([voice(1), np.zeros(RATE), voice(1)]))
    gap, = flags(result, 'gap_long')
    assert gap['start'] == pytest.approx(1, abs=.02) and gap['end'] == pytest.approx(2, abs=.02)
    assert gap['source'] == 'signal' and gap['requires_listening']
    assert gap['evidence']['speech_aware'] is False
    assert 'Listen' in gap['message']


def test_edge_silence_is_separate_from_internal_pauses(tmp_path):
    result = analyse(tmp_path, np.concatenate([np.zeros(RATE), voice(1), np.zeros(RATE)]))
    assert flags(result, 'leading_silence')[0]['end'] == pytest.approx(1, abs=.02)
    assert flags(result, 'trailing_silence')[0]['start'] == pytest.approx(2, abs=.02)
    assert not flags(result, 'gap_long')


def test_isolated_impulse_is_possible_click_not_a_confirmed_artifact(tmp_path):
    samples = np.zeros(RATE, np.float32)
    samples[RATE // 2] = .8
    result = analyse(tmp_path, samples)
    impulse, = flags(result, 'clicks_pops')
    assert impulse['start'] <= .5 <= impulse['end']
    assert impulse['confidence'] == 'possible'
    assert 'plosive' in impulse['message']


def test_sustained_phrase_level_drop_does_not_edit_or_normalize_audio(tmp_path):
    result = analyse(tmp_path, np.concatenate([voice(2, .3), voice(.8, .015), voice(2, .3)]))
    drops = flags(result, 'loudness_drop')
    assert drops and drops[0]['start'] <= 2.1 and drops[0]['end'] >= 2.6
    assert drops[0]['evidence']['minimum_contrast_db'] == 12
    assert result['audio_modified'] is False


def test_whispers_and_silence_are_not_certified_as_missing_speech(tmp_path):
    for samples in (voice(1, .001), np.zeros(RATE, np.float32)):
        result = analyse(tmp_path, samples)
        assert flags(result, 'quiet_audio')
        assert not flags(result, 'missing_words')
        assert not flags(result, 'leading_silence') and not flags(result, 'trailing_silence')


def test_stereo_cancellation_is_detected_without_cancelling_the_analysis_channel(tmp_path):
    mono = voice(2)
    result = analyse(tmp_path, np.stack([mono, -mono], axis=1))
    assert flags(result, 'stereo_phase')
    assert result['signal']['analysis_channel']['method'] == 'single-channel'
    assert max(result['waveform']['peaks']) > .1


def test_waveform_peak_is_on_player_time_for_long_recording_with_partial_frame(tmp_path):
    samples = np.zeros(45 * RATE + 7, dtype=np.float32)
    samples[30 * RATE] = .8
    result = analyse(tmp_path, samples)
    waveform = result['waveform']
    peak_bin = int(np.argmax(waveform['peaks']))
    step = waveform['resolution_seconds']
    assert peak_bin * step <= 30 <= (peak_bin + 1) * step
    impulse, = flags(result, 'clicks_pops')
    assert impulse['start'] <= 30 <= impulse['end']


def test_channel_reversal_after_intro_keeps_speech_in_waveform(tmp_path):
    left = voice(8)
    right = left.copy()
    right[6 * RATE:7 * RATE] *= -1
    result = analyse(tmp_path, np.column_stack([left, right]))
    assert not flags(result, 'gap_long')
    phase, = flags(result, 'stereo_phase')
    assert (phase['start'], phase['end']) == (6., 7.)
    assert result['waveform']['peaks'][325] > .1


def test_one_channel_clipping_keeps_original_time_and_peak(tmp_path):
    left = voice(3)
    right = left.copy()
    right[RATE:RATE + 20] = 1
    result = analyse(tmp_path, np.column_stack([left, right]))
    clipping, = flags(result, 'clipping')
    assert clipping['start'] == 1 and clipping['end'] == pytest.approx(1.02)
    assert clipping['evidence']['sample_peak'] >= .999
    assert result['signal']['near_full_scale_samples'] == 20


def test_reference_issues_are_not_timestamped_on_the_generated_player(tmp_path):
    reference = wav(tmp_path, np.concatenate([np.ones(RATE // 2), voice(.5)]), 'reference.wav')
    result = analyse(tmp_path, voice(2, .02), reference_path=reference)
    assert result['reference_flags'] and all(row['target'] == 'reference' for row in result['reference_flags'])
    assert all(row['target'] == 'generated' for row in result['flags'])
    assert any(row['issue_id'] == 'clipping' for row in result['reference_flags'])


def test_invalid_samples_and_short_audio_fail_clearly(tmp_path):
    short = wav(tmp_path, voice(.1))
    with pytest.raises(ValueError, match='0.3'):
        review.analyse_audio(tmp_path, short)
    invalid = tmp_path / 'invalid.wav'
    sf.write(invalid, np.full(RATE, float('nan')), RATE, subtype='FLOAT')
    with pytest.raises(ValueError, match='invalid audio samples'):
        review.analyse_audio(tmp_path, invalid)


def test_cancellation_never_reads_or_changes_the_recordings(tmp_path):
    cancelled = threading.Event()
    cancelled.set()
    with pytest.raises(review.AudioReviewCancelled):
        review.analyse_audio(tmp_path, tmp_path / 'not-opened.wav', cancelled=cancelled)


def test_fast_scan_does_not_import_a_native_model_runtime(tmp_path, monkeypatch):
    import builtins
    original = builtins.__import__

    def no_models(name, *args, **kwargs):
        if name.split('.')[0] in ('torch', 'onnxruntime', 'faster_whisper', 'sherpa_onnx'):
            pytest.fail('A fast signal scan attempted to import a native inference runtime.')
        return original(name, *args, **kwargs)

    monkeypatch.setattr(builtins, '__import__', no_models)
    assert analyse(tmp_path, voice(1))['tools'][0]['status'] == 'complete'


def test_missing_detailed_models_are_independent_unavailable_tools(tmp_path, monkeypatch):
    from mymio_heart import voice_import_analysis, voice_import_models
    monkeypatch.setattr(voice_import_models, 'model_ready', lambda *args, **kwargs: False)
    monkeypatch.setattr(voice_import_analysis, 'resample', lambda *args: pytest.fail('Unused model input was prepared.'))
    result = analyse(tmp_path, voice(1), options={'detailed': True})
    assert result['tools'][0]['status'] == 'complete'
    assert len([row for row in result['tools'] if row['status'] == 'unavailable']) == 4
    assert result['downloads'] == 0


class FakeAcousticModels:
    def __init__(self, *args, **kwargs):
        pass

    def speech(self, audio):
        return {'intervals': [[0, 1], [2, 3]], 'resolution_seconds': .032}

    def events(self, audio):
        return [{'start': 1., 'end': 2., 'music': .8, 'effects': 0, 'crowd': 0,
                 'voice_effects': 0, 'labels': [{'name': 'Music', 'score': .8}]}]

    def transcribe(self, audio, language):
        return {'text': 'Dziękuję bardzo.', 'words': [
            {'word': 'Dziękuję', 'start': .4, 'end': .8},
            {'word': 'bardzo.', 'start': .9, 'end': 1.3}],
            'detected_language': language, 'language_confidence': .9}

    def speakers(self, audio):
        return {'speakers': [{'id': 'persona-1'}], 'turns': [{'start': 0, 'end': 3, 'speaker_id': 'persona-1'}], 'overlaps': []}


def fake_models(monkeypatch):
    from mymio_heart import voice_import_analysis, voice_import_models
    monkeypatch.setattr(voice_import_models, 'model_ready', lambda *args, **kwargs: True)
    monkeypatch.setattr(voice_import_analysis, 'AcousticModels', FakeAcousticModels)


def test_agreeing_signal_and_speech_detector_produce_one_listening_cue(tmp_path, monkeypatch):
    fake_models(monkeypatch)
    result = analyse(tmp_path, np.concatenate([voice(1), np.zeros(RATE), voice(1)]), options={'detailed': True})
    gap, = flags(result, 'gap_long')
    assert gap['evidence']['speech_aware']
    assert gap['evidence']['low_level_interval'] == {'start': 1., 'end': 2., 'threshold_dbfs': -55.}
    assert len({row['id'] for row in result['flags']}) == len(result['flags'])


def test_detailed_review_reports_cpu_thread_budget_for_its_models(tmp_path, monkeypatch):
    fake_models(monkeypatch)
    result = analyse(tmp_path, voice(3), options={'detailed': True, 'cpu_threads': 1})
    completed = [tool for tool in result['tools'] if tool['id'] != 'signal' and tool['status'] == 'complete']
    assert completed
    assert all(tool['device'] == 'cpu' and tool['cpu_threads'] == 1 for tool in completed)


@pytest.mark.parametrize('with_reference', [False, True])
def test_worker_extends_signal_report_without_rescanning_or_changing_early_findings(tmp_path, monkeypatch, with_reference):
    fake_models(monkeypatch)
    generated = wav(tmp_path, np.concatenate([voice(1), np.zeros(RATE), voice(1)]))
    reference = wav(tmp_path, voice(1, .002), 'reference.wav') if with_reference else None
    quick = review.analyse_audio(tmp_path, generated, reference)
    wire = json.dumps(quick)
    inputs = {'reference_path': reference, 'expected_text': 'Dziękuję bardzo.', 'language': 'pl',
              'options': {'detailed': True}}
    expected = review.analyse_audio(tmp_path, generated, **inputs)
    monkeypatch.setattr(review, '_read_signal', lambda *args, **kwargs: pytest.fail('WAV measured twice'))
    progress = []
    received = json.loads(wire)
    final = review.analyse_audio(tmp_path, generated, quick_report=received,
                                 progress=lambda stage, _: progress.append(stage), **inputs)
    assert received == quick
    assert 'review_signal' not in progress and 'review_whisper-base' in progress
    for report in (expected, final):
        report.pop('seconds')
        for tool in report['tools']:
            tool.pop('seconds', None)
    assert final == expected
    assert flags(final, 'gap_long')[0]['evidence']['speech_aware']
    assert bool(final['reference_flags']) == with_reference
    assert all(row['target'] == 'reference' for row in final['reference_flags'])


def test_capped_signal_preview_keeps_exact_chronology_and_count_after_model_merges(tmp_path, monkeypatch):
    monkeypatch.setattr(review, 'MAX_FLAGS', 2)
    def pause(start, end, model=False):
        return review._flag('gap_long', start, end, 'Pause', {'threshold_dbfs': -55},
                            source='model' if model else 'signal')
    def click(start):
        return review._flag('clicks_pops', start, start + .02, 'Click', {})
    cues = [pause(1., 2.), click(1.1), click(1.15), pause(3., 4.), click(5.)]
    signal = {'duration': 6., 'sample_rate': RATE}
    monkeypatch.setattr(review, '_read_signal', lambda *a, **kw: (signal, cues, {'duration': 6., 'peaks': [0]}, []))
    quick = review.analyse_audio(tmp_path, 'generated.wav')
    assert quick['flags'] == cues[:2] and quick['flag_count'] == 5
    monkeypatch.setattr(review, '_read_signal', lambda *a, **kw: pytest.fail('Truncated report was rescanned'))
    monkeypatch.setattr(review, '_detailed', lambda *a, **kw: ({}, [pause(1.2, 2., True), pause(3.1, 4., True)], [], []))
    final = review.analyse_audio(tmp_path, 'generated.wav', options={'detailed': True}, quick_report=quick)
    assert final['flags'] == [cues[1], cues[2]]
    assert final['flag_count'] == 5 and final['flags_truncated']
    assert 'signal_merge_reserve' not in final


def test_regional_locale_supplies_supported_language_to_recognition(tmp_path, monkeypatch):
    fake_models(monkeypatch)
    result = analyse(tmp_path, voice(3), language='pl-PL', options={'detailed': True})
    assert result['detailed']['recognition']['detected_language'] == 'pl'
    assert not flags(result, 'wrong_language')


def test_detailed_reuses_import_adapters_and_offsets_all_model_timestamps(tmp_path, monkeypatch):
    fake_models(monkeypatch)
    result = analyse(tmp_path, voice(25), expected_text='Whole script, not just this range.', language='pl',
                     options={'detailed': True, 'analysis_start': 10, 'analysis_end': 20})
    music, = flags(result, 'background_music')
    assert 10 <= music['start'] <= music['end'] <= 20
    assert music['source'] == 'model' and music['evidence']['calibrated_probability'] is False
    assert result['detailed']['recognition']['words'][0]['start'] == 10.4
    assert result['detailed']['transcript_comparison']['status'] == 'skipped'
    assert not flags(result, 'missing_words')
    assert flags(result, 'gap_long')[-1]['start'] >= 10


def test_full_file_text_comparison_protects_native_nonverbal_tags(tmp_path, monkeypatch):
    fake_models(monkeypatch)
    result = analyse(tmp_path, voice(3), expected_text='Dziękuję [laughter] bardzo.', language='pl',
                     options={'detailed': True})
    assert result['detailed']['transcript_comparison']['exact_normalized_match']
    assert not any(row['issue_id'] in ('missing_words', 'added_words', 'mispronunciation') for row in result['flags'])


def test_model_failure_keeps_signal_results_and_other_available_tools(tmp_path, monkeypatch):
    fake_models(monkeypatch)
    monkeypatch.setattr(FakeAcousticModels, 'speakers', lambda *args: (_ for _ in ()).throw(RuntimeError('native failure')))
    result = analyse(tmp_path, voice(3), options={'detailed': True})
    assert result['tools'][0]['status'] == 'complete'
    assert next(row for row in result['tools'] if row['id'] == 'sherpa-diarization')['status'] == 'failed'
    assert next(row for row in result['tools'] if row['id'] == 'yamnet')['status'] == 'complete'


def test_excerpt_comparison_must_be_explicit_and_all_flags_stay_in_selected_range(tmp_path, monkeypatch):
    fake_models(monkeypatch)
    result = analyse(tmp_path, voice(25), expected_text='Dziękuję za pomoc bardzo.', language='pl',
        options={'detailed': True, 'analysis_start': 10, 'analysis_end': 20, 'text_scope': 'excerpt'})
    missing, = flags(result, 'missing_words')
    assert 10 <= missing['start'] <= missing['end'] <= 20
    assert missing['evidence']['expected_words'] == ['za', 'pomoc']


def test_detailed_range_cannot_silently_grow_beyond_90_seconds(tmp_path, monkeypatch):
    fake_models(monkeypatch)
    with pytest.raises(ValueError, match='90 seconds'):
        analyse(tmp_path, voice(100), options={'detailed': True, 'analysis_start': 0, 'analysis_end': 100})


def test_repeated_neighboring_asr_words_get_the_specific_review_card():
    receipt = {'text': 'Hello hello world.', 'words': [
        {'word': 'Hello', 'start': 0, 'end': .2},
        {'word': 'hello', 'start': .3, 'end': .5},
        {'word': 'world.', 'start': .6, 'end': .8}]}
    result, _ = review._recognition_flags(receipt, 'Hello world.', 0, 1, None)
    assert [row['issue_id'] for row in result] == ['repeated_words']
    assert result[0]['confidence'] == 'possible'


def test_fish_recognition_treats_only_supported_reactions_as_nonspoken():
    receipt = {'text': 'Cześć, gramy!', 'words': [
        {'word': 'Cześć,', 'start': 0, 'end': .2}, {'word': 'gramy!', 'start': .6, 'end': .8}]}
    source = 'Cześć,[laughs]gramy! [sigh]'
    flags, comparison = review._recognition_flags(receipt, source, 0, 1, 'pl', fish=True)
    assert not flags and comparison['exact_normalized_match']
    flags, _ = review._recognition_flags(receipt, source, 0, 1, 'pl')
    assert [row['issue_id'] for row in flags] == ['missing_words']
    flags, _ = review._recognition_flags(receipt, 'Cześć, [literal] gramy!', 0, 1, 'pl', fish=True)
    assert [row['issue_id'] for row in flags] == ['missing_words']


def test_asr_text_without_word_alignment_does_not_invent_missing_words():
    result, comparison = review._recognition_flags({'text': 'Hello world.', 'words': []},
                                                  'Hello world.', 0, 1, None)
    assert not result and comparison['status'] == 'partial'
    assert comparison['exact_normalized_match']


def test_empty_asr_is_inconclusive_instead_of_a_whole_clip_omission():
    flags, comparison = review._recognition_flags({'text': '', 'words': []}, 'Jutro gramy.', 0, 2, 'pl')
    assert not flags
    assert comparison['status'] == 'skipped' and 'returned no words' in comparison['message']
    assert 'word_error_rate' not in comparison


def test_speaker_check_reuses_vad_intervals_instead_of_rerunning_it(tmp_path, monkeypatch):
    fake_models(monkeypatch)

    def speakers(self, audio):
        assert self._speech_intervals == [[0, 1], [2, 3]]
        return {'speakers': [], 'turns': [], 'overlaps': []}

    monkeypatch.setattr(FakeAcousticModels, 'speakers', speakers)
    result = analyse(tmp_path, voice(3), options={'detailed': True})
    assert next(row for row in result['tools'] if row['id'] == 'sherpa-diarization')['status'] == 'complete'

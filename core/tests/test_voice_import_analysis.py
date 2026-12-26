"""Timeline/preservation policies. Fake adapters do not claim acoustic accuracy."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
from threading import Barrier
from types import SimpleNamespace

import numpy as np
import pytest
import soundfile as sf

from mymio_heart.voice_import_analysis import (
    _cache, analyse, build_passages, mono_audio, quality, sentence_groups, subtract,
    text_from_words, threshold_intervals, union,
)
from mymio_heart.voice_import_models import BASELINE_MODELS, MODELS, catalog, model_ready, required_models


def test_yamnet_uses_full_native_window_at_batch_seams_and_semantic_classes(tmp_path, monkeypatch):
    from mymio_heart import voice_import_analysis as api
    labels = ['Speech', 'Music', 'Musical instrument', 'Sitar', 'Scratching (performance technique)',
              'Beatboxing', 'A capella', 'Scary music', 'Pink noise', 'Speech synthesizer', 'Bellow']
    model_map = tmp_path / 'classes.csv'
    model_map.write_text('display_name\n' + '\n'.join(labels), encoding='utf-8')
    monkeypatch.setattr(api, 'asset_paths', lambda *args: {'yamnet_class_map.csv': model_map, 'yamnet.onnx': tmp_path / 'model'})
    calls = []

    def scores(names, values):
        pcm = values['waveform']
        calls.append(len(pcm))
        assert names == ['scores'] and pcm.dtype == np.float32 and np.max(pcm) <= 1
        count = 1 + int(np.ceil(max(0, len(pcm)-api.YAMNET_FRAME)/api.YAMNET_HOP))
        row = np.zeros(len(labels))
        row[labels.index('Speech')] = .95
        row[labels.index('Sitar')] = .61
        row[labels.index('Beatboxing')] = .88
        row[labels.index('Pink noise')] = .6
        row[labels.index('Bellow')] = .92
        return [np.tile(row, (count, 1))]

    model = api.AcousticModels(tmp_path, api.DEFAULT_OPTIONS)
    monkeypatch.setattr(model, 'session', lambda *args: SimpleNamespace(
        get_inputs=lambda: [SimpleNamespace(name='waveform')], get_outputs=lambda: [SimpleNamespace(name='scores')], run=scores))
    length = 21 * api.YAMNET_HOP + 400
    rows = model.events(np.full(length, 1.2, dtype=np.float32))
    assert calls == [19 * api.YAMNET_HOP + api.YAMNET_FRAME, api.YAMNET_HOP + 400]
    assert len(rows) == 21 and rows[-1]['end'] == length / api.RATE
    assert rows[19]['end'] - rows[19]['start'] == pytest.approx(.975)
    assert rows[20]['start'] - rows[19]['start'] == pytest.approx(.48)
    assert rows[0]['music'] == rows[0]['instruments'] == .61
    assert rows[0]['speech'] == .95 and rows[0]['vocal_performance'] == .88 and rows[0]['effects'] == .6
    assert rows[0]['delivery_projected'] == .92


def test_cleanup_alignment_keeps_constant_delay_but_declines_a_jump_or_periodic_hum():
    from mymio_heart.voice_import_analysis import _cleanup_alignment
    rate = 2000
    clean = np.random.default_rng(42).normal(0, .1, rate*6)
    aligned = np.pad(clean, (24, 0))[:len(clean)]
    lag, confidence, verified = _cleanup_alignment(clean, aligned, rate)
    assert lag == 24 and verified and confidence > .9
    changing = aligned.copy()
    changing[rate*3:] = np.pad(clean[rate*3:], (80, 0))[:rate*3]
    assert not _cleanup_alignment(clean, changing, rate)[2]
    hum = np.sin(np.arange(rate*6) * 2*np.pi*50/rate)
    assert not _cleanup_alignment(hum, hum, rate)[2]


def test_analysis_cache_storage_failure_keeps_measured_evidence(tmp_path):
    occupied = tmp_path / 'cache'
    occupied.write_text('Storage is unavailable at this location.', 'utf-8')
    result = {'intervals': [[1.2, 3.4]]}
    assert _cache(occupied, 'speech', {'version': 1}, lambda: result) == result
    assert occupied.read_text('utf-8') == 'Storage is unavailable at this location.'


def test_analysis_cache_writers_publish_independent_complete_files(tmp_path, monkeypatch):
    ready = Barrier(2)
    paths = set()
    replace = Path.replace

    def together(temporary, filename):
        if temporary not in paths:
            paths.add(temporary)
            ready.wait(timeout=3)
        return replace(temporary, filename)

    monkeypatch.setattr(Path, 'replace', together)
    with ThreadPoolExecutor(max_workers=2) as workers:
        futures = [workers.submit(_cache, tmp_path, 'speech', {'version': 1}, lambda: {'intervals': [[1, 2]]})
                   for _ in range(2)]
        assert [item.result(timeout=5) for item in futures] == [{'intervals': [[1, 2]]}] * 2
    assert len(paths) == 2
    assert _cache(tmp_path, 'speech', {'version': 1}, lambda: pytest.fail('Missing cache')) == {'intervals': [[1, 2]]}
    assert not list(tmp_path.glob('*.tmp'))


def test_optional_small_independently_checks_only_a_bounded_set_of_finalists(tmp_path, monkeypatch):
    from mymio_heart import voice_import_analysis as api

    def row(index, speaker):
        return {'id': str(index), 'start': 0., 'end': 4., 'language_id': 'pl', 'speaker_id': speaker,
                'text': 'Dziękuję za wsparcie.', 'status': 'suggested_clean', 'rank': 9 - index,
                'analysis_evidence': {'flags': [], 'checks': {'transcript_agreement': True}, 'requires_review': False}}

    candidates = [row(index, person) for index, person in enumerate('aabcd')]
    monkeypatch.setattr('mymio_heart.vulkan_backend.available_host_bytes', lambda: 3 * 1024**3)
    ready = set()
    monkeypatch.setattr(api, 'model_ready', lambda root, identifier, **kw: identifier in ready)
    calls = []

    class Verifier:
        def __init__(self, root, options, *args):
            assert options['asr_model'] == 'small'

        def check(self):
            pass

        def transcribe(self, audio, language):
            calls.append((len(audio), language))
            return {'text': 'To jest próbka.', 'detected_language': 'pl', 'language_confidence': .9}

    monkeypatch.setattr(api, 'AcousticModels', Verifier)
    audio = np.zeros(4 * api.RATE)
    def run(options):
        return api._verify_finalist_transcripts(tmp_path, tmp_path/'cache', {'source': 'self'}, audio,
            candidates, object(), options, lambda *args: None, lambda: False)

    assert run({'quality_mode': 'fast', 'asr_model': 'base'})['status'] == 'not_requested'
    assert run({'quality_mode': 'balanced', 'asr_model': 'base'})['status'] == 'optional_model_unavailable'
    assert not calls
    ready.add('whisper-small')
    result = run({'quality_mode': 'balanced', 'asr_model': 'base'})
    assert result['checked'] == 3
    assert [row['status'] for row in candidates] == ['needs_review', 'suggested_clean', 'needs_review', 'needs_review', 'suggested_clean']
    assert calls == [(4 * api.RATE, 'pl')]  # The same source frames reuse one decode.
    assert candidates[0]['analysis_evidence']['independent_recognition']['status'] == 'disagrees'
    assert candidates[0]['text'] == 'Dziękuję za wsparcie.'


class FakeModels:
    def __init__(self, *, speech=None, events=None, turns=None, overlaps=None, language='pl', text=None, pauses=False):
        self.speech_result, self.events_result, self.turns_result = speech, events or [], turns
        self.overlaps_result, self.language, self.text = overlaps or [], language, text
        self.calls = []
        self.pauses = pauses

    def speech(self, audio):
        self.calls.append('speech')
        return {'intervals': self.speech_result if self.speech_result is not None else [[.05, len(audio) / 16000 - .05]]}

    def events(self, audio):
        self.calls.append('events')
        return deepcopy(self.events_result)

    def speakers(self, audio):
        self.calls.append('speakers')
        turns = self.turns_result or [{'start': .05, 'end': len(audio) / 16000 - .05, 'speaker_id': 'persona-1', 'confidence': .9}]
        return {'turns': deepcopy(turns), 'speakers': [{'id': value, 'name': value} for value in dict.fromkeys(row['speaker_id'] for row in turns)],
                'overlaps': deepcopy(self.overlaps_result), 'overlap_available': True}

    def transcribe(self, audio, language=None):
        self.calls.append(('transcribe', len(audio)))
        duration = len(audio) / 16000
        values = (self.text or ' Cześć wszystkim to jest polska próbka głosu bez dodatkowych efektów').split()
        if self.text == 'tak':
            values = ['tak']
        size = min(len(values), max(1, int(duration / .6)))
        step = max(.05, (duration - .2) / max(1, size))
        words = [{'word': (' ' if index else '') + word, 'start': .08 + index * step,
                  'end': min(duration, .08 + (index + 1) * step - (.30 if self.pauses else .02)), 'probability': .95}
                 for index, word in enumerate(values[:size])]
        detected = self.language if isinstance(self.language, str) else self.language(audio)
        return {'text': text_from_words(words), 'words': words, 'detected_language': detected,
                'language_confidence': .95, 'language_probabilities': [{'language': detected, 'probability': .95}]}


class ConsistentExcerptModels(FakeModels):
    def transcribe(self, audio, language=None):
        receipt = super().transcribe(audio, language)
        duration = len(audio) / 16000
        phrase = 'Cześć wszystkim to jest moja próbka.'.split()
        words = []
        for start in range(0, round(duration), 7):
            for index, word in enumerate(phrase):
                left = start + .08 + index
                right = left + .8
                if right <= duration:
                    words.append({'word': ' ' + word, 'start': left, 'end': right, 'probability': .95})
        return {**receipt, 'text': text_from_words(words), 'words': words}


def source(tmp_path, seconds=20, *, amplitude=.1, stereo=False):
    rate = 16000
    samples = amplitude * np.sin(2 * np.pi * 180 * np.arange(round(rate * seconds)) / rate)
    if stereo:
        samples = np.column_stack((samples, -samples))
    filename = tmp_path / 'source.wav'
    sf.write(filename, samples, rate, subtype='PCM_16')
    return filename


def run(tmp_path, models=None, seconds=20, options=None, **kwargs):
    filename = source(tmp_path, seconds=seconds)
    before = filename.read_bytes()
    result = analyse(tmp_path / 'store', filename, tmp_path / 'work', options, adapters=models or FakeModels(), **kwargs)
    assert filename.read_bytes() == before
    return result


@pytest.mark.parametrize('status,expected', [('single_speaker', 1), ('multiple_speakers', 0), ('uncertain', 0)])
def test_long_vocal_reference_is_an_opt_in_continuous_verified_passage(tmp_path, status, expected):
    class VocalModels(FakeModels):
        def reference_speakers(self, audio, speech):
            return {'status': status if len(audio) / 16000 > 10 else 'single_speaker', 'version': 1}

    turns = [{'speaker_id': 'persona-1', 'confidence': .9, 'start': .05, 'end': 25.},
             {'speaker_id': 'persona-2', 'confidence': .9, 'start': 26., 'end': 34.9}]
    phrase = ' Cześć wszystkim, nagrywam próbkę. Kiedy mówię wolniej, materiał jest czytelny. To kolejna naturalna wypowiedź. Dziękuję za uwagę.'
    longer = run(tmp_path, VocalModels(turns=turns, text=phrase), seconds=35, options={'reference_seconds': 20})
    takes = [row for row in longer['candidates'] if row.get('vocal_reference')]
    assert len(takes) == expected
    for row in takes:
        assert row['speaker_id'] == 'persona-1' and row['end'] <= 25.
        assert 12 <= row['end'] - row['start'] <= 25
        assert row['status'] == 'needs_review' and not row['recommended'] and not row['selected']
        assert row['analysis_evidence']['checks']['duration_in_reference_range']
    assert any(3 <= row['end']-row['start'] <= 10 for row in longer['candidates'] if not row.get('vocal_reference'))
    default = run(tmp_path, VocalModels(turns=turns, text=phrase), seconds=35)
    assert all(not row.get('vocal_reference') and row['end']-row['start'] <= 10.05 for row in default['candidates'])


def test_interval_subtraction_never_stitches_contaminated_passages():
    assert subtract(0, 20, [(5, 7), (6, 8), (12, 13)]) == [[0, 5.], [8., 12.], [13., 20]]
    assert union([(4, 5), (1, 3), (2, 4)]) == [[1., 5.]]
    assert subtract(0, 20, [(-1, 30)]) == []


def test_measured_vad_boundaries_and_short_gaps():
    values = [0, .9, .9, 0, .9, .9, 0, 0, 0]
    assert threshold_intervals(values, .1, .5, .9, min_on=.1, min_off=.11) == [[.1, .6000000000000001]]


def test_new_named_event_scores_refresh_only_the_old_event_stage(tmp_path):
    from mymio_heart.voice_import_analysis import _cache
    filename = source(tmp_path, seconds=8)
    digest = sha256(filename.read_bytes()).hexdigest()
    root = tmp_path/'store'
    cache = root/'voice-import'/'cache'/digest
    for stage, model, old in [('speech', 'silero-vad', {'intervals': [[.05, 7.95]]}),
                               ('events', 'yamnet', [{'obsolete': True}])]:
        sig = {'source': digest, 'version': 6, 'model': model, 'assets': [item['sha256'] for item in MODELS[model]['assets']]}
        if stage == 'speech':
            sig['boundary_policy'] = 2
        _cache(cache, stage, sig, lambda: old)
    first = FakeModels()
    analyse(root, filename, tmp_path/'work', adapters=first)
    assert 'speech' not in first.calls and first.calls.count('events') == 1
    warm = FakeModels()
    analyse(root, filename, tmp_path/'work', adapters=warm)
    assert not warm.calls


def test_reference_groups_respect_word_endings_and_long_word_is_not_cut():
    words = [{'word': f' word{i}' + ('.' if i == 7 else ''), 'start': i, 'end': i + .6} for i in range(22)]
    groups = sentence_groups(words, 8, 10)
    assert sum(map(len, groups)) == len(words)
    assert all(group[-1]['end'] - group[0]['start'] <= 10 for group in groups)
    assert sentence_groups([{'word': 'abnormal', 'start': 0, 'end': 20}], 8, 10) == []


def test_clean_master_is_whole_with_short_measured_children_and_original_preserved(tmp_path):
    result = run(tmp_path, ConsistentExcerptModels(), seconds=45, source_offset=152.125)
    assert result['whole_source_clean'] is True
    assert result['clean_regions'] == [{'start': 0., 'end': 45.}]
    assert len(result['passages']) == 1
    assert result['passages'][0]['end'] > 40
    assert result['candidates'] and result['sentences']
    for item in result['candidates']:
        assert item['parent_start'] <= item['start'] < item['end'] <= item['parent_end']
        assert item['end'] - item['start'] <= 10.000001
        assert item['source_start'] == item['start'] + 152.125
        assert item['source_end'] == item['end'] + 152.125
        assert item['words'] and 'Cześć' in item['text']
    assert any(item['recommended'] for item in result['candidates'])


def test_subminimum_tail_word_is_preserved_as_fragment_without_failing_valid_candidates(tmp_path):
    class TinyTailModels(FakeModels):
        def transcribe(self, audio, language=None):
            receipt = super().transcribe(audio, language)
            self.transcript_count = getattr(self, 'transcript_count', 0) + 1
            if self.transcript_count == 1:
                starts = [*(.1 + np.arange(8)), *(9.1 + np.arange(8))]
                receipt['words'] = [{'word': f' word{index}', 'start': float(start), 'end': float(start + .6), 'probability': .95}
                                    for index, start in enumerate(starts)]
                receipt['words'].append({'word': ' One.', 'start': 21., 'end': 21.18, 'probability': .95})
                receipt['text'] = text_from_words(receipt['words'])
            return receipt

    models = TinyTailModels()
    result = run(tmp_path, models, seconds=23, source_offset=120.)
    assert result['whole_source_clean'] and len(result['passages']) == 1
    assert len(result['candidates']) == 2
    assert all(.3 <= row['end'] - row['start'] <= 10 for row in result['candidates'])
    fragment, = result['unreferenced_fragments']
    assert fragment['text'] == 'One.' and fragment['reason_code'] == 'reference_too_short'
    assert 0 < fragment['duration'] < .3
    assert fragment['parent_start'] <= fragment['start'] < fragment['end'] <= fragment['parent_end']
    assert fragment['source_start'] == fragment['start'] + 120.
    assert fragment['source_end'] == fragment['end'] + 120.
    assert fragment['words'][0]['start'] == 21. + result['passages'][0]['start']
    assert fragment['language_id'] is None and not fragment['exact_transcript_verified']
    assert models.transcript_count == 3  # parent + two candidates, no ASR on tiny fragment
    assert result['extraction_summary']['parent_words_without_reference'] == 1
    assert result['extraction_summary']['parent_words_preserved_as_fragments'] == 1
    assert result['extraction_summary']['parent_words_without_reference_or_fragment'] == 0


def test_dominant_speech_does_not_hide_music_and_no_child_crosses_contamination(tmp_path):
    event = {'start': 7., 'end': 10., 'speech': .99, 'music': .6, 'effects': .01, 'crowd': 0., 'voice_effects': 0., 'labels': []}
    result = run(tmp_path, FakeModels(events=[event]), options={'contamination_margin': .2})
    assert not result['whole_source_clean']
    assert result['events'][0]['kind'] == 'music'
    assert len(result['passages']) == 2
    assert all(item['end'] <= 6.8 or item['start'] >= 10.2 for item in result['candidates'])


def test_uncertain_event_in_one_child_does_not_demote_unaffected_later_references(tmp_path):
    event = {'start': 0., 'end': .5, 'speech': .99, 'music': 0., 'effects': .2, 'crowd': 0., 'voice_effects': 0.}
    result = run(tmp_path, ConsistentExcerptModels(events=[event]), seconds=30)
    assert len(result['passages']) == 1 and result['passages'][0]['status'] == 'needs_review'
    touching = [row for row in result['candidates'] if row['start'] < .7]
    following = [row for row in result['candidates'] if row['start'] > .7]
    assert touching and following
    assert all(row['status'] == 'needs_review' for row in touching)
    assert any(row['status'] == 'suggested_clean' for row in following)
    assert any(row['recommended'] for row in following)


def test_overlapping_people_remain_mixed_even_if_exclusive_turn_says_one_speaker(tmp_path):
    result = run(tmp_path, FakeModels(overlaps=[{'start': 4., 'end': 7., 'source': 'powerset'}]))
    assert result['overlaps']
    assert all(item['end'] <= 4 or item['start'] >= 7 for item in result['candidates'])
    assert all(item['speaker_id'] == 'persona-1' for item in result['candidates'])
    scene = next(row for row in result['delivery_scenes'] if row['kind'] == 'overlap')
    assert (scene['start'], scene['end'], scene['reference_allowed']) == (4., 7., False)


def test_speakers_are_stable_across_passages_and_language_is_per_sample(tmp_path):
    turns = [{'start': .05, 'end': 6., 'speaker_id': 'persona-1'}, {'start': 6., 'end': 12., 'speaker_id': 'persona-2'},
             {'start': 12., 'end': 19.95, 'speaker_id': 'persona-1'}]
    models = FakeModels(turns=turns)
    result = run(tmp_path, models)
    assert [row['speaker_id'] for row in result['passages']] == ['persona-1', 'persona-2', 'persona-1']
    assert len([call for call in models.calls if isinstance(call, tuple)]) > len(turns)
    assert all(row['language_id'] == 'pl' for row in result['candidates'])
    assert result['whole_source_clean']  # dialogue remains an intact source master


def test_same_person_language_change_uses_each_final_samples_receipt(tmp_path):
    # One continuous same-person passage initially identifies as Polish. Its
    # independently transcribed references subsequently identify as PL and EN.
    detected_languages = []
    sequence = iter(['pl', 'pl', 'en'])

    def detect_language(audio):
        language = next(sequence)
        detected_languages.append((len(audio) / 16000, language))
        return language

    models = FakeModels(language=detect_language, pauses=True,
                        text='one two three four five six seven eight nine ten')
    result = run(tmp_path, models, seconds=20, options={'reference_seconds': 10.})
    assert len(result['passages']) == 1
    assert result['passages'][0]['end'] - result['passages'][0]['start'] > 18
    assert detected_languages[0][1] == 'pl'
    assert detected_languages[0][0] > 18
    assert [language for _, language in detected_languages[1:]] == ['pl', 'en']
    candidates = result['candidates']
    assert len(candidates) == 2
    assert {item['speaker_id'] for item in candidates} == {'persona-1'}
    assert [item['language_id'] for item in candidates] == ['pl', 'en']
    assert [item['detected_language'] for item in candidates] == ['pl', 'en']
    assert {item['language_probabilities'][0]['language'] for item in candidates} == {'pl', 'en'}
    # Recommendations are grouped by both identity and language, so neither
    # language suppresses the other sample from the same persona.
    assert {item['language_id'] for item in candidates if item['recommended']} == {'pl', 'en'}


def test_high_confidence_mixed_language_receipt_requires_review(tmp_path):
    class MixedLanguageModels(FakeModels):
        def transcribe(self, audio, language=None):
            receipt = super().transcribe(audio, language)
            self.transcript_count = getattr(self, 'transcript_count', 0) + 1
            if self.transcript_count > 1:  # parent is PL; final sample is mixed
                receipt.update(language_mixed=True, language_confidence=.99,
                               language_spans=[{'start': 0., 'end': 2., 'language_id': 'pl', 'confidence': .99},
                                               {'start': 2., 'end': len(audio) / 16000,
                                                'language_id': 'en', 'confidence': .99}])
            return receipt

    result = run(tmp_path, MixedLanguageModels(), seconds=8)
    assert result['candidates']
    for item in result['candidates']:
        assert item['language_confidence'] == .99
        assert item['language_mixed']
        assert item['language_id'] is None
        assert item['status'] == 'needs_review'
        assert not item['recommended']
        assert {span['language_id'] for span in item['language_spans']} == {'pl', 'en'}
        assert any('Different languages' in reason for reason in item['reasons'])


def test_low_confidence_conflicting_language_gets_one_reviewable_hypothesis_retry(tmp_path):
    class ConflictingLanguageModels(FakeModels):
        def __init__(self):
            super().__init__(text='Cześć wszystkim to jest polska próbka głosu bez dodatkowych efektów')
            self.transcription_languages = []

        def transcribe(self, audio, language=None):
            self.transcription_languages.append(language)
            receipt = super().transcribe(audio, language)
            if len(self.transcription_languages) == 1:
                return {**receipt, 'detected_language': 'pl', 'language_confidence': .99}
            if language is None:
                receipt.update(text='Доброе утро всем',
                               words=[{'word': word, 'start': index, 'end': index + .7, 'probability': .9}
                                      for index, word in enumerate(['Доброе', ' утро', ' всем'])])
            return {**receipt, 'detected_language': 'ru', 'language_confidence': .66,
                    'language_probabilities': [{'language': 'ru', 'probability': .66}, {'language': 'pl', 'probability': .25}]}

    models = ConflictingLanguageModels()
    result = run(tmp_path, models, seconds=8)
    assert models.transcription_languages == [None, None, 'pl']
    row = result['candidates'][0]
    assert row['text'].startswith('Cześć wszystkim')
    assert row['transcript_source'] == 'surrounding-language hypothesis'
    assert row['original_recognition']['text'] == 'Доброе утро всем'
    assert row['recognition_hypothesis']['transcription_language'] == 'pl'
    assert row['detected_language'] == 'ru' and row['language_confidence'] == .66
    assert row['language_context_conflict'] and row['language_id'] is None
    assert row['status'] == 'needs_review' and not row['recommended']


def test_confident_language_switch_does_not_retry_or_force_surrounding_language(tmp_path):
    class ConfidentSwitch(FakeModels):
        def __init__(self):
            super().__init__()
            self.transcription_languages = []

        def transcribe(self, audio, language=None):
            self.transcription_languages.append(language)
            receipt = super().transcribe(audio, language)
            return {**receipt, 'detected_language': 'pl' if len(self.transcription_languages) == 1 else 'en',
                    'language_confidence': .99}

    models = ConfidentSwitch()
    result = run(tmp_path, models, seconds=8)
    assert models.transcription_languages == [None, None]
    assert result['candidates'][0]['language_id'] == 'en'
    assert not result['candidates'][0]['language_context_conflict']
    assert 'recognition_hypothesis' not in result['candidates'][0]


def test_short_ambiguous_word_is_unknown_even_when_lid_probability_is_high(tmp_path):
    result = run(tmp_path, FakeModels(text='tak'), seconds=4)
    assert result['candidates'][0]['language_id'] is None
    assert result['candidates'][0]['status'] == 'needs_review'
    assert not result['candidates'][0]['recommended']


@pytest.mark.parametrize('language', ['pl', 'pl-PL', 'pol'])
def test_manual_language_is_kept_but_reference_text_is_not_rewritten(tmp_path, language):
    result = run(tmp_path, FakeModels(text='Prosze przesłać wiadomość'), seconds=6, options={'language': language})
    assert result['candidates'][0]['language_id'] == 'pl'
    assert result['candidates'][0]['text'] == 'Prosze przesłać wiadomość'


def test_identical_audio_uses_one_recognition_and_wrong_requested_language_needs_review(tmp_path):
    class WholeTake(FakeModels):
        def transcribe(self, audio, language=None):
            receipt = super().transcribe(audio, language)
            receipt['words'][0]['start'] = 0.
            receipt['words'][-1]['end'] = len(audio)/16000
            return receipt
    models = WholeTake(text='Witam wszystkich na moim kanale.')
    result = run(tmp_path, models, seconds=5, options={'language':'en'})
    row, = result['candidates']
    assert [call for call in models.calls if isinstance(call, tuple)] == [('transcribe', 78400)]
    assert row['requested_language_conflict'] and row['language_id'] is None
    assert row['detected_language'] == 'pl' and row['status'] == 'needs_review'
    assert row['analysis_evidence']['recognition_comparison'] == 'same_audio'
    assert not row['recommended']


def test_clear_alternative_to_selected_language_requires_confirmation_below_strong_threshold(tmp_path):
    class ConflictingLanguage(FakeModels):
        def transcribe(self, audio, language=None):
            return {**super().transcribe(audio, language), 'language_confidence': .83,
                    'language_probabilities': [{'language': 'pl', 'probability': .83},
                                               {'language': 'en', 'probability': .1}]}

    result = run(tmp_path, ConflictingLanguage(), seconds=8, options={'language': 'en'})
    assert result['candidates']
    for row in result['candidates']:
        assert row['requested_language_conflict'] and row['language_id'] is None
        assert row['status'] == 'needs_review' and not row['recommended']


def test_duration_only_cuts_hold_both_sides_even_if_child_recognition_adds_a_period(tmp_path):
    result = run(tmp_path, FakeModels(text='one two three four five six seven eight nine ten.'), seconds=20,
                 options={'reference_seconds': 10.})
    first, last = result['candidates']
    assert first['phrase_boundaries']['end'] == last['phrase_boundaries']['start'] == 'duration_cut'
    assert all(not r['analysis_evidence']['checks']['phrase_boundary'] for r in [first,last])
    assert not any(r['recommended'] for r in [first,last])


def test_repeated_recording_must_match_audio_and_disagree_on_words():
    from mymio_heart.voice_import_quality import check_repeated_recordings
    rng, rate = np.random.default_rng(42), 16000
    envelope = np.repeat(rng.uniform(.05, 1., 250), 320)
    voice = (envelope * rng.normal(0, .1, len(envelope))).astype('float32')
    unrelated = (envelope * rng.normal(0, .1, len(envelope))).astype('float32')
    audio = np.concatenate((voice, unrelated, voice*.8, voice))
    def row(i, start, end, text):
        return {'id': str(i), 'speaker_id':'persona-1', 'detected_language':'pl',
                'start':start, 'end':end, 'text':text, 'reasons':[], 'status':'suggested_clean',
                'analysis_evidence':{'checks':{}, 'flags':[]}}
    first = row(1, .12, 5, 'Witam ponownie nikt nic nie mówił.')
    other = row(2, 5.1, 9.9, 'Chodź tu do mnie teraz.')
    repeated = row(3, 10.05, 14.91, 'Witam radośnie ktoś ciągle mi mówił.')
    equal = row(4, 15, 19.9, first['text'])
    check_repeated_recordings([first, other, repeated, equal], audio, rate)
    assert first['conflicting_repeat_ids'] == ['3'] and repeated['conflicting_repeat_ids'] == ['1', '4']
    assert other['status'] == 'suggested_clean' and not other.get('conflicting_repeat_ids')
    assert all(r['analysis_evidence']['requires_review'] for r in (first, repeated, equal))


def test_voice_effects_are_reviewable_not_removed_when_user_allows_them(tmp_path):
    event = {'start': 0., 'end': 20., 'speech': .99, 'music': .01, 'effects': .01, 'crowd': 0., 'voice_effects': .8, 'labels': []}
    result = run(tmp_path, ConsistentExcerptModels(events=[event]), options={'allow_voice_effects': True})
    assert result['passages'] and result['candidates']
    assert all(row['status'] == 'needs_review' for row in result['candidates'])
    assert all(row['voice_effects'] for row in result['candidates'])
    assert any(row['analysis_evidence']['only_voice_effects_review'] for row in result['candidates'])
    assert result['extraction_summary']['technically_ready_count'] > 0
    assert not result['overlaps']
    rejected = analyse(tmp_path / 'other', tmp_path / 'source.wav', tmp_path / 'other-work',
                       {'allow_voice_effects': False}, adapters=FakeModels(events=[event]))
    assert rejected['candidates'] == []


def test_uncertain_background_music_cannot_use_allowed_voice_effects_exception(tmp_path):
    event = {'start': 0., 'end': 20., 'speech': .99, 'music': .2, 'effects': .01, 'crowd': 0., 'voice_effects': .8}
    result = run(tmp_path, FakeModels(events=[event]), options={'allow_voice_effects': True})
    assert result['candidates']
    assert all(row['voice_effects'] for row in result['candidates'])
    assert not any(row['analysis_evidence']['only_voice_effects_review'] for row in result['candidates'])
    assert result['extraction_summary']['technically_ready_count'] == 0


def test_lone_loud_voice_is_not_classified_as_a_crowd(tmp_path):
    filename = source(tmp_path, amplitude=1.2)
    result = analyse(tmp_path / 'store', filename, tmp_path / 'work', adapters=FakeModels())
    assert result['quality']['clipped_fraction'] > .01
    assert result['candidates'] and not result['overlaps']
    assert all(row['status'] != 'mixed' for row in result['candidates'])


def test_antiphase_stereo_uses_a_channel_without_modifying_the_master(tmp_path):
    filename = source(tmp_path, stereo=True)
    before = filename.read_bytes()
    result = analyse(tmp_path / 'store', filename, tmp_path / 'work', adapters=FakeModels())
    assert result['channel_analysis']['method'] == 'single-channel'
    assert result['candidates']
    assert filename.read_bytes() == before


def test_silence_has_no_speakers_transcription_or_fake_candidates(tmp_path):
    models = FakeModels(speech=[])
    result = run(tmp_path, models, seconds=5)
    assert not result['candidates'] and not result['whole_source_clean']
    assert 'speakers' not in models.calls
    assert not any(isinstance(call, tuple) for call in models.calls)


def test_repeat_analysis_reuses_unchanged_acoustic_and_transcription_results(tmp_path):
    models = FakeModels()
    filename = source(tmp_path)
    first = analyse(tmp_path / 'store', filename, tmp_path / 'one', adapters=models)
    assert models.calls
    models.calls.clear()
    second = analyse(tmp_path / 'store', filename, tmp_path / 'two', adapters=models)
    assert models.calls == []
    assert first['candidates'] == second['candidates']


def test_changing_only_asr_model_reuses_vad_music_and_speakers(tmp_path):
    models = FakeModels()
    filename = source(tmp_path)
    analyse(tmp_path / 'store', filename, tmp_path / 'one', adapters=models)
    models.calls.clear()
    analyse(tmp_path / 'store', filename, tmp_path / 'two', {'asr_model': 'tiny'}, adapters=models)
    assert 'speech' not in models.calls and 'events' not in models.calls and 'speakers' not in models.calls
    assert any(isinstance(call, tuple) for call in models.calls)


def test_natural_pauses_between_same_speaker_turns_do_not_force_tiny_references(tmp_path):
    turns = [{'start': .1, 'end': 2., 'speaker_id': 'persona-1'},
             {'start': 2.4, 'end': 4., 'speaker_id': 'persona-1'},
             {'start': 4.7, 'end': 7.8, 'speaker_id': 'persona-1'}]
    result = run(tmp_path, FakeModels(turns=turns), seconds=8)
    assert len(result['passages']) == 1
    assert result['passages'][0]['end'] - result['passages'][0]['start'] > 7
    assert any(item['end'] - item['start'] >= 3 for item in result['candidates'])


def test_overlapping_clustered_turns_are_preserved_even_without_powerset_overlap(tmp_path):
    turns = [{'start': .1, 'end': 12., 'speaker_id': 'persona-1'},
             {'start': 9., 'end': 17., 'speaker_id': 'persona-2'}]
    result = run(tmp_path, FakeModels(turns=turns))
    assert result['overlaps'] == [{'start': 9., 'end': 12., 'source': 'overlapping-speaker-turns'}]
    assert all(item['end'] <= 9 or item['start'] >= 12 for item in result['candidates'])


def test_clean_master_timings_include_actual_transcription_and_total(tmp_path):
    result = run(tmp_path)
    assert result['timings']['transcription'] >= 0
    assert result['timings']['total'] >= sum(result['timings'][stage] for stage in ('speech', 'events', 'speakers', 'transcription'))


def test_vocal_performance_without_instrument_evidence_is_reviewable(tmp_path):
    row = {'start': 0, 'end': 20, 'music': .02, 'instruments': .02, 'vocal_performance': .8,
           'effects': .01, 'crowd': 0, 'voice_effects': 0, 'speech': .8}
    result = run(tmp_path, FakeModels(events=[row]))
    assert result['events'][0]['status'] == 'needs_review'
    assert result['passages'] and result['candidates']
    assert not result['overlaps']


@pytest.mark.parametrize('kind,classification', [('music', 'contaminated'), ('effects', 'contaminated'), ('crowd', 'mixed')])
def test_allowed_voice_effects_cannot_mask_independent_background_or_crowd_evidence(tmp_path, kind, classification):
    row = {'start': 0., 'end': 20., 'speech': .99, 'music': 0., 'effects': 0., 'crowd': 0.,
           'voice_effects': .95, 'vocal_performance': .98, 'instruments': 0., kind: .8}
    events = ([{**row, 'start': index * .48, 'end': min(20., index * .48 + .96)} for index in range(41)]
              if kind == 'crowd' else [row])
    result = run(tmp_path, FakeModels(events=events), options={'allow_voice_effects': True})
    by_kind = {event['kind']: event for event in result['events']}
    assert by_kind['voice_effects']['status'] == 'needs_review'
    assert by_kind[kind]['status'] == classification
    assert by_kind[kind]['score'] == .8
    assert result['candidates'] == []
    assert not result['whole_source_clean']


def test_recover_whole_word_clips_when_two_speakers_were_clustered_together(tmp_path):
    class BlendedSpeaker(FakeModels):
        def reference_speakers(self, audio, intervals):
            self.calls.append(('purity', len(audio), intervals))
            if len(audio) > 7 * 16000:
                return {'status': 'multiple_speakers', 'transition_hints': [
                    {'time': 4.59, 'source': 'local-segmentation'},
                    {'time': 4.61, 'source': 'embedding-change'},
                ]}
            return {'status': 'single_speaker'}

    model = BlendedSpeaker(pauses=True)
    result = run(tmp_path, model, seconds=9.7, options={'reference_seconds': 9.8}, source_offset=36.)
    original, *recovered = result['candidates']
    assert original['speaker_purity']['status'] == 'multiple_speakers'
    assert len(recovered) == 2
    assert recovered[0]['end'] < recovered[1]['start']
    for row in recovered:
        assert row['recovered_from_candidate_id'] == original['id']
        assert row['source_start'] == pytest.approx(36. + row['start'])
        assert row['speaker_id'] is None and row['status'] == 'needs_review'
        assert row['speaker_purity']['status'] == 'single_speaker' and not row['recommended']
        assert ('transcribe', round(row['end'] * 16000) - round(row['start'] * 16000)) in model.calls


def test_speaker_stage_cache_depends_on_vad_intervals(tmp_path):
    class Purity(FakeModels):
        def reference_speakers(self, audio, intervals):
            self.calls.append('purity')
            return {'status': 'single_speaker'}

    first = Purity(speech=[[.05, 8.95]])
    run(tmp_path, first, seconds=9)
    replay = Purity(speech=[[.05, 8.95]])
    run(tmp_path, replay, seconds=9)
    assert 'speakers' in first.calls and 'purity' in first.calls
    assert 'speakers' not in replay.calls and 'purity' not in replay.calls
    for filename in (tmp_path / 'store' / 'voice-import' / 'cache').glob('*/speech-*.json'):
        filename.unlink()
    updated = Purity(speech=[[.05, 1.1], [1.4, 8.95]])
    result = run(tmp_path, updated, seconds=9)
    assert 'speakers' in updated.calls and 'purity' in updated.calls
    assert result['timings']['speaker_purity'] >= 0


def test_music_threshold_honours_lower_and_upper_public_api_bounds(tmp_path):
    from mymio_heart.voice_import_analysis import _event_regions
    low = _event_regions([{'start': 0, 'end': 1, 'music': .03}], {'music_sensitivity': .02}, 1)
    assert low[0]['status'] == 'contaminated'
    high = _event_regions([{'start': 0, 'end': 1, 'music': .9}], {'music_sensitivity': 1.}, 1)
    assert high[0]['status'] == 'needs_review'
    zero_scores = {'start': 0, 'end': 1, 'music': 0., 'effects': 0., 'crowd': 0., 'voice_effects': 0.}
    assert _event_regions([zero_scores], {'music_sensitivity': 0.}, 1) == []


def test_model_manifest_is_pinned_bounded_and_never_downloads_on_listing(tmp_path):
    rows = catalog(tmp_path)
    assert {row['id'] for row in rows} == set(MODELS)
    assert not any(row['ready'] for row in rows)
    assert not (tmp_path / 'voice-import').exists()
    assert required_models() == BASELINE_MODELS
    for model in MODELS.values():
        assert model['license'] and model['source_url'].startswith('https://')
        for asset in model['assets']:
            assert len(asset['sha256']) == 64 and len(asset['revision']) == 40
            # Only the two optional high-accuracy Studio weight files exceed the import budget.
            large = model['id'] in {'whisper-large-v3', 'whisper-large-v3-turbo'} and asset['name'] == 'model.bin'
            assert asset['size_bytes'] < (3 * 1024**3 if large else 512 * 1024**2)
    with pytest.raises(ValueError):
        required_models({'asr_model': '../untrusted'})


def test_missing_assets_fail_without_opening_input_or_downloading(tmp_path):
    with pytest.raises(RuntimeError, match='Install the selected'):
        analyse(tmp_path, tmp_path / 'not-present.wav', tmp_path / 'work')


def test_signal_metrics_do_not_call_loudness_clipping_repair():
    result = quality(np.ones(5000, np.float32))
    assert result['clipped_fraction'] == 1
    assert result['dc_offset'] == 1
    assert len(result['warnings']) == 2

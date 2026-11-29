"""Quality receipts test bookkeeping and safeguards, not acoustic accuracy."""
from copy import deepcopy

import pytest

from mymio_heart.voice_import_quality import candidate_evidence, extraction_summary, reference_rank, speaker_support, transcript_errors


def candidate(**values):
    return {'id': 'sample-1', 'start': 0., 'end': 4., 'speaker_id': 'persona-1', 'language_id': 'pl',
            'language_mixed': False, 'status': 'suggested_clean', 'recommended': False,
            'text': 'Cześć wszystkim to moja próbka',
            'words': [{'word': word, 'start': index * .8 + .1, 'end': index * .8 + .7}
                      for index, word in enumerate(['Cześć', ' wszystkim', ' to', ' moja', ' próbka'])], **values}


def test_asr_comparison_ignores_case_and_punctuation_but_preserves_polish_characters():
    assert transcript_errors('Cześć, Świecie!', 'cześć świecie')['exact_normalized_match']
    missing_accents = transcript_errors('Cześć', 'Czesc')
    assert missing_accents['word_error_rate'] == 1
    assert missing_accents['character_error_rate'] == .4
    assert missing_accents['substitutions'] == 1


def test_asr_comparison_counts_dropped_head_tail_and_repeated_insertions():
    errors = transcript_errors('Raz dwa trzy cztery pięć', 'dwa trzy trzy cztery')
    assert errors['deletions'] == 2
    assert errors['insertions'] == 1
    assert errors['substitutions'] == 0
    assert errors['word_error_rate'] == .6
    assert errors['missing_expected_head_words'] == errors['missing_expected_tail_words'] == 1


def test_empty_recognition_counts_all_expected_words_missing():
    errors = transcript_errors('To jest polska próbka', '')
    assert errors['word_error_rate'] == errors['character_error_rate'] == 1
    assert errors['deletions'] == errors['expected_word_count'] == 4
    assert not errors['exact_normalized_match']
    with pytest.raises(ValueError):
        transcript_errors('...!', 'test')


def test_reference_preference_preserves_legacy_and_user_edited_evidence():
    clip = candidate(rank=17)
    assert reference_rank(clip) == 17  # older receipts have no word probabilities
    clip['words'][0].update(probability=1., word='Cześć')
    assert reference_rank(clip) > 17
    clip['_automated_evidence_stale'] = True
    assert reference_rank(clip) == 17


def test_ambiguous_number_reading_is_soft_and_only_uses_observed_uncertainty():
    clip = candidate(rank=100)
    clip['words'][1].update(word='2013–2018', probability=.35)
    uncertain = reference_rank(clip)
    clip['words'][1]['word'] = 'wtedy'
    assert uncertain < reference_rank(clip) < 100
    clip['words'][1]['probability'] = .95
    clear = reference_rank(clip)
    clip['words'][1]['word'] = '2013–2018'
    assert reference_rank(clip) == clear


def test_single_short_sole_voice_is_supported_without_a_six_second_requirement():
    result = speaker_support({'turns': [{'start': .1, 'end': 3.1, 'speaker_id': 'persona-1', 'confidence': 1.}]}, [[.1, 3.1]])
    assert result['persona-1']['adequate_support']
    assert result['persona-1']['sole_voice_short_source_exception']
    assert result['persona-1']['window_count'] is None  # no fabricated measurement count
    assert result['persona-1']['provisional'] and not result['persona-1']['similarity_is_calibrated']


def test_singleton_cosine_one_does_not_certify_a_short_group_in_a_long_dialogue():
    result = speaker_support({'turns': [{'start': 0., 'end': 3., 'speaker_id': 'persona-1', 'confidence': 1.},
                                       {'start': 3., 'end': 20., 'speaker_id': 'persona-2', 'confidence': .8}]}, [[0., 20.]])
    assert not result['persona-1']['adequate_support']
    assert result['persona-2']['adequate_support']
    row = candidate(speaker_support=result['persona-1'])
    evidence = candidate_evidence(row, row['words'], [[0., 4.]])
    assert not evidence['checks']['speaker_support_sufficient']
    assert evidence['requires_review']


def test_two_separate_phrases_support_a_group_without_counting_overlapping_windows_twice():
    turns = [{'start': 0., 'end': 2., 'speaker_id': 'persona-1'}, {'start': 5., 'end': 7., 'speaker_id': 'persona-1'},
             {'start': 8., 'end': 18., 'speaker_id': 'persona-2'}]
    measurements = [{'start': 0., 'end': 2., 'speaker_id': 'persona-1'},
                    {'start': .25, 'end': 1.75, 'speaker_id': 'persona-1'},
                    {'start': 5., 'end': 7., 'speaker_id': 'persona-1'}]
    support = speaker_support({'turns': turns, 'measurements': measurements}, [[0., 2.], [5., 7.], [8., 18.]])['persona-1']
    assert support['support_seconds'] == 4
    assert support['window_count'] == 3
    assert support['nonoverlapping_phrase_count'] == 2
    assert support['adequate_support']


def test_consistent_measured_reference_still_requires_human_exact_transcript_review():
    row = candidate()
    receipt = candidate_evidence(row, row['words'], [[0., 4.]])
    assert all(receipt['checks'].values())
    assert receipt['flags'] == []
    assert not receipt['requires_review']
    assert receipt['parent_token_recall'] == 1
    assert receipt['timed_speech_coverage'] > .95
    assert receipt['exact_transcript_verified'] is False


def test_parent_final_disagreement_exposes_missing_leading_and_trailing_phrase():
    row = candidate(text='to moja próbka', words=candidate()['words'][2:])
    parent = [{'word': word, 'start': index * .4, 'end': index * .4 + .3}
              for index, word in enumerate('pierwsza druga trzecia to moja próbka czwarta piąta szósta'.split())]
    receipt = candidate_evidence(row, parent, [[0., 4.]])
    assert receipt['requires_review']
    assert not receipt['checks']['transcript_agreement']
    assert receipt['possible_truncated_start'] and receipt['possible_truncated_end']
    assert receipt['missing_parent_head_tokens'] == receipt['missing_parent_tail_tokens'] == 3


@pytest.mark.parametrize('words,text,failed', [
    ([], 'Cześć wszystkim', 'has_timed_words'),
    ([{'word': 'hello', 'start': -1., 'end': 1.}], 'hello', 'valid_word_timing'),
    ([{'word': 'Cześć', 'start': .1, 'end': .5}], 'Cześć wszystkim', 'text_matches_timed_words'),
])
def test_missing_or_inconsistent_word_evidence_is_reviewable(words, text, failed):
    row = candidate(words=words, text=text)
    receipt = candidate_evidence(row, row['words'], [[0., 4.]])
    assert receipt['requires_review']
    assert not receipt['checks'][failed]


def test_long_untranscribed_speech_cannot_be_hidden_by_high_language_probability():
    row = candidate(text='Cześć', words=[{'word': 'Cześć', 'start': .1, 'end': .5}], language_confidence=.999)
    receipt = candidate_evidence(row, row['words'], [[0., 4.]])
    assert receipt['untranscribed_speech_seconds'] > 3
    assert not receipt['checks']['word_coverage_sufficient']
    assert receipt['requires_review']


def test_short_disagreeing_transcript_and_sparse_speech_remain_in_review():
    observed = [{'word': word, 'start': i * .2, 'end': (i + 1) * .2}
                for i, word in enumerate(('To', 'jest', 'próbka'))]
    expected = [{**item, 'word': word} for item, word in zip(observed, ('Dziękuję', 'za', 'wsparcie'))]
    row = candidate(words=observed, text='To jest próbka.')
    receipt = candidate_evidence(row, expected, [[0., .6]])
    assert receipt['requires_review']
    assert not receipt['checks']['transcript_agreement']
    assert not receipt['checks']['has_speech']
    assert receipt['checks']['word_coverage_sufficient']


def test_reversed_word_order_is_not_a_valid_measured_alignment():
    row = candidate()
    row['words'] = [row['words'][1], row['words'][0], *row['words'][2:]]
    receipt = candidate_evidence(row, row['words'], [[0., 4.]])
    assert not receipt['checks']['valid_word_timing']
    assert receipt['requires_review']


def test_mixed_or_unknown_identity_and_language_are_explicit_checks():
    row = candidate(speaker_id=None, language_id=None, language_mixed=True)
    receipt = candidate_evidence(row, row['words'], [[0., 4.]])
    assert receipt['requires_review']
    assert not receipt['checks']['known_persona']
    assert not receipt['checks']['known_language']
    assert not receipt['checks']['single_language']


def test_coverage_unions_overlapping_decisions_and_accounts_for_unassigned_speech():
    row = candidate(start=0., end=4., recommended=True)
    row['analysis_evidence'] = {'requires_review': False}
    summary = extraction_summary(20, [[0., 20.]],
        [{'start': 0., 'end': 4., 'speaker_id': 'persona-1', 'words': row['words']},
         {'start': 12., 'end': 16., 'speaker_id': None, 'words': []}], [row],
        [{'start': 4., 'end': 10., 'status': 'contaminated'}, {'start': 6., 'end': 12., 'status': 'mixed'}],
        [{'start': 8., 'end': 12.}])
    assert summary['detected_speech_seconds'] == 20
    assert summary['excluded_speech_seconds'] == 8
    assert {row['kind']: row['speech_seconds'] for row in summary['exclusions']} == {'background': 8., 'overlapping_speakers': 4.}
    assert summary['retained_passage_speech_seconds'] == 8
    assert summary['unassigned_persona_speech_seconds'] == 4
    assert summary['unretained_speech_seconds'] == 4
    assert summary['unassigned_or_unretained_speech_seconds'] == 8
    assert summary['candidate_speech_seconds'] == summary['technically_ready_speech_seconds'] == 4
    assert summary['human_review_required'] and summary['complete_source_preserved']


def test_missing_and_duplicate_parent_words_are_accounted_by_actual_source_times():
    first = candidate(start=0., end=2.)
    second = candidate(id='sample-2', start=1., end=3.)
    parent = [{'start': index + .1, 'end': index + .9, 'word': word}
              for index, word in enumerate(['one', 'two', 'three', 'four'])]
    summary = extraction_summary(4, [[0., 4.]],
        [{'start': 0., 'end': 4., 'speaker_id': 'persona-1', 'words': parent}], [first, second], [], [])
    assert summary['candidate_speech_seconds'] == 3
    assert summary['parent_words_without_reference'] == 1
    assert summary['parent_words_in_multiple_references'] == 1


def test_repeated_phrase_at_different_source_times_is_not_a_duplicate_audio_sample():
    first, second = candidate(), candidate(id='sample-2', start=4., end=8.)
    second['words'] = [{**word, 'start': word['start'] + 4, 'end': word['end'] + 4} for word in first['words']]
    parent = deepcopy(first['words'] + second['words'])
    summary = extraction_summary(8, [[0., 8.]],
        [{'start': 0., 'end': 8., 'speaker_id': 'persona-1', 'words': parent}], [first, second], [], [])
    assert summary['parent_words_without_reference'] == summary['parent_words_in_multiple_references'] == 0

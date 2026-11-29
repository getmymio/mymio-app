"""Regression cases motivated by real clipped Teemo reference phrases."""
import pytest

from mymio_heart.voice_import_analysis import sentence_groups
from mymio_heart.voice_import_quality import candidate_boundary_complete, candidate_evidence, unfinished_range_end


def words_for_complete_tail():
    return [
        {'word': ' Two,', 'start': 0., 'end': .3},
        {'word': ' three,', 'start': .5, 'end': .8},
        {'word': ' four.', 'start': 1., 'end': 1.4},
        {'word': ' Scout', 'start': 2., 'end': 2.4},
        {'word': ' ahead.', 'start': 2.4, 'end': 3.2},
        {'word': ' Swiftly!', 'start': 5., 'end': 5.8},
        {'word': ' Never', 'start': 6., 'end': 6.5},
        {'word': ' underestimate', 'start': 6.5, 'end': 7.5},
        {'word': ' the-', 'start': 7.5, 'end': 7.9},
        {'word': ' power', 'start': 7.9, 'end': 8.5},
        {'word': ' of', 'start': 8.5, 'end': 8.8},
        {'word': ' the', 'start': 8.8, 'end': 9.1},
        {'word': " Scout’s code.'", 'start': 9.1, 'end': 9.8},
    ]


def test_reference_keeps_complete_phrase_when_tail_fits_model_limit():
    words = words_for_complete_tail()
    groups = sentence_groups(words, 8., 10.)
    assert groups == [words]
    assert groups[0][-1]['word'] == " Scout’s code.'"


def test_reference_uses_earlier_complete_sentence_when_tail_would_exceed_limit():
    words = words_for_complete_tail()
    words[-1] = {**words[-1], 'end': 10.4}
    groups = sentence_groups(words, 8., 10.)
    assert groups[0][-1]['word'] == ' Swiftly!'
    assert [word for group in groups for word in group] == words
    assert all(group[-1]['end'] - group[0]['start'] <= 10 for group in groups)


def test_measured_pause_is_preferred_when_asr_did_not_add_punctuation():
    words = [{'word': f' word{index}', 'start': index * .5, 'end': index * .5 + .49} for index in range(22)]
    # The only internal real pause ends a useful four-second utterance.
    words[7]['end'] = 3.6
    groups = sentence_groups(words, 8., 10.)
    assert groups[0][-1] == words[7]
    assert [word for group in groups for word in group] == words


@pytest.mark.parametrize('dash', ['-', '\u2010', '\u2011', '\u2012', '\u2013', '\u2014', '\u2015'])
@pytest.mark.parametrize('field', ['text', 'transcript'])
def test_clear_interrupted_phrase_needs_review_without_guessing_missing_words(dash, field):
    assert not candidate_boundary_complete({field: 'Never underestimate the' + dash + '”  '})


@pytest.mark.parametrize('text', ['Cześć wszystkim', 'Poczekaj...', 'What?!', 'At a well-known place.', '– Dzień dobry.', 'A — B.', 'Wait…'])
def test_unpunctuated_or_expressive_complete_text_is_not_falsely_rejected(text):
    assert candidate_boundary_complete({'transcript': text})


def test_uncertain_word_at_an_active_interior_source_cut_needs_listening():
    row = {'end':7.32, 'words':[{'end':7.288,'word':' powoł...','probability':.392}]}
    assert unfinished_range_end(row, [[.068,7.32]], 7.32, 19.59, 4224.)
    assert not unfinished_range_end(row, [[.068,7.01]], 7.32, 19.59, 4224.)
    assert not unfinished_range_end(row, [[.068,7.32]], 7.32, 19.59, 26.91)
    assert not unfinished_range_end(row, [[.068,7.32]], 7.8, 19.59, 4224.)
    row['words'][0].update(word='Poczekaj…', probability=.97)
    assert not unfinished_range_end(row, [[.068,7.32]], 7.32, 19.59, 4224.)


def test_interrupted_phrase_is_a_visible_evidence_blocker_even_when_asr_agrees():
    words = [{'word': ' Never', 'start': .1, 'end': 1.},
             {'word': ' underestimate', 'start': 1., 'end': 2.3},
             {'word': ' the-', 'start': 2.3, 'end': 3.9}]
    row = {'id': 'sample-cut', 'start': 0., 'end': 4., 'speaker_id': 'persona-1', 'language_id': 'en',
           'text': 'Never underestimate the-', 'words': words}
    receipt = candidate_evidence(row, words, [[0., 4.]])
    assert receipt['checks']['transcript_agreement']
    assert receipt['checks']['word_coverage_sufficient']
    assert not receipt['checks']['phrase_boundary']
    assert receipt['requires_review']
    assert any(flag['code'] == 'phrase_boundary' for flag in receipt['flags'])

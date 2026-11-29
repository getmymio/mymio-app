"""Actionable review receipts, based on the measured Jasper/Kasix failure shapes."""
from copy import deepcopy
import json
import math
from pathlib import Path
import struct
from types import SimpleNamespace
import wave

import pytest

from mymio_heart.voice_import_assessment import assess_import, _technical_assessment, EVIDENCE_CHECKS


def _wav(path, duration=4.84, amplitude=6000):
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), 'wb') as stream:
        stream.setparams((1, 2, 16000, 0, 'NONE', 'uncompressed'))
        stream.writeframes(b''.join(struct.pack('<h', round(amplitude*math.sin(index*.07))) for index in range(round(duration*16000))))


@pytest.fixture
def prepared(tmp_path):
    root = tmp_path/'voice-import/imports/review-test'
    _wav(root/'master.wav', 12)
    _wav(root/'clips/sample.wav')
    candidate = {'id': 'sample', 'start': 1., 'end': 5.84, 'parent_start': 0., 'parent_end': 12.,
        'persona_id': 'persona-one', 'language_id': 'pl', 'transcript': 'A redacted spoken phrase.',
        'classification': 'suggested_clean', 'path': str(root/'clips/sample.wav'), 'rank': 26.035,
        'variant': 'original', 'reviewed': False, 'reasons': [], 'words': [],
        'analysis_evidence': {'checks': {name: True for name in EVIDENCE_CHECKS}, 'requires_review': False, 'flags': [],
            'speech_seconds': 4.84, 'timed_speech_coverage': 1., 'parent_token_recall': .6471, 'final_token_precision': .6875},
        'speaker_support': {'support_seconds': 9.9318, 'nonoverlapping_phrase_count': 2, 'window_count': 2, 'adequate_support': True}}
    record = {'id': 'review-test', 'status': 'complete', 'duration': 12, 'master_path': str(root/'master.wav'),
        'personas': [{'id': 'persona-one', 'name': 'Persona 1'}], 'candidates': [candidate],
        'options': {'allow_voice_effects': True}, '_analysis_complete': True}
    return SimpleNamespace(root=tmp_path, data={'references': [], 'profiles': []}), record


def _jasper(candidate):
    # Actual receipt: every timing/support check passed, PCM warnings empty,
    # classification needs_review solely because word certainty averaged <.55.
    candidate.update(classification='needs_review',
        reasons=['Some recognized words are uncertain. Compare the transcript with playback.'],
        words=[{'probability': value} for value in (.243294, .161361, .126435, .403311, .839090, .796145,
            .580291, .256017, .446129, .164325, .504102, .303334, .259452, .910432, .863569, .797491)])


def test_legacy_evidence_must_confirm_forced_language_cut_and_selected_source_clock(prepared):
    store, record = prepared
    row = record['candidates'][0]
    row.update(language_id='en', detected_language='pl', language_confidence=.99, passage_id='p')
    record['options']['language'] = 'en'
    record.update(source={'kind':'youtube'}, start=9., acquisition={'strategy':'selected-range'},
                  passages=[{'id':'p','words':[{'word':'One', 'start':0., 'end':1.},
                      {'word':'two', 'start':1.01, 'end':5.84}, {'word':'three.', 'start':5.85, 'end':7.}]}])
    check, = assess_import(store, record)['candidates']
    assert not check['ready'] and not check['manual_ready']
    assert {'requested_language_conflict', 'phrase_boundary', 'source_range_unverified'} <= {i['code'] for i in check['issues']}
    row.update(reviewed=True, language_id='pl', transcript='Ręcznie sprawdzone słowa.')
    checked, = assess_import(store, record)['candidates']
    assert checked['manual_ready'] and not checked['ready']


def test_older_sparse_speech_and_short_disagreement_require_listening(prepared):
    store, record = prepared
    row = record['candidates'][0]
    row['analysis_evidence'].update(speech_seconds=.6, speech_ratio=.124, parent_token_count=3,
                                    parent_token_recall=0., final_token_precision=0.)
    check, = assess_import(store, record)['candidates']
    assert not check['ready'] and check['ready_to_test']
    assert {'speech_missing', 'transcript_disagreement'} <= {issue['code'] for issue in check['issues']}
    row['reviewed'] = True
    check, = assess_import(store, record)['candidates']
    assert check['manual_ready'] and not check['ready']


def test_jasper_exposes_actual_uncertain_words_instead_of_silent_blocker(prepared):
    store, record = prepared
    _jasper(record['candidates'][0])
    original = deepcopy(record)
    result = assess_import(store, record)
    row = result['candidates'][0]
    assert row['ready_to_test'] and not row['ready']
    assert [issue['code'] for issue in row['issues']] == ['transcript_uncertain']
    assert row['issues'][0]['evidence']['mean_word_probability'] < .55
    assert row['issues'][0]['action'] == 'edit_transcript'
    assert result['next_action']['code'] == 'edit_transcript'
    assert result['recommended_candidate_id'] == 'sample'
    assert not row['quality']['warnings'] and 'clipping' not in json.dumps(row['issues'])
    assert result['ready_ids'] == _technical_assessment(store, record)['ready_ids']
    assert record == original  # GET explanation never rewrites saved metadata.


def test_kasix_exposes_music_and_limited_speaker_support_separately(prepared):
    store, record = prepared
    candidate = record['candidates'][0]
    candidate.update(classification='needs_review', reasons=['Possible music or instruments under the speech.'],
        event_evidence=[{'kind': 'music', 'status': 'needs_review', 'score': .1505356, 'start': 2., 'end': 3.}],
        speaker_support={'support_seconds': 5.3067, 'nonoverlapping_phrase_count': 1, 'window_count': 3, 'adequate_support': False})
    candidate['analysis_evidence']['checks']['speaker_support_sufficient'] = False
    candidate['analysis_evidence']['requires_review'] = True
    result = assess_import(store, record)
    row = result['candidates'][0]
    issues = {issue['code']: issue for issue in row['issues']}
    assert set(issues) == {'speaker_support', 'background_music'}
    assert issues['speaker_support']['action'] == 'review_group'
    assert issues['speaker_support']['evidence']['support_seconds'] == 5.3067
    assert issues['background_music']['action'] == 'compare_audio'
    assert issues['background_music']['evidence']['score'] == .1505356
    assert result['counts']['needs_review'] == 1 and result['counts']['ready'] == 0


def test_ready_receipt_has_no_generic_review_warning(prepared):
    store, record = prepared
    result = assess_import(store, record)
    assert result['candidates'][0]['issues'] == []
    assert result['candidates'][0]['reasons'] == []
    assert result['outcome'] == 'ready' and result['next_action']['code'] == 'create_voice'


def test_loud_or_group_takes_do_not_become_the_automatically_selected_everyday_voice(prepared):
    store, record = prepared
    ordinary = record['candidates'][0]
    loud = deepcopy(ordinary)
    loud.update(id='excited-delivery', rank=1000, delivery_measurements={'version': 1, 'start': loud['start'], 'end': loud['end'],
                'cues': {'projected': {'seconds': 3., 'peak': .8}}})
    group = dict(deepcopy(ordinary), id='group', reviewed=True, event_evidence=[{'kind': 'crowd', 'status': 'mixed'}])
    record['candidates'] = [loud, group, ordinary]
    assessed = assess_import(store, record)
    assert assessed['selected_ready_ids'] == [ordinary['id']]
    assert assessed['recommended_candidate_id'] == assessed['per_voice'][0]['recommended_candidate_id'] == ordinary['id']
    assert 'group' in assessed['rejected_ids'] and 'group' not in assessed['manual_ready_ids']
    alternate = assessed['candidates'][0]
    assert alternate['technically_ready'] and alternate['ready_to_test'] and not alternate['ready']
    assert alternate['next_action']['code'] == 'choose_everyday'
    record['candidates'] = [loud]
    assessed = assess_import(store, record)
    assert not assessed['selected_ready_ids'] and assessed['outcome'] == 'needs_review'
    assert assessed['next_action']['code'] == 'choose_everyday'


def test_import_prefers_clear_conversational_anchor_without_changing_eligibility(prepared):
    store, record = prepared
    fast = record['candidates'][0]
    clear = deepcopy(fast)
    clear.update(id='clear', rank=109.05)
    fast['rank'] = 109.836
    for item, phrase, probability in (
        (fast, 'pamiętam że w 19 albo 20 roku to był dopiero jego początek ale od tamtego czasu wiele się zmieniło', .76),
        (clear, 'bardzo często widzę siebie w tym jak opowiada o swojej pracy', .88),
    ):
        item['transcript'] = phrase
        step = (item['end'] - item['start']) / len(phrase.split())
        item['words'] = [{'word': word, 'start': item['start'] + n * step,
            'end': item['start'] + (n + 1) * step, 'probability': .4 if word.isdecimal() else probability}
            for n, word in enumerate(phrase.split())]
    record['candidates'].append(clear)
    original = deepcopy(record)
    result = assess_import(store, record)
    assert result['ready_ids'] == ['sample', 'clear']
    assert result['selected_ready_ids'] == ['clear']
    assert result['recommended_candidate_id'] == result['per_persona'][0]['recommended_candidate_id'] == 'clear'
    assert record == original
    fast['reviewed'] = True
    result = assess_import(store, record)
    assert result['selected_ready_ids'] == ['sample']
    assert result['recommended_candidate_id'] == 'sample'


def test_recommendation_prefers_testable_excerpt_with_fewer_fixes_over_rank(prepared):
    store, record = prepared
    _jasper(record['candidates'][0])
    hard = deepcopy(record['candidates'][0])
    hard.update(id='higher-ranked', rank=1000, language_id=None, persona_id=None)
    hard['analysis_evidence']['checks'].update(known_language=False, known_persona=False)
    record['candidates'].insert(0, hard)
    result = assess_import(store, record)
    assert result['recommended_candidate_id'] == 'sample'
    assert result['next_action']['candidate_id'] == 'sample'
    assert result['per_persona'][0]['recommended_candidate_id'] == 'sample'


@pytest.mark.parametrize('parent_end,can_extend', [(2., False), (12., True)])
def test_sub_three_second_excerpts_are_unused_with_optional_extension(prepared, parent_end, can_extend):
    store, record = prepared
    short = deepcopy(record['candidates'][0])
    short.update(id='brief', end=2., parent_end=parent_end)
    path = Path(short['path']).with_name('brief.wav')
    _wav(path, 1.)
    short['path'] = str(path)
    short['analysis_evidence']['checks']['duration_in_reference_range'] = False
    record['candidates'].append(short)
    record['unreferenced_fragments'] = [{'id': 'fragment', 'start': 9., 'end': 9.26}]
    result = assess_import(store, record)
    row = next(item for item in result['candidates'] if item['id'] == 'brief')
    assert row['automatic_reviewability'] == 'unused'
    assert row['can_extend_to_reference'] is can_extend
    assert 'brief' in result['review_ids'] and 'brief' not in result['actionable_review_ids']
    assert result['counts']['unused'] == 2 and result['counts']['needs_review'] == 0
    assert row['next_action']['code'] == ('trim_reference' if can_extend else 'use_other_source')


def test_edited_receipt_explains_manual_acceptance_without_reenabling_auto(prepared):
    store, record = prepared
    candidate = record['candidates'][0]
    candidate['_automated_evidence_stale'] = True
    result = assess_import(store, record)
    row = result['candidates'][0]
    assert row['issues'][0]['code'] == 'edited_sample'
    assert row['next_action']['code'] == 'confirm_review' and not row['ready']
    candidate['reviewed'] = True
    result = assess_import(store, record)
    assert not result['candidates'][0]['ready'] and result['candidates'][0]['manual_ready']
    assert result['candidates'][0]['next_action']['code'] == 'create_voice'
    assert result['candidates'][0]['next_action']['acceptance'] == 'manual'
    assert result['manual_ready_ids'] == ['sample'] and result['counts']['ready'] == 1
    assert result['counts']['automatic_ready'] == 0 and result['outcome'] == 'ready'


def test_checked_low_certainty_sample_advances_to_manual_create_then_edit_returns_to_review(prepared):
    store, record = prepared
    _jasper(record['candidates'][0])
    record['candidates'][0]['reviewed'] = True
    result = assess_import(store, record)
    assert result['manual_ready_ids'] == ['sample'] and result['ready_ids'] == []
    assert result['next_action']['code'] == 'create_voice' and result['next_action']['acceptance'] == 'manual'
    assert result['outcome'] == 'ready' and result['counts']['needs_review'] == 0
    record['candidates'][0].update(transcript='Changed words.', reviewed=False, _automated_evidence_stale=True)
    result = assess_import(store, record)
    assert result['manual_ready_ids'] == [] and result['ready_ids'] == []
    assert result['outcome'] == 'needs_review' and result['next_action']['code'] != 'create_voice'


def test_explicitly_accepted_short_sample_keeps_existing_manual_publication_policy(prepared):
    store, record = prepared
    sample = record['candidates'][0]
    path = Path(sample['path'])
    _wav(path, .8)
    sample.update(end=1.8, parent_end=1.8, reviewed=True)
    sample['analysis_evidence']['checks']['duration_in_reference_range'] = False
    result = assess_import(store, record)
    assert result['ready_ids'] == [] and result['manual_ready_ids'] == ['sample']
    assert result['counts']['unused'] == 0 and result['next_action']['acceptance'] == 'manual'


@pytest.mark.parametrize('mode,code', [('quiet', 'audio_quiet'), ('clipping', 'audio_clipping'), ('dc', 'audio_dc_offset')])
def test_every_pcm_warning_has_an_actionable_reason(prepared, mode, code):
    store, record = prepared
    path = Path(record['candidates'][0]['path'])
    if mode == 'dc':
        with wave.open(str(path), 'wb') as stream:
            stream.setparams((1, 2, 16000, 0, 'NONE', 'uncompressed'))
            stream.writeframes(struct.pack('<h', 10000)*77440)
    else:
        _wav(path, amplitude=10 if mode == 'quiet' else 32767)
        if mode == 'clipping':
            with wave.open(str(path), 'wb') as stream:
                stream.setparams((1, 2, 16000, 0, 'NONE', 'uncompressed'))
                stream.writeframes(struct.pack('<hh', 32767, -32768)*38720)
    result = assess_import(store, record)
    issue = next(item for item in result['candidates'][0]['issues'] if item['code'] == code)
    assert issue['action'] == 'compare_audio' and issue['blocking_for_auto']
    assert not result['ready_ids'] and result['candidates'][0]['reasons']


def test_actual_saved_voice_stays_saved_without_modifying_profile_or_reference(prepared):
    store, record = prepared
    store.data['references'] = [{'id': 'saved-reference', 'provenance': {'import_id': record['id'], 'candidate_id': 'sample'}}]
    store.data['profiles'] = [{'id': 'saved-profile', 'reference_id': 'saved-reference', 'samples': []}]
    _jasper(record['candidates'][0])
    before = deepcopy(store.data)
    result = assess_import(store, record)
    assert result['outcome'] == 'saved' and result['counts']['saved'] == 1
    assert result['saved_profile_ids'] == ['saved-profile'] and result['candidates'][0]['saved']
    assert result['per_persona'][0]['saved'] == 1
    assert result['next_action']['code'] == 'open_saved_voices'
    assert store.data == before

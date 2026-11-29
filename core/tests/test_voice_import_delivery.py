"""Delivery policy uses acoustic evidence and never assigns emotions by volume."""
from copy import deepcopy

import numpy as np
import pytest

from mymio_heart.voice_import_delivery import delivery_suggestions, everyday_preference, measure_delivery, source_delivery_scenes, spatial_residual
from mymio_heart.voice_import_analysis import _event_regions, build_passages


def sample(n, level=-25., pitch=150., *, persona='one', cues=None):
    start, end = 5.*n, 5.*n+4.
    return {'id': str(n), 'start': start, 'end': end, 'parent_start': 0, 'parent_end': 30.,
            'speaker_id': persona, 'persona_id': persona, 'classification': 'suggested_clean',
            'speaker_purity': {'status': 'single_speaker'},
            'delivery_measurements': {'version': 1, 'start': start, 'end': end, 'level_dbfs': level,
                                      'pitch_hz': pitch, 'cues': cues or {}}}


def suggestions(*rows, **record):
    return delivery_suggestions({'candidates': rows, **record})


def test_same_person_comparison_requires_other_unshared_audio_and_two_distinct_acoustic_changes():
    target = sample(0, -16, 230)
    ordinary = [sample(1), sample(2)]
    other = [sample(3, -16, 240, persona='two'), sample(4, -16, 240, persona='two')]
    overlapping = dict(sample(0, -15, 235), id='same-audio')
    measured = suggestions(target, *ordinary, *other, overlapping)['0']
    assert measured['kind'] == 'projected' and measured['speech_type'] == 'shout'
    assert measured['baseline_count'] == 2 and measured['emotion'] is None
    assert 'semitones' in measured['reasons'][0]
    assert suggestions(sample(0, -16), *ordinary)['0']['kind'] == 'uncertain'
    assert suggestions(target, *other)['0']['kind'] == 'uncertain'


def test_narration_label_does_not_mask_consistent_projection_in_the_same_voice():
    target = sample(0, -16, 230, cues={'narration': {'seconds': 3., 'peak': .90}})
    measured = suggestions(target, sample(1), sample(2))['0']
    assert measured['kind'] == 'projected' and measured['speech_type'] == 'shout'
    assert not measured['everyday_eligible']


def test_regular_words_do_not_imply_a_chant_and_one_sound_event_patch_is_insufficient():
    rate = 16000
    audio = .08*np.sin(np.arange(16*rate)*(2*np.pi*165/rate)).astype(np.float32)
    phrase = ['dalej', 'gramy']*6
    words = [{'word': text, 'start': 2.+index*.5, 'end': 2.3+index*.5, 'probability': .95}
             for index, text in enumerate(phrase)]
    passage = {'start': 2., 'end': 14., 'words': words}
    events = [{'start': 2.+n*.48, 'end': 2.96+n*.48, 'labels': [{'name': 'Chant', 'score': .65}]} for n in range(20)]
    target = dict(sample(0), start=4., end=9., parent_start=2., parent_end=14.)
    def suggest(raw_events):
        target['delivery_measurements'] = measure_delivery(target, passage, audio, rate, [(2., 14.)], raw_events)
        return suggestions(target)['0']
    assert suggest([events[8]])['kind'] == 'uncertain'
    result = suggest(events)
    assert result['speech_type'] == 'chant' and result['status'] == 'suggested'
    assert (result['context_start'], result['context_end']) == (2., 14.)
    assert target['delivery_measurements']['pitch_hz'] == pytest.approx(165, rel=.04)
    assert any('repeated phrase' in reason for reason in result['reasons'])
    assert len(result['reasons']) == 3 and result['emotion'] is None
    target.pop('speaker_purity')
    assert suggest(events)['speech_type'] is None
    assert not suggest(events)['everyday_eligible']


def test_spatial_background_cue_requires_listening_before_using_an_everyday_default():
    target = sample(0)
    seen = suggestions(target, sample(1), sample(2), delivery_scenes=[{'kind':'spatial_group','start':1.,'end':2.5}])['0']
    assert seen['status'] == 'inconclusive' and not seen['everyday_eligible']
    assert everyday_preference(target, seen) is None


def test_collective_sound_excludes_groups_from_passages_and_cannot_be_overridden_in_an_old_import():
    choir = [{'start': start, 'end': start + .96, 'labels': [{'name': 'Choir', 'score': .65}]}
             for start in (4., 4.48)]
    events = _event_regions(choir, {'contamination_margin': 0}, 12.)
    assert events[0]['kind'] == 'crowd' and events[0]['status'] == 'mixed'
    _, passages = build_passages(12., [(0.,12.)], [{'start': 0.,'end': 12.,'speaker_id': 'one'}], events, [])
    assert [(row['start'],row['end']) for row in passages] == [(0., 4.), (4.48 + .96, 12.)]
    old = {'id': 'old', 'reviewed': True, 'event_evidence': [{'kind': 'crowd', 'status': 'mixed', 'score': .8}]}
    result = suggestions(old)['old']
    assert result['kind'] == 'group' and result['status'] == 'excluded'
    assert everyday_preference(old, result, allow_reviewed=True) is None


@pytest.mark.parametrize('score', [.12, .34, .69])
def test_single_crowd_cue_prompts_listening_without_blocking_reviewed_everyday_take(score):
    events = _event_regions([{'start': 1., 'end': 1.96, 'crowd': score}], {}, 4.)
    assert events[0]['status'] == 'needs_review'
    target = dict(sample(0), classification='needs_review', reviewed=True, event_evidence=events)
    seen = suggestions(target, events=events)['0']
    assert seen['kind'] == 'uncertain' and seen['status'] == 'inconclusive'
    assert everyday_preference(target, seen) is None
    assert everyday_preference(target, seen, allow_reviewed=True) is not None


def test_conversational_baselines_and_manual_override_preserve_everyday_contract():
    ordinary = sample(1, cues={'conversation': {'seconds': 2., 'peak': .7}})
    only = suggestions(ordinary)['1']
    assert only['speech_type'] == 'conversation' and everyday_preference(ordinary, only)
    assert suggestions(ordinary, sample(2), sample(3))['1']['kind'] == 'everyday'
    sample_with_cue = sample(3, cues={'soft': {'seconds': 2., 'peak': .6}})
    result = suggestions(sample_with_cue)['3']
    assert result['speech_type'] == 'whisper' and everyday_preference(sample_with_cue, result) is None
    assert everyday_preference(dict(sample_with_cue, reviewed=True), result, allow_reviewed=True)
    assert everyday_preference(dict(sample_with_cue, reviewed=True, speech_type='whisper'), result, allow_reviewed=True) is None


def test_historical_comparison_is_read_only_and_never_promotes_stale_or_clipped_evidence():
    old = [sample(n) for n in range(3)]
    for row in old:
        del row['delivery_measurements']
        row['quality'] = {'rms_dbfs': -24., 'clipped_fraction': 0}
    before = deepcopy(old)
    result = suggestions(*old)
    assert old == before
    assert {item['kind'] for item in result.values()} == {'everyday'}
    assert {item['evidence_source'] for item in result.values()} == {'saved_analysis'}
    old[1]['_automated_evidence_stale'] = True
    assert suggestions(*old)['0']['kind'] == 'uncertain'
    vocal = sample(4, cues={'projected': {'seconds': 3., 'peak': .99}})
    vocal['quality'] = {'clipped_fraction': .02}
    assert suggestions(vocal)['4']['speech_type'] is None


def test_unusable_source_has_playable_scene_times_and_distinct_audience_sounds():
    raw = [{'start': base+step*.48, 'end': base+step*.48+.96, 'labels': [{'name': name, 'score': .71}]}
           for base, name in ((0., 'Cheering'), (4., 'Clapping'), (8., 'Screaming'), (12., 'Chant'))
           for step in range(3)]
    raw.extend([{'start': 16., 'end': 16.96, 'labels': [{'name': 'Shout', 'score': .9}]}]*5)
    markers = source_delivery_scenes(raw, [{'start': 1., 'end': 2.}], 360.)
    assert [item['kind'] for item in markers] == ['cheering','overlap','applause','scream','chant']
    assert all(item['reference_allowed'] is False for item in markers)
    assert markers[-1]['source_start'] == 372. and markers[-1]['source_end'] == 373.92
    assert markers[-1]['start'] == 12. and markers[-1]['end'] == 13.92
    # Historical imports can recover a crowd even if the stored regional
    # contamination receipt omitted the top label list.
    legacy = [{'start': n*.48, 'end': .96+n*.48, 'kind': 'crowd', 'score': .8} for n in range(3)]
    assert [item['kind'] for item in source_delivery_scenes(legacy)] == ['group']


def test_secondary_stereo_probe_ignores_identical_channels_antiphase_and_silence():
    rng = np.random.default_rng(8)
    left, right = rng.normal(0, .1, (2, 32000)).astype('float32')
    for channels in ((left, left), (left, -left), (left, np.zeros_like(left))):
        assert spatial_residual(np.column_stack(channels), 16000) is None
    stereo = np.column_stack((left, .3*left + .7*right))
    np.testing.assert_allclose(spatial_residual(stereo, 16000), (stereo[:, 0]-stereo[:, 1])*.5)


def test_secondary_stereo_mark_is_experimental_source_context_only():
    rows = [{'start': 7.2, 'end': 8.16, 'spatial_group_cues': {'cheering': .24, 'group': .17}},
            {'start': 7.68, 'end': 8.64, 'spatial_group_cues': {'cheering': .38, 'group': .53}}]
    marker, = source_delivery_scenes(rows)
    assert (marker['start'],marker['end'],marker['kind']) == (7.2,8.64,'spatial_group')
    assert marker['experimental'] and not marker['reference_allowed'] and marker['evidence_source'] == 'stereo_difference'
    assert not source_delivery_scenes(rows[1:])
    rows[1]['start'] += .48
    assert not source_delivery_scenes(rows)
